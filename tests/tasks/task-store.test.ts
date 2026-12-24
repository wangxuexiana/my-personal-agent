import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, unlinkSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { createRuntime } from "../../src/app/runtime.ts";
import { SessionManager } from "../../src/storage/session-manager.ts";
import { SCAN_MS } from "../../src/tasks/schedules.ts";

function tempFile(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "agent-runs-"));
  const db = join(dir, "test.db");
  t.after(() => { unlinkSync(db); rmdirSync(dir); });
  return db;
}

function offline() {
  const models = createModels();
  const mock = fauxProvider({ provider: "offline", models: [{ id: "test", reasoning: false }] });
  models.setProvider(mock.provider);
  return { mock, connection: { model: mock.getModel(), streamFn: models.streamSimple.bind(models) } };
}

const manual = (taskId: string, content: string) =>
  ({ type: "schedule.triggered", source: "scheduler", taskId, content } as const);

test("清单整批保存，错误不覆盖原进度，结束后禁止再改，删除会话连带清理", t => {
  const db = new SessionManager(":memory:");
  t.after(() => db.close());
  const task = db.tasks.create(db.currentId(), "chat", "核对", "interactive")!;
  const { id } = task;
  db.tasks.start(task);
  const original = db.tasks.updateTodos(id, [
    { content: "核对数量", status: "completed", result: "6 项" },
    { content: "查看内容", status: "blocked", result: "没有权限" },
    { content: "统计", status: "in_progress" },
    { content: "汇报", status: "pending" },
  ]);
  assert.deepEqual(original.map(x => x.status), ["completed", "blocked", "in_progress", "pending"]);
  assert.throws(() => db.tasks.updateTodos(id, []), /非空/);
  assert.throws(() => db.tasks.updateTodos(id, [original[0], {content:"  ", status:"pending"}]), /第 2 步/);
  assert.deepEqual(db.tasks.getTodos(id), original);
  db.tasks.finish(id, "completed");
  assert.throws(() => db.tasks.updateTodos(id, original), /正在执行/);
  db.deleteSession(task.session_id);
  assert.deepEqual(db.tasks.getTodos(id), []);
});

test("一个会话多次执行各有记录，插话不另开任务，模型失败和用户中断分别记录，删会话一起清理", async t => {
  const { mock, connection } = offline();
  const r = createRuntime(":memory:", { connection });
  t.after(() => r.close());
  const store = r.sessions.tasks;
  mock.setResponses([
    () => { r.steer("只看第一章"); return fauxAssistantMessage("初稿"); },
    fauxAssistantMessage("第一章"),
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "模拟异常" }),
    () => { r.interrupt(); return fauxAssistantMessage("被停止"); },
  ]);
  r.send("总结");
  r.send("第二问");
  r.send("第三问");
  assert.deepEqual(store.list().map(x => x.status), ["pending", "pending", "running"]);
  await r.waitForIdle();
  const [a,b,c] = store.list().reverse();
  assert.deepEqual([a.status,b.status,c.status], ["completed","failed","cancelled"]);
  assert.deepEqual([a.prompt,b.prompt,c.prompt], ["总结","第二问","第三问"]);
  assert.match(b.error!, /模拟异常/);
  const ids = r.sessions.messageIds(r.current.id, 0);
  assert.deepEqual([a.checkpoint,b.checkpoint,c.checkpoint], [ids[3],ids[5],ids[7]]);
  await r.deleteSession(r.current.id);
  assert.equal(store.list().length, 0);
});

test("独立进程在请求中直接退出，重启只运行排队任务，保留中断记录和已完成的消息", async t => {
  const db = tempFile(t);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { createRuntime } from "../../src/app/runtime.ts";
    import { createModels, fauxProvider } from "@earendil-works/pi-ai";
    const models = createModels();
    const mock = fauxProvider({ provider: "offline", models: [{ id: "test", reasoning: false }] });
    models.setProvider(mock.provider);
    const connection = { model: mock.getModel(), streamFn: models.streamSimple.bind(models) };
    mock.setResponses([() => process.exit(73)]);
    const r = createRuntime(process.argv[1], { connection, backgroundConcurrency: 1 });
    for (const taskId of ["a", "b"]) {
      r.dispatch({ type: "schedule.triggered", source: "scheduler", taskId, content: "任务" + taskId });
    }
  `, db], { cwd: import.meta.dirname, encoding: "utf8", windowsHide: true, timeout: 10000 });
  assert.equal(child.status, 73, child.stderr);
  const before = new SessionManager(db);
  const [a,b] = before.tasks.list().reverse();
  before.close();
  assert.equal(a.status, "running");
  assert.ok(a.checkpoint);
  assert.equal(b.status, "pending");
  const { mock, connection } = offline();
  let sent = "";
  mock.setResponses([ctx => { sent = JSON.stringify(ctx.messages); return fauxAssistantMessage("补完B"); }]);
  const r = createRuntime(db, { connection });
  try {
    await r.waitForIdle(b.session_id);
    assert.equal(mock.state.callCount, 1);
    assert.match(sent, /任务b/);
    assert.doesNotMatch(sent, /任务a/);
    assert.equal(r.sessions.tasks.get(a.id).status, "interrupted");
    assert.equal(r.sessions.tasks.get(a.id).checkpoint, a.checkpoint);
    assert.equal(r.sessions.tasks.get(b.id).status, "completed");
    assert.equal(r.sessions.tasks.list().length, 2);
  } finally { await r.close(); }
  const again = createRuntime(db, { connection });
  try {
    assert.equal(again.taskSessions().filter(s => s.busy).length, 0);
    assert.equal(mock.state.callCount, 1);
  } finally { await again.close(); }
});

test("第二个 Runtime 不抢活跃实例的任务，正常退出后按优先级恢复未开始任务", async t => {
  const db = tempFile(t);
  const { mock, connection } = offline();
  const entered = Promise.withResolvers<void>();
  mock.setResponses([async (_, options) => {
    entered.resolve();
    await new Promise<void>(resolve => options!.signal!.addEventListener("abort", () => resolve(), { once:true }));
    return fauxAssistantMessage("已取消");
  }]);
  const r = createRuntime(db, { connection, backgroundConcurrency: 1 });
  r.dispatch(manual("first", "占用位置"));
  const low = r.dispatch(manual("low", "低优先"));
  const high = r.dispatch({ ...manual("normal", "普通优先"), priority: "normal" });
  await entered.promise;
  const second = createRuntime(db, { connection });
  assert.deepEqual(second.sessions.tasks.list().map(t => t.status), ["pending","pending","running"]);
  await second.close();
  await r.close();
  const sent: string[] = [];
  mock.setResponses([1,2].map(() => ctx => { sent.push(JSON.stringify(ctx.messages.at(-1))); return fauxAssistantMessage("完成"); }));
  const next = createRuntime(db, { connection, backgroundConcurrency: 1 });
  try {
    await Promise.all([next.waitForIdle(low.sessionId), next.waitForIdle(high.sessionId)]);
    assert.match(sent[0], /普通优先/);
    assert.match(sent[1], /低优先/);
    assert.deepEqual(next.sessions.tasks.list().map(t => t.status), ["completed","completed","cancelled"]);
  } finally { await next.close(); }
});

test("一个计划产生多次执行记录，计划修改后旧记录取消，过期版本不能再次入队", async t => {
  t.mock.timers.enable({ apis:["Date","setInterval"], now: Date.parse("2030-01-01T07:59:55+08:00") });
  const { mock, connection } = offline();
  const r = createRuntime(":memory:", { connection });
  t.after(() => r.close());
  const { schedules, tasks } = r.sessions;
  const plan = schedules.create({name:"简报", prompt:"日报", cron:"* * * * *"});
  mock.setResponses([fauxAssistantMessage("第一期"),fauxAssistantMessage("第二期")]);
  t.mock.timers.tick(SCAN_MS);
  const first = tasks.list()[0];
  await r.waitForIdle(first.session_id);
  assert.equal(tasks.create(first.session_id, "schedule", plan.prompt, "low", plan), undefined);
  t.mock.timers.tick(60_000);
  await r.waitForIdle(first.session_id);
  const rows = tasks.list();
  assert.deepEqual(rows.map(t => t.schedule_id), [plan.id,plan.id]);
  assert.deepEqual(rows.map(t => t.status), ["completed","completed"]);
  const current = schedules.get(plan.id);
  const queued = tasks.create(first.session_id, "schedule", plan.prompt, "low", current)!;
  schedules.pause(plan.id,true);
  assert.equal(tasks.start(queued), undefined);
  assert.equal(tasks.get(queued.id).status, "cancelled");
  assert.equal(schedules.get(plan.id).lastRunAt, current.lastRunAt);
});
