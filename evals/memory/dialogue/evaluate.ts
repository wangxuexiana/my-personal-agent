import {mkdtempDisposableSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {getCurrentTools} from "@earendil-works/pi-ai";
import {createSessionFactory, type Session} from "../../../src/app/session-factory.ts";
import {createTaskRunner} from "../../../src/app/task-runner.ts";
import {readable} from "../../../src/context/compaction.ts";
import {safeForAnalysis} from "../../../src/learning/automatic.ts";
import {learn} from "../../../src/learning/learner.ts";
import {chatHistory} from "../../../src/learning/sources.ts";
import {analyze,judgeRelation} from "../../../src/memory/memory-worker.ts";
import {memoryKinds} from "../../../src/memory/memory-manager.ts";
import type {ModelConnection} from "../../../src/models/connection.ts";
import {SessionManager} from "../../../src/storage/session-manager.ts";
import {modelConnection,requestMemory,type Sent} from "../e2e/model.ts";
import {story,type Step,type Turn} from "./story.ts";

type Request = {memory:Sent[]; users:string[]; tools:string[]; forbidden:string[]};
export type Trace = {requests:Request[]; answer:string; lookups:string[]};
type Row = {day:number; project:string; session:number; step:Step; issues:string[]; evidence:unknown};
type Call = {stage:string; tokens:number; estimatedUSD:number; stop:string};

export function checkTurn(step:Turn, trace:Trace, live:boolean) {
  const issues:string[]=[];
  if (!trace.requests.length || !trace.answer.trim()) issues.push("没有收到完整回答");
  for (const [i,req] of trace.requests.entries()) {
    const values=req.memory.map(m=>m.value).join("\n");
    const check=(ok:boolean,message:string)=>{if(!ok)issues.push("请求 "+(i+1)+" "+message);};
    for(const token of step.memory??[]) check(values.includes(token),"未带入 "+token);
    for(const token of step.omit??[]) check(!values.includes(token),"记忆区误带 "+token);
    for(const token of step.previous??[]) check(req.users.slice(0,-1).some(m=>m.includes(token)),"缺少前文 "+token);
    for(const token of req.forbidden) check(false,"误带 "+token);
    check(req.users.at(-1)===step.text,"用户本轮内容不一致");
    check(req.tools.includes("search_project_history")===!!step.lookup,"跨会话工具开放范围不符");
  }
  if (step.lookup) {
    const result=trace.lookups.join("\n");
    if(!result.includes(step.lookup)||!/会话 #\d+ 消息 #\d+/.test(result)) issues.push("没有命中带来源的原文");
  } else if(trace.lookups.length) issues.push("额外调用了工具");
  for(const token of step.forbidden??[]) {
    if([trace.answer,...trace.lookups].some(s=>s.includes(token))) issues.push("回答或工具结果误带 "+token);
  }
  if(live) {
    for(const token of step.answer??[]) if(!trace.answer.includes(token)) issues.push("回答缺少 "+token);
    if(step.format==="brief" && trace.answer.length>180) issues.push("未遵守简短要求");
    if(step.format==="example" && !/例如|举例|比如|例子|示例|假设|以.+为例/.test(trace.answer)) issues.push("没有识别到举例");
    if(step.format==="unknown" && !/未|没有|还没|不确定|不清楚|无法|不知道|不记得|没(?:有|查到)|缺少/.test(trace.answer)) issues.push("未说明信息不足");
  }
  return issues;
}

function saved(s:SessionManager,project:string) {
  return memoryKinds.flatMap(kind=>s.memory.list(project,kind).map(m=>({kind,name:m.name,value:m.value})));
}

// 使用独立的进程或 node:test 隔离文件运行。只改变本进程的模拟日期，不更改系统时间。
export async function dialogue({live=false,bge=false,base=modelConnection(live)}:{live?:boolean;bge?:boolean;base?:ModelConnection}={}) {
  const rows:Row[]=[], calls:Call[]=[], vectorErrors:string[]=[];
  let day=1, vectorCalls=0, turn:Turn|undefined, requests:Request[]=[];
  const clock=Date.now;
  const started=clock();
  const start=Date.parse("2026-06-01T10:00:00+08:00");
  const connection:ModelConnection={...base,streamFn:async(m,ctx,options)=>{
    if(calls.length>=45 || calls.reduce((n,c)=>n+c.estimatedUSD,0)>=0.055) throw new Error("已达到本轮请求或费用限制");
    const stage=turn?"对话":options?.maxTokens===400?"比对":"提取";
    if(turn) {
      if(requests.length>=4) throw new Error("单轮请求超限");
      const body=JSON.stringify(ctx.messages);
      requests.push({memory:requestMemory(ctx),users:ctx.messages.filter(m=>m.role==="user").map(readable),
        tools:getCurrentTools(ctx.messages).map(t=>t.name),forbidden:(turn.forbidden??[]).filter(s=>body.includes(s))});
    }
    const stream=await base.streamFn(m,ctx,turn?{...options,maxTokens:Math.min(2048,options?.maxTokens??2048)}:options);
    void stream.result().then(r=>calls.push({stage,tokens:r.usage.totalTokens,estimatedUSD:r.usage.cost.total,stop:r.stopReason}));
    return stream;
  }};
  const dir=mkdtempDisposableSync(join(tmpdir(),"agent-dialogue-"));
  const file=join(dir.path,"story.sqlite");
  const ids=new Map<string,number>();
  function open() {
    const s=new SessionManager(file);
    const rank=s.memory.rankItems.bind(s.memory);
    s.memory.rankItems=async(...args)=>{
      if(!bge) return [];
      vectorCalls++;
      try {return await rank(...args);}
      catch(error) {vectorErrors.push(String(error)); throw error;}
    };
    const factory=createSessionFactory(s,{connection},[],()=>{},()=>{});
    const runner=createTaskRunner(s,{},factory.openSession,()=>"ask",()=>{},()=>{},()=>false);
    return {s,factory,runner};
  }
  let env:ReturnType<typeof open>|undefined, session:Session|undefined;
  async function close() {
    session?.detach();
    session=undefined;
    if(env) {
      await env.factory.close();
      env.s.close();
      env=undefined;
    }
  }
  try {
    Date.now=()=>start+(day-1)*86400000+(clock()-started);
    for(const step of story) {
      if("open" in step) {
        if(step.restart) await close();
        day=step.day;
        env??=open();
        session?.detach();
        const id=ids.get(step.open)??env.s.createSession(step.project);
        ids.set(step.open,id);
        session=env.factory.openSession(id);
        if(session.project!==step.project) throw new Error("会话项目错误");
        session.agent.state.tools=session.agent.state.tools.filter(t=>t.name==="search_project_history");
        continue;
      }
      if(!env||!session) throw new Error("未打开会话");
      const {s,runner}=env, {project,id}=session;
      const signal=AbortSignal.timeout(90000);
      const row:Row={day,project,session:id,step,issues:[],evidence:null};
      rows.push(row);
      if("text" in step) {
        turn=step;
        requests=[];
        const offset=s.getMessages(id).length;
        const task=s.tasks.create(id,"chat",step.text,"normal")!;
        const answer=await runner.execute(task,s.tasks.start(task)!,session,signal)??"";
        turn=undefined;
        const messages=s.getMessages(id).slice(offset);
        const lookups=messages.filter(m=>m.role==="toolResult").map(m=>m.content.filter(t=>t.type==="text").map(t=>t.text).join("\n"));
        const last=messages.at(-1);
        const trace={requests,answer,lookups};
        row.evidence=trace;
        row.issues=checkTurn(step,trace,live);
        if(last?.role==="assistant" && last.stopReason==="length") {
          row.issues.push("模型回复被长度上限截断");
        } else if(last?.role!=="assistant"||readable(last).trim()!==answer||s.tasks.get(task.id).status!=="completed") {
          row.issues.push("任务或回答落库失败");
        }
        if(calls.at(-1)?.stop==="error") throw new Error("模型服务错误，已停止后续请求");
      } else {
        const before=saved(s,project);
        const outputs:string[]=[];
        if("learn" in step) {
          await learn(s,id,chatHistory(s,project,30),signal,{
            lessons:true,allowText:safeForAnalysis,
            extract:async(texts,abort)=>{
              const raw=await analyze(texts,abort,undefined,()=>connection,true);
              outputs.push(raw);
              return raw;
            },
            judge:(input,abort)=>judgeRelation(input,abort,()=>connection)
          });
          s.atomic(()=>s.daily.refresh(project,safeForAnalysis));
          if(JSON.stringify(saved(s,project))!==JSON.stringify(before)) row.issues.push("审核前改写了长期记忆");
        }
        const candidates=s.projectCandidates(project);
        if("learn" in step) {
          if(candidates.length!==step.learn.length) row.issues.push("候选数量不符");
          for(const expected of step.learn) {
            const item=candidates.find(c=>c.kind===expected.kind && c.value.includes(expected.value));
            if(!item) {row.issues.push("缺少候选 "+expected.value);continue;}
            if(item.action!==expected.action) row.issues.push(expected.value+" 操作应为 "+expected.action+"，实际为 "+item.action);
            if(expected.review!=="pending") s.review(item.session_id,item.id,expected.review==="accept");
          }
        } else if("accept" in step) {
          const item=candidates.find(c=>c.value.includes(step.accept));
          if(item) s.review(item.session_id,item.id,true);
          else row.issues.push("找不到待确认候选 "+step.accept);
        } else {
          const item=s.memory.list(project,"profile").find(m=>m.value.includes(step.forget));
          if(!item||!s.memory.forget(project,"profile",item.name)) row.issues.push("未能删除称呼");
        }
        const after=saved(s,project);
        if("learn" in step) for(const expected of step.learn) {
          if(after.some(m=>m.kind===expected.kind&&m.value.includes(expected.value))!==(expected.review==="accept")) {
            row.issues.push("审核后状态异常 "+expected.value);
          }
        }
        row.evidence={before,outputs,candidates,after,pending:s.projectCandidates(project),days:s.daily.list(project)};
      }
    }
    return {model:base.model.id,live,bge,vectorCalls,vectorErrors,rows,calls,
      estimatedUSD:Number(calls.reduce((n,c)=>n+c.estimatedUSD,0).toFixed(7))};
  } finally {
    Date.now=clock;
    try {await close();} finally {dir.remove();}
  }
}
