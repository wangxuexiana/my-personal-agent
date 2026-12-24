import type { Runtime } from "../../app/runtime.ts";
import type { Commands } from "../router.ts";
import { createCalendarWatcher } from "../../integrations/feishu/watcher.ts";
import { changeSubscription, createFeishuUserClient } from "../../integrations/feishu/client.ts";
import { primaryCalendar } from "../../integrations/feishu/calendar.ts";
import { localTime } from "../../tasks/schedules.ts";

export function registerFeishuCommands(commands: Commands, runtime: Runtime, feishu: boolean) {
  const { sessions } = runtime;
  let calendar: ReturnType<typeof createCalendarWatcher> | undefined;

  commands.on("/inbox", async ({ name, args }) => {
    const { project } = runtime.current;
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
  });

  commands.on("/notify", async ({ name, args }) => {
    const { project } = runtime.current;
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
  });

  commands.on("/notifications", () => {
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
  });

  commands.on("/calendar", async ({ name, args }) => {
    const { project } = runtime.current;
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
  });
}
