import {parseArgs} from "node:util";
import {mkdirSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {closeEmbeddings,localServer} from "../../../src/memory/embedding-client.ts";
import {scenarios,groups,type Scenario} from "./cases.ts";
import {modelConnection} from "./model.ts";
import {evaluate,EvaluationError,type Trace} from "./evaluate.ts";
import {checkTrace,type Check} from "./score.ts";

type Result={scenario:Scenario;trace?:Trace;partial?:object;checks:Check[];ms:number;pass:boolean};

export function summary(results:Result[]) {
  const counts=(items:boolean[])=>({total:items.length,pass:items.filter(Boolean).length,fail:items.filter(ok=>!ok).length});
  const checks=results.flatMap(r=>r.checks);
  return {
    ...counts(results.map(t=>t.pass)),
    splits:Object.fromEntries(["regression","validation"].map(split=>[split,
      counts(results.filter(r=>r.scenario.split===split).map(r=>r.pass))])),
    groups:Object.fromEntries(Object.entries(groups).flatMap(([key,title])=>{
      const rows=results.filter(r=>r.scenario.group===key);
      return rows.length?[[title,counts(rows.map(r=>r.pass))]]:[];
    })),
    stages:Object.fromEntries([...new Set(checks.map(c=>c.stage))].map(stage=>
      [stage,counts(checks.filter(c=>c.stage===stage).map(c=>c.ok))])),
    failures:results.filter(r=>!r.pass).map(({scenario,checks})=>({id:scenario.id,question:scenario.question,
      issues:checks.filter(c=>!c.ok).map(c=>c.stage+" "+c.reason)})),
  };
}

export async function main(args:string[]) {
  const {values}=parseArgs({args,options:{live:{type:"boolean"},bge:{type:"boolean"},
    id:{type:"string"},group:{type:"string"},split:{type:"string"}}});
  const live=!!values.live, bge=!!values.bge;
  const cases=scenarios.filter(c=>(values.id===undefined||c.id===values.id) && (values.group===undefined||c.group===values.group)
    && (values.split===undefined||c.split===values.split));
  if(!cases.length) throw new Error("没有匹配的题，请核对 --id、--group 或 --split。");
  const model=modelConnection(live);
  const createdAt=new Date().toISOString();
  const name=(live?"deepseek":"offline")+(bge?"-bge":"-fts");
  const results:Result[]=[];
  try {
    const vectorVersion=bge?(await localServer()).version:undefined;
    console.log("运行",cases.length,"题，",live?"真实 DeepSeek，可能产生费用":"离线替身，只验证记忆链路",
      bge?"BGE-M3 + FTS5":"FTS5");
    for(const scenario of cases) {
      const started=performance.now();
      let trace:Trace|undefined, partial:object|undefined, checks:Check[];
      try {
        trace=await evaluate(scenario,model,bge);
        checks=checkTrace(scenario,trace,live);
      } catch(error) {
        if(error instanceof EvaluationError) partial=error.partial;
        checks=[{stage:"运行异常",ok:false,reason:error instanceof Error?error.message:String(error)}];
      }
      const pass=checks.every(c=>c.ok);
      results.push({scenario,trace,partial,checks,pass,ms:Math.round(performance.now()-started)});
      if(!pass) console.log(scenario.id,checks.find(c=>!c.ok)?.reason);
    }
    const report=summary(results);
    console.table(report.groups);
    console.log("通过",report.pass,"失败",report.fail);
    const folder=join(import.meta.dirname,"..","results","e2e");
    mkdirSync(folder,{recursive:true});
    const stem=join(folder,createdAt.replaceAll(":","-")+"-"+name);
    const note=live?"真实模型。关键词和格式只作初筛，请人工复核回答。":
      "离线模型按固定句式提取，回读实际请求证据。通过率只反映流程，不能代表真实模型回答质量。";
    writeFileSync(stem+".json",JSON.stringify({createdAt,model:model.model.id,live,bge,vectorVersion,
      filters:values,note,summary:report,results},null,2)+"\n","utf8");
    const splitLines=Object.entries(report.splits).filter(([,d])=>d.total).map(([key,d])=>
      (key==="regression"?"回归集":"验证集")+" "+d.pass+" / "+d.total);
    const lines=["# 记忆端到端评测","",note,"",createdAt+" · "+name+" · 通过 "+report.pass+" / "+report.total,
      "",splitLines.join("　"),"",
      "| 场景 | 通过 | 失败 |","| --- | ---: | ---: |",
      ...Object.entries(report.groups).map(([name,d])=>"| "+name+" | "+d.pass+" | "+d.fail+" |"),"",
      "## 失败用例","",...report.failures.map(f=>"- **"+f.id+"** "+f.question+"　"+f.issues.join("，"))];
    if(!report.failures.length) lines.push("无。");
    lines.push("","## 分步统计","","| 检查项 | 通过 | 失败 |","| --- | ---: | ---: |",
      ...Object.entries(report.stages).map(([name,d])=>"| "+name+" | "+d.pass+" | "+d.fail+" |"));
    writeFileSync(stem+".md",lines.join("\n")+"\n","utf8");
    console.log("汇总报告",stem+".md","\n逐题记录",stem+".json");
    if(report.fail) process.exitCode=1;
  } finally {if(bge) closeEmbeddings();}
}
if(import.meta.main) await main(process.argv.slice(2));
