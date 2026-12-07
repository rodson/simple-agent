// 上下文预算与历史摘要的单元测试：纯函数，不启动模型。
// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import { fitMessages, summarizeHistory } from "../src/core/context.js";

/** @param {import("../src/core/ollama.js").ChatMessage[]} messages */
const 长度 = (messages) => messages.reduce((sum, message) => sum + message.content.length, 0);

test("fitMessages：未超预算时原样返回", () => {
  /** @type {import("../src/core/ollama.js").ChatMessage[]} */
  const 消息 = [
    { role: "system", content: "系统提示词" },
    { role: "user", content: "问题" },
  ];
  assert.deepEqual(fitMessages(消息, 10000), 消息);
});

test("fitMessages：优先丢弃早期工具结果，保留系统消息、当前失败信息与收尾问题", () => {
  /** @type {import("../src/core/ollama.js").ChatMessage[]} */
  const 消息 = [
    { role: "system", content: "系统提示词" },
    { role: "system", content: "预加载资料" },
    { role: "user", content: "问题" },
    { role: "tool", tool_name: "read_file", content: `早期工具结果${"字".repeat(200)}` },
    { role: "tool", tool_name: "run_command", content: "当前失败信息" },
    { role: "user", content: "请直接给出最终答案" },
  ];
  const 结果 = fitMessages(消息, 100);
  assert.ok(长度(结果) <= 100);
  assert.ok(!结果.some((message) => message.content.includes("早期工具结果")));
  assert.ok(结果.some((message) => message.content.includes("当前失败信息")));
  assert.ok(结果.some((message) => message.content === "系统提示词"));
  assert.ok(结果.some((message) => message.content === "预加载资料"));
  assert.equal(结果.at(-1)?.content, "请直接给出最终答案");
});

test("summarizeHistory：只用问答文本，超预算时最早几轮变中文摘要", () => {
  /** @type {import("../src/core/ollama.js").ChatMessage[]} */
  const 消息 = [
    { role: "user", content: "第一问" },
    { role: "assistant", content: "第一答" },
    { role: "tool", tool_name: "read_file", content: "不该进入历史" },
    { role: "user", content: "第二问" },
    { role: "assistant", content: "第二答" },
    { role: "user", content: "最近一问" },
    { role: "assistant", content: "最近一答" },
  ];
  const 摘要 = summarizeHistory(消息, 12);
  assert.ok(摘要.some((message) => message.content.includes("历史摘要")));
  assert.ok(摘要.some((message) => message.content === "最近一答"));
  assert.ok(!摘要.some((message) => message.content.includes("不该进入历史")));
  assert.ok(摘要.every((message) => ["system", "user", "assistant"].includes(message.role)));
  assert.deepEqual(summarizeHistory(消息.slice(0, 2), 1000), 消息.slice(0, 2));
});
