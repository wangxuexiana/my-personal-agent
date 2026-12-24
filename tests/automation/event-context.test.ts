import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { DecisionInput } from "../../src/automation/decision-engine.ts";
import { bestMatches } from "../../src/memory/retrieval.ts";
import { createRuntime } from "../../src/app/runtime.ts";
import type { Todo } from "../../src/storage/task-store.ts";

const notify = { action: "NOTIFY", message: "请确认答辩时间。", importance: "high", reason: "影响答辩准备。" };
const meeting = { title: "毕业论文答辩", start: "2030-01-01 14:00", end: "2030-01-01 15:00",
  recurrence: "", reply: "accept" };

function setup(t: TestContext, decide: (input: DecisionInput) => unknown = () => notify) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.parse("2030-01-01T10:00:00+08:00") });
  const inputs: DecisionInput[] = [];
  const r = createRuntime(":memory:", { heartbeat: { cooldownMs: 0, decide: async input => {
    inputs.push(input);
    return decide(input);
  } } });
  t.after(() => r.close());
  const { memory, tasks, heartbeat: store } = r.sessions;
  const { project, id } = r.current;
  const h = r.heartbeat;
  function push(key: string, title = meeting.title) {
    h.signal(key, "原文", Date.now(), undefined, { key, after: { ...meeting, title } });
  }
  async function tick(ms = 60_000) {
    t.mock.timers.tick(ms);
    await h.waitForIdle();
  }
  function todos(steps: Todo[], session = id) {
    const task = tasks.create(session, "chat", "不能带出聊天原文", "interactive")!;
    tasks.start(task);
    tasks.updateTodos(task.id, steps);
    tasks.finish(task.id, "completed");
  }
  return { r, h, memory, store, project, inputs, push, tick, todos, last: () => store.recent(project)[0] };
}

test("默认关闭；单独授权后只对日程检索，关闭心跳、停止日历或切换项目都会撤权", async t => {
  const { r, h, memory, project, push, tick, inputs } = setup(t);
  memory.save(project, "semantic", "论文", "答辩");
  const rank = t.mock.method(memory, "rankItems", async () => []);
  push("a");
  await tick();
  assert.equal(inputs[0].calendar?.context, undefined);
  h.setCalendarContext(true);
  h.signal("other", "毕业论文答辩");
  await tick();
  assert.equal(rank.mock.callCount(), 0);
  assert.equal(inputs[1].calendar, undefined);
  assert.equal(r.autonomy.level, 1);
  h.enable(false);
  h.enable(true);
  assert.equal(h.calendarContextEnabled(), false);
  r.sources.start({ name: "feishu:calendar", start() {}, stop() {} });
  h.setCalendarContext(true);
  r.sources.stop("feishu:calendar");
  assert.equal(h.calendarContextEnabled(), false);
  h.setCalendarContext(true);
  r.switchProject("另一个项目");
  r.switchProject(project);
  assert.equal(h.calendarContextEnabled(), false);
});

test("只检索最终标题，过滤归档、画像、弱关联及其他项目；重要性与紧急性独立，一次判断落库", async t => {
  const { h, memory, project, push, tick, inputs, last, store } = setup(t);
  h.setCalendarContext(true);
  memory.save(project, "semantic", "毕业安排", "准备材料");
  memory.save(project, "preference", "参会偏好", "提前检查");
  memory.save(project, "episodic", "经历", "答辩经历");
  memory.save(project, "semantic", "弱关联", "无关");
  memory.manage(project, "semantic", "弱关联", "pin");
  memory.save(project, "semantic", "旧资料", "旧答辩");
  memory.manage(project, "semantic", "旧资料", "archive");
  memory.save("其他项目", "semantic", "论文", "其他项目资料");
  memory.save(project, "profile", "姓名", "个人信息");
  const rank = t.mock.method(memory, "rankItems", (async (_project, items, _query, _signal, options) =>
    bestMatches(items, m => m.name === "弱关联" ? 0.56 : 0.8, Date.now(), options?.minimum)
  ) satisfies typeof memory.rankItems);
  push("a", "临时会议");
  h.signal("b", "原文", Date.now(), undefined, { key: "a", before: { ...meeting, title: "临时会议" }, after: meeting });
  await tick();
  assert.equal(rank.mock.callCount(), 1);
  assert.equal(rank.mock.calls[0].arguments[2], meeting.title);
  assert.equal(inputs.length, 1);
  const input = inputs[0];
  assert.deepEqual(input.calendar?.context?.memories.map(m => m.name).sort(), ["毕业安排", "参会偏好", "经历"].sort());
  assert.doesNotMatch(JSON.stringify(input), /个人信息|其他项目资料|旧答辩|弱关联|临时会议/);
  assert.deepEqual(input.actions, ["IGNORE", "NOTIFY", "DEFER"]);
  assert.equal(store.calls("2030-01-01"), 1);
  assert.equal(last().state, "sent");
  const a = JSON.parse(last().assessment!);
  assert.equal(a.urgent, false);
  assert.equal(a.importance, "high");
  assert.equal(a.reason, notify.reason);
  assert.equal(a.method, "semantic");
  assert.doesNotMatch(last().assessment!, /准备材料/);
});

test("向量离线时匹配关键词，最多三条记忆和三条同会话当前任务的相关待办", async t => {
  const { r, h, memory, project, push, tick, inputs, todos, last } = setup(t);
  h.setCalendarContext(true);
  t.mock.method(memory, "rankItems", async () => { throw new Error("offline"); });
  for (let i = 0; i < 5; i++) memory.save(project, "semantic", "方向" + i, "毕业论文答辩" + "文".repeat(200));
  todos([{ content: "毕业论文旧步骤", status: "pending" }]);
  todos([{ content: "毕业论文其他会话", status: "pending" }], r.sessions.createSession(project));
  todos([{ content: "买菜", status: "pending" }, { content: "毕业论文已完成", status: "completed" },
    { content: "答辩演练", status: "in_progress", result: "不应外发" },
    { content: "答辩签到", status: "blocked" }, { content: "论文校对", status: "pending" },
    { content: "论文打印", status: "pending" }]);
  push("a");
  await tick();
  const context = inputs[0].calendar?.context!;
  assert.equal(context.method, "keyword");
  assert.equal(context.memories.length, 3);
  assert.ok(context.memories.every(m => m.value.length <= 120));
  assert.deepEqual(context.tasks.map(x => x.content), ["答辩演练", "答辩签到", "论文校对"]);
  assert.doesNotMatch(JSON.stringify(inputs), /聊天原文|不应外发|旧步骤|已完成|其他会话|买菜/);
  assert.equal(JSON.parse(last().assessment!).tasks.length, 3);
});

test("零命中仍然判断；延期和忽略都记录依据，非法附加字段不入库", async t => {
  const { h, memory, project, push, tick, inputs, last } = setup(t, input =>
    input.actions.includes("DEFER") ? { action: "DEFER", minutes: 5, importance: "medium", reason: "稍后核对。" }
      : { action: "IGNORE", importance: "admin", reason: "第一行\n第二行", tasks: ["伪造关联"] });
  h.setCalendarContext(true);
  memory.save(project, "semantic", "兴趣", "绘画");
  t.mock.method(memory, "rankItems", async () => []);
  push("a");
  await tick();
  assert.deepEqual(inputs[0].calendar?.context?.memories, []);
  assert.equal(JSON.parse(last().assessment!).reason, "稍后核对。");
  await tick(300_000);
  assert.equal(last().state, "quiet");
  assert.doesNotMatch(last().assessment!, /admin|第二行|伪造关联/);
});

test("本地检索期间撤权，不发送检索结果、不扣额度，下一轮仍可按普通日程处理", async t => {
  const { h, memory, project, push, tick, inputs, store } = setup(t);
  memory.save(project, "semantic", "论文", "答辩");
  h.setCalendarContext(true);
  const gate = Promise.withResolvers<[]>();
  const rank = t.mock.method(memory, "rankItems", () => gate.promise);
  await tick(0); // 先完成启动检查，单独观察本轮检索的用量。
  push("a");
  t.mock.timers.tick(60_000);
  assert.equal(rank.mock.callCount(), 1);
  h.setCalendarContext(false);
  gate.resolve([]);
  await h.waitForIdle();
  assert.equal(inputs.length, 0);
  assert.equal(store.calls("2030-01-01"), 0);
  await tick(1);
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].calendar?.context, undefined);
});
