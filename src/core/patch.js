// @ts-check
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { errorMessage } from "./errors.js";
import { WorkspaceError } from "./workspace.js";

/**
 * @typedef {{ path: string, oldText: string, newText: string }} PatchBlock
 * @typedef {{ blocks?: PatchBlock[], error?: string }} ParseResult
 */

const 块头 = "*** 修改文件：";
const 块尾 = "*** 结束修改";

/**
 * 解析规格自定义的「文件路径 + 旧文本块 + 新文本块」补丁格式。
 * 格式错误一律返回结构化错误，交由模型重试；路径是否合法留给写入工具校验。
 * @param {string} text
 * @returns {ParseResult}
 */
export function parsePatch(text) {
  /** @type {PatchBlock[]} */
  const blocks = [];
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {{ path: string, old: string[], next: string[], sawOld: boolean, sawNew: boolean } | null} */
  let current = null;

  for (const line of String(text ?? "").split("\n")) {
    if (line.startsWith(块头)) {
      if (current) return { error: `补丁块 ${current.path} 缺少 ${块尾}` };
      const path = line.slice(块头.length).trim();
      if (!path) return { error: "补丁块缺少文件路径" };
      if (seen.has(path)) return { error: `补丁里重复声明文件：${path}` };
      seen.add(path);
      current = { path, old: [], next: [], sawOld: false, sawNew: false };
    } else if (line === 块尾) {
      if (!current) return { error: `结束标记没有对应的补丁块` };
      if (!current.sawOld || !current.sawNew) return { error: `补丁块 ${current.path} 缺少 - 或 + 行` };
      blocks.push({ path: current.path, oldText: current.old.join("\n"), newText: current.next.join("\n") });
      current = null;
    } else if (line === "@@") {
      if (!current) return { error: "@@ 没有对应的补丁块" };
    } else if (current && line.startsWith("-")) {
      current.sawOld = true;
      current.old.push(line.slice(1));
    } else if (current && line.startsWith("+")) {
      current.sawNew = true;
      current.next.push(line.slice(1));
    } else if (line.trim() !== "") {
      return {
        error: `补丁格式无法识别：${line.slice(0, 80)}；正确格式：*** 修改文件：路径 / @@ / -旧文本 / +新文本 / *** 结束修改`,
      };
    }
  }
  if (current) return { error: `补丁块 ${current.path} 缺少 ${块尾}` };
  if (blocks.length === 0) return { error: "补丁里没有任何修改块" };
  return { blocks };
}

/**
 * 把补丁块拼成可预览的差异文本；纯函数，不打印到终端。
 * @param {PatchBlock[]} blocks
 */
export function formatDiff(blocks) {
  return blocks
    .map(({ path, oldText, newText }) =>
      [
        `--- ${path}`,
        `+++ ${path}`,
        ...(oldText === "" ? [] : oldText.split("\n").map((line) => `-${line}`)),
        ...(newText === "" ? [] : newText.split("\n").map((line) => `+${line}`)),
      ].join("\n"),
    )
    .join("\n");
}

/** @typedef {{ path: string, before: string | null, after: string }} FileChange */

/**
 * 在内存里做一次搜索替换：旧文本为空表示整文件替换，否则要求唯一匹配。
 * @param {string} content
 * @param {string} oldText
 * @param {string} newText
 * @returns {string | { error: string }}
 */
export function applyChange(content, oldText, newText) {
  if (oldText === "") return { error: "旧文本不能为空（空串无法唯一匹配）" };
  const count = content.split(oldText).length - 1;
  if (count !== 1)
    return { error: count === 0 ? "旧文本在文件中不存在" : `旧文本在文件中出现 ${count} 次，必须唯一匹配` };
  const at = content.indexOf(oldText);
  // 用切片拼接而非 replace：新文本里的 $$、$&、$' 等必须按字面落盘
  return content.slice(0, at) + newText + content.slice(at + oldText.length);
}

/** 原子写一个文件：同目录临时文件 + 重命名，保留权限，可按需恢复修改时间。
 * @param {string} absolute
 * @param {string} content
 * @param {{ mode?: number, atimeMs?: number, mtimeMs?: number }} [options]
 */
async function atomicWrite(absolute, content, options = {}) {
  const before = await fs.stat(absolute).catch(() => null);
  const mode = options.mode ?? (before ? before.mode & 0o777 : undefined);
  const temp = path.join(path.dirname(absolute), `.${path.basename(absolute)}.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temp, content);
    if (mode !== undefined) await fs.chmod(temp, mode);
    await fs.rename(temp, absolute);
    if (options.mtimeMs !== undefined) {
      await fs.utimes(absolute, (options.atimeMs ?? options.mtimeMs) / 1000, options.mtimeMs / 1000);
    }
  } finally {
    await fs.rm(temp, { force: true });
  }
}

/**
 * 两阶段把一个补丁批次落盘：先在内存里算完所有结果，再逐个原子写；
 * 中途失败或取消则把已写文件还原为原内容，保证零半写入。
 * @param {{ workspace: ReturnType<typeof import("./workspace.js").createWorkspace>,
 *   blocks: PatchBlock[], signal?: AbortSignal }} options
 * @returns {Promise<{ changes?: FileChange[], error?: string }>}
 */
export async function applyPatchBatch({ workspace, blocks, signal }) {
  if (signal?.aborted) return { error: "已取消，未写入任何文件" };
  /** @type {{ path: string, absolute: string, before: string, after: string }[]} */
  const planned = [];
  /** @type {Set<string>} */
  const seen = new Set();

  for (const block of blocks) {
    /** @type {import("./workspace.js").ResolvedPath} */
    let resolved;
    try {
      resolved = await workspace.resolvePath(block.path);
    } catch (err) {
      if (err instanceof WorkspaceError) return { error: err.message };
      return { error: `路径校验失败：${errorMessage(err).split("\n")[0]}` };
    }
    if (seen.has(resolved.relative)) return { error: `补丁里重复声明文件：${resolved.relative}` };
    seen.add(resolved.relative);
    /** @type {string} */
    let before;
    try {
      const buffer = await fs.readFile(resolved.absolute);
      if (buffer.includes(0)) return { error: `${resolved.relative}：二进制文件，拒绝修改` };
      before = buffer.toString("utf8");
      if (!Buffer.from(before, "utf8").equals(buffer)) {
        return { error: `${resolved.relative}：非 UTF-8 文本，拒绝修改` };
      }
    } catch (err) {
      return { error: `读取文件失败：${errorMessage(err).split("\n")[0]}` };
    }
    const after = applyChange(before, block.oldText, block.newText);
    if (typeof after !== "string") return { error: `${resolved.relative}：${after.error}` };
    planned.push({ path: resolved.relative, absolute: resolved.absolute, before, after });
  }

  /** @type {{ absolute: string, before: string, atimeMs: number, mtimeMs: number }[]} */
  const written = [];
  /** 把已经落盘的文件整体还原，失败原因一并返回。
   * @param {string} reason
   */
  const rollback = async (reason) => {
    /** @type {string[]} */
    const failures = [];
    for (const item of written.reverse()) {
      try {
        await atomicWrite(item.absolute, item.before, { atimeMs: item.atimeMs, mtimeMs: item.mtimeMs });
      } catch (err) {
        failures.push(errorMessage(err).split("\n")[0]);
      }
    }
    return { error: failures.length > 0 ? `${reason}；回滚失败：${failures.join("、")}` : reason };
  };

  for (const item of planned) {
    if (signal?.aborted) return rollback("已取消，已还原本次写入");
    try {
      await workspace.resolvePath(item.path); // 校验与写入之间再查一次，防止路径被换成符号链接
      if (signal?.aborted) return rollback("已取消，已还原本次写入");
      const stat = await fs.lstat(item.absolute);
      if (stat.isSymbolicLink()) return rollback(`${item.path} 是符号链接，拒绝写入`);
      const beforeStat = await fs.stat(item.absolute);
      await atomicWrite(item.absolute, item.after);
      written.push({
        absolute: item.absolute,
        before: item.before,
        atimeMs: beforeStat.atimeMs,
        mtimeMs: beforeStat.mtimeMs,
      });
    } catch (err) {
      return rollback(`写入失败：${errorMessage(err).split("\n")[0]}`);
    }
  }
  return {
    changes: planned.map(({ path: relative, before, after }) => ({ path: relative, before, after })),
  };
}
