// 纯函数的单元测试：不需要 Ollama 或 Chroma 在运行。执行：npm test
// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { loadConfig, projectRoot } from "../src/core/config.js";
import { createApprovalPolicy } from "../src/core/approval.js";
import { DEFAULT_COMMANDS } from "../src/core/commands.js";
import { splitText, chunkFile } from "../src/core/ingest.js";
import { hasModel } from "../src/core/ollama.js";
import { normalizeResults } from "../src/core/websearch.js";
import { formatSources, createPrinter, formatChecks, formatAgentEvent } from "../src/cli/output.js";
import { memoryOut } from "./helpers.js";

test("loadConfig：没有任何环境变量时使用默认值且没有错误", () => {
  const { config, errors } = loadConfig({});
  assert.deepEqual(errors, []);
  assert.equal(config.topK, 4);
  assert.equal(config.webSearch, false);
  assert.equal(config.docsDir, path.join(projectRoot, "docs"));
});

test("loadConfig：CHUNK_OVERLAP 允许为 0，数值会去掉首尾空格", () => {
  const { config, errors } = loadConfig({ CHUNK_OVERLAP: "0", TOP_K: " 6 " });
  assert.deepEqual(errors, []);
  assert.equal(config.chunkOverlap, 0);
  assert.equal(config.topK, 6);
});

test("loadConfig：非法值回退默认值并收集所有错误，而不是抛异常", () => {
  const { config, errors } = loadConfig({
    TOP_K: "abc",
    SHOW_THINKING: "maybe",
    MIN_SIMILARITY: "2",
    WEB_SEARCH: "true",
    CHUNK_SIZE: "100",
    CHUNK_OVERLAP: "80",
  });
  assert.equal(config.topK, 4);
  assert.equal(errors.length, 5);
  assert.ok(errors.some((e) => e.includes("TAVILY_API_KEY")));
  assert.ok(errors.some((e) => e.includes("CHUNK_OVERLAP")));
});

test("loadConfig：DOCS_DIR 相对路径以项目根目录为基准", () => {
  assert.equal(loadConfig({ DOCS_DIR: "my-notes" }).config.docsDir, path.join(projectRoot, "my-notes"));
  assert.equal(loadConfig({ DOCS_DIR: "/tmp/kb" }).config.docsDir, "/tmp/kb");
});

test("loadConfig：默认 AGENT_MODE 为 knowledge，WORKSPACE_DIR 为项目根目录", () => {
  const { config, errors } = loadConfig({});
  assert.deepEqual(errors, []);
  assert.equal(config.agentMode, "knowledge");
  assert.equal(config.workspaceDir, projectRoot);
});

test("loadConfig：AGENT_MODE 非法值回退 knowledge 并收集错误", () => {
  const { config, errors } = loadConfig({ AGENT_MODE: "robot", TOP_K: "abc" });
  assert.equal(config.agentMode, "knowledge");
  assert.equal(errors.length, 2);
  assert.ok(errors.some((e) => e.includes("AGENT_MODE")));
});

test("loadConfig：AGENT_MODE 为 code 时不产生错误", () => {
  const { config, errors } = loadConfig({ AGENT_MODE: " code " });
  assert.deepEqual(errors, []);
  assert.equal(config.agentMode, "code");
});

test("loadConfig：WORKSPACE_DIR 相对路径以项目根目录为基准", () => {
  assert.equal(loadConfig({ WORKSPACE_DIR: "work" }).config.workspaceDir, path.join(projectRoot, "work"));
  assert.equal(loadConfig({ WORKSPACE_DIR: "/tmp/ws" }).config.workspaceDir, "/tmp/ws");
});

test("splitText：短文本只切出一块", () => {
  assert.deepEqual(splitText("  你好，世界  ", 100, 10), ["你好，世界"]);
});

test("splitText：长文本按大小切块，且块之间有重叠", () => {
  const text = "一二三四五六七八九十".repeat(10); // 100 个字符，没有换行
  const chunks = splitText(text, 40, 10);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => chunk.length <= 40));
  assert.equal(chunks[0].slice(-10), chunks[1].slice(0, 10));
});

test("splitText：尽量在换行处断开", () => {
  const text = `${"a".repeat(30)}\n${"b".repeat(30)}`;
  assert.equal(splitText(text, 40, 5)[0], "a".repeat(30));
});

test("chunkFile：给每个片段带上来源与序号", () => {
  const chunks = chunkFile("notes/a.md", "第一段");
  assert.deepEqual(chunks, [{ source: "notes/a.md", chunk: 0, text: "第一段" }]);
});

test("hasModel：忽略 :latest 后缀", () => {
  assert.ok(hasModel(["bge-m3:latest"], "bge-m3"));
  assert.ok(hasModel(["bge-m3"], "bge-m3:latest"));
  assert.ok(!hasModel(["qwen3.5:4b"], "qwen3.5:9b"));
});

test("normalizeResults：过滤非 http 链接与残缺条目，按 URL 去重，压缩空白", () => {
  const results = normalizeResults([
    { url: "https://a.com", title: " A ", content: "x\n\n y" },
    { url: "https://a.com", title: "重复", content: "z" },
    { url: "javascript:alert(1)", title: "坏链接", content: "z" },
    { url: "https://b.com", title: "", content: "没标题" },
    null,
  ]);
  assert.deepEqual(results, [{ kind: "web", title: "A", url: "https://a.com", snippet: "x y" }]);
  assert.deepEqual(normalizeResults("不是数组"), []);
});

test("formatSources：只有本地来源时不加标签", () => {
  const text = formatSources([{ kind: "local", source: "a.md", chunk: 0, text: "", similarity: 0.5 }]);
  assert.equal(text, "\n参考来源：\n  - a.md（片段 1，相似度 0.50）");
});

test("formatSources：混合网络来源时加 [本地] / [网络] 标签", () => {
  const text = formatSources([
    { kind: "local", source: "a.md", chunk: 1, text: "", similarity: null },
    { kind: "web", title: "标题", url: "https://example.com", snippet: "" },
  ]);
  assert.match(text, /\[本地\] a\.md（片段 2）/);
  assert.match(text, /\[网络\] 标题 https:\/\/example\.com/);
});

test("createPrinter：思考过程走 thinkingOut，回答与来源走 answerOut", () => {
  const answerOut = memoryOut();
  const thinkingOut = memoryOut();
  const printer = createPrinter({ showThinking: true, answerOut, thinkingOut, answerPrefix: "助手 > " });
  printer.onDelta({ type: "thinking", text: "想\n一下", round: 0 });
  printer.onDelta({ type: "content", text: "答案", round: 0 });
  printer.finish({ answer: "答案", sources: [] });
  assert.equal(thinkingOut.text, "\n思考过程：\n  想\n  一下\n");
  assert.equal(answerOut.text, "助手 > 答案\n");
});

test("createPrinter：关闭思考过程时丢弃 thinking；不同轮的 content 空一行", () => {
  const out = memoryOut();
  const printer = createPrinter({ showThinking: false, answerOut: out });
  printer.onDelta({ type: "thinking", text: "不显示", round: 0 });
  printer.onDelta({ type: "content", text: "先查一下。", round: 0 });
  printer.onDelta({ type: "content", text: "答案。", round: 1 });
  printer.finish({ answer: "", sources: [] });
  assert.equal(out.text, "先查一下。\n\n答案。\n");
});

test("createPrinter：模型没有流式输出 content 时，finish 兜底打印完整答案", () => {
  const out = memoryOut();
  const printer = createPrinter({ showThinking: false, answerOut: out });
  printer.onDelta({ type: "notice", text: "🌐 提示" });
  printer.finish({ answer: "兜底答案", sources: [] });
  assert.equal(out.text, "🌐 提示\n兜底答案\n");
});

test("formatAgentEvent：六种新事件带中文标签，流式与提示事件不在此渲染", () => {
  assert.equal(formatAgentEvent({ type: "tool_call", text: "read_file src/a.js" }), "🔧 工具调用：read_file src/a.js");
  assert.equal(formatAgentEvent({ type: "tool_result", text: "命中 2 处" }), "📄 工具结果：命中 2 处");
  assert.equal(formatAgentEvent({ type: "diff", text: "-旧\n+新" }), "📝 差异：-旧\n+新");
  assert.equal(formatAgentEvent({ type: "command_output", text: "39 个测试通过" }), "🖥️ 命令输出：39 个测试通过");
  assert.equal(formatAgentEvent({ type: "approval_request", text: "写入 src/a.js？" }), "❓ 审批请求：写入 src/a.js？");
  assert.equal(formatAgentEvent({ type: "changes", text: "src/a.js" }), "📋 变更清单：src/a.js");
  assert.equal(formatAgentEvent({ type: "notice", text: "提示" }), "");
  assert.equal(formatAgentEvent({ type: "thinking", text: "想", round: 0 }), "");
});

test("createPrinter：新事件走 thinkingOut，回答输出仍只有答案与来源", () => {
  const answerOut = memoryOut();
  const thinkingOut = memoryOut();
  const printer = createPrinter({ showThinking: false, answerOut, thinkingOut });
  printer.onDelta({ type: "diff", text: "-旧\n+新" });
  printer.onDelta({ type: "approval_request", text: "写入 src/a.js？" });
  assert.equal(thinkingOut.text, "📝 差异：-旧\n+新\n❓ 审批请求：写入 src/a.js？\n");
  assert.equal(answerOut.text, "");
  printer.finish({ answer: "答案", sources: [] });
  assert.equal(answerOut.text, "答案\n");
});

test("createPrinter：新事件不影响回答输出的分段，两轮 content 之间仍空一行", () => {
  const answerOut = memoryOut();
  const thinkingOut = memoryOut();
  const printer = createPrinter({ showThinking: false, answerOut, thinkingOut });
  printer.onDelta({ type: "content", text: "先查一下。", round: 0 });
  printer.onDelta({ type: "tool_result", text: "命中 2 处" });
  printer.onDelta({ type: "content", text: "答案。", round: 1 });
  printer.finish({ answer: "", sources: [] });
  assert.equal(answerOut.text, "先查一下。\n\n答案。\n");
  assert.equal(thinkingOut.text, "\n📄 工具结果：命中 2 处\n");
});

test("formatChecks：失败项附带多行提示", () => {
  const text = formatChecks([
    { ok: true, label: "通过" },
    { ok: false, label: "失败", hint: "第一行\n第二行" },
  ]);
  assert.equal(text, "✅ 通过\n❌ 失败\n   → 第一行\n   → 第二行");
});

test("loadConfig：编码模式的三项参数使用默认值", () => {
  const { config, errors } = loadConfig({});
  assert.deepEqual(errors, []);
  assert.equal(config.maxCodeRounds, 12);
  assert.equal(config.maxToolResultChars, 12000);
  assert.equal(config.maxReadLines, 400);
});

test("loadConfig：编码模式的三项参数可解析合法值且去掉首尾空格", () => {
  const { config, errors } = loadConfig({
    MAX_CODE_ROUNDS: " 20 ",
    MAX_TOOL_RESULT_CHARS: "8000",
    MAX_READ_LINES: "50",
  });
  assert.deepEqual(errors, []);
  assert.equal(config.maxCodeRounds, 20);
  assert.equal(config.maxToolResultChars, 8000);
  assert.equal(config.maxReadLines, 50);
});

test("loadConfig：编码模式三项参数的非法值回退默认值并收集全部错误", () => {
  const { config, errors } = loadConfig({
    MAX_CODE_ROUNDS: "abc",
    MAX_READ_LINES: "0",
    MAX_TOOL_RESULT_CHARS: "-1",
  });
  assert.equal(errors.length, 3);
  assert.equal(config.maxCodeRounds, 12);
  assert.equal(config.maxToolResultChars, 12000);
  assert.equal(config.maxReadLines, 400);
  assert.ok(errors.some((e) => e.includes("MAX_CODE_ROUNDS")));
  assert.ok(errors.some((e) => e.includes("MAX_READ_LINES")));
  assert.ok(errors.some((e) => e.includes("MAX_TOOL_RESULT_CHARS")));
});

test("编码入口：脚本指向编码交互入口，源码不含任意命令执行能力", () => {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.scripts.code, "node src/cli/code.js");
  const source = fs.readFileSync(new URL("../src/cli/code.js", import.meta.url), "utf8");
  assert.ok(source.includes("写入需逐次审批"));
  assert.ok(source.includes("/help"));
  for (const forbidden of ["writeFile", "apply_patch", "run_command"]) assert.ok(!source.includes(forbidden));
});

test("编码入口：四个写入交互命令与审批确认提示齐备", () => {
  const source = fs.readFileSync(new URL("../src/cli/code.js", import.meta.url), "utf8");
  for (const name of ["/diff", "/changes", "/undo", "/approve"])
    assert.ok(source.includes(`"${name}"`), `缺少命令：${name}`);
  assert.ok(source.includes("确认请输入 y"));
  for (const forbidden of ["git commit", "git push", "run_command"]) assert.ok(!source.includes(forbidden));
});

test("createApprovalPolicy：会话内放行只覆盖写入与执行，未知标签仍需审批", async () => {
  let 询问次数 = 0;
  const policy = createApprovalPolicy({
    autoApprove: true,
    request: async () => {
      询问次数++;
      return false;
    },
  });
  assert.equal(await policy.allow({ permission: /** @type {any} */ ("delete"), title: "删除" }), false);
  assert.equal(询问次数, 1);
});

test("loadConfig：验证闭环四项配置使用默认值", () => {
  const { config, errors } = loadConfig({});
  assert.deepEqual(errors, []);
  assert.equal(config.verifyCommand, "npm run check");
  assert.deepEqual(config.allowedCommands, DEFAULT_COMMANDS);
  assert.equal(config.autoApprove, false);
  assert.equal(config.commandTimeoutMs, 120000);
});

test("loadConfig：验证闭环四项配置可解析合法值", () => {
  const { config, errors } = loadConfig({
    ALLOWED_COMMANDS: "npm run mytask, node --test",
    AUTO_APPROVE: "true",
    COMMAND_TIMEOUT_MS: "5000",
    VERIFY_COMMAND: "npm test",
  });
  assert.deepEqual(errors, []);
  assert.equal(config.verifyCommand, "npm test");
  assert.equal(config.autoApprove, true);
  assert.equal(config.commandTimeoutMs, 5000);
  assert.deepEqual(config.allowedCommands, [...DEFAULT_COMMANDS, "npm run mytask"]);
  assert.ok(Object.isFrozen(config.allowedCommands));
});

test("loadConfig：非法超时与非法白名单项回退并收集错误", () => {
  const { config, errors } = loadConfig({ COMMAND_TIMEOUT_MS: "abc", ALLOWED_COMMANDS: "rm -rf x, git push" });
  assert.equal(config.commandTimeoutMs, 120000);
  assert.deepEqual(config.allowedCommands, DEFAULT_COMMANDS);
  assert.ok(errors.some((e) => e.includes("COMMAND_TIMEOUT_MS")));
  assert.ok(errors.some((e) => e.includes("ALLOWED_COMMANDS")));
});

test("编码入口：/test 命令与验证结果展示齐备", () => {
  const source = fs.readFileSync(new URL("../src/cli/code.js", import.meta.url), "utf8");
  assert.ok(source.includes('"/test"'), "缺少 /test 命令");
  assert.ok(source.includes("验证结果"));
  assert.ok(source.includes("手动运行验证命令"));
});

test("loadConfig：上下文与索引三项配置使用默认值", () => {
  const { config, errors } = loadConfig({});
  assert.deepEqual(errors, []);
  assert.equal(config.numCtx, 16384);
  assert.equal(config.codeCollection, "code_index");
  assert.deepEqual(config.codeExtensions, [".js", ".ts", ".jsx", ".tsx", ".json", ".md"]);
});

test("loadConfig：上下文与索引三项配置可解析合法值并去重扩展名", () => {
  const { config, errors } = loadConfig({
    NUM_CTX: " 8192 ",
    CODE_COLLECTION: "my_code",
    CODE_EXTENSIONS: ".js, .tsx, .js",
  });
  assert.deepEqual(errors, []);
  assert.equal(config.numCtx, 8192);
  assert.equal(config.codeCollection, "my_code");
  assert.deepEqual(config.codeExtensions, [".js", ".tsx"]);
  assert.ok(Object.isFrozen(config.codeExtensions));
});

test("loadConfig：非法上下文参数与扩展名回退并收集错误", () => {
  const { config, errors } = loadConfig({ NUM_CTX: "abc", CODE_EXTENSIONS: "js, .ts" });
  assert.equal(config.numCtx, 16384);
  assert.deepEqual(config.codeExtensions, [".js", ".ts", ".jsx", ".tsx", ".json", ".md"]);
  assert.ok(errors.some((e) => e.includes("NUM_CTX")));
  assert.ok(errors.some((e) => e.includes("CODE_EXTENSIONS")));
});

test("模型出口：对话上下文长度从配置读取", () => {
  const source = fs.readFileSync(new URL("../src/core/ollama.js", import.meta.url), "utf8");
  assert.ok(source.includes("config.numCtx"));
});
