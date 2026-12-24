import assert from "node:assert/strict";
import { mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Meeting } from "../../src/automation/calendar-changes.ts";
import type { DecisionInput } from "../../src/automation/decision-engine.ts";
import type { HeartbeatOptions } from "../../src/automation/heartbeat.ts";
import { createRuntime } from "../../src/app/runtime.ts";

const at = (time: string) => Date.parse("2030-01-01T" + time + ":00+08:00");
const meeting = (start: string, end = "17:00", title = "评审"): Meeting => ({
  title, start: "2030-01-01 " + start, end: "2030-01-01 " + end, recurrence: "", reply: "accept",
});
const a = meeting("14:00"), b = meeting("15:00"), c = meeting("16:00");
const yes = (content: string) => ({ action: "NOTIFY", message: content });

function setup(t: TestContext, options: HeartbeatOptions = {}, now = at("10:00"), db = ":memory:") {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now });
  const inputs: DecisionInput[] = [], notices: string[] = [];
  function open() {
    const r = createRuntime(db, { heartbeat: {
      ...options, decide: async (input, signal) => {
        inputs.push(input);
        return options.decide ? options.decide(input, signal) : yes(input.content);
      },
    } });
    t.after(() => r.close());
    r.subscribe(m => { if (m.type === "heartbeat") notices.push(m.text); });
    return r;
  }
  let r = open();
  function push(id: string, before?: Meeting, after?: Meeting, key = "cal:meeting") {
    return r.heartbeat.signal(id, "外部原文不能替代结构化变化", Date.now(), undefined, { key, before, after });
  }
  async function tick(ms: number) {
    t.mock.timers.tick(ms);
    await r.heartbeat.waitForIdle();
  }
  return { r, inputs, notices, push, tick, async restart() {
    await r.close();
    r = open();
    await Promise.resolve();
  } };
}

test("一分钟内两次改期、重投、改名再取消，最终只判断一次取消，原时间不丢失", async t => {
  const { push, tick, inputs, notices, r } = setup(t);
  assert.equal(push("1", a, b), true);
  await tick(10_000);
  push("2", b, c);
  assert.equal(push("1", a, b), false);
  const renamed = { ...c, title: "评审第二版" };
  await tick(10_000);
  push("3", c, renamed);
  await tick(10_000);
  push("4", renamed);
  await tick(59_999);
  assert.equal(inputs.length, 0);
  await tick(1);
  assert.equal(inputs.length, 1);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /14:00.*取消/);
  assert.doesNotMatch(notices[0], /15:00|16:00|外部原文/);
  const rows = r.sessions.heartbeat.recent(r.current.project);
  assert.deepEqual(rows.map(x => x.state), ["sent", "merged", "merged", "merged"]);
  assert.equal(JSON.parse(rows[0].calendar_window!).count, 4);
  assert.equal(r.sessions.heartbeat.calls("2030-01-01"), 1);
});

test("新增后撤销、改回原状、只有回复变化、已结束会议不花模型额度", async t => {
  const { push, tick, inputs } = setup(t);
  push("1", undefined, a);
  push("2", a);
  push("3", a, b, "b");
  push("4", b, a, "b");
  push("5", a, { ...a, reply: "tentative" }, "c");
  push("6", meeting("08:00", "09:30"), undefined, "d");
  await tick(3_600_000);
  assert.equal(inputs.length, 0);
});

test("持续更新最多等三分钟，同名不同会议独立，重复的最终值不干扰合并", async t => {
  const { push, tick, notices } = setup(t, { cooldownMs: 0 });
  push("1", a, b);
  push("2", b, c, "另一个");
  await tick(50_000);
  push("3", b, c);
  await tick(50_000);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /15:00.*16:00/);
  push("4", c, b);
  await tick(50_000);
  push("5", b, c);
  await tick(29_999);
  assert.equal(notices.length, 1);
  await tick(1);
  assert.match(notices[1], /14:00.*16:00/);
});

test("临近的原时间或新时间均可越过普通冷却，仍受每日预算限制", async t => {
  const { r, push, tick, notices, inputs } = setup(t, { dailyLimit: 3 });
  r.heartbeat.signal("first", "普通通知");
  await r.heartbeat.waitForIdle();
  push("1", a, b);
  push("2", meeting("10:15"), b, "推迟");
  await tick(4_999);
  assert.equal(inputs.length, 1);
  await tick(1);
  assert.equal(inputs[1].calendar?.urgent, true);
  assert.ok(!inputs[1].actions.includes("DEFER"));
  push("3", a, meeting("10:25"), "提前");
  await tick(5_000);
  push("4", meeting("10:20"), undefined, "取消");
  await tick(65_000);
  assert.equal(notices.length, 3);
  assert.match(notices[1], /10:15.*15:00/);
  assert.match(notices[2], /14:00.*10:25/);
  assert.equal(r.sessions.heartbeat.calls("2030-01-01"), 3);
});

test("冷却中临近会议会自动提升优先级，无需等待下一轮半小时心跳", async t => {
  const { r, push, tick, notices } = setup(t);
  r.heartbeat.signal("first", "普通提醒");
  await r.heartbeat.waitForIdle();
  push("1", meeting("10:40"));
  await tick(599_999);
  assert.equal(notices.length, 1);
  await tick(1);
  assert.match(notices[1], /10:40.*取消/);
});

test("推迟判断不能跨过紧急时间，二次判断不再允许推迟", async t => {
  const { push, tick, inputs, notices } = setup(t, { decide: async input =>
    input.actions.includes("DEFER") ? { action: "DEFER", minutes: 60 } : yes(input.content) });
  push("1", meeting("10:40", "11:00"));
  await tick(60_000);
  assert.equal(inputs.length, 1);
  assert.equal(notices.length, 0);
  await tick(9 * 60_000);
  assert.equal(inputs.length, 2);
  assert.equal(inputs[1].calendar?.urgent, true);
  assert.equal(notices.length, 1);
});

test("免打扰结束准时唤醒，连续紧急变更最多等十五秒", async t => {
  const { push, tick, notices } = setup(t, {}, at("07:59"));
  const early = meeting("08:10");
  push("1", early);
  await tick(59_999);
  assert.equal(notices.length, 0);
  await tick(1);
  assert.equal(notices.length, 1);
  push("2", early, a, "急");
  await tick(4_000);
  push("3", a, b, "急");
  await tick(4_000);
  push("4", b, c, "急");
  await tick(4_000);
  push("5", c, undefined, "急");
  await tick(2_999);
  assert.equal(notices.length, 1);
  await tick(1);
  assert.match(notices[1], /08:10.*取消/);
});

test("免打扰不突破，结束后先处理紧急会议，过时的提醒丢弃", async t => {
  const { push, tick, inputs } = setup(t, {}, at("07:30"));
  push("1", a, b);
  push("2", meeting("07:40", "07:50"), undefined, "过时");
  push("3", meeting("08:10"), undefined, "紧急");
  await tick(60_000);
  assert.equal(inputs.length, 0);
  await tick(29 * 60_000);
  assert.equal(inputs.length, 1);
  assert.match(inputs[0].content, /08:10.*取消/);
});

test("模型处理改期期间会议取消，旧回答不得展示", async t => {
  const waiting = Promise.withResolvers<unknown>();
  const { r, push, tick, notices } = setup(t, { decide: async input =>
    input.content.includes("取消") ? yes(input.content) : waiting.promise });
  push("1", a, b);
  t.mock.timers.tick(60_000);
  assert.equal(r.sessions.heartbeat.recent(r.current.project)[0].state, "checking");
  push("2", b);
  waiting.resolve(yes("过期改期提醒"));
  await r.heartbeat.waitForIdle();
  assert.deepEqual(notices, []);
  await tick(60_000);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /取消/);
});

test("重启后恢复剩余合并时间，跨项目不合并", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-group-")), db = join(dir, "test.db");
  const run = setup(t, {}, at("10:00"), db);
  run.push("1", a, b);
  await run.tick(30_000);
  run.r.switchProject("另一个");
  run.push("1", a, c);
  run.r.switchProject("默认");
  await run.restart();
  await run.tick(29_999);
  assert.equal(run.notices.length, 0);
  await run.tick(1);
  assert.match(run.notices[0], /14:00.*15:00/);
  t.after(() => { unlinkSync(db); rmdirSync(dir); });
});
