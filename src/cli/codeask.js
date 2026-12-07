// @ts-check
import { assertConfig, config } from "../core/config.js";
import { errorMessage } from "../core/errors.js";
import { createCodeAgent } from "../core/codeagent.js";
import { createApprovalPolicy } from "../core/approval.js";
import { createPrinter } from "./output.js";

const USAGE = '用法：npm run code:ask -- [--approve] "你的问题"';

// 非交互入口默认只读：只有同时给出 --approve 且配置允许时，才放行写入与执行。
const args = process.argv.slice(2);
const approve = args.includes("--approve");
const question = args
  .filter((arg) => arg !== "--approve")
  .join(" ")
  .trim();
if (!question) {
  console.error(USAGE);
  process.exit(1);
}

// 标准输出常被脚本消费：思考、工具事件与提示一律走标准错误。
const printer = createPrinter({
  showThinking: false,
  answerOut: process.stdout,
  thinkingOut: process.stderr,
});

try {
  assertConfig();
  const policy = createApprovalPolicy({ autoApprove: approve && config.autoApprove, request: async () => false });
  const result = await createCodeAgent({ policy }).answer(question, { onDelta: printer.onDelta });
  printer.finish(result);
} catch (err) {
  console.error(`❌ ${errorMessage(err)}`);
  process.exitCode = 1;
}
