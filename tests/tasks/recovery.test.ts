import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtempSync, unlinkSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { createModels, fauxProvider, fauxAssistantMessage as answer, fauxToolCall } from "@earendil-works/pi-ai";
import { createRuntime } from "../../src/app/runtime.ts";
import { SessionManager } from "../../src/storage/session-manager.ts";

const user = (content: string) => ({role:"user" as const, content, timestamp:Date.now()});
const call = (name: string, id: string) => fauxToolCall(name, { path: "src/tools" }, { id });
const ask = (...ids: string[]) => answer(ids.map(id => call("list_files", id)), {stopReason:"toolUse"});
const result = (id: string, toolName = "list_files") => ({
  role: "toolResult" as const, toolCallId: id, toolName, isError: false, timestamp: Date.now(),
  content: [{type:"text" as const, text:"返回数据-" + id}],
});

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "agent-recovery-"));
  const file = join(dir, "test.db");
  let runtime: ReturnType<typeof createRuntime> | undefined;
  t.after(async () => { await runtime?.close(); unlinkSync(file); rmdirSync(dir); });
  const db = new SessionManager(file);
  const models = createModels();
  const mock = fauxProvider({provider:"offline",models:[{id:"test",reasoning:false}]});
  models.setProvider(mock.provider);
  const connection = { model: mock.getModel(), streamFn: models.streamSimple.bind(models) };
  function seed(prompt: string, messages: AgentMessage[], chat = true) {
    const session = chat ? db.currentId() : db.taskSession("schedule:" + prompt);
    const task = db.tasks.create(session, chat ? "chat" : "manual", prompt, chat ? "interactive" : "normal")!;
    db.tasks.start(task);
    for (const message of messages) db.appendMessage(session, message, task.id);
    return db.tasks.get(task.id);
  }
  function open() {
    db.close();
    const raw = new DatabaseSync(file);
    raw.exec("UPDATE tasks SET status='interrupted', owner_pid=NULL WHERE status='running'");
    raw.close();
    runtime = createRuntime(file, { connection });
    return runtime;
  }
  return { db, mock, seed, open, file, connection };
}

test("续接时能看到并更新原清单，仍然不能写入偏好，缺少清单工具结果时等待核实", async t => {
  const { db, seed, mock, open } = fixture(t);
  const initial = [{ content: "核对两份文件", status: "in_progress" as const }];
  const start = answer([fauxToolCall("update_todos", {todos:initial}, {id:"p"})], {stopReason:"toolUse"});
  const a = seed("查看目录", [user("查看目录"), start, result("p", "update_todos")]);
  db.tasks.updateTodos(a.id, initial);
  const missing = seed("分析文件", [user("分析文件"), start], false);
  const done = [{ content: initial[0].content, status: "completed", result: "已核对" }];
  let sent = "";
  mock.setResponses([
    ctx => {
      sent = JSON.stringify(ctx.messages[0]);
      return answer([fauxToolCall("get_todos", {})], {stopReason:"toolUse"});
    },
    answer([fauxToolCall("update_todos", {todos:done})], {stopReason:"toolUse"}),
    answer([fauxToolCall("save_memory", {name:"称呼",value:"甲"})], {stopReason:"toolUse"}),
    answer("完成核对，未保存偏好"),
  ]);
  const r = open();
  await r.waitForIdle();
  assert.match(sent, /查看目录.*核对两份文件.*in_progress/);
  assert.deepEqual(r.sessions.tasks.getTodos(a.id).map(row => ({ ...row })), done);
  assert.equal(r.sessions.tasks.get(a.id).status, "completed");
  assert.deepEqual(r.sessions.preferences(), []);
  const results = r.sessions.getMessages(a.session_id).filter(m => m.role === "toolResult");
  assert.deepEqual(results.map(x => x.isError), [false, false, false, true]);
  assert.match(JSON.stringify(results[1].content), /进行中.*核对两份文件/);
  assert.throws(() => r.recoverTask(missing.id), /缺少工具结果.*update_todos/);
});

test("只读问题接着 user 续跑；无消息时才 prompt；两种情况都只写一条用户消息", async t => {
  const { seed, mock, open } = fixture(t);
  const a = seed("分析目录", [user("分析目录")]);
  const b = seed("只读总结", [], false);
  mock.setResponses([answer("第一份"),answer("第二份")]);
  const r = open();
  await Promise.all([r.waitForIdle(),r.waitForIdle(b.session_id)]);
  for (const task of [a,b]) {
    assert.equal(r.sessions.tasks.get(task.id).status, "completed");
    assert.deepEqual(r.sessions.getMessages(task.session_id).map(m=>m.role), ["user","assistant"]);
  }
  assert.equal(r.sessions.tasks.list().length,2);
});

test("完整工具结果直接续接，分批配对 ID，不重新执行旧工具，不重复问题", async t => {
  const { seed, mock, open } = fixture(t);
  const a = seed("查看目录", [user("查看目录"),ask("a","b"),result("b"),result("a")]);
  let sent="";
  mock.setResponses([ctx=>{ sent=JSON.stringify(ctx.messages); return answer("已汇总"); }]);
  const r=open();
  const tools:string[]=[];
  r.subscribe(m=>{ if(m.type==="agent" && m.event.type==="tool_execution_start") tools.push(m.event.toolName); });
  await r.waitForIdle();
  assert.deepEqual(tools,[]);
  assert.match(sent,/返回数据-b/);
  assert.match(sent,/返回数据-a/);
  assert.equal(r.sessions.tasks.get(a.id).status,"completed");
  assert.equal(r.sessions.getMessages(a.session_id).length,5);
});

test("结果只存了一半时卡住本会话，补录后继续原任务，再处理普通队列", async t => {
  const {db, seed, mock, open}=fixture(t);
  const a=seed("查看目录",[user("查看目录"),ask("a","b"),result("a")]);
  const b=db.tasks.create(a.session_id,"chat","下一问","interactive")!;
  db.tasks.release([b.id]);
  let sent="";
  mock.setResponses([ctx=>{sent=JSON.stringify(ctx.messages);return answer("已汇总");},answer("下一答")]);
  const r=open();
  assert.equal(mock.state.callCount,0);
  assert.equal(r.sessions.tasks.get(b.id).status,"pending");
  assert.throws(()=>r.recoverTask(a.id),/list_files.*b/);
  assert.throws(()=>r.recoverTask(a.id,{callId:"a",text:"重复记录"}),/缺失/);
  assert.throws(()=>r.send("新消息"),/核实/);
  r.recoverTask(a.id,{callId:"b",text:"核实名单"});
  r.recoverTask(a.id);
  await r.waitForIdle();
  assert.match(sent,/核实名单/);
  assert.doesNotMatch(sent,/下一问/);
  assert.equal(mock.state.callCount,2);
  assert.ok(r.sessions.tasks.list().every(row=>row.status==="completed"));
  assert.throws(()=>r.recoverTask(a.id),/只能恢复/);
});

test("写操作未确认时不自动恢复，人工补结果后仍阻止模型重做，后续新任务还原工具权限", async t => {
  const {db,seed,mock,open}=fixture(t);
  const write=answer([fauxToolCall("save_memory",{name:"称呼",value:"小甲"},{id:"save1"})],{stopReason:"toolUse"});
  const task=seed("请记住称呼小甲",[user("请记住称呼小甲"),write]);
  db.remember("称呼","小乙");
  mock.setResponses([write, answer("已经核实")]);
  const r=open();
  assert.equal(r.sessions.tasks.get(task.id).status,"interrupted");
  assert.throws(()=>r.recoverTask(task.id),/save_memory/);
  r.recoverTask(task.id,{callId:"save1",text:"已经处理，不再写入"});
  r.recoverTask(task.id);
  await r.waitForIdle();
  assert.equal(r.sessions.preferences()[0].value,"小乙");
  const results=r.sessions.getMessages(task.session_id).filter(m=>m.role==="toolResult");
  assert.equal(results.length,2);
  assert.equal(results[1].isError,true);
  assert.equal(r.current.agent.beforeToolCall,undefined);
});

test("最终回答只修正状态，截断、报错、主动停止和工具编号不匹配都不请求模型", async t => {
  const {seed, mock, open}=fixture(t);
  const done=seed("分析",[user("分析"),answer("最终答复")]);
  const cut=seed("截断",[user("截断"),answer("半句",{stopReason:"length"})],false);
  const err=seed("错误",[user("错误"),answer("",{stopReason:"error"})],false);
  const stopped=seed("停止",[user("停止"),answer("",{stopReason:"aborted"})],false);
  const mismatch=seed("查看",[user("查看"),ask("x"),result("wrong")],false);
  const r=open();
  assert.deepEqual([done,cut,err,stopped,mismatch].map(t=>r.sessions.tasks.get(t.id).status),
    ["completed","failed","failed","cancelled","interrupted"]);
  assert.throws(()=>r.recoverTask(mismatch.id),/不匹配/);
  assert.throws(()=>r.recoverTask(stopped.id),/只能恢复/);
  assert.equal(mock.state.callCount,0);
});

test("旧任务检查点已被新消息越过，拒绝在新会话尾部继续", async t => {
  const {db,seed,mock,open}=fixture(t);
  const a=seed("查看目录",[user("查看目录")]);
  db.appendMessage(a.session_id,user("后来又聊过"));
  const r=open();
  assert.throws(()=>r.recoverTask(a.id),/已有更新/);
  assert.equal(mock.state.callCount,0);
});

test("定时任务重启后沿用原编号和原计划，恢复时不再推进下次时间，二次重启不重做", async t => {
  const {db,mock,open,file,connection}=fixture(t);
  const plan=db.schedules.create({name:"简报",prompt:"今日简报",cron:"0 8 * * *"},Date.now()-86400000);
  const session=db.taskSession("cron:"+plan.id);
  const task=db.tasks.create(session,"schedule",plan.prompt,"low",plan)!;
  db.tasks.start(task);
  db.appendMessage(session,user(plan.prompt),task.id);
  const expected=db.schedules.get(plan.id);
  mock.setResponses([answer("简报好了")]);
  const r=open();
  const notices:string[]=[];
  r.subscribe(m=>{if(m.type==="schedule_result")notices.push(m.text);});
  await r.waitForIdle(session);
  assert.deepEqual(notices,["简报好了"]);
  assert.equal(r.sessions.tasks.get(task.id).status,"completed");
  assert.deepEqual(r.sessions.schedules.get(plan.id),expected);
  await r.close();
  const again=createRuntime(file,{connection});
  try {
    assert.equal(again.sessions.tasks.list().length,1);
    assert.equal(mock.state.callCount,1);
  } finally {await again.close();}
});
