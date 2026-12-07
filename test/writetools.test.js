// 两个写入工具的单元测试：只用临时目录，不触碰真实工作区。
// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/core/config.js";
import { createWorkspace } from "../src/core/workspace.js";
import { createCheckpoint } from "../src/core/checkpoint.js";
import { createWriteTools, isForbiddenWrite } from "../src/core/tools/write.js";

/** @param {import("node:test").TestContext} t @param {AbortSignal} [signal] */
async function 装配(t, signal) {
  const 根 = await fs.mkdtemp(path.join(os.tmpdir(), "写入工具测试-"));
  t.after(() => fs.rm(根, { recursive: true, force: true }));
  const workspace = createWorkspace({ root: 根 });
  const checkpoint = createCheckpoint({ workspace });
  const tools = createWriteTools({ workspace, config: loadConfig({}).config, checkpoint, signal });
  return { 根, workspace, checkpoint, tools };
}

/** @param {string} 文件 @param {string} 旧文本 @param {string} 新文本 */
function 补丁(文件, 旧文本, 新文本) {
  return ["*** 修改文件：" + 文件, "@@", "-" + 旧文本, "+" + 新文本, "*** 结束修改"].join("\n");
}

test("apply_patch：正常落盘并返回文件清单、差异与检查点", async (t) => {
  const { 根, checkpoint, tools } = await 装配(t);
  await fs.writeFile(path.join(根, "a.js"), "const 值 = 1;\n");
  const 结果 = await tools.apply_patch.run({ patch: 补丁("a.js", "值", "新值") });
  assert.deepEqual(结果.files, ["a.js"]);
  assert.ok(/** @type {string} */ (结果.diff).includes("--- a.js"));
  assert.equal(结果.checkpoint, "任务快照");
  assert.equal(await fs.readFile(path.join(根, "a.js"), "utf8"), "const 新值 = 1;\n");
  assert.equal(checkpoint.changes().length, 1);
});

test("apply_patch：越界、敏感与配置锁文件路径零写入", async (t) => {
  const { 根, tools } = await 装配(t);
  await fs.writeFile(path.join(根, "a.js"), "const 值 = 1;\n");
  await fs.writeFile(path.join(根, "package.json"), '{"name":"原"}\n');
  for (const 文件 of ["../outside", ".env", "package.json"]) {
    const 结果 = await tools.apply_patch.run({ patch: 补丁(文件, "值", "新值") });
    assert.ok(结果.error, `${文件} 应被拒绝`);
  }
  assert.deepEqual((await fs.readdir(根)).sort(), ["a.js", "package.json"]);
  assert.equal(await fs.readFile(path.join(根, "a.js"), "utf8"), "const 值 = 1;\n");
  assert.equal(await fs.readFile(path.join(根, "package.json"), "utf8"), '{"name":"原"}\n');
});

test("write_file：只允许新建文件，覆盖与非字符串内容都拒绝", async (t) => {
  const { 根, checkpoint, tools } = await 装配(t);
  await fs.writeFile(path.join(根, "a.js"), "原有内容\n");
  const 新建 = await tools.write_file.run({ path: "new.js", content: "新内容\n" });
  assert.deepEqual(新建.files, ["new.js"]);
  assert.equal(await fs.readFile(path.join(根, "new.js"), "utf8"), "新内容\n");
  assert.equal(checkpoint.changes().length, 1);
  const 覆盖 = await tools.write_file.run({ path: "a.js", content: "覆盖内容\n" });
  assert.ok(/** @type {string} */ (覆盖.error).includes("覆盖已有文件需单独审批"));
  assert.equal(await fs.readFile(path.join(根, "a.js"), "utf8"), "原有内容\n");
  assert.ok((await tools.write_file.run({ path: "b.js", content: 123 })).error);
});

test("write_file：新建路径也经沙箱与禁区校验", async (t) => {
  const { 根, tools } = await 装配(t);
  for (const 文件 of ["../outside", ".env", "package.json"]) {
    assert.ok((await tools.write_file.run({ path: 文件, content: "内容\n" })).error);
  }
  assert.deepEqual(await fs.readdir(根), []);
});

test("写入工具：取消信号下零写入，权限标签都是 write", async (t) => {
  const 控制器 = new AbortController();
  控制器.abort();
  const { 根, tools } = await 装配(t, 控制器.signal);
  await fs.writeFile(path.join(根, "a.js"), "const 值 = 1;\n");
  assert.ok((await tools.apply_patch.run({ patch: 补丁("a.js", "值", "新值") })).error);
  assert.ok((await tools.write_file.run({ path: "new.js", content: "新内容\n" })).error);
  assert.deepEqual(await fs.readdir(根), ["a.js"]);
  assert.equal(await fs.readFile(path.join(根, "a.js"), "utf8"), "const 值 = 1;\n");
  assert.equal(tools.apply_patch.permission, "write");
  assert.equal(tools.write_file.permission, "write");
});

test("isForbiddenWrite：配置、锁文件、密钥与普通源码文件对照", () => {
  for (const 文件 of ["package.json", "package-lock.json", ".npmrc", ".env", "certs/server.key", "src/.env.local"]) {
    assert.equal(isForbiddenWrite(文件), true, `${文件} 应禁止写入`);
  }
  for (const 文件 of ["src/a.js", "src/tokenizer.js", "notes.md", "src/secrets/index.js"]) {
    assert.equal(isForbiddenWrite(文件), false, `${文件} 不应被误杀`);
  }
});
