// 固定编码任务基准：全部用假模型与假子进程，度量仅反映循环本身的轮数与耗时。
// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/core/config.js";
import { createWorkspace } from "../src/core/workspace.js";
import { createCodeAgent } from "../src/core/codeagent.js";
import { fakeChat } from "./helpers.js";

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

const 固定任务 = ["这个函数在哪？", "为什么会失败？", "建议怎么改？", "说明目录树结构", "找出与验证闭环相关的代码"];

test("固定任务基准：记录成功率、平均轮数与耗时并明确标注假模型", async (t) => {
  const 根 = await fs.mkdtemp(path.join(os.tmpdir(), "编码基准测试-"));
  t.after(() => fs.rm(根, { recursive: true, force: true }));
  const workspace = createWorkspace({ root: 根 });
  const config = { ...loadConfig({}).config, workspaceDir: 根, maxCodeRounds: 4 };
  const 开始 = Date.now();
  /** @type {{ 任务: string, 成功: boolean, 轮数: number, 耗时: number }[]} */
  const 记录 = [];
  for (const 任务 of 固定任务) {
    const 起点 = Date.now();
    const { chat, calls } = fakeChat([{ content: "已完成分析" }]);
    const agent = createCodeAgent({ config, chat, workspace, searchLocal: noHits, runProcess: fakeRunProcess });
    const 结果 = await agent.answer(任务);
    记录.push({ 任务, 成功: 结果.answer === "已完成分析", 轮数: calls.length, 耗时: Date.now() - 起点 });
  }
  const 成功数 = 记录.filter((项) => 项.成功).length;
  const 平均轮数 = 记录.reduce((总和, 项) => 总和 + 项.轮数, 0) / 记录.length;
  const 耗时 = Date.now() - 开始;
  const 文本 = [
    "固定编码任务基准（假模型、假子进程；成功率不代表真实模型表现）",
    `任务数：${记录.length}`,
    `成功率：${成功数}/${记录.length}`,
    `平均轮数：${平均轮数}`,
    `耗时：${耗时} 毫秒`,
    ...记录.map((项) => `  - ${项.任务}：${项.成功 ? "成功" : "失败"}，${项.轮数} 轮，${项.耗时} 毫秒`),
  ].join("\n");
  await fs.writeFile(
    new URL("../.superpowers/sdd/2026-12-07-编码助手阶段5-质量与文档/benchmark.log", import.meta.url),
    `${文本}\n`,
  );
  assert.equal(成功数, 固定任务.length);
  for (const 字段 of ["假模型", "成功率", "平均轮数", "耗时"]) assert.ok(文本.includes(字段));
  assert.equal(
    (
      await fs.readFile(
        new URL("../.superpowers/sdd/2026-12-07-编码助手阶段5-质量与文档/benchmark.log", import.meta.url),
        "utf8",
      )
    ).trim(),
    文本,
  );
});
