import assert from "node:assert/strict";
import { mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createRuntime } from "../../src/app/runtime.ts";
import type { HeartbeatOptions } from "../../src/automation/heartbeat.ts";

const hour = 3_600_000;
const start = Date.parse("2030-01-01T08:00:00+08:00");
const yes = { notify: true, message: "测试被阻塞，请检查数据库。" };
function setup(t: TestContext, options: HeartbeatOptions = {}, now = start) {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now });
  const models = createModels();
  const mock = fauxProvider({ provider: "offline", models: [{ id: "test", reasoning: false }] });
  models.setProvider(mock.provider);
  const connection = { model: mock.getModel(), streamFn: models.streamSimple.bind(models) };
  const inputs: Parameters<NonNullable<HeartbeatOptions["decide"]>>[0][] = [];
  const r = createRuntime(":memory:", { connection, heartbeat: {
    ...options, decide: async (input, signal) => {
      inputs.push(input);
      return options.decide ? options.decide(input, signal) : yes;
    },
  } });
  t.after(() => r.close());
  const messages: string[] = [];
  r.subscribe(m => { if (m.type === "heartbeat") messages.push(m.text); });
  const h = r.heartbeat;
  async function tick(ms: number) {
    t.mock.timers.tick(ms);
    await h.waitForIdle();
  }
  return { r, h, mock, messages, inputs, tick, store: r.sessions.heartbeat };
}

test("定期空查不花额度，事件立即触发，同编号只判断一次，冷却结束才展示下一条", async t => {
  const { r, h, tick, messages, inputs, mock } = setup(t);
  await tick(hour);
  assert.equal(inputs.length, 0);
  assert.equal(h.signal("alert", "数据库超时"), true);
  assert.equal(h.signal("alert", "重复告警"), false);
  await h.waitForIdle();
  assert.deepEqual(messages, [yes.message]);
  h.signal("new", "测试受阻");
  h.check();
  await tick(hour);
  assert.equal(inputs.length, 1);
  await tick(hour);
  assert.equal(messages.length, 2);
  assert.equal(inputs.length, 2);
  assert.equal(mock.state.callCount, 0);
  assert.equal(r.sessions.tasks.list().length, 0);
  assert.deepEqual(r.sessions.getMessages(r.current.id), []);
});

test("免打扰跨午夜，手动检查也受限，第二天八点才处理保留的事件", async t => {
  const { h, tick, inputs, store } = setup(t, { dailyLimit: 1, decide: async () => ({ notify: false }) }, start + 14 * hour);
  h.signal("1", "轻微波动");
  await h.waitForIdle();
  h.signal("2", "第二条");
  await h.waitForIdle();
  assert.equal(inputs.length, 1);
  await tick(hour);
  h.check();
  await tick(8.5 * hour);
  assert.equal(inputs.length, 1);
  await tick(hour / 2);
  assert.equal(inputs.length, 2);
  assert.equal(store.calls("2030-01-01"), 1);
  assert.equal(store.calls("2030-01-02"), 1);
  assert.deepEqual(store.recent("默认").map(i => i.state), ["quiet", "quiet"]);
});

test("模型返回时已进入免打扰，切项目不串消息，切回后复用已生成的结果", async t => {
  const wait = Promise.withResolvers<typeof yes>();
  const { r, h, inputs, messages, store } = setup(t, { decide: () => wait.promise }, start + 14.5 * hour);
  h.signal("a", "告警");
  t.mock.timers.tick(hour / 2);
  wait.resolve(yes);
  await h.waitForIdle();
  assert.equal(store.recent("默认")[0].state, "ready");
  r.switchProject("其他");
  t.mock.timers.tick(9 * hour);
  await h.waitForIdle();
  assert.equal(messages.length, 0);
  r.switchProject("默认");
  await h.waitForIdle();
  assert.deepEqual(messages, [yes.message]);
  assert.equal(inputs.length, 1);
});

test("前台忙时等聊天结束，后台任务受阻也能提供线索", async t => {
  const { r, h, mock, inputs } = setup(t, { decide: async () => ({ notify: false }) });
  const release = Promise.withResolvers<void>();
  mock.setResponses([
    async () => { await release.promise; return fauxAssistantMessage("你好"); },
    fauxAssistantMessage([fauxToolCall("update_todos", { todos: [
      { content: "读取报表", status: "blocked", result: "缺少权限" },
    ] })], { stopReason: "toolUse" }),
    fauxAssistantMessage("无法读取报表"),
  ]);
  r.send("你好");
  h.signal("b", "告警");
  await h.waitForIdle();
  assert.equal(inputs.length, 0);
  release.resolve();
  await r.waitForIdle();
  await h.waitForIdle();
  assert.equal(inputs.length, 1);
  const bg = r.dispatch({ type: "schedule.triggered", source: "scheduler", taskId: "报表", content: "检查报表" });
  await r.waitForIdle(bg.sessionId);
  await h.waitForIdle();
  assert.equal(inputs[1].kind, "blocked");
  assert.match(inputs[1].content, /缺少权限/);
});

test("未完成的事等十二小时，再参考后来的消息，明确拒绝的事不跟进", async t => {
  const { r, mock, inputs, messages, tick } = setup(t, { decide: async input => (
    input.updates.includes("实验写好了") ? { notify: false } : yes
  ) });
  mock.setResponses([fauxAssistantMessage("好的"), fauxAssistantMessage("收到"), fauxAssistantMessage("明白")]);
  r.send("论文还差实验部分没写");
  r.send("实验写好了");
  r.send("还有作业没写完，不要提醒我");
  await r.waitForIdle();
  await tick(11.5 * hour);
  assert.equal(inputs.length, 0);
  await tick(hour / 2);
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].kind, "followup");
  assert.equal(messages.length, 0);
});

test("失败任务留下线索，明确拒绝的任务和文件通知不触发判断", async t => {
  const { r, h, mock, inputs } = setup(t, { decide: async () => ({ notify: false }) });
  mock.setResponses(Array.from({ length: 3 }, () =>
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "模拟异常" })));
  r.send("整理报表");
  await r.waitForIdle();
  await h.waitForIdle();
  r.send("导入数据，不用再提醒我");
  await r.waitForIdle();
  const file = r.dispatch({ type: "file.created", source: "file-watcher", path: "记录.txt" });
  await r.waitForIdle(file.sessionId);
  await h.waitForIdle();
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].kind, "failure");
  assert.match(inputs[0].content, /整理报表/);
});

test("错误、越权指令和非法输出一律不展示，失败计入预算", async t => {
  const { h, store, messages, inputs, r } = setup(t, { dailyLimit: 3, decide: async input => {
    if (input.content === "异常") throw new Error("无连接");
    if (input.content === "控制字符") return { notify: true, message: "\x1b[2J清屏" };
    return { toolCall: "create_schedule", args: {} };
  } });
  for (const text of ["异常", "控制字符", "工具", "超额"]) {
    h.signal(text, text);
    await h.waitForIdle();
  }
  assert.equal(inputs.length, 3);
  assert.equal(store.calls("2030-01-01"), 3);
  assert.deepEqual(store.recent("默认").map(i => i.state), ["pending", "failed", "failed", "failed"]);
  assert.equal(messages.length, 0);
  assert.equal(r.sessions.schedules.list().length, 0);
});

test("关闭时取消当前判断，重启后开关、额度和去重仍有效", async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: start });
  const dir = mkdtempSync(join(tmpdir(), "agent-heartbeat-"));
  const file = join(dir, "test.db");
  const r = createRuntime(file, { heartbeat: { decide: async (input, signal) => {
    if (input.content === "普通") return { notify: false };
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  } } });
  try {
    r.heartbeat.signal("1", "普通");
    await r.heartbeat.waitForIdle();
    r.heartbeat.signal("2", "等待");
    r.heartbeat.enable(false);
    await r.heartbeat.waitForIdle();
    assert.equal(r.sessions.heartbeat.recent("默认")[0].state, "pending");
  } finally {
    await r.close();
  }
  let calls = 0;
  const next = createRuntime(file, { heartbeat: { decide: async () => { calls++; return yes; } } });
  try {
    assert.equal(next.sessions.heartbeat.settings().enabled, 0);
    assert.equal(next.sessions.heartbeat.calls("2030-01-01"), 2);
    next.heartbeat.enable(true);
    await next.heartbeat.waitForIdle();
    assert.equal(next.heartbeat.signal("1", "重复"), false);
    assert.equal(calls, 1);
  } finally {
    await next.close();
    unlinkSync(file);
    rmdirSync(dir);
  }
});
