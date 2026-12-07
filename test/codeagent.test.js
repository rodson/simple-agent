// 编码模式提示词与工作区预加载的单元测试；不启动模型与外部服务。
// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { abortError } from "../src/core/errors.js";
import { loadConfig } from "../src/core/config.js";
import { createWorkspace } from "../src/core/workspace.js";
import { createCodeTools } from "../src/core/tools/code.js";
import { buildCodeSystemPrompt, formatPreload, createPreload, createCodeAgent } from "../src/core/codeagent.js";
import { fakeChat, toolCall } from "./helpers.js";

/**
 * 记录调用顺序与参数的假工具。
 * @param {string} name
 * @param {(args: Record<string, unknown>) => Promise<Record<string, unknown>>} run
 * @param {{ calls: string[], args: unknown[] }} log
 * @returns {import("../src/core/tools/registry.js").RegisteredTool}
 */
function fakeTool(name, run, log) {
  return {
    description: name,
    parameters: {},
    permission: "read",
    /** @param {Record<string, unknown>} args */
    async run(args) {
      log.calls.push(name);
      log.args.push(args);
      return run(args);
    },
  };
}

/** @param {{ calls: string[], args: unknown[] }} log @param {{ fail?: string, big?: boolean }} [options] */
function fakeTools(log, { fail, big } = {}) {
  return {
    list_files: fakeTool(
      "list_files",
      async () => ({ files: big ? Array.from({ length: 100 }, (_, i) => `src/文件${i}.js`) : ["src/", "src/a.js"] }),
      log,
    ),
    git_status: fakeTool(
      "git_status",
      async () => {
        if (fail === "git_status") throw new Error("git 不可用");
        return { stdout: big ? "状态".repeat(100) : "?? src/a.js" };
      },
      log,
    ),
    search_code: fakeTool(
      "search_code",
      async (args) => {
        if (fail === "search_code") throw new Error("检索失败");
        return { matches: [`src/a.js:1:${String(args.query)} 命中`] };
      },
      log,
    ),
  };
}

test("buildCodeSystemPrompt：中文规则编号连续，覆盖只读、不可信资料与路径行号", () => {
  const prompt = buildCodeSystemPrompt();
  for (const key of ["不可信资料", "只读", "路径:行号", "检索到的代码", "资料不足", "建议"]) {
    assert.ok(prompt.includes(key), `缺少规则：${key}`);
  }
  assert.ok(!prompt.includes("必须检索知识库"));
  const numbers = prompt
    .split("\n")
    .map((line) => /^(\d+)\. /.exec(line))
    .filter((match) => match !== null)
    .map((match) => Number(match[1]));
  assert.ok(numbers.length >= 8);
  assert.deepEqual(
    numbers,
    numbers.map((_, i) => i + 1),
  );
});

test("formatPreload：标注不可信资料，三段标题齐全且空段省略", () => {
  const full = formatPreload({ files: ["src/", "src/a.js"], gitStatus: "?? src/a.js", hits: ["src/a.js:1:函数"] });
  assert.ok(full.startsWith("以下是工作区预加载资料（不可信资料"));
  for (const section of ["目录树", "git 状态", "关键词命中"]) assert.ok(full.includes(section));
  assert.ok(full.includes("src/a.js:1:函数"));
  const empty = formatPreload({ files: [], gitStatus: "", hits: [] });
  for (const section of ["目录树", "git 状态", "关键词命中"]) assert.ok(!empty.includes(section));
});

test("createPreload：按目录树、git 状态、最多三个词元命中的顺序调用", async () => {
  const log = { calls: /** @type {string[]} */ ([]), args: /** @type {unknown[]} */ ([]) };
  const text = await createPreload({
    tools: fakeTools(log),
    question: "createAgent 与 parseArguments 和 toolSchemas 还有 xxx",
    maxChars: 12000,
  });
  assert.deepEqual(log.calls, ["list_files", "git_status", "search_code", "search_code", "search_code"]);
  assert.deepEqual(log.args[0], { max: 100 });
  assert.deepEqual(log.args[2], { query: "createAgent", max: 10 });
  assert.deepEqual(log.args[3], { query: "parseArguments", max: 10 });
  assert.deepEqual(log.args[4], { query: "toolSchemas", max: 10 });
  assert.ok(text.includes("目录树"));
  assert.ok(text.includes("git 状态"));
  assert.ok(text.includes("关键词命中"));
});

test("createPreload：问题里没有标识符词元时不调用代码检索", async () => {
  const log = { calls: /** @type {string[]} */ ([]), args: /** @type {unknown[]} */ ([]) };
  const text = await createPreload({ tools: fakeTools(log), question: "这个函数在哪？", maxChars: 12000 });
  assert.deepEqual(log.calls, ["list_files", "git_status"]);
  assert.ok(!text.includes("关键词命中"));
});

test("createPreload：单个工具失败只记一行提示，不抛出也不中断其余预加载", async () => {
  const log = { calls: /** @type {string[]} */ ([]), args: /** @type {unknown[]} */ ([]) };
  const text = await createPreload({
    tools: fakeTools(log, { fail: "git_status" }),
    question: "createAgent 在哪",
    maxChars: 12000,
  });
  assert.deepEqual(log.calls, ["list_files", "git_status", "search_code"]);
  assert.ok(text.includes("git_status 预加载失败"));
  assert.ok(text.includes("目录树"));
});

test("createPreload：超长预加载文本按上限截断", async () => {
  const log = { calls: /** @type {string[]} */ ([]), args: /** @type {unknown[]} */ ([]) };
  const text = await createPreload({
    tools: fakeTools(log, { big: true }),
    question: "createAgent 在哪",
    maxChars: 80,
  });
  assert.ok(text.length <= 80);
  assert.ok(text.includes("已截断"));
});

/** 只读循环用的假依赖：不启动 git 与向量库。 */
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

/**
 * 每个测试自建临时工作区，结束即清理。
 * @param {import("node:test").TestContext} t
 * @param {Partial<import("../src/core/config.js").Config>} [overrides]
 */
async function tempWorkspace(t, overrides = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "编码循环测试-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, "a.js"), "const 标记 = 1;\n");
  await fs.writeFile(path.join(root, "b.js"), "function 第二个() { return 2; }\n");
  const config = {
    ...loadConfig({}).config,
    workspaceDir: root,
    maxCodeRounds: 3,
    maxToolResultChars: 200,
    ...overrides,
  };
  return { root, config, workspace: createWorkspace({ root }) };
}

test("createCodeAgent：首轮消息含提示词与预加载，带十条声明且不强制检索", async (t) => {
  const { config, workspace } = await tempWorkspace(t);
  const { chat, calls } = fakeChat([{ content: "答案" }]);
  const agent = createCodeAgent({ config, chat, workspace, searchLocal: noHits, runProcess: fakeRunProcess });
  const result = await agent.answer("这个函数在哪？");
  assert.equal(result.answer, "答案");
  assert.deepEqual(result.sources, []);
  const first = calls[0];
  assert.equal(first.messages[0].content, buildCodeSystemPrompt());
  assert.equal(first.messages[1].role, "system");
  assert.ok(first.messages[1].content.includes("工作区预加载资料"));
  assert.equal(first.messages.at(-1)?.content, "这个函数在哪？");
  assert.equal(first.tools?.length, 10);
  assert.ok(!first.messages.some((/** @type {import("../src/core/ollama.js").ChatMessage} */ m) => m.role === "tool"));
});

test("createCodeAgent：工具结果写回消息并发出调用与结果事件", async (t) => {
  const { config, workspace } = await tempWorkspace(t);
  const { chat, calls } = fakeChat([
    { tool_calls: [toolCall("read_file", { path: "a.js" })] },
    { content: "先查一下", tool_calls: [toolCall("list_files")] },
    { content: "答案" },
  ]);
  /** @type {import("../src/core/agent.js").AgentEvent[]} */
  const events = [];
  const agent = createCodeAgent({ config, chat, workspace, searchLocal: noHits, runProcess: fakeRunProcess });
  const result = await agent.answer("标记在哪？", { onDelta: (event) => events.push(event) });
  assert.equal(result.answer, "先查一下\n\n答案");
  const toolMessage = calls[1].messages.find(
    (/** @type {import("../src/core/ollama.js").ChatMessage} */ m) => m.role === "tool",
  );
  assert.ok(toolMessage);
  assert.equal(toolMessage.tool_name, "read_file");
  assert.ok(toolMessage.content.includes("标记"));
  assert.ok(events.some((event) => event.type === "tool_call"));
  const results = events.filter((event) => event.type === "tool_result");
  assert.equal(results.length, 2);
  assert.equal(results[0].text, toolMessage.content);
});

test("createCodeAgent：未知工具与工具抛错都把错误交还模型继续生成", async (t) => {
  const { config, workspace } = await tempWorkspace(t);
  const { chat, calls } = fakeChat([
    { tool_calls: [toolCall("不存在的工具"), toolCall("read_file", { path: ".env" })] },
    { content: "资料不足" },
  ]);
  /** @type {import("../src/core/agent.js").AgentEvent[]} */
  const events = [];
  const agent = createCodeAgent({ config, chat, workspace, searchLocal: noHits, runProcess: fakeRunProcess });
  const result = await agent.answer("继续", { onDelta: (event) => events.push(event) });
  assert.equal(result.answer, "资料不足");
  const toolMessages = calls[1].messages.filter(
    (/** @type {import("../src/core/ollama.js").ChatMessage} */ m) => m.role === "tool",
  );
  assert.equal(toolMessages.length, 2);
  assert.ok(toolMessages[0].content.includes("未知工具"));
  assert.ok(toolMessages[1].content.includes("工具执行失败"));
  assert.ok(events.some((event) => event.type === "notice" && event.text.includes("工具 read_file 执行失败")));
});

test("createCodeAgent：审批拒绝只读工具时不执行工具，拒绝原因交还模型", async (t) => {
  const { config, workspace } = await tempWorkspace(t);
  const { chat, calls } = fakeChat([
    { tool_calls: [toolCall("read_file", { path: "a.js" })] },
    { content: "没有读取权限" },
  ]);
  const agent = createCodeAgent({
    config,
    chat,
    workspace,
    searchLocal: noHits,
    runProcess: fakeRunProcess,
    policy: { allow: async () => false },
  });
  const result = await agent.answer("看看 a.js");
  assert.equal(result.answer, "没有读取权限");
  const toolMessage = calls[1].messages.find(
    (/** @type {import("../src/core/ollama.js").ChatMessage} */ m) => m.role === "tool",
  );
  assert.ok(toolMessage?.content.includes("用户拒绝执行该工具"));
  assert.ok(!toolMessage?.content.includes("标记"));
});

test("createCodeAgent：达到轮数上限后强制收尾且如实回答", async (t) => {
  const { config, workspace } = await tempWorkspace(t, { maxCodeRounds: 2 });
  const { chat, calls } = fakeChat([
    { tool_calls: [toolCall("list_files")] },
    { tool_calls: [toolCall("list_files")] },
    { content: "资料不足，未做修改" },
  ]);
  const agent = createCodeAgent({ config, chat, workspace, searchLocal: noHits, runProcess: fakeRunProcess });
  const result = await agent.answer("继续");
  assert.equal(calls.length, 3);
  assert.equal(calls[2].tools, undefined);
  assert.equal(calls[2].messages.at(-1)?.content, "请直接给出最终答案，不要再调用工具。");
  assert.equal(result.answer, "资料不足，未做修改");
  assert.ok(!result.answer.includes("已修改"));
});

test("createCodeAgent：超长工具结果先截断再进消息，事件与消息一致", async (t) => {
  const { root, config, workspace } = await tempWorkspace(t, { maxToolResultChars: 80 });
  await fs.writeFile(path.join(root, "long.txt"), "长".repeat(500));
  const { chat, calls } = fakeChat([
    { tool_calls: [toolCall("read_file", { path: "long.txt" })] },
    { content: "已看" },
  ]);
  /** @type {import("../src/core/agent.js").AgentEvent[]} */
  const events = [];
  const agent = createCodeAgent({ config, chat, workspace, searchLocal: noHits, runProcess: fakeRunProcess });
  await agent.answer("看长文件", { onDelta: (event) => events.push(event) });
  const toolMessage = calls[1].messages.find(
    (/** @type {import("../src/core/ollama.js").ChatMessage} */ m) => m.role === "tool",
  );
  assert.ok(toolMessage);
  assert.ok(toolMessage.content.length <= 80);
  assert.ok(toolMessage.content.includes("已截断"));
  assert.equal(events.find((event) => event.type === "tool_result")?.text, toolMessage.content);
});

test("createCodeAgent：生成中取消时向上抛 AbortError", async (t) => {
  const { config, workspace } = await tempWorkspace(t);
  const controller = new AbortController();
  /** @type {typeof import("../src/core/ollama.js").chatStream} */
  const chat = async () => {
    controller.abort();
    throw abortError();
  };
  const agent = createCodeAgent({ config, chat, workspace, searchLocal: noHits, runProcess: fakeRunProcess });
  await assert.rejects(
    agent.answer("取消", { signal: controller.signal }),
    (err) => err instanceof Error && err.name === "AbortError",
  );
});

test("createCodeAgent：只读验收，完整回答后临时仓库内容与修改时间不变", async (t) => {
  const { root, config, workspace } = await tempWorkspace(t);
  const snapshot = async () => {
    const names = (await fs.readdir(root)).sort();
    /** @type {{ name: string, text: string, mtimeMs: number }[]} */
    const files = [];
    for (const name of names) {
      const stat = await fs.stat(path.join(root, name));
      files.push({ name, text: await fs.readFile(path.join(root, name), "utf8"), mtimeMs: stat.mtimeMs });
    }
    return files;
  };
  const before = await snapshot();
  const { chat } = fakeChat([
    {
      tool_calls: [
        toolCall("list_files"),
        toolCall("search_code", { query: "标记" }),
        toolCall("read_file", { path: "a.js" }),
        toolCall("git_status"),
      ],
    },
    { content: "标记在 a.js:1" },
  ]);
  const agent = createCodeAgent({ config, chat, workspace, searchLocal: noHits, runProcess: fakeRunProcess });
  const result = await agent.answer("标记在哪？");
  assert.equal(result.answer, "标记在 a.js:1");
  assert.deepEqual(await snapshot(), before);
  const tools = createCodeTools({ workspace, config, searchLocal: noHits, runProcess: fakeRunProcess });
  assert.equal(Object.values(tools).filter((tool) => tool.permission === "read").length, 7);
  assert.equal(Object.values(tools).filter((tool) => tool.permission === "write").length, 2);
  assert.equal(Object.values(tools).filter((tool) => tool.permission === "exec").length, 1);
  assert.ok(Object.values(tools).every((tool) => tool.permission !== "network"));
});

/** @param {string} 文件 @param {string} 旧文本 @param {string} 新文本 */
function 补丁文本(文件, 旧文本, 新文本) {
  return ["*** 修改文件：" + 文件, "@@", "-" + 旧文本, "+" + 新文本, "*** 结束修改"].join("\n");
}

test("createCodeAgent：十条工具声明含两个写入与一个执行权限", async (t) => {
  const { config, workspace } = await tempWorkspace(t);
  const { chat, calls } = fakeChat([{ content: "答案" }]);
  const agent = createCodeAgent({ config, chat, workspace, searchLocal: noHits, runProcess: fakeRunProcess });
  await agent.answer("这个函数在哪？");
  assert.equal(calls[0].tools?.length, 10);
  const tools = createCodeTools({ workspace, config, searchLocal: noHits, runProcess: fakeRunProcess });
  assert.equal(tools.apply_patch.permission, "write");
  assert.equal(tools.write_file.permission, "write");
  assert.equal(Object.values(tools).filter((tool) => tool.permission === "read").length, 7);
});

test("createCodeAgent：审批拒绝写入时零写入、错误交还模型并发出审批请求", async (t) => {
  const { root, config, workspace } = await tempWorkspace(t);
  const { chat, calls } = fakeChat([
    { tool_calls: [toolCall("apply_patch", { patch: 补丁文本("a.js", "标记", "新标记") })] },
    { content: "用户拒绝了写入" },
  ]);
  /** @type {import("../src/core/agent.js").AgentEvent[]} */
  const events = [];
  const agent = createCodeAgent({
    config,
    chat,
    workspace,
    searchLocal: noHits,
    runProcess: fakeRunProcess,
    policy: { allow: async () => false },
  });
  const result = await agent.answer("改一下 a.js", { onDelta: (event) => events.push(event) });
  assert.equal(result.answer, "用户拒绝了写入");
  assert.equal(await fs.readFile(path.join(root, "a.js"), "utf8"), "const 标记 = 1;\n");
  const toolMessage = calls[1].messages.find(
    (/** @type {import("../src/core/ollama.js").ChatMessage} */ m) => m.role === "tool",
  );
  assert.ok(toolMessage?.content.includes("用户拒绝执行该工具"));
  assert.ok(events.some((event) => event.type === "approval_request"));
});

test("createCodeAgent：写入成功后差异、变更清单与撤销", async (t) => {
  const { root, config, workspace } = await tempWorkspace(t);
  const { chat } = fakeChat([
    { tool_calls: [toolCall("apply_patch", { patch: 补丁文本("a.js", "标记", "新标记") })] },
    { content: "已改好" },
  ]);
  /** @type {import("../src/core/agent.js").AgentEvent[]} */
  const events = [];
  const agent = createCodeAgent({
    config,
    chat,
    workspace,
    searchLocal: noHits,
    runProcess: fakeRunProcess,
    policy: { allow: async () => true },
  });
  const result = await agent.answer("改一下 a.js", { onDelta: (event) => events.push(event) });
  assert.deepEqual(result.changes, ["a.js"]);
  assert.ok(result.diff.includes("--- a.js"));
  assert.equal(await fs.readFile(path.join(root, "a.js"), "utf8"), "const 新标记 = 1;\n");
  assert.ok(events.some((event) => event.type === "diff" && event.text.includes("--- a.js")));
  assert.ok(events.some((event) => event.type === "changes" && event.text.includes("a.js")));
  const 撤销 = await agent.undo();
  assert.deepEqual(撤销.restored, ["a.js"]);
  assert.equal(await fs.readFile(path.join(root, "a.js"), "utf8"), "const 标记 = 1;\n");
});

test("createCodeAgent：已取消信号下不执行写入", async (t) => {
  const { root, config, workspace } = await tempWorkspace(t);
  const 控制器 = new AbortController();
  控制器.abort();
  const { chat } = fakeChat([
    { tool_calls: [toolCall("apply_patch", { patch: 补丁文本("a.js", "标记", "新标记") })] },
    { content: "不该到达" },
  ]);
  const agent = createCodeAgent({ config, chat, workspace, searchLocal: noHits, runProcess: fakeRunProcess });
  await assert.rejects(
    agent.answer("改一下 a.js", { signal: 控制器.signal }),
    (err) => err instanceof Error && err.name === "AbortError",
  );
  assert.equal(await fs.readFile(path.join(root, "a.js"), "utf8"), "const 标记 = 1;\n");
});

test("createCodeAgent：应用上下文预算后仍保留最近工具结果", async (t) => {
  const { root, config, workspace } = await tempWorkspace(t, { numCtx: 100, maxToolResultChars: 2000 });
  await fs.writeFile(path.join(root, "long1.txt"), "第一份".repeat(100));
  await fs.writeFile(path.join(root, "long2.txt"), "第二份".repeat(100));
  const { chat, calls } = fakeChat([
    {
      tool_calls: [toolCall("read_file", { path: "long1.txt" }), toolCall("read_file", { path: "long2.txt" })],
    },
    { content: "答案" },
  ]);
  const agent = createCodeAgent({ config, chat, workspace, searchLocal: noHits, runProcess: fakeRunProcess });
  const result = await agent.answer("标记在哪？");
  assert.equal(result.answer, "答案");
  const 工具消息 = calls[1].messages.filter(
    (/** @type {import("../src/core/ollama.js").ChatMessage} */ m) => m.role === "tool",
  );
  assert.equal(工具消息.length, 1, "超预算时应丢弃早期工具结果");
  assert.ok(工具消息[0].content.includes("第二份"));
  assert.equal(calls[1].messages[0].content, buildCodeSystemPrompt());
});
