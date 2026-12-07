// 命令白名单、参数校验、脱敏与验证命令解析的单元测试。
// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_COMMANDS, parseCommand, resolveCommand, redactOutput, isVerifyCommand } from "../src/core/commands.js";

/** @param {string} 文本 @param {number} [超时] */
function 解析(文本, 超时 = 120000) {
  const parsed = parseCommand(文本);
  if (parsed.error) return { error: parsed.error };
  return resolveCommand({
    command: /** @type {string} */ (parsed.command),
    args: parsed.args,
    allowed: DEFAULT_COMMANDS,
    timeoutMs: 超时,
  });
}

test("resolveCommand：八条默认白名单命令逐条放行", () => {
  assert.deepEqual(DEFAULT_COMMANDS, [
    "npm test",
    "npm run lint",
    "npm run typecheck",
    "npm run format:check",
    "npm run check",
    "node --test",
    "git status",
    "git diff",
  ]);
  for (const 命令 of DEFAULT_COMMANDS) {
    const 结果 = 解析(命令);
    assert.ok(!结果.error, `${命令} 应被放行`);
  }
  assert.deepEqual(解析("node --test test/a.test.js").args, ["--test", "test/a.test.js"]);
});

test("resolveCommand：白名单外命令、拼接与注入参数一律拒绝", () => {
  const 危险命令 = [
    "npm run check -- --evil",
    'node -e "console.log(1)"',
    "git commit",
    "rm -rf x",
    "npm test; echo 危险",
    "npm run check && ls",
    "node --test -c 危险",
    "npm run check --exec=危险",
    "sh -c ls",
    "sudo npm test",
  ];
  for (const 命令 of 危险命令) assert.ok(解析(命令).error, `${命令} 应被拒绝`);
  assert.ok(resolveCommand({ command: "npm", args: Array(30).fill("x"), allowed: DEFAULT_COMMANDS }).error);
  assert.ok(解析("npm test", -1).error);
  assert.ok(解析("npm test", 0).error);
  assert.equal(解析("npm test", 999999).timeoutMs, 120000);
});

test("parseCommand：只按空白切分并拒绝外壳元字符与空字节", () => {
  assert.deepEqual(parseCommand("npm  run\tcheck"), { command: "npm", args: ["run", "check"] });
  for (const 文本 of ["", "  ", "npm;ls", "npm $HOME", "npm\nls", "npm\0ls", "npm `ls`"]) {
    assert.ok(parseCommand(文本).error, `${JSON.stringify(文本)} 应被拒绝`);
  }
});

test("redactOutput：令牌、Bearer 与密钥赋值脱敏，普通中文不变", () => {
  const 原文 = [
    "sk-abcdefgh12345678 是密钥",
    "TAVILY=tvly-abcdefgh12345678",
    "ghp_abcdefgh12345678",
    "Authorization: Bearer abcdefgh12345678",
    "API_KEY=危险值",
    "TOKEN: 另一个危险值",
    "普通的中文输出保持不变",
  ].join("\n");
  const 结果 = redactOutput(原文);
  for (const 敏感 of ["sk-abcdefgh", "tvly-abcdefgh", "ghp_abcdefgh", "abcdefgh12345678", "危险值", "另一个危险值"]) {
    assert.ok(!结果.includes(敏感), `仍含敏感内容：${敏感}`);
  }
  assert.ok(结果.includes("[已脱敏]"));
  assert.ok(结果.includes("普通的中文输出保持不变"));
  assert.equal(redactOutput("普通输出，没有密钥"), "普通输出，没有密钥");
});

test("isVerifyCommand：按归一化文本判断配置的验证命令", () => {
  assert.equal(isVerifyCommand("npm run check", "npm run check"), true);
  assert.equal(isVerifyCommand("npm  run   check", "npm run check"), true);
  assert.equal(isVerifyCommand("npm test", "npm run check"), false);
  assert.equal(isVerifyCommand("npm test", "npm test"), true);
});
