// 阶段 1 最终复核的严重与重要问题回归测试：只用临时目录与真实 git。
// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { loadConfig } from "../src/core/config.js";
import { createWorkspace } from "../src/core/workspace.js";
import { createCodeTools } from "../src/core/tools/code.js";

/** @param {import("node:test").TestContext} t */
async function 临时工作区(t) {
  const 根 = await fs.mkdtemp(path.join(os.tmpdir(), "复核修复测试-"));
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

test("复核严重1：候选行超过两万时，排在后面的文件仍能被检索到", async (t) => {
  const 根 = await 临时工作区(t);
  const 长文 = "普通内容\n".repeat(1000);
  for (let i = 0; i < 21; i++) await 写文件(根, `aaa/第${i}.txt`, 长文);
  await 写文件(根, "zzz/target.js", "const FINAL_NUDGE = 1;\n");
  const { tools } = 工具集(根);
  const 字面 = await tools.search_code.run({ query: "FINAL_NUDGE" });
  assert.ok(/** @type {string[]} */ (字面.matches).some((匹配) => 匹配.startsWith("zzz/target.js:")));
  const 正则 = await tools.search_code.run({ query: "FINAL_NUDGE", mode: "regex" });
  assert.ok(/** @type {string[]} */ (正则.matches).some((匹配) => 匹配.startsWith("zzz/target.js:")));
});

test("复核重要4：glob 在遍历时过滤，后面目录的文件不会被 max 截断掉", async (t) => {
  const 根 = await 临时工作区(t);
  for (let i = 0; i < 250; i++) await 写文件(根, `a-docs/第${i}.md`);
  await 写文件(根, "src/main.js");
  const { tools } = 工具集(根);
  const 结果 = await tools.list_files.run({ glob: "*.js" });
  assert.deepEqual(结果.files, ["src/main.js"]);
  assert.equal(结果.truncated, false);
});

test("复核重要1：git 差异不泄漏敏感文件内容，路径写法不能绕过沙箱", async (t) => {
  const 根 = await 临时工作区(t);
  execFileSync("git", ["init", "-q", 根]);
  execFileSync("git", ["-C", 根, "config", "user.email", "测试@example.com"]);
  execFileSync("git", ["-C", 根, "config", "user.name", "测试"]);
  await 写文件(根, ".env", "SECRET=原始\n");
  await 写文件(根, "certs/server.key", "原始私钥\n");
  await 写文件(根, "src/a.js", "const 原始 = 1;\n");
  execFileSync("git", ["-C", 根, "add", "-A"]);
  execFileSync("git", ["-C", 根, "commit", "-q", "-m", "初始"]);
  await 写文件(根, ".env", "SECRET=新密钥内容\n");
  await 写文件(根, "certs/server.key", "新私钥内容\n");
  await 写文件(根, "src/a.js", "const 新 = 1;\n");
  const { tools } = 工具集(根);
  for (const 参数 of [{}, { path: ".en?" }, { path: "certs" }]) {
    const 结果 = await tools.git_diff.run(参数);
    assert.ok(!(/** @type {string} */ (结果.stdout).includes("新密钥内容")), `差异泄漏密钥：${JSON.stringify(参数)}`);
    assert.ok(!(/** @type {string} */ (结果.stdout).includes("新私钥内容")), `差异泄漏私钥：${JSON.stringify(参数)}`);
    if (Object.keys(参数).length === 0) {
      assert.ok(/** @type {string} */ (结果.stdout).includes("const 新 = 1;"), "正常文件差异消失");
    }
  }
  const 状态 = await tools.git_status.run({});
  assert.ok(/** @type {string} */ (状态.stdout).includes("src/a.js"));
  assert.ok(!(/** @type {string} */ (状态.stdout).includes("新密钥内容")));
});

test("复核重要2：git 状态不改写 .git/index，参数含 --no-optional-locks", async (t) => {
  const 根 = await 临时工作区(t);
  execFileSync("git", ["init", "-q", 根]);
  execFileSync("git", ["-C", 根, "config", "user.email", "测试@example.com"]);
  execFileSync("git", ["-C", 根, "config", "user.name", "测试"]);
  await 写文件(根, "a.txt", "初始\n");
  execFileSync("git", ["-C", 根, "add", "-A"]);
  execFileSync("git", ["-C", 根, "commit", "-q", "-m", "初始"]);
  await 写文件(根, "a.txt", "改动后\n");
  const 索引 = path.join(根, ".git/index");
  const 之前 = (await fs.stat(索引)).mtimeMs;
  /** @type {import("../src/core/exec.js").ProcessOptions[]} */
  const 调用 = [];
  const workspace = createWorkspace({ root: 根 });
  /** @type {typeof import("../src/core/exec.js").runProcess} */
  const 假进程 = async (参数) => {
    调用.push(参数);
    return { code: 0, stdout: " M a.txt\n", stderr: "", truncated: false, timedOut: false, killed: false };
  };
  const tools = createCodeTools({ workspace, config: loadConfig({}).config, runProcess: 假进程 });
  await tools.git_status.run({});
  assert.ok(调用[0].args?.includes("--no-optional-locks"));
  assert.equal((await fs.stat(索引)).mtimeMs, 之前);
});
