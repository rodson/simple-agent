// 阶段 3 验证与修复循环的行为测试：假模型、假审批与假子进程。
// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/core/config.js";
import { createWorkspace } from "../src/core/workspace.js";
import { createCodeAgent } from "../src/core/codeagent.js";
import { runProcess } from "../src/core/exec.js";
import { fakeChat, toolCall } from "./helpers.js";

/** @type {typeof import("../src/core/store.js").search} */
const noHits = async () => [];

/** @param {string} 旧文本 @param {string} 新文本 */
function 补丁(旧文本, 新文本) {
  return ["*** 修改文件：a.js", "@@", "-" + 旧文本, "+" + 新文本, "*** 结束修改"].join("\n");
}

/** @param {string} 旧文本 @param {string} 新文本 */
function 替换补丁(旧文本, 新文本) {
  return ["*** 修改文件：a.test.js", "@@", "-" + 旧文本, "+" + 新文本, "*** 结束修改"].join("\n");
}

/**
 * @param {import("node:test").TestContext} t
 * @param {{ 结果?: Array<{ code: number | null, stdout: string, timedOut?: boolean }>, maxCodeRounds?: number }} [选项]
 */
async function 装配(t, 选项 = {}) {
  const 根 = await fs.mkdtemp(path.join(os.tmpdir(), "验证闭环测试-"));
  t.after(() => fs.rm(根, { recursive: true, force: true }));
  await fs.writeFile(path.join(根, "a.js"), "const 标记 = 1;\n");
  const workspace = createWorkspace({ root: 根 });
  const config = {
    ...loadConfig({}).config,
    workspaceDir: 根,
    maxCodeRounds: 选项.maxCodeRounds ?? 3,
    maxToolResultChars: 2000,
    verifyCommand: "npm run check",
  };
  /** @type {import("../src/core/exec.js").ProcessOptions[]} */
  const 进程调用 = [];
  let 第几次验证 = 0;
  /** @type {typeof import("../src/core/exec.js").runProcess} */
  const runProcess = async (参数) => {
    进程调用.push(参数);
    if (参数.args?.join(" ") !== "run check") {
      return { code: 0, stdout: "", stderr: "", truncated: false, timedOut: false, killed: false };
    }
    const 预定 = 选项.结果?.[Math.min(第几次验证, (选项.结果?.length ?? 1) - 1)];
    第几次验证++;
    return {
      code: 预定?.code ?? 0,
      stdout: 预定?.stdout ?? "检查通过\n",
      stderr: "",
      truncated: false,
      timedOut: 预定?.timedOut ?? false,
      killed: false,
    };
  };
  return { 根, config, workspace, runProcess, 进程调用, 验证次数: () => 第几次验证 };
}

/**
 * @param {{ config: any, workspace: any, runProcess: any, chat: any, policy?: any }} 参数
 */
function 智能体(参数) {
  return createCodeAgent({
    config: 参数.config,
    chat: 参数.chat,
    workspace: 参数.workspace,
    searchLocal: noHits,
    runProcess: 参数.runProcess,
    policy: 参数.policy ?? { allow: async () => true },
  });
}

test("验证闭环：写入后自动验证，通过时如实给出结果", async (t) => {
  const 环境 = await 装配(t);
  const { chat, calls } = fakeChat([
    { tool_calls: [toolCall("apply_patch", { patch: 补丁("标记", "新标记") })] },
    { content: "已改好" },
  ]);
  /** @type {import("../src/core/agent.js").AgentEvent[]} */
  const events = [];
  const agent = 智能体({ ...环境, chat });
  const result = await agent.answer("把标记改名", { onDelta: (event) => events.push(event) });
  assert.equal(result.answer, "已改好");
  assert.equal(result.verified, true);
  assert.ok(result.verifyResult.includes("验证通过"));
  assert.equal(环境.验证次数(), 1);
  assert.ok(events.some((event) => event.type === "approval_request" && event.text.includes("npm run check")));
  assert.equal(calls.length, 2);
});

test("验证闭环：失败信息交还模型，修复后第二次验证通过", async (t) => {
  const 环境 = await 装配(t, {
    结果: [
      { code: 1, stdout: "测试失败：期望 1 得到 2" },
      { code: 0, stdout: "检查通过\n" },
    ],
  });
  const { chat, calls } = fakeChat([
    { tool_calls: [toolCall("apply_patch", { patch: 补丁("标记", "新标记") })] },
    { tool_calls: [toolCall("apply_patch", { patch: 补丁("新标记", "再改") })] },
    { content: "已修复" },
  ]);
  const agent = 智能体({ ...环境, chat });
  const result = await agent.answer("把标记改名");
  assert.equal(result.verified, true);
  assert.ok(result.verifyResult.includes("验证通过"));
  assert.equal(环境.验证次数(), 2);
  const 失败消息 = calls[1].messages.find(
    (/** @type {import("../src/core/ollama.js").ChatMessage} */ m) =>
      m.role === "tool" && m.content.includes("测试失败"),
  );
  assert.ok(失败消息);
});

test("验证闭环：一直失败到轮数上限时收尾提示与提示事件如实说明", async (t) => {
  const 环境 = await 装配(t, { 结果: [{ code: 1, stdout: "仍然失败" }], maxCodeRounds: 2 });
  const { chat, calls } = fakeChat([
    { tool_calls: [toolCall("apply_patch", { patch: 补丁("标记", "新标记") })] },
    { tool_calls: [toolCall("apply_patch", { patch: 补丁("新标记", "再改") })] },
    { content: "未通过，未完成" },
  ]);
  /** @type {import("../src/core/agent.js").AgentEvent[]} */
  const events = [];
  const agent = 智能体({ ...环境, chat });
  const result = await agent.answer("把标记改名", { onDelta: (event) => events.push(event) });
  assert.equal(result.verified, false);
  assert.ok(result.verifyResult.includes("验证未通过"));
  assert.equal(calls.length, 3);
  assert.equal(calls[2].tools, undefined);
  assert.ok(calls[2].messages.at(-1)?.content.includes("本次验证未通过"));
  assert.ok(events.some((event) => event.type === "notice" && event.text.includes("已达到工具轮数上限 2")));
  assert.ok(!result.answer.includes("已完成"));
});

test("验证闭环：验证命令超时时不宣称完成", async (t) => {
  const 环境 = await 装配(t, { 结果: [{ code: null, stdout: "", timedOut: true }] });
  const { chat } = fakeChat([
    { tool_calls: [toolCall("apply_patch", { patch: 补丁("标记", "新标记") })] },
    { content: "验证超时，未完成" },
  ]);
  const agent = 智能体({ ...环境, chat });
  const result = await agent.answer("把标记改名");
  assert.equal(result.verified, false);
  assert.ok(result.verifyResult.includes("超时"));
  assert.ok(!result.answer.includes("已完成"));
});

test("验证闭环：审批拒绝执行验证时零调用且错误交还模型", async (t) => {
  const 环境 = await 装配(t);
  const { chat, calls } = fakeChat([
    { tool_calls: [toolCall("apply_patch", { patch: 补丁("标记", "新标记") })] },
    { content: "验证未获批" },
  ]);
  const agent = 智能体({
    ...环境,
    chat,
    policy: { allow: async (/** @type {any} */ req) => req.permission !== "exec" },
  });
  const result = await agent.answer("把标记改名");
  assert.equal(result.verified, false);
  assert.equal(环境.验证次数(), 0);
  assert.ok(环境.进程调用.every((调用) => 调用.args?.join(" ") !== "run check"));
  const 拒绝消息 = calls[1].messages.find(
    (/** @type {import("../src/core/ollama.js").ChatMessage} */ m) =>
      m.role === "tool" && m.content.includes("用户拒绝执行该工具"),
  );
  assert.ok(拒绝消息);
});

test("验证闭环：真实子进程跑失败测试后修到通过", async (t) => {
  const 根 = await fs.mkdtemp(path.join(os.tmpdir(), "真实验证测试-"));
  t.after(() => fs.rm(根, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(根, "a.test.js"),
    "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('示例', () => assert.equal(1, 3));\n",
  );
  const workspace = createWorkspace({ root: 根 });
  const config = {
    ...loadConfig({}).config,
    workspaceDir: 根,
    maxCodeRounds: 4,
    maxToolResultChars: 4000,
    verifyCommand: "node --test a.test.js",
  };
  const 真实进程 = runProcess;
  let 验证次数 = 0;
  /** @type {typeof runProcess} */
  const 包装进程 = async (参数) => {
    if (参数.args?.join(" ") === "--test a.test.js") 验证次数++;
    return 真实进程(参数);
  };
  const { chat } = fakeChat([
    { tool_calls: [toolCall("apply_patch", { patch: 替换补丁("assert.equal(1, 3)", "assert.equal(1, 2)") })] },
    { tool_calls: [toolCall("apply_patch", { patch: 替换补丁("assert.equal(1, 2)", "assert.equal(1, 1)") })] },
    { content: "已修复" },
  ]);
  const agent = createCodeAgent({
    config,
    chat,
    workspace,
    searchLocal: noHits,
    runProcess: 包装进程,
    policy: { allow: async () => true },
  });
  const result = await agent.answer("修好这个测试");
  assert.equal(result.answer, "已修复");
  assert.equal(result.verified, true);
  assert.ok(result.verifyResult.includes("验证通过"));
  assert.equal(验证次数, 2);
  assert.ok((await fs.readFile(path.join(根, "a.test.js"), "utf8")).includes("assert.equal(1, 1)"));
});
