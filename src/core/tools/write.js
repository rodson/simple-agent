// @ts-check
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { errorMessage } from "../errors.js";
import { formatDiff, parsePatch, applyPatchBatch } from "../patch.js";
import { IGNORED_DIRS, isSensitiveName, WorkspaceError } from "../workspace.js";

/**
 * @typedef {object} WriteToolsDeps
 * @property {ReturnType<typeof import("../workspace.js").createWorkspace>} workspace
 * @property {import("../config.js").Config} config
 * @property {import("../checkpoint.js").Checkpoint} checkpoint
 * @property {AbortSignal} [signal]
 */

/** 配置与锁文件一律禁写，防止白名单验证命令被脚本劫持。 */
const FORBIDDEN_NAMES = new Set([
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  ".npmrc",
]);

/** 路径任一段命中配置、锁文件、忽略目录或敏感文件名时禁止写入。
 * @param {string} relative
 */
export function isForbiddenWrite(relative) {
  return relative
    .split("/")
    .some(
      (segment) =>
        FORBIDDEN_NAMES.has(segment.toLowerCase()) ||
        isSensitiveName(segment) ||
        IGNORED_DIRS.includes(segment.toLowerCase()),
    );
}

/** 路径沙箱 + 写入禁区的统一校验；错误一律转成结构化结果。
 * @param {ReturnType<typeof import("../workspace.js").createWorkspace>} workspace
 * @param {unknown} raw
 * @returns {Promise<{ absolute: string, relative: string } | { error: string }>}
 */
async function resolveWritable(workspace, raw) {
  try {
    const { absolute, relative } = await workspace.resolvePath(String(raw ?? ""));
    if (isForbiddenWrite(relative)) return { error: `禁止写入配置或敏感文件：${relative}` };
    return { absolute, relative };
  } catch (err) {
    if (err instanceof WorkspaceError) return { error: err.message };
    return { error: `路径校验失败：${errorMessage(err).split("\n")[0]}` };
  }
}

/**
 * 创建两个写入工具。二者只负责组装与校验，真正的原子写与回滚在 patch.js。
 * @param {WriteToolsDeps} deps
 * @returns {{ apply_patch: import("./registry.js").RegisteredTool, write_file: import("./registry.js").RegisteredTool }}
 */
export function createWriteTools(deps) {
  const { workspace, checkpoint, signal } = deps;

  return {
    apply_patch: {
      description:
        "按「文件路径 + 旧文本块 + 新文本块」修改已有文件；格式：*** 修改文件：路径 / @@ / -旧文本 / +新文本 / *** 结束修改。旧文本必须唯一匹配且不能为空，整批失败则整体回滚。",
      parameters: {
        type: "object",
        properties: {
          patch: { type: "string", description: "补丁文本，以 *** 修改文件：路径 开始、*** 结束修改 结尾" },
        },
        required: ["patch"],
      },
      permission: "write",
      /** @param {Record<string, unknown>} args */
      async run(args) {
        if (signal?.aborted) return { error: "已取消，未写入任何文件" };
        const parsed = parsePatch(String(args.patch ?? ""));
        if (parsed.error || !parsed.blocks) return { error: parsed.error ?? "补丁为空" };
        for (const block of parsed.blocks) {
          const checked = await resolveWritable(workspace, block.path);
          if ("error" in checked) return { error: checked.error };
        }
        const result = await applyPatchBatch({ workspace, blocks: parsed.blocks, signal });
        if (result.error || !result.changes) return { error: result.error ?? "写入失败" };
        await checkpoint.snapshot(result.changes);
        return {
          files: result.changes.map((change) => change.path),
          diff: formatDiff(parsed.blocks),
          checkpoint: "任务快照",
        };
      },
    },
    write_file: {
      description: "只用于新建文件；覆盖已有文件需单独审批，配置与锁文件一律禁止写入。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "新建文件的相对路径" },
          content: { type: "string", description: "文件完整内容" },
        },
        required: ["path", "content"],
      },
      permission: "write",
      /** @param {Record<string, unknown>} args */
      async run(args) {
        if (signal?.aborted) return { error: "已取消，未写入任何文件" };
        if (typeof args.content !== "string") return { error: "content 必须是字符串" };
        const checked = await resolveWritable(workspace, args.path);
        if ("error" in checked) return { error: checked.error };
        const { absolute, relative } = checked;
        const temp = path.join(path.dirname(absolute), `.${path.basename(absolute)}.${randomUUID()}.tmp`);
        try {
          await fs.mkdir(path.dirname(absolute), { recursive: false }).catch(() => {});
          await fs.writeFile(temp, args.content);
          // 写入前再查一次：防止校验与落盘之间路径被换成符号链接或变成已有文件
          const again = await resolveWritable(workspace, relative);
          if ("error" in again) return { error: again.error };
          const stat = await fs.lstat(absolute).catch(() => null);
          if (stat) return { error: "覆盖已有文件需单独审批" };
          await fs.rename(temp, absolute);
          await checkpoint.snapshot([{ path: relative, before: null, after: args.content }]);
          return {
            files: [relative],
            diff: formatDiff([{ path: relative, oldText: "", newText: args.content }]),
            checkpoint: "任务快照",
          };
        } catch (err) {
          return { error: `写入失败：${errorMessage(err).split("\n")[0]}` };
        } finally {
          await fs.rm(temp, { force: true });
        }
      },
    },
  };
}
