// @ts-check
import { abortError, isAbort } from "./errors.js";

/**
 * @typedef {"read" | "write" | "exec" | "network"} Permission
 * @typedef {{ permission: Permission, title: string, detail?: string, signal?: AbortSignal }} ApprovalRequest
 * @typedef {(request: ApprovalRequest) => unknown} ApprovalHandler
 * @typedef {{ allow(request: ApprovalRequest): Promise<boolean> }} ApprovalPolicy
 */

/**
 * 只读自动放行；写入、执行与联网都需要审批。
 * @param {Permission} permission
 */
export function requiresApproval(permission) {
  return permission !== "read";
}

/**
 * 审批策略：核心层只发请求，等待用户输入由交互层通过 request 注入，核心层不打印。
 * @param {{ autoApprove?: boolean, request?: ApprovalHandler }} [options]
 * @returns {ApprovalPolicy}
 */
export function createApprovalPolicy({ autoApprove = false, request = async () => false } = {}) {
  return {
    /** @param {ApprovalRequest} approvalRequest */
    async allow(approvalRequest) {
      const { permission, signal } = approvalRequest;
      if (signal?.aborted) throw abortError();
      if (!requiresApproval(permission)) return true;
      // 白名单：只有写入与执行会自动放行，联网与未知权限标签一律仍需审批
      if (autoApprove && (permission === "write" || permission === "exec")) return true;
      try {
        return (await request(approvalRequest)) === true;
      } catch (err) {
        if (isAbort(err)) throw err;
        return false;
      }
    },
  };
}
