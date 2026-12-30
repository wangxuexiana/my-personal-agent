import type { SessionManager, Suggestion } from "../storage/session-manager.ts";
import { analyze, judgeRelation, learnable, planMemories } from "../memory/memory-worker.ts";
import { day, digest } from "./identity.ts";
import type { Evidence } from "../storage/learning-store.ts";
import { splitLearning, type Lesson } from "../memory/experience.ts";
import type { Topic } from "../memory/daily-memory.ts";
import { containsCredentials } from "../memory/credentials.ts";

export type LearningEvent = {
  id: string; timestamp: number; actor: "self" | "other" | "system" | "unknown";
} & ({ type: "message"; content: string } | { type: "favorite" | "search" | "like" | "view"; topic: string });

export interface LearningSource {
  name: string;
  // 同一账号的多种查询范围共享去重键，分页进度则各自独立。
  account: string;
  scope: string;
  // 本地收件箱已经在接收时算好了与云端相同的去重键。
  eventKey?(id: string): string;
  read(cursor: string | undefined, signal: AbortSignal, seen: (id: string) => boolean):
    Promise<{ events: LearningEvent[]; cursor: string; more: boolean; filtered?: boolean }>;
}

export function checkEvent(e: LearningEvent) {
  if (!e || typeof e.id !== "string" || !e.id.trim() || !Number.isSafeInteger(e.timestamp)
    || e.timestamp < 1 || e.timestamp > Date.now() + 60_000 || !["self","other","system","unknown"].includes(e.actor)
    || !(e.type === "message" ? typeof e.content === "string"
      : ["favorite","search","like","view"].includes(e.type) && typeof e.topic === "string"
        && /^[^\x00-\x1f]{1,64}$/.test(e.topic) && e.topic.trim())) {
    throw new Error("学习记录无效，请检查编号、毫秒时间、作者和消息或主题。");
  }
}

// 每页网络和模型调用完成后，才在同一个事务里保存候选、去重凭据和下一页位置。
export async function learn(sessions: SessionManager, sessionId: number, source: LearningSource,
  signal: AbortSignal, options: { extract?: typeof analyze; judge?: typeof judgeRelation; maxPages?: number;
    allowText?: (text:string)=>boolean; check?: () => void; lessons?:boolean } = {}) {
  const project = sessions.projectOf(sessionId);
  const scope = digest("learning", project, source.name, source.account, source.scope);
  const store = sessions.learning;
  const key = (id: string) => source.eventKey?.(id) ?? digest(source.account, id);
  const seen = (id: string) => store.seen(project, source.name, key(id));
  const stats = { processed:0, candidates:0, skipped:0, filtered:false, more:false };
  for (let i = 0; i < (options.maxPages ?? 10); i++) {
    signal.throwIfAborted();
    const saved = sessions.sync.load(scope);
    const cursor: string | undefined = saved && JSON.parse(saved.state).cursor;
    options.check?.();
    const page = await source.read(cursor, signal, seen);
    signal.throwIfAborted();
    const fresh = new Map<string, LearningEvent>();
    for (const e of page.events) {
      checkEvent(e);
      if (e.actor !== "self" || e.type === "view" || seen(e.id) || fresh.has(e.id)) {
        stats.skipped++;
        continue;
      }
      fresh.set(e.id, e);
    }
    const events = [...fresh.values()];
    const rows = events.flatMap(e => e.type === "message" && (options.allowText?.(e.content) ?? true) && learnable(e.content)
      ? [{ id:source.name==="agent" ? Number(e.id) : undefined, text:e.content.slice(0,4000), createdAt:e.timestamp }] : []);
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
    const lessons:Lesson[] = [];
    if (options.lessons) for (const event of events) {
      if (event.type!=="message") continue;
      const quote=event.content.trim();
      const rule=quote.match(/^(?:以后|今后|从现在起)(.{2,28}?)(?:之前|前|时|的时候)[，, ]*(先.{3,180})[。！]?$/);
      if (rule && !containsCredentials(quote) && !/记住|(?:别|不要|不许|禁止|不用|请勿|不想).{0,6}(?:记|存)|举例|假设|如果|[？?]/.test(quote) && (options.allowText?.(quote)??true)) {
        lessons.push({title:rule[1]+"的处理方法",scenario:rule[1],problem:"用户明确指定了处理顺序",solution:rule[2],quote});
      }
    }
    const daily:Topic[] = [];
    const extract = options.lessons && options.extract ? async (texts:string[], signal:AbortSignal) =>
      splitLearning(await options.extract!(texts,signal),texts,lessons,daily) : options.extract;
    const plans = await planMemories(sessions, project, rows, timeout, extract, options.judge);
    timeout.throwIfAborted();
    sessions.sync.commit(scope, saved?.revision ?? 0, { cursor:page.cursor }, () => {
      options.check?.();
      if (sessions.projectOf(sessionId) !== project || events.some(e => seen(e.id))) {
        throw new Error("已有其他学习任务处理这批记录，请重新运行。");
      }
      const topics = new Set<string>();
      for (const lesson of lessons) {
        stats.candidates += sessions.experiences.propose(project,source.name,lesson);
      }
      for (const e of events) {
        if (source.name === "agent") {
          const canReview=store.recordChat(project, Number(e.id), e.timestamp, plans);
          if (canReview && e.type==="message" && daily.length) sessions.daily.attach(Number(e.id),e.content,daily);
        }
        else {
          const topic = e.type === "message" ? undefined : e.topic.trim();
          if (topic) topics.add(topic);
          store.record(project, key(e.id), { ...e, source:source.name }, topic && digest(topic));
        }
      }
      function propose(plan: Suggestion, evidence: Evidence[]) {
        const kind = plan.kind ?? "preference";
        if (sessions.memory.revision(project, kind, plan.name) !== (plan.revision ?? 0)) {
          throw new Error("分析期间记忆已改变，请重新运行。");
        }
        // 外部数据和历史回放没有直接覆盖、强化或恢复已归档记忆的权限。
        if (plan.action === "REINFORCE") return;
        const candidate = sessions.propose(sessionId, { ...plan, mentions:evidence.length });
        store.attach(candidate, evidence);
        stats.candidates++;
      }
      for (const plan of plans) {
        propose(plan, plan.timestamps.map(timestamp => ({source:source.name, type:"message", timestamp})));
      }
      for (const topic of topics) {
        const evidence = store.signals(project, topic, Date.now());
        if (evidence.length < 3 || new Set(evidence.map(e => Math.floor(e.timestamp / day))).size < 2) continue;
        const name = "近期关注·" + topic.replace(/\s/g, "");
        const latest = new Date(evidence.at(-1)!.timestamp).toLocaleDateString("zh-CN");
        if (!sessions.memory.revision(project, "episodic", name)) {
          propose({ kind:"episodic", name, value:`截至 ${latest}，多次关注「${topic}」`,
            quote:topic, importance:3, reason:"近 30 天跨日多次主动关注，仅记录为本项目经历，不推定职业或技能。" }, evidence);
        }
        store.consume(project, topic);
      }
    });
    stats.processed += events.length;
    stats.filtered ||= !!page.filtered;
    stats.more = page.more;
    if (!page.more) break;
  }
  return stats;
}
