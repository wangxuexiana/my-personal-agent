import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { feishuHistory } from "../../src/integrations/feishu/learning.ts";
import { startGui } from "../../src/desktop/server.ts";
import { ChatModels } from "../../src/desktop/models.ts";
import { automaticPass, automatic, setAutomatic } from "../../src/learning/automatic.ts";
import { workerRunning } from "../../src/learning/worker-control.ts";

const quote = "我现在是开发工程师";
const item = { kind:"profile", name:"职业", value:"开发工程师", quote } as const;

async function until(done: () => boolean) {
  const deadline = Date.now() + 15_000;
  while (!done()) {
    if (Date.now() >= deadline) assert.fail("等待本机学习进程超时");
    await wait(60);
  }
}

// 用真实桌面 HTTP 接口和本机流式替身验证发给模型的内容。独立进程只访问临时库。
async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "gui-memory-"));
  const key = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  const requests: { model:string; messages:{content:string}[]; tools?:unknown }[] = [];
  const auth: (string | undefined)[] = [];
  const upstream = createServer(async (req,res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    auth.push(req.headers.authorization);
    requests.push(body);
    const prompt = body.messages[0].content;
    const content = prompt.includes("提取值得长期保留") ? JSON.stringify([item]) :
      prompt.includes("判断 incoming") ? JSON.stringify({action:"UPDATE",target:0,reason:"本人明确说明变化"}) : "好的";
    res.writeHead(200, { "Content-Type":"text/event-stream" });
    res.end("data: " + JSON.stringify({id:"fake",model:body.model,
      choices:[{index:0,delta:{role:"assistant",content},finish_reason:"stop"}]}) + "\n\ndata: [DONE]\n\n");
  });
  await new Promise<void>(resolve => upstream.listen(0,"127.0.0.1",resolve));
  const baseUrl = "http://127.0.0.1:" + (upstream.address() as {port:number}).port + "/v1";
  const app = await startGui(join(dir,"sessions.db"),0,{ workspace:join(dir,"workspace") });
  const { sessions:s, current:{id,project} } = app.runtime;
  const models = new ChatModels(s);
  const view = () => models.view(app.runtime.current.id);
  t.after(async () => {
    const config = automatic(s);
    if (config?.enabled) {
      const {revision,...settings} = config;
      setAutomatic(s,{...settings,enabled:false},revision);
    }
    if (config?.pid) await until(() => !workerRunning({...config,enabled:true}));
    await app.close();
    upstream.close();
    if (key !== undefined) process.env.DEEPSEEK_API_KEY = key;
    rmSync(dir,{recursive:true,force:true});
  });
  async function call(action:string, data = {}, status = 200) {
    const res = await fetch(app.origin + "/api", {method:"POST", headers:{
      Authorization:"Bearer " + app.token, "Content-Type":"application/json",
    }, body:JSON.stringify({id:app.runtime.current.id,action,revision:view().revision,...data})});
    const result = await res.json();
    assert.equal(res.status,status,result.error);
    return result;
  }
  async function freshChat() {
    await call("new");
    await call("send",{text:"怎么准备面试"});
    await app.runtime.waitForIdle();
    assert.ok(requests.at(-1)?.tools);
    return JSON.stringify(requests.at(-1)!.messages);
  }
  const model = {name:"本机学习",modelId:"study",baseUrl,api:"openai-completions",mode:"none",
    contextWindow:32000,maxTokens:2000,activate:true};
  return {s,id,project,models,model,view,call,requests,auth,freshChat};
}

test("无环境密钥也能启动后台，合并两端来源，确认后才带入新对话，支持修改和删除",async t => {
  const {s,id,project,model,view,call,requests,auth,freshChat} = await setup(t);
  s.memory.save(project,"profile","职业","设计师");
  const say = (session:number,content:string) => s.appendMessage(session,{role:"user",content,timestamp:Date.now()});
  say(id,quote);
  say(id,"我的密码是测试专用");
  say(s.createSession("其他项目"),"另一个项目的记录");
  const inbox = s.taskSession("feishu:owner",project);
  say(inbox,"工具和任务记录");
  const task = s.tasks.receiveFeishu(inbox,"verified",quote)!;
  s.tasks.finish(task.id,"completed");
  const enable = {enabled:true,cloud:false,revision:0,modelRevision:0};
  await call("learning.set",enable,400);
  const apiKey = process.platform === "win32" ? "gui-only-offline-test" : undefined;
  await call("model.save",{...model,apiKey});
  await call("learning.set",enable,400);
  await call("learning.set",{...enable,modelRevision:view().revision});
  const start = (await call("memory")).learning;
  assert.equal(start.cloud,false);
  assert.equal(start.name,model.name);
  assert.doesNotMatch(JSON.stringify(start),/fingerprint|account|apiKey/);
  await until(() => !!automatic(s)?.last);
  const config = automatic(s)!;
  assert.equal(config.ok,true,config.failure);
  await call("learning.set",{enabled:false,revision:start.revision});
  await until(() => !workerRunning(config));
  assert.equal(automatic(s)?.managed,true);
  assert.equal(automatic(s)?.enabled,false);
  assert.equal(requests.length,4);
  assert.ok(auth.every(value => value === 'Bearer ' + (apiKey ?? 'local')));
  assert.ok(requests.every(r => r.model === "study" && !r.tools));
  assert.deepEqual(requests.map(r => r.messages[0].content.includes("判断 incoming")),[false,true,false,true]);
  assert.doesNotMatch(JSON.stringify(requests),/测试专用|另一个项目的记录|工具和任务记录/);
  const data = await call("memory");
  assert.equal(data.candidates.length,1);
  const candidate = data.candidates[0];
  assert.match(candidate.evidence,/agent\/message/);
  assert.match(candidate.evidence,/feishu\/message/);
  assert.equal(candidate.previous,"设计师");
  assert.equal(data.items[0].value,"设计师");
  assert.doesNotMatch(await freshChat(),/开发工程师/);
  await call("review",{candidate:candidate.id,accept:true});
  const saved = (await call("memory")).items[0];
  assert.match(saved.source,/agent\/message.*feishu\/message/);
  assert.match(await freshChat(),/开发工程师/);
  const change = {project,kind:saved.kind,name:saved.name,previous:saved.value,revision:saved.revision};
  await call("memory.edit",{...change,value:"本项目约定使用 Java"},400);
  await call("memory.edit",{...change,value:"后端工程师"});
  await call("memory.delete",change,400);
  const edited = (await call("memory")).items[0];
  assert.equal(edited.source,saved.source);
  assert.equal(edited.quote,quote);
  assert.equal(edited.edited,true);
  const next = await freshChat();
  assert.match(next,/后端工程师/);
  assert.doesNotMatch(next,/开发工程师/);
  await call("memory.delete",{...change,revision:edited.revision,previous:edited.value});
  assert.equal(s.memory.history(project,"职业").length,0);
  assert.doesNotMatch(await freshChat(),/后端工程师|开发工程师|设计师/);
  assert.equal(s.getMessages(id).length,2);
});

test("切换聊天不改学习目标，更换学习接口后立即停用，旧任务无法写回",async t => {
  const {s,id,models,model,view,call,requests} = await setup(t);
  const {active} = await call("model.save",model);
  const binding = models.bindLearning(id,view().revision);
  setAutomatic(s,{id,account:"local",binding,localOnly:true,enabled:true,managed:true},0);
  await call("model.save",{...model,modelId:"other",name:"仅聊天"});
  assert.equal(view().active.modelId,"other");
  s.appendMessage(id,{role:"user",content:quote,timestamp:Date.now()});
  const cloud = {history:async () => assert.fail("不可读取云端"),collect:async () => assert.fail("不可读业务资料")};
  const signal = new AbortController().signal;
  await automaticPass(s,signal,cloud);
  assert.deepEqual(requests.map(r => r.model),["study"]);
  s.appendMessage(id,{role:"user",content:quote,timestamp:Date.now()});
  await assert.rejects(automaticPass(s,signal,cloud,async () => {
    await call("model.save",{...model,key:active.key,baseUrl:model.baseUrl + "/changed",activate:false});
    return "[]";
  }),/设置已变化/);
  assert.equal(automatic(s)?.enabled,false);
  assert.throws(() => models.learningConnection(binding),/学习模型/);
  assert.equal(requests.length,1);
  assert.equal(s.learning.history(s.projectOf(id),0,10).length,1);
});

test("项目记忆不能跨项目修改，保留归档状态，关闭学习后保留桌面控制标记",async t => {
  const {s,project,call} = await setup(t);
  s.memory.save(project,"semantic","版本","当前项目使用 Java 17");
  s.memory.save("其他项目","semantic","版本","当前项目使用 Java 21");
  const {items} = await call("memory");
  assert.equal(items.length,1);
  const saved = items[0];
  await call("memory.edit",{...saved,project:"其他项目",previous:saved.value,value:"Java 25"},400);
  s.memory.manage(project,"semantic","版本","archive");
  await call("memory.edit",{...saved,project,previous:saved.value,value:"Java 25"});
  const edited = (await call("memory")).items[0];
  assert.equal(edited.tier,"归档");
  await call("memory.delete",{...edited,project,previous:edited.value});
  assert.equal(s.memory.list("其他项目","semantic")[0].value,"当前项目使用 Java 21");
  await call("learning.set",{enabled:false,revision:0});
  assert.equal(automatic(s)?.managed,true);
});

test("模拟飞书云端私聊只处理近 30 天本人文本，换账号后不再调用学习模型",async t => {
  const {s,id,models,model,view,call,requests} = await setup(t);
  await call("model.save",model);
  const binding = models.bindLearning(id,view().revision);
  const signal = new AbortController().signal;
  const now = Date.now(), day = 86400000;
  const lookups:string[] = [];
  const remote = await feishuHistory("p2p",30,signal,async (_identity,args,_signal,body) => {
    if (args[2].endsWith("user_info")) return {open_id:"ou_owner"};
    if (args[1] === "POST") {
      const filter = (body as any).filter;
      assert.equal(filter.chat_type,"p2p");
      assert.deepEqual(filter.from_ids,["ou_owner"]);
      assert.ok(Date.parse(filter.time_range.start_time) >= now - 30*day - 1000);
      assert.equal(JSON.parse(args[4]).page_token,undefined);
      const meta = {type:"TEXT",from_id:"ou_owner",message_id:"om_1",chat_id:"oc_1",is_p2p_chat:true};
      return {has_more:false,items:[meta,{...meta,from_id:"ou_other"},{...meta,is_p2p_chat:false},
        {...meta,message_id:"om_2"}].map(meta_data => ({meta_data}))};
    }
    const message_id = args[2].split("/").at(-1)!;
    lookups.push(message_id);
    return {items:[{message_id,chat_id:"oc_1",sender:{id:"ou_owner"},msg_type:"text",
      create_time:String(now-(message_id==="om_1"?1:35)*day),body:{content:JSON.stringify({text:quote})}}]};
  });
  const expired = JSON.stringify({start:now-100*day,end:now-70*day,token:"expired"});
  const page = await remote.read(expired,signal,()=>false);
  assert.deepEqual(page.events.map(e=>e.id),["om_1"]);
  assert.deepEqual(lookups,["om_1","om_2"]);
  setAutomatic(s,{id,account:remote.account,binding,localOnly:false,enabled:true,managed:true},0);
  await automaticPass(s,signal,remote);
  assert.equal(requests.length,1);
  assert.deepEqual(JSON.parse(requests[0].messages.at(-1)!.content),[quote]);
  assert.match((await call("memory")).candidates[0].evidence,/feishu\/message/);
  await assert.rejects(automaticPass(s,signal,{...remote,account:"changed"}),/账号不一致/);
  assert.equal(requests.length,1);
  assert.equal(automatic(s)?.enabled,false);
});
