// 任务级检查点与撤销的单元测试：只用临时目录。
// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createWorkspace, WorkspaceError } from "../src/core/workspace.js";
import { createCheckpoint, formatChanges } from "../src/core/checkpoint.js";

/** @param {import("node:test").TestContext} t */
async function 临时工作区(t) {
  const 根 = await fs.mkdtemp(path.join(os.tmpdir(), "检查点测试-"));
  t.after(() => fs.rm(根, { recursive: true, force: true }));
  return { 根, checkpoint: createCheckpoint({ workspace: createWorkspace({ root: 根 }) }) };
}

test("createCheckpoint：变更清单按路径排序，差异文本含每条路径", async (t) => {
  const { checkpoint } = await 临时工作区(t);
  await checkpoint.snapshot([
    { path: "b.js", before: "旧内容", after: "新内容" },
    { path: "a.js", before: null, after: "新文件" },
  ]);
  assert.deepEqual(checkpoint.changes(), [
    { path: "a.js", before: null, after: "新文件" },
    { path: "b.js", before: "旧内容", after: "新内容" },
  ]);
  const 文本 = checkpoint.diff();
  for (const 片段 of ["--- a.js", "+++ a.js", "--- b.js", "+++ b.js", "-旧内容", "+新内容"]) {
    assert.ok(文本.includes(片段), `差异缺少：${片段}`);
  }
});

test("createCheckpoint：撤销还原修改文件、删除新建文件并返回清单", async (t) => {
  const { 根, checkpoint } = await 临时工作区(t);
  await fs.writeFile(path.join(根, "a.js"), "旧内容\n");
  await fs.writeFile(path.join(根, "new.js"), "新文件\n");
  await checkpoint.snapshot([
    { path: "a.js", before: "旧内容\n", after: "改后内容\n" },
    { path: "new.js", before: null, after: "新文件\n" },
  ]);
  await fs.writeFile(path.join(根, "a.js"), "改后内容\n");
  const 结果 = await checkpoint.undo();
  assert.deepEqual(结果.restored, ["a.js", "new.js"]);
  assert.equal(await fs.readFile(path.join(根, "a.js"), "utf8"), "旧内容\n");
  await assert.rejects(fs.readFile(path.join(根, "new.js"), "utf8"), { code: "ENOENT" });
});

test("createCheckpoint：空检查点可安全撤销且给出中文提示", async (t) => {
  const { checkpoint } = await 临时工作区(t);
  assert.deepEqual(await checkpoint.undo(), { restored: [], skipped: [] });
  assert.ok(formatChanges([]).includes("暂无变更"));
  assert.ok(formatChanges(checkpoint.changes()).includes("暂无变更"));
});

test("createCheckpoint：越界快照路径撤销时给出结构化拒绝", async (t) => {
  const { checkpoint } = await 临时工作区(t);
  await assert.rejects(
    checkpoint.snapshot([{ path: "../outside", before: "旧", after: "新" }]),
    (err) => err instanceof WorkspaceError && err.code === "outside",
  );
});
