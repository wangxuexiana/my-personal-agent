import { createInterface } from "node:readline";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createRuntime } from "./runtime.ts";
import { defaultWorkspace } from "./tools/workspace.ts";
import { createFeishuIntegration } from "./integrations/feishu/index.ts";
import { createFeishuChannel } from "./notifications/feishu.ts";
import { createCalendarWatcher } from "./integrations/feishu/watcher.ts";
import { changeSubscription, createFeishuUserClient } from "./integrations/feishu/client.ts";
import { primaryCalendar } from "./integrations/feishu/calendar.ts";
import { decideHeartbeat } from "./heartbeat.ts";
import type { CalendarAssessment } from "./event-context.ts";
import { fileWatcher } from "./event-sources/file-watcher.ts";
import { memoryTier, retrievalQuery } from "./retrieval.ts";
import { labels, memoryKinds } from "./memory-manager.ts";
import { learningCommands } from "./learning/commands.ts";
import { resumeAutomatic } from "./learning/automatic.ts";
import { compressionLimits, estimateContext } from "./compaction.ts";
import { searchHistory } from "./tools/search-history.ts";
import { formatTodos } from "./tools/todos.ts";
import { createEventTrace, createTerminalListener } from "./events.ts";
import { describeSchedule, localTime } from "./schedules.ts";
import { reviewLabels, type Confirmation } from "./tool-policy.ts";

// 只有终端本人输入的本地命令能答复，普通聊天消息和模型输出都不能确认。
let nextApproval = 0;
let pendingApproval: { id: number; resolve: (yes: boolean) => void } | undefined;
async function confirmTool(request: Confirmation, signal?: AbortSignal) {
  if (pendingApproval || signal?.aborted) return false;
  const id = ++nextApproval;
  const { promise, resolve } = Promise.withResolvers<boolean>();
  pendingApproval = { id, resolve };
  const cancel = () => resolve(false);
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    console.log(`[等待确认 #${id}] 执行 #${request.taskId} · ${request.tool}`);
    if (request.current) console.log("当前定时任务", JSON.stringify(request.current));
    console.log("请求参数", JSON.stringify(request.args));
    console.log(`同意请输入 /approve ${id}，拒绝请输入 /deny ${id}。`);
    return await promise;
  } finally {
    signal?.removeEventListener("abort", cancel);
    pendingApproval = undefined;
  }
}

const dir = process.env.MY_AGENT_DATA_DIR || join(import.meta.dirname, "data");
mkdirSync(dir, { recursive: true });
const feishu = process.argv.includes("--feishu");
const workspace = defaultWorkspace();
mkdirSync(workspace, { recursive: true });
const runtime = createRuntime(join(dir, "sessions.db"), {
  workspace,
  integrations: feishu ? [createFeishuIntegration()] : [],
  notificationChannel: feishu ? createFeishuChannel() : undefined,
  heartbeat: { decide: process.env.DEEPSEEK_API_KEY?.trim() ? decideHeartbeat : undefined },
  confirmTool: process.stdin.isTTY ? confirmTool : undefined,
  backgroundMemory: !!process.env.DEEPSEEK_API_KEY?.trim(),
});
const { sessions } = runtime;
const learning = learningCommands(sessions, feishu);
resumeAutomatic(sessions);
console.log("工作目录", workspace, " · /tools 查看已加载的工具。工具结果随会话保存，并交给聊天模型。");
console.log("工具审查", reviewLabels[runtime.reviewMode], " · /review ask|auto|full 切换模式。");
if (feishu) console.log("[飞书] 可查机器人、消息、文档和日历，编辑文档或管理日程。确认前请核对目标和内容。");
if (feishu) console.log("/calendar [on|check|off] 本项目日历监听，默认关闭。开启后在本机保存标题、时间和进度，变化可由 DeepSeek 判断。/calendar subscribe 或 unsubscribe 单独管理飞书端订阅。");
if (feishu) console.log("/calendar context [on|off] 单独授权日程判断使用相关项目记忆、共享偏好和待办并提交给 DeepSeek，默认关闭。");
if (feishu) console.log("/inbox [on|off|history] 飞书本人私聊，默认关闭。开启后新文本会保存到本项目独立会话、交给 DeepSeek 并以机器人身份回复。切换项目或退出时停止。");
console.log("/notify 查看本项目通知设置，/notifications 查看最近发送记录。");
if (feishu) console.log(`飞书通知${runtime.notifications.enabled() ? "已开启" : "已关闭"}。/notify feishu on|off 持久设置本项目高重要性或紧急日程私信。/notify feishu test 会给当前登录的本人实际发送一条测试消息。`);
const { memory } = sessions;
const print = createTerminalListener();
const trace = process.argv.includes("--events") ? createEventTrace() : undefined;
runtime.subscribe(message => {
  if (message.type === "heartbeat") {
    console.log(`\n[主动提醒 · ${message.project}] ${message.text}`);
    if (process.stdin.isTTY && !closed) terminal.prompt(true);
    return;
  }
  if (message.type === "schedule_result") {
    console.log(`\n[定时任务 #${message.scheduleId} · ${message.name} · ${message.ok ? "完成" : "失败"}] ${message.text}\n历史结果见 /tasks ${message.sessionId}`);
    return;
  }
  if (message.sessionId !== runtime.current.id) return;
  if (message.type === "subagent") return console.log("[子助手]", message.line);
  print(message.event);
  trace?.(message.event);
});

const terminal = createInterface({ input: process.stdin, output: process.stdout });
let closed = false;
terminal.once("close", () => { closed = true; });
console.log(`个人助手 · 项目 ${runtime.current.project} · 会话 #${runtime.current.id} · 聊天保存在本机。当前会话、工具结果、相关记忆和技能会发送给 DeepSeek。`);
console.log("/project [名称] 切换记忆项目，不改变文件工具的目录。/new 在当前项目新建会话。");
console.log("/remember [profile|preference|semantic|episodic] 名称 内容，/forget [类型] 名称。省略类型表示共享偏好。");
console.log("/skill 名称 [Markdown内容] 查看或保存本项目步骤，/forget skill 名称 删除。");
console.log("/new  /sessions  /switch 编号  /delete 编号  /remember 名称 内容  /memories  /forget 名称  /exit");
console.log("/context 查看上下文用量和压缩阈值，/compact 手动压缩，/summary 看摘要，/search 关键词 查本会话原文。");
console.log("也可以直接说“请记住，以后讲代码多举例”。已保存的偏好会跨会话共享。");
console.log("/pin [类型] 名称 设为常驻，/unpin 取消，/importance [类型] 名称 1到10 调整分数。");
console.log("/archive [类型] 名称 归档，/archives 查看归档，/restore [类型] 名称 重新激活。");
console.log("/recall 问题 预览评分，/recall --history 问题 同时查归档。");
console.log("每 10 条用户消息或空闲 5 分钟，后台会请 DeepSeek 分析新发言，必要时对照相关旧记忆。");
console.log("/candidates 查看本会话候选和依据，/accept 编号 接受，/reject 编号 放弃。");
console.log("/learn chats 30 统一学习本项目终端和飞书机器人私聊，原始会话分开。执行时会将符合条件的本人消息及相关记忆提交给 DeepSeek。/learn 查看范围和定时设置。");
console.log("/memory-history [名称] 查看记忆变更，/rollback 变更编号 恢复到该次修改前的内容。");
console.log("忙时普通消息排队，/steer 内容 用于插话，Ctrl+C 停止当前任务并继续队列。");
console.log("/agents 查看子任务，/agents 编号 查看结果，/send 编号 内容 追加要求，/cancel 编号 取消。退出程序后子任务列表清空。");
console.log("/trigger 任务名 内容 手动派活，/trigger --low 任务名 内容 模拟低优先级定时任务，/file 路径 模拟文件通知（只发送路径）。");
console.log("/tasks [会话编号] 查看后台队列或最近结果，/runs [执行编号] 查看执行记录。未开始的任务重启后继续排队。");
console.log("/todos [执行编号] 查看任务清单，默认查看当前会话正在执行或最近一次的任务。");
console.log("/recover 执行编号 续接时只可读取信息和更新本次清单。缺少工具结果时，先用 /recover 执行编号 --result 调用编号 已核实的结果 补录。");
for (const task of sessions.tasks.interrupted()) {
  console.log(`[需核实] /runs ${task.id} · 会话 #${task.session_id} · ${task.error}`);
}
console.log("直接说“每天早上八点提醒我喝水”。/schedules 查看计划，/pause 编号 暂停，/resume 编号 恢复。程序运行时每 10 秒检查一次。");
console.log("/heartbeat [on|off|check] 查看、开启、关闭或检查主动提醒。/event 事件编号 内容 模拟事件。符合条件的线索和跟进时的近期发言会交给 DeepSeek 判断。");
console.log("/watch 文件夹路径 监听本层新增文件，默认只发送文件名。/watch 查看，/watch off 停止。切换项目或退出会自动停止。");
console.log("/autonomy [0|1|2|3 编号] 关闭主动判断、仅提醒、授权调查、执行长期指令。L2 和 L3 允许向 DeepSeek 提交新增 PDF 首页或 TXT、MD 开头最多 1200 个字符，以及相关项目事实和待办。");
console.log('/rule add "论文目录" "笔记目录" 研究主题 创建暂停的指令。/rules 查看，/rule on|off|delete 编号 启用、暂停或删除，/rule runs 查看记录。启用后会自动新建笔记，重启后继续监听。');
if (runtime.autonomy.level === 3) console.log("已恢复 L3 论文整理，正在监听：" + runtime.autonomy.directory);

let compacting: AbortController | undefined;
let calendar: ReturnType<typeof createCalendarWatcher> | undefined;
async function localCommand(input: string) {
  const [cmd, ...args] = input.split(/\s+/);
  const name = args[0];
  const { agent, compactor, tasks, project } = runtime.current;
  if (cmd === "/tools") return console.table(agent.state.tools.map(({ name, label }) => ({ name, label })));
  if (cmd === "/review") {
    if (name === "full" && (!process.stdin.isTTY || args.length !== 2 || args[1] !== "确认")) {
      return console.log("完全访问允许执行本机命令、修改文件和飞书数据，不再逐项询问。仅限当前对话，切换或重启失效。请在交互终端输入 /review full 确认");
    }
    if (name) runtime.setReviewMode(name, name === "full");
    return console.log("工具审查", reviewLabels[runtime.reviewMode], " · ask 逐项确认，auto 常规读取免确认，full 当前对话完全访问。");
  }
  if (cmd === "/learn") return learning.command(runtime.current.id, args);
  if (cmd === "/inbox") {
    if (!feishu) return console.log("请用 npm run start:feishu 启动。");
    const { inbox } = runtime;
    if (args.length > 1 || (name && !["on", "off", "history"].includes(name))) {
      return console.log("用法：/inbox [on|off|history]");
    }
    if (name === "history") {
      const rows = inbox.history();
      return rows.length ? console.table(rows) : console.log("本项目暂无飞书私聊任务。");
    }
    if (name === "on") await inbox.start();
    if (name === "off") inbox.stop();
    console.log(`飞书本人私聊 · 项目 ${project} · ${inbox.status()}`);
    if (name === "on") console.log("支持连续对话、查日程、整理待办、明确要求保存记忆和创建本地计划。群聊、附件及斜杠命令不处理。");
    return;
  }
  if (cmd === "/notify") {
    const n = runtime.notifications;
    if (args.length) {
      if (args.length !== 2 || name !== "feishu" || !["on", "off", "test"].includes(args[1])) {
        return console.log("用法：/notify 或 /notify feishu on|off|test");
      }
      if (args[1] === "off") n.disable();
      if (args[1] === "on") await n.enable();
      if (args[1] === "test") {
        const id = await n.test();
        if (id) console.log("飞书已确认测试消息，消息编号 " + id + "。自动通知开关不变。");
        return;
      }
    }
    console.log(`项目 ${project} · 终端通知保留 · 飞书通知${n.enabled() ? "已开启" : "已关闭"}`);
    console.log("只向绑定的本人发送高重要性或紧急日程的提醒正文。设置按项目保存，重启飞书模式后恢复。关闭会取消尚未发送的飞书通知。");
    if (!feishu) console.log("当前未启动飞书发送服务，请用 npm run start:feishu 启动。");
    if (!sessions.heartbeat.settings().enabled) console.log("主动提醒已关闭，自动发送暂停。");
    return;
  }
  if (cmd === "/notifications") {
    const rows = runtime.notifications.recent();
    const labels = { pending: "待发送", sending: "发送中", retry: "等待重试", sent: "已发送",
      failed: "未确认发送", cancelled: "已取消", expired: "已失效" };
    if (!rows.length) return console.log("本项目暂无通知记录。");
    for (const row of rows) {
      const label = row.channel === "terminal" ? "终端" : "飞书";
      const detail = row.event_id ? "事件 #" + row.event_id + " " + JSON.stringify(row.message) : "测试消息";
      const retry = row.status === "retry" ? " · 下次重试 " + localTime(row.next_retry_at) : "";
      const importance = row.importance ? " · 重要性" + ({ high: "高", medium: "中", low: "低" })[row.importance] : "";
      const urgency = row.urgent ? " · 紧急" : "";
      console.log(`#${row.id} ${localTime(row.sent_at ?? row.created_at)} · ${label} · ${labels[row.status]} · 尝试 ${row.attempts} 次 · ${detail}${importance}${urgency}${retry}`);
      if (row.error || row.message_id) console.log("  " + (row.error ?? row.message_id));
    }
    return;
  }
  if (cmd === "/calendar") {
    if (!feishu) return console.log("请用 npm run start:feishu 启动。");
    if (name === "context") {
      const mode = args[1];
      if (args.length > 2 || (mode && mode !== "on" && mode !== "off")) return console.log("用法：/calendar context [on|off]");
      if (mode === "on" && !sessions.heartbeat.settings().enabled) return console.log("请先开启 /heartbeat on。");
      if (mode) runtime.heartbeat.setCalendarContext(mode === "on");
      console.log("日历个性化判断" + (runtime.heartbeat.calendarContextEnabled() ? "已开启" : "已关闭") + " · 项目 " + project);
      return console.log("开启后，待判断日程最多附带 3 条相关项目记忆或共享偏好、3 条同会话待办给 DeepSeek。切换项目、停止日历、关闭心跳或退出时撤销。");
    }
    if (args.length > 1) return console.log("用法：/calendar [on|off|check|subscribe|unsubscribe]");
    if (name === "subscribe" || name === "unsubscribe") {
      const signal = AbortSignal.timeout(20_000);
      const id = await primaryCalendar(createFeishuUserClient(), signal);
      await changeSubscription(id, name === "subscribe", signal);
      return console.log(name === "subscribe" ? "已请求飞书订阅主日历。还需在开放平台配置日程变更事件和长连接。" : "已取消飞书端主日历订阅。");
    }
    if (name === "off") {
      runtime.heartbeat.setCalendarContext(false);
      if (calendar) runtime.sources.stop(calendar.name);
      return console.log("本地日历监听已关闭，保留同步进度。飞书端订阅不变。");
    }
    if (name === "on" && !calendar?.active) {
      if (!sessions.heartbeat.settings().enabled) return console.log("请先开启 /heartbeat on。");
      calendar = createCalendarWatcher(sessions.sync, project, () => !!sessions.heartbeat.settings().enabled);
      runtime.sources.start(calendar);
      await calendar.idle();
    } else if (name === "check" && calendar?.active) await calendar.check();
    else if (name && name !== "check" && name !== "on") return console.log("用法：/calendar [on|off|check|subscribe|unsubscribe]");
    if (!calendar?.active) return console.log("日历监听未开启，用 /calendar on 开启。");
    console.log("每 5 分钟检查主日历，切换项目或退出时停止。", calendar.status());
    if (!process.env.DEEPSEEK_API_KEY?.trim()) console.log("未配置 DeepSeek，仅在本地记录变化，见 /heartbeat。");
    return;
  }
  if (cmd === "/rule" || cmd === "/rules") {
    const rules = runtime.instructions;
    if (name === "add") {
      const match = input.match(/^\/rules?\s+add\s+(?:"([^"]+)"|(\S+))\s+(?:"([^"]+)"|(\S+))\s+(.+)$/);
      if (!match) return console.log('用法：/rule add "论文目录" "笔记目录" 研究主题');
      const rule = rules.create(match[1] ?? match[2], match[3] ?? match[4], match[5]);
      console.log(`已保存 #${rule.id}，尚未启用。核对后输入 /autonomy 3 ${rule.id} 授权自动整理。`);
    } else if (name === "runs") {
      const history = rules.runs();
      return history.length ? console.table(history.map(r => ({
        指令: r.rule_id, 文件: r.file, 时间: localTime(Number(r.created_at)), 状态: r.status, 结果: r.result,
      }))) : console.log("本项目暂无自动整理记录。");
    } else if (name === "on" || name === "off" || name === "delete") {
      if (args.length !== 2 || !/^\d+$/.test(args[1])) return console.log("请提供一个指令编号。");
      rules.manage(Number(args[1]), name);
      console.log(name === "on" ? "已启用 L3，停止监听会暂停指令。" : name === "off" ? "已暂停。" : "已删除指令，已有笔记保留。");
    } else if (name) return console.log("用法：/rules 或 /rule add|on|off|delete|runs");
    const rows = rules.list();
    if (!rows.length) return console.log("本项目暂无长期指令。");
    for (const rule of rows) {
      console.log(`#${rule.id} · ${rule.enabled ? "启用" : "暂停"} · ${rule.topic} · 每天最多 ${rule.daily_limit} 次 · 不覆盖已有文件`);
      console.log(`  论文目录 ${rule.input}\n  笔记目录 ${rule.output}`);
    }
    return;
  }
  if (cmd === "/autonomy") {
    if (args.length > 2 || (name && !/^[0123]$/.test(name)) || (args[1] && (name !== "3" || !/^\d+$/.test(args[1])))) {
      return console.log("用法：/autonomy [0|1|2|3 编号]");
    }
    if (name) runtime.autonomy.set(Number(name), args[1] ? Number(args[1]) : undefined);
    const { level, directory } = runtime.autonomy;
    console.log(["L0 · 已关闭主动判断。", "L1 · 只判断是否提醒，不读取文件正文。",
      "L2 · 可调查本次授权后新增的文件，停止监听即撤销。目录：" + directory,
      "L3 · 已授权自动整理论文笔记，重启后继续。正在监听：" + directory][level]);
    return;
  }
  if (cmd === "/watch") {
    const path = input.slice(cmd.length).trim();
    if (!path) {
      const watcher = runtime.sources.list().find(s => s.name === "file-watcher");
      return console.log(watcher ? "正在监听：" + watcher.description : "当前没有监听文件夹。");
    }
    if (path === "off") return console.log(runtime.sources.stop("file-watcher") ? "已停止监听。" : "当前没有监听文件夹。");
    const source = fileWatcher(path.replace(/^"(.*)"$/, "$1"));
    runtime.sources.start(source);
    console.log("正在监听：" + source.description);
    if (!sessions.heartbeat.settings().enabled) console.log("主动提醒已关闭，开启 /heartbeat on 后才会接收新事件。");
    else if (!process.env.DEEPSEEK_API_KEY?.trim()) console.log("未配置模型，新增文件名先保存在本地，配置后再判断。");
    return;
  }
  if (cmd === "/heartbeat" || cmd === "/event") {
    const { heartbeat } = runtime;
    const connected = !!process.env.DEEPSEEK_API_KEY?.trim();
    if (cmd === "/event") {
      if (args.length < 2) return console.log("用法：/event 事件编号 内容");
      if (!connected) return console.log("请设置 DEEPSEEK_API_KEY 后重启。");
      console.log(heartbeat.signal(name, args.slice(1).join(" ")) ? "已记录事件。" : "本项目已记录这个编号，已忽略。");
    } else {
      if (args.length > 1 || (name && !["on", "off", "check"].includes(name))) {
        return console.log("用法：/heartbeat [on|off|check]");
      }
      if (name === "on" || name === "off") heartbeat.enable(name === "on");
      if (name === "check") heartbeat.check();
    }
    if (!process.stdin.isTTY) await heartbeat.waitForIdle();
    if (cmd === "/event") return;
    const { intervalMs, quietStart, quietEnd, cooldownMs, dailyLimit, followUpMs } = heartbeat.config;
    const store = sessions.heartbeat;
    const used = store.calls(localTime(Date.now()).slice(0, 10));
    console.log(`主动提醒${store.settings().enabled ? "已开启" : "已关闭"} · L${runtime.autonomy.level} · 今日模型判断 ${used}/${dailyLimit} 次 · 各项目共用`);
    if (!connected) console.log("未配置 DEEPSEEK_API_KEY，暂停模型判断。");
    console.log(`每 ${intervalMs / 60000} 分钟检查 · 北京时间 ${quietStart} 点至 ${quietEnd} 点免打扰 · 普通提醒间隔至少 ${cooldownMs / 3600000} 小时 · 未完成事项 ${followUpMs / 3600000} 小时后跟进`);
    const { calendarDebounceMs, calendarWindowMs, urgentLeadMs, urgentDebounceMs } = heartbeat.config;
    if (feishu) console.log(`同一日程等 ${calendarDebounceMs / 1000} 秒合并，最长 ${calendarWindowMs / 60000} 分钟。临近 ${urgentLeadMs / 60000} 分钟的时间变化等 ${urgentDebounceMs / 1000} 秒，不受普通冷却限制。`);
    if (feishu) console.log("日历个性化判断" + (heartbeat.calendarContextEnabled() ? "已开启" : "已关闭") + " · /calendar context on|off");
    const labels: Record<string, string> = { pending: "待检查", checking: "判断中", ready: "待展示",
      merged: "已并入后续变更", sent: "已提醒", quiet: "不提醒", failed: "判断失败", denied: "已拦截" };
    for (const row of store.recent(project)) {
      const detail = JSON.stringify(row.event_key.startsWith("event:source:") ? row.content : row.event_key);
      const count = row.calendar_window ? JSON.parse(row.calendar_window).count : 0;
      const group = count > 1 ? `合并 ${count} 次 · ` : "";
      const due = row.state === "pending" && (row.calendar_key || row.decision === "DEFER")
        ? "最早判断时间 " + localTime(row.due_at) : "";
      console.log(`#${row.id} ${localTime(row.created_at)} ${detail} · ${group}${row.decision ?? ""} ${labels[row.state]} ${row.message ?? due}`);
      if (row.assessment) {
        const a: CalendarAssessment = JSON.parse(row.assessment);
        const level = a.importance ? { high: "高", medium: "中", low: "低" }[a.importance] : "未标注";
        const method = a.method === "semantic" ? "语义检索" : a.method === "keyword" ? "关键词匹配" : "仅日程";
        console.log(`  重要性 ${level} · 判断时${a.urgent ? "紧急" : "不紧急"} · ${method}`);
        if (a.memories.length) console.log("  候选记忆", JSON.stringify(a.memories));
        if (a.tasks.length) console.log("  候选待办", JSON.stringify(a.tasks));
        if (a.reason) console.log("  判断依据", a.reason);
      }
    }
    return;
  }
  if (cmd === "/project" && !name) return console.log("当前项目：" + project);
  if (cmd === "/approve" || cmd === "/deny") {
    if (!pendingApproval || args.length !== 1 || name !== String(pendingApproval.id)) {
      return console.log("没有匹配的待确认操作。");
    }
    pendingApproval.resolve(cmd === "/approve");
    return;
  }
  if (cmd === "/recover") {
    if (!/^#?[1-9]\d*$/.test(name) || (args.length !== 1 && (args[1] !== "--result" || args.length < 4))) {
      return console.log("用法：/recover 执行编号 [--result 调用编号 已核实的结果]");
    }
    const id = Number(name.replace(/^#/, ""));
    const result = args.length === 1 ? undefined : { callId: args[2], text: args.slice(3).join(" ") };
    console.log(runtime.recoverTask(id, result));
    if (result) return console.log(`仅补录结果。确认结果已齐后用 /recover ${id} 续接。`);
    if (!process.stdin.isTTY) await runtime.waitForIdle(sessions.tasks.get(id).session_id);
    return;
  }
  if (cmd === "/todos") {
    if (args.length > 1 || (name && !/^#?[1-9]\d*$/.test(name))) return console.log("用法：/todos [执行编号]");
    const id = name ? sessions.tasks.get(Number(name.replace(/^#/, ""))).id
      : runtime.current.taskId ?? sessions.tasks.latestId(runtime.current.id);
    if (id === undefined) return console.log("本会话还没有执行记录。");
    return console.log(formatTodos(id, sessions.tasks.getTodos(id)));
  }
  if (cmd === "/runs") {
    const status = { pending: "等待中", running: "运行中", completed: "已完成", failed: "失败",
      interrupted: "意外中断", cancelled: "已取消" };
    const source = { chat: "聊天", manual: "手动", file: "文件", schedule: "定时", feishu: "飞书私聊" };
    if (!name) {
      const rows = sessions.tasks.list().map(t => ({
        执行编号: t.id, 会话: t.session_id, 来源: source[t.source], 状态: status[t.status],
        创建时间: localTime(t.created_at), 任务: t.prompt.replace(/\s+/g, " ").slice(0, 28),
      }));
      return rows.length ? console.table(rows) : console.log("暂无执行记录。");
    }
    if (args.length !== 1 || !/^#?[1-9]\d*$/.test(name)) return console.log("用法：/runs [执行编号]");
    const t = sessions.tasks.get(Number(name.replace(/^#/, "")));
    const recovery = t.status === "interrupted" ? sessions.tasks.inspectRecovery(t) : undefined;
    if (recovery?.action === "review" && recovery.missing) {
      for (const call of recovery.missing) console.log(`[待核实 ${call.id}] ${call.name}(${JSON.stringify(call.args)})`);
    }
    return console.log({
      执行编号: t.id, 会话: t.session_id, 来源: source[t.source], 计划编号: t.schedule_id,
      状态: status[t.status], 任务: t.prompt, 最后保存的消息编号: t.checkpoint,
      创建时间: localTime(t.created_at), 开始时间: t.started_at && localTime(t.started_at),
      更新时间: localTime(t.updated_at), 结束时间: t.finished_at && localTime(t.finished_at), 原因: t.error,
    });
  }
  if (cmd === "/schedules") {
    const plans = sessions.schedules.list().map(s => ({ project: s.project, ...describeSchedule(s) }));
    return plans.length ? console.table(plans) : console.log("暂无定时任务。");
  }
  if (cmd === "/pause" || cmd === "/resume") {
    if (args.length !== 1 || !/^#?[1-9]\d*$/.test(name)) return console.log(`用法：${cmd} 编号`);
    const plan = sessions.schedules.pause(Number(name.replace(/^#/, "")), cmd === "/pause");
    return console.log(describeSchedule(plan));
  }
  if (cmd === "/trigger" || cmd === "/file") {
    const low = name === "--low";
    const [taskId, ...content] = low ? args.slice(1) : args;
    if (cmd === "/trigger" && !content.length) return console.log("用法：/trigger [--low] daily-news 整理今日简报");
    if (cmd === "/file" && !name) return console.log("用法：/file 文件路径");
    if (!process.env.DEEPSEEK_API_KEY?.trim()) return console.log("运行后台任务需要 DEEPSEEK_API_KEY。");
    const { sessionId, status } = cmd === "/trigger"
      ? runtime.dispatch({ type: "schedule.triggered", source: "scheduler", taskId, content: content.join(" "),
          priority: low ? "low" : "normal" })
      : runtime.dispatch({ type: "file.created", source: "file-watcher", path: input.slice(cmd.length).trim() });
    console.log(`后台会话 #${sessionId} ${status === "queued" ? "已排队" : "已启动"}，用 /tasks ${sessionId} 查看。`);
    if (!process.stdin.isTTY) await runtime.waitForIdle(sessionId);
    return;
  }
  if (cmd === "/tasks") {
    const items = runtime.taskSessions();
    if (!name) return items.length ? console.table(items.map(t => ({
      编号: t.id, 任务: t.key, 状态: t.status === "running" ? "运行中" : t.busy ? "排队中" : "空闲",
      优先级: t.priority === "normal" ? "普通" : t.priority === "low" ? "低" : "—", 等待数: t.waiting,
    }))) : console.log("暂无后台会话。");
    const item = items.find(t => t.id === Number(name.replace(/^#/, "")));
    if (!item) return console.log("找不到这个后台会话。");
    if (item.status === "queued") return console.log(`这个会话有 ${item.waiting} 条任务正在排队。`);
    if (item.busy) return console.log(`任务正在运行，另有 ${item.waiting} 条待执行。`);
    const last = sessions.getMessages(item.id).at(-1);
    if (last?.role !== "assistant" || last.stopReason !== "stop") return console.log("最近一次任务未正常完成。");
    return console.log(last.content.filter(p => p.type === "text").map(p => p.text).join("") || "未返回文字。");
  }
  if (cmd === "/agents") {
    if (name) return console.log(tasks.inspect(name));
    const items = tasks.list();
    return items.length ? console.table(items) : console.log("当前会话暂无子任务。");
  }
  if (cmd === "/send") {
    if (!name || args.length < 2) return console.log("用法：/send 编号 内容");
    tasks.send(name, args.slice(1).join(" "));
    return console.log(`已向 ${name} 追加指令。`);
  }
  if (cmd === "/cancel") return console.log(tasks.cancel(name));
  if (cmd === "/context") {
    const tokens = estimateContext(agent.state.messages, compactor.checkpoint);
    console.log(`${agent.state.model.id} · 模型窗口 ${agent.state.model.contextWindow} Token · 压缩检查用量约 ${tokens} Token`);
    const { total, reply } = agent.budget.limits(agent.state.model);
    const { trigger, keep } = compressionLimits({ total, reply });
    console.log(`输入约 ${trigger} Token 或历史放不下时自动压缩，近期原文目标约 ${keep} Token · 已压缩 ${compactor.checkpoint.count} 次`);
    console.log(`单次预算 ${total} Token · 输入最多约 ${total - reply} · 回答预留 ${reply}`);
    const report = agent.budget.last;
    if (report) {
      console.log(`上次组装的输入约 ${report.input} Token，其中系统规则、工具和当前轮约 ${report.required} Token。`);
      const names = { task: "当前任务", history: "历史对话", summary: "历史摘要", memory: "长期记忆", skills: "技能列表", extra: "其他插件" };
      console.table(report.groups.map(g => ({
        模块: names[g.name], 申请估值: g.requested, 采用估值: g.used, 省略条数或轮数: g.omitted,
      })));
    }
    return;
  }
  if (cmd === "/summary") return console.log(compactor.checkpoint.summary || "当前会话还没有摘要。");
  if (cmd === "/search") {
    const hits = searchHistory(sessions, runtime.current.id, args.join(" "), true);
    return console.log(hits.join("\n") || "本会话没有匹配原文。");
  }
  if (cmd === "/sessions") {
    for (const s of sessions.listSessions()) {
      console.log(`${s.id === runtime.current.id ? "*" : " "} #${s.id} [${s.project}] ${s.title ?? "新会话"}`);
    }
    return;
  }
  if (cmd === "/memories" || cmd === "/archives") {
    console.log("当前项目：" + project);
    for (const kind of memoryKinds) {
      for (const m of memory.list(project, kind)) {
        const tier = memoryTier(m);
        if (cmd === "/archives" && tier !== "归档") continue;
        const stats = kind === "profile" ? "" : ` · 重要性 ${m.importance}/10 · 提及 ${m.mentions} 次`;
        console.log(`[${labels[kind]} · ${tier}${stats}] ${m.name}：${m.value}`);
      }
    }
    if (cmd === "/memories") for (const skill of memory.skills.names(project)) console.log("[项目技能] " + skill);
    return;
  }
  if (cmd === "/memory-history") {
    const rows = memory.history(project, name);
    if (!rows.length) return console.log("没有匹配的记忆变更。");
    for (const row of rows) {
      console.log(`#${row.id} [${labels[row.kind]} · ${row.source} · ${localTime(row.created_at)}] ${row.name}：${row.before_value ?? "（无）"} → ${row.after_value}`);
      console.log(`  ${row.reason}${row.quote ? " · 原话：" + row.quote : ""}`);
    }
    return;
  }
  if (cmd === "/candidates") {
    const items = sessions.candidates(runtime.current.id);
    if (!items.length) return console.log("当前会话没有待确认的记忆。");
    for (const item of items) {
      const action = item.action === "MERGE" ? "补充" : item.action === "UPDATE" ? "更新" : item.previous ? "冲突" : "新增";
      console.log(`#${item.id} [${action} · ${labels[item.kind ?? "preference"]} · 重要性 ${item.importance} · 提及 ${item.mentions} 次] ${item.name}`);
      if (item.previous) console.log("  原内容：" + item.previous);
      const sources = sessions.learning.evidence(item.id);
      if (sources) console.log("  来源：" + sources);
      console.log(`  建议内容：${item.value}\n  依据：${item.quote}\n  原因：${item.reason ?? ""}`);
    }
    return;
  }
  if (runtime.busy) return console.log("请等任务结束后再操作，或按 Ctrl+C 停止。");

  if (cmd === "/rollback") {
    if (args.length !== 1 || !/^#?[1-9]\d*$/.test(name)) return console.log("用法：/rollback 变更编号");
    const item = memory.rollback(project, Number(name.replace(/^#/, "")));
    return console.log(`已恢复[${labels[item.kind]}] ${item.name}：${item.value}`);
  } else if (cmd === "/project") {
    runtime.switchProject(args.join(" "));
  } else if (cmd === "/skill") {
    if (!name) return console.log("本项目技能目录：" + memory.skills.directory(project));
    if (args.length === 1) return console.log(memory.skills.read(project, name));
    memory.skills.save(project, name, args.slice(1).join(" "));
    return console.log("已保存本项目技能：" + name);
  } else if (cmd === "/compact") {
    if (!process.env.DEEPSEEK_API_KEY?.trim()) return console.log("生成摘要需要 DEEPSEEK_API_KEY。");
    compacting = new AbortController();
    try {
      const result = await compactor.compact(agent, true, compacting.signal);
      console.log(result ? `已整理 ${result.cut} 条消息，约 ${result.before} → ${result.after} Token，原文已保留。`
        : "可压缩的旧消息太少，或摘要没有变短，保留原上下文。");
    } catch {
      console.error(compacting.signal.aborted ? "已取消压缩。" : "压缩失败，原上下文保持不变。");
    } finally {
      compacting = undefined;
    }
    return;
  } else if (cmd === "/pin" || cmd === "/unpin" || cmd === "/archive" || cmd === "/restore" || cmd === "/importance") {
    const action = cmd.slice(1) as Parameters<typeof memory.manage>[3];
    const score = action === "importance" ? Number(args.pop()) : undefined;
    const kind = args.length === 2 ? memoryKinds.find(k => k === args[0]) : "preference";
    if (!kind || !args.length || args.length > 2) return console.log(`用法：${cmd} [类型] 名称${action === "importance" ? " 分数" : ""}`);
    const key = args.at(-1)!;
    if (!memory.manage(project, kind, key, action, score)) return console.log("找不到这条记忆。");
    const m = memory.list(project, kind).find(item => item.name === key)!;
    return console.log(`[${labels[kind]} · ${memoryTier(m)}] ${key} · 重要性 ${m.importance}/10`);
  } else if (cmd === "/recall") {
    const history = name === "--history";
    if (history) args.shift();
    if (!args.length) return console.log("用法：/recall [--history] 问题");
    const query = retrievalQuery([...agent.state.messages,
      { role: "user", content: args.join(" "), timestamp: Date.now() }]);
    const { pinned, hits } = await memory.recall(project, query, undefined, history || undefined);
    console.log("本地检索：" + query);
    for (const p of pinned) console.log(`[${labels[p.kind]} · 常驻] ${p.name}：${p.value}`);
    for (const { item, score, relevance, importance, recency, frequency } of hits) {
      console.log(`[${labels[item.kind]} · ${memoryTier(item)} · 综合 ${score.toFixed(3)}] ${item.name}：${item.value}`);
      console.log(`  相关 ${relevance.toFixed(3)} · 重要 ${importance.toFixed(2)} · 新鲜 ${recency.toFixed(2)} · 频率 ${frequency.toFixed(2)}`);
    }
    if (!hits.length) console.log("没有命中按需记忆。");
    return;
  } else if (cmd === "/accept" || cmd === "/reject") {
    if (args.length !== 1 || !/^#?[1-9]\d*$/.test(name)) return console.log(`用法：${cmd} 编号`);
    sessions.review(runtime.current.id, Number(name.replace(/^#/, "")), cmd === "/accept");
    return console.log(cmd === "/accept" ? "已按候选标注的范围保存。" : "已放弃这条候选。");
  } else if (cmd === "/new") {
    runtime.newSession();
  } else if (cmd === "/switch" || cmd === "/delete") {
    const id = Number(name?.replace(/^#/, ""));
    if (args.length !== 1 || !/^#?[1-9]\d*$/.test(name) || !Number.isSafeInteger(id)) {
      return console.log(`用法：${cmd} 编号`);
    }
    if (cmd === "/switch") runtime.switchSession(id);
    else {
      await runtime.deleteSession(id);
      console.log(`已删除会话 #${id} 和它的消息，共享偏好保留。`);
    }
  } else if (cmd === "/remember" || cmd === "/forget") {
    if (cmd === "/forget" && name === "skill" && args.length === 2) {
      return console.log(memory.skills.forget(project, args[1]) ? "已删除该项目技能。" : "没有该项目技能。");
    }
    const kind = memoryKinds.find(k => k === name);
    const [key, ...value] = kind ? args.slice(1) : args;
    const type = kind ?? "preference";
    if (cmd === "/remember") {
      if (!value.length) return console.log("用法：/remember [类型] 名称 内容");
      memory.save(project, type, key, value.join(" "));
      console.log(`已保存${labels[type]}，可用相同类型和名称更新。`);
    } else {
      if (!key || value.length) return console.log("用法：/forget [类型] 名称");
      if (!memory.forget(project, type, key)) return console.log("没有这条记忆。");
      console.log(`已移除${labels[type]}和对应的记忆版本，历史对话保持原样。`);
    }
    return;
  } else return console.log("未知命令。输入 /sessions 查看会话。");
  console.log(`当前项目 ${runtime.current.project} · 会话 #${runtime.current.id}`);
}

function handleInput(input: string) {
  if (/^\/steer(?:\s|$)/.test(input)) {
    const text = input.slice("/steer".length).trim();
    if (!text) return console.log("用法：/steer 只看后端");
    if (!runtime.steer(text)) return console.log("当前没有可插话的任务，请直接输入消息。");
    console.log("[已插话] 下次调用模型时带上这句话。");
    return;
  }
  if (!process.env.DEEPSEEK_API_KEY?.trim()) return console.log("请设置 DEEPSEEK_API_KEY 后重启，本地命令仍可用。");
  const receipt = runtime.dispatch({ type: "message.received", source: "terminal", content: input });
  if (receipt.status === "queued") return console.log("[已排队] 前面的任务结束后按顺序处理。");
  // 不阻塞输入循环，这样运行期间还能接收插话和中断。
  void runtime.waitForIdle()
    .catch(error => console.error("执行失败：", error.message))
    .finally(() => {
      if (process.stdin.isTTY && !closed) terminal.prompt(true);
    });
}

function interrupt() {
  if (learning.interrupt()) return;
  if (compacting) return compacting.abort();
  if (!runtime.interrupt()) return terminal.close();
  console.log("\n[正在停止] 保留已排队的普通消息。");
}

terminal.on("SIGINT", interrupt);
process.on("SIGINT", interrupt);
try {
  if (process.stdin.isTTY) terminal.prompt();
  for await (const line of terminal) {
    const input = line.trim();
    if (input === "/exit") break;
    if (input.startsWith("/") && !/^\/steer(?:\s|$)/.test(input)) {
      // 批量输入时先完成前面的对话，再执行切换等本地命令。
      if (!process.stdin.isTTY) await runtime.waitForIdle();
      const before = runtime.current.id;
      try { await localCommand(input); }
      catch (error) { console.error(error instanceof Error ? error.message : String(error)); }
      if (runtime.current.id !== before) await learning.close();
    } else if (input) {
      try { handleInput(input); }
      catch (error) { console.error(error instanceof Error ? error.message : String(error)); }
    }
    if (process.stdin.isTTY && !runtime.busy) terminal.prompt();
  }
} finally {
  terminal.close();
  try {
    // 管道输入结束时等最后一轮答完，交互式 /exit 立即停止。
    if (!process.stdin.isTTY) await runtime.waitForIdle();
  } finally {
    process.off("SIGINT", interrupt);
    await learning.close();
    await runtime.close();
  }
}
