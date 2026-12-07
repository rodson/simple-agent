// @ts-check
import { createInterface } from "node:readline/promises";
import { assertConfig, config } from "../core/config.js";
import { errorMessage, isAbort } from "../core/errors.js";
import { createCodeAgent } from "../core/codeagent.js";
import { createWorkspace } from "../core/workspace.js";
import { createApprovalPolicy } from "../core/approval.js";
import { runChecks } from "../core/health.js";
import { createPrinter, formatAgentEvent, formatChecks } from "./output.js";

/**
 * @typedef {import("../core/ollama.js").ChatMessage} ChatMessage
 * @typedef {{ history: ChatMessage[], showThinking: boolean, autoApprove: boolean, planOnly: boolean }} Session
 * @typedef {{ agent: ReturnType<typeof createCodeAgent>, keyboard: {
 *   restore: () => void, controller: AbortController } }} Context
 * @typedef {{ names: string[], help: string, run: (session: Session, context: Context) => unknown }} Command
 */

const PROMPT = "编码 > ";
const CONFIRM = "确认请输入 y，取消直接回车：";

/** @type {Command[]} */
const COMMANDS = [
  {
    names: ["/plan"],
    help: "切换纯只读分析模式（只分析、不修改）",
    run: (session) => {
      session.planOnly = !session.planOnly;
      console.log(session.planOnly ? "已进入纯只读分析模式：只分析、不修改文件。\n" : "已退出纯只读分析模式。\n");
    },
  },
  {
    names: ["/test"],
    help: "手动运行验证命令",
    run: async (_session, { agent }) => {
      console.log("正在运行验证命令…\n");
      const result = await agent.verify();
      if (result.error) console.log(`❌ ${result.error}\n`);
      else
        console.log(
          `验证结果：${result.exit_code === 0 && !result.timedOut ? "通过" : "未通过"}\n${result.stdout || ""}\n`,
        );
    },
  },
  {
    names: ["/diff"],
    help: "查看本次任务的差异",
    run: (_session, { agent }) => console.log(`${agent.diff() || "本次任务还没有差异。"}\n`),
  },
  {
    names: ["/changes"],
    help: "查看本次任务改动的文件清单",
    run: (_session, { agent }) => {
      const changes = agent.changes();
      console.log(changes.length > 0 ? `变更清单：\n  - ${changes.join("\n  - ")}\n` : "本次任务暂无变更。\n");
    },
  },
  {
    names: ["/undo"],
    help: "撤销本次任务的全部改动",
    run: async (session, { agent }) => {
      const { restored, skipped } = await agent.undo();
      console.log(restored.length > 0 ? `已还原：${restored.join("、")}\n` : "本次任务没有可撤销的改动。\n");
      if (skipped.length > 0) console.log(`⚠️  跳过手工修改过的文件：${skipped.join("、")}\n`);
    },
  },
  {
    names: ["/approve"],
    help: "在本会话内放行后续写入与执行",
    run: (session) => {
      session.autoApprove = true;
      console.log("已在本会话内放行后续写入与执行；联网与其他操作仍需审批。\n");
    },
  },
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
    "写入需逐次审批：审批前展示差异，拒绝或取消时不会落盘；/undo 可撤销本次任务的全部改动。",
    "直接输入自然语言即可提问，例如：这个函数在哪、建议怎么改？",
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

/** 审批请求由交互层等待用户输入：临时恢复键盘、显示差异、读完再重新接管。
 * @param {import("node:readline/promises").Interface} rl
 * @param {Context["keyboard"]} keyboard
 * @param {Session} session
 * @returns {import("../core/approval.js").ApprovalHandler}
 */
function approvalHandler(rl, keyboard, session) {
  /** @param {import("../core/approval.js").ApprovalRequest} request */
  return async (request) => {
    if (session.planOnly && (request.permission === "write" || request.permission === "exec")) return false;
    if (session.autoApprove && (request.permission === "write" || request.permission === "exec")) return true;
    if (request.signal?.aborted) return false;
    keyboard.restore();
    const controller = keyboard.controller;
    const saved = rl.listeners("SIGINT");
    rl.removeAllListeners("SIGINT");
    /** 审批期间 Ctrl+C 只中止本次回答，不关闭 readline。 */
    const onInterrupt = () => keyboard.controller.abort();
    rl.on("SIGINT", onInterrupt);
    try {
      const label = formatAgentEvent({
        type: "approval_request",
        text: `${request.title}${request.detail ? `\n${request.detail}` : ""}`,
      });
      console.log(label);
      const answer = (await rl.question(CONFIRM, { signal: request.signal ?? controller.signal })).trim().toLowerCase();
      return answer === "y" || answer === "yes";
    } catch (err) {
      if (isAbort(err)) throw err;
      return false;
    } finally {
      rl.off("SIGINT", onInterrupt);
      for (const listener of saved) rl.on("SIGINT", /** @type {(...args: any[]) => void} */ (listener));
      keyboard.restore = captureKeys(rl, () => controller.abort());
    }
  };
}

/**
 * @param {ReturnType<typeof createCodeAgent>} agent
 * @param {import("node:readline/promises").Interface} rl
 * @param {Session} session
 * @param {Context["keyboard"]} keyboard
 * @param {string} question
 */
async function ask(agent, rl, session, keyboard, question) {
  console.log("思考中…（模型生成中，请稍候；Ctrl+C 中止）");
  const controller = new AbortController();
  keyboard.controller = controller;
  keyboard.restore = captureKeys(rl, () => controller.abort());
  const printer = createPrinter({ showThinking: session.showThinking, answerPrefix: "\n助手 > " });
  try {
    const result = await agent.answer(question, {
      history: session.history,
      onDelta: printer.onDelta,
      signal: controller.signal,
    });
    printer.finish(result);
    if (result.verified || /未通过|超时|无效/.test(result.verifyResult)) {
      console.log(`验证结果：${result.verifyResult}`);
    }
    session.history = [
      ...session.history,
      { role: /** @type {const} */ ("user"), content: question },
      { role: /** @type {const} */ ("assistant"), content: result.answer },
    ].slice(-config.historyTurns * 2);
  } catch (err) {
    if (!isAbort(err)) throw err;
    console.log("\n\n⏹  已中止本次回答（不会写入对话历史）。");
  } finally {
    keyboard.restore();
    console.log();
  }
}

async function main() {
  assertConfig();
  // 体检只用于提示，不阻断编码模式；外部服务不可达时照样能看帮助与退出
  const checks = await runChecks().catch(() => []);
  if (checks.length > 0 && !checks.every((check) => check.ok)) {
    console.log(
      `${formatChecks(checks.filter((check) => !check.ok))}\n⚠️  依赖未完全就绪，可运行 npm run doctor 查看细节。\n`,
    );
  }

  console.log("编码助手（Ollama + 工作区受控写入）");
  console.log(`工作区：${config.workspaceDir}`);
  console.log("写入需逐次审批，/undo 可撤销；输入 /help 查看命令，/exit 退出。\n");

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: Boolean(process.stdin.isTTY),
  });
  rl.setPrompt(PROMPT);
  rl.on("SIGINT", () => rl.close()); // 在提示符下按 Ctrl+C 退出

  /** @type {Session} */
  const session = {
    history: [],
    showThinking: config.showThinking,
    autoApprove: false,
    planOnly: false,
  };
  /** @type {Context["keyboard"]} */
  const keyboard = { restore: () => {}, controller: new AbortController() };
  const agent = createCodeAgent({
    workspace: createWorkspace({ root: config.workspaceDir }),
    policy: createApprovalPolicy({ request: approvalHandler(rl, keyboard, session) }),
  });
  /** @type {Context} */
  const context = { agent, keyboard };
  const commandByName = new Map(COMMANDS.flatMap((command) => command.names.map((name) => [name, command])));

  rl.prompt();
  for await (const line of rl) {
    const input = line.trim();
    try {
      if (input.startsWith("/")) {
        const command = commandByName.get(input);
        if (!command) console.log(`未知命令 ${input}，输入 /help 查看可用命令。\n`);
        else if ((await command.run(session, context)) === "exit") break;
      } else if (input) {
        await ask(agent, rl, session, keyboard, input);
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
