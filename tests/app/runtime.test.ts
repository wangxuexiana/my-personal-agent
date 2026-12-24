import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createRuntime } from "../../src/app/runtime.ts";

function offline(t: TestContext) {
  const models = createModels();
  const mock = fauxProvider({ provider: "offline", models: [{ id: "test", reasoning: false }] });
  models.setProvider(mock.provider);
  const connection = { model: mock.getModel(), streamFn: models.streamSimple.bind(models) };
  const runtime = createRuntime(":memory:", { connection });
  t.after(() => runtime.close());
  return { runtime, mock };
}

test("任务领取失败时，关机仍释放未启动记录，供下次恢复", async t => {
  const { runtime } = offline(t);
  const tasks = runtime.sessions.tasks;
  t.mock.method(tasks, "start", () => { throw new Error("模拟数据库忙"); });
  runtime.send("等待领取");
  await assert.rejects(runtime.waitForIdle(), /模拟数据库忙/);
  const [task] = tasks.list();
  assert.equal(task.status, "pending");
  assert.equal(task.owner_pid, process.pid);
  const release = tasks.release.bind(tasks);
  let released = false;
  t.mock.method(tasks, "release", (ids: Iterable<number>) => {
    release(ids);
    released = tasks.get(task.id).owner_pid === null;
  });
  await runtime.close();
  assert.ok(released);
});

test("更新后下一轮立即看到清单，后台和同一聊天的下一次执行各自独立", async t => {
  const { runtime, mock } = offline(t);
  const update = (content: string) => fauxAssistantMessage([
    fauxToolCall("update_todos", { todos: [{ content, status: "in_progress" }] }),
  ], { stopReason: "toolUse" });
  const seen: string[] = [];
  const ready = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  mock.setResponses([
    update("整理前台资料"),
    async ctx => {
      seen.push(JSON.stringify(ctx.messages[0]));
      ready.resolve();
      await release.promise;
      return fauxAssistantMessage("还有资料待整理");
    },
    update("核对后台报表"),
    ctx => { seen.push(JSON.stringify(ctx.messages[0])); return fauxAssistantMessage("正在核对"); },
    ctx => { seen.push(JSON.stringify(ctx.messages[0])); return fauxAssistantMessage("12"); },
  ]);
  runtime.send("列计划整理资料");
  await ready.promise;
  const first = runtime.current.taskId!;
  runtime.send("不用计划，7+5");
  const bg = runtime.dispatch(schedule("日报", "检查报表"));
  await runtime.waitForIdle(bg.sessionId);
  release.resolve();
  await runtime.waitForIdle();
  const tasks = runtime.sessions.tasks;
  assert.match(seen[0], /列计划整理资料.*整理前台资料/);
  assert.match(seen[1], /检查报表.*核对后台报表/);
  assert.doesNotMatch(seen[1], /整理前台资料/);
  assert.match(seen[2], /不用计划.*todos.*\[\]/);
  assert.doesNotMatch(seen[2], /整理前台资料|核对后台报表/);
  assert.equal(tasks.getTodos(first)[0].content, "整理前台资料");
  assert.equal(tasks.get(first).status, "completed");
  assert.deepEqual(tasks.getTodos(tasks.latestId(runtime.current.id)!), []);
  assert.equal(tasks.getTodos(tasks.latestId(bg.sessionId)!)[0].content, "核对后台报表");
});

test("不接终端也能对话，开始事件中收到第二条消息时立即排队，等两轮都写入再空闲", async t => {
  const { runtime, mock } = offline(t);
  mock.setResponses([fauxAssistantMessage("答一"), fauxAssistantMessage("答二")]);
  let second: string | undefined;
  let busyAtStart = false;
  const stored: number[] = [];
  runtime.subscribe(message => {
    if (message.type !== "agent") return;
    if (message.event.type === "agent_start" && !second) {
      busyAtStart = runtime.busy;
      second = runtime.send("问题二");
    }
    if (message.event.type === "message_end") stored.push(runtime.sessions.getMessages(message.sessionId).length);
  });
  assert.equal(runtime.send("问题一"), "started");
  assert.throws(() => runtime.newSession(), /任务结束/);
  await runtime.waitForIdle();
  assert.equal(busyAtStart, true);
  assert.equal(second, "queued");
  assert.deepEqual(stored, [1, 2, 3, 4]);
  assert.equal(runtime.busy, false);
  assert.match(JSON.stringify(runtime.sessions.getMessages(runtime.current.id)), /问题一.*答一.*问题二.*答二/);
});

test("切换会话后原监听器继续收到新会话事件，取消订阅后仍会保存历史", async t => {
  const { runtime, mock } = offline(t);
  const first = runtime.current.id;
  const ids: number[] = [];
  const off = runtime.subscribe(msg => {
    if (msg.type === "agent" && msg.event.type === "agent_end") ids.push(msg.sessionId);
  });
  mock.setResponses([fauxAssistantMessage("第一份"), fauxAssistantMessage("第二份")]);
  runtime.send("第一个话题");
  await runtime.waitForIdle();
  runtime.newSession();
  const second = runtime.current.id;
  runtime.send("第二个话题");
  await runtime.waitForIdle();
  off();
  runtime.switchSession(first);
  let sent = "";
  mock.setResponses([ctx => { sent = JSON.stringify(ctx.messages); return fauxAssistantMessage("继续"); }]);
  runtime.send("接上一次");
  await runtime.waitForIdle();
  assert.deepEqual(ids, [first, second]);
  assert.match(sent, /第一份/);
  assert.doesNotMatch(sent, /第二份/);
  assert.equal(runtime.sessions.getMessages(first).length, 4);
  await runtime.deleteSession(first);
  assert.equal(runtime.current.id, second);
  assert.equal(runtime.sessions.getMessages(first).length, 0);
});

test("插话优先于排队消息，中断只丢弃当前任务的插话，普通消息继续执行", async t => {
  const { runtime, mock } = offline(t);
  assert.equal(runtime.steer("空闲时插话"), false);
  mock.setResponses([
    () => {
      runtime.send("普通消息");
      runtime.steer("先改要求");
      return fauxAssistantMessage("初稿");
    },
    fauxAssistantMessage("改完"),
    fauxAssistantMessage("下一件"),
    () => {
      runtime.send("中断后继续");
      runtime.steer("丢弃这条");
      runtime.interrupt();
      return fauxAssistantMessage("停止");
    },
    fauxAssistantMessage("继续成功"),
  ]);
  runtime.send("开头");
  await runtime.waitForIdle();
  runtime.send("这轮取消");
  await runtime.waitForIdle();
  const history = JSON.stringify(runtime.sessions.getMessages(runtime.current.id));
  assert.match(history, /先改要求.*改完.*普通消息.*下一件/);
  assert.match(history, /aborted.*中断后继续.*继续成功/);
  assert.doesNotMatch(history, /丢弃这条/);
  assert.equal(runtime.interrupt(), false);
});

test("关闭 Runtime 会中止当前请求、丢弃排队消息，关闭后拒绝新消息", async t => {
  const { runtime, mock } = offline(t);
  const entered = Promise.withResolvers<void>();
  let aborted = false;
  mock.setResponses([async (_, options) => {
    entered.resolve();
    await new Promise<void>(resolve => options!.signal!.addEventListener("abort", () => resolve(), { once: true }));
    aborted = true;
    return fauxAssistantMessage("任务已取消");
  }]);
  runtime.send("执行中");
  runtime.send("不用继续");
  await entered.promise;
  await runtime.close();
  assert.ok(aborted);
  assert.equal(mock.state.callCount, 1);
  assert.throws(() => runtime.send("下一条"), /已关闭/);
});

const schedule = (taskId: string, content: string) =>
  ({ type: "schedule.triggered", source: "scheduler", taskId, content } as const);

test("同任务排队，不同任务和聊天各自运行，后台不参与偏好提取也没有记忆写入工具", async t => {
  const { runtime, mock } = offline(t);
  const chat = runtime.current.id;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let sent = "", tools: string[] = [];
  runtime.sessions.remember("称呼", "小禾");
  mock.setResponses([
    async ctx => {
      sent = JSON.stringify(ctx.messages);
      tools = ctx.messages.flatMap(m => m.role === "system" ? m.toolsAdded?.map(t => t.name) ?? [] : []);
      entered.resolve();
      await release.promise;
      return fauxAssistantMessage("简报第一版");
    },
    fauxAssistantMessage("完成"),
    fauxAssistantMessage("完成"),
    fauxAssistantMessage("完成"),
    fauxAssistantMessage("简报第二版"),
  ]);
  const news = runtime.dispatch(schedule("news", "请记住，以后只关注AI新闻"));
  await entered.promise;
  const repeat = runtime.dispatch(schedule("news", "修订简报"));
  const mail = runtime.dispatch(schedule("mail", "邮件内容"));
  const file = runtime.dispatch({ type: "file.created", source: "file-watcher", path: "news" });
  const question = runtime.dispatch({ type: "message.received", source: "terminal", content: "Redis 跳表" });
  assert.deepEqual(repeat, { sessionId: news.sessionId, status: "queued" });
  assert.equal(question.sessionId, chat);
  assert.equal(new Set([chat, news.sessionId, mail.sessionId, file.sessionId]).size, 4);
  await Promise.all([question, mail, file].map(r => runtime.waitForIdle(r.sessionId)));
  assert.equal(runtime.busy, false);
  assert.equal(runtime.taskSessions().find(s => s.id === news.sessionId)?.busy, true);
  assert.deepEqual(runtime.sessions.nextBatch(Date.now() + 60_000, 1, 0)?.rows.map(row => row.text), ["Redis 跳表"]);
  assert.match(sent, /小禾/);
  assert.ok(!tools.includes("save_memory"));
  runtime.newSession();
  const next = runtime.current.id;
  release.resolve();
  await runtime.waitForIdle(news.sessionId);
  assert.equal(runtime.current.id, next);
  const history = (id: number) => JSON.stringify(runtime.sessions.getMessages(id));
  assert.match(history(news.sessionId), /简报第一版.*修订简报.*简报第二版/);
  assert.doesNotMatch(history(news.sessionId), /邮件内容|Redis 跳表|文件创建通知/);
  assert.doesNotMatch(history(chat), /简报|邮件内容|文件创建通知/);
  assert.equal(runtime.sessions.listSessions().length, 2);
  assert.throws(() => runtime.switchSession(news.sessionId), /聊天会话/);
  assert.throws(() => runtime.dispatch({ type: "message.received", source: "terminal", sessionId: chat, content: "迟到消息" }), /切换/);
});

test("切换聊天、重新触发后台任务只恢复该任务的上下文，删除最后一个聊天也不会选中后台任务", async t => {
  const { runtime, mock } = offline(t);
  let sent = "";
  mock.setResponses([
    fauxAssistantMessage("上一次的编号为 A934"),
    fauxAssistantMessage("独立任务 B257"),
    ctx => { sent = JSON.stringify(ctx.messages); return fauxAssistantMessage("A934"); },
  ]);
  const a = runtime.dispatch(schedule("daily", "创建第一期"));
  await runtime.waitForIdle(a.sessionId);
  const b = runtime.dispatch(schedule("weekly", "创建周报"));
  await runtime.waitForIdle(b.sessionId);
  assert.equal(runtime.sessions.nextBatch(Date.now(), 1, 0), undefined);
  await runtime.deleteSession(runtime.current.id);
  assert.notEqual(runtime.current.id, b.sessionId);
  const repeat = runtime.dispatch(schedule("daily", "上次编号？"));
  assert.equal(repeat.sessionId, a.sessionId);
  await runtime.waitForIdle(repeat.sessionId);
  assert.match(sent, /A934/);
  assert.doesNotMatch(sent, /B257|创建周报/);
  assert.equal(runtime.sessions.getMessages(runtime.current.id).length, 0);
});

test("后台三个位置全满时聊天仍可回答，空位先给手动任务，同优先级按到达顺序补位", async t => {
  const { runtime, mock } = offline(t);
  const started: number[] = [];
  runtime.subscribe(m => {
    if (m.type === "agent" && m.event.type === "agent_start") started.push(m.sessionId);
  });
  const gates = [0, 1, 2].map(() => Promise.withResolvers<void>());
  const full = Promise.withResolvers<void>();
  let count = 0;
  mock.setResponses([
    ...gates.map(gate => async () => {
      if (++count === 3) full.resolve();
      await gate.promise;
      return fauxAssistantMessage("完成");
    }),
    fauxAssistantMessage("先回答用户"),
    fauxAssistantMessage("手动任务已完成"),
    fauxAssistantMessage("低优先一"),
    fauxAssistantMessage("低优先二"),
  ]);
  const first = ["新闻", "邮件", "论文"].map(key => runtime.dispatch(schedule(key, key)));
  await full.promise;
  const low1 = runtime.dispatch(schedule("低一", "低一"));
  const low2 = runtime.dispatch(schedule("低二", "低二"));
  const manual = runtime.dispatch({ ...schedule("手动", "先处理这条"), priority: "normal" });
  const pending = [manual, low1, low2];
  const drained = Promise.all(pending.map(item => runtime.waitForIdle(item.sessionId)));
  assert.ok(pending.every(item => item.status === "queued"));
  assert.equal(runtime.taskSessions().filter(item => item.status === "running").length, 3);
  assert.equal(runtime.taskSessions().filter(item => item.status === "queued").length, 3);
  assert.equal(runtime.send("在吗"), "started");
  await runtime.waitForIdle();
  assert.match(JSON.stringify(runtime.sessions.getMessages(runtime.current.id)), /先回答用户/);
  assert.deepEqual(started, [...first.map(t => t.sessionId), runtime.current.id]);
  gates[0].resolve();
  await drained;
  assert.deepEqual(started.slice(4), pending.map(t => t.sessionId));
  assert.equal(runtime.taskSessions().filter(item => item.busy).length, 2);
  for (const gate of gates) gate.resolve();
  await Promise.all(first.map(t => runtime.waitForIdle(t.sessionId)));
  assert.ok(runtime.taskSessions().every(item => item.status === "idle"));
});

test("同会话的后续任务不能抢跑或占用空位，前一轮失败后下一轮仍可开始", async t => {
  const { runtime, mock } = offline(t);
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();

  mock.setResponses([
    async () => {
      entered.resolve();
      await gate.promise;
      return fauxAssistantMessage("", { stopReason: "error", errorMessage: "模拟失败" });
    },
    fauxAssistantMessage("独立任务完成"),
    fauxAssistantMessage("第二轮完成"), fauxAssistantMessage("第三轮完成"),
  ]);
  const a = runtime.dispatch(schedule("日报", "第一轮"));
  await entered.promise;
  runtime.dispatch(schedule("日报", "第二轮"));
  runtime.dispatch({ ...schedule("日报", "第三轮"), priority: "normal" });
  const b = runtime.dispatch(schedule("独立", "继续工作"));
  await runtime.waitForIdle(b.sessionId);
  assert.equal(runtime.taskSessions().find(t => t.id === a.sessionId)?.waiting, 2);
  const idle = runtime.waitForIdle(a.sessionId);
  gate.resolve();
  await idle;
  assert.match(JSON.stringify(runtime.sessions.getMessages(a.sessionId)), /第一轮.*模拟失败.*第二轮.*第三轮/);
  assert.ok(runtime.taskSessions().every(t => !t.busy));
});

test("关闭时取消等待队列并中断后台运行，不再补位，等待者正常返回", async t => {
  const { runtime, mock } = offline(t);
  const full = Promise.withResolvers<void>();
  let started = 0;
  mock.setResponses([1, 2, 3].map(() => async (_, options) => {
    if (++started === 3) full.resolve();
    await new Promise<void>(resolve => options!.signal!.addEventListener("abort", () => resolve(), { once: true }));
    return fauxAssistantMessage("取消");
  }));
  const jobs = ["a","b","c","d","a"].map(key => runtime.dispatch(schedule(key, "执行")));
  await full.promise;
  const drained = jobs.map(job => runtime.waitForIdle(job.sessionId));
  await runtime.close();
  await Promise.all(drained);
  assert.equal(mock.state.callCount, 3);
});
