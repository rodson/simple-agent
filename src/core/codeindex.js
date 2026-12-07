// @ts-check
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { errorMessage } from "./errors.js";
import { IGNORED_DIRS, isSensitiveName, WorkspaceError } from "./workspace.js";

/**
 * @typedef {{ source: string, chunk: number, text: string, startLine: number, endLine: number,
 *   language: string, hash: string }} CodeChunk
 * @typedef {{ source: string, text: string, extension: string }} IndexFile
 * @typedef {{ id: string, source: string | null, hash: string | null }} IndexRecord
 */

/** 单个片段的字符上限。 */
const MAX_CHUNK_CHARS = 1200;
/** 符号起始行：函数、类、导出与箭头函数式的常量声明。 */
const SYMBOL_LINE =
  /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class)\b|^(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s*)?(?:\(|function)/;
/** @type {Record<string, string>} */
const LANGUAGES = {
  ".js": "javascript",
  ".jsx": "javascript",
  ".ts": "typescript",
  ".tsx": "typescript",
  ".json": "json",
  ".md": "markdown",
  ".markdown": "markdown",
  ".txt": "text",
};

/** 文件内容哈希，与文档库一样用于增量刷新。 @param {string} text */
export function codeHash(text) {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** 与 store.js 的片段编号保持一致。 @param {string} source @param {number} index */
export function codeChunkId(source, index) {
  return `${source}#${index}`;
}

/**
 * 按符号起始行切块：每块带起止行号、语言与文件哈希，超长块按字符上限再拆。
 * 不依赖外部服务，也不做语法解析。
 * @param {string} source
 * @param {string} text
 * @param {string} extension
 * @returns {CodeChunk[]}
 */
export function chunkCode(source, text, extension) {
  if (!text) return [];
  const hash = codeHash(text);
  const language = LANGUAGES[extension.toLowerCase()] ?? "unknown";
  const isCode = language === "javascript" || language === "typescript";
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  /** @type {{ text: string, startLine: number, endLine: number }[]} */
  const pieces = [];
  /** @type {string[]} */
  let current = [];
  let startLine = 1;
  let chars = 0;
  const flush = () => {
    if (current.length === 0) return;
    pieces.push({ text: current.join("\n"), startLine, endLine: startLine + current.length - 1 });
    current = [];
    chars = 0;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (current.length > 0 && isCode && SYMBOL_LINE.test(line)) flush();
    if (current.length === 0) startLine = i + 1;
    if (line.length > MAX_CHUNK_CHARS) {
      flush();
      for (let p = 0; p < line.length; p += MAX_CHUNK_CHARS) {
        pieces.push({ text: line.slice(p, p + MAX_CHUNK_CHARS), startLine: i + 1, endLine: i + 1 });
      }
      continue;
    }
    if (current.length > 0 && chars + line.length + 1 > MAX_CHUNK_CHARS) {
      flush();
      startLine = i + 1;
    }
    current.push(line);
    chars += line.length + 1;
  }
  flush();
  return pieces.map((piece, chunk) => ({ source, chunk, ...piece, language, hash }));
}

/**
 * 按哈希增量决定要写入的片段与要清理的旧片段；纯函数，不访问 Chroma。
 * @param {IndexRecord[]} records
 * @param {IndexFile[]} files
 * @returns {{ upsert: CodeChunk[], removeIds: string[] }}
 */
export function planIndexRefresh(records, files) {
  /** @type {CodeChunk[]} */
  const upsert = [];
  const keepIds = new Set();
  for (const file of files) {
    const chunks = chunkCode(file.source, file.text, file.extension);
    const hash = chunks[0]?.hash ?? codeHash(file.text);
    for (const chunk of chunks) keepIds.add(codeChunkId(chunk.source, chunk.chunk));
    const old = records.filter((row) => row.source === file.source);
    if (old.length === chunks.length && old.every((row) => row.hash === hash)) continue;
    upsert.push(...chunks);
  }
  return { upsert, removeIds: records.filter((row) => !keepIds.has(row.id)).map((row) => row.id) };
}

/**
 * @typedef {{ path: string, line: number, text: string }} IndexHit
 * @typedef {{ ids: string[], metadatas: Array<Record<string, unknown> | null> }} CollectionRecords
 * @typedef {{ ids: string[], documents: (string | null)[],
 *   metadatas: Array<Record<string, unknown> | null> }} CollectionQueryResult
 * @typedef {object} CodeCollection
 * @property {() => Promise<CollectionRecords>} get
 * @property {(items: { ids: string[], documents: string[], metadatas: Record<string, unknown>[],
 *   embeddings: number[][] }) => Promise<void>} add
 * @property {(options: { ids: string[] }) => Promise<void>} delete
 * @property {(options: { vector: number[], nResults: number }) => Promise<CollectionQueryResult>} query
 */

/** 去重、按路径与行号排序、受 max 限制的混合命中列表。
 * @param {IndexHit[]} vectorHits
 * @param {IndexHit[]} literalHits
 * @param {number} max
 */
export function mergeHits(vectorHits, literalHits, max) {
  const seen = new Set();
  /** @param {IndexHit} a @param {IndexHit} b */
  const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line);
  // 字面命中是精确匹配，排在向量命中之前；组内按路径与行号排序
  return [...literalHits.slice().sort(byPath), ...vectorHits.slice().sort(byPath)]
    .filter((hit) => {
      const key = `${hit.path}:${hit.line}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, Math.max(0, max));
}

/**
 * 创建独立代码集合的索引器。外部服务只经注入的 collection 与 embed 访问，便于离线测试。
 * @param {{ config: import("./config.js").Config,
 *   embed: (texts: string[]) => Promise<number[][]>, collection: CodeCollection,
 *   workspace: ReturnType<typeof import("./workspace.js").createWorkspace> }} options
 */
export function createCodeIndex({ config, embed, collection, workspace }) {
  /** @type {CodeChunk[]} */
  let chunks = [];

  /** 扫描工作区里纳入索引的文本文件，跳过忽略目录、敏感文件、二进制与非 UTF-8 文件。
   * @returns {Promise<IndexFile[]>}
   */
  async function scan() {
    /** @type {IndexFile[]} */
    const files = [];
    const allowed = new Set(config.codeExtensions);
    /** @param {string} rel */
    async function visit(rel) {
      const { absolute } = await workspace.resolvePath(rel);
      const dirents = await fs.readdir(absolute, { withFileTypes: true });
      for (const dirent of dirents) {
        if (dirent.isSymbolicLink()) continue;
        if (IGNORED_DIRS.includes(dirent.name.toLowerCase()) || isSensitiveName(dirent.name)) continue;
        const child = rel === "." ? dirent.name : `${rel}/${dirent.name}`;
        if (dirent.isDirectory()) {
          await visit(child);
          continue;
        }
        const extension = path.extname(dirent.name).toLowerCase();
        if (!allowed.has(extension)) continue;
        try {
          const { absolute: target } = await workspace.resolvePath(child);
          const buffer = await fs.readFile(target);
          if (buffer.length > 1024 * 1024 || buffer.includes(0)) continue;
          const text = buffer.toString("utf8");
          if (!Buffer.from(text, "utf8").equals(buffer)) continue;
          files.push({ source: child, text, extension });
        } catch (err) {
          if (!(err instanceof WorkspaceError)) throw err;
        }
      }
    }
    await visit(".");
    return files.sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0));
  }

  /** 按哈希增量刷新集合，返回更新与清理清单。 */
  async function refresh() {
    const files = await scan();
    const got = await collection.get();
    const records = got.ids.map((id, i) => ({
      id,
      source: String(got.metadatas[i]?.source ?? ""),
      hash: String(got.metadatas[i]?.hash ?? ""),
    }));
    const plan = planIndexRefresh(records, files);
    chunks = files.flatMap((file) => chunkCode(file.source, file.text, file.extension));
    if (plan.upsert.length > 0) {
      const embeddings = await embed(plan.upsert.map((chunk) => chunk.text));
      await collection.add({
        ids: plan.upsert.map((chunk) => codeChunkId(chunk.source, chunk.chunk)),
        documents: plan.upsert.map((chunk) => chunk.text),
        metadatas: plan.upsert.map((chunk) => ({
          source: chunk.source,
          hash: chunk.hash,
          startLine: chunk.startLine,
          endLine: chunk.endLine,
          language: chunk.language,
        })),
        embeddings,
      });
    }
    if (plan.removeIds.length > 0) await collection.delete({ ids: plan.removeIds });
    return {
      updated: [...new Set(plan.upsert.map((chunk) => chunk.source))],
      unchanged: files.length - new Set(plan.upsert.map((chunk) => chunk.source)).size,
      removed: [...new Set(plan.removeIds.map((id) => id.split("#")[0]))],
    };
  }

  /** 取向量命中，失败由调用方转成结构化结果。
   * @param {string} query
   * @param {number} max
   * @returns {Promise<IndexHit[]>}
   */
  async function vectorSearch(query, max) {
    const [vector] = await embed([query]);
    const result = await collection.query({ vector, nResults: max });
    return result.documents.flatMap((document, i) => {
      const meta = result.metadatas[i];
      if (!document || !meta) return [];
      return [{ path: String(meta.source ?? "未知来源"), line: Number(meta.startLine ?? 1), text: document }];
    });
  }

  /** 先取向量结果，再与内存里的字面命中合并；集合故障返回结构化结果而不是抛出。
   * @param {string} query
   * @param {{ max?: number }} [options]
   */
  async function search(query, { max = 10 } = {}) {
    try {
      const vectorHits = await vectorSearch(query, max);
      const literalHits = chunks
        .filter((chunk) => chunk.text.includes(query))
        .map((chunk) => ({ path: chunk.source, line: chunk.startLine, text: chunk.text }));
      return { query, matches: mergeHits(vectorHits, literalHits, max) };
    } catch (err) {
      return { query, matches: [], error: `代码索引检索失败：${errorMessage(err).split("\n")[0]}` };
    }
  }

  return { refresh, search };
}
