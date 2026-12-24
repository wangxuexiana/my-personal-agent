import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createRuntime } from "../../src/app/runtime.ts";
import { SessionManager } from "../../src/storage/session-manager.ts";
import { searchHistory } from "../../src/tools/search-history.ts";
import { compressionLimits } from "../../src/context/compaction.ts";

const user = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });
const location = "上海徐家汇附近，有什么吃的推荐的吗";
const followup = "请客，室友是广东人，预算人均80";
const summary = JSON.stringify({ 当前目标: "在徐家汇聚餐", 用户要求: "人均80元", 已完成工作: "无",
  关键决策: "无", 关键文件: "无", 未解决问题: "无", 下一步: "选餐厅" });

function offline(contextWindow = 64_000) {
  const models = createModels();
  const mock = fauxProvider({ provider: "offline", models: [{ id: "test", reasoning: false }] });
  models.setProvider(mock.provider);
  const connection = { model: { ...mock.getModel(), contextWindow }, streamFn: models.streamSimple.bind(models) };
  return { mock, connection };
}

test("旧版会话的换题标记不再遮住上海徐家汇，补充预算、换题和重开都能看到前文", async t => {
  const dir = mkdtempSync(join(tmpdir(), "agent-history-"));
  const path = join(dir, "sessions.db");
  const seed = new SessionManager(path);
  const id = seed.currentId();
  seed.appendMessage(id, user(location));
  seed.appendMessage(id, fauxAssistantMessage("口味、预算和用餐场景呢？"));
  seed.appendMessage(id, user(followup));
  seed.appendMessage(id, fauxAssistantMessage("你在哪个城市？"));
  const boundary = seed.messageIds(id, 0)[2];
  seed.appendMessage(seed.createSession(), user("隔壁会话的秘密"));
  seed.selectSession(id);
  seed.close();
  const legacy = new DatabaseSync(path);
  legacy.exec("CREATE TABLE current_topic (session_id INTEGER PRIMARY KEY, first_message_id INTEGER)");
  legacy.prepare("INSERT INTO current_topic VALUES (?,?)").run(id, boundary);
  legacy.close();

  const { connection, mock } = offline();
  const r = createRuntime(path, { connection, contextProviders: [({ history }) => "插件可见消息数=" + history.length] });
  t.after(async () => {
    await r.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const requests: string[] = [];
  const lookup = fauxAssistantMessage([fauxToolCall("search_history", { keyword: "徐家汇" }, { id: "find" })], { stopReason: "toolUse" });
  mock.setResponses(["好", "import csv", lookup, "找到了"].map(result => ctx => {
    requests.push(JSON.stringify(ctx.messages));
    return typeof result === "string" ? fauxAssistantMessage(result) : result;
  }));
  for (const text of ["请结合之前的条件推荐", "换个话题，Python 怎么读取 CSV？", "回到之前的餐厅，核对一下位置"]) {
    r.switchSession(id);
    r.send(text);
    await r.waitForIdle();
  }
  assert.equal(requests.length, 4);
  for (const sent of requests) {
    assert.match(sent, /上海徐家汇.*口味、预算.*室友是广东人，预算人均80/);
    assert.doesNotMatch(sent, /隔壁会话的秘密/);
  }
  assert.match(requests[0], /插件可见消息数=5/);
  assert.match(requests[3], /Python.*import csv.*toolCall.*search_history.*toolResult.*上海徐家汇/);
  assert.equal(r.sessions.checkpoint(id).count, 0);
});

test("正常对话直接携带上轮原文，无需另调分类或搜索模型", async t => {
  const { connection, mock } = offline();
  const r = createRuntime(":memory:", { connection });
  t.after(() => r.close());
  let sent = "";
  mock.setResponses([fauxAssistantMessage("是请客吗？预算多少？"), ctx => {
    sent = JSON.stringify(ctx.messages);
    return fauxAssistantMessage("好的");
  }]);
  for (const text of [location, followup]) {
    r.send(text);
    await r.waitForIdle();
  }
  assert.match(sent, /上海徐家汇.*是请客吗.*请客，室友是广东人，预算人均80/);
  assert.equal(mock.state.callCount, 2);
  assert.equal(r.current.agent.budget.last!.groups.find(g => g.name === "history")!.omitted, 0);
});

test("小窗口按实际请求提前滚动摘要，重开后只合并旧摘要和新增历史，原文可检索", async t => {
  assert.deepEqual(compressionLimits({ total: 64_000, reply: 8_000 }), { trigger: 48_000, keep: 16_000 });
  const { connection, mock } = offline(12_000);
  let provided = 0;
  const r = createRuntime(":memory:", { connection, contextProviders: [() => { provided++; return "附加".repeat(400); }] });
  t.after(() => r.close());
  const db = r.sessions, id = r.current.id;
  const inputs: string[] = [], replies: string[] = [];
  for (let round = 1; round <= 2; round++) {
    for (let i = 0; i < 6; i++) {
      db.appendMessage(id, user("批次" + round + "序号" + i));
      db.appendMessage(id, fauxAssistantMessage("原".repeat(1000)));
    }
    r.switchSession(id);
    mock.setResponses([ctx => {
      inputs.push(JSON.stringify(ctx.messages));
      return fauxAssistantMessage(summary);
    }, ctx => {
      replies.push(JSON.stringify(ctx.messages));
      return fauxAssistantMessage("完成");
    }]);
    r.send("换个话题，接着看第" + round + "批");
    await r.waitForIdle();
    const report = r.current.agent.budget.last!;
    assert.equal(db.checkpoint(id).count, round);
    assert.equal(report.total, 12_000);
    assert.ok(report.input + report.reply <= report.total);
    assert.equal(report.groups.find(g => g.name === "history")!.omitted, 0);
    assert.match(replies[round - 1], /历史摘要.*在徐家汇聚餐.*序号5.*换个话题/);
    assert.doesNotMatch(replies[round - 1], /序号0/);
  }
  assert.equal(provided, 2);
  assert.match(inputs[0], /批次1序号0/);
  assert.doesNotMatch(inputs[0], /批次1序号5/);
  assert.match(inputs[1], /在徐家汇聚餐.*批次1序号5.*批次2序号0/);
  assert.doesNotMatch(inputs[1], /批次1序号0|批次2序号5/);
  assert.equal(searchHistory(db, id, "批次1序号0").length, 1);
});

test("未到默认阈值但历史配额已满时，优先整理被挤出的整轮，摘要失败仍能重试", async t => {
  const { connection, mock } = offline();
  const r = createRuntime(":memory:", { connection, contextBudget: { groups: { history: { max: 500 } } } });
  t.after(() => r.close());
  const db = r.sessions, id = r.current.id;
  for (const message of [user(location), fauxAssistantMessage("旧回复".repeat(300)), user(followup), fauxAssistantMessage("收到")]) {
    db.appendMessage(id, message);
  }
  r.switchSession(id);
  const requests: string[] = [];
  mock.setResponses(["{}", "第一轮", summary, "第二轮"].map(result => ctx => {
    requests.push(JSON.stringify(ctx.messages));
    return fauxAssistantMessage(result);
  }));
  r.send("环境安静些");
  await r.waitForIdle();
  assert.equal(db.checkpoint(id).count, 0);
  assert.equal(r.current.agent.state.messages.length, 7);
  assert.match(requests[1], /预算人均80.*环境安静些/);
  r.send("再推荐一家");
  await r.waitForIdle();
  assert.equal(db.checkpoint(id).count, 1);
  assert.match(requests[2], /上海徐家汇.*旧回复/);
  assert.doesNotMatch(requests[2], /预算人均80/);
  assert.match(requests[3], /在徐家汇聚餐.*预算人均80.*环境安静些.*再推荐一家/);
  assert.equal(db.getMessages(id).length, 8);
});
