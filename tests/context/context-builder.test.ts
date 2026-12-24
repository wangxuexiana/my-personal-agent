import assert from "node:assert/strict";
import test from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { createContextBuilder } from "../../src/context/context-builder.ts";
import { createRuntime } from "../../src/app/runtime.ts";
import { SessionManager } from "../../src/storage/session-manager.ts";

test("插件按注册顺序提供本轮信息，不修改系统消息、工具定义或聊天历史", async t => {
  const store = new SessionManager(":memory:");
  t.after(() => store.close());
  store.memory.skills.save("学习", "走读", "技能正文只在调用工具时读取");
  store.memory.skills.save("其他", "其他技能", "不应出现");
  let hint: string | undefined = "举个实际例子";
  const builder = createContextBuilder({ store, project: "学习", mode: "chat" }, [
    async ({ history }) => "本轮消息数 " + history.length,
    () => hint,
  ]);
  const system = { role: "system" as const, content: builder.systemPrompt, toolsAdded: [], timestamp: 1 };
  const user = { role: "user" as const, content: "b", timestamp: 2 };
  const first = await builder.build([system, user]);
  const header = first[0];
  assert.ok(header.role === "system" && typeof header.content === "string");
  assert.match(header.content, /当前北京时间.*\n当前记忆项目："学习".*\n当前项目的全部技能名称：\["走读"\].*\n本轮消息数 1\n举个实际例子$/);
  assert.doesNotMatch(header.content, /技能正文|其他技能|当前执行记录|本会话的历史摘要/);
  assert.equal(header.toolsAdded, system.toolsAdded);
  assert.equal(first[1], user);
  assert.equal(system.content, builder.systemPrompt);
  assert.doesNotMatch(system.content, /本轮消息数/);
  hint = undefined;
  const second = await builder.build(first);
  const next = second[0];
  assert.ok(next.role === "system" && typeof next.content === "string");
  assert.doesNotMatch(next.content, /举个实际例子/);
  assert.equal(next.content.split("本轮消息数").length, 2);
});

test("通过 Runtime 注册的插件能区分前台和后台，并跟随项目切换", async t => {
  const models = createModels();
  const mock = fauxProvider({ provider: "offline", models: [{ id: "test", reasoning: false }] });
  models.setProvider(mock.provider);
  const runtime = createRuntime(":memory:", {
    connection: { model: mock.getModel(), streamFn: models.streamSimple.bind(models) },
    contextProviders: [({ mode, project }) => mode === "chat" ? "教学提示-" + project : undefined],
  });
  t.after(() => runtime.close());
  const requests: string[] = [];
  mock.setResponses([1, 2, 3].map(() => ctx => {
    requests.push(JSON.stringify(ctx.messages[0]));
    return fauxAssistantMessage("好");
  }));
  runtime.send("讲解代码");
  await runtime.waitForIdle();
  assert.doesNotMatch(JSON.stringify(runtime.sessions.getMessages(runtime.current.id)), /教学提示/);
  const job = runtime.dispatch({ type: "schedule.triggered", source: "scheduler", taskId: "日程", content: "做个简报" });
  await runtime.waitForIdle(job.sessionId);
  runtime.switchProject("论文");
  runtime.send("继续");
  await runtime.waitForIdle();
  assert.match(requests[0], /教学提示-默认/);
  assert.match(requests[1], /独立的后台任务/);
  assert.doesNotMatch(requests[1], /教学提示/);
  assert.match(requests[2], /教学提示-论文/);
  assert.doesNotMatch(requests[2], /教学提示-默认/);
});

test("组装中途取消时不继续调用后续插件", async t => {
  const store = new SessionManager(":memory:");
  t.after(() => store.close());
  const cancel = new AbortController();
  let called = false;
  const builder = createContextBuilder({ mode: "chat", project: "默认", store }, [
    async ({ signal }) => {
      assert.equal(signal, cancel.signal);
      cancel.abort();
      return "不应发送";
    },
    () => { called = true; return "下一段"; },
  ]);
  await assert.rejects(builder.build([{ role: "system", content: builder.systemPrompt, timestamp: 1 }],
    cancel.signal), { name: "AbortError" });
  assert.equal(called, false);
});
