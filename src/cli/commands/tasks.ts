import type { Runtime } from "../../app/runtime.ts";
import type { Commands } from "../router.ts";
import { formatTodos } from "../../tools/todos.ts";
import { describeSchedule, localTime } from "../../tasks/schedules.ts";

export function registerTaskCommands(commands: Commands, runtime: Runtime) {
  const { sessions } = runtime;

  commands.on("/recover", async ({ name, args }) => {
    if (!/^#?[1-9]\d*$/.test(name) || (args.length !== 1 && (args[1] !== "--result" || args.length < 4))) {
      return console.log("用法：/recover 执行编号 [--result 调用编号 已核实的结果]");
    }
    const id = Number(name.replace(/^#/, ""));
    const result = args.length === 1 ? undefined : { callId: args[2], text: args.slice(3).join(" ") };
    console.log(runtime.recoverTask(id, result));
    if (result) return console.log(`仅补录结果。确认结果已齐后用 /recover ${id} 续接。`);
    if (!process.stdin.isTTY) await runtime.waitForIdle(sessions.tasks.get(id).session_id);
  });

  commands.on("/todos", ({ name, args }) => {
    if (args.length > 1 || (name && !/^#?[1-9]\d*$/.test(name))) return console.log("用法：/todos [执行编号]");
    const id = name ? sessions.tasks.get(Number(name.replace(/^#/, ""))).id
      : runtime.current.taskId ?? sessions.tasks.latestId(runtime.current.id);
    if (id === undefined) return console.log("本会话还没有执行记录。");
    return console.log(formatTodos(id, sessions.tasks.getTodos(id)));
  });

  commands.on("/runs", ({ name, args }) => {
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
  });

  commands.on("/schedules", () => {
    const plans = sessions.schedules.list().map(s => ({ project: s.project, ...describeSchedule(s) }));
    return plans.length ? console.table(plans) : console.log("暂无定时任务。");
  });

  commands.on("/pause /resume", ({ cmd, name, args }) => {
    if (args.length !== 1 || !/^#?[1-9]\d*$/.test(name)) return console.log(`用法：${cmd} 编号`);
    const plan = sessions.schedules.pause(Number(name.replace(/^#/, "")), cmd === "/pause");
    return console.log(describeSchedule(plan));
  });

  commands.on("/trigger /file", async ({ input, cmd, name, args }) => {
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
  });

  commands.on("/tasks", ({ name }) => {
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
  });

  commands.on("/agents", ({ name }) => {
    const { tasks } = runtime.current;
    if (name) return console.log(tasks.inspect(name));
    const items = tasks.list();
    return items.length ? console.table(items) : console.log("当前会话暂无子任务。");
  });

  commands.on("/send", ({ name, args }) => {
    const { tasks } = runtime.current;
    if (!name || args.length < 2) return console.log("用法：/send 编号 内容");
    tasks.send(name, args.slice(1).join(" "));
    return console.log(`已向 ${name} 追加指令。`);
  });

  commands.on("/cancel", ({ name }) => {
    const { tasks } = runtime.current;
    return console.log(tasks.cancel(name));
  });
}
