// 只读子进程执行器的单元测试：只用本机 node 可执行文件，不依赖外部服务。
// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runProcess } from "../src/core/exec.js";

const NODE = process.execPath;

/** 断言以 AbortError 拒绝。 @param {Promise<unknown>} promise */
async function assertAborted(promise) {
  await assert.rejects(promise, (err) => err instanceof Error && err.name === "AbortError");
}

test("runProcess：返回退出码与标准输出", async () => {
  const result = await runProcess({ command: NODE, args: ["-e", "process.stdout.write('你好')"] });
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "你好");
  assert.equal(result.stderr, "");
  assert.equal(result.timedOut, false);
  assert.equal(result.truncated, false);
});

test("runProcess：标准输出超过上限时截断并标记", async () => {
  const result = await runProcess({
    command: NODE,
    args: ["-e", "process.stdout.write('字'.repeat(200))"],
    maxChars: 30,
  });
  assert.equal(result.truncated, true);
  assert.ok(result.stdout.length <= 30);
  assert.equal(result.code, 0);
});

test("runProcess：超时杀进程并标记", async () => {
  const result = await runProcess({
    command: NODE,
    args: ["-e", "setTimeout(()=>{}, 5000)"],
    timeoutMs: 100,
  });
  assert.equal(result.timedOut, true);
});

test("runProcess：信号已取消时立即拒绝 AbortError", async () => {
  const controller = new AbortController();
  controller.abort();
  await assertAborted(
    runProcess({ command: NODE, args: ["-e", "process.stdout.write('不该执行')"], signal: controller.signal }),
  );
});

test("runProcess：运行途中取消信号时拒绝 AbortError", async () => {
  const controller = new AbortController();
  const promise = runProcess({
    command: NODE,
    args: ["-e", "setTimeout(()=>{}, 3000)"],
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 30);
  await assertAborted(promise);
});

test("runProcess：命令不存在时返回带标准错误的结果而不是抛异常", async () => {
  const result = await runProcess({ command: "/不存在的目录/不存在的命令", args: [] });
  assert.notEqual(result.code, 0);
  assert.ok(result.stderr.length > 0);
});

test("runProcess：忽略终止信号的子进程在超时后被强杀结算", { timeout: 2500 }, async () => {
  const result = await runProcess({
    command: NODE,
    args: ["-e", "process.on('SIGTERM',()=>{}); setTimeout(()=>{}, 5000)"],
    timeoutMs: 100,
  });
  assert.equal(result.timedOut, true);
  assert.equal(result.killed, true);
});

test("runProcess：取消时按进程组结束派生子进程", { timeout: 3000 }, async () => {
  const 标识 = await fs.mkdtemp(path.join(os.tmpdir(), "进程组测试-"));
  const 子进程号 = path.join(标识, "pid");
  const 脚本 = [
    "const fs = require('node:fs');",
    "const { spawn } = require('node:child_process');",
    "const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 5000)'], { stdio: 'ignore' });",
    "fs.writeFileSync(process.argv[1], String(child.pid));",
    "setTimeout(()=>{}, 5000);",
  ].join("\n");
  const 控制器 = new AbortController();
  const 执行 = runProcess({ command: NODE, args: ["-e", 脚本, 子进程号], signal: 控制器.signal });
  let 号 = "";
  for (let i = 0; i < 50; i++) {
    try {
      号 = await fs.readFile(子进程号, "utf8");
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  assert.ok(号, "派生子进程应写出进程号");
  控制器.abort();
  await assertAborted(执行);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.throws(() => process.kill(Number(号), 0));
  await fs.rm(标识, { recursive: true, force: true });
});

test("runProcess：多字节中文跨块输出不出现替换符", async () => {
  const result = await runProcess({ command: NODE, args: ["-e", "process.stdout.write('中'.repeat(20000))"] });
  assert.ok(!result.stdout.includes("�"));
  assert.equal(result.truncated, true);
});
