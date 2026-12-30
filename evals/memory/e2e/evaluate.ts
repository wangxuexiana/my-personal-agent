import {fauxAssistantMessage} from "@earendil-works/pi-ai";
import {createSessionFactory} from "../../../src/app/session-factory.ts";
import {createTaskRunner} from "../../../src/app/task-runner.ts";
import {learn} from "../../../src/learning/learner.ts";
import {chatHistory} from "../../../src/learning/sources.ts";
import {safeForAnalysis} from "../../../src/learning/automatic.ts";
import {analyze,judgeRelation} from "../../../src/memory/memory-worker.ts";
import {memoryKinds} from "../../../src/memory/memory-manager.ts";
import type {ModelConnection} from "../../../src/models/connection.ts";
import {SessionManager} from "../../../src/storage/session-manager.ts";
import {readable} from "../../../src/context/compaction.ts";
import {requestMemory, type Sent} from "./model.ts";
import type {Scenario} from "./cases.ts";

type Call={name:string;args:unknown;result?:string;error?:boolean};
type Hit={name:string;value:string;via:string;score?:number};

export class EvaluationError extends Error {
  partial:object;
  constructor(message:string,partial:object) {
    super(message);
    this.partial=partial;
  }
}
function saved(s:SessionManager) {
  return memoryKinds.flatMap(kind=>s.memory.list("甲",kind).map(m=>({kind,name:m.name,value:m.value})));
}

function history(s:SessionManager,c:Scenario,now:number) {
  for(const [text,ago=0,project="甲",role="user"] of c.messages??[]) {
    const id=role==="task"?s.taskSession("timer",project):s.createSession(project);
    const timestamp=now-ago*86400000;
    // 历史消息以入库时刻分日，临时模拟写入时钟，作用域内没有异步操作。
    const clock=Date.now;
    try {
      Date.now=()=>timestamp;
      s.appendMessage(id,role==="assistant"?fauxAssistantMessage(text):{role:"user",content:text,timestamp});
    } finally { Date.now=clock; }
    if(c.daily && role==="user") s.learning.recordChat(project,s.messageIds(id,0)[0],timestamp);
  }
  if(c.daily) s.atomic(()=>s.daily.refresh("甲",safeForAnalysis,now));
}

export async function evaluate(c:Scenario,model:ModelConnection,bge:boolean) {
  const s=new SessionManager(":memory:");
  const signal=AbortSignal.timeout(100_000);
  const requests:Sent[][]=[], tools:Call[]=[], recalled:Hit[][]=[], assembled:Sent[][]=[];
  const vectorErrors:string[]=[];
  let vectorCalls=0;
  const analysis:{input:string[];raw?:string;decision?:string}={input:[]};
  let phase="准备";
  try {
    const source=s.createSession("甲");
    for(const [kind,name,value,project="甲"] of c.seed??[]) s.memory.save(project,kind,name,value);
    history(s,c,Date.now());
    const before=saved(s);
    const rank=s.memory.rankItems.bind(s.memory);
    s.memory.rankItems=async (...args)=>{
      if(!bge) return [];
      vectorCalls++;
      try { return await rank(...args); }
      catch(error) {
        vectorErrors.push(String(error));
        throw error;
      }
    };

    if(c.input) {
      phase="提取";
      s.appendMessage(source,{role:"user",content:c.input,timestamp:Date.now()});
      await learn(s,source,chatHistory(s,"甲",30),signal,{
        allowText:safeForAnalysis,
        extract:async(texts,abort)=>{
          analysis.input=texts;
          return analysis.raw=await analyze(texts,abort,undefined,()=>model);
        },
        judge:async(input,abort)=>{
          phase="冲突判断";
          return analysis.decision=await judgeRelation(input,abort,()=>model);
        },
      });
    }
    const candidates=s.projectCandidates("甲");
    const preReview=saved(s);
    phase="审核";
    if(c.review==="accept"||c.review==="reject") {
      for(const item of candidates) s.review(source,item.id,c.review==="accept");
    }
    const pending=s.projectCandidates("甲");
    const after=saved(s);
    const days=s.daily.list("甲").map(d=>({day:d.day,summary:d.summary}));
    phase="检索与回答";
    const recall=s.memory.recall.bind(s.memory);
    s.memory.recall=async (...args)=>{
      const result=await recall(...args);
      recalled.push([
        ...result.pinned.map(({name,value})=>({name,value,via:"常驻或场景"})),
        ...result.hits.map(({item,via,score})=>({name:item.name,value:item.value,via,score})),
      ]);
      return result;
    };
    const connection:ModelConnection={...model,streamFn:(m,ctx,opts)=>{
      if(requests.length>=4) throw new Error("单题对话请求次数超限");
      requests.push(requestMemory(ctx));
      return model.streamFn(m,ctx,{...opts,maxTokens:Math.min(1200,opts?.maxTokens??1200)});
    }};
    const contextBudget=c.budget===undefined?undefined:{groups:{memory:{base:c.budget,max:c.budget}}};
    const factory=createSessionFactory(s,{connection,contextBudget},[],()=>{},()=>{});
    const session=factory.openSession(s.createSession("甲"));
    const {agent}=session;
    try {
      // 保留真实 Pi 请求、工具权限、消息持久化和预算处理。题目只能接触本题的内存库。
      agent.state.tools=agent.state.tools.filter(t=>t.name==="search_project_history");
      const fit=agent.budget.fit.bind(agent.budget);
      agent.budget.fit=(...args)=>{
        assembled.push(args[2].memory.items.map(line=>JSON.parse(line)));
        return fit(...args);
      };
      const runner=createTaskRunner(s,{},factory.openSession,()=>"ask",()=>{},()=>{},()=>false);
      const task=s.tasks.create(session.id,"chat",c.question,"normal")!;
      const answer=await runner.execute(task,s.tasks.start(task)!,session,signal);
      const messages=s.getMessages(session.id);
      for(const message of messages) {
        if(message.role==="assistant") for(const part of message.content) {
          if(part.type==="toolCall") tools.push({name:part.name,args:part.arguments});
        }
        if(message.role==="toolResult") {
          const call=tools.find(t=>t.name===message.toolName && t.result===undefined);
          if(call) {
            call.result=message.content.filter(p=>p.type==="text").map(p=>p.text).join("\n");
            call.error=message.isError;
          }
        }
      }
      const last=messages.at(-1);
      return {analysis,candidates,pending,before,preReview,after,days,recalled,assembled,requests,tools,
        answer:answer??"",savedReply:last?.role==="assistant"?readable(last):"",
        selected:agent.sentMemory.map(line=>JSON.parse(line) as Sent),
        vectorCalls,vectorErrors,status:s.tasks.get(task.id).status};
    } finally {
      session.detach();
      await factory.close();
    }
  } catch(error) {
    throw new EvaluationError(phase+"异常，"+(error instanceof Error?error.message:String(error)),
      {phase,analysis,candidates:s.projectCandidates("甲"),saved:saved(s),recalled,assembled,requests,tools,vectorCalls,vectorErrors});
  } finally {s.close();}
}
export type Trace=Awaited<ReturnType<typeof evaluate>>;
