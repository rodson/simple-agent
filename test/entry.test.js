// 入口静态契约与模式切换行为测试：不启动交互式入口。
// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createApprovalPolicy } from "../src/core/approval.js";

/** @param {string} 相对路径 */
const 源码 = (相对路径) => fs.readFile(new URL(`../${相对路径}`, import.meta.url), "utf8");

test("模式切换：npm start 按 AGENT_MODE 选循环并提供 /mode", async () => {
  const chat = await 源码("src/cli/chat.js");
  for (const 关键字 of ["config.agentMode", '"/mode"', "createCodeAgent", "createAgent"]) {
    assert.ok(chat.includes(关键字), `chat.js 缺少：${关键字}`);
  }
});

test("计划模式：编码入口提供 /plan 与只读会话态", async () => {
  const code = await 源码("src/cli/code.js");
  for (const 关键字 of ['"/plan"', "planOnly", "纯只读"]) {
    assert.ok(code.includes(关键字), `code.js 缺少：${关键字}`);
  }
});

test("计划模式：审批策略在只读取向时拒绝写入与执行", async () => {
  let 询问次数 = 0;
  const policy = createApprovalPolicy({
    request: async (request) => {
      询问次数++;
      return request.permission !== "write" && request.permission !== "exec";
    },
  });
  assert.equal(await policy.allow({ permission: "read", title: "只读工具" }), true);
  assert.equal(await policy.allow({ permission: "write", title: "写入" }), false);
  assert.equal(await policy.allow({ permission: "exec", title: "执行" }), false);
  assert.equal(询问次数, 2);
});

test("非交互入口：脚本与标准输出约束", async () => {
  const pkg = JSON.parse(await 源码("package.json"));
  assert.equal(pkg.scripts["code:ask"], "node src/cli/codeask.js");
  const codeask = await 源码("src/cli/codeask.js");
  for (const 关键字 of ["--approve", "answerOut: process.stdout", "thinkingOut: process.stderr", "createCodeAgent"]) {
    assert.ok(codeask.includes(关键字), `codeask.js 缺少：${关键字}`);
  }
});

test("非交互入口：默认只读、显式授权才放行写入与执行", async () => {
  const 默认 = createApprovalPolicy({ request: async () => false });
  assert.equal(await 默认.allow({ permission: "write", title: "写入" }), false);
  assert.equal(await 默认.allow({ permission: "exec", title: "执行" }), false);
  const 授权 = createApprovalPolicy({ autoApprove: true, request: async () => false });
  assert.equal(await 授权.allow({ permission: "write", title: "写入" }), true);
  assert.equal(await 授权.allow({ permission: "exec", title: "执行" }), true);
  assert.equal(await 授权.allow({ permission: "network", title: "联网" }), false);
});

test("中文文档：README 章节与配置样例同步", async () => {
  const readme = await 源码("README.md");
  for (const 关键词 of ["编码模式", "审批", "/undo", "验证闭环", "AGENT_MODE", "code:ask", "npm run code"]) {
    assert.ok(readme.includes(关键词), `README 缺少：${关键词}`);
  }
  assert.ok(!/^#{1,3} .*\b(Introduction|Overview|Features|Setup|Usage)\b/m.test(readme), "段落标题不得中英混杂");
  const 样例 = await 源码(".env.example");
  assert.ok(样例.includes("AGENT_MODE"));
  assert.ok(样例.includes("AUTO_APPROVE"));
  assert.ok(样例.includes("非交互"));
  const 配置源码 = await 源码("src/core/config.js");
  const 配置键 = [...配置源码.matchAll(/(?:str|int|ratio|bool|choice|commands|extensions)\("([A-Z_]+)"/g)].map(
    (匹配) => 匹配[1],
  );
  assert.ok(配置键.length >= 20);
  for (const 键 of 配置键) assert.ok(样例.includes(`${键}=`), `配置样例缺少：${键}`);
});

test("全局验收清单：5.2 各项可逐条核对", async () => {
  const pkg = JSON.parse(await 源码("package.json"));
  /** @type {string[]} */
  const 未完成 = [];
  for (const 项 of ["lint", "format:check", "typecheck", "test"]) {
    if (!pkg.scripts.check.includes(项)) 未完成.push(`check 脚本缺少 ${项}`);
  }
  const { execFileSync } = await import("node:child_process");
  const 根目录 = new URL("../", import.meta.url);
  const 改动 = execFileSync(
    "git",
    [
      "diff",
      "--name-only",
      "6d10c46",
      "--",
      "src/core/agent.js",
      "src/cli/ask.js",
      "src/cli/output.js",
      "src/core/store.js",
      "src/core/ingest.js",
    ],
    { cwd: 根目录, encoding: "utf8" },
  ).trim();
  if (改动) 未完成.push(`问答模式核心文件被改动：${改动}`);
  for (const 文件 of [
    "test/workspace.test.js",
    "test/commands.test.js",
    "test/patch.test.js",
    "test/checkpoint.test.js",
    "test/writeloop.test.js",
    "test/verifyloop.test.js",
    "test/endtoend.test.js",
    "test/indexaccept.test.js",
    "test/benchmark.test.js",
    "test/health.test.js",
  ]) {
    try {
      await fs.access(new URL(`../${文件}`, import.meta.url));
    } catch {
      未完成.push(`缺少测试文件：${文件}`);
    }
  }
  try {
    const 基准 = await fs.readFile(
      new URL("../.superpowers/sdd/2026-12-07-编码助手阶段5-质量与文档/benchmark.log", import.meta.url),
      "utf8",
    );
    if (!基准.includes("成功率")) 未完成.push("基准日志缺少成功率");
  } catch {
    未完成.push("缺少基准日志");
  }
  assert.deepEqual(未完成, [], `未完成的验收项：${未完成.join("；")}`);
});
