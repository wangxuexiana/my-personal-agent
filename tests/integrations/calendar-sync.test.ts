import assert from "node:assert/strict";
import { mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EventDispatcher, LoggerLevel } from "@larksuiteoapi/node-sdk";
import { primaryCalendar } from "../../src/integrations/feishu/calendar.ts";
import { createFeishuUserClient, ExpiredCalendarCursor, type CalendarQuery } from "../../src/integrations/feishu/client.ts";
import { calendarHandler, eventType } from "../../src/integrations/feishu/push.ts";
import { syncCalendar } from "../../src/integrations/feishu/sync.ts";
import { createCalendarWatcher } from "../../src/integrations/feishu/watcher.ts";
import { createRuntime } from "../../src/app/runtime.ts";
import { SessionManager } from "../../src/storage/session-manager.ts";

const primary = { calendars: [{ calendar: { calendar_id: "work" } }] };
const event = (hour: number, id = "a") => ({
  event_id: id, status: "confirmed", summary: "评审", description: "私密正文",
  start_time: { timestamp: String(1797868800 + hour * 3600) },
  end_time: { timestamp: String(1797868800 + (hour + 1) * 3600) },
});
const page = (token: string, ...items: unknown[]) => ({ items, sync_token: token, has_more: false });
const signal = new AbortController().signal;

test("首次分页静默建档，重启断点续查，第二页失败不前移，过期重新对账不推断取消", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-calendar-"));
  const file = join(dir, "sync.db");
  let s = new SessionManager(file);
  t.after(() => { s.close(); unlinkSync(file); rmdirSync(dir); });
  const calls: Extract<CalendarQuery, { type: "changes" }>["params"][] = [];
  const changes: string[] = [];
  const run = (...pages: unknown[]) => syncCalendar(s.sync, "项目", "work", {
    async request(q) {
      assert.equal(q.type, "changes");
      calls.push(q.params);
      const value = pages.shift();
      if (value instanceof Error) throw value;
      return value;
    },
  }, signal, e => { changes.push(e.type); });
  const partial = { has_more: true, page_token: "p", items: [event(14)] };
  await run(partial, page("s1", event(10, "b")));
  assert.ok(calls[0].anchor_time);
  assert.equal(calls[1].page_token, "p");
  assert.deepEqual(changes, []);
  s.close();
  s = new SessionManager(file);
  await assert.rejects(run({ ...partial, items: [event(15)] }, new Error("断网")), /断网/);
  await assert.rejects(run(partial, partial), /分页/);
  await assert.rejects(run({ has_more: false }), /同步进度/);
  assert.deepEqual(changes, []);
  await run(page("s2", event(15), event(15), event(11, "c")));
  assert.equal(calls.at(-1)?.sync_token, "s1");
  assert.deepEqual(changes, ["calendar.updated", "calendar.created"]);
  await run(new ExpiredCalendarCursor(), page("s3", event(15)));
  assert.equal(calls.at(-2)?.sync_token, "s2");
  assert.equal(calls.at(-1)?.anchor_time, calls[0].anchor_time);
  assert.equal(changes.length, 2);
  await run(page("s4", { event_id: "b", status: "cancelled" }));
  assert.equal(changes.at(-1), "calendar.cancelled");
});

test("同步进度和事件同一事务，拒收后整批回滚，下轮可重试", async t => {
  const s = new SessionManager(":memory:");
  t.after(() => s.close());
  const id = s.currentId(), project = s.projectOf(id);
  let value = page("old");
  const tokens: (string | undefined)[] = [];
  const request = async (q: CalendarQuery) => {
    assert.equal(q.type, "changes");
    tokens.push(q.params.sync_token);
    return value;
  };
  const run = (accept: boolean) => syncCalendar(s.sync, project, "work", { request }, signal, e => {
    s.heartbeat.add(id, "event", e.id, e.content, 0);
    return accept;
  });
  await run(true);
  value = page("new", event(14));
  await assert.rejects(run(false), /回滚/);
  assert.equal(s.heartbeat.recent(project).length, 0);
  await run(true);
  assert.deepEqual(tokens, [undefined, "old", "old"]);
  assert.equal(s.heartbeat.recent(project).length, 1);
});

test("SDK 变更事件触发真实 Runtime，连续改期、重复推送、取消及切换项目", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2026-12-22T09:00:00+08:00") });
  const notices: string[] = [];
  const r = createRuntime(":memory:", { heartbeat: { quietStart: 0, quietEnd: 0, cooldownMs: 0,
    decide: async input => ({ action: "NOTIFY", message: input.content }) } });
  t.after(() => r.close());
  r.subscribe(m => { if (m.type === "heartbeat") notices.push(m.text); });
  const dispatcher = new EventDispatcher({ loggerLevel: LoggerLevel.error });
  let subscription: AbortSignal | undefined;
  let result = page("t1", event(14)), reads = 0;
  const watcher = createCalendarWatcher(r.sessions.sync, r.current.project, () => true, {
    client: { async request(q) { if (q.type === "primary") return primary; reads++; return result; } },
    async connect(id, stop, wake) {
      subscription = stop;
      dispatcher.register({ [eventType]: calendarHandler(id, wake) });
    },
  });
  r.sources.start(watcher);
  await watcher.idle();
  r.sessions.memory.save(r.current.project, "semantic", "评审", "核对项目进度");
  t.mock.method(r.sessions.memory, "rankItems", async () => { throw new Error("模拟向量服务离线"); });
  r.heartbeat.setCalendarContext(true);
  async function push(calendar_id = "work") {
    await dispatcher.invoke({ schema: "2.0", header: { event_type: eventType, event_id: "test" },
      event: { calendar_id, summary: "忽略通知正文" } });
    await watcher.idle();
    // 每次间隔超过合并窗口时，各次变化仍分别可见。
    t.mock.timers.tick(61_000);
    await r.heartbeat.waitForIdle();
  }
  await push("elsewhere");
  assert.equal(reads, 1);
  result = page("t2", event(15));
  await push();
  await push();
  result = page("t3", event(16));
  await push();
  result = page("t4", { event_id: "a", status: "cancelled" });
  await push();
  assert.equal(notices.length, 3);
  assert.match(notices[0], /14:00.*15:00/);
  assert.match(notices[1], /15:00.*16:00/);
  assert.match(notices[2], /已取消/);
  const records = r.sessions.heartbeat.recent(r.current.project);
  assert.deepEqual(records.map(row => JSON.parse(row.assessment!).memories), [["评审"], ["评审"], ["评审"]]);
  assert.doesNotMatch(JSON.stringify(notices), /私密正文|忽略通知正文/);
  r.switchProject("学习");
  assert.equal(r.heartbeat.calendarContextEnabled(), false);
  assert.ok(subscription?.aborted);
  await push();
  assert.equal(reads, 5);
  assert.equal(r.sessions.heartbeat.recent("学习").length, 0);
});

test("同步期间多次推送只补查一轮，停止后丢弃迟到响应", async t => {
  const r = createRuntime(":memory:");
  t.after(() => r.close());
  const started = Promise.withResolvers<void>(), done = Promise.withResolvers<void>();
  let n = 0, trigger!: () => void;
  const watcher = createCalendarWatcher(r.sessions.sync, r.current.project, () => true, {
    async connect(_id, _signal, wake) { trigger = wake; },
    client: { async request(q) {
      if (q.type === "primary") return primary;
      n++;
      if (n === 1) { started.resolve(); await done.promise; }
      return page("t" + n);
    } },
  });
  r.sources.start(watcher);
  await started.promise;
  trigger(); trigger(); trigger();
  assert.equal(n, 1);
  done.resolve();
  await watcher.idle();
  assert.equal(n, 2);
  const late = watcher.check();
  r.sources.stop(watcher.name);
  await late;
  assert.equal(n, 2);
});

test("每五分钟自动检查，关闭主动提醒时暂停，停止后定时器不再触发", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const s = new SessionManager(":memory:");
  t.after(() => s.close());
  let n = 0, enabled = true;
  const watcher = createCalendarWatcher(s.sync, "工作", () => enabled, {
    async connect() {},
    client: { async request(q) {
      if (q.type === "primary") return primary;
      n++;
      return page("t" + n);
    } },
  });
  watcher.start(() => true, assert.fail);
  await watcher.idle();
  t.mock.timers.tick(299_999);
  await watcher.idle();
  assert.equal(n, 1);
  t.mock.timers.tick(1);
  await watcher.idle();
  assert.equal(n, 2);
  enabled = false;
  t.mock.timers.tick(300_000);
  await watcher.idle();
  assert.equal(n, 2);
  enabled = true;
  watcher.stop();
  t.mock.timers.tick(300_000);
  assert.equal(n, 2);
});

if (process.argv.includes("--live")) {
  test("真实飞书主日历只读同步，内存数据库，无订阅、模型或日程写入", async t => {
    const s = new SessionManager(":memory:");
    t.after(() => s.close());
    const client = createFeishuUserClient(), stop = AbortSignal.timeout(60_000);
    const id = await primaryCalendar(client, stop);
    const run = () => syncCalendar(s.sync, "测试", id, client, stop, () => true);
    const initial = await run();
    const incremental = await run();
    assert.equal(initial.changes, 0);
    assert.equal(incremental.mode, "增量");
    console.log({ initial, incremental });
  });
}
