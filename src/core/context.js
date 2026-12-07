// @ts-check
import { truncateToolResult } from "./tools/registry.js";

/**
 * @typedef {import("./ollama.js").ChatMessage} ChatMessage
 */

/** @param {ChatMessage[]} messages */
function size(messages) {
  return messages.reduce(
    (sum, message) =>
      sum + message.content.length + (message.tool_calls ? JSON.stringify(message.tool_calls).length : 0),
    0,
  );
}

/**
 * 把对话历史压成只含问答文本的摘要；超出预算时把最早几轮替换成一条中文摘要。
 * @param {ChatMessage[]} messages
 * @param {number} maxChars
 * @returns {ChatMessage[]}
 */
export function summarizeHistory(messages, maxChars) {
  const text = messages.filter((message) => message.role === "user" || message.role === "assistant");
  if (size(text) <= maxChars) return text;
  /** @type {ChatMessage[]} */
  const kept = [];
  let used = 0;
  for (let i = text.length - 1; i >= 0; i--) {
    const message = text[i];
    if (used + message.content.length > maxChars) break;
    kept.unshift(message);
    used += message.content.length;
  }
  const omitted = text.length - kept.length;
  if (omitted === 0) return kept;
  return [
    { role: "system", content: `（历史摘要：前 ${omitted} 条问答已省略；仅保留最近 ${kept.length} 条）` },
    ...kept,
  ];
}

/**
 * 让消息总体不超过预算：系统消息、当前用户问题、当前差异与失败信息不可丢，
 * 优先丢弃早期工具结果，其次截断较早的助手内容，最后才动预加载资料。
 * @param {ChatMessage[]} messages
 * @param {number} maxChars
 * @returns {ChatMessage[]}
 */
export function fitMessages(messages, maxChars) {
  const budget = Math.max(1, maxChars);
  /** @param {{ message: ChatMessage, index: number }[]} items */
  const asMessages = (items) => items.map((item) => item.message);
  if (size(messages) <= budget) return messages;
  const lastUser = messages.findLastIndex((message) => message.role === "user");
  const lastTool = messages.findLastIndex((message) => message.role === "tool");
  const protectedIdx = new Set([0, 1, lastUser, lastTool].filter((index) => index >= 0));

  /** @type {{ message: ChatMessage, index: number }[]} */
  let items = messages
    .map((message, index) => ({ message, index }))
    .filter(({ message, index }) => !(message.role === "tool" && !protectedIdx.has(index)));
  if (size(asMessages(items)) <= budget) return asMessages(items);

  for (const item of items) {
    if (size(asMessages(items)) <= budget) break;
    if (protectedIdx.has(item.index) || item.message.content.length <= 20) continue;
    item.message = { ...item.message, content: truncateToolResult(item.message.content, 20) };
  }
  // 仍超预算时从最旧的非保护消息开始丢弃，最后只截断预加载资料
  while (size(asMessages(items)) > budget && items.length > protectedIdx.size) {
    const at = items.findIndex(({ index }) => !protectedIdx.has(index));
    if (at === -1) break;
    items.splice(at, 1);
  }
  if (size(asMessages(items)) > budget) {
    items = items.map((item) =>
      item.index === 1
        ? {
            ...item,
            message: { ...item.message, content: truncateToolResult(item.message.content, Math.max(20, budget / 3)) },
          }
        : item,
    );
  }
  return asMessages(items);
}
