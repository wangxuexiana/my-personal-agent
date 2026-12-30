import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { closeEmbeddings, localServer } from "../../src/memory/embedding-client.ts";
import { asksAboutPast, MIN_SCORE, retrievalQuery, TOP_K } from "../../src/memory/retrieval.ts";
import { SessionManager } from "../../src/storage/session-manager.ts";
import { scoreQuery, summarize } from "./metrics.ts";

type Memory = {
  id: string; project: string; kind: "semantic" | "episodic"; name: string; value: string;
};
type Query = {
  id: string; category: string; project: string;
  history: { role: "assistant" | "user"; content: string }[];
  expectedMemoryIds: string[]; forbiddenMemoryIds: string[];
};

const dataset = join(import.meta.dirname, "dataset");
const general = process.argv.includes("--general");
const {memories,queries}: { memories:Memory[]; queries:Query[] } = general
  ? JSON.parse(readFileSync(join(dataset,"general.json"),"utf8"))
  : {memories:JSON.parse(readFileSync(join(dataset,"memories.json"),"utf8")),
     queries:JSON.parse(readFileSync(join(dataset,"queries.json"),"utf8"))};

// 先把数据库主键映射到评测编号。不同项目可以有同名的记忆。
function seed(db: SessionManager) {
  const byRowId = new Map<number, Memory>();
  assert.equal(new Set(memories.map(m => m.id)).size, memories.length, "记忆编号重复");
  for (const m of memories) {
    db.memory.save(m.project, m.kind, m.name, m.value);
    const row = db.memory.list(m.project, m.kind).find(item => item.name === m.name);
    assert(row?.id && !byRowId.has(row.id), "项目记忆缺失或同名重复：" + m.id);
    byRowId.set(row.id, m);
  }
  return byRowId;
}

async function evaluate(db: SessionManager, byRowId: Map<number, Memory>, q: Query) {
  const labels = [...q.expectedMemoryIds, ...q.forbiddenMemoryIds];
  assert.equal(new Set(labels).size, labels.length, q.id + " 标注重复或冲突");
  assert(labels.every(id => memories.some(m => m.id === id)), q.id + " 引用了未知记忆");
  assert(q.expectedMemoryIds.every(id => memories.some(m => m.id === id && m.project === q.project)),
    q.id + " 标准答案属于其他项目");

  const start = performance.now();
  // retrievalQuery 只看用户消息。模型看不到标准答案。
  const history = q.history.filter(m => m.role === "user")
    .map(m => ({ role: "user" as const, content: m.content, timestamp: 0 }));
  const query = retrievalQuery(history);
  assert(query, q.id + " 检索词为空");
  // 沿用聊天的混合检索，真实评测时不静默降级为纯关键词。
  const { items } = db.memory.pool(q.project, asksAboutPast(query),query);
  const hits = await db.memory.hybrid(q.project, items, query, undefined, true);
  const elapsedMs = performance.now() - start;
  const ranked = hits.map(({ item, relevance, score }, index) => {
    const memory = item.id && byRowId.get(item.id);
    assert(memory, "无法识别返回的记忆：" + item.name);
    return { rank: index + 1, id: memory.id, project: memory.project, name: item.name, relevance, score };
  });
  const actualIds = ranked.map(hit => hit.id);
  return {
    ...q, query, ranked, actualIds, elapsedMs,
    missedIds: q.expectedMemoryIds.filter(id => !actualIds.includes(id)),
    forbiddenHits: actualIds.filter(id => q.forbiddenMemoryIds.includes(id)),
    leakedIds: ranked.filter(hit => hit.project !== q.project).map(hit => hit.id),
    scores: scoreQuery(q.expectedMemoryIds, actualIds, TOP_K),
  };
}

const db = new SessionManager(":memory:");
try {
  const byRowId = seed(db);
  const { version } = await localServer();
  const results = [];
  for (const q of queries) {
    const result = await evaluate(db, byRowId, q);
    results.push(result);
    console.log(q.id, "预期", q.expectedMemoryIds, "实际", result.actualIds);
  }
  const summary = summarize(results);
  const createdAt = new Date().toISOString();
  const report = { createdAt, version, dataset:general?"general":"original",method:"BGE-M3 + FTS5",
    topK: TOP_K, minScore: MIN_SCORE, summary, results };
  const dir = join(import.meta.dirname, "results");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, createdAt.replaceAll(":", "-") + ".json");
  writeFileSync(file, JSON.stringify(report, null, 2) + "\n");
  console.table(summary);
  console.log("逐题报告", file);
} finally {
  closeEmbeddings();
  db.close();
}
