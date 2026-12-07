// 阶段 5 端到端验收：读 → 改 → 验 → 修 → 收尾，全部用假模型与假子进程。
// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/core/config.js";
import { createWorkspace } from "../src/core/workspace.js";
import { createCodeAgent } from "../src/core/codeagent.js";
import { fakeChat, toolCall } from "./helpers.js";

/** @type {typeof import("../src/core/store.js").search} */
const noHits = async () => [];

/** @param {string} 旧文本 @param {string} 新文本 */
function 补丁(旧文本, 新文本) {
  return ["*** 修改文件：a.test.js", "@@", "-" + 旧文本, "+" + 新文本, "*** 结束修改"].join("\n");
}

test("端到端：读代码、落盘、验证失败、修复、如实收尾与撤销", async (t) => {
  const 根 = await fs.mkdtemp(path.join(os.tmpdir(), "端到端测试-"));
  t.after(() => fs.rm(根, { recursive: true, force: true }));
  const 原文 =
    "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('示例', () => assert.equal(1, 3));\n";
  await fs.writeFile(path.join(根, "a.test.js"), 原文);
  const workspace = createWorkspace({ root: 根 });
  const config = { ...loadConfig({}).config, workspaceDir: 根, maxCodeRounds: 6, maxToolResultChars: 4000 };
  let 验证次数 = 0;
  /** @type {typeof import("../src/core/exec.js").runProcess} */
  const runProcess = async (参数) => {
    if (参数.args?.join(" ") === "run check") {
      验证次数++;
      return {
        code: 验证次数 === 1 ? 1 : 0,
        stdout: 验证次数 === 1 ? "测试失败：期望 1 得到 2" : "检查通过\n",
        stderr: "",
        truncated: false,
        timedOut: false,
        killed: false,
      };
    }
    return { code: 0, stdout: "", stderr: "", truncated: false, timedOut: false, killed: false };
  };
  const { chat, calls } = fakeChat([
    {
      tool_calls: [
        toolCall("read_file", { path: "a.test.js" }),
        toolCall("apply_patch", { patch: 补丁("1, 3", "1, 2") }),
      ],
    },
    { tool_calls: [toolCall("apply_patch", { patch: 补丁("1, 2", "1, 1") })] },
    { content: "已修好" },
  ]);
  /** @type {import("../src/core/agent.js").AgentEvent[]} */
  const events = [];
  const agent = createCodeAgent({
    config,
    chat,
    workspace,
    searchLocal: noHits,
    runProcess,
    policy: { allow: async () => true },
  });
  const result = await agent.answer("修好这个测试", { onDelta: (event) => events.push(event) });
  assert.equal(result.answer, "已修好");
  assert.equal(result.verified, true);
  assert.ok(result.verifyResult.includes("验证通过"));
  assert.deepEqual(result.changes, ["a.test.js"]);
  assert.ok(result.diff.includes("a.test.js"));
  assert.equal(验证次数, 2);
  assert.equal(calls.length, 3);
  const 调用名 = events.filter((event) => event.type === "tool_call").map((event) => event.text.split(" ")[0]);
  for (const 名称 of ["read_file", "apply_patch", "run_command"]) assert.ok(调用名.includes(名称));
  assert.ok((await fs.readFile(path.join(根, "a.test.js"), "utf8")).includes("assert.equal(1, 1)"));
  assert.deepEqual((await agent.undo()).restored, ["a.test.js"]);
  assert.equal(await fs.readFile(path.join(根, "a.test.js"), "utf8"), 原文);
});
