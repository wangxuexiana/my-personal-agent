import assert from "node:assert/strict";
import { mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createRuntime } from "../../src/app/runtime.ts";
import { describeSchedule, localTime, SCAN_MS } from "../../src/tasks/schedules.ts";
import { SessionManager } from "../../src/storage/session-manager.ts";

const start = Date.parse("2030-01-01T07:59:55+08:00");
const daily = { name: "早报", prompt: "模拟早报", cron: "0 8 * * *" };
const once = { name: "喝水", prompt: "提醒喝水", at: "2030-01-01 08:00:00" };

function offline(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: start });
  const models = createModels();
  const mock = fauxProvider({ provider: "offline", models: [{ id: "test", reasoning: false }] });
  models.setProvider(mock.provider);
  const connection = { model: mock.getModel(), streamFn: models.streamSimple.bind(models) };
  return { mock, connection };
}

function tempDb(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "agent-cron-"));
  const file = join(dir, "test.db");
  t.after(() => { unlinkSync(file); rmdirSync(dir); });
  return file;
}

test("周期、一次性、时区和参数校验，暂停恢复不补跑暂停期间，更新和删除使旧版本失效", t => {
  const db = new SessionManager(":memory:");
  t.after(() => db.close());
  const store = db.schedules;
  const a = store.create(daily, start);
  const b = store.create({ ...once, timezone: "UTC" }, start);
  assert.equal(a.nextRunAt, start + 5000);
  assert.equal(b.nextRunAt, start + 5000 + 8 * 3600_000);
  assert.throws(() => store.create({ ...daily, cron: "0 0 8 * * *" }, start), /五段/);
  assert.throws(() => store.create({ ...daily, cron: "0 26 * * *" }, start), /Cron/);
  assert.throws(() => store.create({ ...daily, timezone: "Bad/Zone" }, start), /时区/);
  assert.throws(() => store.create({ ...once, at: "2030-02-30 08:00" }, start), /日期|时间/);
  assert.throws(() => store.create(once, start + 6000), /未来/);
  assert.throws(() => store.create({ ...daily, ...once }, start), /选一个/);
  store.pause(a.id, true, start);
  assert.equal(store.due(start + 6000).length, 0);
  const resumed = store.pause(a.id, false, start + 6000);
  assert.equal(describeSchedule(resumed).nextRunAt, "2030-01-02 08:00:00");
  assert.equal(store.advance(a, start + 6000), false);
  const updated = store.update(a.id, { cron: "0 9 * * *" }, start + 6000);
  assert.equal(describeSchedule(updated).nextRunAt, "2030-01-01 09:00:00");
  assert.equal(updated.prompt, daily.prompt);
  store.remove(a.id);
  assert.throws(() => store.get(a.id), /找不到/);
  assert.equal(store.advance(updated, start + 86400_000), false);
});

test("真实扫描循环用模拟时间到点通知，后台没有管理工具，日任务复用专属会话，一次性不重复", async t => {
  const { mock, connection } = offline(t);
  const r = createRuntime(":memory:", { connection });
  t.after(() => r.close());
  const store = r.sessions.schedules;
  const a = store.create(daily);
  const b = store.create({ ...once, missed: "skip" });
  const notices: string[] = [];
  r.subscribe(m => { if (m.type === "schedule_result") notices.push(m.text); });
  let tools: string[] = [], next = "";
  mock.setResponses([
    ctx => {
      tools = ctx.messages.flatMap(m => m.role === "system" ? m.toolsAdded?.map(t => t.name) ?? [] : []);
      return fauxAssistantMessage("第一期早报");
    },
    fauxAssistantMessage("喝水时间到了"),
    ctx => { next = JSON.stringify(ctx.messages); return fauxAssistantMessage("第二期早报"); },
  ]);
  t.mock.timers.tick(SCAN_MS);
  await Promise.all(r.taskSessions().map(s => r.waitForIdle(s.id)));
  assert.equal(mock.state.callCount, 2);
  assert.deepEqual(notices.sort(), ["喝水时间到了", "第一期早报"]);
  assert.ok(!tools.some(name => name.includes("schedule")));
  assert.equal(store.get(b.id).nextRunAt, null);
  assert.equal(store.get(a.id).lastRunAt, Date.now());
  t.mock.timers.setTime(Date.now() + 86400_000 - SCAN_MS);
  t.mock.timers.tick(SCAN_MS);
  await Promise.all(r.taskSessions().map(s => r.waitForIdle(s.id)));
  assert.equal(mock.state.callCount, 3);
  assert.match(next, /第一期早报/);
  assert.doesNotMatch(next, /喝水时间到了/);
  assert.equal(r.sessions.getMessages(r.current.id).length, 0);
});

test("停机三天后按计划分别补一次或跳过，重启和两个连接竞争都不重复触发", async t => {
  const { mock, connection } = offline(t);
  const file = tempDb(t);
  const db = new SessionManager(file);
  const a = db.schedules.create(daily);
  const b = db.schedules.create({ ...daily, missed: "skip" });
  const c = db.schedules.create(once);
  const d = db.schedules.create({ ...once, missed: "skip" });
  db.close();
  t.mock.timers.setTime(start + 3 * 86400_000 + 3600_000);
  mock.setResponses([fauxAssistantMessage("补发"), fauxAssistantMessage("补提醒")]);
  const r = createRuntime(file, { connection });
  try {
    await Promise.all(r.taskSessions().map(s => r.waitForIdle(s.id)));
    const store = r.sessions.schedules;
    assert.equal(mock.state.callCount, 2);
    assert.equal(localTime(store.get(a.id).nextRunAt!), "2030-01-05 08:00:00");
    assert.equal(store.get(a.id).nextRunAt, store.get(b.id).nextRunAt);
    assert.equal(store.get(b.id).lastRunAt, null);
    assert.equal(store.get(c.id).lastRunAt, Date.now());
    assert.equal(store.get(d.id).lastRunAt, null);
    assert.equal(store.get(d.id).nextRunAt, null);
    assert.equal(r.taskSessions().length, 2);
  } finally { await r.close(); }
  const second = createRuntime(file, { connection });
  const other = new SessionManager(file);
  try {
    assert.equal(second.taskSessions().some(s => s.busy), false);
    const time = other.schedules.get(a.id).nextRunAt!;
    const plan = other.schedules.get(a.id);
    assert.equal(second.sessions.schedules.advance(plan, time), true);
    assert.equal(other.schedules.advance(plan, time), false);
  } finally { other.close(); await second.close(); }
});

test("后台已满时多次扫描只排一次，排队期间暂停、修改或删除会阻止旧任务执行", async t => {
  const { mock, connection } = offline(t);
  const r = createRuntime(":memory:", { connection, backgroundConcurrency: 1 });
  t.after(() => r.close());
  const store = r.sessions.schedules;
  const [a,b,c,d] = [1,2,3,4].map(n => store.create({ ...once, name: String(n), missed: "skip" }));
  const gate = Promise.withResolvers<void>();
  mock.setResponses([async () => { await gate.promise; return fauxAssistantMessage("释放"); }, fauxAssistantMessage("按时排队")]);
  r.dispatch({ type: "file.created", source: "file-watcher", path: "blocking" });
  t.mock.timers.tick(SCAN_MS);
  t.mock.timers.tick(SCAN_MS * 3);
  assert.equal(r.taskSessions().filter(s => s.waiting === 1).length, 4);
  assert.equal(store.get(a.id).lastRunAt, null);
  store.pause(b.id, true);
  store.update(c.id, { at: "2030-01-02 08:00:00" });
  store.remove(d.id);
  gate.resolve();
  await Promise.all(r.taskSessions().map(s => r.waitForIdle(s.id)));
  assert.equal(mock.state.callCount, 2);
  assert.equal(store.get(a.id).lastRunAt, Date.now());
  assert.equal(store.get(b.id).lastRunAt, null);
  assert.equal(store.get(c.id).lastRunAt, null);
});

test("前台五个工具通过 Pi 调用，创建、查询、修改、暂停、恢复、删除", async t => {
  const { mock, connection } = offline(t);
  const confirmed: string[] = [];
  const r = createRuntime(":memory:", { connection, confirmTool: async request => {
    confirmed.push(request.tool);
    return true;
  } });
  t.after(() => r.close());
  const call = (name: string, args: Record<string, string | number | boolean>) =>
    fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
  mock.setResponses([
    call("create_schedule", daily), call("list_schedules", {}),
    call("update_schedule", { id: 1, cron: "0 9 * * *" }),
    call("pause_schedule", { id: 1, paused: true }), call("pause_schedule", { id: 1, paused: false }),
    call("delete_schedule", { id: 1 }), fauxAssistantMessage("已完成"),
  ]);
  r.send("创建每天早八点的早报定时任务，然后查询、修改、暂停、恢复、删除它");
  await r.waitForIdle();
  assert.deepEqual(confirmed, ["update_schedule", "pause_schedule", "pause_schedule", "delete_schedule"]);
  const results = r.sessions.getMessages(r.current.id).filter(m => m.role === "toolResult");
  assert.equal(results.length, 6);
  assert.ok(results.every(m => !m.isError));
  assert.match(JSON.stringify(results[2].content), /09:00:00/);
  assert.match(JSON.stringify(results[3].content), /暂停/);
  assert.deepEqual(r.sessions.schedules.list(), []);
});
