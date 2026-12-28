import type { LearningModel } from "../models/saved.ts";
import type { SessionManager } from "../storage/session-manager.ts";
import { spawn } from "node:child_process";
import { join } from "node:path";

const scope = "learning:auto:chats";
type Settings = { enabled:boolean; id:number; account:string; last?:number; ok?:boolean; pid?:number;
  binding?:LearningModel; localOnly?:boolean; managed?:boolean; startedRevision?:number;
  processed?:number; candidates?:number; filtered?:boolean; more?:boolean; failure?:string;
  business?:boolean; businessAttempt?:number; businessOk?:boolean };
export const interval = 30*60_000;

export function workerRunning(config:Settings) {
  if (!config.enabled || !config.pid) return false;
  try { process.kill(config.pid,0); return true; } catch { return false; }
}

export function resumeAutomatic(s:SessionManager, database?:string) {
  const current = automatic(s);
  if (!current?.enabled || workerRunning(current) || (!current.binding && !process.env.DEEPSEEK_API_KEY?.trim())) return;
  const job = spawn(process.execPath,[join(import.meta.dirname,"scheduled.ts"),"--watch", ...(database ? [database] : [])],
    {windowsHide:true,detached:true,stdio:"ignore"});
  job.on("error",()=>console.error("后台学习启动失败，请检查 /learn。"));
  job.unref();
}

export function automatic(s:SessionManager) {
  const saved = s.sync.load(scope);
  if (!saved) return;
  return {...JSON.parse(saved.state) as Settings, revision:saved.revision};
}

export function setAutomatic(s:SessionManager, settings:Settings, expected:number) {
  s.sync.commit(scope, expected, settings, () => {});
}
