// @ts-check

/**
 * @typedef {import("../approval.js").Permission} Permission
 * @typedef {import("../ollama.js").ToolSchema} ToolSchema
 *
 * @typedef {{ description: string, parameters: object, permission: Permission,
 *   run: (args: Record<string, unknown>) => Promise<Record<string, unknown>> }} RegisteredTool
 * @typedef {Record<string, RegisteredTool>} ToolSet
 */

/** 截断标注；中间的数字就是被丢弃的字符数。
 * @param {number} dropped
 */
function marker(dropped) {
  return `\n…[已截断 ${dropped} 个字符]…\n`;
}

/**
 * 把工具集转成模型能看懂的声明；权限标签与执行函数只留在工具集里。
 * @param {ToolSet} tools
 * @returns {ToolSchema[]}
 */
export function toolSchemas(tools) {
  return Object.entries(tools).map(([name, { description, parameters }]) => ({
    type: "function",
    function: { name, description, parameters },
  }));
}

/**
 * 工具结果进入消息前的截断：保留头尾，中间标注被丢弃的字符数，结果不超过 maxChars。
 * 标注里的数字会影响标注长度，故迭代到数字稳定；标注比预算还长时只返回标注的前几个字符。
 * @param {string} text
 * @param {number} maxChars
 */
export function truncateToolResult(text, maxChars) {
  const budget = Math.max(0, maxChars);
  if (text.length <= budget) return text;

  let dropped = text.length;
  let label = marker(dropped);
  if (label.length >= budget) return label.slice(0, budget);
  for (let i = 0; i < 8; i++) {
    const next = text.length - (budget - label.length);
    if (next === dropped) break;
    dropped = next;
    label = marker(dropped);
  }
  const keep = Math.max(0, budget - label.length);
  const head = Math.floor(keep / 2);
  const tail = keep - head;
  const result = text.slice(0, head) + label + (tail > 0 ? text.slice(text.length - tail) : "");
  return result.length <= budget ? result : result.slice(0, budget);
}
