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
  if (!p.ready && catalog.profiles.some(item => item.ready)) $("#modelName").textContent = "切换模型";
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
    if (target === $("#model") && !state.catalog.profiles.some(p => p.ready)) return manageModels();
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
function preferredLevel(p, choice, defaultChoice) {
  if (p.key === choice.key) return choice.level;
  return p.key === defaultChoice.key ? defaultChoice.level : p.levels[0];
}

function modelPicker(target) {
  const { profiles, choice, active, defaultChoice, revision } = state.catalog;
  const isModel = target === $("#model");
  picker.classList.toggle("compact", !isModel);
  picker.replaceChildren(el("small", isModel ? "当前对话模型" : "推理强度", "pickerTitle"));
  const select = async (p, level = preferredLevel(p, choice, defaultChoice)) => {
    picker.hidePopover();
    if (await modelAction("select", { key:p.key, level }, revision)) promptBox.focus();
  };
  if (isModel) {
    const list = el("div", "", "modelList");
    for (const p of profiles.filter(item => item.ready)) {
      const current = choice.key === p.key;
      let detail = p.vendorName || new URL(p.baseUrl).host;
      if (defaultChoice.key === p.key) detail += " · 新对话默认";
      list.append(option(p.name, detail, current,
        () => select(p)));
    }
    picker.append(list, button("添加或修改 API Key", () => manageModels(), "pickerLink", "Plus"));
  } else {
    if (active.levels.length === 1) {
      picker.append(el("p", "未启用推理参数，可在模型配置中选择支持的方式。"));
    } else {
      for (const level of active.levels) picker.append(option(levelLabel(active, level), "", choice.level === level,
        () => select(active, level)));
      picker.append(el("p", "强度越高，通常耗时越长，费用也可能增加。"));
    }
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

$("#switchModel").onclick = () => manageModels();

function manageModels(initialVendor) {
  if (!state?.catalog || state.busy) return;
  picker.hidePopover();
  dialog("models", "切换模型");
  const { profiles, active, choice, defaultChoice, revision } = state.catalog;
  const groups = Map.groupBy(profiles, p => p.vendor || "custom");
  const form = el("form", "", "modelForm");
  form.autocomplete = "off";
  function select(label, name) {
    const wrap = el("label", label);
    const node = el("select");
    node.name = name;
    wrap.append(node);
    form.append(wrap);
    return node;
  }
  const vendor = select("厂商", "vendor");
  for (const [id, items] of groups) {
    const name = items[0].vendorName || "自定义接口";
    vendor.add(new Option(name + (items[0].ready ? " · 已配置" : ""), id));
  }
  vendor.add(new Option("＋ 添加自定义接口", "new"));
  vendor.value = groups.has(initialVendor) ? initialVendor : active.vendor || "custom";
  const model = select("模型", "model");
  const keyLabel = el("label", "API Key");
  const secret = el("input");
  secret.type = "password";
  secret.name = "apiKey";
  secret.autocomplete = "new-password";
  secret.maxLength = 4096;
  const hint = el("small");
  keyLabel.append(secret, hint);
  form.append(keyLabel);
  const selected = () => profiles.find(p => p.key === model.value);
  const edit = button("编辑接口", () => editModel(selected()));
  const remove = button("移除密钥", () => {
    const p = selected();
    dialog("remove-key", "移除 " + p.vendorName + " 密钥？");
    content.append(el("p", p.env ? "此厂商将恢复使用本机环境变量。" : "此厂商下的模型需要重新填写密钥才能使用，已有对话会保留。"),
      actions(button("取消", () => manageModels(p.vendor)), button("确认移除", async () => {
        if (await modelAction("save", { key:p.key, clearKey:true }, revision)) manageModels(p.vendor);
      }, "destructive")));
  }, "danger");
  const save = button("切换", async () => {
    const p = selected();
    if (!p.ready && !secret.value.trim()) { secret.focus(); return toast("请填写 API Key。"); }
    save.disabled = true;
    const result = p.builtin && secret.value.trim()
      ? await modelAction("save", { key:p.key, apiKey:secret.value, activate:true }, revision)
      : await modelAction("select", { key:p.key, level:preferredLevel(p, choice, defaultChoice) }, revision);
    save.disabled = false;
    if (result) {
      secret.value = "";
      modal.close();
    }
  }, "primary");
  function refresh() {
    const p = selected();
    edit.hidden = p.builtin;
    remove.hidden = !p.builtin || !p.hasKey;
    keyLabel.hidden = !p.builtin;
    secret.required = !p.ready;
    secret.placeholder = p.hasKey ? "已保存，留空继续使用" : p.env ? "留空使用环境变量" : "粘贴 " + p.vendorName + " 的 API Key";
    hint.textContent = "仅用于 " + new URL(p.baseUrl).hostname + "，密钥在本机加密保存。";
    save.textContent = p.ready && !secret.value.trim() ? "切换模型" : "保存并使用";
  }
  function changeVendor() {
    secret.value = "";
    if (vendor.value === "new") return editModel();
    const items = groups.get(vendor.value);
    model.replaceChildren(...items.map(p => new Option(p.name, p.key)));
    if (items.some(p => p.key === active.key)) model.value = active.key;
    refresh();
  }
  vendor.onchange = changeVendor;
  model.onchange = refresh;
  secret.oninput = refresh;
  form.onsubmit = e => { e.preventDefault(); save.click(); };
  content.append(form, actions(remove, edit, button("取消", closeDialog), save));
  changeVendor();
  (selected().ready ? model : secret).focus();
}

function modelSettings() {
  const { active, choice, defaultChoice, revision } = state.catalog;
  const panel = activeDialog;
  const switchButton = button("切换模型", () => manageModels(), "selected", "Settings2");
  switchButton.disabled = state.busy;
  content.append(switchButton);
  if (!active.ready) return;
  const options = el("details");
  options.append(el("summary", "更多模型选项"));
  if (choice.key !== defaultChoice.key || choice.level !== defaultChoice.level) {
    options.append(button("新对话默认使用当前模型和强度", async () => {
      if (await modelAction("default", {}, revision)) $("#settings").click();
    }));
  }
  const test = button("测试连接", async () => {
    test.disabled = true;
    test.textContent = "正在测试…";
    const result = await run("model.test", { revision });
    if (panel !== activeDialog) return;
    test.textContent = result ? "连接成功" : "重新测试";
    test.disabled = false;
  });
  options.append(test, el("small", "仅发送 Reply OK，不附带聊天记录，服务商可能收费。"));
  content.append(options);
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
      modal.close();
    }
  }, "primary");
  const bar = actions(button("返回", () => manageModels()), save);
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
