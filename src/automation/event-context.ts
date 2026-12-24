import { embed, localServer } from "../memory/embedding-client.ts";
import type { Notice } from "../storage/heartbeat-store.ts";
import { bestMatches, cosine, memoryTier } from "../memory/retrieval.ts";
import type { SessionManager } from "../storage/session-manager.ts";
import type { Todo } from "../storage/task-store.ts";

// 后台日程比主动聊天更保守，避免仅仅主题相近就附带私人信息。
const minimum = 0.60;

export type EventContext = {
  method: "semantic" | "keyword";
  memories: { name: string; value: string; relevance?: number }[];
  tasks: Pick<Todo, "content" | "status">[];
};

export type CalendarAssessment = {
  importance?: "high" | "medium" | "low";
  reason?: string;
  urgent: boolean;
  method?: EventContext["method"];
  memories: string[];
  tasks: string[];
};

// 待办经常变化，只做本次比较，不写入记忆库或向量缓存。
async function relatedTodos(query: string, todos: Todo[], signal: AbortSignal) {
  if (!todos.length) return [];
  const server = await localServer();
  signal.throwIfAborted();
  const [title, ...vectors] = await embed(server, [query, ...todos.map(t => t.content)], signal);
  return todos.map((todo, i) => ({ todo, score: cosine(title, vectors[i]) }))
    .filter(hit => hit.score >= minimum).sort((a, b) => b.score - a.score)
    .slice(0, 3).map(hit => hit.todo);
}

export async function calendarContext(sessions: SessionManager, item: Notice,
  signal: AbortSignal): Promise<EventContext | undefined> {
  const query = item.calendar_title?.trim() ?? "";
  if (!query || query === "无标题日程") return;
  const { memory, heartbeat } = sessions;
  // 常驻记忆也必须命中。标题里的“以前”等字样不能打开归档或共享画像。
  const items = (["semantic", "episodic", "preference"] as const)
    .flatMap(kind => memory.list(item.project, kind))
    .filter(m => !m.archived && memoryTier(m) !== "归档");
  // 本地服务一次最多接收 16 条，会议标题占一条。
  const todos = heartbeat.openTodos(item.session_id, 15);
  if (!items.length && !todos.length) return;
  const snippet = (m: { name: string; value: string }) =>
    ({ name: m.name.slice(0, 40), value: m.value.slice(0, 120) });
  const lookup = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  async function semantic(): Promise<EventContext> {
    const hits = await memory.rankItems(item.project, items, query, lookup, { minimum });
    lookup.throwIfAborted();
    const tasks = await relatedTodos(query, todos, lookup);
    return { method: "semantic", tasks, memories: hits.map(({ item, relevance }) =>
      ({ ...snippet(item), relevance: Number(relevance.toFixed(3)) })) };
  }
  try {
    // 首次启动向量服务可能要几十秒，不能让日程判断一直等它启动。
    lookup.throwIfAborted();
    return await Promise.race([semantic(), new Promise<never>((_, reject) =>
      lookup.addEventListener("abort", () => reject(lookup.reason), { once: true }))]);
  } catch {
    signal.throwIfAborted();
    // 服务不可用时按标题分词，既匹配记忆名也匹配内容。无命中仍交给模型判断。
    const words = Array.from(new Intl.Segmenter("zh", { granularity: "word" }).segment(query.toLowerCase()))
      .filter(w => w.isWordLike && w.segment.length >= 2).map(w => w.segment);
    const matches = (text: string) => words.some(w => text.toLowerCase().includes(w));
    const hits = bestMatches(items, m => matches(m.name + " " + m.value) ? 1 : 0);
    return { method: "keyword", memories: hits.map(h => snippet(h.item)),
      tasks: todos.filter(t => matches(t.content)).slice(0, 3) };
  }
}
