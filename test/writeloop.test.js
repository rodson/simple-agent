// 阶段 2 端到端验收：补丁预览、审批、落盘、撤销与拒绝/取消零写入。
// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/core/config.js";
import { createWorkspace } from "../src/core/workspace.js";
import { createCodeAgent } from "../src/core/codeagent.js";
import { createCodeTools } from "../src/core/tools/code.js";
import { fakeChat, toolCall } from "./helpers.js";

/** @type {typeof import("../src/core/exec.js").runProcess} */
const fakeRunProcess = async () => ({
  code: 0,
  stdout: "",
  stderr: "",
  truncated: false,
  timedOut: false,
  killed: false,
});
/** @type {typeof import("../src/core/store.js").search} */
const noHits = async () => [];

/** @param {import("node:test").TestContext} t */
async function 装配(t) {
  const 根 = await fs.mkdtemp(path.join(os.tmpdir(), "写入闭环测试-"));
  t.after(() => fs.rm(根, { recursive: true, force: true }));
  await fs.writeFile(path.join(根, "a.js"), "const 标记 = 1;\n");
  await fs.writeFile(path.join(根, "b.js"), "function 第二个() { return 2; }\n");
  const workspace = createWorkspace({ root: 根 });
  const config = { ...loadConfig({}).config, workspaceDir: 根, maxCodeRounds: 5, maxToolResultChars: 4000 };
  return { 根, workspace, config };
}

/** @param {{ config: any, workspace: any, chat: any, policy?: any }} 参数 */
function 智能体(参数) {
  return createCodeAgent({
    config: 参数.config,
    chat: 参数.chat,
    workspace: 参数.workspace,
    searchLocal: noHits,
    runProcess: fakeRunProcess,
    policy: 参数.policy,
  });
}

/** @param {string} 根 */
async function 快照(根) {
  const 名字 = (await fs.readdir(根)).sort();
  /** @type {{ name: string, text: string, mtimeMs: number }[]} */
  const 文件 = [];
  for (const 名字项 of 名字) {
    const stat = await fs.stat(path.join(根, 名字项));
    文件.push({ name: 名字项, text: await fs.readFile(path.join(根, 名字项), "utf8"), mtimeMs: stat.mtimeMs });
  }
  return 文件;
}

/** @param {string} 文件 @param {string} 旧文本 @param {string} 新文本 */
function 补丁(文件, 旧文本, 新文本) {
  return ["*** 修改文件：" + 文件, "@@", "-" + 旧文本, "+" + 新文本, "*** 结束修改"].join("\n");
}

const 补丁文本 = 补丁("a.js", "标记", "新标记");

test("写入闭环：预览、确认、落盘、事件、变更清单与撤销完整走通", async (t) => {
  const { 根, workspace, config } = await 装配(t);
  const { chat, calls } = fakeChat([
    { tool_calls: [toolCall("read_file", { path: "a.js" })] },
    { tool_calls: [toolCall("apply_patch", { patch: 补丁文本 })] },
    { content: "已改好" },
  ]);
  /** @type {import("../src/core/agent.js").AgentEvent[]} */
  const events = [];
  const agent = 智能体({ config, workspace, chat, policy: { allow: async () => true } });
  const result = await agent.answer("把标记改名", { onDelta: (event) => events.push(event) });
  assert.equal(result.answer, "已改好");
  assert.deepEqual(result.changes, ["a.js"]);
  assert.ok(result.diff.includes("--- a.js"));
  assert.equal(await fs.readFile(path.join(根, "a.js"), "utf8"), "const 新标记 = 1;\n");
  assert.ok(events.some((event) => event.type === "approval_request" && event.text.includes("--- a.js")));
  assert.ok(events.some((event) => event.type === "diff" && event.text.includes("--- a.js")));
  assert.ok(events.some((event) => event.type === "changes" && event.text.includes("a.js")));
  const 工具结果 = calls[2].messages.find(
    (/** @type {import("../src/core/ollama.js").ChatMessage} */ m) =>
      m.role === "tool" && m.tool_name === "apply_patch",
  );
  assert.ok(工具结果?.content.includes("任务快照"));
  assert.deepEqual((await agent.undo()).restored, ["a.js"]);
  assert.equal(await fs.readFile(path.join(根, "a.js"), "utf8"), "const 标记 = 1;\n");
});

test("写入闭环：审批一律拒绝时目录、内容与修改时间都不变", async (t) => {
  const { 根, workspace, config } = await 装配(t);
  const before = await 快照(根);
  const { chat } = fakeChat([
    { tool_calls: [toolCall("read_file", { path: "a.js" })] },
    { tool_calls: [toolCall("apply_patch", { patch: 补丁文本 })] },
    { content: "你拒绝了写入" },
  ]);
  const agent = 智能体({ config, workspace, chat, policy: { allow: async () => false } });
  const result = await agent.answer("把标记改名");
  assert.equal(result.answer, "你拒绝了写入");
  assert.deepEqual(result.changes, []);
  assert.deepEqual(await 快照(根), before);
});

test("写入闭环：两文件批次含越界路径时整体零写入并继续生成", async (t) => {
  const { 根, workspace, config } = await 装配(t);
  const before = await 快照(根);
  const 双块 = [补丁("a.js", "标记", "新标记"), 补丁("../outside", "旧", "新")].join("\n");
  const { chat, calls } = fakeChat([
    { tool_calls: [toolCall("apply_patch", { patch: 双块 })] },
    { content: "写入被拒绝，未做修改" },
  ]);
  const agent = 智能体({ config, workspace, chat, policy: { allow: async () => true } });
  const result = await agent.answer("改两个文件");
  assert.equal(result.answer, "写入被拒绝，未做修改");
  const 工具结果 = calls[1].messages.find(
    (/** @type {import("../src/core/ollama.js").ChatMessage} */ m) => m.role === "tool",
  );
  assert.ok(工具结果?.content.includes("error"));
  assert.deepEqual(await 快照(根), before);
});

test("写入闭环：生成中取消不产生半写入或临时文件", async (t) => {
  const { 根, workspace, config } = await 装配(t);
  const before = await 快照(根);
  const 控制器 = new AbortController();
  /** @type {typeof import("../src/core/ollama.js").chatStream} */
  const chat = async () => {
    控制器.abort();
    return {
      role: /** @type {const} */ ("assistant"),
      content: "",
      thinking: "",
      tool_calls: [toolCall("apply_patch", { patch: 补丁文本 })],
    };
  };
  const agent = createCodeAgent({ config, chat, workspace, searchLocal: noHits, runProcess: fakeRunProcess });
  await assert.rejects(
    agent.answer("把标记改名", { signal: 控制器.signal }),
    (err) => err instanceof Error && err.name === "AbortError",
  );
  assert.deepEqual(await 快照(根), before);
  assert.ok(!(await fs.readdir(根)).some((名字) => 名字.endsWith(".tmp")));
});

test("写入闭环：工具集恰为六只读两写入一执行，无网络标签", async (t) => {
  const { workspace, config } = await 装配(t);
  const tools = createCodeTools({ workspace, config, searchLocal: noHits, runProcess: fakeRunProcess });
  assert.equal(Object.keys(tools).length, 10);
  assert.equal(Object.values(tools).filter((tool) => tool.permission === "read").length, 7);
  assert.equal(Object.values(tools).filter((tool) => tool.permission === "write").length, 2);
  assert.equal(Object.values(tools).filter((tool) => tool.permission === "exec").length, 1);
  assert.ok(Object.values(tools).every((tool) => tool.permission !== "network"));
});
