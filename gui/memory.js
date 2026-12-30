"use strict";

$("#memory").onclick = () => openMemory();

const projectLabel = project => project === "默认" ? "默认项目" : project;
const memoryGroups = [
  ["个人画像", ["profile"], "跨项目共享"],
  ["个人偏好", ["preference"], "跨项目共享"],
  ["项目记忆", ["semantic","episodic"], ""],
];

function memorySource(text) {
  return (text || "").replaceAll("agent/message", "Agent 聊天").replaceAll("feishu/message", "飞书本人发言")
    .replaceAll("feishu/", "飞书 · ").replaceAll("agent/", "Agent · ");
}

async function openMemory(tab) {
  if (!state) return;
  dialog("memory", "记忆与画像");
  const panel = activeDialog;
  const id = state.id, project = state.project;
  const current = () => panel === activeDialog && state.id === id && modal.open;
  const list = el("div", "", "memoryList");
  const tabs = el("div", "", "memoryTabs");
  const learning = el("section", "", "learningBox");
  content.append(learning,tabs,list);
  let page = tab, requestNo = 0, scenes = [];
  async function update(action,m,operation,extra={}) {
    if (!current()) return;
    const result=await run("memory."+action,{id,project,item:m.id,revision:m.revision,operation,...extra});
    if (result && current()) {
      await load();
      if (operation==="run") toast("已检查当前项目的记忆和共享偏好");
      if (operation==="skill") toast("已保存项目技能 "+m.skill);
    }
  }
  async function load() {
    const seq = ++requestNo;
    const data = await run("memory",{id});
    if (!current() || seq !== requestNo) return;
    if (!data) { list.textContent = "读取失败，请重新打开。"; return; }
    const { items, candidates } = data;
    scenes=data.scenes;
    const count=candidates.length+data.lessons.filter(e=>e.status==="pending").length;
    page ??= count && !items.length ? "pending" : "saved";
    renderLearning(learning, data.learning, load, current);
    const pages=[["saved","已保存 "+items.length],["pending","待确认 "+count],["recent","近七天"],
      ["lessons","工作经验"],["organize","整理"],["sent","本次使用"]];
    tabs.replaceChildren(...pages.map(([key,title])=>button(title,()=>show(key))));
    function show(next) {
      page = next;
      const review = page === "pending";
      Array.from(tabs.children).forEach((b,i)=>b.setAttribute("aria-pressed",String(pages[i][0]===next)));
      list.replaceChildren();
      if (next!=="saved") renderMemoryExtras(list,data,next,update);
      if (!review && next!=="saved") return;
      const entries = review ? candidates : items;
      if (!entries.length && !(review && count)) list.append(el("p", review ? "当前项目没有待确认的记忆。" :
        "还没有保存的记忆。你可以在聊天中说「请记住，我喜欢简短的回答」。", "memoryEmpty"));
      for (const [name, kinds, scope] of memoryGroups) {
        const group = entries.filter(item => kinds.includes(item.kind));
        if (!group.length) continue;
        const heading = el("h3", name);
        heading.append(el("small",scope || "仅限 " + projectLabel(project)));
        list.append(heading);
        for (const item of group) list.append(entry(item,review));
      }
    }
    show(page);
  }
  function entry(m, review) {
    const row = el("section","","memoryItem");
    const head = el("div","","memoryHeader");
    head.append(el("strong",m.name));
    if (m.tier) head.append(el("small",m.tier));
    if (!review) {
      const tools = el("div","","memoryTools");
      for (const [name, symbol, action] of [["编辑","Pencil","edit"],["删除","Trash2","delete"]]) {
        const b = button("", () => changeSaved(m, action, id, project, scenes), "icon", symbol);
        b.title = name;
        b.setAttribute("aria-label",name + m.name);
        tools.append(b);
      }
      head.append(tools);
    }
    row.append(head, el("p", m.value));
    if (m.expires) row.append(el("small","失效时间 · "+new Date(m.expires).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai"})));
    if (!review) {
      const manage = (op,item)=>update("manage",m,op,{name:m.name,kind:m.kind,item});
      const history=el("details");
      history.append(el("summary","版本与管理"));
      if (m.kind!=="profile") {
        const ops=m.tier==="常驻"?[["取消常驻","unpin"]]:m.tier==="归档"?[["恢复","restore"]]:[["设为常驻","pin"],["归档","archive"]];
        history.append(actions(...ops.map(([label,op])=>button(label,()=>manage(op)))));
      }
      for (const v of m.versions) {
        history.append(el("small",new Date(v.time).toLocaleString("zh-CN")+" · "+memorySource(v.source)),el("p",v.value));
        if(v.canUndo) history.append(button("恢复到这次修改前",()=>manage("rollback",v.id)));
      }
      row.append(history);
    }
    if (review && m.previous) row.append(el("small", "原有内容 · " + m.previous));
    const source = memorySource(review ? m.evidence : m.source);
    if (source || m.quote || m.reason || m.updated) {
      const details = el("details");
      details.append(el("summary", "查看来源" + (m.edited ? " · 已手动修改" : "")));
      if (source) details.append(el("p",source));
      if (m.quote) details.append(el("p", (m.edited ? "最初依据 · " : "依据 · ") + m.quote));
      if (m.reason) details.append(el("p",m.reason));
      if (m.updated) details.append(el("small","最近更新 " + new Date(m.updated).toLocaleString("zh-CN")));
      row.append(details);
    }
    if (review) {
      const decide = async accept => {
        if (await run("review", { id, candidate:m.id, accept }) && current()) {
          if (accept && list.querySelectorAll(".memoryItem").length === 1) page = "saved";
          await load();
        }
      };
      row.append(actions(button("忽略", () => decide(false)), button(m.previous ? "确认更新" : "确认保存", () => decide(true), "primary")));
    }
    return row;
  }
  panel.refreshMemory = load;
  list.textContent = "正在读取记忆…";
  await load();
}

function renderMemoryExtras(list,data,page,update) {
  function card(name,sub,body) {
    const row=el("section","","memoryItem");
    row.append(el("strong",name),el("small"," · "+sub),el("p",body));
    list.append(row);
    return row;
  }
  const empty=text=>list.append(el("p",text,"memoryEmpty"));
  function controls(row,action,item,value) {
    const edit=button("编辑",()=>{
      const input=el("textarea");
      input.rows=4;
      input.value=value;
      input.setAttribute("aria-label","修改内容");
      const bar=actions(button("取消",()=>{ input.remove();bar.remove();edit.disabled=false; }),
        button("保存",()=>update(action,item,"edit",{value:input.value}),"primary"));
      row.append(input,bar);
      edit.disabled=true;
      input.focus();
    });
    const remove=button("删除",()=>{
      remove.replaceWith(button("确认删除",()=>update(action,item,"delete"),"destructive"));
    },"danger");
    return [edit,remove];
  }
  if (page==="sent") {
    list.append(el("p","当前对话最近一次发给模型的记忆条目，切换对话后清空。模型可能只采纳其中一部分。"));
    for (const m of data.sent) card(m.name,m.type+" · "+m.via,m.value);
    if (!data.sent.length) empty("暂无随请求发送的记忆。");
  }
  if (page==="recent") {
    list.append(el("p","本项目近七天本人发言的摘录。编辑后保留手动版本，删除后原聊天仍可查。"));
    if (!data.days.length) empty("开启自动学习后，有可用的本机对话时会在这里生成回顾。");
    for (const day of data.days) {
      const row=card(day.day,day.edited?"手动修订":"讨论摘录",day.summary);
      const source=el("details");
      source.append(el("summary","查看近期来源"));
      for (const s of day.sources) source.append(el("p","会话 #"+s.session_id+" · 消息 #"+s.id+" · "+new Date(s.created_at).toLocaleString("zh-CN")));
      row.append(source,actions(...controls(row,"day",day,day.summary)));
    }
  }
  if (page==="lessons" || page==="pending") {
    const entries=data.lessons.filter(e=>page==="lessons" || e.status==="pending");
    if (page==="lessons") {
      list.append(el("p","工作经验仅在本项目内按场景匹配，待确认和已归档的经验不会发给模型。"));
      if (!entries.length) empty("自动学习从你的纠错和经验总结中提取建议，确认后生效。");
    }
    for (const e of entries) {
      const status={active:"已启用",pending:"待确认",archived:"已归档"}[e.status];
      const row=card(e.title,status+" · "+e.scenario,e.problem+"\n建议做法 · "+e.solution);
      const act=(label,op,cls)=>button(label,()=>update("experience",e,op),cls);
      row.append(el("small",memorySource(e.source+"/message")+" · "+e.quote));
      const buttons=e.status==="pending"?[act("确认经验","accept","primary")]:e.status==="archived"?[act("恢复","restore")]:
        [act("有效 "+e.success_count,"success"),act("无效 "+e.failure_count,"failure"),act("归档","archive")];
      if (e.status==="active") {
        const save=button("另存为项目技能",()=>{
          save.replaceWith(act("确认保存独立副本","skill","primary"));
          row.append(el("small","技能 "+e.skill+" 可由本项目助手按需读取。修改或删除经验会保留副本，可用 /forget skill "+e.skill+" 删除。"));
        });
        buttons.push(save);
      }
      row.append(actions(...controls(row,"experience",e,e.solution),...buttons));
    }
  }
  if (page==="organize") {
    list.append(el("p","检查共享偏好和本项目的重复、过期与冲突信息。完全重复或已过期的普通条目会自动归档。"),
      button("立即整理",()=>update("organize",{},"run"),"primary"));
    if (!data.maintenance.length) empty("暂无整理建议或可撤销的批次。");
    const batches=new Set();
    for (const c of data.maintenance) {
      const applied=c.state==="applied";
      const row=card(c.reason,(applied?"已归档":"待核对")+" · 批次 "+c.batch,
        (c.keep_name===c.target?"":"保留 "+c.keep_name+" · "+c.keep+"\n")+c.target+" · "+c.other);
      if (!applied) {
        const act=(title,op)=>button(title,()=>update("organize",c,op));
        row.append(actions(act("保留两条","ignore"),act("归档第二条","keep"),act("合并到第一条","merge")));
      } else if (!batches.has(c.batch)) {
        batches.add(c.batch);
        row.append(button("撤销这一批",()=>update("organize",{id:c.batch},"undo")));
      }
    }
  }
}

function renderLearning(box, info, reload, current) {
  const catalog = state.catalog;
  const cloud = el("input");
  cloud.type = "checkbox";
  cloud.checked = !!box.querySelector("input:checked");
  const head = el("div", "", "memoryHeader");
  head.append(el("strong","自动学习"));
  box.replaceChildren(head);
  async function toggle(b, enabled) {
    b.disabled = true;
    await run("learning.set", {
      enabled, cloud:cloud.checked, modelRevision:catalog?.revision, revision:info.revision,
    });
    if (!current()) return;
    b.disabled = false;
    await reload();
  }
  if (info.enabled || info.legacy) {
    const stop = button("关闭学习", () => toggle(stop,false), "danger");
    head.append(stop);
  }
  if (info.enabled) {
    const title = (projectLabel(info.project) || "原项目") + " · " + info.name + (info.host ? "（" + info.host + "）" : "");
    const scope = info.business ? "本人聊天及已授权的飞书业务资料" :
      info.cloud ? "本机聊天、飞书机器人私聊及飞书云端本人私聊" : "本机聊天和已保存的飞书机器人私聊";
    box.append(el("p",title),el("small",scope + "。每 30 分钟检查，关窗后仍会运行。每日核对最多 3 对相似记忆。"));
    const status = !info.running ? "等待后台进程启动" : !info.last ? "正在检查最近 30 天的记录…" :
      (info.failure || (info.ok ? "上轮处理 " + (info.processed ?? 0) + " 条，候选新增或合并 " + (info.candidates ?? 0) + " 次" : "上轮学习未完成"));
    box.append(el("small",status + (info.last ? " · " + new Date(info.last).toLocaleString("zh-CN") : "")));
    if (info.ok && info.filtered) box.append(el("small","部分飞书消息受访问权限限制。"));
    if (info.ok && info.more) box.append(el("small","还有记录未处理，将在下轮继续。"));
    return;
  }
  if (info.failure) box.append(el("small",info.failure,"danger"));
  if (info.legacy) box.append(el("small","旧版 DeepSeek 正在学习本机聊天，开启后会改用下方模型。"));
  if (!catalog?.active.ready) {
    box.append(el("small","先选择聊天模型并配置密钥，即可开启。"));
    if (catalog) head.append(button("选择模型", () => manageModels(), "selected"));
    return;
  }
  const start = button(info.legacy ? "改用当前模型" : "开启学习", () => toggle(start,true), "primary");
  head.append(start);
  box.append(el("p", catalog.active.name + " · " + new URL(catalog.active.baseUrl).host),
    el("small","学习本项目近 30 天的本人聊天和飞书机器人私聊。每 30 分钟提取回顾、偏好和经验，每天最多额外核对 3 对相似记忆。本人发言和相关记忆会发给所选模型，可能收费。关窗后继续。"));
  const label = el("label","同时读取近 30 天飞书云端所有可见私聊中的本人发言");
  label.prepend(cloud);
  box.append(label);
}

function changeSaved(m, action, id, project, scenes) {
  const remove = action === "delete";
  dialog("changeMemory", (remove ? "删除" : "编辑") + "记忆");
  const panel = activeDialog;
  const field = el("textarea");
  field.value = m.value;
  field.maxLength = 4000;
  field.rows = 4;
  field.setAttribute("aria-label","记忆内容");
  const scope = ["profile","preference"].includes(m.kind) ? "所有项目共享" : "仅限 " + projectLabel(project);
  content.append(el("h3",m.name), el("small",scope), remove ? el("p",m.value) : field);
  const scene=el("select"), expiry=el("input");
  if (!remove && m.kind==="preference") {
    for (const value of ["",...scenes]) scene.append(new Option(value||"通用",value));
    scene.value=m.scene;
    expiry.type="date";
    if (m.expires) expiry.value=new Date(m.expires+8*3600000).toISOString().slice(0,10);
    const label=el("label","适用场景"), until=el("label","失效日期（北京时间零点，留空长期有效）");
    label.append(scene); until.append(expiry);
    content.append(label,until);
  }
  if (remove) content.append(el("p","同时删除这条记忆的变更历史和同名同类候选。原始聊天记录会保留。"));
  const back = () => openMemory("saved");
  const apply = button(remove ? "确认删除" : "保存修改", async () => {
    if (!remove && !field.value.trim()) return toast("记忆内容不能为空。");
    apply.disabled = true;
    const result = await run("memory." + action, { id, project, kind:m.kind, name:m.name, previous:m.value,
      revision:m.revision, value:remove ? undefined : field.value,
      scene:scene.value,expires:expiry.value?Date.parse(expiry.value+"T00:00:00+08:00"):null });
    apply.disabled = false;
    if (result && activeDialog === panel && modal.open) await back();
  }, remove ? "destructive" : "primary");
  content.append(actions(button("取消",back),apply));
  if (!remove) field.focus();
}
