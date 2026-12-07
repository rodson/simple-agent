// 代码索引切块与哈希增量的单元测试：纯函数，不依赖外部服务。
// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/core/config.js";
import { createWorkspace } from "../src/core/workspace.js";
import { chunkCode, planIndexRefresh, createCodeIndex, mergeHits } from "../src/core/codeindex.js";

const 多函数 = [
  "export function 甲() {",
  "  return 1;",
  "}",
  "",
  "class 乙 {",
  "  方法() {}",
  "}",
  "",
  "async function 丙() {",
  "  return 3;",
  "}",
].join("\n");

test("chunkCode：按符号起始行切块，元数据带行号、语言与哈希", () => {
  const 块 = chunkCode("src/a.js", 多函数, ".js");
  assert.ok(块.length >= 3);
  assert.equal(块[0].source, "src/a.js");
  assert.equal(块[0].chunk, 0);
  assert.equal(块[0].startLine, 1);
  assert.equal(块.at(-1)?.endLine, 11);
  for (const 项 of 块) {
    assert.equal(项.language, "javascript");
    assert.ok(项.text.length <= 1200);
    assert.ok(项.startLine <= 项.endLine);
    assert.equal(项.hash, 块[0].hash);
  }
  for (let i = 1; i < 块.length; i++) assert.ok(块[i].startLine <= 块[i - 1].endLine + 1);
});

test("chunkCode：其他语言各给一块，空文件返回空数组，超长块再按行拆", () => {
  assert.equal(chunkCode("a.ts", "const 值: number = 1;\n", ".ts")[0].language, "typescript");
  assert.equal(chunkCode("a.json", '{"键":1}\n', ".json").length, 1);
  assert.equal(chunkCode("a.md", "# 标题\n", ".md")[0].language, "markdown");
  assert.deepEqual(chunkCode("a.js", "", ".js"), []);
  const 超长 = Array.from({ length: 300 }, (_, i) => `const 第${i}行 = ${"字".repeat(20)};`).join("\n");
  const 块 = chunkCode("src/long.js", 超长, ".js");
  assert.ok(块.length > 1);
  assert.ok(块.every((项) => 项.text.length <= 1200));
});

test("chunkCode：同一内容哈希一致，改一个字哈希变化", () => {
  assert.equal(chunkCode("a.js", 多函数, ".js")[0].hash, chunkCode("b.js", 多函数, ".js")[0].hash);
  assert.notEqual(chunkCode("a.js", 多函数, ".js")[0].hash, chunkCode("a.js", 多函数 + "\n", ".js")[0].hash);
});

test("planIndexRefresh：未变跳过、已变整组替换、已删除清理", () => {
  const 甲文本 = "function 甲() { return 1; }\n";
  const 乙新文本 = "function 乙() { return 2; }\n";
  const 甲哈希 = chunkCode("src/a.js", 甲文本, ".js")[0].hash;
  const 乙旧哈希 = chunkCode("src/b.js", "function 乙() { return 0; }\n", ".js")[0].hash;
  const 记录 = [
    { id: "src/a.js#0", source: "src/a.js", hash: 甲哈希 },
    { id: "src/b.js#0", source: "src/b.js", hash: 乙旧哈希 },
    { id: "src/gone.js#0", source: "src/gone.js", hash: "旧值" },
  ];
  const 计划 = planIndexRefresh(记录, [
    { source: "src/a.js", text: 甲文本, extension: ".js" },
    { source: "src/b.js", text: 乙新文本, extension: ".js" },
  ]);
  assert.ok(计划.upsert.length > 0);
  assert.ok(计划.upsert.every((块) => 块.source === "src/b.js"));
  assert.ok(计划.removeIds.includes("src/gone.js#0"));
  assert.ok(!计划.removeIds.includes("src/a.js#0"));
});

/** 内存假集合：只实现 createCodeIndex 需要的四个方法。
 * @param {{ failQuery?: boolean }} [选项]
 */
function 假集合(选项 = {}) {
  /** @type {Map<string, { document: string, metadata: Record<string, unknown>, embedding: number[] }>} */
  const 记录 = new Map();
  /** @type {string[]} */
  const 删除列表 = [];
  /** @type {string[]} */
  const 新增列表 = [];
  return {
    记录,
    删除: 删除列表,
    新增: 新增列表,
    get: async () => ({
      ids: [...记录.keys()],
      metadatas: [...记录.values()].map((项) => 项.metadata),
    }),
    add: async (/** @type {any} */ 参数) => {
      for (let i = 0; i < 参数.ids.length; i++) {
        记录.set(参数.ids[i], {
          document: 参数.documents[i],
          metadata: 参数.metadatas[i],
          embedding: 参数.embeddings[i],
        });
        新增列表.push(参数.ids[i]);
      }
    },
    delete: async (/** @type {any} */ 参数) => {
      for (const id of 参数.ids) {
        记录.delete(id);
        删除列表.push(id);
      }
    },
    query: async (/** @type {any} */ 参数) => {
      if (选项.failQuery) throw new Error("集合不可达");
      const 全部 = [...记录.entries()].slice(0, 参数.nResults);
      return {
        ids: 全部.map(([id]) => id),
        documents: 全部.map(([, 项]) => 项.document),
        metadatas: 全部.map(([, 项]) => 项.metadata),
      };
    },
  };
}

/** @param {string[]} 文本 */
const 假embed = async (文本) => 文本.map((项) => [项.length, 项.charCodeAt(0) || 0]);

/** @param {import("node:test").TestContext} t */
async function 临时工作区(t) {
  const 根 = await fs.mkdtemp(path.join(os.tmpdir(), "代码索引测试-"));
  t.after(() => fs.rm(根, { recursive: true, force: true }));
  const workspace = createWorkspace({ root: 根 });
  const config = { ...loadConfig({}).config, workspaceDir: 根, codeExtensions: [".js", ".ts"] };
  return { 根, workspace, config };
}

test("createCodeIndex：首次刷新写入片段，二次刷新跳过未变文件", async (t) => {
  const { 根, workspace, config } = await 临时工作区(t);
  await fs.writeFile(path.join(根, "a.js"), "function 甲() { return 1; }\n");
  const 集合 = 假集合();
  const 索引 = createCodeIndex({ config, embed: 假embed, collection: 集合, workspace });
  const 首次 = await 索引.refresh();
  assert.deepEqual(首次.updated, ["a.js"]);
  assert.ok(集合.记录.size > 0);
  const 二次 = await 索引.refresh();
  assert.deepEqual(二次.updated, []);
  assert.equal(二次.unchanged, 1);
  assert.equal(集合.新增.length, 集合.记录.size);
});

test("createCodeIndex：删除文件后清理旧片段", async (t) => {
  const { 根, workspace, config } = await 临时工作区(t);
  await fs.writeFile(path.join(根, "a.js"), "function 甲() { return 1; }\n");
  await fs.writeFile(path.join(根, "b.js"), "function 乙() { return 2; }\n");
  const 集合 = 假集合();
  const 索引 = createCodeIndex({ config, embed: 假embed, collection: 集合, workspace });
  await 索引.refresh();
  await fs.rm(path.join(根, "b.js"));
  const 结果 = await 索引.refresh();
  assert.ok(结果.removed.includes("b.js"));
  assert.ok(集合.删除.includes("b.js#0"));
});

test("createCodeIndex：混合检索合并向量与字面命中，集合故障不抛出", async (t) => {
  const { 根, workspace, config } = await 临时工作区(t);
  await fs.writeFile(path.join(根, "a.js"), "function createCodeAgent() { return 1; }\n");
  const 索引 = createCodeIndex({ config, embed: 假embed, collection: 假集合(), workspace });
  await 索引.refresh();
  const 结果 = await 索引.search("createCodeAgent", { max: 10 });
  assert.equal(结果.query, "createCodeAgent");
  assert.ok(结果.matches.some((命中) => 命中.path === "a.js" && 命中.text.includes("createCodeAgent")));
  const 故障 = createCodeIndex({ config, embed: 假embed, collection: 假集合({ failQuery: true }), workspace });
  await 故障.refresh();
  const 兜底 = await 故障.search("甲");
  assert.deepEqual(兜底.matches, []);
  assert.ok(兜底.error);
});

test("mergeHits：去重、按路径行号排序并受 max 限制", () => {
  const 向量 = [
    { path: "b.js", line: 2, text: "乙" },
    { path: "a.js", line: 1, text: "甲" },
  ];
  const 字面 = [
    { path: "a.js", line: 1, text: "甲" },
    { path: "a.js", line: 3, text: "丙" },
  ];
  assert.deepEqual(mergeHits(向量, 字面, 10), [
    { path: "a.js", line: 1, text: "甲" },
    { path: "a.js", line: 3, text: "丙" },
    { path: "b.js", line: 2, text: "乙" },
  ]);
  assert.equal(mergeHits(向量, 字面, 2).length, 2);
});
