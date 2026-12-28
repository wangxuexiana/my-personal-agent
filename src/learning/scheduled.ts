import { dataDirectory } from "../paths.ts";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { SessionManager } from "../storage/session-manager.ts";
import { closeEmbeddings } from "../memory/embedding-client.ts";
import { automaticPass } from "./automatic.ts";
import { automatic, interval, setAutomatic, workerRunning } from "./worker-control.ts";
import { setTimeout as wait } from "node:timers/promises";
import { collectBusiness } from "../integrations/feishu/business.ts";
import { feishuHistory } from "../integrations/feishu/learning.ts";

const file = process.argv[2] === "--watch" && process.argv[3] ? process.argv[3] : join(dataDirectory(),"sessions.db");
if (!existsSync(file)) throw new Error("找不到原会话数据库。");
const sessions = new SessionManager(file);
async function run(revision:number) {
  const cancel = new AbortController();
  const stop = setInterval(()=>{
    if (automatic(sessions)?.revision !== revision) cancel.abort();
  },2000);
  try {
    const signal = AbortSignal.any([AbortSignal.timeout(20*60_000), cancel.signal]);
    const result = await automaticPass(sessions, signal, {
      history: signal => feishuHistory("p2p", 30, signal),
      collect: (account, since, signal, now) => collectBusiness(account, since, signal, undefined, now),
    });
    console.log(JSON.stringify(result));
  } finally { clearInterval(stop); }
}

async function watch() {
  const current = automatic(sessions);
  if (!current?.enabled || workerRunning(current)) return;
  const {revision,...settings} = current;
  setAutomatic(sessions,{...settings,pid:process.pid},revision);
  while (true) {
    const state = automatic(sessions);
    if (!state?.enabled || state.pid !== process.pid) return;
    if (!sessions.listSessions().some(row=>row.id===state.id)) {
      const {revision,...config} = state;
      setAutomatic(sessions,{...config,enabled:false,ok:false,last:Date.now(),failure:"绑定对话已删除，学习已停止"},revision);
      return;
    }
    const remaining = (state.last ?? 0) + interval - Date.now();
    if (remaining>0) {
      await wait(Math.min(remaining,2_000));
      continue;
    }
    try { await run(state.revision); }
    catch {
      // 网络和模型错误会保存失败时间，下一周期再试，避免连续付费重试。
      if (automatic(sessions)?.revision === state.revision) throw new Error("无法更新学习进度");
    }
  }
}

try {
  const current = automatic(sessions);
  if (process.argv[2] === "--enable") {
    if (current && workerRunning(current)) throw new Error("已经在运行。");
    if (!process.env.DEEPSEEK_API_KEY?.trim()) throw new Error("未配置模型。");
    const remote = await feishuHistory("p2p",30,AbortSignal.timeout(20_000));
    const id = sessions.currentId();
    setAutomatic(sessions,{enabled:true,id,account:remote.account},current?.revision ?? 0);
    console.log("已绑定会话 #" + id);
  } else if (current?.enabled) {
    if (!current.binding && !process.env.DEEPSEEK_API_KEY?.trim()) throw new Error("未配置模型。");
    if (process.argv[2] === "--watch") await watch();
    else if (!workerRunning(current)) await run(current.revision);
  }
} catch (err) {
  // 不能记录模型返回、原始消息、账号或凭证。
  const message = err instanceof Error ? err.message : "";
  console.error(/^(飞书|无法核对|分析未完成|候选|账号不一致|未配置模型|自动学习设置)/.test(message)
    ? message.slice(0,90) : "本轮学习未完成，保留已提交的页。");
  process.exitCode=1;
} finally {
  closeEmbeddings();
  sessions.close();
}
