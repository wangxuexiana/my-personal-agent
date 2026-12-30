import assert from "node:assert/strict";
import test from "node:test";
import {mkdtempDisposableSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createModels,fauxProvider,fauxAssistantMessage as answer,fauxToolCall} from "@earendil-works/pi-ai";
import {createRuntime} from "../../src/app/runtime.ts";
import {createSessionFactory} from "../../src/app/session-factory.ts";
import {startGui} from "../../src/desktop/server.ts";
import {createGitlabIntegration} from "../../src/integrations/gitlab/index.ts";
import {gitlabClient,type Reader} from "../../src/integrations/gitlab/client.ts";
import {gitlabBinding,bindGitlab,repository} from "../../src/integrations/gitlab/binding.ts";
import {workBrief,renderBrief,references,type FeishuSources} from "../../src/integrations/gitlab/briefing.ts";
import {feishuSearch} from "../../src/integrations/feishu/actions.ts";
import {createCommandRouter} from "../../src/cli/router.ts";
import {registerGitlabCommands} from "../../src/cli/commands/gitlab.ts";

const repo=repository({url:"https://code.example.invalid/team/sub/api.git",branch:"fix/导出",topic:"成绩导出",chatId:"oc_class"});
const signal=new AbortController().signal;
const now=Date.parse("2030-02-14T10:00:00+08:00");

function fake() {
  const paths:string[]=[];
  const read:Reader=async(host,path,abort)=>{
    abort.throwIfAborted();
    assert.equal(host,"code.example.invalid");
    paths.push(path);
    if(path==="user") return {id:71,email:"hidden@example.invalid"};
    assert.ok(path.startsWith("projects/team%2Fsub%2Fapi"));
    if(!path.includes("?")) return {path_with_namespace:"team/sub/api",default_branch:"main"};
    if(path.includes("/repository/commits")) return [{
      id:"a".repeat(40),title:"修复成绩导出 #12",author_name:"开发",author_email:"hidden@example.invalid",message:"长正文不应泄露"
    }];
    if(path.includes("/notes")) return [
      {id:51,author:{username:"system"},system:true,body:"系统记录"},
      {id:52,author:{username:"reviewer"},system:false,body:"补充空值处理",resolvable:true,resolved:false},
      {id:53,author:{username:"reviewer"},body:"password=sample-text-only"}
    ];
    const issue=path.includes("/issues?");
    const reviewer=path.includes("reviewer_id=");
    return [{iid:issue?12:reviewer?15:7,author:{username:reviewer?"bob":"alice"},state:"opened",
      title:issue?"成绩导出":reviewer?"请评审导入":"成绩导出 MR",due_date:"2030-02-15",
      description:"敏感正文",web_url:"https://fake.invalid/ignore"}];
  };
  const feishu:FeishuSources={
    ...feishuSearch(async(identity,args,_abort,body)=>{
      assert.equal(identity,"user");
      const path=args[2];
      if(path.endsWith("/user_info"))return {open_id:"myId"};
      if(path.includes("doc_wiki"))return {results:[{result_meta:{token:"doc01",title:"导出需求",url:"https://test.feishu.cn/docx/doc01?q=test"}}]};
      if(path.endsWith("/search")){
        assert.deepEqual(body,{query:"成绩导出",filter:{chat_type:"group",from_types:["user"],chat_ids:["oc_class"]}});
        return {items:["me","other","old"].map(id=>({meta_data:{
          message_id:"om_"+id,chat_id:id==="other"?"oc_else":"oc_class",is_p2p_chat:false,from_id:"myId"
        }}))};
      }
      assert.ok(path.endsWith("/mget"));
      assert.deepEqual(body,{message_ids:["om_me","om_old"]});
      return {items:["me","old"].map(id=>({message_id:"om_"+id,chat_id:"oc_class",msg_type:"text",
        sender:{id:"myId",sender_type:"user"},create_time:String(id==="me"?Date.now()-500:Date.now()-9*86400000),
        body:{content:JSON.stringify({text:id==="me"?"成绩导出 #12 今天要用，见 !7":"上周旧消息"})}}))};
    }),
    agenda:async()=>({date:"2030-02-14",timezone:"Asia/Shanghai",events:[{title:"评审 !15",start:"10:30",end:"11:30"}]})
  };
  const mock=fauxProvider({provider:"offline",models:[{id:"test",reasoning:false}]});
  const models=createModels();
  models.setProvider(mock.provider);
  const connection={model:mock.getModel(),streamFn:models.streamSimple.bind(models)};
  return {mock,read,feishu,paths,connection,integrations:[createGitlabIntegration(read,feishu)]};
}

test("仓库配置只收项目首页，分支和群范围受限制，不能在链接中保存令牌",()=>{
  assert.equal(repo.url,"https://code.example.invalid/team/sub/api");
  for(const url of ["file:///a/b","https://a:b@host/a/b","https://host/a?private_token=sample","https://host/a/b/-/issues",
    "https://host/a/../b/c","https://host/a/%2f","https://host/group","javascript:void(0)"]) {
    assert.throws(()=>repository({url}),/仓库/);
  }
  assert.throws(()=>repository({...repo,branch:"--output"}),/分支/);
  assert.throws(()=>repository({...repo,chatId:"别的群"}),/群 ID/);
});

test("只读查询使用正确的项目、编码分支、本人 ID 和时间窗口，过滤多余字段与凭据",async t=>{
  t.mock.timers.enable({apis:["Date"],now});
  const {read,paths}=fake(),client=gitlabClient(repo,signal,read);
  assert.equal((await client.check()).defaultBranch,"main");
  const data=await client.commits(2);
  assert.equal(Date.parse(data.since),now-2*86400000);
  assert.match(paths[1],/ref_name=fix%2F%E5%AF%BC%E5%87%BA/);
  assert.equal(data.items[0].sha,"aaaaaaaaaa");
  assert.doesNotMatch(JSON.stringify(data),/hidden|长正文/);
  const mrs=await client.tickets("merge_requests","merged","reviewer");
  assert.match(paths.at(-1)!,/state=merged.*reviewer_id=71/);
  assert.equal(mrs.items[0].url,repo.url+"/-/merge_requests/15");
  await assert.rejects(client.tickets("issues","opened","reviewer"),/Issue/);
  const notes=await client.comments(7);
  assert.equal(notes.items.length,2);
  assert.equal(notes.items[0].resolved,false);
  assert.doesNotMatch(JSON.stringify(notes),/sample-text|系统记录/);
  await assert.rejects(client.comments(-1),/编号/);
  await assert.rejects(gitlabClient(repo,signal,async()=>({})).commits(2),/列表/);
});

test("简报区分群、日期、本人、来源、同编号和关键词相似，不暴露私聊或正文",async()=>{
  const {read,feishu,paths}=fake();
  const data=await workBrief(repo,2,signal,read,feishu);
  assert.deepEqual(data.gaps,[]);
  assert.equal(paths.filter(p=>p==="user").length,1);
  assert.ok(paths.some(p=>p.includes("assignee_id=71")));
  assert.ok(paths.some(p=>p.includes("author_id=71")));
  assert.deepEqual(data.messages?.[0].refs,["!7","#12"]);
  assert.deepEqual(data.connections[0].byReference,["aaaaaaaaaa"]);
  assert.deepEqual(data.connections[0].byTopic,[]);
  assert.deepEqual(data.meetings?.[0].refs,["!15"]);
  assert.equal(data.documents?.[0].url,"https://test.feishu.cn/docx/doc01");
  assert.deepEqual(references("另一个仓库 https://other.invalid/a/b/-/issues/12 和 #123",data.issues!),[]);
  assert.match(renderBrief(data),/补充空值处理/);
  assert.doesNotMatch(JSON.stringify(data),/旧消息|敏感正文|长正文|sample-text|fake.invalid/);
  const limited=await workBrief({...repo,chatId:"",topic:""},2,signal,read,{
    ...feishu,messages:async()=>assert.fail(),documents:async()=>assert.fail()
  });
  assert.equal(limited.messages,undefined);
  assert.equal(limited.documents,undefined);
  assert.equal(limited.gaps.length,0);
});

test("仅主题相同的消息不视为同一项工作，其他仓库链接不参与本仓库编号匹配",async()=>{
  const {read,feishu}=fake();
  const result=await workBrief(repo,2,signal,read,{
    ...feishu,messages:async()=>({more:false,messages:[{messageId:"om_topic",chatId:repo.chatId,
      time:new Date().toISOString(),author:"本人",text:"成绩导出何时可用？https://other.invalid/team/sub/api/-/issues/12"}]})
  });
  assert.deepEqual(result.messages?.[0].refs,[]);
  assert.deepEqual(result.connections,[{message:"om_topic",byReference:[],byTopic:["aaaaaaaaaa"],status:"仅主题相同，待核对"}]);
  assert.match(renderBrief(result),/仅主题相同，待核对/);
});

test("单个来源失败保留其他证据，失败原因不带服务端原始输出，用户取消不当作部分成功",async()=>{
  const {read,feishu}=fake();
  const result=await workBrief(repo,2,signal,(h,p,s)=>p.includes("commits")?Promise.reject(new Error("private-data")):read(h,p,s),feishu);
  assert.equal(result.connections[0].status,"提交查询失败");
  assert.equal(result.issues?.[0].iid,12);
  assert.ok(result.gaps.length);
  assert.doesNotMatch(JSON.stringify(result),/private-data/);
  await assert.rejects(workBrief(repo,2,AbortSignal.abort(),read,feishu),/abort/i);
});

test("真实 Pi 工具链只在绑定项目的前台可用，拒绝后不调用，重绑后旧工具失效",async t=>{
  const {paths,connection,mock,integrations}=fake();
  let allow=false;
  const r=createRuntime(":memory:",{connection,integrations,confirmTool:async()=>allow});
  t.after(()=>r.close());
  const tool=()=>r.current.agent.state.tools.find(x=>x.name==="gitlab_work_brief");
  assert.equal(tool(),undefined);
  r.gitlab!.configure(0,repo);
  const old=tool()!;
  assert.ok(old);
  const request=()=>answer([fauxToolCall("gitlab_work_brief",{})],{stopReason:"toolUse"});
  mock.setResponses([request(),answer("已取消"),request(),answer("完成")]);
  r.send("结合飞书和 GitLab 生成工作简报");
  await r.waitForIdle();
  assert.deepEqual(paths,[]);
  allow=true;
  r.send("重新生成工作简报");
  await r.waitForIdle();
  const results=r.sessions.getMessages(r.current.id).filter(m=>m.role==="toolResult");
  assert.deepEqual(results.map(r=>r.isError),[true,false]);
  assert.match(JSON.stringify(results[1].content),/成绩导出.*?补充空值处理|补充空值处理.*?成绩导出/);
  const factory=createSessionFactory(r.sessions,{connection},[],()=>{},()=>{},()=>[old]);
  for(const mode of ["feishu","task"] as const) {
    const other=factory.openSession(r.current.id,mode);
    assert.equal(other.agent.state.tools.some(t=>t.name.startsWith("gitlab_")),false);
    other.detach();
  }
  await factory.close();
  r.switchProject("乙");
  assert.equal(tool(),undefined);
  r.switchProject("默认");
  assert.ok(tool());
  assert.throws(()=>r.gitlab!.configure(0,null),/重新检查/);
  r.gitlab!.configure(1,null);
  assert.equal(tool(),undefined);
  await assert.rejects(old.execute("old",{}),/绑定已改变/);
});

test("完全访问下组合简报仍遵守单项禁用和用户指定的 GitLab 范围",async t=>{
  const {paths,connection,mock,feishu,read}=fake();
  let calls=0;
  const integrations=[createGitlabIntegration(read,{
    messages:async(a,s)=>{calls++;return feishu.messages(a,s);},
    agenda:async s=>{calls++;return feishu.agenda(s);},
    documents:async(a,s)=>{calls++;return feishu.documents(a,s);},
  })];
  const r=createRuntime(":memory:",{connection,integrations,policies:{feishu_search_messages:"deny"}});
  t.after(()=>r.close());
  r.gitlab!.configure(0,repo);
  r.setReviewMode("full",true);
  const request=(args={})=>answer([fauxToolCall("gitlab_work_brief",args)],{stopReason:"toolUse"});
  mock.setResponses([request(),answer("已拒绝"),request(),answer("已停止"),request({scope:"gitlab"}),answer("完成")]);
  r.send("生成工作简报");
  await r.waitForIdle();
  assert.equal(paths.length,0);
  // 去掉群绑定后不再涉及被禁止的消息搜索，但仍不能擅自读日历和文档。
  r.gitlab!.configure(1,{...repo,chatId:""});
  r.send("只看 GitLab，生成工作简报");
  await r.waitForIdle();
  assert.equal(paths.length,0);
  r.send("不查飞书，生成 GitLab 工作简报");
  await r.waitForIdle();
  assert.ok(paths.length>0);
  assert.equal(calls,0);
  const results=r.sessions.getMessages(r.current.id).filter(m=>m.role==="toolResult");
  assert.deepEqual(results.map(r=>r.isError),[true,true,false]);
  assert.match(JSON.stringify(results[0].content),/已禁止/);
  assert.match(JSON.stringify(results[1].content),/限制了飞书/);
  assert.match(JSON.stringify(results[2].content),/飞书未开启/);
});

test("桌面本地预览不写入会话，终端共享持久绑定且允许解绑",async t=>{
  const dir=mkdtempDisposableSync(join(tmpdir(),"gitlab-gui-"));
  const file=join(dir.path,"demo.db");
  const {connection,integrations,paths}=fake();
  const options={workspace:join(dir.path,"workspace"),connection,integrations};
  let app=await startGui(file,0,options);
  t.after(async()=>{await app.close();dir.remove();});
  async function post(action:string,data:object={}) {
    const res=await fetch(app.origin+"/api",{method:"POST",headers:{Authorization:"Bearer "+app.token,"Content-Type":"application/json"},
      body:JSON.stringify({action,id:app.runtime.current.id,...data})});
    assert.equal(res.status,200);
    return res.json();
  }
  const saved=await post("gitlab.bind",{...repo,revision:0});
  assert.deepEqual(paths,[]);
  assert.equal((await post("gitlab.check",{revision:saved.revision})).result.defaultBranch,"main");
  assert.match((await post("gitlab.brief",{revision:saved.revision})).result.messages[0].text,/成绩导出/);
  assert.equal(app.runtime.sessions.getMessages(app.runtime.current.id).length,0);
  await app.close();
  app=await startGui(file,0,options);
  const r=app.runtime;
  assert.deepEqual(r.gitlab!.binding().repo,repo);
  const commands=createCommandRouter(()=>false);
  registerGitlabCommands(commands,r);
  await commands.run("/gitlab off");
  assert.equal(gitlabBinding(r.sessions.sync,"默认").repo,null);
  await commands.run("/gitlab bind "+repo.url+" - oc_test 业务需求");
  assert.equal(r.gitlab!.binding().repo?.topic,"业务需求");
  const version=r.gitlab!.binding().revision;
  bindGitlab(r.sessions.sync,"默认",version,null);
  await assert.rejects(r.gitlab!.query("brief",version),/请先/);
});

test("早报明确开启才查询，每天只补充一次，不额外占用通知条数",async t=>{
  t.mock.timers.enable({apis:["Date"],now});
  const {connection,integrations,paths}=fake();
  const r=createRuntime(":memory:",{connection,integrations});
  t.after(()=>r.close());
  r.gitlab!.configure(0,repo);
  const personal=r.sessions.personal;
  personal.configure("默认",{enabled:true,morning:"09:00",evening:"",limit:1});
  r.checkPersonal(now);
  assert.equal(paths.length,0);
  r.gitlab!.configure(1,{...repo,morning:true});
  const tomorrow=now+86400000;
  t.mock.timers.setTime(tomorrow);
  r.checkPersonal(tomorrow);
  await new Promise(resolve=>setImmediate(resolve));
  const count=paths.length;
  assert.ok(count>0);
  r.checkPersonal(tomorrow);
  assert.equal(paths.length,count);
  const notices=personal.view("默认",tomorrow).notices;
  assert.equal(notices.length,2);
  assert.match(notices[0].text,/早间简报[\s\S]+项目工作简报[\s\S]+补充空值处理/);
  assert.doesNotMatch(notices[1].text,/项目工作简报/);
});

test("切换项目时停止正在查询的早报，保留原通知，不将结果写入其他项目",async t=>{
  t.mock.timers.enable({apis:["Date"],now});
  const {connection,read}=fake();
  let inFlight:AbortSignal|undefined;
  const integration=createGitlabIntegration(async(host,path,s)=>{
    inFlight=s;
    await new Promise(resolve=>setImmediate(resolve));
    return read(host,path,s);
  });
  const r=createRuntime(":memory:",{connection,integrations:[integration]});
  t.after(()=>r.close());
  r.gitlab!.configure(0,{...repo,morning:true});
  const personal=r.sessions.personal;
  personal.configure("默认",{enabled:true,morning:"09:00",evening:"",limit:1});
  r.checkPersonal(now);
  assert.equal(inFlight?.aborted,false);
  r.switchProject("乙");
  assert.equal(inFlight?.aborted,true);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(personal.view("乙",now).notices.length,0);
  const notices=personal.view("默认",now).notices;
  assert.equal(notices.length,1);
  assert.doesNotMatch(notices[0].text,/项目工作简报/);
});
