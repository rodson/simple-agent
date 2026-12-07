// 工作区路径沙箱测试：只用临时目录与内置模块，不需要 Ollama / Chroma。
// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createWorkspace,
  WorkspaceError,
  IGNORED_DIRS,
  SENSITIVE_NAMES,
  isSensitiveName,
} from "../src/core/workspace.js";

/**
 * 建立一对「工作区根」与「根外目录」，测试结束自动清理。
 * @param {import("node:test").TestContext} t
 */
async function tempRoots(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "simple-agent-workspace-"));
  const root = path.join(base, "work");
  const outside = path.join(base, "outside");
  await Promise.all([fs.mkdir(root), fs.mkdir(outside)]);
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  return { root, outside };
}

/**
 * 断言拒绝是结构化的工作区错误，而不是普通异常或未捕获异常。
 * @param {Promise<unknown>} promise
 * @param {string} code
 */
async function rejectsWith(promise, code) {
  await assert.rejects(promise, (/** @type {unknown} */ err) => {
    assert.ok(err instanceof WorkspaceError);
    assert.equal(err.name, "WorkspaceError");
    assert.equal(err.code, code);
    return true;
  });
}

test("resolvePath：正常子路径返回绝对路径与以 / 分隔的相对路径，根本身返回 .", async (t) => {
  const { root } = await tempRoots(t);
  await fs.mkdir(path.join(root, "src"));
  const workspace = createWorkspace({ root });
  assert.equal(workspace.root, root);
  assert.deepEqual(await workspace.resolvePath("src/a.js"), {
    absolute: path.join(root, "src/a.js"),
    relative: "src/a.js",
  });
  assert.deepEqual(await workspace.resolvePath("."), { absolute: root, relative: "." });
});

test("resolvePath：不存在的新文件路径也能解析成功", async (t) => {
  const { root } = await tempRoots(t);
  const result = await createWorkspace({ root }).resolvePath("new/dir/file.js");
  assert.equal(result.absolute, path.join(root, "new/dir/file.js"));
  assert.equal(result.relative, "new/dir/file.js");
});

test("resolvePath：向上跨越与绝对路径一律拒绝", async (t) => {
  const { root } = await tempRoots(t);
  const workspace = createWorkspace({ root });
  await rejectsWith(workspace.resolvePath("../outside.js"), "outside");
  await rejectsWith(workspace.resolvePath("src/../../outside.js"), "outside");
  await rejectsWith(workspace.resolvePath("/etc/passwd"), "outside");
});

test("resolvePath：忽略目录一律拒绝，清单与规格一致", async (t) => {
  const { root } = await tempRoots(t);
  assert.deepEqual(IGNORED_DIRS, ["node_modules", ".git", "chroma-data"]);
  const workspace = createWorkspace({ root });
  for (const file of ["node_modules/x.js", ".git/config", "chroma-data/a", "src/node_modules/x.js"]) {
    await rejectsWith(workspace.resolvePath(file), "ignored");
  }
});

test("resolvePath：敏感文件一律拒绝，且嵌套路径同样拒绝", async (t) => {
  const { root } = await tempRoots(t);
  assert.ok(SENSITIVE_NAMES.includes(".env"));
  const workspace = createWorkspace({ root });
  for (const file of [
    ".env",
    ".env.local",
    "certs/server.key",
    "certs/id_rsa",
    ".npmrc",
    ".netrc",
    ".envrc",
    "id_ecdsa",
    "certs/server.p12",
    "credentials.json",
    "db.secret",
  ]) {
    await rejectsWith(workspace.resolvePath(file), "sensitive");
  }
});

test("resolvePath：普通源码文件不因含 token 或 secrets 字样被误杀", async (t) => {
  const { root } = await tempRoots(t);
  const workspace = createWorkspace({ root });
  for (const file of ["src/tokenizer.js", "lib/token.js", "src/secrets/index.js", "notes.md"]) {
    assert.equal((await workspace.resolvePath(file)).relative, file);
  }
});

test("isSensitiveName：密钥、凭据与普通文件名", () => {
  assert.ok(isSensitiveName(".env.production"));
  assert.ok(isSensitiveName("server.pem"));
  assert.ok(isSensitiveName("credentials.json"));
  assert.ok(isSensitiveName(".npmrc"));
  assert.ok(isSensitiveName(".netrc"));
  assert.ok(isSensitiveName(".envrc"));
  assert.ok(isSensitiveName("id_ecdsa"));
  assert.ok(isSensitiveName("id_rsa.pub") === false);
  assert.ok(isSensitiveName("db.secret"));
  assert.equal(isSensitiveName("my-secret.txt"), false);
  assert.equal(isSensitiveName("token.txt"), false);
  assert.equal(isSensitiveName("notes.md"), false);
  assert.equal(isSensitiveName("src"), false);
});

test("resolvePath：符号链接指向工作区外时拒绝，含中间目录是符号链接", async (t) => {
  const { root, outside } = await tempRoots(t);
  await fs.writeFile(path.join(outside, "a.js"), "secret");
  await fs.mkdir(path.join(root, "src"));
  await fs.symlink(outside, path.join(root, "link"), "dir");
  await fs.symlink(outside, path.join(root, "src", "linked"), "dir");
  const workspace = createWorkspace({ root });
  await rejectsWith(workspace.resolvePath("link/a.js"), "outside");
  await rejectsWith(workspace.resolvePath("src/linked/a.js"), "outside");
});

test("resolvePath：大小写变体与指向忽略目录的符号链接一律拒绝", async (t) => {
  const { root } = await tempRoots(t);
  await fs.mkdir(path.join(root, ".git"));
  await fs.mkdir(path.join(root, "node_modules"));
  await fs.symlink(path.join(root, ".git"), path.join(root, "gitlink"), "dir");
  const workspace = createWorkspace({ root });
  await rejectsWith(workspace.resolvePath("gitlink/config"), "ignored");
  await rejectsWith(workspace.resolvePath(".GIT/config"), "ignored");
  await rejectsWith(workspace.resolvePath("NODE_MODULES/x.js"), "ignored");
});

test("resolvePath：符号链接指向工作区内敏感文件时拒绝", async (t) => {
  const { root } = await tempRoots(t);
  await fs.writeFile(path.join(root, ".env"), "TAVILY_API_KEY=tvly-x");
  await fs.symlink(path.join(root, ".env"), path.join(root, "notes.txt"));
  await rejectsWith(createWorkspace({ root }).resolvePath("notes.txt"), "sensitive");
});

test("resolvePath：末段符号链接指向工作区外文件时拒绝", async (t) => {
  const { root, outside } = await tempRoots(t);
  await fs.writeFile(path.join(outside, "a.js"), "secret");
  await fs.symlink(path.join(outside, "a.js"), path.join(root, "alias.js"));
  await rejectsWith(createWorkspace({ root }).resolvePath("alias.js"), "outside");
});

test("resolvePath：符号链接环与超长文件名给出结构化拒绝", async (t) => {
  const { root } = await tempRoots(t);
  await fs.symlink(path.join(root, "loopB"), path.join(root, "loopA"));
  await fs.symlink(path.join(root, "loopA"), path.join(root, "loopB"));
  const workspace = createWorkspace({ root });
  await rejectsWith(workspace.resolvePath("loopA"), "invalid");
  await rejectsWith(workspace.resolvePath("x".repeat(300)), "invalid");
});

test("resolvePath：指向工作区内的符号链接仍然放行", async (t) => {
  const { root } = await tempRoots(t);
  await fs.mkdir(path.join(root, "real"));
  await fs.symlink(path.join(root, "real"), path.join(root, "alias"), "dir");
  const result = await createWorkspace({ root }).resolvePath("alias/a.js");
  assert.equal(result.relative, "alias/a.js");
});

test("resolvePath：空字符串、空字节与反斜杠写法给出结构化拒绝", async (t) => {
  const { root } = await tempRoots(t);
  const workspace = createWorkspace({ root });
  await rejectsWith(workspace.resolvePath(""), "invalid");
  await rejectsWith(workspace.resolvePath("   "), "invalid");
  await rejectsWith(workspace.resolvePath("a\0b"), "invalid");
  await rejectsWith(workspace.resolvePath("..\\outside.js"), "invalid");
  await rejectsWith(workspace.resolvePath(/** @type {any} */ (42)), "invalid");
});
