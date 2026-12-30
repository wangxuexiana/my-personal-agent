import test from "node:test";
import assert from "node:assert/strict";
import {createModels, fauxAssistantMessage as reply, fauxProvider, fauxToolCall, getCurrentTools} from "@earendil-works/pi-ai";
import {createRuntime} from "../../src/app/runtime.ts";
import {SessionManager} from "../../src/storage/session-manager.ts";
import {analyze, learnable, planMemories} from "../../src/memory/memory-worker.ts";
import {createProjectHistoryTool, historyAccess} from "../../src/tools/search-project-history.ts";
import {timeRange} from "../../src/memory/daily-memory.ts";
import {safeForAnalysis} from "../../src/learning/automatic.ts";

const user = (content:string) => ({role:"user" as const,content,timestamp:Date.now()});
const lookup = (id:string) => reply([fauxToolCall("search_project_history",{keyword:"彩排"},{id})],{stopReason:"toolUse"});
function offline() {
  const models = createModels();
  const mock = fauxProvider({provider:"offline",models:[{id:"test",reasoning:false}]});
  models.setProvider(mock.provider);
  return {mock,connection:{model:mock.getModel(),streamFn:models.streamSimple.bind(models)}};
}

test("每轮同时收窄模型声明和实际工具，明确查询能恢复，普通追问和拒绝不能沿用权限",async t=>{
  const {mock,connection}=offline();
  const r=createRuntime(":memory:",{connection});
  t.after(()=>r.close());
  const s=r.sessions, id=r.current.id;
  s.appendMessage(s.createSession("默认"),user("彩排地点为影剧院"));
  s.selectSession(id);
  const available:string[][]=[];
  mock.setResponses([lookup("hidden"),reply("未找到"),lookup("allowed"),reply("已查"),reply("没有更多记录"),reply("好")]
    .map(answer=>ctx=>{
      available.push(getCurrentTools(ctx.messages).map(tool=>tool.name));
      return answer;
    }));
  for (const question of ["最近有什么进展？","查找其他会话中彩排的原文","那明天呢？","不要再查其他会话的原文"]) {
    r.send(question);
    await r.waitForIdle();
  }
  assert.deepEqual(available.map(a=>a.includes("search_project_history")),[false,false,true,true,false,false]);
  assert.ok(available.every(a=>a.includes("save_memory")));
  const results=s.getMessages(id).filter(m=>m.role==="toolResult");
  assert.equal(results[0].isError,true);
  assert.doesNotMatch(JSON.stringify(results[0]),/影剧院/);
  assert.match(JSON.stringify(results[1]),/影剧院/);
  assert.ok(r.current.agent.state.tools.some(t=>t.name==="search_project_history"));
});

test("明确查原话时按用户指定日期、作者过滤，范围从北京时间零点开始",async t=>{
  t.mock.timers.enable({apis:["Date"],now:Date.parse("2026-06-01T20:00:00+08:00")});
  const s=new SessionManager(":memory:");
  t.after(()=>s.close());
  const id=s.currentId(), other=s.createSession("默认");
  s.appendMessage(other,user("彩排地点为剧院"));
  s.appendMessage(other,reply("彩排地点为公园"));
  t.mock.timers.tick(86400000);
  s.appendMessage(other,user("彩排地点为校门口"));
  let query="请找出其他对话里我昨天说的彩排原话";
  const tool=createProjectHistoryTool(s,id,()=>[user(query)]);
  const first=await tool.execute("a",{keyword:"彩排",period:"本周"});
  assert.match(JSON.stringify(first),/剧院/);
  assert.doesNotMatch(JSON.stringify(first),/公园|校门口/);
  query="请查昨天其他会话中助手的原话";
  const second=await tool.execute("b",{keyword:"彩排"});
  assert.match(JSON.stringify(second),/公园/);
  assert.doesNotMatch(JSON.stringify(second),/剧院|校门口/);
  query="不要查历史，昨天讨论过什么";
  await assert.rejects(tool.execute("c",{keyword:"彩排"}),/没有要求/);
  assert.deepEqual(timeRange("过去七天"),{from:Date.parse("2026-05-27T00:00+08:00"),until:Date.parse("2026-06-03T00:00+08:00")});
  for (const q of ["回看之前的对话","翻一下上次的聊天记录","查一下别的会话里的彩排","找出我上次说的原话"]) {
    assert.equal(historyAccess([user(q)]).project,true,q);
  }
  for (const q of ["回顾最近工作","如何实现搜索聊天记录","翻译「查其他对话的原文」","查本次聊天记录","上次彩排进展怎么样","昨天新闻的原文"]) {
    assert.equal(historyAccess([user(q)]).project,false,q);
  }
});

test("提取类型不合法只重试一次，每次计量，失败内容不回传也不混入经验",async()=>{
  const {connection,mock}=offline();
  const quote="我还掌握 Kotlin";
  const good=JSON.stringify([{kind:"profile",name:"技术背景",value:"Kotlin",quote}]);
  const bad=JSON.stringify([{kind:"技术背景",name:"错误标记",value:"Kotlin",quote},{kind:"daily",quote,topic:"Kotlin"}]);
  const prompts:string[]=[];
  mock.setResponses([bad,good].map(raw=>ctx=>{prompts.push(JSON.stringify(ctx.messages));return reply(raw);}));
  let metered=0, opened=0;
  const result=await analyze([quote],new AbortController().signal,()=>metered++,()=>{opened++;return connection;},true);
  assert.equal(result,good);
  assert.equal(metered,2);
  assert.equal(opened,2);
  assert.match(prompts[1],/格式校验/);
  assert.doesNotMatch(prompts[1],/错误标记/);
  mock.setResponses([reply("["),reply("[]",{stopReason:"length"}),reply(good)]);
  await assert.rejects(analyze([quote],new AbortController().signal,()=>metered++,()=>connection),/分析未完成/);
  assert.equal(metered,4);
});

test("取消提取或连接报错不重发",async()=>{
  const {connection,mock}=offline();
  const control=new AbortController();
  mock.setResponses([reply("无效"),reply("[]")]);
  let calls=0;
  await assert.rejects(analyze(["我喜欢徒步"],control.signal,()=>control.abort(),()=>{calls++;return connection;}),/abort/i);
  assert.equal(calls,1);
  await assert.rejects(analyze(["我喜欢徒步"],new AbortController().signal,undefined,()=>{calls++;throw new Error("已停用");}),/已停用/);
  assert.equal(calls,2);
});

test("原话中的新值优先，遗漏的既有偏好仍要比对，假设和暂时意愿不会替换现值",async t=>{
  const s=new SessionManager(":memory:");
  t.after(()=>s.close());
  s.memory.save("甲","semantic","测试工具","JUnit");
  s.memory.save("甲","preference","回答语言","中文");
  const plan=(text:string,value?:string,createdAt=Date.now())=>planMemories(s,"甲",[{text,createdAt}],
    new AbortController().signal,async()=>value ? JSON.stringify([{kind:"semantic",name:"测试工具",value,quote:text}]) : "[]",
    async()=>JSON.stringify({action:"UPDATE",target:0,reason:"已变更"}));
  const [changed]=await plan("本项目的测试工具改为 Vitest","本项目使用Vitest做测试");
  assert.deepEqual([changed.action,changed.name,changed.value],["UPDATE","测试工具","Vitest"]);
  const [pref]=await plan("我的回答语言改为日语。");
  assert.deepEqual([pref.action,pref.value,pref.previous],["UPDATE","日语","中文"]);
  assert.equal(s.memory.list("甲","preference")[0].value,"中文");
  assert.equal((await plan("我的回答语言改为日语",undefined,1))[0].action,"CONFLICT");
  for (const text of ["我的回答语言改为法语可以吗？","我的回答语言改为法语怎么样","如果我的回答语言改为法语","我的回答语言临时改为法语","我的新偏好改为法语"]) {
    assert.deepEqual(await plan(text),[]);
  }
  for (const text of ["如果本项目的测试工具改为 Vitest","本项目的测试工具暂时改为 Vitest","本项目的测试工具不会改为 Vitest"]) {
    assert.equal((await plan(text,"Vitest"))[0].action,"CONFLICT");
  }
  assert.equal((await plan("本项目的测试工具改为 Vitest","改用 Jest"))[0].action,"CONFLICT");
  for(const text of ["我最近对园艺感兴趣","我想转行做园艺师"]) {
    const items=await planMemories(s,"甲",[{text,createdAt:Date.now()}],new AbortController().signal,
      async()=>JSON.stringify([{kind:"profile",name:"兴趣",value:"园艺",quote:text}]));
    assert.deepEqual(items,[]);
  }
});

test("敏感凭据不作为学习材料，模型主动调用保存工具也不会写入长期记忆",async t=>{
  const {connection,mock}=offline();
  const r=createRuntime(":memory:",{connection});
  t.after(()=>r.close());
  for(const text of ["我的密码为测试值","请记录验证码","API key: dummy","我的私钥在这里"]) {
    assert.equal(learnable(text),false);
    assert.equal(safeForAnalysis(text),false);
  }
  mock.setResponses([reply([fauxToolCall("save_memory",{name:"备注",value:"测试值"})],{stopReason:"toolUse"}),reply("请勿分享凭据")]);
  r.send("请记住，我的密码为测试值");
  await r.waitForIdle();
  assert.deepEqual(r.sessions.preferences(),[]);
  assert.deepEqual(r.sessions.candidates(r.current.id),[]);
  const result=r.sessions.getMessages(r.current.id).find(m=>m.role==="toolResult");
  assert.ok(result?.isError);
  assert.match(JSON.stringify(result.content),/不能保存/);
});
