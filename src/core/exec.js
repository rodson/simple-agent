// @ts-check
import { spawn } from "node:child_process";
import { abortError, errorMessage } from "./errors.js";

/**
 * @typedef {{ code: number | null, stdout: string, stderr: string, timedOut: boolean, truncated: boolean }} ProcessResult
 * @typedef {{ command: string, args?: string[], cwd?: string, timeoutMs?: number, maxChars?: number,
 *   signal?: AbortSignal }} ProcessOptions
 */

/**
 * 只读式子进程调用：禁用外壳、参数数组化，输出按上限截断，支持超时与取消。
 * 命令不存在等启动失败也返回结构化结果，不会抛出未捕获异常；取消则拒绝 AbortError。
 * @param {ProcessOptions} options
 * @returns {Promise<ProcessResult>}
 */
export function runProcess({ command, args = [], cwd, timeoutMs = 120000, maxChars = 12000, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }

    let stdout = "";
    let stderr = "";
    let truncated = false;
    let timedOut = false;
    let settled = false;
    const child = spawn(command, args, { cwd, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);

    /** 清理监听与计时器，保证只结算一次。 */
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    /** @param {ProcessResult} result */
    const settle = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    /** @param {() => void} action */
    const abort = (action) => {
      if (settled) return;
      settled = true;
      cleanup();
      action();
    };

    /** 追加数据但不超过上限；超限即标记截断。
     * @param {string} current
     * @param {string | Buffer} chunk
     */
    const append = (current, chunk) => {
      const room = Math.max(0, maxChars - current.length);
      const text = String(chunk);
      if (text.length > room) truncated = true;
      return current + text.slice(0, room);
    };

    child.stdout?.on("data", (chunk) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr = append(stderr, chunk);
    });

    child.on("error", (err) => {
      stderr = append(stderr, errorMessage(err));
      settle({ code: null, stdout, stderr, timedOut, truncated });
    });
    child.on("close", (code) => {
      settle({ code, stdout, stderr, timedOut, truncated });
    });

    /** 取消信号：杀进程并立即向上抛 AbortError，不等子进程收尾。 */
    function onAbort() {
      abort(() => {
        child.kill();
        reject(abortError());
      });
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
