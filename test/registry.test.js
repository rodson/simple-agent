// 工具注册表与结果截断的单元测试；不依赖外部服务。
// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import { toolSchemas, truncateToolResult } from "../src/core/tools/registry.js";

/**
 * @param {import("../src/core/approval.js").Permission} permission
 * @returns {import("../src/core/tools/registry.js").ToolSet}
 */
function sampleTools(permission = "read") {
  return {
    first: {
      description: "列出文件",
      parameters: { type: "object", properties: { path: { type: "string" } } },
      permission,
      run: async () => ({ files: [] }),
    },
    second: {
      description: "读取文件",
      parameters: { type: "object", properties: {} },
      permission: "exec",
      run: async () => ({ text: "" }),
    },
  };
}

test("toolSchemas：按注册顺序生成声明，不泄漏权限标签与执行函数", () => {
  const tools = sampleTools();
  const schemas = toolSchemas(tools);
  assert.equal(schemas.length, 2);
  assert.deepEqual(schemas, [
    { type: "function", function: { name: "first", description: "列出文件", parameters: tools.first.parameters } },
    { type: "function", function: { name: "second", description: "读取文件", parameters: tools.second.parameters } },
  ]);
  assert.equal(tools.first.permission, "read");
  assert.equal(tools.second.permission, "exec");
  assert.ok(!JSON.stringify(schemas).includes("permission"));
  assert.ok(!JSON.stringify(schemas).includes("run"));
});

test("truncateToolResult：未超上限的文本原样返回", () => {
  assert.equal(truncateToolResult("短文本", 30), "短文本");
  assert.equal(truncateToolResult("恰好八个字符", 6), "恰好八个字符");
});

test("truncateToolResult：超长文本保留头尾并标注被丢弃的字符数", () => {
  const text = "头".repeat(40) + "尾".repeat(40);
  const result = truncateToolResult(text, 30);
  assert.ok(result.includes("已截断"));
  assert.ok(result.startsWith("头"));
  assert.ok(result.endsWith("尾"));
  assert.ok(result.length <= 30);
  const marker = /已截断 (\d+) 个字符/.exec(result);
  assert.ok(marker);
  const kept = (result.match(/头/g) ?? []).length + (result.match(/尾/g) ?? []).length;
  assert.equal(Number(marker[1]), text.length - kept);
});

test("truncateToolResult：上限极小时不抛异常且结果不超上限", () => {
  const text = "头".repeat(40) + "尾".repeat(40);
  for (const maxChars of [0, 1, 3, 8, 15]) {
    const result = truncateToolResult(text, maxChars);
    assert.ok(result.length <= maxChars);
  }
});
