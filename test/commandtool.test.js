// run_command 工具的单元测试：注入假子进程，不真的执行验证命令。
// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/core/config.js";
import { DEFAULT_COMMANDS } from "../src/core/commands.js";
import { createCommandTool } from "../src/core/tools/exec.js";

/**
 * @param {{ 输出?: string, 截断?: boolean, signal?: AbortSignal }} [选项]
 * @returns {{ tool: import("../src/core/tools/registry.js").RegisteredTool,
 *   calls: import("../src/core/exec.js").ProcessOptions[] }}
 */
function 装配(选项 = {}) {
  /** @type {import("../src/core/exec.js").ProcessOptions[]} */
  const calls = [];
  /** @type {typeof import("../src/core/exec.js").runProcess} */
  const runProcess = async (参数) => {
    calls.push(参数);
    return {
      code: 0,
      stdout: 选项.输出 ?? "检查通过\n",
      stderr: "",
      truncated: 选项.截断 ?? false,
      timedOut: false,
      killed: false,
    };
  };
  const config = {
    ...loadConfig({}).config,
    maxToolResultChars: 100,
    allowedCommands: DEFAULT_COMMANDS,
    commandTimeoutMs: 120000,
  };
  const tool = createCommandTool({ config, runProcess, signal: 选项.signal });
  return { tool, calls };
}

test("run_command：白名单命令只传数组参数，不含外壳选项", async () => {
  const { tool, calls } = 装配();
  const 结果 = await tool.run({ command: "npm", args: ["run", "check"] });
  assert.equal(结果.command, "npm run check");
  assert.equal(结果.exit_code, 0);
  assert.deepEqual(calls[0].args, ["run", "check"]);
  assert.ok(!("shell" in calls[0]));
  assert.equal(tool.permission, "exec");
});

test("run_command：白名单外命令与畸形参数零执行", async () => {
  const { tool, calls } = 装配();
  assert.ok((await tool.run({ command: "rm", args: ["-rf", "x"] })).error);
  assert.ok((await tool.run({ command: "npm", args: "run check" })).error);
  assert.ok((await tool.run({ command: "npm", args: ["run", 5] })).error);
  assert.equal(calls.length, 0);
});

test("run_command：输出脱敏并按上限截断", async () => {
  const { tool } = 装配({ 输出: `sk-abcdefgh12345678 ${"字".repeat(20000)}`, 截断: true });
  const 结果 = await tool.run({ command: "npm", args: ["test"] });
  assert.ok(!(/** @type {string} */ (结果.stdout).includes("sk-abcdefgh")));
  assert.ok(/** @type {string} */ (结果.stdout).includes("[已脱敏]"));
  assert.ok(/** @type {string} */ (结果.stdout).length <= 100);
  assert.equal(结果.truncated, true);
});

test("run_command：信号已取消时零执行，超时被夹取", async () => {
  const 控制器 = new AbortController();
  控制器.abort();
  const 取消 = 装配({ signal: 控制器.signal });
  assert.ok((await 取消.tool.run({ command: "npm", args: ["test"] })).error);
  assert.equal(取消.calls.length, 0);
  const 正常 = 装配();
  assert.ok((await 正常.tool.run({ command: "npm", args: ["test"], timeout_ms: -1 })).error);
  await 正常.tool.run({ command: "npm", args: ["test"], timeout_ms: 999999 });
  assert.equal(正常.calls[0].timeoutMs, 120000);
});
