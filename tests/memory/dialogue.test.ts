import test from "node:test";
import assert from "node:assert/strict";
import {checkTurn,dialogue} from "../../evals/memory/dialogue/evaluate.ts";
import {SessionManager} from "../../src/storage/session-manager.ts";
import {learn} from "../../src/learning/learner.ts";
import {chatHistory} from "../../src/learning/sources.ts";
import {safeForAnalysis} from "../../src/learning/automatic.ts";
import {temporaryPreference} from "../../src/memory/preference-context.ts";

test("八天连续对话经过两项目、三次重开、审核和删除，检查每次请求",async()=>{
  const clock=Date.now;
  const {rows,vectorCalls}=await dialogue();
  assert.equal(Date.now,clock);
  assert.equal(vectorCalls,0);
  assert.equal(rows.filter(r=>"text" in r.step).length,27);
  assert.equal(new Set(rows.map(r=>r.session)).size,10);
  assert.equal(new Set(rows.map(r=>r.project)).size,2);
  assert.deepEqual(rows.filter(r=>r.issues.length),[]);
});

test("多轮评分不会让最后一次正确请求掩盖前一轮越界，也会检查回答和前文",()=>{
  const req={memory:[],users:["分支是什么？"],tools:[],forbidden:[]};
  const issues=checkTurn({text:"分支是什么？",forbidden:["其他项目值"],answer:["当前值"],previous:["限定发布环境"]},
    {requests:[{...req,forbidden:["其他项目值"]},req],answer:"其他项目值",lookups:[]},true);
  assert.match(issues.join(" "),/请求 1 误带/);
  assert.match(issues.join(" "),/缺少前文/);
  assert.match(issues.join(" "),/回答或工具结果误带/);
  assert.match(issues.join(" "),/回答缺少/);
});

test("同一候选的多条来源都不能借每日回顾绕过审核，拒绝后也不恢复",async t=>{
  const s=new SessionManager(":memory:");
  t.after(()=>s.close());
  const id=s.currentId(), project=s.projectOf(id);
  const first="测试服务约定用灰度通道",second="开发工作统一走灰度通道",normal="讨论借阅流程设计";
  for(const content of [first,second,normal]) s.appendMessage(id,{role:"user",content,timestamp:Date.now()});
  await learn(s,id,chatHistory(s,project,30),new AbortController().signal,{
    lessons:true,extract:async()=>JSON.stringify([
      {kind:"semantic",name:"通道",value:"灰度通道",quote:first,quotes:[second]},
      {kind:"daily",quote:first,topic:"灰度通道"},
      {kind:"daily",quote:normal,topic:"借阅流程设计"}
    ])
  });
  const refresh=()=>s.atomic(()=>s.daily.refresh(project,safeForAnalysis));
  refresh();
  const [c]=s.candidates(id);
  assert.equal(c.mentions,2);
  assert.deepEqual(s.daily.list(project).map(d=>d.summary),["借阅流程设计"]);
  s.review(id,c.id,false);
  refresh();
  assert.deepEqual(s.daily.list(project).map(d=>d.summary),["借阅流程设计"]);
  assert.equal(s.daily.sources(project,s.daily.list(project)[0].id).length,1);
  assert.equal(s.getMessages(id).length,3);
});

test("模型把临时指令误认成通用偏好时，跳过这一项，保留同批项目变更和每日讨论主题",async t=>{
  const s=new SessionManager(":memory:");
  t.after(()=>s.close());
  const id=s.currentId(),project=s.projectOf(id);
  s.memory.save(project,"semantic","发布分支","maple-v1");
  for(const content of ["教我缓存的作用，这次只给结论","本项目的发布分支改为 maple-v2"]) {
    s.appendMessage(id,{role:"user",content,timestamp:Date.now()});
  }
  await learn(s,id,chatHistory(s,project,30),new AbortController().signal,{
    lessons:true,extract:async()=>JSON.stringify([
      {kind:"preference",name:"回答风格",value:"这次只给结论",quote:"这次只给结论"},
      {kind:"semantic",name:"发布分支",value:"maple-v2",quote:"本项目的发布分支改为 maple-v2"},
      {kind:"daily",topic:"缓存的作用",quote:"教我缓存的作用"}
    ]),judge:async()=>JSON.stringify({action:"UPDATE",target:0,reason:"明确变更"})
  });
  s.atomic(()=>s.daily.refresh(project,safeForAnalysis));
  assert.deepEqual(s.candidates(id).map(c=>c.value),["maple-v2"]);
  assert.deepEqual(s.daily.list(project).map(d=>d.summary),["缓存的作用"]);
  const mixed="我通常喜欢详细回答，这次只给结论";
  assert.equal(temporaryPreference(mixed,"只给结论"),true);
  assert.equal(temporaryPreference(mixed,"详细回答"),false);
});

test("更新回顾筛选后清除旧自动摘录的无效来源，保留用户手动修订",t=>{
  const s=new SessionManager(":memory:");
  t.after(()=>s.close());
  const id=s.currentId(),project=s.projectOf(id);
  for(const content of ["讨论检索排序","讨论借阅流程"]) s.appendMessage(id,{role:"user",content,timestamp:Date.now()});
  s.finishBatch(s.nextBatch(Date.now(),2,0)!,[]);
  const refresh=(allow:(s:string)=>boolean)=>s.atomic(()=>s.daily.refresh(project,allow));
  refresh(()=>true);
  const initial=s.daily.list(project)[0];
  assert.equal(s.daily.sources(project,initial.id).length,2);
  refresh(text=>text.includes("借阅"));
  assert.equal(s.daily.sources(project,initial.id).length,1);
  refresh(()=>false);
  assert.equal(s.daily.list(project).length,0);
  refresh(()=>true);
  const edited=s.daily.list(project)[0];
  s.daily.change(project,edited.id,edited.revision,"用户校对过的内容");
  refresh(()=>false);
  assert.equal(s.daily.list(project)[0].summary,"用户校对过的内容");
});
