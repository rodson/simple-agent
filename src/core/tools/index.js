// @ts-check
import { errorMessage } from "../errors.js";

/**
 * 只读的代码索引检索工具：把向量命中与字面命中的并集交给模型。
 * 索引未就绪或集合故障时返回结构化错误，不抛异常、不打印。
 * @param {{ config: import("../config.js").Config,
 *   codeIndex?: { search: (query: string, options?: { max?: number, signal?: AbortSignal }) => Promise<{
 *     query: string, matches: { path: string, line: number, text: string }[], error?: string, note?: string }> },
 *   signal?: AbortSignal }} deps
 * @returns {import("./registry.js").RegisteredTool}
 */
export function createIndexTool({ config: _config, codeIndex, signal }) {
  return {
    description: "在代码索引里做向量与字面混合检索，返回带路径与行号的命中；索引未就绪时给出结构化提示。",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "检索词或符号名" },
        max: { type: "number", description: "最多返回多少条命中，默认 10" },
      },
      required: ["query"],
    },
    permission: "read",
    /** @param {Record<string, unknown>} args */
    async run(args) {
      const query = String(args.query ?? "").trim();
      if (!query) return { error: "检索内容不能为空" };
      if (!codeIndex) return { error: "代码索引尚未就绪，可用 search_code 做字面检索" };
      const max = Math.max(1, Number(args.max) || 10);
      try {
        const result = await codeIndex.search(query, { max, signal });
        if (result.error) return { error: result.error };
        return { query, matches: result.matches, ...(result.note ? { note: result.note } : {}) };
      } catch (err) {
        return { error: `代码索引检索失败：${errorMessage(err).split("\n")[0]}` };
      }
    },
  };
}
