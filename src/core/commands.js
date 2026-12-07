// @ts-check

/**
 * @typedef {{ command?: string, args?: string[], timeoutMs?: number, error?: string }} CommandResolution
 */

/** 规格 4.5 的默认命令白名单；追加项由配置提供，仍受同样的参数校验。 */
export const DEFAULT_COMMANDS = [
  "npm test",
  "npm run lint",
  "npm run typecheck",
  "npm run format:check",
  "npm run check",
  "node --test",
  "git status",
  "git diff",
];

/** 单条命令的最长超时，与规格 4.8 的 COMMAND_TIMEOUT_MS 默认值一致。 */
const MAX_COMMAND_TIMEOUT_MS = 120000;
/** 参数数组与命令文本的上限。 */
const MAX_ARGS = 16;
const MAX_COMMAND_CHARS = 200;
/** 外壳元字符与转义符：一律不接受，参数只走数组、不进外壳。 */
const SHELL_CHARS = /[;|&$`'"<>\n\r\0\\]/;
/** 危险参数与关键字：即便在白名单命令之后也不得拼接。 */
const FORBIDDEN_ARGS = new Set(["-c", "-e", "-C", "--eval", "--exec", "-exec", "&&", "||"]);
const FORBIDDEN_WORDS = new Set([
  "sh",
  "bash",
  "zsh",
  "eval",
  "exec",
  "sudo",
  "rm",
  "curl",
  "wget",
  "chmod",
  "chown",
  "dd",
  "mkfs",
  "kill",
  "pkill",
]);
/** 白名单命令之后只允许路径式参数，不接受新的选项。 */
const SAFE_EXTRA = /^[A-Za-z0-9_./-]+$/;

/** 脱敏模式：只用简单正则，避免回溯，保留行结构。 */
const SECRET_PATTERNS = [
  /sk-[A-Za-z0-9_-]{8,}/g,
  /tvly-[A-Za-z0-9_-]{8,}/g,
  /ghp_[A-Za-z0-9]{8,}/g,
  /Bearer\s+[A-Za-z0-9._-]{8,}/gi,
  /(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD)\s*[=:]\s*\S+/gi,
];

/**
 * 把一条纯文本命令按空白切分；外壳元字符、引号与外壳关键字一律拒绝。
 * @param {string} text
 * @returns {CommandResolution}
 */
export function parseCommand(text) {
  if (typeof text !== "string" || !text.trim()) return { error: "命令不能为空" };
  if (SHELL_CHARS.test(text)) return { error: "命令里含有外壳元字符或引号，只允许数组参数" };
  const tokens = text.trim().split(/\s+/);
  if (tokens.some((token) => FORBIDDEN_WORDS.has(token.toLowerCase()))) {
    return { error: "命令里含有不允许执行的关键字" };
  }
  return { command: tokens[0], args: tokens.slice(1) };
}

/**
 * 校验命令与参数是否在白名单内，并夹取超时；返回可直接交给 spawn 的数组参数。
 * @param {{ command: string, args?: string[], allowed?: readonly string[], timeoutMs?: number }} options
 * @returns {CommandResolution}
 */
export function resolveCommand({ command, args = [], allowed = DEFAULT_COMMANDS, timeoutMs = MAX_COMMAND_TIMEOUT_MS }) {
  if (typeof command !== "string" || !command.trim()) return { error: "命令不能为空" };
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) return { error: "参数必须是字符串数组" };
  if (args.length > MAX_ARGS) return { error: `参数过多，最多 ${MAX_ARGS} 个` };
  const text = [command, ...args].join(" ");
  if (text.length > MAX_COMMAND_CHARS) return { error: "命令过长" };
  const parsed = parseCommand(text);
  if (parsed.error) return { error: parsed.error };
  if (parsed.command !== command.trim()) return { error: "命令与参数拼接后不一致" };

  const match = [...allowed]
    .sort((a, b) => b.length - a.length)
    .find((entry) => text === entry || text.startsWith(`${entry} `));
  if (!match) return { error: `命令不在白名单内：${text}` };
  const parsedArgs = parsed.args ?? [];
  const entryArgs = match.trim().split(/\s+/).slice(1);
  if (parsedArgs.some((arg) => FORBIDDEN_ARGS.has(arg) || /^--exec|^--eval/.test(arg))) {
    return { error: "参数里含有不允许执行的选项" };
  }
  const extras = parsedArgs.slice(entryArgs.length);
  if (extras.some((arg) => !SAFE_EXTRA.test(arg) || arg.startsWith("--"))) {
    return { error: `白名单命令之后只允许路径式参数：${extras.join(" ")}` };
  }
  const timeout = Number(timeoutMs);
  if (!Number.isInteger(timeout) || timeout < 1) return { error: "超时必须为正整数毫秒" };
  return { command: parsed.command, args: parsedArgs, timeoutMs: Math.min(timeout, MAX_COMMAND_TIMEOUT_MS) };
}

/** 命令输出进入上下文前脱敏：令牌、Bearer 与密钥赋值都替换成中文标注。
 * @param {string} text
 */
export function redactOutput(text) {
  return SECRET_PATTERNS.reduce((current, pattern) => current.replace(pattern, "[已脱敏]"), String(text ?? ""));
}

/** 归一化空白后判断一条命令文本是否就是配置的验证命令。
 * @param {string} text
 * @param {string} verifyCommand
 */
export function isVerifyCommand(text, verifyCommand) {
  const normalize = (/** @type {string} */ value) =>
    String(value ?? "")
      .trim()
      .split(/\s+/)
      .join(" ");
  return normalize(text) === normalize(verifyCommand);
}
