import type { Runtime } from "../../app/runtime.ts";
import type { Commands } from "../router.ts";
import { reviewLabels } from "../../agent/tool-policy.ts";

export function registerSessionCommands(commands: Commands, runtime: Runtime) {
  const { sessions } = runtime;

  commands.on("/tools", () => {
    const { agent } = runtime.current;
    return console.table(agent.state.tools.map(({ name, label }) => ({ name, label })));
  });

  commands.on("/review", ({ name, args }) => {
    if (name === "full" && (!process.stdin.isTTY || args.length !== 2 || args[1] !== "确认")) {
      return console.log("完全访问允许执行本机命令、修改文件和飞书数据，不再逐项询问。仅限当前对话，切换或重启失效。请在交互终端输入 /review full 确认");
    }
    if (name) runtime.setReviewMode(name, name === "full");
    return console.log("工具审查", reviewLabels[runtime.reviewMode], " · ask 逐项确认，auto 常规读取免确认，full 当前对话完全访问。");
  });

  commands.on("/sessions", () => {
    for (const s of sessions.listSessions()) {
      console.log(`${s.id === runtime.current.id ? "*" : " "} #${s.id} [${s.project}] ${s.title ?? "新会话"}`);
    }
  });

  commands.on("/project", ({ name, args }) => {
    if (!name) return console.log("当前项目：" + runtime.current.project);
    if (runtime.busy) return console.log("请等任务结束后再操作，或按 Ctrl+C 停止。");
    runtime.switchProject(args.join(" "));
    console.log(`当前项目 ${runtime.current.project} · 会话 #${runtime.current.id}`);
  });

  commands.idle("/new", () => {
    runtime.newSession();
    console.log(`当前项目 ${runtime.current.project} · 会话 #${runtime.current.id}`);
  });

  commands.idle("/switch /delete", async ({ cmd, name, args }) => {
    const id = Number(name?.replace(/^#/, ""));
    if (args.length !== 1 || !/^#?[1-9]\d*$/.test(name) || !Number.isSafeInteger(id)) {
      return console.log(`用法：${cmd} 编号`);
    }
    if (cmd === "/switch") runtime.switchSession(id);
    else {
      await runtime.deleteSession(id);
      console.log(`已删除会话 #${id} 和它的消息，共享偏好保留。`);
    }
    console.log(`当前项目 ${runtime.current.project} · 会话 #${runtime.current.id}`);
  });
}
