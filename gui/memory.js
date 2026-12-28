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
  let page = tab, requestNo = 0;
  async function load() {
    const seq = ++requestNo;
    const data = await run("memory",{id});
    if (!current() || seq !== requestNo) return;
    if (!data) { list.textContent = "读取失败，请重新打开。"; return; }
    const { items, candidates } = data;
    page ??= candidates.length && !items.length ? "pending" : "saved";
    renderLearning(learning, data.learning, load, current);
    const saved = button("已保存 " + items.length, () => show("saved"));
    const pending = button("待确认 " + candidates.length, () => show("pending"));
    tabs.replaceChildren(saved, pending);
    function show(next) {
      page = next;
      const review = page === "pending";
      saved.setAttribute("aria-pressed", String(!review));
      pending.setAttribute("aria-pressed", String(review));
      list.replaceChildren();
      const entries = review ? candidates : items;
      if (!entries.length) list.append(el("p", review ? "当前项目没有待确认的记忆。" :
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
    if (m.tier === "归档") head.append(el("small","已归档"));
    if (!review) {
      const tools = el("div","","memoryTools");
      for (const [name, symbol, action] of [["编辑","Pencil","edit"],["删除","Trash2","delete"]]) {
        const b = button("", () => changeSaved(m, action, id, project), "icon", symbol);
        b.title = name;
        b.setAttribute("aria-label",name + m.name);
        tools.append(b);
      }
      head.append(tools);
    }
    row.append(head, el("p", m.value));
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
    box.append(el("p",title),el("small",scope + "。每 30 分钟检查，关窗后仍会运行。"));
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
    el("small","学习本项目近 30 天的 Agent 聊天和已保存的飞书机器人私聊。只把本人发言和相关记忆发给此模型，可能收费。每 30 分钟检查，关窗后继续。"));
  const label = el("label","同时读取近 30 天飞书云端所有可见私聊中的本人发言");
  label.prepend(cloud);
  box.append(label);
}

function changeSaved(m, action, id, project) {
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
  if (remove) content.append(el("p","同时删除这条记忆的变更历史和同名同类候选。原始聊天记录会保留。"));
  const back = () => openMemory("saved");
  const apply = button(remove ? "确认删除" : "保存修改", async () => {
    if (!remove && !field.value.trim()) return toast("记忆内容不能为空。");
    apply.disabled = true;
    const result = await run("memory." + action, { id, project, kind:m.kind, name:m.name, previous:m.value,
      revision:m.revision, value:remove ? undefined : field.value });
    apply.disabled = false;
    if (result && activeDialog === panel && modal.open) await back();
  }, remove ? "destructive" : "primary");
  content.append(actions(button("取消",back),apply));
  if (!remove) field.focus();
}
