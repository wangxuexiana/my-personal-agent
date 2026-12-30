import {parseArgs} from "node:util";
import {mkdirSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {closeEmbeddings,localServer} from "../../../src/memory/embedding-client.ts";
import {dialogue,type Trace} from "./evaluate.ts";
import {story,type Step} from "./story.ts";

function label(step:Step) {
  if("text" in step) return step.text;
  if("learn" in step) return "提取与审核 · "+(step.learn.map(x=>x.review+" "+x.value).join("、")||"整理讨论内容");
  if("accept" in step) return "确认更新 "+step.accept;
  if("forget" in step) return "删除称呼 "+step.forget;
  return step.open;
}

const {values:{live,bge}}=parseArgs({options:{live:{type:"boolean",default:false},bge:{type:"boolean",default:false}}});
const createdAt=new Date().toISOString();
try {
  const vectorVersion=bge?(await localServer()).version:undefined;
  const result=await dialogue({live,bge});
  const {rows,vectorErrors,calls}=result;
  const turns=rows.filter(r=>"text" in r.step),actions=rows.filter(r=>!("text" in r.step));
  const score=(items:typeof rows)=>items.filter(r=>!r.issues.length).length+" / "+items.length;
  const summary="对话 "+score(turns)+"　学习和管理 "+score(actions)+"　模型请求 "+calls.length+" 次";
  const name=live?"deepseek":"offline";
  const dir=join(import.meta.dirname,"..","results","dialogue");
  mkdirSync(dir,{recursive:true});
  const stem=join(dir,createdAt.replaceAll(":","-")+"-"+name+(bge?"-bge":"-fts"));
  const lines=["# 八天连续对话评测","",summary,"",
    (live?"DeepSeek 真实回答，回答用关键词和篇幅做初筛，需要结合原文复核。":"离线模型回显实际收到的证据，不评价自然语言回答质量。"),
    "使用合成数据和独立临时 SQLite 库，按北京时间模拟八天。两个项目、十个会话，三次关闭并重新打开数据库。只注册待测的跨会话查询工具。各轮有关联，单个错误可能造成后续多轮失败。","",
    "本机向量调用 "+result.vectorCalls+" 次，异常 "+vectorErrors.length+" 次。"+
      (live?"按项目单价估算约 "+result.estimatedUSD+" 美元，实际以账单为准。":"未使用付费模型。"),"",
    "| 序号 | 天 | 项目 | 会话 | 操作 | 结果 |","| ---: | ---: | --- | ---: | --- | --- |",
    ...rows.map((r,i)=>"| "+[i+1,r.day,r.project,r.session,label(r.step),r.issues.join("，")||"通过"].join(" | ")+" |"),
    "","## 每轮证据",""];
  for(const [i,row] of rows.entries()) {
    lines.push("### "+(i+1)+" · "+label(row.step),"","第 "+row.day+" 天 · "+row.project+" · 会话 "+row.session,"");
    if(row.issues.length) lines.push("**未通过**　"+row.issues.join("，"),"");
    if("text" in row.step) {
      const {requests,answer,lookups}=row.evidence as Trace;
      for(const [n,req] of requests.entries()) lines.push("请求 "+(n+1)+" 带入的记忆","","~~~",
        req.memory.map(m=>m.type+" · "+m.name+"　"+m.value).join("\n")||"无","~~~","");
      if(lookups.length) lines.push("工具结果","","~~~",...lookups,"~~~","");
      lines.push("模型回答","","~~~",answer,"~~~","");
    } else lines.push("~~~json",JSON.stringify(row.evidence,null,2),"~~~","");
  }
  writeFileSync(stem+".json",JSON.stringify({createdAt,vectorVersion,story,...result},null,2)+"\n",{flag:"wx"});
  writeFileSync(stem+".md",lines.join("\n"),{flag:"wx"});
  console.log(summary,"本机向量调用",result.vectorCalls,"异常",vectorErrors.length,"估算美元",result.estimatedUSD);
  for(const row of rows) if(row.issues.length) console.log(label(row.step),row.issues);
  console.log(stem+".md");
  if(rows.some(r=>r.issues.length)||vectorErrors.length||bge&&!result.vectorCalls) process.exitCode=1;
} finally {closeEmbeddings();}
