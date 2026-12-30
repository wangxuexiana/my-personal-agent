import type { SessionManager } from "../storage/session-manager.ts";
import { LearningModelError, SavedModels } from "../models/saved.ts";
import { analyze, judgeRelation } from "../memory/memory-worker.ts";
import type { dataset } from "./dataset.ts";
import { learn, type LearningSource } from "./learner.ts";
import { chatHistory, inboxHistory } from "./sources.ts";
import { lastBusiness, runBusiness } from "./business.ts";
import { day } from "./identity.ts";
import { containsCredentials } from "../memory/credentials.ts";
import { automatic, setAutomatic } from "./worker-control.ts";
export { automatic, setAutomatic } from "./worker-control.ts";

export function safeForAnalysis(text:string) {
  return !containsCredentials(text) && !/(?:身份证|银行卡|手机号|收款码|微信号|家庭住址|https?:\/\/|[\w.+-]+@[\w.-]+\.\w+|\d{7,}|(?:\d{1,3}\.){3}\d{1,3}|^>|^引用|^转发|^\/)/im.test(text.trim());
}

export interface AutomaticSources {
  history(signal: AbortSignal): Promise<LearningSource>;
  collect(account: string, since: number, signal: AbortSignal, now: number): Promise<ReturnType<typeof dataset>>;
}

// 每次只运行一轮，常驻进程负责定时和单实例检查。
export async function automaticPass(s:SessionManager, signal:AbortSignal,
  cloud: LearningSource | AutomaticSources, extract = analyze) {
  const config = automatic(s);
  if (!config?.enabled) return;
  const {id,account,revision,...options} = config;
  const project = s.projectOf(id);
  const result = {processed:0, excluded:0, submitted:0, candidates:0, calls:0, tokens:0, estimatedUSD:0, filtered:false, more:false};
  try {
    const selected = config.binding && new SavedModels(s).learningConnection(config.binding);
    function check() {
      signal.throwIfAborted();
      if (automatic(s)?.revision !== revision) throw new Error("自动学习设置已变化");
      return selected?.();
    }
    const connection = selected ? () => check()! : undefined;
    const remote = config.localOnly ? undefined : "history" in cloud ? await cloud.history(signal) : cloud;
    check();
    if (remote && remote.account !== account) {
      setAutomatic(s,{...options,id,account,enabled:false,last:Date.now(),ok:false,failure:"飞书账号已变化，学习已停止"},revision);
      throw new Error("账号不一致");
    }
    const sources = [chatHistory(s,project,30),inboxHistory(s,project,30)];
    if (remote) sources.push(remote);
    for (const source of sources) {
      check();
      const stats = await learn(s,id,source,signal,{
        maxPages:20, check, lessons:true,
        judge:connection ? (comparison, abort) => judgeRelation(comparison, abort, connection) : undefined,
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
            check();
          },connection,true);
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
    if(!config.binding && !config.localOnly && options.business && Date.now()-Math.max(lastBusiness(s,id,account)?.at??0,options.businessAttempt??0)>=day) {
      options.businessAttempt=Date.now();
      try {
        if (!("collect" in cloud)) throw new Error("未配置综合回顾数据来源。");
        const now = Date.now();
        const input = await cloud.collect(account, now - 30 * day, signal, now);
        check();
        await runBusiness(s, id, account, signal, input);
        options.businessOk=true;
      } catch (error) {
        options.businessOk=false;
        throw error;
      }
    }
    check();
    const batch=s.atomic(()=>{
      check();
      s.daily.refresh(project,safeForAnalysis);
      return s.maintenance.run(project);
    });
    if (batch && connection) {
      await s.maintenance.refine(project,batch,(input,abort)=>judgeRelation(input,abort,connection),
        signal,check,safeForAnalysis);
    }
    check();
    setAutomatic(s,{id,account,...options,last:Date.now(),ok:true,failure:undefined,
      processed:result.processed,candidates:result.candidates,filtered:result.filtered,more:result.more},revision);
    return result;
  } catch (error) {
    if (automatic(s)?.revision === revision) {
      const invalid = error instanceof LearningModelError;
      setAutomatic(s,{id,account,...options,last:Date.now(),ok:false,enabled:!invalid,
        failure:invalid ? "模型或密钥已变化，请重新开启" : "上轮未完成，将在下轮重试"},revision);
    }
    throw error;
  }
}
