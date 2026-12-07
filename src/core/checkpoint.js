// @ts-check
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

/**
 * @typedef {import("./patch.js").FileChange} FileChange
 * @typedef {{ snapshot(changes: FileChange[]): Promise<void>, changes(): FileChange[], diff(): string,
 *   undo(): Promise<{ restored: string[], skipped: string[] }> }} Checkpoint
 */

/** 把变更清单拼成中文文本，供 `/changes` 与收尾展示。
 * @param {FileChange[]} changes
 */
export function formatChanges(changes) {
  if (changes.length === 0) return "变更清单：暂无变更";
  return [
    "变更清单：",
    ...changes.map((change) => `  - ${change.path}${change.before === null ? "（新建）" : "（修改）"}`),
  ].join("\n");
}

/** 只展示改动行与少量上下文的极简逐行差异，避免把整份文件塞进 `/diff`。
 * @param {string} relative
 * @param {string} before
 * @param {string} after
 */
function lineDiff(relative, before, after) {
  const a = before.split("\n");
  const b = after.split("\n");
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }
  const from = Math.max(0, prefix - 2);
  const to = Math.min(a.length, a.length - suffix + 2);
  const lines = [`--- ${relative}`, `+++ ${relative}`];
  for (const line of a.slice(from, prefix)) lines.push(` ${line}`);
  for (const line of a.slice(prefix, a.length - suffix)) if (line !== "") lines.push(`-${line}`);
  for (const line of b.slice(prefix, b.length - suffix)) if (line !== "") lines.push(`+${line}`);
  for (const line of a.slice(a.length - suffix, to)) lines.push(` ${line}`);
  return lines.join("\n");
}

/** 原子还原一个文件：同目录临时文件 + 重命名，保留权限与修改时间。
 * @param {string} absolute
 * @param {string} content
 * @param {{ mode: number, atimeMs: number, mtimeMs: number }} stat
 */
async function atomicRestore(absolute, content, stat) {
  const temp = path.join(path.dirname(absolute), `.${path.basename(absolute)}.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temp, content);
    await fs.chmod(temp, stat.mode);
    await fs.rename(temp, absolute);
    await fs.utimes(absolute, stat.atimeMs / 1000, stat.mtimeMs / 1000);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

/**
 * 单个任务的检查点：内存里保存每个文件首次改动前的内容、权限与时间，
 * 撤销时先比对当前内容是否仍等于落盘结果，避免覆盖用户手工修改。
 * @param {{ workspace: ReturnType<typeof import("./workspace.js").createWorkspace> }} options
 * @returns {Checkpoint}
 */
export function createCheckpoint({ workspace }) {
  /** @type {Map<string, { before: string | null, after: string,
   *   stat: { mode: number, atimeMs: number, mtimeMs: number } | null }>} */
  const snapshots = new Map();
  /** @returns {FileChange[]} */
  const list = () =>
    [...snapshots.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([relative, item]) => ({ path: relative, before: item.before, after: item.after }));

  return {
    /** @param {FileChange[]} changes */
    async snapshot(changes) {
      for (const change of changes) {
        const existing = snapshots.get(change.path);
        if (existing) {
          existing.after = change.after; // 同一文件多次修改仍保留首次改动前的内容
          continue;
        }
        const { absolute } = await workspace.resolvePath(change.path);
        const stat = await fs.stat(absolute).catch(() => null);
        snapshots.set(change.path, {
          before: change.before,
          after: change.after,
          stat: stat ? { mode: stat.mode & 0o777, atimeMs: stat.atimeMs, mtimeMs: stat.mtimeMs } : null,
        });
      }
    },
    changes: list,
    diff: () =>
      list()
        .map(({ path: relative, before, after }) => lineDiff(relative, before ?? "", after))
        .join("\n"),
    async undo() {
      /** @type {string[]} */
      const restored = [];
      /** @type {string[]} */
      const skipped = [];
      /** @type {string[]} */
      const done = [];
      for (const [relative, item] of snapshots) {
        const { absolute } = await workspace.resolvePath(relative);
        const current = await fs.readFile(absolute, "utf8").catch(() => null);
        if (current !== item.after) {
          skipped.push(relative);
          done.push(relative);
          continue;
        }
        if (item.before === null) await fs.rm(absolute, { force: true });
        else if (item.stat) await atomicRestore(absolute, item.before, item.stat);
        else await fs.writeFile(absolute, item.before);
        restored.push(relative);
        done.push(relative);
      }
      for (const relative of done) snapshots.delete(relative);
      return { restored: restored.sort(), skipped: skipped.sort() };
    },
  };
}
