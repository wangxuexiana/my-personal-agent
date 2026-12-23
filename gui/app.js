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
    (state.learning === "运行中" ? " · 自动学习仍使用 DeepSeek" : " · 对话保存在本机");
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
  content.append(el("p", "「" + $("#title").textContent + "」的聊天记录和关联的待确认记忆将被删除，无法撤销。"),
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
$("#settings").onclick = () => {
  if (!state) return;
  dialog("settings", "设置");
  if (state.catalog) content.append(button("管理模型与密钥", manageModels, "selected", "Settings2"));
  content.append(line("当前模型", $("#modelName").textContent),
    line("推理强度", $("#levelName").textContent || "服务默认"),
    line("飞书工具", state.feishu ? "已加载" : "未加载"),
    line("跨来源自动学习", state.learning));
  const inventory = el("details");
  inventory.append(el("summary", "已加载工具（" + state.tools.length + "）"));
  for (const tool of state.tools) inventory.append(line(tool.label, tool.name));
  content.append(el("h3", "工作目录"), el("pre", state.workspace), inventory);
  if (state.lastLearn) content.append(line("最近学习", new Date(state.lastLearn).toLocaleString("zh-CN") + (state.learnOK ? "" : " · 未完成")));
  content.append(el("p", "聊天模型会收到提问、上下文、相关记忆和工具结果。后台学习、飞书和定时任务沿用原来的 DeepSeek 配置。关闭窗口后，已开启的自动学习会继续运行。"),
    el("h3", "外观"), actions(button("浅色", () => setTheme(false), "", "Sun"), button("深色", () => setTheme(true), "", "Moon")),
    el("h3", "快捷键"), line("发送消息", "Enter"), line("输入换行", "Shift + Enter"), line("新建对话", "Ctrl + I"), line("搜索对话", "Ctrl + K"));
};
$("#memory").onclick = async function memory() {
  if (!state) return;
  dialog("memory", "记忆与画像");
  const panel = activeDialog;
  content.append(el("p", "正在读取记忆…"));
  const data = await run("memory");
  if (panel !== activeDialog) return;
  content.replaceChildren();
  if (!data) return content.append(el("p", "读取失败，请重新打开。"));
  const { candidates, items } = data;
  const pending = button("待确认 " + candidates.length, () => show(true));
  const saved = button("已保存 " + items.length, () => show(false));
  const tabs = actions(pending, saved), list = el("div");
  content.append(tabs, list);
  function show(review) {
    pending.classList.toggle("selected", review);
    saved.classList.toggle("selected", !review);
    list.replaceChildren();
    const entries = review ? candidates : items;
    if (!entries.length) list.append(el("p", review ? "当前项目没有待确认的记忆。" : "还没有保存的记忆。可以在聊天中说「请记住…」。"));
    for (const m of entries) {
      const item = el("section", "", "item");
      item.append(el("small", m.label), el("h3", m.name), el("p", m.value));
      if (review) {
        if (m.previous) item.append(el("p", "原有内容 · " + m.previous));
        if (m.evidence || m.quote) {
          const info = el("details");
          info.append(el("summary", "查看依据"), el("p", m.evidence), el("p", m.quote));
          item.append(info);
        }
        const decide = async accept => {
          if (await run("review", { candidate: m.id, accept }) && panel === activeDialog) await memory();
        };
        item.append(actions(button("忽略", () => decide(false)), button(m.previous ? "确认更新" : "确认保存", () => decide(true), "primary")));
      }
      list.append(item);
    }
  }
  show(!!candidates.length);
};
$("#tasks").onclick = async () => {
  if (!state) return;
  dialog("tasks", "任务与日程");
  const panel = activeDialog;
  const data = await run("tasks");
  if (panel !== activeDialog) return;
  if (!data) return content.append(el("p", "读取失败，请重新打开。"));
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
  if (state.feishu) content.append(button("在对话中查询飞书日程", () => {
    modal.close();
    if (mobile.matches) sidebar(false);
    $("#agenda").click();
  }, "selected", "CalendarDays"));
};
window.addEventListener("focus", () => { if (online && !state?.busy && !modal.open) run("sync"); });
