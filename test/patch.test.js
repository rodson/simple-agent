// 补丁解析与差异生成的单元测试：纯函数，不触碰任何工作区文件。
// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createWorkspace } from "../src/core/workspace.js";
import { parsePatch, formatDiff, applyChange, applyPatchBatch } from "../src/core/patch.js";

/** @param {string | { error: string }} 结果 @returns {string | undefined} */
const 错误 = (结果) => (typeof 结果 === "string" ? undefined : 结果.error);

const 单块 = ["*** 修改文件：src/a.js", "@@", "-旧文本", "+新文本", "*** 结束修改"].join("\n");

test("parsePatch：单块补丁解析出路径、旧文本与新文本", () => {
  assert.deepEqual(parsePatch(单块), {
    blocks: [{ path: "src/a.js", oldText: "旧文本", newText: "新文本" }],
  });
});

test("parsePatch：多块补丁按声明顺序解析且保留块内换行", () => {
  const 多块 = [
    "*** 修改文件：src/a.js",
    "@@",
    "-第一行",
    "-第二行",
    "+新的第一",
    "+新的第二",
    "*** 结束修改",
    "*** 修改文件：src/b.js",
    "@@",
    "-旧值",
    "+新值",
    "*** 结束修改",
  ].join("\n");
  assert.deepEqual(parsePatch(多块), {
    blocks: [
      { path: "src/a.js", oldText: "第一行\n第二行", newText: "新的第一\n新的第二" },
      { path: "src/b.js", oldText: "旧值", newText: "新值" },
    ],
  });
});

test("parsePatch：旧文本或新文本为空行时仍合法", () => {
  const 空旧文本 = ["*** 修改文件：src/a.js", "-", "+新文本", "*** 结束修改"].join("\n");
  assert.deepEqual(parsePatch(空旧文本), {
    blocks: [{ path: "src/a.js", oldText: "", newText: "新文本" }],
  });
  const 空新文本 = ["*** 修改文件：src/b.js", "-旧文本", "+", "*** 结束修改"].join("\n");
  assert.deepEqual(parsePatch(空新文本), {
    blocks: [{ path: "src/b.js", oldText: "旧文本", newText: "" }],
  });
});

test("parsePatch：格式错误返回结构化错误而不是抛异常", () => {
  const 错误样本 = [
    ["*** 修改文件：src/a.js", "-旧文本", "+新文本"].join("\n"), // 缺少结束标记
    ["*** 修改文件：", "-旧文本", "+新文本", "*** 结束修改"].join("\n"), // 路径为空
    [单块, 单块].join("\n"), // 重复路径
    ["*** 修改文件：src/a.js", "+新文本", "*** 结束修改"].join("\n"), // 无 - 行
    ["*** 修改文件：src/a.js", "-旧文本", "*** 结束修改"].join("\n"), // 无 + 行
    "这不是补丁", // 块外出现无关文字
  ];
  for (const 样本 of 错误样本) {
    const 结果 = parsePatch(样本);
    assert.equal(typeof 结果.error, "string", `样本应返回错误：${样本}`);
  }
});

test("formatDiff：输出旧行、新行与每条路径", () => {
  const 文本 = formatDiff([
    { path: "src/a.js", oldText: "第一行\n第二行", newText: "新的第一" },
    { path: "src/b.js", oldText: "旧值", newText: "新值" },
  ]);
  for (const 片段 of ["--- src/a.js", "+++ src/a.js", "-第一行", "-第二行", "+新的第一", "--- src/b.js", "+新值"]) {
    assert.ok(文本.includes(片段), `差异缺少：${片段}`);
  }
});

/** 每个测试自建临时工作区，结束即清理。
 * @param {import("node:test").TestContext} t
 */
async function 临时工作区(t) {
  const 根 = await fs.mkdtemp(path.join(os.tmpdir(), "补丁测试-"));
  t.after(() => fs.rm(根, { recursive: true, force: true }));
  return { 根, workspace: createWorkspace({ root: 根 }) };
}

test("applyChange：旧文本唯一才替换，空旧文本一律拒绝", () => {
  assert.equal(applyChange("甲值乙", "值", "新"), "甲新乙");
  assert.ok(错误(applyChange("值值", "值", "新")));
  assert.ok(错误(applyChange("甲乙", "不存在", "新")));
  assert.ok(错误(applyChange("旧内容", "", "全新")));
});

test("applyPatchBatch：多文件批次落盘并返回变更清单，无临时文件残留", async (t) => {
  const { 根, workspace } = await 临时工作区(t);
  await fs.writeFile(path.join(根, "a.js"), "const 值 = 1;\n");
  await fs.writeFile(path.join(根, "b.js"), "function 旧() {}\n");
  const 结果 = await applyPatchBatch({
    workspace,
    blocks: [
      { path: "a.js", oldText: "值", newText: "新值" },
      { path: "b.js", oldText: "旧", newText: "新" },
    ],
  });
  assert.deepEqual(结果.changes, [
    { path: "a.js", before: "const 值 = 1;\n", after: "const 新值 = 1;\n" },
    { path: "b.js", before: "function 旧() {}\n", after: "function 新() {}\n" },
  ]);
  assert.equal(await fs.readFile(path.join(根, "a.js"), "utf8"), "const 新值 = 1;\n");
  assert.equal(await fs.readFile(path.join(根, "b.js"), "utf8"), "function 新() {}\n");
  assert.ok(!(await fs.readdir(根)).some((名字) => 名字.endsWith(".tmp")));
});

test("applyPatchBatch：第二块旧文本不唯一时整体零写入", async (t) => {
  const { 根, workspace } = await 临时工作区(t);
  await fs.writeFile(path.join(根, "a.js"), "const 值 = 1;\n");
  await fs.writeFile(path.join(根, "b.js"), "值 与 值\n");
  const 结果 = await applyPatchBatch({
    workspace,
    blocks: [
      { path: "a.js", oldText: "值", newText: "新值" },
      { path: "b.js", oldText: "值", newText: "新" },
    ],
  });
  assert.ok(结果.error);
  assert.equal(await fs.readFile(path.join(根, "a.js"), "utf8"), "const 值 = 1;\n");
  assert.equal(await fs.readFile(path.join(根, "b.js"), "utf8"), "值 与 值\n");
});

test("applyPatchBatch：信号已取消时零写入", async (t) => {
  const { 根, workspace } = await 临时工作区(t);
  await fs.writeFile(path.join(根, "a.js"), "const 值 = 1;\n");
  const 控制器 = new AbortController();
  控制器.abort();
  const 结果 = await applyPatchBatch({
    workspace,
    blocks: [{ path: "a.js", oldText: "值", newText: "新值" }],
    signal: 控制器.signal,
  });
  assert.ok(结果.error);
  assert.equal(await fs.readFile(path.join(根, "a.js"), "utf8"), "const 值 = 1;\n");
});

test("applyPatchBatch：越界与敏感路径给出结构化错误且不产生文件", async (t) => {
  const { 根, workspace } = await 临时工作区(t);
  await fs.writeFile(path.join(根, "a.js"), "const 值 = 1;\n");
  for (const 路径 of ["../outside", ".env"]) {
    const 结果 = await applyPatchBatch({ workspace, blocks: [{ path: 路径, oldText: "", newText: "新" }] });
    assert.ok(结果.error);
  }
  assert.deepEqual(await fs.readdir(根), ["a.js"]);
  assert.equal(await fs.readFile(path.join(根, "a.js"), "utf8"), "const 值 = 1;\n");
});
