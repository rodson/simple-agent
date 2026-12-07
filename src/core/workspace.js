// @ts-check
import fs from "node:fs/promises";
import path from "node:path";
import { errorMessage } from "./errors.js";

/**
 * @typedef {"invalid" | "outside" | "ignored" | "sensitive"} WorkspaceErrorCode
 * @typedef {{ absolute: string, relative: string }} ResolvedPath
 */

/** 工作区路径校验失败：用 code 区分原因，方便工具把结构化错误交还模型。 */
export class WorkspaceError extends Error {
  /** @type {WorkspaceErrorCode} */
  code;

  /** @param {WorkspaceErrorCode} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = "WorkspaceError";
    this.code = code;
  }
}

/** 目录树与检索都跳过的目录，阶段 1 的 list_files 会复用。 */
export const IGNORED_DIRS = ["node_modules", ".git", "chroma-data"];

/** 明确禁止进入上下文的敏感文件名，其余按模式识别。 */
export const SENSITIVE_NAMES = [".env"];

/**
 * 敏感文件：环境变量文件、私钥、凭据、密钥类文件一律不进入上下文。
 * 只按整名、前缀与扩展名匹配，避免把 tokenizer.js、token.js 之类的源码误判为敏感文件。
 * @param {string} name
 */
export function isSensitiveName(name) {
  const lower = name.toLowerCase();
  if (lower.endsWith(".pub")) return false; // 公钥不是密钥
  return (
    SENSITIVE_NAMES.includes(lower) ||
    lower.startsWith(".env") ||
    lower === ".npmrc" ||
    lower === ".netrc" ||
    /^id_[a-z0-9_-]+$/.test(lower) ||
    [".key", ".pem", ".p12", ".pfx", ".secret", ".keystore"].some((suffix) => lower.endsWith(suffix)) ||
    /^credentials?.*\.json$/.test(lower) ||
    /^secrets?\./.test(lower)
  );
}

/**
 * 逐段检查忽略目录与敏感文件名；大小写不敏感的文件系统上的变体也要挡住。
 * @param {string[]} segments
 */
function checkSegments(segments) {
  for (const segment of segments) {
    if (IGNORED_DIRS.includes(segment.toLowerCase())) throw new WorkspaceError("ignored", `目录不允许访问：${segment}`);
    if (isSensitiveName(segment)) throw new WorkspaceError("sensitive", `敏感文件不允许访问：${segment}`);
  }
}

/** @param {unknown} err */
function isMissing(err) {
  return err instanceof Error && "code" in err && (err.code === "ENOENT" || err.code === "ENOTDIR");
}

/** target 是否等于 root 或位于 root 之内。
 * @param {string} root @param {string} target */
function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * 从目标路径向上找到最近的可解析祖先，返回它的真实路径与尚不存在的末尾部分。
 * real 为 null 表示遇到悬空符号链接等无法证明安全的情况，调用方必须拒绝。
 * @param {string} absolute
 * @returns {Promise<{ real: string | null, rest: string[] }>}
 */
async function realAncestor(absolute) {
  /** @type {string[]} */
  const rest = [];
  let current = absolute;
  for (;;) {
    try {
      return { real: await fs.realpath(current), rest: rest.reverse() };
    } catch (err) {
      if (!isMissing(err)) throw err;
      // 这一层若是符号链接而真实目标不可解析，不能当成普通「尚未创建」的路径放行
      try {
        await fs.lstat(current);
        return { real: null, rest: [] };
      } catch (lstatErr) {
        if (!isMissing(lstatErr)) throw lstatErr;
      }
      const parent = path.dirname(current);
      if (parent === current) return { real: null, rest: [] };
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * 创建工作区路径沙箱。构造时不做 I/O，便于注入与测试。
 * @param {{ root: string }} options
 * @returns {{ root: string, resolvePath: (relative: string) => Promise<ResolvedPath> }}
 */
export function createWorkspace({ root }) {
  const base = path.resolve(root);

  /** @param {string} relative */
  async function resolvePath(relative) {
    // 反斜杠与空字节一律视为畸形输入，避免跨平台时把路径分隔符绕过
    if (typeof relative !== "string" || !relative.trim() || relative.includes("\0") || relative.includes("\\")) {
      throw new WorkspaceError("invalid", `路径无效：${String(relative)}`);
    }
    const raw = relative.trim();
    if (path.isAbsolute(raw) || path.win32.isAbsolute(raw)) {
      throw new WorkspaceError("outside", `只允许工作区内的相对路径：${raw}`);
    }

    const absolute = path.resolve(base, raw);
    const rel = path.relative(base, absolute);
    if (!isInside(base, absolute)) throw new WorkspaceError("outside", `路径越出工作区：${raw}`);

    const segments = rel === "" ? [] : rel.split(path.sep);
    checkSegments(segments);

    /** @type {string} */
    let realRoot;
    try {
      realRoot = await fs.realpath(base);
    } catch (err) {
      throw new WorkspaceError("outside", `工作区根无法解析：${errorMessage(err)}`);
    }
    /** @type {{ real: string | null, rest: string[] }} */
    let ancestor;
    try {
      ancestor = await realAncestor(absolute);
    } catch (err) {
      throw new WorkspaceError("invalid", `路径无法解析：${errorMessage(err)}`);
    }
    const { real, rest } = ancestor;
    if (real === null) throw new WorkspaceError("outside", `路径包含无法解析的符号链接：${raw}`);
    const realTarget = path.join(real, ...rest);
    if (!isInside(realRoot, realTarget)) throw new WorkspaceError("outside", `路径经真实路径校验后越出工作区：${raw}`);
    // 字面路径合规不代表真实目标合规：链接可能指向工作区内的 .env 或 .git，大小写变体也要挡住
    checkSegments(path.relative(realRoot, realTarget).split(path.sep).filter(Boolean));
    return { absolute, relative: segments.join("/") || "." };
  }

  return { root: base, resolvePath };
}
