import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxAssistantMessage as answer, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createMemoryWorker } from "../../src/memory/memory-worker.ts";
import { SessionManager, type Suggestion } from "../../src/storage/session-manager.ts";
import { createRuntime } from "../../src/app/runtime.ts";
import { createMemoryHistoryTool } from "../../src/tools/memory-history.ts";
import type { Judge } from "../../src/memory/memory-consolidation.ts";

function setup(t: TestContext) {
  const s = new SessionManager(":memory:");
  t.after(() => s.close());
  const id = s.createSession("甲");
  const m = s.memory;
  const job = () => m.list("甲","profile").find(i => i.name === "职业")?.value;
  async function run(item: Suggestion, judge: Judge, text = item.quote) {
    for (const content of [text,...Array(9).fill("其他消息")]) {
      s.appendMessage(id, { role:"user", content, timestamp:Date.now() });
    }
    await createMemoryWorker(s, async () => JSON.stringify([item]), judge).wake();
    assert.equal(s.nextBatch(Date.now(),10,0), undefined);
  }
  return {s,id,m,run,job};
}

const decide = (action: string, target = 0): Judge => async () => JSON.stringify({action,target,reason:"按原话判断"});
const change: Suggestion = { name:"职业", value:"AI 开发", kind:"profile", quote:"我现在已经转行做 AI 开发" };

test("兴趣不能更新职业，明确转行记录旧值，矛盾说法交给用户确认，回退保留历史", async t => {
  const {s,id,m,run,job} = setup(t);
  m.save("甲","profile","职业","Java 后端");
  await run({...change,quote:"我最近想了解 AI 开发"}, decide("UPDATE"));
  assert.equal(job(), "Java 后端");
  assert.equal(s.candidates(id).length,0);
  await run(change,decide("UPDATE"));
  assert.equal(job(),"AI 开发");
  const [update] = m.history("乙","职业");
  assert.equal(update.before_value,"Java 后端");
  assert.equal(update.quote,change.quote);
  assert.equal(update.source,"后台整合");
  await run({...change,quote:"我一直都是前端",value:"前端"},decide("CONFLICT"));
  const [proposal] = s.candidates(id);
  assert.equal(proposal.previous,"AI 开发");
  assert.equal(job(),"AI 开发");
  s.review(id,proposal.id,true);
  assert.equal(job(),"前端");
  m.rollback("甲", update.id);
  assert.equal(job(),"Java 后端");
  assert.deepEqual(m.history("甲").map(c => c.action), ["ROLLBACK","UPDATE","UPDATE","ADD"]);
});

test("个人技能合并保留 Java，确认前不写，重复原话直接强化无需再询问模型", async t => {
  const {s,id,m,run} = setup(t);
  m.save("甲","profile","技术背景","熟悉 Java");
  await run({name:"Python经验",kind:"semantic",value:"熟悉 Python",quote:"我还熟悉 Python"},decide("MERGE"));
  const [proposal] = s.candidates(id);
  assert.equal(proposal.action, "MERGE");
  assert.equal(proposal.kind,"profile");
  assert.equal(m.list("甲","profile")[0].value,"熟悉 Java");
  s.review(id,proposal.id,true);
  assert.equal(m.list("甲","profile")[0].value,"熟悉 Java，熟悉 Python");
  assert.equal(m.history("甲")[0].action,"MERGE");
  m.save("甲","preference","示例","用 Java 举例");
  let calls = 0;
  await run({name:"示例",kind:"preference",value:"用 Java 举例",quote:"用 Java 举例"},async () => { calls++; return ""; });
  assert.equal(calls,0);
  assert.equal(m.list("甲","preference")[0].mentions,2);
  assert.equal(m.history("甲","示例").length,1);
});

test("相似名称只比对同类同项目，模型不能自拟目标，异常结果不覆盖", async t => {
  const {s,id,m,run} = setup(t);
  m.save("甲","semantic","技术栈","Java");
  m.save("乙","semantic","技术栈","其他项目私有");
  t.mock.method(m,"related", (project:string) => m.list(project,"semantic"));
  let sent = "";
  const item: Suggestion = {name:"开发语言",kind:"semantic",value:"Python",quote:"本项目改为 Python"};
  await run(item,async input => {sent=JSON.stringify(input); return JSON.stringify({action:"UPDATE",target:0,reason:"明确迁移"});});
  assert.doesNotMatch(sent,/其他项目私有/);
  assert.equal(m.list("甲","semantic")[0].value,"Python");
  assert.equal(m.list("乙","semantic")[0].value,"其他项目私有");
  await run({...item,name:"技术栈",value:"Go",quote:"本项目改为 Go"},decide("UPDATE",99));
  assert.equal(m.list("甲","semantic")[0].value,"Python");
  const [candidate] = s.candidates(id);
  assert.equal(candidate.action,"CONFLICT");
  s.review(id,candidate.id,false);
  assert.equal(s.candidates(id).length,0);
});

test("判断期间手动修改不被覆盖，候选在原值改走又改回后仍然过期", async t => {
  const {s,id,m,run,job} = setup(t);
  m.save("甲","profile","职业","Java 后端");
  await run(change, async () => {
    m.save("甲","profile","职业","产品经理");
    return JSON.stringify({action:"UPDATE",target:0,reason:"模型稍后才返回"});
  });
  assert.equal(job(),"产品经理");
  await run(change,decide("CONFLICT"));
  const [candidate] = s.candidates(id);
  m.save("甲","profile","职业","架构师");
  m.save("甲","profile","职业","产品经理");
  assert.throws(() => s.review(id,candidate.id,true),/未覆盖/);
  assert.equal(s.candidates(id).length,1);
  m.forget("甲","profile","职业");
  assert.equal(s.candidates(id).length,0);
  assert.equal(m.history("甲","职业").length,0);
});

test("重启后旧版本可以按编号恢复，项目间不能读取或回退，删除后不能复活", async () => {
  const dir = mkdtempSync(join(tmpdir(),"agent-versions-"));
  const file = join(dir,"db");
  let s = new SessionManager(file);
  try {
    s.memory.save("甲","semantic","语言","Java");
    s.memory.save("甲","semantic","语言","Python");
    const [v] = s.memory.history("甲","语言");
    s.close();
    s = new SessionManager(file);
    assert.throws(() => s.memory.rollback("乙",v.id),/找不到/);
    const other = await createMemoryHistoryTool(s.memory,"乙").execute("call",{name:"语言"});
    assert.equal(other.details.count,0);
    s.memory.rollback("甲",v.id);
    assert.equal(s.memory.list("甲","semantic")[0].value,"Java");
    s.memory.forget("甲","semantic","语言");
    assert.throws(() => s.memory.rollback("甲",v.id),/找不到/);
  } finally { s.close(); unlinkSync(file); rmdirSync(dir); }
});

test("聊天工具遇到矛盾的说法返回待确认，模型能读回历史", async t => {
  const models = createModels();
  const mock = fauxProvider({ provider:"offline",models:[{id:"test",reasoning:false}] });
  models.setProvider(mock.provider);
  const r = createRuntime(":memory:",{connection:{model:mock.getModel(),streamFn:models.streamSimple.bind(models)}});
  t.after(() => r.close());
  const s = r.sessions;
  s.memory.save("默认","profile","职业","Java 后端");
  mock.setResponses([
    answer([fauxToolCall("save_memory",{kind:"profile",name:"职业",value:"前端"})],{stopReason:"toolUse"}),
    answer("等待确认"),
    answer([fauxToolCall("memory_history",{name:"职业"})],{stopReason:"toolUse"}),answer("已查看"),
  ]);
  r.send("请记住，我一直都是前端");
  await r.waitForIdle();
  assert.equal(s.memory.list("默认","profile")[0].value,"Java 后端");
  s.review(r.current.id,s.candidates(r.current.id)[0].id,true);
  r.send("以前是什么职业");
  await r.waitForIdle();
  const results = s.getMessages(r.current.id).filter(msg=>msg.role==="toolResult");
  assert.match(JSON.stringify(results[0].content),/原记忆未修改/);
  assert.match(JSON.stringify(results[1].content),/Java 后端.*前端/);
});
