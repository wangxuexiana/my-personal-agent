import test from "node:test";
import assert from "node:assert/strict";
import {scenarios,groups} from "../../evals/memory/e2e/cases.ts";
import {evaluate,EvaluationError} from "../../evals/memory/e2e/evaluate.ts";
import {modelConnection} from "../../evals/memory/e2e/model.ts";
import {checkTrace} from "../../evals/memory/e2e/score.ts";
import {summary} from "../../evals/memory/e2e/run.ts";
import {detectScene} from "../../src/memory/preference-context.ts";
import {constraints} from "../../src/memory/hybrid-retrieval.ts";

const byId=(id:string)=>scenarios.find(c=>c.id===id)!;

test("评测集分成 80 条回归和 20 条验证用例，所有场景都有正反向检查",()=>{
  assert.equal(new Set(scenarios.map(c=>c.id)).size,100);
  assert.equal(scenarios.filter(c=>c.split==="validation").length,20);
  for(const key of Object.keys(groups)) {
    const group=scenarios.filter(c=>c.group===key);
    assert.equal(group.length,["E","P"].includes(key)?15:10);
    assert.ok(group.some(c=>c.split==="validation"));
  }
  for(const row of scenarios) {
    assert.ok(row.question && (row.want.length||row.avoid.length));
    assert.ok(!row.want.some(v=>row.avoid.includes(v)));
    if(row.proposal) assert.ok(row.input && row.review);
  }
});

test("离线端到端评测执行全部场景，按题隔离数据库，无需向量服务及模型凭据",async()=>{
  const model=modelConnection(false);
  const failures:string[]=[];
  for(const row of scenarios) {
    const trace=await evaluate(row,model,false);
    assert.equal(trace.vectorCalls,0);
    for(const check of checkTrace(row,trace)) if(!check.ok) failures.push(row.id+" "+check.stage+" "+check.reason);
  }
  assert.deepEqual(failures,[]);
});

test("错误注入、缺失原话、未授权写入、项目串用和无依据回答均能被评分器发现",async()=>{
  const model=modelConnection(false);
  const scenario=byId("E01");
  const trace=await evaluate(scenario,model,false);
  const first=trace.requests[0][0];
  assert.ok(first);
  const altered=structuredClone(trace);
  altered.candidates[0].quote="未说过的话";
  altered.preReview=trace.after;
  altered.requests=[[]];
  altered.savedReply=altered.answer="不知道";
  const checks=checkTrace(scenario,altered);
  assert.deepEqual(checks.filter(c=>!c.ok).map(c=>c.stage),["候选","审核前","请求核对","实际发送","回答证据"]);
  const report=summary([{scenario,trace:altered,ms:1,pass:false,checks}]);
  assert.equal(report.fail,1);
  assert.equal(report.failures[0].issues.length,5);

  const hidden=byId("I03");
  const other=await evaluate(hidden,model,false);
  other.requests.unshift([{...first,value:hidden.avoid[0]}]);
  other.answer=other.savedReply="负责人是小吴";
  const failed=checkTrace(hidden,other).filter(c=>!c.ok);
  assert.deepEqual(failed.map(c=>c.stage),["实际发送","无依据回答"]);
});

test("模型返回无效 JSON 时记录中间结果，真实服务没有参与",async()=>{
  const row=byId("E01");
  const model=modelConnection(false);
  const {streamFn}=model;
  model.streamFn=(m,ctx,opts)=>streamFn(m,{...ctx,messages:ctx.messages.filter(msg=>msg.role!=="system")},opts);
  await assert.rejects(evaluate(row,model,false),error=>error instanceof EvaluationError &&
    error.message.includes("提取异常") && JSON.stringify(error.partial).includes("蓝海大学"));
});

test("动词和操作对象优先于附带话题，材料类型相同仍区分具体对象",()=>{
  assert.equal(detectScene("帮我写周报，解释一下项目为什么延期"),"工作");
  assert.equal(detectScene("教我怎么写周报"),"学习");
  assert.equal(detectScene("帮我讲解这段代码"),"学习");
  assert.equal(detectScene("先修改脚本，然后解释原因"),"编程");
  const plan={kind:"semantic" as const,name:"培训方案负责人",value:"张三"};
  assert.equal(constraints("培训方案负责人是谁")(plan),true);
  assert.equal(constraints("考核方案负责人是谁")(plan),false);
  assert.equal(constraints("培训手册负责人是谁")(plan),false);
  assert.equal(constraints("这份方案的负责人是谁")(plan),true);
});
