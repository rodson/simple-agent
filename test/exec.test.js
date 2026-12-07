// 只读子进程执行器的单元测试：只用本机 node 可执行文件，不依赖外部服务。
// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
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
