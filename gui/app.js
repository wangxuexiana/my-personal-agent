"use strict";
const $ = selector => document.querySelector(selector);
const promptBox = $("#prompt"), modal = $("#modal"), content = $("#content"), scrollBox = $("#scroll");
const mobile = matchMedia("(max-width: 760px)");
const token = location.hash.slice(1) || sessionStorage.getItem("key");
if (location.hash) {
  sessionStorage.setItem("key", token);
  history.replaceState(null, "", "/");
}
const drafts = new Map();
let state, online = false, sending = false, activeDialog, toastTimer, live, stick = true;
lucide.createIcons();

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function icon(name) {
  const node = lucide.createElement(lucide.icons[name]);
  node.setAttribute("aria-hidden", "true");
  return node;
}
function button(label, fn, cls, symbol) {
  const b = el("button", label, cls);
  if (symbol) b.prepend(icon(symbol));
  b.onclick = fn;
  return b;
}
function toast(text) {
  clearTimeout(toastTimer);
  const target = modal.open ? modal : document.body;
  const node = $("#toast");
  target.append(node);
  node.textContent = text;
  node.hidden = false;
  toastTimer = setTimeout(() => { node.hidden = true; }, 4600);
}
async function request(action, data = {}) {
  const response = await fetch("/api", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify({ action, id: state?.id, ...data }),
  });
  if (response.status === 403) throw new Error("连接已过期，请双击「启动助手」重新打开。");
  if (action === "events" && response.ok) return response;
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}
async function run(action, data) {
  if (!online) return toast("正在重新连接本机助手…");
  try { return await request(action, data); }
  catch (error) { toast(error.message || "操作失败，请稍后再试。"); }
}

async function connect() {
  for (;;) {
    try {
      const response = await request("events");
      let buffer = "";
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        const lines = (buffer + chunk).split("\n");
        buffer = lines.pop();
        for (const line of lines) {
          const event = JSON.parse(line);
          if (event.state) {
            online = true;
            render(event.state);
          } else if ("delta" in event) {
            state.partial += event.delta;
            updateLive();
          } else if ("tool" in event) {
            state.tool = event.tool;
            updateLive();
          } else if ("approval" in event) approval(event.approval);
          else if (event.memoryChanged) activeDialog?.refreshMemory?.();
          else if (event.notice) toast(event.notice);
        }
      }
    } catch (error) {
      if (error.message.includes("过期")) {
        online = false;
        controls();
        $("#hint").textContent = error.message;
        return;
      }
      if (!(error instanceof TypeError)) console.error(error);
    }
    online = false;
    controls();
    await new Promise(resolve => setTimeout(resolve, 1700));
  }
}

function setTheme(dark) {
  document.documentElement.classList.toggle("dark", dark);
  $("#theme").replaceChildren(icon(dark ? "Sun" : "Moon"));
  localStorage.setItem("theme", dark ? "dark" : "light");
}
setTheme(localStorage.getItem("theme") === "dark");
$("#theme").onclick = () => setTheme(!document.documentElement.classList.contains("dark"));
function sidebar(show) {
  document.body.classList.toggle(mobile.matches ? "open" : "collapsed", mobile.matches ? show : !show);
}
document.querySelectorAll(".panel").forEach(b => b.onclick = () => sidebar(!!b.closest("header")));
$("#shade").onclick = () => sidebar(false);

function controls() {
  const busy = !!state?.busy;
  const canSend = online && state?.configured;
  document.querySelectorAll("[data-idle]").forEach(b => b.disabled = busy || !online || sending);
  promptBox.disabled = !canSend;
  $("#attach").disabled = !canSend;
  $("#send").disabled = !online || sending || (!busy && (!canSend || !promptBox.value.trim()));
  $("#send").title = busy ? "停止生成" : "发送";
  $("#send").setAttribute("aria-label", $("#send").title);
  $("#send").replaceChildren(icon(busy ? "Square" : "ArrowUp"));
  $("#hint").textContent = !online ? "正在连接本机助手…" : !canSend ?
    "选择厂商并填写 API Key 即可开始对话" : busy ? "正在回复，可点击方块停止生成" :
    "提问和相关上下文将发送至 " + (state.catalog ? new URL(state.catalog.active.baseUrl).host : state.model) +
    (state.learning === "运行中" ? " · 自动学习运行中" : " · 对话保存在本机");
}
function resize() {
  promptBox.style.height = "auto";
  promptBox.style.height = Math.min(promptBox.scrollHeight, innerHeight * .31) + "px";
  $("#limit").hidden = promptBox.value.length < 28000;
  $("#limit").textContent = promptBox.value.length + " / 32000";
  controls();
}
promptBox.oninput = resize;
window.addEventListener("resize", resize);
function fill(text) {
  promptBox.value = text;
  resize();
  promptBox.focus();
  promptBox.setSelectionRange(text.length, text.length);
}
for (const b of document.querySelectorAll("[data-prompt]")) {
  b.onclick = () => fill(b.dataset.prompt + promptBox.value);
}
$("#attach").onclick = () => $("#file").click();
$("#file").onchange = async e => {
  const file = e.target.files[0], id = state.id;
  e.target.value = "";
  if (!file) return;
  if (file.size > 128000 || !/\.(txt|md|log|json|csv)$/i.test(file.name)) return toast("请选用小于 128 KB 的文本文件。");
  try {
    const text = (promptBox.value + "\n\n" + file.name + "\n" + await file.text()).trim();
    if (state.id !== id) return;
    if (text.length > 32000) return toast("输入超过 32000 字符，请分段插入。");
    fill(text);
    toast("已插入文本，确认内容后再发送。");
  } catch { toast("文件读取失败，请重新选择。"); }
};

async function submit() {
  if (!state || !online || sending) return;
  if (state.busy) return run("stop");
  const text = promptBox.value, id = state.id;
  if (!text.trim() || !state.configured) return;
  sending = true;
  stick = true;
  fill("");
  if (!await run("send", { text, id, revision:state.catalog?.revision, reviewMode:state.reviewMode })) {
    if (state.id === id) fill(text + promptBox.value);
    else drafts.set(id, text);
  }
  sending = false;
  controls();
}
$("#send").onclick = submit;
promptBox.onkeydown = e => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    if (!state.busy) submit();
    else toast("请等回复结束后再发送。");
  }
};
document.addEventListener("keydown", e => {
  if (modal.open) return;
  if (e.key === "Escape" && mobile.matches) sidebar(false);
  if (e.ctrlKey && ["i", "k"].includes(e.key.toLowerCase())) {
    e.preventDefault();
    $(e.key.toLowerCase() === "k" ? "#search" : "#new").click();
  }
});

function title(s) { return s.title || "新对话"; }
function sessionRow(s, search = false) {
  const row = button("", () => change("switch", { target: s.id }), "session", "MessageSquare");
  row.append(el("span", title(s)));
  row.title = title(s);
  if (!s.title || search) row.append(el("small", search ? s.project + " · #" + s.id : "#" + s.id));
  if (s.id === state.id) row.setAttribute("aria-current", "page");
  row.dataset.idle = "";
  row.disabled = state.busy;
  return row;
}
async function change(action, data) {
  if (await run(action, data)) {
    modal.close();
    if (mobile.matches) sidebar(false);
    promptBox.focus();
  }
}
$("#new").onclick = () => change("new");

const tools = { list_files: "查看文件列表", search_history: "搜索历史", save_memory: "保存记忆",
  gitlab_commits:"查询 GitLab 提交", gitlab_merge_requests:"查询 GitLab 合并请求",
  gitlab_mr_comments:"查询 GitLab 评审评论", gitlab_issues:"查询 GitLab Issue", gitlab_work_brief:"生成项目工作简报",
  search_project_history: "查找项目内其他对话",
  memory_history: "查看记忆变更", update_todos: "更新待办", get_todos: "查询待办",
  create_schedule: "创建定时任务", list_schedules: "查看定时任务", update_schedule: "修改定时任务",
  pause_schedule: "暂停定时任务", delete_schedule: "删除定时任务", feishu_today_agenda: "查询飞书日程",
  feishu_get_bot_info: "查看飞书机器人", spawn_agent: "启动子助手", read_skill: "读取技能" };
function copy(text, label) {
  const b = button("", async () => {
    try {
      await navigator.clipboard.writeText(text);
      b.replaceChildren(icon("Check"));
      setTimeout(() => b.replaceChildren(icon("Copy")), 1400);
    } catch { toast("请选中内容后按 Ctrl+C 复制。"); }
  }, "icon copy", "Copy");
  b.setAttribute("aria-label", label);
  b.title = label;
  return b;
}
function markdown(node, text) {
  const html = marked.parse(text, { breaks: true });
  node.innerHTML = DOMPurify.sanitize(html, {
    ALLOWED_TAGS: ["p","strong","b","i","em","a","code","pre","blockquote","h1","h2","h3","h4","h5","h6",
      "ul","ol","li","br","hr","table","thead","tbody","tr","td","th","del","s","sup","sub"],
    ALLOWED_ATTR: ["href","start"], ALLOW_DATA_ATTR: false,
  });
  for (const a of node.querySelectorAll("a")) {
    if (!/^https?:\/\//i.test(a.getAttribute("href") || "")) a.removeAttribute("href");
    else { a.target = "_blank"; a.rel = "noopener noreferrer"; }
  }
  for (const pre of node.querySelectorAll("pre")) pre.prepend(copy(pre.textContent, "复制代码"));
}
function message(m) {
  if (m.role === "tool") {
    const line = el("div", (tools[m.text] || m.text) + (m.failed ? " · 未完成" : " · 已完成"), "tool");
    line.prepend(icon(m.failed ? "X" : "Check"));
    return line;
  }
  const row = el("article", "", m.role);
  const body = el("div", "", "body");
  if (m.role === "assistant") {
    const img = el("img");
    img.src = "/mark.svg";
    img.alt = "助手";
    row.append(img);
    markdown(body, m.text);
  } else body.textContent = m.text;
  row.append(body);
  if (m.note) row.append(el("small", m.note));
  if (m.text) row.append(copy(m.text, "复制消息"));
  return row;
}
scrollBox.onscroll = () => {
  stick = scrollBox.scrollHeight - scrollBox.scrollTop - scrollBox.clientHeight < 90;
};
function bottom() { if (stick) scrollBox.scrollTop = scrollBox.scrollHeight; }
let frame;
function updateLive() {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = null;
    if (!live || !state.busy) return;
    const body = live.querySelector(".body");
    if (state.partial) markdown(body, state.partial);
    else body.textContent = state.tool ? (tools[state.tool] || state.tool) + "…" : "正在思考…";
    bottom();
  });
}
function render(next) {
  const switched = state?.id !== next.id;
  const prev = state;
  state = next;
  for (const tool of state.tools ?? []) tools[tool.name] ??= tool.label;
  const current = state.sessions.find(s => s.id === state.id);
  const empty = !state.messages.length && !state.busy;
  $("main").classList.toggle("empty", empty);
  $("#title").textContent = title(current);
  $("#switchModel").hidden = !state.catalog;
  renderModel(state);
  const reviewLabel = state.reviewLabels[state.reviewMode];
  $("#reviewName").textContent = reviewLabel;
  $("#toolReview").dataset.mode = state.reviewMode;
  $("#toolReview").title = "工具审查模式 · " + reviewLabel;
  if (switched || prev?.reviewMode !== state.reviewMode || state.busy) $("#picker").hidePopover();
  if (activeDialog?.type === "fullAccess" && prev?.reviewMode !== state.reviewMode) modal.close();
  $("#agenda").hidden = !state.feishu;
  $("#projectName").textContent = state.project === "默认" ? "默认项目" : state.project;
  $("#count").textContent = state.candidates;
  $("#count").hidden = !state.candidates;
  $("#unread").textContent = state.unread;
  $("#unread").hidden = !state.unread;
  const hour = new Date().getHours();
  $("#greeting").textContent = hour < 6 ? "你好" : hour < 12 ? "早上好" : hour < 14 ? "中午好" : hour < 18 ? "下午好" : "晚上好";
  $("#sessions").replaceChildren(...state.sessions.filter(s => s.project === state.project).map(s => sessionRow(s)));
  if (switched) {
    if (prev && state.sessions.some(s => s.id === prev.id)) drafts.set(prev.id, promptBox.value);
    if (modal.open) modal.close();
    stick = true;
    fill(drafts.get(state.id) || "");
    $('#sessions [aria-current]')?.scrollIntoView({ block: "nearest" });
  } else if (prev.busy !== state.busy) resize();
  controls();
  $("#messages").replaceChildren(...state.messages.map(message));
  live = null;
  if (state.busy) {
    live = message({ role: "assistant", text: "" });
    live.classList.add("live");
    $("#messages").append(live);
    updateLive();
  }
  bottom();
  approval(state.approval);
}

function dialog(type, heading) {
  if (activeDialog?.ticket && type !== "approval") return;
  activeDialog = { type };
  $("#heading").textContent = heading;
  content.replaceChildren();
  if (!modal.open) modal.showModal();
}
function actions(...children) {
  const bar = el("div", "", "actions");
  bar.append(...children);
  return bar;
}
function field(placeholder, value = "") {
  const input = el("input");
  input.type = "text";
  input.placeholder = placeholder;
  input.setAttribute("aria-label", placeholder);
  input.value = value;
  input.maxLength = 80;
  return input;
}
function entry(placeholder, value, action, label) {
  const input = field(placeholder, value);
  const submit = () => change(action, { text: input.value });
  input.onkeydown = e => { if (e.key === "Enter" && !e.isComposing) submit(); };
  content.append(input, actions(button(label, submit, "primary")));
  input.focus();
  input.select();
}
function closeDialog() {
  if (activeDialog?.ticket) run("answer", { ticket: activeDialog.ticket, allow: false });
  else modal.close();
}
$("#close").onclick = closeDialog;
modal.oncancel = e => { e.preventDefault(); closeDialog(); };
modal.onclose = () => {
  if (!modal.open) {
    activeDialog = undefined;
    content.replaceChildren();
    $("#toast").hidden = true;
    document.body.append($("#toast"));
    promptBox.focus();
  }
};
function approval(item) {
  if (!item) {
    if (activeDialog?.ticket) modal.close();
    return;
  }
  if (activeDialog?.ticket === item.id) return;
  dialog("approval", "确认" + (tools[item.request.tool] || item.request.tool));
  activeDialog.ticket = item.id;
  const name = item.request.tool;
  if (name === "run_command") {
    content.append(el("p", "命令将以你的系统账号执行，能访问工作目录之外的文件和网络。请逐行核对，不要运行来源不明的命令。"),
      el("pre", item.request.args.command));
  }
  if (/^(list_workspace|read_file|write_file|edit_file|run_command|read_document|create_document)$/.test(name))
    content.append(line("工作目录", state.workspace));
  if (name.startsWith("mcp_")) content.append(el("p", "连接服务可能启动本机进程或访问外部系统。请核对服务和参数。"));
  if (name === "browser_run") content.append(el("p", "点击和输入可能会提交信息或触发外部操作，请核对网址及所有步骤。"));
  if (name.startsWith("feishu_")) content.append(el("p", "本次将使用当前登录的飞书个人账号。请核对可分享范围和写入目标。"));
  if (name.startsWith("gitlab_") && state.gitlab?.repo) {
    const {url, branch, chatId, topic} = state.gitlab.repo;
    content.append(line("仓库", url), line("提交分支", branch || "默认分支"));
    if (name === "gitlab_work_brief") {
      content.append(el("p", "将读取提交、个人 MR 与评论、待评审列表和指派给你的 Issue。"));
      if (item.request.args.scope !== "gitlab") content.append(line("飞书日程", "本人今日主日历"),
        line("飞书群", chatId && topic ? chatId : "不查询"), line("文档检索主题", topic || "不查询"));
    }
  }
  content.append(el("p", "工具结果会保存在当前会话，并提交给所选聊天模型。"));
  for (const [name, value] of [["当前任务", item.request.current], ["请求内容", item.request.args]]) {
    if (value) content.append(el("h3", name), el("pre", JSON.stringify(value, null, 2)));
  }
  content.append(actions(button("拒绝", closeDialog), button("允许这一次",
    () => run("answer", { ticket: item.id, allow: true }), "primary")));
}
$("#menu").onbeforetoggle = e => {
  if (e.newState !== "open") return;
  const rect = $("#more").getBoundingClientRect();
  $("#menu").style.top = rect.bottom + "px";
  $("#menu").style.left = Math.min(rect.left, innerWidth - 145) + "px";
};
$("#rename").onclick = () => {
  $("#menu").hidePopover();
  dialog("rename", "重命名对话");
  entry("对话名称", $("#title").textContent, "rename", "保存");
};
$("#remove").onclick = () => {
  $("#menu").hidePopover();
  dialog("delete", "删除这段对话？");
  content.append(el("p", "「" + $("#title").textContent + "」的聊天记录、关联事项、提醒和待确认记忆将被删除，无法撤销。"),
    actions(button("取消", closeDialog), button("确认删除", () => change("delete"), "destructive")));
};
$("#search").onclick = () => {
  if (!state) return;
  dialog("search", "搜索对话");
  const input = field("输入对话标题或项目名称"), results = el("div", "", "results");
  input.oninput = () => {
    const query = input.value.toLowerCase().trim();
    const rows = state.sessions.filter(s => (title(s) + " " + s.project).toLowerCase().includes(query));
    results.replaceChildren(...rows.map(s => sessionRow(s, true)));
    if (!rows.length) results.append(el("p", "没有匹配的对话"));
  };
  content.append(input, results);
  input.oninput();
  input.focus();
};
$("#project").onclick = () => {
  dialog("project", "切换项目");
  for (const name of new Set(state.sessions.map(s => s.project))) {
    const row = button(name, () => change("project", { text: name }), "session", "Folder");
    if (name === state.project) row.setAttribute("aria-current", "page");
    content.append(row);
  }
  content.append(el("h3", "新建项目"), el("p", "项目分别保存对话、事实和经历，共享个人画像与偏好。"));
  entry("新项目名称", "", "project", "创建并打开");
};
function line(name, value) {
  const row = el("div", "", "row");
  row.append(el("span", name), el("span", value));
  return row;
}
function draftBrief() {
  modal.close();
  if (mobile.matches) sidebar(false);
  fill("请结合 GitLab 和飞书生成项目工作简报，列出待我处理的事项和来源。\n" + promptBox.value);
}
function showWorkBrief(data) {
  dialog("brief", "项目工作简报");
  const { scope, gaps, limited } = data;
  content.append(line(state.project, "近 " + scope.days + " 天 · " + scope.branch),
    el("small", scope.repo));
  if (gaps.length) content.append(el("p", gaps.join("\n"), "briefWarning"));
  let count = 0;
  function section(title, items, format) {
    if (!items?.length) return;
    count += items.length;
    const box = el("section", "", "briefSection");
    box.append(el("h3", title + " · " + items.length));
    for (const [index, item] of items.entries()) {
      const [heading, details] = format(item, index);
      const entry = el("div"), link = el(item.url ? "a" : "strong", heading);
      if (item.url && /^https?:\/\//i.test(item.url)) {
        link.href = item.url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
      }
      entry.append(link);
      if (details) entry.append(el("small", details));
      box.append(entry);
    }
    content.append(box);
  }
  const refs = items => items.length ? " · 关联 " + items.join("、") : "";
  section("今日飞书日程", data.meetings, e => [e.title, e.start + " 至 " + e.end + refs(e.refs)]);
  section("指定我评审", data.reviews, r => [r.ref + " " + r.title, r.author + (r.draft ? " · 草稿" : "")]);
  section("分给我的 Issue", data.issues, r => [r.ref + " " + r.title, r.due ? "到期 " + r.due : "未设到期日"]);
  section("我的合并请求", data.authored, r => [r.ref + " " + r.title, r.source + " → " + r.target]);
  section("近期评审评论", data.notes.flatMap(n => (n.comments || []).map(c => ({ ...c, ref:n.ref }))),
    c => [c.ref + " " + c.text, c.author + (c.resolved === null ? "" : c.resolved ? " · 已解决" : " · 未解决")]);
  section("群消息与提交", data.messages, (m, i) => {
    const row = data.connections[i];
    return [m.text, m.time.slice(5,16).replace("T", " ") + " · " + row.status +
      " " + [...row.byReference,...row.byTopic].join("、") + "\n" + m.id];
  });
  section("分支提交", data.commits, c => [c.title, c.sha + " · " + c.author + refs(c.refs)]);
  section("相关飞书文档", data.documents, d => [d.title || d.id, d.id]);
  if (!count) content.append(el("p", "本次没有可展示的记录，请核对数据范围和登录状态。"));
  if (limited.length) content.append(el("p", "仅展示部分记录 · " + limited.join("、")));
  content.append(el("p", "群消息范围 · " + scope.messages + "。提交和群消息按时间筛选，MR 和 Issue 只看开放项。未匹配到记录不能证明没有进展。"),
    actions(button("返回设置", () => gitlabSettings()), button("在聊天中分析", draftBrief, "primary")));
  content.scrollTop = 0;
}
function gitlabSettings(config = state.gitlab) {
  const { revision, repo } = config;
  dialog("gitlab", "GitLab 与飞书");
  const panel = activeDialog;
  content.append(line("当前项目", state.project), el("p", "用 GitLab 官方工具 glab 登录后，填写仓库首页地址。登录凭据由 glab 管理，请勿在这里填写令牌。"));
  const form = el("div", "", "modelForm");
  function item(title, key, hint, max) {
    const label = el("label", title);
    const input = field(hint, repo?.[key] || "");
    input.maxLength = max;
    label.append(input);
    form.append(label);
    return input;
  }
  const url = item("GitLab 仓库", "url", "https://gitlab.com/group/project", 500);
  const branch = item("提交分支", "branch", "留空读取默认分支", 160);
  const chatId = item("飞书群 ID", "chatId", "oc_ 开头，留空不查消息", 132);
  const topic = item("飞书检索主题", "topic", "例如 订单服务，留空不查消息或文档", 80);
  const morning = el("input"), label = el("label", "早间简报附上项目工作进展", "checkLabel");
  morning.type = "checkbox";
  morning.checked = !!repo?.morning;
  label.append(morning);
  form.append(label);
  content.append(form, el("p", "简报会读取 GitLab、飞书今日主日历、按主题搜索的可见文档标题和指定群消息。启用早间补充后，请在「任务与日程」设置时间。自动简报仅保存在本机。"));
  const save = button("保存绑定", async () => {
    const next = await run("gitlab.bind", { revision, url:url.value, branch:branch.value, chatId:chatId.value, topic:topic.value, morning:morning.checked });
    if (next && activeDialog === panel) { gitlabSettings(next); toast("已保存，可点击核对仓库"); }
  }, "primary");
  const controls = actions(save);
  content.append(controls);
  if (!repo) return;
  const off = button("解除绑定", async () => {
    const next = await run("gitlab.off", { revision });
    if (next && activeDialog === panel) { gitlabSettings(next); toast("已解除当前项目的绑定"); }
  }, "danger");
  controls.prepend(off);
  const result = el("pre");
  result.hidden = true;
  const query = async name => {
    for (const b of lookup.children) b.disabled = true;
    result.hidden = false;
    result.textContent = "正在读取已保存的配置…";
    const data = await run(name, { revision });
    if (activeDialog !== panel) return;
    for (const b of lookup.children) b.disabled = false;
    if (data?.result.scope) return showWorkBrief(data.result);
    result.textContent = !data ? "读取失败，请检查配置和登录状态。" :
      "仓库可访问 · " + data.result.project + " · 默认分支 " + (data.result.defaultBranch || "未设置");
    result.scrollIntoView({ block:"nearest" });
  };
  const lookup = actions(button("核对仓库", () => query("gitlab.check")), button("预览本地简报", () => query("gitlab.brief")),
    button("在聊天中分析", draftBrief));
  content.append(el("h3", "使用已保存的绑定"), el("p", "核对和预览只在本机展示。选择在聊天中分析并发送后，工具结果会交给聊天模型。"), lookup, result);
}
$("#settings").onclick = () => {
  if (!state) return;
  dialog("settings", "设置");
  if (state.catalog) modelSettings();
  content.append(line("当前模型", $("#modelName").textContent),
    line("推理强度", $("#levelName").textContent || "服务默认"),
    line("飞书工具", state.feishu ? "已加载" : "未加载"),
    line("跨来源自动学习", state.learning));
  if (state.gitlab) content.append(actions(button("GitLab 与飞书", () => gitlabSettings(), "selected", "GitBranch")),
    el("small", state.gitlab.repo?.url || "当前项目未绑定仓库"));
  const inventory = el("details");
  inventory.append(el("summary", "已加载工具（" + state.tools.length + "）"));
  for (const tool of state.tools) inventory.append(line(tool.label, tool.name));
  content.append(el("h3", "工作目录"), el("pre", state.workspace), inventory);
  if (state.lastLearn) content.append(line("最近学习", new Date(state.lastLearn).toLocaleString("zh-CN") + (state.learnOK ? "" : " · 未完成")));
  content.append(el("p", "聊天模型会收到提问、上下文、相关记忆和工具结果。可在「记忆与画像」查看自动学习的模型与范围。关闭窗口后，已开启的独立学习仍会运行。"),
    el("h3", "外观"), actions(button("浅色", () => setTheme(false), "", "Sun"), button("深色", () => setTheme(true), "", "Moon")),
    el("h3", "快捷键"), line("发送消息", "Enter"), line("输入换行", "Shift + Enter"), line("新建对话", "Ctrl + I"), line("搜索对话", "Ctrl + K"));
};
function personalPanel(data, heartbeat) {
  const panel = activeDialog;
  const box = el("section", "", "personal");
  const { items, completed, notices, settings } = data;
  const format = ms => new Date(ms + 8 * 3600000).toISOString().slice(0, 16).replace("T", " ");
  async function update(action, args) {
    if (panel !== activeDialog || panel.saving) return;
    panel.saving = true;
    const result = await run("personal." + action, args);
    panel.saving = false;
    if (result && panel === activeDialog) $("#tasks").click();
  }
  box.append(line("主动服务", items.length + " 项待跟进"));
  box.append(el("p", !heartbeat ? "主动提醒总开关已关闭，可在终端用 /autonomy 1 开启。" :
    !settings.enabled ? "本项目已暂停通知，事项仍会保留。" : "仅在当前项目内提醒，按北京时间运行。默认 23:00 至次日 08:00 静默。"));
  if (notices.length) {
    const inbox = el("details");
    inbox.open = notices.some(n => !n.seen);
    inbox.append(el("summary", "最近提醒与简报"));
    if (inbox.open) inbox.append(button("全部标为已读", () => update("read", { through: notices[0].id })));
    for (const n of notices) inbox.append(el(n.seen ? "small" : "strong", format(n.sent)), el("p", n.text));
    box.append(inbox);
  }
  const config = el("details");
  config.append(el("summary", "提醒与简报设置"));
  function setting(label, type, value) {
    const row = el("label", label), input = el("input");
    input.type = type;
    if (type === "checkbox") input.checked = value;
    else input.value = value;
    row.append(input);
    config.append(row);
    return input;
  }
  const enabled = setting("开启项目通知", "checkbox", settings.enabled);
  const morning = setting("早间简报", "time", settings.morning);
  const evening = setting("晚间回顾", "time", settings.evening);
  const limit = setting("每天最多通知", "number", settings.limit);
  limit.min = 1; limit.max = 50;
  config.append(el("small", "清空时间即可关闭对应简报。达到上限后，未发出的提醒顺延。"),
    actions(button("保存设置", () => update("settings", { enabled: enabled.checked, morning: morning.value,
      evening: evening.value, limit: limit.valueAsNumber }), "primary")));
  box.append(config);
  if (!items.length) box.append(el("p", "试着说「明天上午九点提醒我交材料」或「我答应导师周五交报告」。"));
  for (const i of items) {
    const card = el("div", "", "item");
    const name = i.owner ? i.owner + "的" + i.title : i.title;
    const kind = { weekly: "每周", waiting: "等待确认", reminder: "提醒", promise: "承诺" }[i.kind];
    const status = i.paused ? "已暂停" : i.at ? format(i.at) : i.day ? i.day + " 待补时间" :
      i.kind === "promise" ? "仅记录" : "已提醒";
    card.append(el("b", name), el("div", kind + " · " + status, "caption"));
    if (i.kind === "weekly") card.append(el("small", "已完成 " + i.progress + " 个里程碑" +
      (i.until ? " · 到期 " + format(i.until).slice(0,10) : "")));
    const act = (operation, text) => update("change", { item: i.id, operation, text });
    const edit = el("input");
    edit.type = "datetime-local";
    edit.setAttribute("aria-label", "北京时间");
    edit.value = i.at ? format(i.at).replace(" ", "T") : i.day ? i.day + "T09:00" : "";
    const editor = actions(edit, button("确定", () => act("schedule", edit.value), "primary"));
    editor.hidden = true;
    const buttons = actions(button("完成", () => act("done")),
      button(i.at ? "改时间" : "设置提醒", () => { editor.hidden = !editor.hidden; if (!editor.hidden) edit.focus(); }));
    if (!i.paused && (i.at || (!i.day && i.kind !== "promise"))) buttons.append(button("推迟一小时", () => act("later")));
    if (i.at || i.paused) buttons.append(button(i.paused ? "恢复" : "暂停", () => act(i.paused ? "resume" : "pause")));
    buttons.append(button("移除", e => {
      const b = e.currentTarget;
      b.textContent = "确认移除";
      b.onclick = () => act("remove");
    }, "danger"));
    card.append(buttons, editor);
    box.append(card);
  }
  if (completed.length) {
    const history = el("details");
    history.append(el("summary", "最近完成"));
    for (const item of completed) history.append(line(item.owner ? item.owner + "的" + item.title : item.title, format(item.done)));
    box.append(history);
  }
  content.append(box);
}

$("#tasks").onclick = async () => {
  if (!state) return;
  dialog("tasks", "任务与日程");
  const panel = activeDialog;
  const data = await run("tasks");
  if (panel !== activeDialog) return;
  if (!data) return content.append(el("p", "读取失败，请重新打开。"));
  personalPanel(data.personal, data.heartbeat);
  content.append(el("h3", "本次对话的最近待办"));
  if (!data.todos.length) content.append(el("p", "最近一次执行没有待办事项。"));
  for (const t of data.todos) content.append(line(t.content, ({ pending: "待办", in_progress: "进行中", completed: "已完成" })[t.status] || t.status));
  content.append(el("h3", "项目定时任务"));
  if (!data.plans.length) content.append(el("p", "还没有定时任务。你可以在聊天里说「每天早上八点提醒我写工作计划」。"));
  for (const p of data.plans) {
    content.append(line(p.name, p.status), el("p", p.prompt));
    if (p.nextRunAt) content.append(el("small", "下次执行 " + p.nextRunAt + " · " + p.timezone));
  }
  content.append(el("p", "定时任务需要保持助手运行。"));
  if (state.gitlab) content.append(button("GitLab 与飞书", () => gitlabSettings(), "selected", "GitBranch"));
  if (state.feishu) content.append(button("在对话中查询飞书日程", () => {
    modal.close();
    if (mobile.matches) sidebar(false);
    $("#agenda").click();
  }, "selected", "CalendarDays"));
};
window.addEventListener("focus", () => { if (online && !state?.busy && !modal.open) run("sync"); });
