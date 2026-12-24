import { projectRoot } from "../paths.ts";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";

type Server = { port: number; version: string };
let ready: Promise<Server> | undefined;
let stop: (() => void) | undefined;

// 首次检索时启动。让系统分配端口，避免和其他终端中的 Agent 冲突。
export function localServer(): Promise<Server> {
  if (ready) return ready;
  const python = join(projectRoot, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  const child = spawn(python, ["-B", "embedding/server.py", "--managed"], {
    cwd: projectRoot, windowsHide: true,
  });
  stop = () => child.stdin.end();
  let log = "";
  child.stderr.on("data", chunk => { log = (log + chunk).slice(-500); });
  ready = new Promise<Server>((resolve, reject) => {
    const timer = setTimeout(() => child.kill(), 30_000);
    child.once("error", reject);
    child.once("close", () => {
      clearTimeout(timer);
      ready = undefined;
      reject(new Error(log.trim() || "Python 服务未启动"));
    });
    createInterface({ input: child.stdout }).once("line", line => {
      clearTimeout(timer);
      try { resolve(JSON.parse(line)); }
      catch (error) { child.kill(); reject(error); }
    });
  });
  return ready;
}

export function closeEmbeddings() {
  stop?.();
}

export async function embed(server: Server, texts: string[], signal?: AbortSignal): Promise<Float32Array[]> {
  const timeout = AbortSignal.timeout(30_000);
  const response = await fetch(`http://127.0.0.1:${server.port}/embed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ texts }),
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  });
  if (!response.ok) throw new Error(`向量请求失败 HTTP ${response.status}`);
  const vectors = await response.json() as number[][];
  if (vectors.length !== texts.length || vectors.some(v => v.length !== 1024 || !v.every(Number.isFinite))) {
    throw new Error("向量格式不正确");
  }
  return vectors.map(v => Float32Array.from(v));
}
