"use strict";
const picker = $("#picker");
const levelNames = { off:"关闭", minimal:"极低", low:"低", medium:"中", high:"高", xhigh:"超高", max:"最高" };
const modeNames = { none:"不传推理参数", effort:"标准 · 低、中、高", extended:"扩展 · 含超高 (xhigh)",
  deepseek:"DeepSeek · 低到最高", qwen:"Qwen · 开启或关闭" };

function levelLabel(p, level) {
  if (p.toggle || p.mode === "qwen") return level === "off" ? "关闭" : "开启";
  if (!p.builtin && p.mode !== "deepseek" && level === "off") return "服务默认";
  return levelNames[level];
}
function renderModel({ catalog, model, busy }) {
  const p = catalog?.active;
  $("#modelName").textContent = p && !p.ready ? "选择厂商" : p?.name ?? model;
  $("#reasoning").hidden = !p?.ready || p.levels.length === 1;
  if (!p) return;
  $("#model").title = p.ready ? "选择模型 · " + p.modelId : "选择厂商并配置密钥";
  $("#levelName").textContent = p.levels.length === 1 ? "推理不可调" : "推理 · " + levelLabel(p, catalog.choice.level);
  if (busy) picker.hidePopover();
}

async function modelAction(action, data, revision = state.catalog.revision) {
  const updated = await run("model." + action, { ...data, revision });
  if (!updated) return;
  state.catalog = updated;
  state.configured = updated.active.ready;
  renderModel(state);
  controls();
  return updated;
}

function option(label, detail, selected, fn) {
  const row = button("", fn, "modelOption");
  const text = el("span");
  text.append(el("strong", label));
  if (detail) text.append(el("small", detail));
  row.append(text);
  if (selected) {
    row.classList.add("selected");
    row.append(icon("Check"));
  }
  return row;
}
function reviewPicker() {
  const { id, reviewMode: from, reviewLabels } = state;
  const details = {
    ask: "联网、工作目录、MCP 和飞书扩展工具每次都问。",
    auto: "搜索、读取网页和工作目录直接执行。写入、命令和飞书扩展操作先问。",
    full: "本对话内不再逐项询问，包括执行命令和修改飞书数据。",
  };
  picker.replaceChildren(el("small", "工具审查模式", "pickerTitle"));
  async function changeMode(mode) {
    const result = await run("tools.review", { id, from, mode, acknowledged: mode === "full" });
    if (!result) return;
    if (activeDialog?.type === "fullAccess") modal.close();
    toast("已切换为" + reviewLabels[mode]);
    promptBox.focus();
  }
  for (const [mode, label] of Object.entries(reviewLabels)) {
    const row = option(label, details[mode], mode === from, () => {
      picker.hidePopover();
      if (mode === from) return;
      if (mode !== "full") return changeMode(mode);
      dialog("fullAccess", "为当前对话开启完全访问？");
      content.append(el("p", "助手可以用你的系统权限运行命令、修改工作目录以外的文件、调用 MCP 服务和读写飞书数据。工具结果会发送给当前聊天模型。"),
        el("p", "请只对可信任务开启。切换对话或重启助手后恢复之前的模式。"),
        actions(button("取消", closeDialog), button("开启完全访问", () => changeMode(mode), "destructive")));
    });
    if (mode === "full") row.classList.add("danger");
    picker.append(row);
  }
  picker.append(el("p", "前两种模式会保存在本机。飞书机器人私聊和后台任务权限保持不变。"));
}

function openPicker(target) {
  if (picker.matches(":popover-open")) picker.hidePopover();
  if (target === $("#toolReview")) {
    picker.classList.remove("compact");
    reviewPicker();
  } else {
    if (!state?.catalog) return $("#settings").click();
    modelPicker(target);
  }
  picker.showPopover();
  picker.querySelector(".modelList .selected")?.scrollIntoView({ block:"nearest" });
  const rect = target.getBoundingClientRect();
  const height = picker.offsetHeight;
  const above = rect.top > height + 18 || rect.top > innerHeight - rect.bottom;
  picker.style.left = Math.max(10, Math.min(rect.left, innerWidth - picker.offsetWidth - 10)) + "px";
  picker.style.top = Math.max(8, above ? rect.top - height - 8 : Math.min(innerHeight - height - 8, rect.bottom + 8)) + "px";
  picker.querySelector(".selected")?.focus({ preventScroll:true });
}
function modelPicker(target) {
  const { profiles, choice, active, defaultChoice, revision } = state.catalog;
  const isModel = target === $("#model");
  picker.classList.toggle("compact", !isModel);
  picker.replaceChildren(el("small", isModel ? "当前对话模型" : "推理强度", "pickerTitle"));
  const select = async (p, level) => {
    picker.hidePopover();
    if (!p.ready) return editVendor(p);
    if (await modelAction("select", { key:p.key, level }, revision)) promptBox.focus();
  };
  if (isModel) {
    if (!profiles.some(p => p.ready)) return chooseVendor();
    const list = el("div", "", "modelList");
    for (const p of profiles.filter(item => item.ready)) {
      const current = choice.key === p.key;
      let detail = p.vendorName || new URL(p.baseUrl).host;
      if (defaultChoice.key === p.key) detail += " · 新对话默认";
      list.append(option(p.name, detail, current,
        () => select(p, current ? choice.level : defaultChoice.key === p.key ? defaultChoice.level : p.levels[0])));
    }
    picker.append(list, button("添加厂商", chooseVendor, "pickerLink", "Plus"),
      button("管理模型与密钥", manageModels, "pickerLink", "Settings2"));
  } else {
    if (active.levels.length === 1) {
      picker.append(el("p", "未启用推理参数，可在模型配置中选择支持的方式。"));
    } else {
      for (const level of active.levels) picker.append(option(levelLabel(active, level), "", choice.level === level,
        () => select(active, level)));
      picker.append(el("p", "强度越高，通常耗时越长，费用也可能增加。"));
    }
    picker.append(button("模型设置", manageModels, "pickerLink", "Settings2"));
  }
}
for (const target of [$("#model"), $("#reasoning"), $("#toolReview")]) {
  target.popoverTargetElement = picker;
  target.onclick = e => {
    e.preventDefault();
    if (picker.matches(":popover-open") && picker.dataset.source === target.id) return picker.hidePopover();
    picker.dataset.source = target.id;
    openPicker(target);
  };
}
window.addEventListener("resize", () => picker.hidePopover());

function manageModels() {
  picker.hidePopover();
  dialog("models", "模型与密钥");
  const panel = activeDialog;
  const { profiles, active, choice, defaultChoice, revision } = state.catalog;
  const defaults = profiles.find(p => p.key === defaultChoice.key);
  content.append(button("添加厂商", chooseVendor, "pickerLink", "Plus"));
  const shown = new Set();
  for (const p of profiles.filter(p => p.ready)) {
    if (p.builtin && shown.has(p.vendor)) continue;
    shown.add(p.vendor);
    const current = p.builtin ? active.vendor === p.vendor : active.key === p.key;
    const detail = p.hasKey ? "密钥已加密" : p.env ? "使用环境变量" : "本机免密";
    const row = option(p.vendorName || p.name, current ? active.name + " · " + detail : detail,
      false, () => p.builtin ? editVendor(current ? active : p) : editModel(p));
    row.append(icon("Pencil"));
    content.append(row);
  }
  content.append(button("高级 · 自定义接口", () => editModel(), "advancedLink", "SlidersHorizontal"),
    el("h3", "新对话默认设置"), el("p", defaults.name + " · " + levelLabel(defaults, defaultChoice.level)));
  if (choice.key !== defaultChoice.key || choice.level !== defaultChoice.level) {
    const setDefault = button("将当前模型和强度设为默认", async () => {
      if (await modelAction("default", {}, revision)) manageModels();
    }, "selected");
    setDefault.disabled = !active.ready;
    content.append(setDefault);
  }
  content.append(el("h3", "测试 " + active.name),
    el("p", "仅发送「Reply OK」和当前推理参数，不附带聊天记录。服务商可能收费。"));
  const test = button("测试连接", async () => {
    test.disabled = true;
    test.textContent = "正在测试…";
    const result = await run("model.test", { revision });
    if (panel !== activeDialog) return;
    test.textContent = result ? "连接成功" : "重新测试";
    test.disabled = false;
  }, "primary");
  test.disabled = !active.ready;
  content.append(test);
}

function chooseVendor() {
  picker.hidePopover();
  dialog("vendors", "选择模型厂商");
  const grid = el("div", "", "vendorGrid");
  const groups = Map.groupBy(state.catalog.profiles.filter(p => p.builtin), p => p.vendor);
  for (const [vendor, models] of groups) {
    const p = models.find(m => m.key === state.catalog.active.key) ?? models[0];
    const item = option(p.vendorName, p.ready ? "已配置" : models.length + " 个模型", false, () => editVendor(p));
    item.dataset.vendor = vendor;
    item.append(icon(p.ready ? "CircleCheck" : "ChevronRight"));
    grid.append(item);
  }
  content.append(el("p", "每家厂商只需填写一次 API Key，之后就能在对话中切换它的模型。"), grid,
    button("高级 · 自定义接口", () => editModel(), "advancedLink", "SlidersHorizontal"));
}

function editVendor(p) {
  dialog("vendor", p.vendorName);
  const { revision, profiles } = state.catalog;
  const form = el("form", "", "modelForm vendorForm");
  form.autocomplete = "off";
  const keyLabel = el("label", "API Key");
  const secret = el("input");
  secret.type = "password";
  secret.name = "apiKey";
  secret.autocomplete = "new-password";
  secret.maxLength = 4096;
  secret.placeholder = p.hasKey ? "留空保留现有密钥" : p.env ? "留空使用本机环境变量" : "粘贴 " + p.vendorName + " 的 API Key";
  keyLabel.append(secret);
  const modelLabel = el("label", "使用模型");
  const model = el("select");
  model.name = "model";
  for (const item of profiles.filter(m => m.vendor === p.vendor)) model.add(new Option(item.name, item.key));
  model.value = p.key;
  modelLabel.append(model);
  const tips = {
    dashscope:"请使用阿里云百炼北京地域的 API Key。",
    bigmodel:"请使用智谱开放平台通用 API Key。",
    "moonshotai-cn":"请使用月之暗面中国站 API Key。",
    "minimax-cn":"请使用 MiniMax 中国站 API Key。",
    google:"请使用 Google AI Studio 的 Gemini API Key。",
    deepseek:"此处的密钥只用于桌面对话，后台学习仍使用原配置。",
  };
  if (tips[p.vendor]) form.append(el("p", tips[p.vendor]));
  form.append(keyLabel, el("small", "密钥在本机加密保存，仅用于 " + new URL(p.baseUrl).hostname),
    modelLabel, el("small", profiles.some(m => m.ready) ? "可以在输入框下方随时切换模型。" : "首次配置的模型也将用于新对话。"));
  const save = button(p.ready ? "确认使用" : "保存并使用", async () => {
    if (!secret.value.trim() && !p.ready) { secret.focus(); return toast("请填写 API Key。"); }
    save.disabled = true;
    const result = await modelAction("save", { key:model.value, apiKey:secret.value, activate:true }, revision);
    save.disabled = false;
    if (!result) return;
    secret.value = "";
    modal.close();
  }, "primary");
  form.onsubmit = e => { e.preventDefault(); save.click(); };
  const bar = actions(button("换厂商", chooseVendor), save);
  if (p.hasKey) bar.prepend(button("移除密钥", () => {
    dialog("remove-key", "移除 " + p.vendorName + " 密钥？");
    content.append(el("p", p.env ? "此厂商将恢复使用本机环境变量。" : "此厂商下的模型需要重新填写密钥才能使用，已有对话会保留。"),
      actions(button("取消", () => editVendor(p)), button("确认移除", async () => {
        if (await modelAction("save", { key:p.key, clearKey:true }, revision)) manageModels();
      }, "destructive")));
  }, "danger"));
  content.append(form, bar);
  (p.ready ? model : secret).focus();
}

function editModel(p) {
  picker.hidePopover();
  dialog("model-edit", p ? "编辑模型" : "自定义接口");
  const { revision } = state.catalog;
  const form = el("form", "", "modelForm");
  form.autocomplete = "off";
  form.onsubmit = event => { event.preventDefault(); save.click(); };
  const inputs = {};
  function input(name, label, value, placeholder, type = "text") {
    const node = el("input");
    node.name = name;
    node.type = type;
    node.value = value ?? "";
    node.placeholder = placeholder;
    node.autocomplete = type === "password" ? "new-password" : "off";
    node.spellcheck = false;
    node.maxLength = type === "password" ? 4096 : 512;
    const wrap = el("label", label);
    wrap.append(node);
    form.append(wrap);
    inputs[name] = node;
    return node;
  }
  function select(name, label, choices, value) {
    const node = el("select");
    node.name = name;
    for (const [key, text] of Object.entries(choices)) node.add(new Option(text, key));
    node.value = value;
    const wrap = el("label", label);
    wrap.append(node);
    form.append(wrap);
    inputs[name] = node;
    return node;
  }
  {
    input("name", "显示名称", p?.name, "例如「我的本地模型」");
    const api = select("api", "接口协议（OpenAI 兼容）", { "openai-completions":"Chat Completions",
      "openai-responses":"Responses" }, p?.api || "openai-completions");
    input("baseUrl", "基础地址（Base URL）", p?.baseUrl, "https://api.openai.com/v1");
    form.append(el("small", "无需附加接口后缀。本机示例为 http://localhost:11434/v1。"));
    input("modelId", "模型 ID", p?.modelId, "填写服务商给出的模型 ID");
    const mode = select("mode", "推理方式", modeNames, p?.mode || "none");
    api.onchange = () => {
      for (const opt of mode.options) opt.disabled = api.value === "openai-responses" && ["deepseek","qwen"].includes(opt.value);
      if (mode.selectedOptions[0]?.disabled) mode.value = "effort";
    };
    api.onchange();
    form.append(el("small", "按服务商支持的参数选择。不确定时，可先不传推理参数。"));
  }
  const secret = input("apiKey", "API Key", "", p?.hasKey ? "留空保留已保存的密钥" : p?.env ? "留空使用环境变量" : "本机免密服务可留空", "password");
  form.append(el("small", "使用当前 Windows 账户加密保存。更换地址时需重新输入密钥。"));
  if (p?.hasKey) input("clearKey", "清除已保存的密钥", "", "", "checkbox").parentElement.className = "checkLabel";
  {
    const advanced = el("details");
    advanced.append(el("summary", "上下文与输出限制"));
    for (const [key, name, value] of [["contextWindow", "上下文长度", p?.contextWindow || 64000],
      ["maxTokens", "最大输出", p?.maxTokens || 8000]]) {
      advanced.append(input(key, name + "（Token）", value, "", "number").parentElement);
    }
    form.append(advanced);
    if (p) form.append(el("small", "编辑会影响所有使用此配置的对话。"));
  }
  const save = button("保存并使用", async () => {
    const data = { key:p?.key, activate:true };
    for (const [name, node] of Object.entries(inputs)) data[name] = node.type === "checkbox" ? node.checked : node.value;
    save.disabled = true;
    const result = await modelAction("save", data, revision);
    save.disabled = false;
    if (result) {
      secret.value = "";
      manageModels();
      toast("已保存，可在下方测试连接。");
    }
  }, "primary");
  const bar = actions(button("返回", manageModels), save);
  if (p) bar.prepend(button("删除", () => {
    dialog("model-delete", "删除模型配置？");
    content.append(el("p", "删除「" + p.name + "」和对应密钥。使用它的对话将恢复为 DeepSeek Flash，聊天记录保留。"),
      actions(button("取消", () => editModel(p)), button("删除配置", async () => {
        if (await modelAction("delete", { key:p.key }, revision)) manageModels();
      }, "destructive")));
  }, "danger"));
  content.append(form, bar);
  form.querySelector("input").focus();
}
connect();
