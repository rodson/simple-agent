// 审批策略单元测试：只测纯逻辑，不依赖终端交互。
// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import { requiresApproval, createApprovalPolicy } from "../src/core/approval.js";

test("requiresApproval：只读放行，其余权限都需要审批", () => {
  assert.equal(requiresApproval("read"), false);
  const permissions = /** @type {const} */ (["write", "exec", "network"]);
  for (const permission of permissions) assert.equal(requiresApproval(permission), true);
});

test("只读操作自动放行且不触发审批请求", async () => {
  let called = 0;
  const policy = createApprovalPolicy({
    request: async () => {
      called++;
      return true;
    },
  });
  assert.equal(await policy.allow({ permission: "read", title: "读文件" }), true);
  assert.equal(called, 0);
});

test("写入审批把请求原样交给交互层，只有 true 才放行", async () => {
  const controller = new AbortController();
  /** @type {any[]} */
  const calls = [];
  const req = {
    permission: /** @type {const} */ ("write"),
    title: "修改 src/a.js",
    detail: "-旧\n+新",
    signal: controller.signal,
  };
  const policy = createApprovalPolicy({
    request: async (r) => {
      calls.push(r);
      return calls.length === 1 ? true : false;
    },
  });
  assert.equal(await policy.allow(req), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].permission, "write");
  assert.equal(calls[0].title, "修改 src/a.js");
  assert.equal(calls[0].detail, "-旧\n+新");
  assert.equal(calls[0].signal, controller.signal);
  assert.equal(await policy.allow(req), false);
});

test("审批请求返回非 true 时一律拒绝", async () => {
  const policy = createApprovalPolicy({ request: async () => undefined });
  assert.equal(await policy.allow({ permission: "exec", title: "运行 npm test" }), false);
});

test("autoApprove 放行写入与执行，但联网仍需审批", async () => {
  /** @type {any[]} */
  const calls = [];
  const policy = createApprovalPolicy({
    autoApprove: true,
    request: async (r) => {
      calls.push(r);
      return true;
    },
  });
  assert.equal(await policy.allow({ permission: "write", title: "写文件" }), true);
  assert.equal(await policy.allow({ permission: "exec", title: "跑检查" }), true);
  assert.equal(calls.length, 0);
  assert.equal(await policy.allow({ permission: "network", title: "联网检索" }), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].permission, "network");
});

test("取消沿 AbortError 向上传播，普通异常视为拒绝", async () => {
  const cancelled = createApprovalPolicy({
    request: async () => {
      throw new DOMException("已取消", "AbortError");
    },
  });
  await assert.rejects(cancelled.allow({ permission: "write", title: "写文件" }), { name: "AbortError" });
  const broken = createApprovalPolicy({
    request: async () => {
      throw new Error("交互层出错");
    },
  });
  assert.equal(await broken.allow({ permission: "write", title: "写文件" }), false);
});

test("autoApprove 只放行写入与执行，未知权限标签仍需审批", async () => {
  const policy = createApprovalPolicy({ autoApprove: true, request: async () => false });
  assert.equal(await policy.allow({ permission: /** @type {any} */ ("delete"), title: "删除文件" }), false);
});

test("信号已取消时立即取消审批，不触发请求也不自动放行", async () => {
  const controller = new AbortController();
  controller.abort();
  let called = 0;
  const policy = createApprovalPolicy({
    autoApprove: true,
    request: async () => {
      called++;
      return true;
    },
  });
  await assert.rejects(policy.allow({ permission: "write", title: "写文件", signal: controller.signal }), {
    name: "AbortError",
  });
  assert.equal(called, 0);
});

test("默认策略在无人交互时拒绝写入（默认最小权限）", async () => {
  const policy = createApprovalPolicy();
  assert.equal(await policy.allow({ permission: "write", title: "写文件" }), false);
  assert.equal(await policy.allow({ permission: "network", title: "联网检索" }), false);
});
