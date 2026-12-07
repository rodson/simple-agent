// @ts-check
import { search } from "../store.js";

/**
 * @typedef {object} KnowledgeToolDeps
 * @property {import("../config.js").Config} config
 * @property {typeof import("../store.js").search} [searchLocal]
 * @property {AbortSignal} [signal]
 */

/**
 * 编码模式复用的本地知识库工具：只包一层检索调用，不改问答模式的既有实现。
 * @param {KnowledgeToolDeps} deps
 * @returns {import("./registry.js").RegisteredTool}
 */
export function createKnowledgeTool({ config, searchLocal = search, signal }) {
  return {
    description: "在个人知识库中检索项目文档与说明资料；返回片段与来源。",
    parameters: {
      type: "object",
      properties: { query: { type: "string", description: "检索关键词或完整问题" } },
      required: ["query"],
    },
    permission: "read",
    /** @param {Record<string, unknown>} args */
    async run(args) {
      const query = String(args.query ?? "").trim();
      const hits = await searchLocal(query, config.topK, { signal });
      return { query, results: hits.map(({ source, chunk, text }) => ({ source, chunk, text })) };
    },
  };
}
