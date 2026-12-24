import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createModels, fauxAssistantMessage as answer, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { createFeishuConnector } from "../../src/integrations/feishu/connector.ts";
import { createFeishuIntegration } from "../../src/integrations/feishu/index.ts";
import { createRuntime } from "../../src/app/runtime.ts";
import { calendarDefaults } from "../../src/automation/calendar-changes.ts";
import { learningCommands } from "../../src/cli/commands/learning.ts";
import { feishuHistory } from "../../src/integrations/feishu/learning.ts";

const call = (name: string, args: Record<string, string> = {}) => answer([fauxToolCall(name, args)], { stopReason: "toolUse" });

function setup(t: TestContext, file = ":memory:") {
  const models = createModels();
  const mock = fauxProvider({ provider: "offline", models: [{ id: "test", reasoning: false }] });
  models.setProvider(mock.provider);
  const sends: { text: string; key: string }[] = [];
  const tools = new Set<string>();
  const user = { request: t.mock.fn(async (q: { type: string }) => q.type === "primary"
    ? { calendars: [{ calendar: { calendar_id: "calendar" } }] } : { items: [] }) };
  const bot = { request: async () => assert.fail("不需要查询机器人") };
  let receive: (value: unknown) => void = () => assert.fail("未开启");
  let identity = "owner";
  const r = createRuntime(file, {
    connection: { model: mock.getModel(), streamFn: (model, ctx, options) => {
      for (const tool of getCurrentTools(ctx.messages)) tools.add(tool.name);
      return models.streamSimple(model, ctx, options);
    } },
    integrations: [createFeishuIntegration(createFeishuConnector(bot, user))],
    feishuListener(_signal, send, status) { receive = send; status("测试连接已就绪"); },
    notificationChannel: { name: "feishu", async self() {
      return { fingerprint: identity, isSender: id => id === "ou_me", async send(text, key) {
        sends.push({ text, key });
        return "om_reply_" + sends.length;
      } };
    } },
  });
  t.after(() => r.close());
  function push(id: string, content: string, extra = {}) {
    receive({ type: "im.message.receive_v1", sender_type: "user", sender_id: "ou_me",
      message_type: "text", message_id: "om_" + id, chat_type: "p2p", chat_id: "oc_one",
      content, create_time: String(Date.now()), ...extra });
  }
  return { r, push, mock, sends, user, tools, setIdentity(value: string) { identity = value; } };
}

test("只收本人的新私聊文本，不处理群聊、机器人、附件、控制命令和重投", async t => {
  const { r, push, mock, sends } = setup(t);
  await r.inbox.start();
  mock.setResponses([answer("42")]);
  for (const extra of [{ sender_id: "ou_other" }, { sender_type: "bot" }, { chat_type: "group" },
    { message_type: "image" }, { type: "im.message.message_read_v1" }, { create_time: "1" }]) {
    push("wrong", "17+25", extra);
  }
  push("control", " /approve 1");
  assert.equal(r.sessions.tasks.list().length, 0);
  push("a", "17+25");
  push("a", "17+25", { event_id: "new" });
  await r.inbox.waitForIdle();
  assert.deepEqual(sends.map(s => s.text), ["42"]);
  assert.equal(r.inbox.history()[0].reply_id, "om_reply_1");
  assert.equal(r.notifications.enabled(), false);
  assert.equal(r.sessions.heartbeat.recent(r.current.project).length, 0);
});

test("连续两条私聊保持顺序和上下文，终端历史与项目切换隔离", async t => {
  const { r, push, mock, sends } = setup(t);
  const before = r.current.id;
  let seen = "";
  mock.setResponses([answer("终端秘密"), answer("第一条答案"), ctx => {
    seen = JSON.stringify(ctx.messages);
    return answer("第二条答案");
  }]);
  r.send("仅终端");
  await r.waitForIdle();
  await r.inbox.start();
  push("1", "第一问");
  push("2", "继续");
  await r.inbox.waitForIdle();
  assert.equal(r.current.id, before);
  assert.match(seen, /第一问.*第一条答案.*继续/);
  assert.doesNotMatch(seen, /终端秘密/);
  assert.deepEqual(sends.map(s => s.text), ["第一条答案", "第二条答案"]);
  assert.equal(new Set(sends.map(s => s.key)).size, 2);
  r.switchProject("新项目");
  push("3", "旧监听的迟到消息");
  assert.equal(r.inbox.status(), "未开启");
  assert.deepEqual(r.inbox.history(), []);
  assert.equal(r.sessions.tasks.list().length, 3);
});

test("终端与机器人提取同一画像，云端重叠消息不重复计数，确认后两端只共享记忆",async t=>{
  const {r,push,mock,sends} = setup(t);
  const id = r.current.id;
  let terminal = "", mobile = "";
  mock.setResponses([answer("终端独有回答"),answer("私聊独有回答"),
    ctx => { terminal=JSON.stringify(ctx.messages); return answer("收到"); },
    ctx => { mobile=JSON.stringify(ctx.messages); return answer("知道了"); }]);
  const fact = "我是后端工程师";
  r.send(fact + "，终端原文");
  await r.waitForIdle();
  await r.inbox.start();
  push("1",fact + "，飞书原文");
  push("2","其他人的消息",{sender_id:"ou_other"});
  await r.inbox.waitForIdle();
  const inbox = Number(r.inbox.history()[0].session_id);
  assert.notEqual(inbox,id);
  const input:string[][]=[];
  let searches=0;
  const commands = learningCommands(r.sessions,true,(chat,days,signal)=>feishuHistory(chat,days,signal,
    async (_identity,args)=>{
      if (args[2].endsWith("user_info")) return {open_id:"ou_me"};
      if (args[1] === "POST") {
        searches++;
        return {has_more:false,items:[{meta_data:{type:"TEXT",from_id:"ou_me",is_p2p_chat:true,
          message_id:"om_1",chat_id:"oc_one"}}]};
      }
      return assert.fail("本地已处理的消息不应再次拉取正文");
    }),async texts=>{
      input.push(texts);
      return JSON.stringify([{kind:"profile",name:"职业",value:"后端工程师",quote:fact}]);
    });
  await commands.command(id,["chats","30"]);
  assert.equal(searches,0);
  assert.deepEqual(input,[[fact+"，终端原文"],[fact+"，飞书原文"]]);
  await commands.command(id,["chats","30","p2p"]);
  assert.equal(searches,1);
  assert.equal(input.length,2);
  const candidates = r.sessions.candidates(id);
  assert.equal(candidates.length,1);
  const [item] = candidates;
  assert.equal(item.mentions,2);
  assert.match(r.sessions.learning.evidence(item.id),/agent\/message ×1.*feishu\/message ×1/);
  assert.equal(r.sessions.memory.list(r.current.project,"profile").length,0);
  assert.equal(sends.length,1);
  r.sessions.review(id,item.id,true);
  r.send("我的职业是什么？");
  await r.waitForIdle();
  push("3","我的职业是什么？");
  await r.inbox.waitForIdle();
  for (const context of [terminal,mobile]) assert.match(context,/共享画像/);
  assert.doesNotMatch(terminal,/飞书原文|私聊独有回答/);
  assert.doesNotMatch(mobile,/终端原文|终端独有回答/);
  assert.doesNotMatch(JSON.stringify(r.sessions.getMessages(id)),/飞书原文/);
  assert.doesNotMatch(JSON.stringify(r.sessions.getMessages(inbox)),/终端原文/);
  await commands.close();
});

test("本人明确查日程时允许工具调用，普通聊天不能代替写入授权，危险工具不开放", async t => {
  const { r, push, mock, sends, user, tools } = setup(t);
  mock.setResponses([call("feishu_today_agenda"), answer("今天没有会议"),
    call("create_schedule", { name: "喝水", prompt: "喝水", cron: "0 8 * * *" }),
    answer("未创建"), call("save_memory", { name: "称呼", value: "小甲" }), answer("已记住")]);
  await r.inbox.start();
  push("1", "帮我看看今天有哪些安排");
  push("2", "不要创建定时提醒");
  push("3", "请记住我的称呼是小甲");
  await r.inbox.waitForIdle();
  assert.equal(user.request.mock.callCount(), 2);
  assert.ok(tools.has("feishu_today_agenda"));
  for (const name of ["delete_schedule", "spawn_agent", "list_files", "feishu_send_message"]) assert.ok(!tools.has(name));
  assert.equal(r.sessions.schedules.list().length, 0);
  assert.equal(r.sessions.preferences()[0].value, "小甲");
  assert.deepEqual(sends.map(s => s.text), ["今天没有会议", "未创建", "已记住"]);
});

test("停止监听或账号变化时，旧任务不会向另一个账号发信", async t => {
  const { r, push, mock, sends, setIdentity } = setup(t);
  const started = Promise.withResolvers<void>(), done = Promise.withResolvers<void>();
  mock.setResponses([async () => { started.resolve(); await done.promise; return answer("迟到结果"); }]);
  await r.inbox.start();
  push("a", "你好");
  await started.promise;
  push("b", "第二问");
  r.inbox.stop();
  assert.equal(r.inbox.history()[0].status, "cancelled");
  done.resolve();
  await r.inbox.waitForIdle();
  await r.inbox.start();
  setIdentity("other");
  push("c", "换号后");
  await r.inbox.waitForIdle();
  assert.equal(sends.length, 0);
  assert.equal(r.inbox.history()[0].status, "cancelled");
  assert.match(r.inbox.status(), /断开/);
});

test("引用主动提醒时只补入同一项目同一接收人已经收到的正文，关闭自动通知不影响私聊", async t => {
  // 写入和领取零延迟提醒要使用同一时刻，避免写入时已跨过下一毫秒。
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { r, mock, push, sends } = setup(t);
  const h = r.sessions.heartbeat;
  const now = Date.now(), { project, id } = r.current;
  h.notifications.enable(project, "owner");
  h.addCalendar(id, "notice", { key: "demo", after: {
    title: "验收", start: "2099-01-01 14:00", end: "2099-01-01 15:00", recurrence: "", reply: "accept",
  } }, now, { ...calendarDefaults, calendarDebounceMs: 0 });
  const item = h.next(project, now)!;
  assert.ok(h.claim(item, "test", 1, now));
  h.finish(item, "ready", "联调验收安排在14点", "NOTIFY", 0,
    { importance: "high", reason: "不属于提醒正文", urgent: false, memories: [], tasks: [] });
  h.deliver(item.id, now, 0);
  const job = h.notifications.claim(project, now)!;
  h.notifications.finish(job, "sent", undefined, 0, "om_notice");
  h.notifications.disable(project);
  assert.equal(h.notifications.quoted(project, "other", "om_notice"), undefined);
  assert.equal(h.notifications.quoted("other", "owner", "om_notice"), undefined);
  let prompt = "";
  mock.setResponses([ctx => { prompt = JSON.stringify(ctx.messages); return answer("14点"); }]);
  await r.inbox.start();
  push("q", "这场会议几点开始？", { reply_to: "om_notice" });
  await r.inbox.waitForIdle();
  assert.match(prompt, /联调验收安排在14点/);
  assert.doesNotMatch(prompt, /不属于提醒正文/);
  assert.equal(sends[0].text, "14点");
});

test("重启后按消息编号去重，未执行的私聊不会在本地自动重放", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-inbox-")), path = join(dir, "test.db");
  const first = setup(t, path);
  first.mock.setResponses([answer("已完成")]);
  await first.r.inbox.start();
  first.push("same", "重复问题");
  await first.r.inbox.waitForIdle();
  const task = first.r.sessions.tasks.receiveFeishu(Number(first.r.inbox.history()[0].session_id), "old", "未开始")!;
  first.r.sessions.tasks.release([task.id]);
  await first.r.close();
  const next = setup(t, path);
  await next.r.inbox.start();
  next.push("same", "重复问题");
  await next.r.inbox.waitForIdle();
  assert.equal(next.r.sessions.tasks.get(task.id).status, "cancelled");
  assert.equal(next.r.inbox.history().length, 2);
  assert.deepEqual(next.sends, []);
  t.after(() => { unlinkSync(path); rmdirSync(dir); });
});
