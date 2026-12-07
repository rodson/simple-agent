// 阶段 2 复核的严重与重要问题回归测试：只用临时目录与真实 git。
// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { loadConfig } from "../src/core/config.js";
import { createWorkspace } from "../src/core/workspace.js";
import { createCheckpoint } from "../src/core/checkpoint.js";
import { applyChange, applyPatchBatch, parsePatch } from "../src/core/patch.js";
import { buildCodeSystemPrompt, createCodeAgent } from "../src/core/codeagent.js";
import { createCodeTools } from "../src/core/tools/code.js";
import { fakeChat, toolCall } from "./helpers.js";

/** @param {string | { error: string }} 结果 @returns {string | undefined} */
const 错误 = (结果) => (typeof 结果 === "string" ? undefined : 结果.error);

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
async function 临时(t) {
  const 根 = await fs.mkdtemp(path.join(os.tmpdir(), "复核二测试-"));
  t.after(() => fs.rm(根, { recursive: true, force: true }));
  const workspace = createWorkspace({ root: 根 });
  const config = { ...loadConfig({}).config, workspaceDir: 根, maxCodeRounds: 4, maxToolResultChars: 2000 };
  return { 根, workspace, config };
}

/** @param {string} 文件 @param {string} 旧文本 @param {string} 新文本 */
function 补丁(文件, 旧文本, 新文本) {
  return ["*** 修改文件：" + 文件, "@@", "-" + 旧文本, "+" + 新文本, "*** 结束修改"].join("\n");
}

test("复核二严重1甲：新文本里的美元符号按字面写入", () => {
  assert.equal(applyChange("const x = 1;", "1", "$${amount}"), "const x = $${amount};");
  assert.equal(applyChange("值=旧文本;", "旧文本", "$&"), "值=$&;");
  assert.equal(applyChange("旧文本 尾巴", "旧文本", "$'"), "$' 尾巴");
});

test("复核二严重1乙：空旧文本不得被当成整文件替换", async (t) => {
  const { 根, workspace, config } = await 临时(t);
  await fs.writeFile(path.join(根, "a.js"), "line1\n\nline3\n");
  assert.ok(错误(applyChange("line1\n\nline3\n", "", "// 新注释")));
  const tools = createCodeTools({ workspace, config, searchLocal: noHits, runProcess: fakeRunProcess });
  const 结果 = await tools.apply_patch.run({ patch: 补丁("a.js", "", "// 新注释") });
  assert.ok(结果.error);
  assert.equal(await fs.readFile(path.join(根, "a.js"), "utf8"), "line1\n\nline3\n");
});

test("复核二严重3：补丁格式进入提示词、工具声明与解析错误", async (t) => {
  const { workspace, config } = await 临时(t);
  const 提示词 = buildCodeSystemPrompt();
  assert.ok(!提示词.includes("只读编码助手"));
  for (const 标记 of ["*** 修改文件：", "+新文本", "*** 结束修改", "write_file"]) {
    assert.ok(提示词.includes(标记), `提示词缺少：${标记}`);
  }
  const tools = createCodeTools({ workspace, config, searchLocal: noHits, runProcess: fakeRunProcess });
  assert.ok(tools.apply_patch.description.includes("*** 修改文件："));
  assert.ok(parsePatch("乱写").error?.includes("*** 修改文件："));
});

test("复核二严重2：每次回答一个检查点，撤销只影响最近一次任务", async (t) => {
  const { 根, workspace, config } = await 临时(t);
  await fs.writeFile(path.join(根, "a.js"), "v0\n");
  const { chat } = fakeChat([
    { tool_calls: [toolCall("apply_patch", { patch: 补丁("a.js", "v0", "v1") })] },
    { content: "第一次" },
    { tool_calls: [toolCall("apply_patch", { patch: 补丁("a.js", "v1", "v2") })] },
    { content: "第二次" },
  ]);
  const agent = createCodeAgent({
    config,
    chat,
    workspace,
    searchLocal: noHits,
    runProcess: fakeRunProcess,
    policy: { allow: async () => true },
  });
  await agent.answer("第一次任务");
  await agent.answer("第二次任务");
  assert.equal(await fs.readFile(path.join(根, "a.js"), "utf8"), "v2\n");
  const 第一次撤销 = await agent.undo();
  assert.deepEqual(第一次撤销.restored, ["a.js"]);
  assert.equal(await fs.readFile(path.join(根, "a.js"), "utf8"), "v1\n");
  assert.deepEqual(agent.changes(), []);
  await agent.undo();
  assert.equal(await fs.readFile(path.join(根, "a.js"), "utf8"), "v0\n");
});

test("复核二严重2：手工修改过的文件撤销时跳过，不静默覆盖", async (t) => {
  const { 根, workspace } = await 临时(t);
  await fs.writeFile(path.join(根, "a.js"), "v0\n");
  const checkpoint = createCheckpoint({ workspace });
  await checkpoint.snapshot([{ path: "a.js", before: "v0\n", after: "v1\n" }]);
  await fs.writeFile(path.join(根, "a.js"), "手工修改\n");
  const 结果 = await checkpoint.undo();
  assert.deepEqual(结果.restored, []);
  assert.ok(结果.skipped?.includes("a.js"));
  assert.equal(await fs.readFile(path.join(根, "a.js"), "utf8"), "手工修改\n");
});

test("复核二重要2：原子写保留权限，回滚恢复修改时间", async (t) => {
  const { 根, workspace } = await 临时(t);
  const 文件 = path.join(根, "run.sh");
  await fs.writeFile(文件, "echo 原\n", { mode: 0o755 });
  const 旧时间 = new Date("2020-01-01T00:00:00Z");
  await fs.utimes(文件, 旧时间, 旧时间);
  const 控制器 = new AbortController();
  let 第二文件次数 = 0;
  const 包装 = {
    ...workspace,
    /** @param {string} 相对 */
    resolvePath: async (相对) => {
      if (相对 === "b.js") {
        第二文件次数++;
        if (第二文件次数 === 2) 控制器.abort();
      }
      return workspace.resolvePath(相对);
    },
  };
  await fs.writeFile(path.join(根, "b.js"), "b 原\n");
  const 结果 = await applyPatchBatch({
    workspace: 包装,
    signal: 控制器.signal,
    blocks: [
      { path: "run.sh", oldText: "原", newText: "新" },
      { path: "b.js", oldText: "原", newText: "新" },
    ],
  });
  assert.ok(结果.error);
  assert.equal(await fs.readFile(文件, "utf8"), "echo 原\n");
  assert.equal((await fs.stat(文件)).mode & 0o777, 0o755);
  assert.equal((await fs.stat(文件)).mtimeMs, 旧时间.getTime());
});

test("复核二重要3：非 UTF-8 文件拒绝修改且字节不变", async (t) => {
  const { 根, workspace } = await 临时(t);
  const 字节 = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a]);
  await fs.writeFile(path.join(根, "gbk.txt"), 字节);
  const 结果 = await applyPatchBatch({ workspace, blocks: [{ path: "gbk.txt", oldText: "A", newText: "B" }] });
  assert.ok(结果.error?.includes("UTF-8"));
  assert.deepEqual(await fs.readFile(path.join(根, "gbk.txt")), 字节);
});

test("复核二重要1：特殊 git 配置下差异仍不泄漏敏感文件", async (t) => {
  const 根 = await fs.mkdtemp(path.join(os.tmpdir(), "复核二git-"));
  t.after(() => fs.rm(根, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", 根]);
  execFileSync("git", ["-C", 根, "config", "user.email", "测试@example.com"]);
  execFileSync("git", ["-C", 根, "config", "user.name", "测试"]);
  execFileSync("git", ["-C", 根, "config", "diff.mnemonicPrefix", "true"]);
  execFileSync("git", ["-C", 根, "config", "color.diff", "always"]);
  await fs.writeFile(path.join(根, ".env"), "SECRET=原始\n");
  await fs.writeFile(path.join(根, "a.js"), "const 原始 = 1;\n");
  execFileSync("git", ["-C", 根, "add", "-A"]);
  execFileSync("git", ["-C", 根, "commit", "-q", "-m", "初始"]);
  await fs.writeFile(path.join(根, ".env"), "SECRET=新密钥内容\n");
  await fs.writeFile(path.join(根, "a.js"), "const 新 = 1;\n");
  const tools = createCodeTools({ workspace: createWorkspace({ root: 根 }), config: loadConfig({}).config });
  const 结果 = await tools.git_diff.run({});
  assert.ok(!(/** @type {string} */ (结果.stdout).includes("新密钥内容")));
  assert.ok(/** @type {string} */ (结果.stdout).includes("const 新 = 1;"));
});

test("复核二重要5：写入阶段失败与缺失文件都整体回滚", async (t) => {
  const { 根, workspace } = await 临时(t);
  await fs.writeFile(path.join(根, "a.js"), "const 值 = 1;\n");
  await fs.writeFile(path.join(根, "target.js"), "const 目标 = 1;\n");
  await fs.symlink("target.js", path.join(根, "link.js"));
  const 符号链接批次 = await applyPatchBatch({
    workspace,
    blocks: [
      { path: "a.js", oldText: "值", newText: "新值" },
      { path: "link.js", oldText: "目标", newText: "新目标" },
    ],
  });
  assert.ok(符号链接批次.error);
  assert.equal(await fs.readFile(path.join(根, "a.js"), "utf8"), "const 值 = 1;\n");
  const 缺失批次 = await applyPatchBatch({
    workspace,
    blocks: [
      { path: "a.js", oldText: "值", newText: "新值" },
      { path: "missing.js", oldText: "", newText: "新" },
    ],
  });
  assert.ok(缺失批次.error);
  assert.equal(await fs.readFile(path.join(根, "a.js"), "utf8"), "const 值 = 1;\n");
  assert.deepEqual((await fs.readdir(根)).sort(), ["a.js", "link.js", "target.js"]);
});

test("复核二重要6：检查点差异只展示改动的行", async (t) => {
  const { workspace } = await 临时(t);
  const 原文 = Array.from({ length: 400 }, (_, i) => `第${i}行`).join("\n");
  const 改后 = 原文.replace("第200行", "改后行");
  const checkpoint = createCheckpoint({ workspace });
  await checkpoint.snapshot([{ path: "a.js", before: 原文, after: 改后 }]);
  const 差异 = checkpoint.diff();
  assert.ok(差异.includes("-第200行"));
  assert.ok(差异.includes("+改后行"));
  assert.ok(差异.split("\n").length < 20);
});

test("复核二重要1：审批确认可被取消信号中断", async () => {
  const 源码 = await fs.readFile(new URL("../src/cli/code.js", import.meta.url), "utf8");
  assert.ok(源码.includes("rl.question(CONFIRM, { signal"));
  assert.ok(源码.includes("SIGINT"));
  assert.ok(源码.includes("keyboard.controller.abort()"));
});
