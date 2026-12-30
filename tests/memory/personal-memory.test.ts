import test from "node:test";
import assert from "node:assert/strict";
import { SessionManager } from "../../src/storage/session-manager.ts";
import { projectHistory } from "../../src/tools/search-project-history.ts";
import { automaticPass, safeForAnalysis } from "../../src/learning/automatic.ts";
import { setAutomatic } from "../../src/learning/worker-control.ts";
import { memoryOperation, memoryView } from "../../src/desktop/memory.ts";
import { recentMemory } from "../../src/context/recent-memory-provider.ts";
import { preferenceKey } from "../../src/memory/preference-context.ts";
import { createRuntime } from "../../src/app/runtime.ts";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";

test("按场景保存同名偏好，过期后恢复通用项，编辑场景不覆盖已有偏好",t=>{
  const s=new SessionManager(":memory:");
  t.after(()=>s.close());
  const key=preferenceKey("回答风格","以后学习时一步一步讲");
  assert.equal(key,"【学习】回答风格");
  s.remember("回答风格","简短");
  s.remember(key,"一步一步讲");
  const get=(q:string)=>s.memory.pool("甲",false,q).pinned.map(p=>p.value);
  assert.deepEqual(get("教我数据库原理"),["一步一步讲"]);
  assert.deepEqual(get("帮我写周报"),["简短"]);
  const rev=s.memory.revision("甲","preference",key);
  assert.throws(()=>s.memory.configurePreference("甲",key,rev,"一步一步讲","",null,"覆盖"),/同名/);
  s.memory.configurePreference("甲",key,rev,"一步一步讲","学习",Date.now()-1,"一步一步讲");
  assert.deepEqual(get("教我开发"),["简短"]);
  s.atomic(()=>s.maintenance.run("甲"));
  assert.equal(s.maintenance.view("甲")[0].state,"applied");
  s.memory.manage("甲","preference",key,"restore");
  assert.deepEqual(get("教我开发"),["一步一步讲"]);
  assert.equal(memoryView(s,"甲").items.find(m=>m.name===key)!.expires,null);
  assert.deepEqual(s.maintenance.view("甲"),[]);
  const other=s.createSession("乙");
  const pending=s.propose(other,{name:"【工作】回答风格",kind:"preference",quote:"工作时先给表格",value:"先给表格"});
  s.memory.configurePreference("甲",key,s.memory.revision("甲","preference",key),"一步一步讲","工作",null,"分步骤");
  assert.deepEqual(get("帮我写周报"),["分步骤"]);
  assert.throws(()=>s.review(other,pending,true),/原记忆已经变化/);
  assert.equal(s.projectCandidates("乙")[0].quote,"工作时先给表格");
  assert.deepEqual(get("帮我写周报"),["分步骤"]);
});

test("项目回顾排除后台指令和其他项目，原话删除时派生记忆失效，主动删除不重建",t=>{
  const s=new SessionManager(":memory:");
  t.after(()=>s.close());
  const a=s.createSession("甲"), b=s.createSession("甲");
  for (const id of [a,b,s.createSession("乙"),s.taskSession("timer","甲")]) {
    s.appendMessage(id,{role:"user",content:"讨论数据库迁移方案"+id,timestamp:Date.now()});
  }
  const batch=s.nextBatch(Date.now(),1,0)!;
  s.finishBatch(batch,[]);
  const refresh=()=>s.atomic(()=>s.daily.refresh("甲",safeForAnalysis));
  refresh();
  const day=s.daily.list("甲")[0];
  assert.match(day.summary,/数据库迁移/);
  assert.equal(s.daily.list("乙").length,0);
  assert.equal(s.daily.list("甲",Date.now(),"昨天").length,0);
  assert.equal(projectHistory(s,b,"数据库").length,1);
  s.appendMessage(a,fauxAssistantMessage([{type:"toolCall",id:"x",name:"read_file",arguments:{path:"内部参数"}}]));
  assert.deepEqual(projectHistory(s,b,"内部参数"),[]);
  assert.equal(recentMemory(s,"甲","继续昨天的事情").length,0);
  s.deleteSession(a);
  assert.equal(s.daily.list("甲").length,0);
  assert.deepEqual(projectHistory(s,b,"数据库"),[]);
  s.finishBatch(s.nextBatch(Date.now(),1,0)!,[]);
  refresh();
  const second=s.daily.list("甲")[0];
  s.atomic(()=>s.daily.change("甲",second.id,second.revision,null));
  refresh();
  assert.equal(s.daily.list("甲").length,0);
});

test("自动学习提取经验必须有本人原话，经确认才按项目加载，停用不继续学习",async t=>{
  const s=new SessionManager(":memory:");
  t.after(()=>s.close());
  const id=s.currentId(),project=s.projectOf(id);
  const quote="上次同步出错了，拉取代码前先检查分支";
  s.appendMessage(id,{role:"user",content:quote,timestamp:Date.now()});
  const lesson={kind:"experience",title:"同步代码",scenario:"拉取代码",problem:"错误分支",solution:"核对分支",quote};
  setAutomatic(s,{enabled:true,account:"",localOnly:true,id},0);
  const run=()=>automaticPass(s,new AbortController().signal,{name:"none",account:"",scope:"",read:async()=>assert.fail()},
    async()=>JSON.stringify([lesson,{...lesson,quote:"不存在的依据",scenario:"虚构信息"},
      {kind:"daily",topic:"拉取代码前先检查分支",quote},{kind:"daily",topic:"杜撰进展",quote}]));
  await run();
  const view=memoryView(s,project);
  assert.equal(view.days.length,1);
  assert.equal(view.days[0].summary,"拉取代码前先检查分支");
  assert.equal(s.daily.list(project,Date.now()+7*86400000,"上周").length,0);
  assert.equal(view.lessons.length,1);
  assert.deepEqual(s.experiences.recall(project,"拉取代码"),[]);
  const row=view.lessons[0];
  const input={action:"memory.experience",operation:"accept",project,item:row.id,revision:row.revision};
  assert.throws(()=>memoryOperation(s,project,{...input,operation:"skill"}),/已确认/);
  memoryOperation(s,project,input);
  assert.throws(()=>memoryOperation(s,project,input),/变化/);
  assert.equal(s.experiences.recall(project,"帮我拉取代码")[0].solution,"核对分支");
  assert.deepEqual(s.experiences.recall("乙","帮我拉取代码"),[]);
  const exportSkill=()=>memoryOperation(s,project,{...input,operation:"skill",revision:row.revision+1});
  exportSkill();
  assert.match(s.memory.skills.read(project,row.skill),/核对分支/);
  assert.doesNotMatch(s.memory.skills.read(project,row.skill),/上次同步出错了/);
  assert.throws(exportSkill,/同名/);
  assert.deepEqual(s.memory.skills.names("乙"),[]);
  setAutomatic(s,{enabled:false,account:"",localOnly:true,id},2);
  assert.equal(await run(),undefined);
});

test("合并和整批撤销只影响当前项目，保留版本与另一条原始证据", t=>{
  const s=new SessionManager(":memory:");
  t.after(()=>s.close());
  const run=(op:string,item=0)=>memoryOperation(s,"甲",{action:"memory.organize",project:"甲",operation:op,item});
  for(const name of ["缓存策略","缓存方式"]) s.memory.save("甲","semantic",name,"缓存策略采用 Redis 存储数据");
  run("run");
  const [a]=s.maintenance.view("甲");
  assert.equal(a.state,"pending");
  assert.deepEqual(s.maintenance.view("乙"),[]);
  run("keep",a.id);
  assert.equal(s.memory.pool("甲",false).items.length,1);
  run("undo",a.batch);
  assert.equal(s.memory.pool("甲",false).items.length,2);
});

test("本地关键词降级支持中文和条件过滤，没有相关记忆就返回空",async t=>{
  const s=new SessionManager(":memory:");
  t.after(()=>s.close());
  t.mock.method(s.memory,"rankItems",async()=>{throw new Error("offline");});
  s.memory.save("甲","semantic","账单服务测试端口","账单服务测试环境端口是 8200");
  s.memory.save("甲","semantic","账单服务正式端口","账单服务正式环境端口是 9200");
  assert.deepEqual((await s.memory.recall("甲","账单服务的测试环境端口是多少")).hits.map(h=>h.item.name),["账单服务测试端口"]);
  assert.deepEqual((await s.memory.recall("甲","配送服务的测试环境端口是多少")).hits,[]);
});

test("整理时模型只核对关系，合并可逆，后续用户修改不能被批量撤销覆盖",async t=>{
  const s=new SessionManager(":memory:");
  t.after(()=>s.close());
  const run=(op:string,item=0)=>memoryOperation(s,"甲",{action:"memory.organize",project:"甲",operation:op,item});
  for (const name of ["缓存策略","缓存方式","缓存设置"])
    s.memory.save("甲","semantic",name,"账单服务缓存策略采用 Redis 存储数据，"+name);
  const original=s.memory.list("甲","semantic").map(m=>m.value).sort();
  run("run");
  const [pair]=s.maintenance.view("甲");
  assert.equal(s.maintenance.view("甲").length,1);
  const signal=new AbortController().signal;
  const refine=(target:number,check=()=>{})=>s.maintenance.refine("甲",pair.batch,
    async()=>JSON.stringify({action:"MERGE",target}),signal,check,safeForAnalysis);
  await assert.rejects(refine(0,()=>{throw new Error("任务已关闭");}),/已关闭/);
  await refine(8);
  assert.equal(s.maintenance.view("甲")[0].reason,pair.reason);
  await refine(0);
  assert.equal(s.maintenance.view("甲")[0].reason,"可合并的补充");
  assert.equal(s.memory.pool("甲",false).items.length,3);
  run("merge",pair.id);
  const [merged]=s.maintenance.view("甲");
  assert.equal(merged.keep,pair.keep+"，"+pair.other);
  run("undo",pair.batch);
  assert.deepEqual(s.memory.pool("甲",false).items.map(m=>m.value).sort(),original);
  run("run");
  const [next]=s.maintenance.view("甲");
  run("merge",next.id);
  s.memory.save("甲","semantic",next.keep_name,"用户已更新");
  assert.throws(()=>run("undo",next.batch),/已变化/);
  assert.ok(s.memory.pool("甲",false).items.some(m=>m.value==="用户已更新"));
});

test("当轮要求优先，后续对话仍然保留场景偏好",async t=>{
  const models=createModels(), mock=fauxProvider({provider:"offline",models:[{id:"test",reasoning:false}]});
  models.setProvider(mock.provider);
  const r=createRuntime(":memory:",{connection:{model:mock.getModel(),streamFn:models.streamSimple.bind(models)}});
  t.after(()=>r.close());
  r.sessions.remember("【学习】回答风格","详细讲解，多举例");
  r.sessions.remember("回答风格","简短回答");
  for (const [input,expected] of [["教我缓存，这次只给结论",""],["教我数据库","详细讲解，多举例"],
    ["写个周报，详细一点",""],["帮我写周报","简短回答"]]) {
    mock.setResponses([fauxAssistantMessage("好的")]);
    r.send(input);
    await r.waitForIdle();
    assert.equal(r.current.agent.sentMemory.map(m=>JSON.parse(m).value).join(),expected);
  }
});

test("实际发送的条目与本次使用列表一致，不展示被预算排除的记忆", async t=>{
  const models=createModels(), mock=fauxProvider({provider:"offline",models:[{id:"test",reasoning:false}]});
  models.setProvider(mock.provider);
  const r=createRuntime(":memory:",{connection:{model:mock.getModel(),streamFn:models.streamSimple.bind(models)},
    contextBudget:{groups:{memory:{base:180,max:180}}}});
  t.after(()=>r.close());
  r.sessions.memory.save("默认","profile","学校","蓝海大学");
  r.sessions.memory.save("默认","profile","项目研究","超长".repeat(500));
  let request="";
  mock.setResponses([ctx=>{request=JSON.stringify(ctx.messages[0]);return fauxAssistantMessage("好");}]);
  r.send("上次在什么学校");
  await r.waitForIdle();
  assert.match(request,/蓝海大学/);
  assert.doesNotMatch(request,/超长/);
  assert.deepEqual(r.current.agent.sentMemory.map(x=>JSON.parse(x).value),["蓝海大学"]);
});
