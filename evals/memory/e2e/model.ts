import {createModels, fauxAssistantMessage as reply, fauxProvider, fauxToolCall,
  type TranscriptContext} from "@earendil-works/pi-ai";
import type { ModelConnection } from "../../../src/models/connection.ts";
import {deepSeek} from "../../../src/models/deepseek.ts";
import type { Comparison } from "../../../src/memory/memory-consolidation.ts";
import {readable} from "../../../src/context/compaction.ts";

export type Sent = {name:string;value:string;type:string;via:string};

function systemText(ctx:TranscriptContext) {
  return ctx.messages.filter(m=>m.role==="system").map(m=>typeof m.content==="string"?
    m.content:m.content.map(part=>part.text).join("")).join("\n");
}

// 直接检查交给模型的原始上下文，不从评测答案或预算报告反推发出了哪些记忆。
export function requestMemory(ctx:TranscriptContext): Sent[] {
  const line=systemText(ctx).split("\n").find(line=>line.startsWith("长期记忆（"));
  return line ? JSON.parse(line.slice(line.indexOf("["))) : [];
}

// 离线替身只读模型请求。使用有限的句式模拟模型，测试证据校验、冲突决策和真实的存储/召回链路。
function extract(quote:string) {
  if (/如果|假如|举个例子|朋友说|打算|想转行|感兴趣/.test(quote)) return [];
  const rules:[RegExp,string,string][]=[
    [/^我在(.+大学)读/,"profile","学校"],
    [/^我叫(.+)/,"profile","称呼"],
    [/^我长期住在(.+)/,"profile","常住城市"],
    [/^我(?:已经转行做|现在已经是)(.+)/,"profile","职业"],
    [/^我(?:还|也)?(?:掌握|熟悉)\s*(.+)/,"profile","技术背景"],
    [/^我(?:希望|喜欢|习惯).+时回答(.+)/,"preference","回答风格"],
    [/^我的回答语言(?:是|改为)(.+)/,"preference","回答语言"],
  ];
  for(const [pattern,kind,name] of rules) {
    const value=quote.match(pattern)?.[1];
    if(value) return [{kind,name,value,quote}];
  }
  const field=quote.match(/^(我|本项目|当前项目|这个项目|这个仓库)的(.+?)(?:是|换成|改为)\s*(.+)/);
  if(!field) return [];
  return [{kind:field[1]==="我"?"profile":"semantic",name:field[2],value:field[3],quote}];
}

function respond(ctx:TranscriptContext) {
  const system=systemText(ctx);
  const last=ctx.messages.at(-1)!;
  const prompt=readable(last);
  if(system.startsWith("提取值得长期保留")) {
    const texts:string[]=JSON.parse(prompt);
    return reply(JSON.stringify(texts.flatMap(extract)));
  }
  if(system.startsWith("判断 incoming")) {
    const {incoming}:Comparison=JSON.parse(prompt);
    const action=/改为|换成|转行|现在已经是/.test(incoming.quote)?"UPDATE":
      /还熟悉|也掌握/.test(incoming.quote)?"MERGE":"CONFLICT";
    return reply(JSON.stringify({action,target:0,reason:"离线关系判断"}));
  }
  if(last.role==="toolResult") {
    return reply(last.content.filter(p=>p.type==="text").map(p=>p.text).join("\n"));
  }
  const keyword=prompt.match(/其他会话.*?关于「(.+?)」/)?.[1];
  if(keyword) {
    const period=prompt.match(/昨天|前天|今天|本周|上周|上个月/)?.[0];
    return reply([fauxToolCall("search_project_history",period?{keyword,period}:{keyword})],{stopReason:"toolUse"});
  }
  // 回读实际收到的证据，不能据此宣称语言模型会正确理解内容。
  return reply(requestMemory(ctx).map(m=>m.value).join("\n")||"没有可用的记忆。");
}

export function modelConnection(live:boolean):ModelConnection {
  if(live) {
    if(!process.env.DEEPSEEK_API_KEY?.trim()) throw new Error("实测需要显式配置 DEEPSEEK_API_KEY。");
    const {models,model}=deepSeek();
    return {model,streamFn:(m,ctx,opts)=>models.streamSimple(m,ctx,{...opts,maxRetries:0})};
  }
  const models=createModels();
  const mock=fauxProvider({provider:"memory-offline",models:[{id:"evidence-reader",reasoning:false}]});
  models.setProvider(mock.provider);
  return {model:mock.getModel(),streamFn:(m,ctx,opts)=>{
    mock.setResponses([respond]);
    return models.streamSimple(m,ctx,opts);
  }};
}
