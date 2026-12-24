import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { learningCommands } from "../../src/cli/commands/learning.ts";
import { automatic, automaticPass, setAutomatic } from "../../src/learning/automatic.ts";
import { SessionManager } from "../../src/storage/session-manager.ts";
import { learn, type LearningEvent, type LearningSource } from "../../src/learning/learner.ts";
import { chatHistory, importFile } from "../../src/learning/sources.ts";
import { feishuHistory } from "../../src/integrations/feishu/learning.ts";
import { day } from "../../src/storage/learning-store.ts";
import { createMemoryWorker } from "../../src/memory/memory-worker.ts";

const signal = new AbortController().signal;
const quote = "我喜欢通过实际项目学习技术";
const extract = async () => JSON.stringify([{ kind:"preference", name:"学习方式", value:"通过实际项目学习", quote }]);
function setup(t: TestContext) {
  const s = new SessionManager(":memory:");
  t.after(() => s.close());
  return { s, id:s.createSession("甲") };
}
function say(s: SessionManager, id: number, content: string) {
  s.appendMessage(id, {role:"user", content, timestamp:Date.now()});
}
function message(id: string, content = quote): LearningEvent {
  return {id, type:"message", actor:"self", content, timestamp:Date.now()};
}
function source(name: string, events: LearningEvent[]): LearningSource {
  return {name, scope:"all", account:"test", async read() {return {events, more:false, cursor:""};}};
}
function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(),"personal-learning-"));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test("历史补学只看同项目用户发言，与实时队列互斥，同一候选保留不同来源，审核后可召回", async t => {
  const {s,id} = setup(t);
  const old = s.createSession("甲");
  say(s,old,quote);
  say(s,old,"请不要保存这一条");
  say(s,s.createSession("乙"),"别的项目");
  say(s,s.taskSession("background","甲"),"后台任务");
  s.appendMessage(old,{role:"assistant",content:[{type:"text",text:"模型自己的推测"}]} as any);
  const chat = chatHistory(s,"甲",30);
  const result = await learn(s,id,chat,signal,{extract:async texts => {
    assert.deepEqual(texts,[quote]);
    return extract();
  }});
  assert.equal(result.processed,2);
  assert.equal(s.nextBatch(Date.now()+day,10,0)?.rows[0].text,"别的项目");
  assert.equal((await learn(s,id,chat,signal,{extract})).processed,0);
  const wx = source("wechat",[message("1"),message("1"),{...message("2"),actor:"other"}]);
  assert.equal((await learn(s,id,wx,signal,{extract})).processed,1);
  assert.equal((await learn(s,id,wx,signal,{extract})).processed,0);
  assert.equal(s.preferences().length,0);
  const [candidate] = s.candidates(id);
  assert.equal(candidate.mentions,2);
  assert.match(s.learning.evidence(candidate.id),/agent.*wechat/);
  s.review(id,candidate.id,true);
  assert.match(s.memory.history("乙")[0].source,/agent.*wechat/);
  assert.equal(s.memory.pool("乙",false).items.concat(s.memory.pool("乙",false).pinned)[0].value,"通过实际项目学习");
  assert.ok(s.memory.forget("甲","preference","学习方式"));
  assert.equal((await learn(s,id,wx,signal,{extract})).candidates,0);
});

test("已由后台处理或拒绝的聊天不再重复提取，移除原会话后消息编号可以复用", async t => {
  const {s,id} = setup(t);
  for (let n=0;n<10;n++) say(s,id,quote);
  await createMemoryWorker(s,extract).wake();
  s.review(id,s.candidates(id)[0].id,false);
  const chat = chatHistory(s,"甲",7);
  assert.equal((await learn(s,id,chat,signal,{extract})).processed,0);
  s.deleteSession(id);
  const next = s.createSession("甲");
  say(s,next,quote);
  assert.equal((await learn(s,next,chat,signal,{extract})).processed,1);
});

test("外部明确变更也先审核，手动纠正优先于旧候选，原话不匹配时可重试", async t => {
  const {s,id} = setup(t);
  s.memory.save("甲","profile","职业","Java 开发");
  const text = "我已转行做产品经理";
  const wx = source("wechat",[message("1",text)]);
  await assert.rejects(learn(s,id,wx,signal,{extract}),/原话/);
  const result = await learn(s,id,wx,signal,{
    extract:async () => JSON.stringify([{kind:"profile",name:"职业",value:"产品经理",quote:text}]),
    judge:async () => JSON.stringify({action:"UPDATE",target:0,reason:"本人明确转行"}),
  });
  assert.equal(result.candidates,1);
  assert.equal(s.memory.list("甲","profile")[0].value,"Java 开发");
  const [candidate] = s.candidates(id);
  s.memory.save("甲","profile","职业","工程师");
  assert.throws(() => s.review(id,candidate.id,true),/未覆盖/);
});

test("本地行为跨文件、跨来源聚合，限制时效，观看、他人和单次收藏不生成画像", async t => {
  const {s,id} = setup(t);
  const file = join(temp(t),"收藏 示例.jsonl");
  const now = Date.now();
  const action = {type:"favorite", topic:"生成式 AI", actor:"self", timestamp:now-day*2, id:"1"};
  writeFileSync(file,[action,{...action,id:"2",type:"view"},{...action,id:"3",actor:"other"},
    {...action,id:"4",timestamp:now-day*40}].map(a=>JSON.stringify(a)).join("\n"));
  const run = async (name: string) => learn(s,id,await importFile(name,file),signal,{extract:async()=>assert.fail()});
  assert.equal((await run("douyin")).candidates,0);
  writeFileSync(file,[action,{...action,id:"2",timestamp:now,type:"search"}].map(a=>JSON.stringify(a)).join("\n"));
  assert.equal((await run("browser")).candidates,1);
  const [candidate] = s.candidates(id);
  assert.equal(candidate.kind,"episodic");
  assert.match(s.learning.evidence(candidate.id),/browser.*douyin/);
  assert.equal(candidate.mentions,3);
  s.review(id,candidate.id,true);
  assert.equal(s.memory.list("乙","episodic").length,0);
  assert.equal(s.memory.list("甲","profile").length,0);
  assert.equal((await run("browser")).processed,0);
  writeFileSync(file,'{"id":"1"}');
  await assert.rejects(importFile("wechat",file),/第 1 行/);
  await assert.rejects(importFile("agent",file),/内置/);
});

test("飞书受限空页仍继续，分页重启续传，复核会话与本人身份，增量不重复读取正文",async t=>{
  const file = join(temp(t),"db.sqlite");
  let s = new SessionManager(file);
  const id = s.currentId();
  let reads=0, pages=0;
  const seenTokens:string[] = [];
  const timestamp = Date.now()-5000;
  const make = () => feishuHistory("oc_allowed",7,signal,async (identity,args,_signal,body)=>{
    assert.equal(identity,"user");
    if (args[2].endsWith("user_info")) return {open_id:"ou_self"};
    if (args[1]==="POST") {
      const filter = (body as any).filter;
      assert.deepEqual(filter.from_ids,["ou_self"]);
      assert.deepEqual(filter.chat_ids,["oc_allowed"]);
      seenTokens.push(JSON.parse(args[4]).page_token??"");
      if (++pages===1) return {items:[],notice:"restricted",has_more:true,page_token:"second"};
      const meta = {type:"TEXT",from_id:"ou_self",message_id:"om_1",chat_id:"oc_allowed"};
      return {has_more:false,items:[meta,{...meta,from_id:"ou_other"},{...meta,chat_id:"oc_else"}].map(meta_data=>({meta_data}))};
    }
    reads++;
    return {items:[{message_id:"om_1",chat_id:"oc_allowed",sender:{id:reads===1?"ou_other":"ou_self"},
      msg_type:"text",create_time:String(timestamp),body:{content:JSON.stringify({text:quote})}}]};
  });
  try {
    const first = await learn(s,id,await make(),signal,{extract,maxPages:1});
    assert.equal(first.more,true);
    assert.equal(first.filtered,true);
    s.close();
    s = new SessionManager(file);
    await assert.rejects(learn(s,id,await make(),signal,{extract}),/作者/);
    assert.equal((await learn(s,id,await make(),signal,{extract})).processed,1);
    assert.equal((await learn(s,id,await make(),signal,{extract})).processed,0);
    assert.equal(reads,2);
    assert.deepEqual(seenTokens,["","second","second",""]);
    assert.equal(s.candidates(id)[0].mentions,1);
  } finally {s.close();}
});

test("中断不写入候选和进度，之后可重试",async t=>{
  const {s,id} = setup(t);
  const control = new AbortController();
  const src = source("wechat",[message("1")]);
  await assert.rejects(learn(s,id,src,control.signal,{extract:async()=>{ control.abort(); return extract(); }}));
  assert.equal(s.candidates(id).length,0);
  assert.equal((await learn(s,id,src,signal,{extract})).processed,1);
});

test("独立后台按账号和会话学习，过滤敏感输入，空轮无付费调用，切换账号停用",async t=>{
  const {s,id}=setup(t);
  const cloud=source("feishu",[message("1"),message("2","我的验证码是 123456"),message("3","请看 https://example.org"),
    {...message("4"),actor:"other"}]);
  const calls:string[][]=[];
  const ai = async (texts:string[])=>{ calls.push(texts); return extract(); };
  assert.equal(await automaticPass(s,signal,cloud,ai),undefined);
  setAutomatic(s,{enabled:true,id,account:cloud.account},0);
  const first=await automaticPass(s,signal,cloud,ai);
  assert.equal(first?.excluded,2);
  assert.equal(first?.submitted,1);
  assert.equal(s.candidates(id).length,1);
  assert.equal((await automaticPass(s,signal,cloud,ai))?.submitted,0);
  await assert.rejects(automaticPass(s,signal,{...cloud,account:"other"},ai),/账号不一致/);
  assert.equal(automatic(s)?.enabled,false);
  assert.deepEqual(calls,[[quote]]);
});

test("/learn off 会阻止进行中的后台结果落库，再次检查也不调用模型",async t=>{
  const {s,id}=setup(t);
  const commands=learningCommands(s,true);
  const cloud=source("feishu",[message("1")]);
  setAutomatic(s,{enabled:true,id,account:cloud.account},0);
  await assert.rejects(automaticPass(s,signal,cloud,async()=>{
    await commands.command(id,["off"]);
    return extract();
  }),/设置已变化/);
  assert.equal(automatic(s)?.enabled,false);
  assert.equal(s.candidates(id).length,0);
  assert.equal(await automaticPass(s,signal,cloud,async()=>assert.fail()),undefined);
});

test("定时学习只在显式开启后调度，切换账号后停止，停止后不再拉取", async t => {
  const {s,id} = setup(t);
  t.mock.timers.enable({apis:["setInterval"]});
  let requests = 0, reads = 0;
  const commands = learningCommands(s,true,async () => {
    requests++;
    return { ...source("feishu",[]),account:requests > 2 ? "changed" : "original",
      async read() { reads++; return {events:[],cursor:"",more:false}; } };
  });
  async function tick() {
    t.mock.timers.tick(30*60_000);
    await new Promise<void>(resolve=>setImmediate(resolve));
  }
  await tick();
  assert.equal(requests,0);
  await commands.command(id,["watch","oc_test"]);
  await tick();
  assert.equal(reads,2);
  await tick();
  await tick();
  assert.equal(requests,3);
  assert.equal(reads,2);
  await commands.command(id,["watch","oc_test"]);
  await commands.command(id,["off"]);
  await tick();
  assert.equal(requests,4);
  await commands.close();
});

test("统一定时学习兼容旧收件表，隔离项目与未完成任务，拒绝后重启不重新学习", async t => {
  // after 按注册顺序执行，Windows 上要先关闭 SQLite 再清理临时目录。
  let s: SessionManager;
  t.after(()=>s?.close());
  const path = join(temp(t),"legacy.db");
  const legacy = new DatabaseSync(path);
  legacy.exec(`CREATE TABLE feishu_turns (message_key TEXT PRIMARY KEY, task_id INTEGER NOT NULL UNIQUE
    REFERENCES tasks(id) ON DELETE CASCADE, reply_id TEXT, error TEXT)`);
  legacy.close();
  s = new SessionManager(path);
  const id = s.createSession("甲"), inbox = s.taskSession("feishu:owner","甲");
  const receive = (key:string, session:number, status:"completed"|"cancelled") => {
    const task = s.tasks.receiveFeishu(session,key,quote)!;
    s.tasks.finish(task.id,status);
  };
  receive("old",inbox,"completed");
  receive("cancelled",inbox,"cancelled");
  receive("other",s.taskSession("feishu:other","乙"),"completed");
  receive("fake",s.taskSession("schedule:one","甲"),"completed");
  s.tasks.receiveFeishu(inbox,"pending",quote);
  const inputs:string[][] = [];
  const commands = learningCommands(s,false,async()=>assert.fail("本地学习不能访问飞书云端"),async texts=>{
    inputs.push(texts);
    return extract();
  });
  t.mock.timers.enable({apis:["setInterval"]});
  await commands.command(id,["watch","chats","30"]);
  assert.deepEqual(inputs,[[quote]]);
  say(s,id,quote);
  receive("later",inbox,"completed");
  t.mock.timers.tick(30*60_000);
  await new Promise<void>(resolve=>setImmediate(resolve));
  await commands.close();
  assert.deepEqual(inputs,[[quote],[quote],[quote]]);
  const [candidate]=s.candidates(id);
  assert.equal(candidate.mentions,3);
  assert.match(s.learning.evidence(candidate.id),/agent\/message ×1.*feishu\/message ×2/);
  s.review(id,candidate.id,false);
  s.close();
  s=new SessionManager(path);
  await learningCommands(s,false,undefined,async()=>assert.fail("重复提取")).command(id,["chats","30"]);
  assert.deepEqual(s.candidates(id),[]);
  assert.deepEqual(s.preferences(),[]);
});

test("隔离终端导入、审核、重启去重和删除，不依赖模型",t=>{
  const dir=temp(t);
  const file=join(dir,"测试 数据.jsonl");
  writeFileSync(file,[1,2,3].map(id=>JSON.stringify({id:String(id),type:"favorite",actor:"self",
    topic:"离线测试主题",timestamp:Date.now()-day*id})).join("\n"));
  function terminal(lines: string[]) {
    const child=spawnSync(process.execPath,["../../src/cli/main.ts"],{cwd:import.meta.dirname,encoding:"utf8",
      env:{...process.env, MY_AGENT_DATA_DIR:dir, MY_AGENT_WORKSPACE:join(dir,"workspace"), DEEPSEEK_API_KEY:""},timeout:15000,
      input:[...lines,"/exit",""].join("\n"),windowsHide:true});
    assert.equal(child.status,0,child.stderr);
    assert.equal(child.stderr.trim(),"");
    return child.stdout;
  }
  const command = '/learn import douyin "'+file+'"';
  const accepted=terminal([command,"/candidates","/accept 1","/memory-history","/memories"]);
  assert.match(accepted,/douyin\/favorite ×3/);
  assert.match(accepted,/用户确认 · douyin/);
  assert.match(accepted,/近期关注·离线测试主题/);
  const again=terminal([command,"/candidates","/forget episodic 近期关注·离线测试主题","/memory-history"]);
  assert.match(again,/处理 0 条/);
  assert.match(again,/没有待确认/);
  assert.match(again,/没有匹配的记忆变更/);
});
