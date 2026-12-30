import { dataDirectory } from "../paths.ts";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { startGui } from "./server.ts";
import { decideHeartbeat } from "../automation/heartbeat.ts";
import { createFeishuIntegration } from "../integrations/feishu/index.ts";
import { createGitlabIntegration } from "../integrations/gitlab/index.ts";
import { feishuSources } from "../integrations/gitlab/briefing.ts";
import { resumeAutomatic } from "../learning/worker-control.ts";

const dir = dataDirectory();
const port = Number(process.env.MY_AGENT_GUI_PORT || 41731);
const keyPath = join(dir, ".gui-" + port);
const ready = !!process.env.DEEPSEEK_API_KEY?.trim();

function openWindow(origin: string, token: string) {
  const url = origin + "/#" + token;
  if (process.argv.includes("--serve") || process.platform !== "win32") {
    console.log("限本机使用，请勿分享此临时地址。\n" + url);
    return;
  }
  const folders = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA];
  const browser = ["Microsoft/Edge/Application/msedge.exe", "Google/Chrome/Application/chrome.exe"]
    .flatMap(file => folders.map(folder => folder && join(folder, file))).find(p => p && existsSync(p));
  if (!browser) throw new Error("请安装 Edge 或 Chrome，或在终端运行 npm run gui -- --serve。");
  spawn(browser, ["--app=" + url, "--window-size=1240,850", "--no-first-run"], {
    detached: true, stdio: "ignore", windowsHide: false,
  }).unref();
}

async function main() {
  mkdirSync(dir, { recursive: true });
  let gui;
  try {
    gui = await startGui(join(dir, "sessions.db"), port, {
      integrations: [createFeishuIntegration(),createGitlabIntegration(undefined,feishuSources())],
      heartbeat: { decide: ready ? decideHeartbeat : undefined },
      backgroundMemory: ready,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || !existsSync(keyPath)) throw error;
    const origin = "http://127.0.0.1:" + port;
    const token = readFileSync(keyPath, "utf8");
    const response = await fetch(origin + "/api", { method: "POST", redirect: "error",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "ping" }), signal: AbortSignal.timeout(3000) });
    if (!response.ok || !(await response.json()).ok) throw new Error("本机端口被其他应用占用。");
    openWindow(origin, token);
    return;
  }

  let timer: NodeJS.Timeout | undefined;
  let closing = false;
  async function stop() {
    if (closing) return;
    closing = true;
    clearInterval(timer);
    if (existsSync(keyPath) && readFileSync(keyPath, "utf8") === gui!.token) unlinkSync(keyPath);
    await gui!.close();
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    writeFileSync(keyPath, gui.token, { mode: 0o600 });
    resumeAutomatic(gui.runtime.sessions);
    openWindow(gui.origin, gui.token);
    // 给页面刷新、窗口切换留出重连时间。独立学习进程由原有设置控制。
    if (!process.argv.includes("--serve") && process.platform === "win32") {
      let deadline = Date.now() + 90000;
      timer = setInterval(() => {
        if (gui!.connected || gui!.runtime.busy) deadline = Date.now() + 20000;
        else if (Date.now() > deadline) void stop();
      }, 2000);
    }
  } catch (error) {
    await stop();
    throw error;
  }
}

main().catch(error => {
  console.error(error.message);
  if (process.argv.includes("--desktop")) {
    spawn("powershell.exe", ["-NoProfile", "-Command",
      "Add-Type -AssemblyName PresentationFramework; [System.Windows.MessageBox]::Show('启动失败，请在项目目录运行 npm run gui 查看原因。','Personal Agent')"],
      { windowsHide: true, stdio: "ignore" });
  }
  process.exitCode = 1;
});
