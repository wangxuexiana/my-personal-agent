import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { createRuntime } from "../../src/app/runtime.ts";
import { personalIntent } from "../../src/automation/personal-intent.ts";
import { SCAN_MS } from "../../src/tasks/schedules.ts";

const at = (when: string) => Date.parse(when + ":00+08:00");
const start = at("2030-01-01T10:00");

function setup(t: TestContext, file = ":memory:") {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: start });
  const mock = fauxProvider({ provider: "offline", models: [{ id: "test", reasoning: false }] });
  const models = createModels();
  models.setProvider(mock.provider);
  const connection = { model: mock.getModel(), streamFn: models.streamSimple.bind(models) };
  const open = () => {
    const r = createRuntime(file, { connection });
    t.after(() => r.close());
    return r;
  };
  const r = open();
  const notices: string[] = [];
  r.subscribe(m => { if (m.type === "heartbeat") notices.push(m.text); });
  async function say(text: string) {
    r.send(text);
    await r.waitForIdle();
    const messages = r.current.agent.state.messages;
    const last = messages.at(-1);
    assert.ok(last?.role === "assistant" && last.stopReason === "stop");
    return last.content.map(c => c.type === "text" ? c.text : "").join("");
  }
  function advance(when: string) {
    t.mock.timers.setTime(at(when));
    r.checkPersonal();
  }
  const store = r.sessions.personal;
  return { r, mock, say, notices, advance, store, view: () => store.view("默认"), open };
}

test("只解析独立交代，常规聊天、否定、引用、复合任务和原定时任务保持原路径", () => {
  for (const s of ["请解释明天九点提醒我开会是什么意思？", "“明天提醒我交材料”", "我没答应交材料",
    "我答应导师交论文，帮我列个大纲", "每天早上八点提醒我写计划", "还没收到小李的报价", "明天九点不要提醒我开会"])
    assert.equal(personalIntent(s, start), undefined, s);
  assert.equal(personalIntent("明天25点提醒我开会", start)?.type, "invalid");
  assert.equal(personalIntent("今天上午九点提醒我开会", start)?.type, "invalid");
});

test("聊天登记、同项目跨会话更新，切换项目隔离，普通问题仍由模型回答", async t => {
  const { r, say, view, mock, advance, notices } = setup(t);
  assert.match(await say("我答应导师周五交开题报告"), /暂不提醒/);
  assert.equal(view().items[0].at, null);
  await say("小李答应明天报价，后天还没记录就问我一次。");
  assert.equal(view().items.length, 2);
  assert.equal(r.sessions.schedules.list().length, 0);
  assert.equal(r.sessions.getMessages(r.current.id).length, 4);
  assert.equal(r.sessions.tasks.get(r.sessions.tasks.latestId(r.current.id)!).status, "completed");
  r.switchProject("项目二");
  assert.equal(r.sessions.personal.view("项目二").items.length, 0);
  mock.setResponses([fauxAssistantMessage("其他项目")]);
  assert.equal(await say("收到小李的报价了，800 元"), "其他项目");
  r.switchProject("默认");
  r.newSession();
  assert.match(await say("收到小李的报价了，800 元"), /已完成/);
  assert.match(await say("开题报告已提交"), /已完成/);
  assert.equal(view().completed.length, 2);
  advance("2030-01-03T10:00");
  assert.equal(notices.length, 0);
  assert.match(await say("本周回顾"), /已完成 2 项/);
  mock.setResponses([fauxAssistantMessage("普通对话")]);
  assert.equal(await say("继续聊数据库"), "普通对话");
});

test("补充具体时间，静默顺延，暂停、延期、完成、会话删除和后台来源", async t => {
  const { r, say, view, notices, store, advance, mock } = setup(t);
  await say("明天提醒我交材料");
  assert.match(await say("上午七点"), /07:00/);
  const id = view().items[0].id;
  advance("2030-01-02T07:00");
  assert.equal(notices.length, 0);
  store.change("默认", id, "pause");
  advance("2030-01-02T08:00");
  assert.equal(notices.length, 0);
  store.change("默认", id, "resume");
  r.checkPersonal();
  assert.equal(notices.length, 1);
  store.change("默认", id, "later");
  advance("2030-01-02T09:00");
  assert.equal(notices.length, 2);
  store.change("默认", id, "done");
  assert.equal(view().items.length, 0);
  await r.deleteSession(r.current.id);
  assert.equal(view().notices.length, 0);
  mock.setResponses([fauxAssistantMessage("这是后台消息")]);
  const bg = r.dispatch({ type: "schedule.triggered", source: "scheduler", taskId: "test", content: "十分钟后提醒我喝水" });
  await r.waitForIdle(bg.sessionId);
  assert.equal(view().items.length, 0);
});

test("同名事项不误改，跨会话延期和取消，项目之间不能操作对方的事项", async t => {
  const { r, say, view, notices, store, advance } = setup(t);
  await say("明天上午九点提醒我交预算");
  await say("明天上午十点提醒我交合同");
  await say("明天上午十一点提醒我交合同附件");
  assert.throws(() => store.change("项目二", view().items[0].id, "done"), /事项已变化/);
  r.newSession();
  assert.match(await say("取消交合同的提醒"), /多项/);
  assert.match(await say("交预算的提醒晚两小时"), /11:00/);
  assert.match(await say("不用再提醒我交合同附件了"), /停止提醒/);
  advance("2030-01-02T10:00");
  assert.deepEqual(notices, ["提醒 · 交合同"]);
  advance("2030-01-02T11:00");
  assert.equal(notices[1], "提醒 · 交预算");
});

test("进程重启补一次，无重复发问，收件箱和已读状态持久保存", async t => {
  const dir = mkdtempSync(join(tmpdir(), "personal-test-"));
  const file = join(dir, "test.db");
  const { r, say, open } = setup(t, file);
  await say("小李答应明天给我报价，后天还没收到就问我一次");
  await r.close();
  t.mock.timers.setTime(at("2030-01-03T11:00"));
  const next = open();
  next.checkPersonal();
  next.checkPersonal();
  const inbox = next.sessions.personal.view("默认").notices;
  assert.equal(inbox.length, 1);
  assert.match(inbox[0].text, /是否已收到/);
  next.sessions.personal.markRead("默认", inbox[0].id);
  await next.close();
  const again = open();
  again.checkPersonal();
  assert.equal(again.sessions.personal.unread("默认"), 0);
  assert.equal(again.sessions.personal.view("默认").notices.length, 1);
  await again.close();
  rmSync(dir, { recursive: true, force: true });
});

test("每周目标跳过暂停的周期，记录进展，到期停止", async t => {
  const { say, view, store, advance, notices } = setup(t);
  await say("三个月学习目标，每周一上午九点提醒我复盘");
  await say("学习里程碑完成了第一章");
  const item = view().items[0];
  assert.equal(item.progress, 1);
  assert.equal(item.at, at("2030-01-07T09:00"));
  store.change("默认", item.id, "pause");
  advance("2030-01-16T09:00");
  store.change("默认", item.id, "resume");
  assert.equal(view().items[0].at, at("2030-01-21T09:00"));
  advance("2030-01-21T09:00");
  assert.equal(notices.length, 1);
  advance("2030-04-02T10:00");
  assert.equal(view().items.length, 0);
  assert.equal(notices.length, 1);
});

test("定时检查、早晚简报、每日上限、总开关和同一时间去重", async t => {
  const { r, say, store, notices, view, advance } = setup(t);
  await say("十秒后提醒我喝水");
  await say("十秒后提醒我喝水");
  assert.equal(view().items.length, 1);
  r.heartbeat.enable(false);
  t.mock.timers.tick(SCAN_MS);
  assert.equal(notices.length, 0);
  r.heartbeat.enable(true);
  t.mock.timers.tick(SCAN_MS);
  assert.equal(notices.length, 1);
  store.configure("默认", { enabled:true, morning:"10:01", evening:"19:00", limit:3 });
  advance("2030-01-01T10:01");
  advance("2030-01-01T10:02");
  advance("2030-01-01T19:00");
  assert.equal(notices.length, 3);
  assert.match(notices[1], /早间简报.*\n.*\n.*喝水/);
  assert.match(notices[2], /晚间回顾/);
  await say("1分钟后提醒我散步");
  advance("2030-01-01T19:02");
  assert.equal(notices.length, 3);
  advance("2030-01-02T08:00");
  assert.match(notices[3], /散步/);
});
