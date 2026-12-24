import assert from "node:assert/strict";
import test from "node:test";
import { SessionManager } from "../../src/storage/session-manager.ts";
import { digest, day } from "../../src/storage/learning-store.ts";
import { lastBusiness, runBusiness, verifiedObservations } from "../../src/learning/business.ts";
import { collectBusiness, dataset, excerpt } from "../../src/integrations/feishu/business.ts";
import { automatic, automaticPass, setAutomatic } from "../../src/learning/automatic.ts";
import { learningCommands } from "../../src/cli/commands/learning.ts";

const signal=new AbortController().signal;
const topic={name:"核对进度",value:"近期会核对交付进度。",advice:"先核对当前进度。",ids:[0,1,2]};
test("共同材料或他人发言不能独立生成画像，也不允许用重复证据凑次数",()=>{
  const g=dataset(Date.now());
  g.add("私聊","self","a","我先确认进度");
  g.add("私聊","other","b","我很喜欢 Java");
  g.add("会议","shared","c","重点讨论 Java");
  g.add("私聊","self","d","我先确认进度");
  assert.deepEqual(verifiedObservations(g.samples,[topic,{...topic,ids:[0,0,1,9]},{...topic,ids:[0,3]}]),[]);
  assert.equal(excerpt("机密材料"),"");
  assert.equal(excerpt("验证码 123456"),"");
  assert.equal(excerpt("联系 alice@example.com 13900000000"),"联系");
});

test("综合分析同时引用两端证据，不存原文，不重复扣费，项目相互隔离",async t=>{
  const s=new SessionManager(":memory:");
  t.after(()=>s.close());
  const id=s.createSession("甲");
  s.appendMessage(id,{role:"user",content:"我再确认交付进度",timestamp:Date.now()});
  s.appendMessage(s.createSession("乙"),{role:"user",content:"不同项目",timestamp:Date.now()});
  const make=()=>{
    const g=dataset(Date.now());
    g.add("群内提及","other","1","这周要交付");
    g.add("私聊","self","2","进度需要核对");
    return g;
  };
  const first=await runBusiness(s,id,"acct",signal,make(),async samples=>{
    assert.deepEqual(samples.map(x=>x.author),["self","self","other"]);
    return {items:[topic],tokens:100,estimatedUSD:0.001};
  });
  assert.equal(first.submitted,3);
  assert.equal(first.candidates,1);
  assert.equal(lastBusiness(s,id,"acct")?.tokens,100);
  const [item]=s.candidates(id);
  assert.equal(item.mentions,2);
  assert.doesNotMatch(JSON.stringify(item),/这周要交付|进度需要核对/);
  assert.match(s.learning.evidence(item.id),/终端.*私聊.*群内提及/);
  assert.equal(s.memory.list("甲","episodic").length,0);
  s.review(id,item.id,false);
  const next=await runBusiness(s,id,"acct",signal,make(),async()=>assert.fail("重复付费"));
  assert.equal(next.submitted,0);
  assert.equal(s.candidates(id).length,0);
  setAutomatic(s,{id,account:"acct",enabled:true,business:true},0);
  await learningCommands(s,true).command(id,["business","off"]);
  assert.equal(automatic(s)?.business,false);
  assert.equal(automatic(s)?.enabled,true);
});

test("限制飞书只读范围，复核身份，排除密级文档，邮件分开标注，空数据与失败区分",async()=>{
  let calls=0;
  const mock=async (identity:"user"|"bot",args:string[])=>{
    assert.equal(identity,"user");
    calls++;
    const path=args[2];
    if(path?.endsWith("user_info"))return {open_id:"ou_test"};
    if(path?.endsWith("messages/search"))return {has_more:false,items:[],notice:"restricted"};
    if(args[0]==="mail")return args[1]==="+triage"?{messages:[{message_id:"x"}],has_more:false}:
      {messages:[{message_id:"x",message_state_text:"received",body_plain_text:"会议记录",subject:"情况"}]};
    if(args[0]==="docs")return {results:[{entity_type:"DOC",result_meta:{doc_types:"DOCX",token:"abc",update_time:Math.floor(Date.now()/1000)-30}}]};
    if(args[0]==="drive")return {metas:[{doc_token:"abc",title:"表",sec_label_name:"内部"}]};
    if(args[0]==="task")return {items:[]};
    throw new Error("no data");
  };
  await assert.rejects(collectBusiness("wrong",Date.now()-day,signal,mock),/账号不一致/);
  assert.equal(calls,1);
  const {samples,coverage}=await collectBusiness(digest("ou_test"),Date.now()-day,signal,mock);
  assert.equal(samples.length,1);
  assert.equal(samples[0].author,"other");
  assert.ok(coverage["文档"].limited);
  assert.equal(coverage["文档"].failed,0);
  assert.equal(coverage["任务"].failed,0);
  assert.equal(coverage["会议"].failed,1);
  assert.ok(coverage["私聊"].limited);
});

test("综合回顾后半小时的增量轮不重复综合调用，单独关闭综合模式后基础学习仍运行",async t=>{
  const s=new SessionManager(":memory:");
  t.after(()=>s.close());
  const id=s.currentId();
  const input=dataset(Date.now());
  input.add("私聊","self","one","我今天核对了进度");
  input.add("本人群聊","self","two","我要再核对一下进度");
  const first=await runBusiness(s,id,"acct",signal,input,async()=>({items:[],tokens:30,estimatedUSD:0.001}));
  setAutomatic(s,{enabled:true,id,account:"acct",business:true},0);
  const cloud={name:"feishu",account:"acct",scope:"test",async read(){return {events:[],more:false,cursor:""};}};
  t.mock.timers.enable({apis:["Date"],now:first.at+1800000});
  const next=await automaticPass(s,signal,cloud,async()=>assert.fail("不应重复分析"));
  assert.equal(next?.calls,0);
  assert.equal(lastBusiness(s,id,"acct")?.at,first.at);
  assert.equal(automatic(s)?.business,true);
  await learningCommands(s,true).command(id,["business","off"]);
  t.mock.timers.tick(day*2);
  await automaticPass(s,signal,cloud,async()=>assert.fail());
  assert.equal(automatic(s)?.ok,true);
  assert.equal(automatic(s)?.business,false);
  assert.equal(lastBusiness(s,id,"acct")?.at,first.at);
});
