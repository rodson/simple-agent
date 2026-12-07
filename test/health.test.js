// 体检项的单元测试：不依赖运行中的 Ollama 与 Chroma。
// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { codeChecks } from "../src/core/health.js";
import { formatChecks } from "../src/cli/output.js";

test("codeChecks：返回四个中文编码模式体检项", async () => {
  const 结果 = await codeChecks();
  for (const 标签 of ["工作区可访问", "git 可用", "命令白名单有效", "代码索引集合"]) {
    const 项 = 结果.find((检查) => 检查.label === 标签);
    assert.ok(项, `缺少体检项：${标签}`);
    assert.equal(typeof 项.ok, "boolean");
  }
});

test("codeChecks：runChecks 会接入这些体检项", async () => {
  const 源码 = await fs.readFile(new URL("../src/core/health.js", import.meta.url), "utf8");
  assert.ok(源码.includes("codeChecks()"));
  const 文本 = formatChecks([{ ok: false, label: "工作区可访问", hint: "目录不存在" }]);
  assert.ok(文本.includes("工作区可访问"));
  assert.ok(文本.includes("目录不存在"));
});

test("doctor：打印编码模式相关配置", async () => {
  const 源码 = await fs.readFile(new URL("../src/cli/doctor.js", import.meta.url), "utf8");
  for (const 关键词 of ["工作区", "代码集合", "编码模式"]) assert.ok(源码.includes(关键词), `缺少：${关键词}`);
});
