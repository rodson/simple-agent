// 通配匹配的线性时间与长度上限回归测试：只用临时目录。
// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/core/config.js";
import { createWorkspace } from "../src/core/workspace.js";
import { createCodeTools, matchGlob, globAllowed } from "../src/core/tools/code.js";

/** @param {import("node:test").TestContext} t */
async function 临时工作区(t) {
  const 根 = await fs.mkdtemp(path.join(os.tmpdir(), "通配测试-"));
  t.after(() => fs.rm(根, { recursive: true, force: true }));
  return 根;
}

/** @param {string} 根 @param {string} 相对 @param {string} [内容] */
async function 写文件(根, 相对, 内容 = "内容\n") {
  const 绝对 = path.join(根, 相对);
  await fs.mkdir(path.dirname(绝对), { recursive: true });
  await fs.writeFile(绝对, 内容);
}

/** @param {string} 根 */
function 工具集(根) {
  const workspace = createWorkspace({ root: 根 });
  const config = loadConfig({}).config;
  return { workspace, config, tools: createCodeTools({ workspace, config }) };
}

test("复核重要3：通配匹配不回溯，过长或星号过多的模式被拒绝", async (t) => {
  const 根 = await 临时工作区(t);
  await 写文件(根, `${"a".repeat(60)}.txt`);
  assert.equal(matchGlob("*.js", "src/main.js"), true);
  assert.equal(matchGlob("*a*a*Z", "aaaa.txt"), false);
  assert.equal(globAllowed("*a".repeat(18) + "*Z"), false);
  const { tools } = 工具集(根);
  const 开始 = Date.now();
  const 结果 = await tools.list_files.run({ glob: "*a".repeat(18) + "*Z" });
  assert.ok(Date.now() - 开始 < 2000);
  assert.ok(结果.error);
});
