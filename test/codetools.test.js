// 编码工具集的单元测试：只在临时目录写文件，不触碰真实工作区。
// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/core/config.js";
import { execFileSync } from "node:child_process";
import { createWorkspace, WorkspaceError } from "../src/core/workspace.js";
import { createCodeTools, GIT_SUBCOMMANDS } from "../src/core/tools/code.js";
import { createIndexTool } from "../src/core/tools/index.js";
import { createKnowledgeTool } from "../src/core/tools/knowledge.js";

/** 每个测试自建临时工作区，结束即清理。
 * @param {import("node:test").TestContext} t
 */
async function tempRoot(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "编码工具测试-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

/** @param {string} root @param {string} rel @param {string} [text] */
async function put(root, rel, text = "内容\n") {
  const absolute = path.join(root, rel);
  await fs.mkdir(path.dirname(absolute), { recursive: true });
  await fs.writeFile(absolute, text);
}

/**
 * @param {string} root
 * @param {Partial<import("../src/core/config.js").Config>} [overrides]
 */
function setup(root, overrides = {}) {
  const workspace = createWorkspace({ root });
  const config = { ...loadConfig({}).config, ...overrides };
  return { workspace, config, tools: createCodeTools({ workspace, config }) };
}

test("list_files：返回排序后的相对路径，忽略禁用目录与敏感文件", async (t) => {
  const root = await tempRoot(t);
  for (const rel of [
    "src/a.js",
    "src/b.txt",
    "docs/readme.md",
    "node_modules/pkg/index.js",
    ".git/config",
    "chroma-data/data.bin",
    ".env",
  ]) {
    await put(root, rel);
  }
  const { workspace, tools } = setup(root);
  const result = await tools.list_files.run({});
  assert.equal(result.root, workspace.root);
  assert.equal(result.path, ".");
  assert.deepEqual(result.files, ["docs/", "docs/readme.md", "src/", "src/a.js", "src/b.txt"]);
  assert.equal(result.truncated, false);
});

test("list_files：glob 过滤与 max 超限标记", async (t) => {
  const root = await tempRoot(t);
  await put(root, "src/a.js");
  await put(root, "src/b.txt");
  await put(root, "docs/readme.md");
  const { tools } = setup(root);
  const filtered = await tools.list_files.run({ glob: "*.js" });
  assert.deepEqual(filtered.files, ["src/a.js"]);
  const limited = await tools.list_files.run({ max: 2 });
  assert.equal(limited.truncated, true);
  assert.equal(/** @type {string[]} */ (limited.files).length, 2);
});

test("list_files：越界路径给出结构化拒绝", async (t) => {
  const root = await tempRoot(t);
  const { tools } = setup(root);
  await assert.rejects(
    tools.list_files.run({ path: "../outside" }),
    (err) => err instanceof WorkspaceError && err.code === "outside",
  );
});

test("read_file：带行号范围读取，单次行数受上限约束", async (t) => {
  const root = await tempRoot(t);
  await put(root, "src/lines.txt", "第一行\n第二行\n第三行\n第四行\n第五行\n");
  const { tools } = setup(root, { maxReadLines: 2 });
  const first = await tools.read_file.run({ path: "src/lines.txt" });
  assert.equal(first.path, "src/lines.txt");
  assert.equal(first.start_line, 1);
  assert.equal(first.end_line, 2);
  assert.equal(first.total_lines, 5);
  assert.equal(first.text, "1: 第一行\n2: 第二行");
  assert.equal(first.truncated, true);
  const range = await tools.read_file.run({ path: "src/lines.txt", start_line: 3, end_line: 4 });
  assert.equal(range.text, "3: 第三行\n4: 第四行");
  assert.equal(range.truncated, false);
  const outside = await tools.read_file.run({ path: "src/lines.txt", start_line: 99 });
  assert.ok(outside.error);
});

test("read_file：敏感文件一律拒绝且不进入目录清单", async (t) => {
  const root = await tempRoot(t);
  await put(root, ".env", "SECRET=1\n");
  await put(root, "certs/server.key", "私钥\n");
  const { tools } = setup(root);
  for (const rel of [".env", "certs/server.key"]) {
    await assert.rejects(
      tools.read_file.run({ path: rel }),
      (err) => err instanceof WorkspaceError && err.code === "sensitive",
    );
  }
  const listed = await tools.list_files.run({});
  assert.deepEqual(listed.files, ["certs/"]);
});

test("search_code：字面检索带路径与行号，忽略目录与敏感文件不进结果", async (t) => {
  const root = await tempRoot(t);
  await put(root, "src/a.js", "第一行\n功能标记在这里\n");
  await put(root, "src/b.txt", "功能标记 第二次\n");
  await put(root, "node_modules/pkg/index.js", "功能标记\n");
  await put(root, ".env", "功能标记=SECRET\n");
  const { tools } = setup(root);
  const result = await tools.search_code.run({ query: "功能标记" });
  assert.equal(result.query, "功能标记");
  assert.equal(result.mode, "literal");
  assert.ok(/** @type {string[]} */ (result.matches).length >= 2);
  for (const match of /** @type {string[]} */ (result.matches)) {
    assert.match(match, /^[^:]+:\d+:.*功能标记/);
    assert.ok(!match.includes("node_modules"));
    assert.ok(!match.includes(".env"));
  }
});

test("search_code：正则检索命中，非法与超长正则给出结构化错误", async (t) => {
  const root = await tempRoot(t);
  await put(root, "src/a.js", "功能标记\n");
  const { tools } = setup(root);
  const found = await tools.search_code.run({ query: "功能|标记", mode: "regex" });
  assert.equal(/** @type {string[]} */ (found.matches).length, 1);
  assert.ok((await tools.search_code.run({ query: "(", mode: "regex" })).error);
  assert.ok((await tools.search_code.run({ query: "a".repeat(201), mode: "regex" })).error);
});

test("search_code：glob 与 max 生效且超限标记截断", async (t) => {
  const root = await tempRoot(t);
  await put(root, "src/a.js", "命中\n");
  await put(root, "src/b.js", "命中\n");
  await put(root, "src/c.js", "命中\n");
  await put(root, "docs/d.md", "命中\n");
  const { tools } = setup(root);
  const result = await tools.search_code.run({ query: "命中", glob: "*.js", max: 2 });
  assert.equal(/** @type {string[]} */ (result.matches).length, 2);
  assert.equal(result.truncated, true);
  for (const match of /** @type {string[]} */ (result.matches)) assert.match(match, /\.js:/);
});

test("search_code：灾难性回溯正则在时间预算内返回而不是卡死", async (t) => {
  const root = await tempRoot(t);
  await put(root, "src/slow.txt", "a".repeat(400) + "!\n");
  const { tools } = setup(root);
  const start = Date.now();
  const result = await tools.search_code.run({ query: "(a+)+$", mode: "regex" });
  assert.ok(Date.now() - start < 2000);
  assert.ok(result.truncated || result.note || result.error);
});

/** 注入假子进程的测试装配。
 * @param {string} root
 * @param {import("../src/core/exec.js").ProcessOptions[]} calls
 */
function setupWithProcess(root, calls) {
  const workspace = createWorkspace({ root });
  const config = loadConfig({}).config;
  /** @param {import("../src/core/exec.js").ProcessOptions} options */
  const runProcess = async (options) => {
    calls.push(options);
    return { code: 0, stdout: "假输出\n", stderr: "", truncated: false, timedOut: false, killed: false };
  };
  return { workspace, tools: createCodeTools({ workspace, config, runProcess }) };
}

test("git 工具：在临时仓库里返回状态与差异，越界路径给出结构化拒绝", async (t) => {
  const root = await tempRoot(t);
  execFileSync("git", ["init", "-q", root]);
  await put(root, "a.txt", "未跟踪\n");
  const { tools } = setup(root);
  const status = await tools.git_status.run({});
  assert.equal(status.command, "git status");
  assert.ok(/** @type {string} */ (status.stdout).includes("a.txt"));
  assert.equal(status.exit_code, 0);
  const diff = await tools.git_diff.run({});
  assert.equal(diff.command, "git diff");
  assert.equal(diff.exit_code, 0);
  for (const name of ["git_status", "git_diff"]) {
    await assert.rejects(
      tools[name].run({ path: "../outside" }),
      (err) => err instanceof WorkspaceError && err.code === "outside",
    );
  }
});

test("git 工具：只放行 status 与 diff 子命令，路径拼接不能变成新参数", async (t) => {
  const root = await tempRoot(t);
  /** @type {import("../src/core/exec.js").ProcessOptions[]} */
  const calls = [];
  const { workspace, tools } = setupWithProcess(root, calls);
  assert.deepEqual(GIT_SUBCOMMANDS, ["status", "diff"]);
  await tools.git_status.run({});
  await tools.git_diff.run({ path: "src/a.js --exec=危险" });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args, [
    "-c",
    "core.quotePath=false",
    "--no-optional-locks",
    "--literal-pathspecs",
    "-C",
    workspace.root,
    "status",
    "--short",
    "--",
    ".",
  ]);
  assert.deepEqual(calls[1].args, [
    "-c",
    "core.quotePath=false",
    "--no-optional-locks",
    "--literal-pathspecs",
    "-C",
    workspace.root,
    "diff",
    "--no-color",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "--no-ext-diff",
    "--no-textconv",
    "--",
    "src/a.js --exec=危险",
  ]);
  assert.equal(calls[1].command, "git");
  assert.equal(calls[1].cwd, workspace.root);
  assert.equal(calls[1].maxChars, loadConfig({}).config.maxToolResultChars);
  assert.ok(!("shell" in calls[1]));
});

test("createKnowledgeTool：查询带上条数与信号，结果只保留允许字段", async () => {
  const config = loadConfig({}).config;
  const controller = new AbortController();
  /** @type {{ text: string, topK: number | undefined, signal?: AbortSignal }[]} */
  const calls = [];
  /** @type {typeof import("../src/core/store.js").search} */
  const searchLocal = async (text, topK, { signal } = {}) => {
    calls.push({ text, topK, signal });
    return [{ source: "说明.md", chunk: 0, text: "片段", similarity: 0.9 }];
  };
  const tool = createKnowledgeTool({ config, searchLocal, signal: controller.signal });
  const result = await tool.run({ query: "  项目结构  " });
  assert.equal(result.query, "项目结构");
  assert.deepEqual(result.results, [{ source: "说明.md", chunk: 0, text: "片段" }]);
  assert.equal(calls[0].text, "项目结构");
  assert.equal(calls[0].topK, config.topK);
  assert.equal(calls[0].signal, controller.signal);
  assert.equal(tool.permission, "read");
});

test("createCodeTools：最终十个工具为六只读两写入一执行一索引", async (t) => {
  const root = await tempRoot(t);
  const { tools } = setup(root);
  assert.deepEqual(Object.keys(tools), [
    "list_files",
    "read_file",
    "search_code",
    "git_status",
    "git_diff",
    "search_knowledge_base",
    "apply_patch",
    "write_file",
    "run_command",
    "search_code_index",
  ]);
  assert.equal(Object.values(tools).filter((tool) => tool.permission === "read").length, 7);
  assert.equal(Object.values(tools).filter((tool) => tool.permission === "write").length, 2);
  assert.equal(Object.values(tools).filter((tool) => tool.permission === "exec").length, 1);
});

test("createIndexTool：查询与条数透传，错误交还模型", async () => {
  /** @type {{ query: string, max?: number }[]} */
  const 调用 = [];
  const codeIndex = {
    search: async (/** @type {string} */ query, /** @type {any} */ options) => {
      调用.push({ query, max: options?.max });
      return { query, matches: [{ path: "src/a.js", line: 1, text: "命中" }] };
    },
  };
  const tool = createIndexTool({ config: loadConfig({}).config, codeIndex });
  const 结果 = await tool.run({ query: "createCodeAgent", max: 5 });
  assert.equal(结果.query, "createCodeAgent");
  assert.deepEqual(结果.matches, [{ path: "src/a.js", line: 1, text: "命中" }]);
  assert.equal(调用[0].max, 5);
  assert.equal(tool.permission, "read");
  const 故障工具 = createIndexTool({
    config: loadConfig({}).config,
    codeIndex: { search: async () => ({ query: "甲", matches: [], error: "集合不可达" }) },
  });
  assert.ok((await 故障工具.run({ query: "甲" })).error);
});

test("createCodeTools：索引工具始终存在且权限为只读", async (t) => {
  const root = await tempRoot(t);
  const { tools } = setup(root);
  assert.ok(tools.search_code_index);
  assert.equal(tools.search_code_index.permission, "read");
  const 结果 = await tools.search_code_index.run({ query: "甲" });
  assert.ok(结果.error || 结果.note, "未注入索引时应给出结构化提示");
});

test("read_file：空文件、超总行数请求与字符预算给出准确信息", async (t) => {
  const root = await tempRoot(t);
  await put(root, "empty.txt", "");
  const 五十行 = Array.from({ length: 50 }, (_, i) => `第${i}行`).join("\n");
  await put(root, "fifty.txt", 五十行);
  const { tools } = setup(root);
  const 空 = await tools.read_file.run({ path: "empty.txt" });
  assert.equal(空.total_lines, 0);
  assert.equal(空.text, "");
  assert.equal(空.truncated, false);
  const 超范围 = await tools.read_file.run({ path: "fifty.txt", end_line: 1000 });
  assert.equal(超范围.end_line, 50);
  assert.equal(超范围.truncated, false);
  const 限量 = setup(root, { maxToolResultChars: 60 }).tools;
  const 预算 = await 限量.read_file.run({ path: "fifty.txt" });
  assert.equal(预算.truncated, true);
  assert.ok(/** @type {number} */ (预算.end_line) < 50);
});

test("read_file：超大文件与二进制文件给出结构化拒绝", async (t) => {
  const root = await tempRoot(t);
  await put(root, "big.txt", "字".repeat(600000));
  await put(root, "bin.dat", "文本\0更多");
  const { tools } = setup(root);
  assert.ok((await tools.read_file.run({ path: "big.txt" })).error);
  assert.ok((await tools.read_file.run({ path: "bin.dat" })).error);
});

test("忽略规则：.gitignore 里的目录不进入目录树与检索结果", async (t) => {
  const root = await tempRoot(t);
  await put(root, ".gitignore", "ignored/\n");
  await put(root, "ignored/a.js", "秘密标记\n");
  await put(root, "src/a.js", "公开标记\n");
  const { tools } = setup(root);
  const 目录 = await tools.list_files.run({});
  assert.ok(!(/** @type {string[]} */ (目录.files).some((文件) => 文件.includes("ignored"))));
  const 命中 = await tools.search_code.run({ query: "秘密标记" });
  assert.deepEqual(命中.matches, []);
  const 可见 = await tools.search_code.run({ query: "公开标记" });
  assert.ok(/** @type {string[]} */ (可见.matches).length > 0);
});
