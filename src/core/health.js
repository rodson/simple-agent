// @ts-check
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { promisify } from "node:util";
import { config, configErrors } from "./config.js";
import { DEFAULT_COMMANDS, parseCommand, resolveCommand } from "./commands.js";
import { errorMessage } from "./errors.js";
import { listModels, hasModel } from "./ollama.js";
import { heartbeat, count } from "./store.js";

/**
 * @typedef {{ ok: boolean, label: string, hint?: string }} Check
 */

const execFileAsync = promisify(execFile);

/** 编码模式相关的只读体检项：不访问 Ollama 与 Chroma，便于离线核对。
 * @returns {Promise<Check[]>}
 */
export async function codeChecks() {
  /** @type {Check[]} */
  const checks = [];
  try {
    const stat = await fs.stat(config.workspaceDir);
    checks.push({
      ok: stat.isDirectory(),
      label: "工作区可访问",
      hint: stat.isDirectory() ? undefined : "WORKSPACE_DIR 不是目录",
    });
  } catch (err) {
    checks.push({ ok: false, label: "工作区可访问", hint: errorMessage(err) });
  }
  try {
    await execFileAsync("git", ["--version"]);
    checks.push({ ok: true, label: "git 可用" });
  } catch {
    checks.push({ ok: false, label: "git 可用", hint: "请安装 git 后重试" });
  }
  const bad = DEFAULT_COMMANDS.filter((text) => {
    const parsed = parseCommand(text);
    return (
      parsed.error ||
      !parsed.command ||
      !parsed.args ||
      resolveCommand({ command: parsed.command, args: parsed.args, allowed: DEFAULT_COMMANDS }).error
    );
  });
  checks.push(
    bad.length === 0
      ? { ok: true, label: "命令白名单有效" }
      : { ok: false, label: "命令白名单有效", hint: `异常项：${bad.join("、")}` },
  );
  checks.push(
    config.codeCollection && config.codeCollection !== config.collection
      ? { ok: true, label: "代码索引集合", hint: `${config.codeCollection}（与文档库分开）` }
      : { ok: false, label: "代码索引集合", hint: "CODE_COLLECTION 不能与 COLLECTION 相同" },
  );
  return checks;
}

/**
 * 依次检查配置、Ollama、模型、Chroma 与集合，只返回结果、不打印。
 * hint 只在需要用户处理时出现（检查通过但知识库为空时也会给出提示）。
 * @returns {Promise<Check[]>}
 */
export async function runChecks() {
  /** @type {Check[]} */
  const checks = [];

  checks.push(
    configErrors.length === 0
      ? { ok: true, label: "配置有效" }
      : { ok: false, label: "配置有误", hint: configErrors.join("\n") },
  );
  checks.push(...(await codeChecks()));

  try {
    const models = await listModels();
    checks.push({ ok: true, label: "Ollama 服务可达" });
    for (const [kind, model] of [
      ["对话模型", config.chatModel],
      ["向量模型", config.embedModel],
    ]) {
      const ok = hasModel(models, model);
      checks.push({ ok, label: `${kind} ${model}`, hint: ok ? undefined : "执行 npm run models" });
    }
  } catch (err) {
    checks.push({ ok: false, label: "Ollama 服务不可达", hint: errorMessage(err) });
  }

  try {
    await heartbeat();
    checks.push({ ok: true, label: "Chroma 服务可达" });
  } catch (err) {
    checks.push({ ok: false, label: "Chroma 服务不可达", hint: errorMessage(err) });
    return checks; // 连不上就不必再查集合，避免重复报同一个错误
  }

  try {
    const total = await count();
    checks.push({
      ok: true,
      label: `集合 ${config.collection}：${total} 个片段`,
      hint: total === 0 ? "把 .md / .txt 放进文档目录，然后执行 npm run ingest" : undefined,
    });
  } catch (err) {
    checks.push({ ok: false, label: "无法读取知识库集合", hint: errorMessage(err) });
  }

  return checks;
}
