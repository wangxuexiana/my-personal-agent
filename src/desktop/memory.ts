import { feishuHistory } from "../integrations/feishu/learning.ts";
import { automatic, resumeAutomatic, setAutomatic, workerRunning } from "../learning/worker-control.ts";
import { memoryKinds, labels, type MemoryKind } from "../memory/memory-manager.ts";
import { memoryTier } from "../memory/retrieval.ts";
import type { SessionManager } from "../storage/session-manager.ts";
import { LearningModelError } from "../models/saved.ts";
import type { ChatModels } from "./models.ts";

export function memoryView(s: SessionManager, project: string) {
  // 已确认的候选会清除临时证据表，来源和原话保存在记忆变更记录中。
  const history = Map.groupBy(s.memory.history(project), row => row.kind + "/" + row.name);
  const items = memoryKinds.flatMap(kind => s.memory.list(project,kind).map(m => {
    const changes = history.get(kind + "/" + m.name);
    const latest = changes?.[0];
    const origin = changes?.find(c => c.source !== "桌面手动修改");
    return { kind, label:labels[kind], name:m.name, value:m.value, tier:memoryTier(m),
      revision:latest?.id ?? 0, updated:latest?.created_at, source:origin?.source ?? latest?.source ?? "早期记录",
      edited:latest?.source === "桌面手动修改", quote:origin?.quote, reason:origin?.reason };
  }));
  const candidates = s.projectCandidates(project).map(c => ({
    id:c.id, kind:c.kind, label:labels[c.kind ?? "preference"], name:c.name, value:c.value, previous:c.previous,
    quote:c.quote, reason:c.reason, evidence:s.learning.evidence(c.id),
  }));
  return { items, candidates };
}

export function changeMemory(s: SessionManager, project: string, input: Record<string,unknown>) {
  const { kind, name, previous, revision, value } = input;
  if (!memoryKinds.includes(kind as MemoryKind) || typeof name !== "string" || typeof previous !== "string" ||
      typeof revision !== "number" || input.project !== project) throw new Error("请重新选择当前项目的记忆。");
  const remove = input.action === "memory.delete";
  if (!remove && (typeof value !== "string" || !value.trim() || value.length > 4000 || value.includes("\0")))
    throw new Error("记忆内容应为 1 到 4000 个字符。");
  s.memory.changeSaved(project,kind as MemoryKind,name,revision,previous,remove ? null : String(value).trim());
}

export function learningView(s: SessionManager, legacy: boolean) {
  const config = automatic(s);
  const enabled = !!config?.enabled;
  const project = enabled ? s.listSessions().find(row => row.id === config.id)?.project : undefined;
  return {
    enabled, revision:enabled ? config.startedRevision ?? config.revision : config?.revision ?? 0, project,
    legacy:legacy && !config?.managed,
    running:!!config && workerRunning(config), name:config?.binding?.name ?? "DeepSeek",
    host:config?.binding?.host, cloud:enabled && !config.localOnly, business:enabled && !!config.business,
    last:config?.last, ok:config?.ok, more:config?.more, filtered:config?.filtered,
    failure:config?.failure, processed:config?.processed, candidates:config?.candidates,
  };
}

export async function configureLearning(s: SessionManager, database: string, models: ChatModels | undefined,
  id: number, input: Record<string,unknown>, current: () => number) {
  const previous = automatic(s);
  const revision = previous?.revision ?? 0;
  // 后台登记进程号和完成分析都会更新版本，原窗口依然可以关闭同一次开启的任务。
  const expected = previous?.enabled && input.enabled === false ? previous.startedRevision ?? revision : revision;
  if (input.revision !== expected || typeof input.enabled !== "boolean")
    throw new Error("学习设置已变化，请重新打开记忆与画像。");
  if (!input.enabled) {
    const {revision:_, ...settings} = previous ?? {revision:0, id, account:""};
    setAutomatic(s, {...settings, enabled:false, managed:true, pid:undefined, failure:undefined}, revision);
    return;
  }
  if (previous?.enabled) throw new Error("已有学习任务，请先关闭再更换。");
  if (!models || database === ":memory:") throw new Error("请先在桌面配置聊天模型。");
  if (typeof input.cloud !== "boolean") throw new Error("请选择学习范围。");
  const binding = models.bindLearning(id,input.modelRevision);
  let account = "local";
  if (input.cloud) {
    try { account = (await feishuHistory("p2p",30,AbortSignal.timeout(20000))).account; }
    catch { throw new Error("未能核对飞书登录账号。请检查授权，或取消勾选云端私聊。"); }
    if (current() !== id) throw new Error("对话已切换，请重新开启。");
    models.bindLearning(id,input.modelRevision);
  }
  setAutomatic(s,{ enabled:true, managed:true, startedRevision:revision+1, id, account, localOnly:!input.cloud, binding }, revision);
  resumeAutomatic(s,database);
}

// 删掉模型、换密钥或修改接口后立即停用。后台每次请求前也会独立复核。
export function checkLearningModel(s: SessionManager, models: ChatModels) {
  const config = automatic(s);
  if (!config?.enabled || !config.binding) return;
  try { models.learningConnection(config.binding); }
  catch (error) {
    if (!(error instanceof LearningModelError)) throw error;
    const {revision,...settings} = config;
    const failure = "学习模型或密钥已变化，自动学习已停止，请重新开启。";
    setAutomatic(s,{...settings,enabled:false,ok:false,failure},revision);
    return failure;
  }
}
