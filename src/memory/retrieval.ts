import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { embed, localServer } from "./embedding-client.ts";
import type { MemoryKind } from "./memory-manager.ts";
import { baseName } from "./preference-context.ts";

// 这两个数是当前 BGE-M3 样例的起点，和模型、语料有关。
export const MIN_SCORE = 0.50;
export const TOP_K = 3;
const DAY = 86_400_000;
const halfLife = { preference: 180, episodic: 30 };
export type MemoryStats = {
  kind: MemoryKind; name: string; pinned?: number | null; archived?: number;
  importance?: number; mentions?: number; refreshed_at?: number;
  expires_at?: number | null;
};

export function isPinned(p: { name: string; pinned?: number | null }) {
  if (p.pinned != null) return p.pinned === 1;
  return /^(姓名|名字|称呼|昵称|母语|回答语言|回复语言|沟通语言|语言偏好|回答风格|回复风格|回答偏好|回复偏好|讲解风格|讲解方式|讲解偏好|沟通偏好|技术背景|职业)$/.test(baseName(p.name));
}

// 按保存的时间推算当前层级，无需定时扫描，也不会删除原文。
export function freshness(m: MemoryStats, now: number) {
  if (m.kind !== "episodic" && m.kind !== "preference") return 1;
  const age = Math.max(0, now - (m.refreshed_at ?? now)) / DAY;
  return 0.5 ** (age / halfLife[m.kind]);
}

export function memoryTier(m: MemoryStats, now = Date.now()) {
  if (m.expires_at != null && m.expires_at <= now) return "归档";
  if (m.archived) return "归档";
  if (m.kind === "profile" || (m.kind === "preference" ? isPinned(m) : m.pinned === 1)) return "常驻";
  // 重要性不超过 5 分、只确认过一两次，且经过两个半衰期，才自动归档。
  if ((m.importance ?? 5) <= 5 && (m.mentions ?? 1) < 3 && freshness(m, now) <= 0.25) return "归档";
  return "活跃";
}

export function scored<T extends MemoryStats>(item: T, relevance: number, now: number) {
  const importance = (item.importance ?? 5) / 10;
  const recency = freshness(item, now);
  const frequency = Math.min(1, Math.log2(1 + (item.mentions ?? 1)) / 3);
  const score = 0.4 * relevance + 0.3 * importance + 0.2 * recency + 0.1 * frequency;
  return { item, score, relevance, importance, recency, frequency };
}

// 先筛掉不相关的记忆，再综合排序。不能先截取相似度前三名。
export function bestMatches<T extends MemoryStats>(items: T[], similarity: (item: T) => number,
  now = Date.now(), minimum = MIN_SCORE) {
  return items.map(item => scored(item, similarity(item), now))
    .filter(hit => hit.relevance >= minimum)
    .sort((a, b) => b.score - a.score).slice(0, TOP_K);
}

export function asksAboutPast(text: string) {
  if (/(?:别|不要|不用|无需|忽略).{0,8}(?:历史|过去|归档|以前|上次|回忆)/.test(text)) return false;
  return /上次|上回|上周|上个月|昨天|那次|当时|曾经|以前|过去|去年|前年|之前|回顾|回忆|归档|历史记录|还记得|[一二三四五六七八九十几\d]+(?:年|个月|月|周|天)前/.test(text);
}

// 只用于补充记忆检索词，不决定模型能看到哪些聊天记录。
export function followsPrevious(text: string) {
  return /^(那[么，, ]*)?(它|这[个些两]|那[个些两]|前者|后者|刚才|继续|接着|下一步|下一节|为什么呢|举个例子|再详细|具体怎么|按你说的)/.test(text)
    || /^(?:就)?(?:按(?:照)?|选(?:择)?)?\s*[a-z](?:\s*[+、和]?\s*[a-z]){0,2}\s*(?:方案)?(?:来)?(?:实现|做|设计|吧)?[。！!]?$/i.test(text);
}

// “那它呢”缺少主语，补上前一个问题。明确的新问题单独检索，避免把旧话题带过来。
export function retrievalQuery(history: readonly AgentMessage[]) {
  const questions: string[] = [];
  for (let i = history.length - 1; i >= 0 && questions.length < 2; i--) {
    const m = history[i];
    if (m.role !== "user") continue;
    const text = typeof m.content === "string" ? m.content : m.content.filter(p => p.type === "text").map(p => p.text).join("");
    if (text.trim()) questions.push(text.trim());
  }
  const [current = "", previous] = questions;
  if (previous && (followsPrevious(current) || /^(?:端口|地址|版本|路径|编号|时间)(?:号)?(?:是多少|呢|在哪|是什么)[？?]?$/.test(current))) {
    return previous.slice(-240) + "\n" + current.slice(0, 500);
  }
  return current.slice(0, 700);
}

export function cosine(a: Float32Array, b: Float32Array) {
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    aa += a[i] * a[i];
    bb += b[i] * b[i];
  }
  return aa && bb ? dot / Math.sqrt(aa * bb) : 0;
}

export async function rank<T extends MemoryStats & { value: string }>(items: T[], query: string,
  load: (version: string) => Map<T, Float32Array>,
  save: (item: T, version: string, vector: Float32Array) => void, signal?: AbortSignal,
  { compare = false, minimum = MIN_SCORE, limit = TOP_K } = {}) {
  if (!query || !items.length) return [];
  const server = await localServer();
  signal?.throwIfAborted();
  const cache = load(server.version);
  const missing = items.filter(item => !cache.has(item));
  // 原文不变的记忆不必重复编码。分批写入，中途取消也能保留已完成的部分。
  for (let i = 0; i < missing.length; i += 16) {
    const batch = missing.slice(i, i + 16);
    const vectors = await embed(server, batch.map(p => (p.name + "：" + p.value).slice(0, 800)), signal);
    batch.forEach((item, j) => {
      save(item, server.version, vectors[j]);
      cache.set(item, vectors[j]);
    });
  }
  const [question] = await embed(server, [query], signal);
  if (compare) return items.map(item => scored(item, cosine(question, cache.get(item)!), Date.now()))
    .filter(h => h.relevance >= minimum).sort((a,b) => b.relevance - a.relevance).slice(0, limit);
  return bestMatches(items, item => cosine(question, cache.get(item)!), Date.now(), minimum);
}
