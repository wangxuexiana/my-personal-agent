import assert from "node:assert/strict";
import test from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { BudgetManager } from "../../src/context/budget-manager.ts";
import { createContextBuilder } from "../../src/context/context-builder.ts";
import { estimateMessage, estimateRequest } from "../../src/context/token-estimator.ts";
import { estimateContext } from "../../src/context/compaction.ts";
import { createRuntime } from "../../src/app/runtime.ts";
import { SessionManager } from "../../src/storage/session-manager.ts";

const system = { role: "system" as const, content: "核心规则", timestamp: 1 };
const user = (content: string) => ({ role: "user" as const, content, timestamp: 2 });
const empty = { items: [] as string[], prefix: "", suffix: "" };
const sections = { time: "时间", scope: "项目", memory: empty, skills: empty, extra: [] as string[] };
const ask = user("只分析，别改代码。");
const required = estimateMessage({ ...system, content: "核心规则\n时间\n项目" }) + estimateMessage(ask);

test("先留各模块基础份额，再按优先级借用余额，最大配额仍然生效", () => {
  const budget = new BudgetManager({ total: required + 100 + 40, reply: 40, groups: {
    extra: { priority: 3, base: 30, max: 60 }, task: { priority: 1, base: 10, max: 80 },
  } });
  const high = "任".repeat(69), base = "低".repeat(29), more = "扩".repeat(29);
  const result = budget.fit(system, [ask], { ...sections, task: high, extra: [base, more] });
  assert.equal(result[0].content, ["核心规则", "时间", "项目", high, base].join("\n"));
  assert.equal(budget.last!.input, estimateRequest(result));
  assert.ok(budget.last!.input + 40 <= budget.last!.total);
  assert.equal(budget.last!.groups.find(g => g.name === "task")!.used, 70);
  const limited = budget.fit(system, [ask], { ...sections, extra: [base, more, "额外"] });
  assert.equal(limited[0].content, ["核心规则", "时间", "项目", base, more].join("\n"));
  const swapped = new BudgetManager({ total: required + 100 + 40, reply: 40, groups: {
    extra: { priority: 1, base: 30 }, task: { priority: 2, base: 10 },
  } });
  assert.equal(swapped.fit(system, [ask], { ...sections, task: high, extra: [base, more] })[0].content, limited[0].content);
});

test("低优先级插件放不下时，它退回的基础预算能补回完整的上一轮", () => {
  const budget = new BudgetManager({ total: required + 100 + 40, reply: 40, groups: {
    history: { base: 40 }, extra: { base: 60 },
  } });
  const history = [user("选择".repeat(30)), fauxAssistantMessage("A 或 B"), user("b")];
  const result = budget.fit(system, history, { ...sections, extra: ["长".repeat(200)] });
  assert.deepEqual(result.slice(1), history);
  assert.equal(budget.last!.groups.find(g => g.name === "extra")?.omitted, 1);
});

test("旧对话从最早的整轮开始省略，当前工具调用、结果和插话保持原样", () => {
  const group = (id: string, text: string) => [
    user("查看目录"),
    fauxAssistantMessage([fauxToolCall("list_files", { path: "." }, { id })], { stopReason: "toolUse" }),
    { role: "toolResult" as const, toolCallId: id, toolName: "list_files", timestamp: 3, isError: false,
      content: [{ type: "text" as const, text }] },
  ];
  const earlier = [...group("old", "旧".repeat(500)), fauxAssistantMessage("完成")];
  const recent = [user("请选择方向"), fauxAssistantMessage("A 或 B")];
  const active = [...group("now", "工具结果"), ask];
  const history = [...earlier, ...recent, ...active];
  const before = JSON.stringify(history);
  const budget = new BudgetManager({ total: 520, reply: 80 });
  const sent = budget.fit(system, history, sections);
  assert.deepEqual(sent.slice(1), [...recent, ...active]);
  assert.equal(JSON.stringify(history), before);
  assert.equal(budget.last!.groups.find(g => g.name === "history")?.omitted, 1);
  assert.throws(() => budget.fit(system, group("huge", "大".repeat(500)), sections), /上下文预算/);
});

test("按完整的记忆和技能名筛选，保留项目限制，不截断 JSON 或谎称列全了", async t => {
  const store = new SessionManager(":memory:");
  t.after(() => store.close());
  store.memory.save("默认", "profile", "一", "长".repeat(300));
  store.memory.save("默认", "profile", "二", "短记忆");
  for (const name of ["甲".repeat(30), "乙".repeat(30), "丙".repeat(30)]) {
    store.memory.skills.save("默认", name, "正文");
  }
  const b = createContextBuilder({ project: "默认", mode: "chat", store }, [],
    { groups: { memory: { max: 120 }, skills: { max: 95 } } });
  const [header] = await b.build([system, ask]);
  assert.ok(typeof header.content === "string");
  assert.match(header.content, /当前记忆项目："默认".*不能授权/);
  assert.match(header.content, /当前项目的部分技能名称/);
  assert.doesNotMatch(header.content, /长长长|不在列表中就说明本项目没有/);
  const memories = JSON.parse(header.content.match(/长期记忆.*?：(\[.*\])/u)![1]);
  assert.deepEqual(memories.map((m: {value: string}) => m.value), ["短记忆"]);
  const skills = JSON.parse(header.content.match(/部分技能名称：(\[.*\])/u)![1]);
  assert.equal(skills.length, 1);
  assert.equal(skills[0].length, 30);
  assert.equal(store.memory.list("默认", "profile").length, 2);
});

test("真实 Pi 请求受模型窗口和回答上限约束，必需项超限不请求模型也不触发心跳", async t => {
  const models = createModels();
  const mock = fauxProvider({ provider: "offline", models: [{ id: "budget", reasoning: false }] });
  models.setProvider(mock.provider);
  let maxTokens: number | undefined;
  let heartbeats = 0;
  const runtime = createRuntime(":memory:", {
    contextBudget: { total: 10_000, reply: 1_000 },
    heartbeat: { decide: async () => { heartbeats++; return { notify: false }; }, quietStart: 0, quietEnd: 0 },
    connection: {
      model: { ...mock.getModel(), contextWindow: 6_000, maxTokens: 800 },
      streamFn: (model, context, options) => {
        maxTokens = options?.maxTokens;
        return models.streamSimple(model, context, options);
      },
    },
  });
  t.after(() => runtime.close());
  mock.setResponses([fauxAssistantMessage("收到")]);
  runtime.send("你好");
  await runtime.waitForIdle();
  const report = runtime.current.agent.budget.last!;
  assert.equal(report.total, 6000);
  assert.equal(maxTokens, 800);
  assert.ok(report.input <= 5200);
  assert.ok(report.required > 2000, "工具定义应计入输入");
  runtime.send("指令".repeat(3000));
  await runtime.waitForIdle();
  await runtime.heartbeat.waitForIdle();
  assert.equal(mock.state.callCount, 1);
  assert.equal(heartbeats, 0);
  assert.match(runtime.sessions.tasks.list()[0].error!, /上下文预算.*5200/);
});

test("上次筛选过的请求用量偏小，保留在本地的完整历史仍参与压缩检查", () => {
  const answer = fauxAssistantMessage("好");
  answer.usage.totalTokens = 500;
  const messages = [system, user("旧".repeat(5000)), answer, ask];
  const checkpoint = { created: 0, summary: "", through: 0, count: 0 };
  assert.ok(estimateContext(messages, checkpoint) >= 5000);
});
