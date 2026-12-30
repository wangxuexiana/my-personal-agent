import type { DatabaseSync } from "node:sqlite";
import type { MemoryManager, MemoryKind } from "../memory/memory-manager.ts";
import type { LearningStore } from "./learning-store.ts";
import { userText } from "../context/message-text.ts";

export type Suggestion = { name: string; value: string; quote: string; kind?: MemoryKind; importance?: number; mentions?: number;
  action?: "ADD" | "UPDATE" | "MERGE" | "CONFLICT" | "REINFORCE"; previous?: string | null; revision?: number; reason?: string };
export type Batch = { sessionId: number; rows: { id: number; text: string; createdAt: number }[] };

type Memory = Pick<MemoryManager, "list" | "revision" | "save" | "reinforce">;
type EvidenceStore = Pick<LearningStore, "recordChat" | "attach" | "evidence">;

// 候选、依据与记忆版本共用一个 SQLite 连接，跨来源合并和审核必须原子提交。
export class CandidateStore {
  private readonly db: DatabaseSync;
  private readonly memory: Memory;
  private readonly learning: EvidenceStore;
  private readonly projectOf: (sessionId: number) => string;

  constructor(db: DatabaseSync, memory: Memory, learning: EvidenceStore, projectOf: (id: number) => string) {
    this.db = db;
    this.memory = memory;
    this.learning = learning;
    this.projectOf = projectOf;
  }

  projectCandidates(project: string) {
    return this.db.prepare(`SELECT c.* FROM memory_candidates c JOIN sessions s ON s.id=c.session_id
      WHERE s.project=? AND s.task_key IS NULL ORDER BY c.id DESC`)
      .all(project) as (Suggestion & { id: number; session_id: number })[];
  }

  nextBatch(now: number, limit: number, idleMs: number): Batch | undefined {
    const due = this.db.prepare(`
      SELECT m.session_id FROM memory_pending p JOIN messages m ON m.id = p.message_id
      GROUP BY m.session_id
      HAVING MAX(p.retry_after) <= ? AND (COUNT(*) >= ? OR MAX(m.created_at) <= ?)
      ORDER BY MIN(m.id) LIMIT 1
    `).get(now, limit, now - idleMs);
    if (!due) return;
    const rows = this.db.prepare(`
      SELECT m.id, m.message_json, m.created_at FROM memory_pending p JOIN messages m ON m.id = p.message_id
      WHERE m.session_id = ? ORDER BY m.id LIMIT ?
    `).all(due.session_id, limit);
    return {
      sessionId: Number(due.session_id),
      rows: rows.map(row => ({ id: Number(row.id), createdAt:Number(row.created_at), text: userText(JSON.parse(String(row.message_json))) })),
    };
  }

  retryBatch(batch: Batch, when: number) {
    this.db.prepare(`UPDATE memory_pending SET retry_after = ? WHERE message_id IN
      (SELECT id FROM messages WHERE session_id = ? AND id = ?)`).run(when, batch.sessionId, batch.rows[0].id);
  }

  propose(sessionId: number, item: Suggestion) {
    const { name, value, quote, kind = "preference", importance = 5, mentions = 1,
      action = "ADD", previous = null, revision = 0, reason = "" } = item;
    // 基于另一个版本的建议必须重新编号，旧的 /accept 不能确认新内容。
    this.db.prepare(`DELETE FROM memory_candidates WHERE session_id=? AND kind=? AND name=? AND value=?
      AND (revision<>? OR previous IS NOT ? OR action<>?)`).run(sessionId, kind, name, value, revision, previous, action);
    const row = this.db.prepare(`INSERT INTO memory_candidates
      (session_id,name,value,quote,kind,importance,mentions,action,previous,revision,reason)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(session_id,name,value) DO UPDATE SET
      mentions=mentions+excluded.mentions,reason=excluded.reason,quote=excluded.quote
      WHERE kind=excluded.kind RETURNING id`)
      .get(sessionId, name, value, quote, kind, importance, mentions, action, previous, revision, reason);
    if (!row) throw new Error("存在跨类型同名候选，请先处理旧候选。");
    return Number(row.id);
  }

  finishBatch(batch: Batch, suggestions: (Suggestion & { timestamps: number[]; sourceIds?:number[] })[]) {
    // 只处理送给模型的这一批。等待模型时新来的消息留给下一批。
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const remove = this.db.prepare(`DELETE FROM memory_pending WHERE message_id IN
        (SELECT id FROM messages WHERE session_id = ? AND id = ?)`);
      for (const row of batch.rows) {
        if (!remove.run(batch.sessionId, row.id).changes) {
          this.db.exec("ROLLBACK"); // 会话已删除或这批已处理
          return { count:0, updated:0 };
        }
      }
      let count = 0, updated = 0;
      const project = this.projectOf(batch.sessionId);
      for (const row of batch.rows) this.learning.recordChat(project, row.id, row.createdAt,suggestions);
      const seen = new Set<string>();
      for (const item of suggestions) {
        const { name, value, quote, kind = "preference", mentions = 1 } = item;
        const key = JSON.stringify([kind, name]);
        if (seen.has(key)) continue;
        seen.add(key);
        const current = this.memory.list(project, kind).find(m => m.name === name);
        // 模型比对期间用户可能已经修改或删除了原记录。
        if ((current?.value ?? null) !== (item.previous ?? null) ||
          this.memory.revision(project, kind, name) !== (item.revision ?? 0)) continue;
        if (item.action === "REINFORCE") {
          this.memory.reinforce(project, kind, name, value, mentions);
        } else if (item.action === "UPDATE" && current) {
          this.memory.save(project, kind, name, value, { source:"后台整合", reason:item.reason, quote,
            importance:current.importance, mentions });
          updated++;
        } else {
          const candidate = this.propose(batch.sessionId, item);
          this.learning.attach(candidate, item.timestamps.map(timestamp => ({ source:"agent", type:"message", timestamp })));
          count++;
        }
      }
      this.db.exec("COMMIT");
      return { count, updated };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  candidates(sessionId: number) {
    return this.db.prepare("SELECT * FROM memory_candidates WHERE session_id = ? ORDER BY id")
      .all(sessionId) as (Suggestion & {id: number})[];
  }

  review(sessionId: number, id: number, accept: boolean) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const evidence = this.learning.evidence(id);
      const item = this.db.prepare("DELETE FROM memory_candidates WHERE session_id = ? AND id = ? RETURNING *")
        .get(sessionId, id) as Suggestion | undefined;
      if (!item) throw new Error("当前会话没有这条候选。");
      if (accept) {
        const project = this.projectOf(sessionId), kind = item.kind ?? "preference";
        const current = this.memory.list(project, kind).find(m => m.name === item.name);
        if ((current?.value ?? null) !== item.previous || this.memory.revision(project, kind, item.name) !== item.revision) {
          throw new Error("原记忆已经变化，未覆盖。请重新核对后处理这条候选。");
        }
        this.memory.save(project, kind, item.name, item.value, {
          source:evidence ? "用户确认 · " + evidence : "用户确认", quote:item.quote, reason:item.reason || "接受记忆候选",
          action:item.action === "MERGE" ? "MERGE" : undefined,
          importance:current?.importance ?? item.importance, mentions:item.mentions,
        });
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
