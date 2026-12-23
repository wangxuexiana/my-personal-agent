import type { SessionManager } from "../session-manager.ts";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { analyze } from "../memory-worker.ts";
import { feishuHistory } from "../integrations/feishu/learning.ts";
import { learn, type LearningSource } from "./learner.ts";
import { chatHistory, inboxHistory } from "./sources.ts";
import { lastBusiness, runBusiness } from "./business.ts";
import { day } from "./store.ts";

const scope = "learning:auto:chats";
type Settings = { enabled:boolean; id:number; account:string; last?:number; ok?:boolean; pid?:number;
  business?:boolean; businessAttempt?:number; businessOk?:boolean };
export const interval = 30*60_000;

export function workerRunning(config:Settings) {
  if (!config.enabled || !config.pid) return false;
  try { process.kill(config.pid,0); return true; } catch { return false; }
}

export function resumeAutomatic(s:SessionManager) {
  const current = automatic(s);
  if (!current?.enabled || workerRunning(current) || !process.env.DEEPSEEK_API_KEY?.trim()) return;
  const job = spawn(process.execPath,[join(import.meta.dirname,"scheduled.ts"),"--watch"],
    {windowsHide:true,detached:true,stdio:"ignore"});
  job.on("error",()=>console.error("后台学习启动失败，请检查 /learn。"));
  job.unref();
}

export function automatic(s:SessionManager) {
  const saved = s.sync.load(scope);
  if (!saved) return;
  return {revision:saved.revision, ...JSON.parse(saved.state) as Settings};
}

export function setAutomatic(s:SessionManager, settings:Settings, expected:number) {
  s.sync.commit(scope, expected, settings, () => {});
}

export function safeForAnalysis(text:string) {
  return !/(?:密码|口令|验证码|密钥|身份证|银行卡|手机号|收款码|微信号|家庭住址|私钥|access[_ -]?token|api[_ -]?key|password|secret|bearer\s|sk-[\w-]{10,}|https?:\/\/|[\w.+-]+@[\w.-]+\.\w+|\d{7,}|(?:\d{1,3}\.){3}\d{1,3}|-----BEGIN|^>|^引用|^转发|^\/)/im.test(text.trim());
}

// 每次只运行一轮，常驻进程负责定时和单实例检查。
export async function automaticPass(s:SessionManager, signal:AbortSignal,
  cloud:LearningSource | undefined = undefined, extract = analyze) {
  const config = automatic(s);
  if (!config?.enabled) return;
  const {id,account,revision,...options} = config;
  const project = s.projectOf(id);
  const result = {processed:0, excluded:0, submitted:0, candidates:0, calls:0, tokens:0, estimatedUSD:0, filtered:false, more:false};
  function check() {
    signal.throwIfAborted();
    if (automatic(s)?.revision !== revision) throw new Error("自动学习设置已变化");
  }
  try {
    const remote = cloud ?? await feishuHistory("p2p",30,signal);
    check();
    if (remote.account !== account) {
      setAutomatic(s,{id,account,enabled:false,last:Date.now(),ok:false},revision);
      throw new Error("账号不一致");
    }
    for (const source of [chatHistory(s,project,30),inboxHistory(s,project,30),remote]) {
      check();
      const stats = await learn(s,id,source,signal,{
        maxPages:20,
        allowText(text) {
          const allowed = safeForAnalysis(text);
          if (!allowed) result.excluded++;
          return allowed;
        },
        async extract(texts,abort) {
          check();
          result.submitted += texts.length;
          const response = await extract(texts,abort,(tokens,usd)=>{
            result.calls++;
            result.tokens+=tokens;
            result.estimatedUSD+=usd;
          });
          check();
          return response;
        }
      });
      result.processed+=stats.processed;
      result.candidates+=stats.candidates;
      result.filtered ||= stats.filtered;
      result.more ||= stats.more;
    }
    check();
    if(options.business && Date.now()-Math.max(lastBusiness(s,id,account)?.at??0,options.businessAttempt??0)>=day) {
      options.businessAttempt=Date.now();
      try {
        await runBusiness(s,id,account,signal);
        options.businessOk=true;
      } catch (error) {
        options.businessOk=false;
        throw error;
      }
    }
    check();
    setAutomatic(s,{id,account,...options,last:Date.now(),ok:true},revision);
    return result;
  } catch (error) {
    if (automatic(s)?.revision === revision) {
      setAutomatic(s,{id,account,...options,last:Date.now(),ok:false},revision);
    }
    throw error;
  }
}
