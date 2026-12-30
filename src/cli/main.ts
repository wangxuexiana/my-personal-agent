import { createInterface } from "node:readline";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createRuntime } from "../app/runtime.ts";
import { dataDirectory, defaultWorkspace } from "../paths.ts";
import { createFeishuIntegration } from "../integrations/feishu/index.ts";
import { createGitlabIntegration } from "../integrations/gitlab/index.ts";
import { feishuSources } from "../integrations/gitlab/briefing.ts";
import { registerGitlabCommands } from "./commands/gitlab.ts";
import { createFeishuChannel } from "../notifications/feishu.ts";
import { decideHeartbeat } from "../automation/heartbeat.ts";
import { feishuHistory } from "../integrations/feishu/learning.ts";
import { learningCommands } from "./commands/learning.ts";
import { resumeAutomatic } from "../learning/worker-control.ts";
import { createEventTrace, createTerminalListener } from "./events.ts";
import { createCommandRouter } from "./router.ts";
import { createApprovals } from "./approvals.ts";
import { showHelp } from "./help.ts";
import { registerFeishuCommands } from "./commands/feishu.ts";
import { registerAutomationCommands } from "./commands/automation.ts";
import { registerTaskCommands } from "./commands/tasks.ts";
import { registerMemoryCommands } from "./commands/memory.ts";
import { registerContextCommands } from "./commands/context.ts";
import { registerSessionCommands } from "./commands/sessions.ts";

const dir = dataDirectory();
mkdirSync(dir, { recursive: true });
const feishu = process.argv.includes("--feishu");
const workspace = defaultWorkspace();
mkdirSync(workspace, { recursive: true });
const commands = createCommandRouter(() => runtime.busy);
const confirmTool = createApprovals(commands);
const runtime = createRuntime(join(dir, "sessions.db"), {
  workspace,
  integrations: [...(feishu ? [createFeishuIntegration()] : []),createGitlabIntegration(undefined,feishu?feishuSources():undefined)],
  notificationChannel: feishu ? createFeishuChannel() : undefined,
  heartbeat: { decide: process.env.DEEPSEEK_API_KEY?.trim() ? decideHeartbeat : undefined },
  confirmTool: process.stdin.isTTY ? confirmTool : undefined,
  backgroundMemory: !!process.env.DEEPSEEK_API_KEY?.trim(),
});
const { sessions } = runtime;
const learning = learningCommands(sessions, feishu, feishuHistory);
resumeAutomatic(sessions);
commands.on("/learn", ({ args }) => learning.command(runtime.current.id, args));
registerFeishuCommands(commands, runtime, feishu);
registerGitlabCommands(commands,runtime);
registerAutomationCommands(commands, runtime, feishu);
registerTaskCommands(commands, runtime);
registerMemoryCommands(commands, runtime);
const interruptCompression = registerContextCommands(commands, runtime);
registerSessionCommands(commands, runtime);

const terminal = createInterface({ input: process.stdin, output: process.stdout });
let closed = false;
terminal.once("close", () => { closed = true; });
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

showHelp(runtime, workspace, feishu);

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
  if (interruptCompression()) return;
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
      try { await commands.run(input); }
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
