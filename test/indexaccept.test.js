// 阶段 4 度量验收：以本仓库源码为样本，测命中率与上下文占用；外部服务全部注入假实现。
// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/core/config.js";
import { createWorkspace } from "../src/core/workspace.js";
import { chunkCode, createCodeIndex, mergeHits } from "../src/core/codeindex.js";
import { fitMessages } from "../src/core/context.js";

const 仓库根 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** 内存假集合。 */
function 假集合() {
  /** @type {Map<string, { document: string, metadata: Record<string, unknown> }>} */
  const 记录 = new Map();
  return {
    记录,
    get: async () => ({ ids: [...记录.keys()], metadatas: [...记录.values()].map((项) => 项.metadata) }),
    add: async (/** @type {any} */ 参数) => {
      for (let i = 0; i < 参数.ids.length; i++) {
        记录.set(参数.ids[i], { document: 参数.documents[i], metadata: 参数.metadatas[i] });
      }
    },
    delete: async (/** @type {any} */ 参数) => {
      for (const id of 参数.ids) 记录.delete(id);
    },
    query: async (/** @type {any} */ 参数) => {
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
const 假embed = async (文本) => 文本.map((项) => [项.length, 项.includes("createCodeAgent") ? 1 : 0]);

/** @param {import("../src/core/ollama.js").ChatMessage[]} messages */
const 长度 = (messages) => messages.reduce((sum, message) => sum + message.content.length, 0);

test("阶段4度量：本仓库源码切块、命中率与上下文占用可度量且不超预算", async () => {
  const config = { ...loadConfig({}).config, workspaceDir: 仓库根, codeExtensions: [".js"] };
  const workspace = createWorkspace({ root: 仓库根 });
  const 源码 = await fs.readFile(path.join(仓库根, "src/core/codeagent.js"), "utf8");
  const 切块 = chunkCode("src/core/codeagent.js", 源码, ".js");
  assert.ok(切块.length >= 3);
  assert.ok(切块.some((块) => 块.text.includes("createCodeAgent")));

  const 集合 = 假集合();
  const 索引 = createCodeIndex({ config, embed: 假embed, collection: 集合, workspace });
  const 报告 = await 索引.refresh();
  assert.ok(报告.updated.some((文件) => 文件.startsWith("src/core/")));
  assert.ok(集合.记录.size >= 20);

  const 结果 = await 索引.search("createCodeAgent", { max: 100 });
  const 期望 = [
    "src/cli/code.js",
    "src/core/codeagent.js",
    "test/codeagent.test.js",
    "test/verifyloop.test.js",
    "test/writeloop.test.js",
  ];
  const 命中路径 = new Set(结果.matches.map((命中) => 命中.path));
  const 命中数 = 期望.filter((文件) => 命中路径.has(文件)).length;
  assert.ok(命中数 >= 4, `相关文件命中率不足：${命中数}/5`);
  assert.ok(mergeHits(结果.matches, [], 10).length <= 10);
  assert.ok(结果.matches.every((命中) => 命中.line >= 1));

  /** @type {import("../src/core/ollama.js").ChatMessage[]} */
  const 样本 = [
    { role: "system", content: "系统提示词" },
    { role: "system", content: `预加载资料${"字".repeat(600)}` },
    { role: "user", content: "标记在哪？" },
    { role: "tool", tool_name: "read_file", content: `早期结果${"字".repeat(600)}` },
    { role: "tool", tool_name: "run_command", content: "当前失败信息" },
    { role: "user", content: "请直接给出最终答案" },
  ];
  const 压缩前 = 长度(样本);
  const 压缩后 = 长度(fitMessages(样本, 400));
  assert.ok(压缩后 < 压缩前);
  assert.ok(fitMessages(样本, 400).some((消息) => 消息.content.includes("当前失败信息")));

  const 度量 = [
    `样本：本仓库 ${报告.updated.length} 个源码文件，${集合.记录.size} 个片段`,
    `命中率：createCodeAgent 相关文件 ${命中数}/5`,
    `上下文占用：压缩前 ${压缩前} 字符，压缩后 ${压缩后} 字符，预算 400 字符`,
  ].join("\n");
  await fs.writeFile(
    new URL("../.superpowers/sdd/2026-12-07-编码助手阶段4-上下文与索引/index-metrics.log", import.meta.url),
    `${度量}\n`,
  );
  assert.ok(度量.includes("命中率"));
});
