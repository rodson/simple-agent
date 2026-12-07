// @ts-check
import { createInterface } from "node:readline/promises";
import { assertConfig, config } from "../core/config.js";
import { errorMessage, isAbort } from "../core/errors.js";
import { createCodeAgent } from "../core/codeagent.js";
import { createWorkspace } from "../core/workspace.js";
import { runChecks } from "../core/health.js";
import { createPrinter, formatChecks } from "./output.js";

/**
 * @typedef {import("../core/ollama.js").ChatMessage} ChatMessage
 * @typedef {{ history: ChatMessage[], showThinking: boolean }} Session
 * @typedef {{ names: string[], help: string, run: (session: Session) => unknown }} Command
 */

const PROMPT = "编码 > ";

/** @type {Command[]} */
const COMMANDS = [
  {
    names: ["/clear"],
    help: "清空对话历史",
    run: (session) => {
      session.history = [];
      console.log("已清空对话历史。\n");
    },
  },
  { names: ["/help"], help: "显示本帮助", run: () => console.log(helpText()) },
  { names: ["/exit", "/quit"], help: "退出", run: () => "exit" },
];

function helpText() {
  const rows = COMMANDS.map(({ names, help }) => `  ${names.join(" / ").padEnd(16)}${help}`);
  return [
    "",
    "可用命令：",
    ...rows,
    "",
    "本阶段只读，不会修改任何文件：助手只能查看目录树、读文件、检索代码与 git 状态与差异，并给出修改建议。",
    "直接输入自然语言即可提问，例如：这个函数在哪、为什么会失败？",
    "回答生成过程中按 Ctrl+C 可中止本次回答；在提示符下按 Ctrl+C 退出。",
    "",
  ].join("\n");
}

/**
 * 生成回答期间接管键盘：暂时摘掉 readline 的按键监听，只响应 Ctrl+C（中止本次回答）。
 * 管道输入（非 TTY）时没有按键事件，退化为暂停 readline；返回恢复函数。
 * @param {import("node:readline/promises").Interface} rl
 * @param {() => void} onCancel
 */
function captureKeys(rl, onCancel) {
  rl.setPrompt("");
  if (!process.stdin.isTTY) {
    rl.pause();
    return () => {
      rl.setPrompt(PROMPT);
      rl.resume();
    };
  }
  const saved = process.stdin.listeners("keypress");
  process.stdin.removeAllListeners("keypress");
  /** @param {string} _ @param {{ ctrl?: boolean, name?: string } | undefined} key */
  const onKey = (_, key) => {
    if (key?.ctrl && key.name === "c") onCancel();
  };
  process.stdin.on("keypress", onKey);
  return () => {
    process.stdin.off("keypress", onKey);
    for (const listener of saved) process.stdin.on("keypress", /** @type {(...args: any[]) => void} */ (listener));
    rl.setPrompt(PROMPT);
  };
}

/**
 * @param {ReturnType<typeof createCodeAgent>} agent
 * @param {import("node:readline/promises").Interface} rl
 * @param {Session} session
 * @param {string} question
 */
async function ask(agent, rl, session, question) {
  console.log("思考中…（模型生成中，请稍候；Ctrl+C 中止）");
  const controller = new AbortController();
  const restore = captureKeys(rl, () => controller.abort());
  const printer = createPrinter({ showThinking: session.showThinking, answerPrefix: "\n助手 > " });
  try {
    const result = await agent.answer(question, {
      history: session.history,
      onDelta: printer.onDelta,
      signal: controller.signal,
    });
    printer.finish(result);
    session.history = [
      ...session.history,
      { role: /** @type {const} */ ("user"), content: question },
      { role: /** @type {const} */ ("assistant"), content: result.answer },
    ].slice(-config.historyTurns * 2);
  } catch (err) {
    if (!isAbort(err)) throw err;
    console.log("\n\n⏹  已中止本次回答（不会写入对话历史）。");
  } finally {
    restore();
    console.log();
  }
}

async function main() {
  assertConfig();
  // 体检只用于提示，不阻断只读模式；外部服务不可达时照样能看帮助与退出
  const checks = await runChecks().catch(() => []);
  if (checks.length > 0 && !checks.every((check) => check.ok)) {
    console.log(
      `${formatChecks(checks.filter((check) => !check.ok))}\n⚠️  依赖未完全就绪，可运行 npm run doctor 查看细节。\n`,
    );
  }

  console.log("只读编码助手（Ollama + 工作区只读工具）");
  console.log(`工作区：${config.workspaceDir}`);
  console.log("只读模式：不会修改任何文件；输入 /help 查看命令，/exit 退出。\n");

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: Boolean(process.stdin.isTTY),
  });
  rl.setPrompt(PROMPT);
  rl.on("SIGINT", () => rl.close()); // 在提示符下按 Ctrl+C 退出

  const agent = createCodeAgent({ workspace: createWorkspace({ root: config.workspaceDir }) });
  /** @type {Session} */
  const session = { history: [], showThinking: config.showThinking };
  const commandByName = new Map(COMMANDS.flatMap((command) => command.names.map((name) => [name, command])));

  rl.prompt();
  for await (const line of rl) {
    const input = line.trim();
    try {
      if (input.startsWith("/")) {
        const command = commandByName.get(input);
        if (!command) console.log(`未知命令 ${input}，输入 /help 查看可用命令。\n`);
        else if ((await command.run(session)) === "exit") break;
      } else if (input) {
        await ask(agent, rl, session, input);
      }
    } catch (err) {
      console.error(`❌ ${errorMessage(err)}\n`);
    }
    rl.prompt();
  }

  rl.close();
  console.log("再见 👋");
}

main().catch((err) => {
  console.error(`❌ 启动失败：${errorMessage(err)}`);
  process.exitCode = 1;
});
