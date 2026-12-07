// @ts-check
import { spawn } from "node:child_process";
import { abortError, errorMessage } from "./errors.js";

/**
 * @typedef {{ code: number | null, stdout: string, stderr: string, timedOut: boolean, truncated: boolean,
 *   killed: boolean }} ProcessResult
 * @typedef {{ command: string, args?: string[], cwd?: string, timeoutMs?: number, maxChars?: number,
 *   signal?: AbortSignal }} ProcessOptions
 */

/** 终止信号后的强杀宽限期。 */
const KILL_GRACE_MS = 200;

/**
 * 只读式子进程调用：禁用外壳、参数数组化，输出按上限截断，支持超时与取消。
 * 子进程单独成组，超时或取消时先发终止信号、宽限期后强杀整组，避免忽略信号或派生子进程留下孤儿。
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
    let killed = false;
    let settled = false;
    /** @type {NodeJS.Timeout | undefined} */
    let escalation;
    const child = spawn(command, args, { cwd, shell: false, stdio: ["ignore", "pipe", "pipe"], detached: true });
    child.stdout?.setEncoding("utf8"); // 按流解码，多字节中文跨数据块也不会变成替换符
    child.stderr?.setEncoding("utf8");

    /** 对整个进程组发信号；拿不到进程号时退回只结束主进程。
     * @param {NodeJS.Signals} signalName
     */
    const killGroup = (signalName) => {
      try {
        if (child.pid) process.kill(-child.pid, signalName);
      } catch {
        try {
          child.kill(signalName);
        } catch {
          // 进程可能已经退出，无需再处理
        }
      }
    };

    /** 超时或取消：终止信号后给一点宽限期，再强杀整组。 */
    const forceKill = () => {
      killed = true;
      killGroup("SIGTERM");
      escalation = setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS);
      escalation.unref();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      forceKill();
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
     * @param {string} chunk
     */
    const append = (current, chunk) => {
      const room = Math.max(0, maxChars - current.length);
      if (chunk.length > room) truncated = true;
      return current + chunk.slice(0, room);
    };

    child.stdout?.on("data", (/** @type {string} */ chunk) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on("data", (/** @type {string} */ chunk) => {
      stderr = append(stderr, chunk);
    });

    child.on("error", (err) => {
      stderr = append(stderr, errorMessage(err));
      settle({ code: null, stdout, stderr, timedOut, truncated, killed });
    });
    child.on("close", (code) => {
      clearTimeout(escalation); // 进程已退出，无需再升级强杀
      settle({ code, stdout, stderr, timedOut, truncated, killed });
    });

    /** 取消信号：杀进程组并立即向上抛 AbortError，不等子进程收尾。 */
    function onAbort() {
      abort(() => {
        forceKill();
        reject(abortError());
      });
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
