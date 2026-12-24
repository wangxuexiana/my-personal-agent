import assert from "node:assert/strict";
import { mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createRuntime } from "../../src/app/runtime.ts";
import { createFeishuChannel } from "../../src/notifications/feishu.ts";
import { DeliveryError, type NotificationChannel } from "../../src/notifications/index.ts";

const now = Date.parse("2030-01-01T10:00:00+08:00");
const high = { action: "NOTIFY", message: "答辩时间有变化", importance: "high", reason: "私人判断依据" };
const meeting = { title: "答辩", start: "2030-01-01 14:00", end: "2030-01-01 15:00", recurrence: "", reply: "accept" };
function setup(t: TestContext, file = ":memory:") {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now });
  const sends: { text: string; uuid: string }[] = [], terminal: string[] = [];
  let owner = "本人", reply: unknown = high;
  const errors: Error[] = [];
  const channel: NotificationChannel = { name: "feishu", async self() {
    return { fingerprint: owner, async send(text, uuid) {
      sends.push({ text, uuid });
      if (errors.length) throw errors.shift();
      return "om_receipt";
    } };
  } };
  function open() {
    const r = createRuntime(file, { notificationChannel: channel, heartbeat: {
      calendarDebounceMs: 0, cooldownMs: 0, decide: async () => reply,
    } });
    r.subscribe(event => { if (event.type === "heartbeat") terminal.push(event.text); });
    return r;
  }
  let r = open();
  t.after(() => r.close());
  async function idle() {
    await r.heartbeat.waitForIdle();
    await r.notifications.waitForIdle();
  }
  async function push(key: string, after = meeting, calendarKey = key) {
    r.heartbeat.signal(key, "源数据", Date.now(), undefined, { key: calendarKey, after });
    await idle();
  }
  async function tick(ms: number) {
    t.mock.timers.tick(ms);
    await idle();
  }
  return { get r() { return r; }, channel, sends, terminal, errors, push, idle, tick,
    setReply(value: unknown) { reply = value; }, setOwner(value: string) { owner = value; },
    async enable() { await r.notifications.enable(); await idle(); },
    async restart() { await r.close(); r = open(); await idle(); },
    latest: () => r.notifications.recent().find(d => d.channel === "feishu")! };
}

test("默认只在终端展示，开启后仅高重要性或紧急日程发私信，普通事件和 IGNORE 不转发", async t => {
  const x = setup(t);
  await x.push("off");
  assert.equal(x.sends.length, 0);
  await x.enable();
  await x.push("high");
  x.setReply({ ...high, importance: "low" });
  await x.push("low");
  await x.push("urgent", { ...meeting, start: "2030-01-01 10:10" });
  x.setReply(high);
  x.r.heartbeat.signal("fake", "飞书日程");
  await x.idle();
  x.setReply({ action: "IGNORE", importance: "high" });
  await x.push("ignore");
  assert.equal(x.terminal.length, 5);
  assert.deepEqual(x.sends.map(s => s.text), [high.message, high.message]);
  assert.equal(x.latest().message_id, "om_receipt");
  assert.equal(x.latest().status, "sent");
  assert.notEqual(x.sends[0].uuid, x.sends[1].uuid);
  assert.equal(x.r.notifications.recent().length, 7);
});

test("网络失败跨重启复用同一编号，只重试飞书，不重发终端、不再扣模型额度", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-notify-")), file = join(dir, "test.db");
  const x = setup(t, file);
  t.after(() => { unlinkSync(file); rmdirSync(dir); });
  await x.enable();
  x.errors.push(new DeliveryError("网络超时", 0));
  await x.push("a");
  assert.equal(x.latest().status, "retry");
  await x.restart();
  assert.equal(x.r.notifications.enabled(), true);
  await x.tick(10_000);
  assert.equal(x.sends.length, 1);
  await x.tick(5_000);
  assert.equal(x.latest().status, "sent");
  assert.equal(x.latest().attempts, 2);
  assert.equal(x.sends[0].uuid, x.sends[1].uuid);
  assert.equal(x.terminal.length, 1);
  assert.equal(x.r.sessions.heartbeat.calls("2030-01-01"), 1);
});

test("改期、过期和关闭通知会阻止旧重试；重新开启不补发", async t => {
  const x = setup(t);
  await x.enable();
  x.errors.push(new DeliveryError("限流", 80_000), new DeliveryError("限流", 80_000));
  await x.push("a");
  await x.push("b", { ...meeting, start: "2030-01-01 10:00", end: "2030-01-01 10:01" });
  x.setReply({ action: "IGNORE" });
  await x.push("a2", { ...meeting, title: "已改期" }, "a");
  await x.tick(80_000);
  assert.deepEqual(x.r.notifications.recent().filter(d => d.channel === "feishu").map(d => d.status),
    ["expired", "expired"]);
  x.setReply(high);
  x.errors.push(new DeliveryError("网络超时", 0));
  await x.push("c");
  x.r.notifications.disable();
  await x.enable();
  await x.tick(20_000);
  assert.equal(x.sends.length, 3);
  assert.equal(x.latest().status, "cancelled");
});

test("账号变化、项目切换和权限不足不会错误转发，永久失败不重试", async t => {
  const x = setup(t);
  await x.enable();
  x.setOwner("其他人");
  await x.push("a");
  assert.match(x.latest().error!, /账号/);
  await assert.rejects(x.r.notifications.enable(), /绑定账号/);
  x.r.switchProject("新项目");
  await x.push("b");
  assert.equal(x.r.notifications.enabled(), false);
  assert.equal(x.sends.length, 0);
  x.r.switchProject("默认");
  x.setOwner("本人");
  x.errors.push(new DeliveryError("无权限"));
  await x.push("c");
  await x.tick(120_000);
  assert.equal(x.latest().status, "failed");
  assert.equal(x.sends.length, 1);
});

test("已领取任务在查询身份时撤权，不发消息", async t => {
  const x = setup(t);
  await x.enable();
  const wait = Promise.withResolvers<void>();
  const self = x.channel.self;
  x.channel.self = async signal => { await wait.promise; return self(signal); };
  x.r.heartbeat.signal("a", "原文", Date.now(), undefined, { key: "a", after: meeting });
  await x.r.heartbeat.waitForIdle();
  assert.equal(x.latest().status, "sending");
  x.r.notifications.disable();
  wait.resolve();
  await x.idle();
  assert.equal(x.sends.length, 0);
  assert.equal(x.latest().status, "cancelled");
});

test("单次测试不打开自动通知、不改变心跳冷却，不自动重发", async t => {
  const x = setup(t);
  assert.equal(await x.r.notifications.test(), "om_receipt");
  assert.match(x.sends[0].text, /测试/);
  assert.equal(x.latest().event_id, null);
  assert.equal(x.r.sessions.heartbeat.settings().sent_at, null);
  x.errors.push(new DeliveryError("网络失败", 0));
  await assert.rejects(x.r.notifications.test(), /网络失败/);
  await x.tick(30_000);
  assert.equal(x.sends.length, 2);
  assert.equal(x.r.notifications.enabled(), false);
});

test("限流提示优先，最多三次，超过恢复窗口的未确认请求不盲目重发", async t => {
  const x = setup(t);
  await x.enable();
  x.errors.push(new DeliveryError("限流", 35_000), new DeliveryError("临时错误", 0),
    new DeliveryError("超时", 0), new DeliveryError("超时", 0));
  await x.push("a");
  await x.tick(30_000);
  assert.equal(x.sends.length, 1);
  await x.tick(5_000);
  assert.equal(x.sends.length, 2);
  await x.tick(60_000);
  assert.equal(x.latest().status, "failed");
  assert.equal(x.latest().attempts, 3);
  assert.equal(new Set(x.sends.map(s => s.uuid)).size, 1);
  await x.push("b");
  x.r.heartbeat.enable(false);
  await x.tick(300_000);
  x.r.heartbeat.enable(true);
  await x.idle();
  assert.equal(x.sends.length, 4);
  assert.equal(x.latest().status, "failed");
  assert.match(x.latest().error!, /核对/);
});

test("重试进入免打扰后不发，恢复时过期通知自动失效", async t => {
  const x = setup(t);
  await x.enable();
  t.mock.timers.setTime(Date.parse("2030-01-01T22:59:55+08:00"));
  x.errors.push(new DeliveryError("超时", 0));
  await x.push("a", { ...meeting, start: "2030-01-01 23:10", end: "2030-01-01 23:40" });
  await x.tick(20_000);
  assert.equal(x.sends.length, 1);
  assert.equal(x.latest().status, "retry");
  t.mock.timers.setTime(Date.parse("2030-01-02T08:00:00+08:00"));
  x.r.notifications.check();
  await x.idle();
  assert.equal(x.latest().status, "expired");
  assert.equal(x.sends.length, 1);
});

test("本地提交和飞书入队原子回滚；进程中断后按原编号恢复，迟到回执不能覆盖新结果", async t => {
  const x = setup(t);
  await x.enable();
  const { sessions, current } = x.r;
  const h = sessions.heartbeat, store = h.notifications;
  h.addCalendar(current.id, "demo", { key: "a", after: meeting }, now, x.r.heartbeat.config);
  const item = h.next(current.project, now)!;
  assert.ok(h.claim(item, "2030-01-01", 6, now));
  h.finish(item, "ready", "模拟提醒", "NOTIFY", 0, { importance: "high", urgent: false, memories: [], tasks: [] });
  const record = store.record.bind(store);
  const fault = t.mock.method(store, "record", (...args: Parameters<typeof record>) => {
    record(...args);
    throw new Error("模拟事务失败");
  });
  assert.throws(() => h.deliver(item.id, now, 0), /模拟事务失败/);
  assert.equal(h.recent(current.project)[0].state, "ready");
  assert.equal(h.settings().sent_at, null);
  assert.equal(x.r.notifications.recent().length, 0);
  fault.mock.restore();
  h.deliver(item.id, now, 0);
  const abandoned = store.claim(current.project, now)!;
  assert.equal(store.claim(current.project, now + 44_999), undefined);
  await x.tick(45_000);
  assert.equal(x.sends[0].uuid, abandoned.idempotency_key);
  store.finish(abandoned, "failed", "过期回执");
  assert.equal(x.latest().status, "sent");
  assert.equal(x.latest().attempts, 2);
});

test("CLI 只能向登录本人发送机器人纯文本，正文走标准输入，凭证失效只重试一次", async () => {
  const signal = new AbortController().signal;
  const status = { brand: "feishu", appId: "app1", identities: { bot: { available: true },
    user: { available: true, openId: "ou_me" } } };
  const calls: string[][] = [];
  const channel = createFeishuChannel(async (args, _, text) => {
    if (args[0] === "auth") return status;
    calls.push(args);
    assert.equal(text, "@notes.md");
    return calls.length === 1 ? { error: { code: 99991663 } } :
      { ok: true, identity: "bot", data: { message_id: "om_test" } };
  });
  const self = await channel.self(signal);
  assert.equal(await self.send("@notes.md", "fixed", signal), "om_test");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], ["im", "+messages-send", "--as", "bot", "--user-id", "ou_me",
    "--text", "-", "--idempotency-key", "fixed", "--json"]);
  assert.deepEqual(calls[0], calls[1]);
  const preview = createFeishuChannel(async args => args[0] === "auth" ? status :
    { ok: true, identity: "bot", dry_run: true, data: { message_id: "om_preview" } });
  await assert.rejects((await preview.self(signal)).send("测试", "fixed", signal), /人工核对/);
});
