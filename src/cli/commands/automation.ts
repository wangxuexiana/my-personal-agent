import type { Runtime } from "../../app/runtime.ts";
import type { Commands } from "../router.ts";
import type { CalendarAssessment } from "../../automation/event-context.ts";
import { fileWatcher } from "../../automation/sources/file-watcher.ts";
import { localTime } from "../../tasks/schedules.ts";

export function registerAutomationCommands(commands: Commands, runtime: Runtime, feishu: boolean) {
  const { sessions } = runtime;

  commands.on("/rule /rules", ({ input, name, args }) => {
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
  });

  commands.on("/autonomy", ({ name, args }) => {
    if (args.length > 2 || (name && !/^[0123]$/.test(name)) || (args[1] && (name !== "3" || !/^\d+$/.test(args[1])))) {
      return console.log("用法：/autonomy [0|1|2|3 编号]");
    }
    if (name) runtime.autonomy.set(Number(name), args[1] ? Number(args[1]) : undefined);
    const { level, directory } = runtime.autonomy;
    console.log(["L0 · 已关闭主动判断。", "L1 · 只判断是否提醒，不读取文件正文。",
      "L2 · 可调查本次授权后新增的文件，停止监听即撤销。目录：" + directory,
      "L3 · 已授权自动整理论文笔记，重启后继续。正在监听：" + directory][level]);
  });

  commands.on("/watch", ({ input, cmd }) => {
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
  });

  commands.on("/heartbeat /event", async ({ cmd, name, args }) => {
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
    for (const row of store.recent(runtime.current.project)) {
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
  });
}
