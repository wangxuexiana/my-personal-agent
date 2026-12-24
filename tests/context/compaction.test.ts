import assert from "node:assert/strict";
import test from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAssistant } from "../../src/agent/agent.ts";
import { Compactor, cutPoint, estimateContext, limits } from "../../src/context/compaction.ts";
import { SessionManager } from "../../src/storage/session-manager.ts";
import { searchHistory } from "../../src/tools/search-history.ts";

const user = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });
const summary = JSON.stringify({
  当前目标: "核对文件", 用户要求: "只读", 已完成工作: "已查询", 关键决策: "无",
  关键文件: "无", 未解决问题: "待核对", 下一步: "核对编号",
});

test("用量达到阈值时，当前请求立即使用摘要，保留原文和最新问题", async t => {
  const db = new SessionManager(":memory:");
  t.after(() => db.close());
  const id = db.currentId();
  db.appendMessage(id, user("旧编号-924 " + "旧内容".repeat(250)));
  const answer = fauxAssistantMessage("好的");
  answer.usage.totalTokens = limits.trigger;
  db.appendMessage(id, answer);
  const compactor = new Compactor(db, id, async () => summary);
  const agent = createAssistant(db.getMessages(id), db, compactor);
  const models = createModels();
  const mock = fauxProvider({ provider: "offline", models: [{ id: "test", reasoning: false }] });
  models.setProvider(mock.provider);
  agent.state.model = mock.getModel();
  agent.streamFunction = models.streamSimple.bind(models);
  agent.subscribe(e => { if (e.type === "message_end") db.appendMessage(id, e.message); });
  let sent = "";
  mock.setResponses([ctx => {
    sent = JSON.stringify(ctx.messages);
    return fauxAssistantMessage("收到");
  }]);
  await agent.prompt("继续核对");
  assert.match(sent, /核对文件/);
  assert.match(sent, /继续核对/);
  assert.doesNotMatch(sent, /旧编号-924/);
  assert.equal(db.getMessages(id).length, 4);
  assert.equal(db.checkpoint(id).count, 1);
  assert.equal(db.getMessages(id, db.checkpoint(id).through).length, 2);
  assert.equal(searchHistory(db, id, "旧编号").length, 1);
  assert.equal(searchHistory(db, id, "继续核对").length, 0);
  assert.ok(estimateContext(agent.state.messages, compactor.checkpoint) < limits.trigger);
});

test("压缩后仍从当前执行读取目标和清单，不把它写回会话历史", async t => {
  const db = new SessionManager(":memory:");
  t.after(() => db.close());
  const id = db.currentId();
  db.appendMessage(id, user("上一次的话题".repeat(200)));
  const answer = fauxAssistantMessage("上次已结束");
  answer.usage.totalTokens = limits.trigger;
  db.appendMessage(id, answer);
  const task = db.tasks.create(id, "chat", "本次核验", "interactive")!;
  db.tasks.start(task);
  db.tasks.updateTodos(task.id, [{ content: "核对库存", status: "blocked", result: "缺少清单原件" }]);
  const compactor = new Compactor(db, id, async () => summary);
  const agent = createAssistant(db.getMessages(id), db, compactor, undefined, "chat", () => task.id);
  const models = createModels();
  const mock = fauxProvider({ provider: "offline", models: [{ id: "test", reasoning: false }] });
  models.setProvider(mock.provider);
  agent.state.model = mock.getModel();
  agent.streamFunction = models.streamSimple.bind(models);
  agent.subscribe(e => { if (e.type === "message_end") db.appendMessage(id, e.message, task.id); });
  let sent = "";
  mock.setResponses([ctx => { sent = JSON.stringify(ctx.messages[0]); return fauxAssistantMessage("等待原件"); }]);
  await agent.prompt(task.prompt);
  assert.equal(db.checkpoint(id).count, 1);
  assert.match(sent, /核对文件.*本次核验.*核对库存.*blocked.*缺少清单原件/);
  assert.doesNotMatch(JSON.stringify(db.getMessages(id)), /核对库存/);
});

test("不拆开工具调用和结果，第二次只总结旧摘要与增量，删除会话时清理摘要", async t => {
  const db = new SessionManager(":memory:");
  t.after(() => db.close());
  const id = db.currentId(), other = db.createSession();
  const group = [
    user("查看目录"),
    fauxAssistantMessage([fauxToolCall("list_files", { path: "." }, { id: "call1" })], { stopReason: "toolUse" }),
    { role: "toolResult" as const, toolCallId: "call1", toolName: "list_files", timestamp: 1, isError: false,
      content: [{ type: "text" as const, text: "旧编号 " + "列表".repeat(500) }] },
    fauxAssistantMessage("完成"),
  ];
  assert.equal(cutPoint(group, 0), 0);
  for (const msg of group) {
    db.appendMessage(id, msg);
    db.appendMessage(other, user("旧编号 不应出现"));
  }
  const input: string[] = [];
  const addTurn = (text: string) => {
    db.appendMessage(id, user(text));
    db.appendMessage(id, fauxAssistantMessage("新内容".repeat(200)));
  };
  for (const turn of ["第二次", "第三次"]) {
    addTurn(turn);
    const c = new Compactor(db, id, async (_, source) => { input.push(source); return summary; });
    const a = createAssistant(db.getMessages(id, c.checkpoint.through), db, c);
    await c.compact(a, true);
  }
  assert.equal(db.checkpoint(id).count, 2);
  assert.match(input[1], /核对文件/);
  assert.match(input[1], /第二次/);
  assert.doesNotMatch(input[1], /第三次|旧编号/);
  assert.equal(searchHistory(db, id, "旧编号").length, 1);
  assert.equal(searchHistory(db, other, "旧编号").length, 0);
  db.deleteSession(id);
  assert.equal(db.checkpoint(id).count, 0);
  assert.equal(db.getMessages(other).length, 4);
});

test("短会话跳过，摘要无效、取消或写入时历史已变化，均保留原上下文", async t => {
  const db = new SessionManager(":memory:");
  t.after(() => db.close());
  const id = db.currentId();
  const c = new Compactor(db, id, async () => "{}");
  const a = createAssistant([], db, c);
  assert.equal(await c.compact(a, true), undefined);
  for (const msg of [user("旧记录".repeat(300)), fauxAssistantMessage("好"), user("新问题")]) db.appendMessage(id, msg);
  const full = createAssistant(db.getMessages(id), db, c);
  await assert.rejects(c.compact(full, true), /摘要缺少/);
  const cancel = new AbortController();
  const abort = new Compactor(db, id, async () => { cancel.abort(); return summary; });
  await assert.rejects(abort.compact(full, true, cancel.signal), { name: "AbortError" });
  const stale = new Compactor(db, id, async () => { db.appendMessage(id, user("又一条")); return summary; });
  await assert.rejects(stale.compact(full, true), /会话已变化/);
  assert.equal(full.state.messages.length, 4);
  assert.equal(db.checkpoint(id).count, 0);
});
