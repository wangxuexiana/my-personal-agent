import type { DatabaseSync } from "node:sqlite";
import { day, digest } from "../learning/identity.ts";
import type { Suggestion } from "./candidate-store.ts";
export { day, digest };

export type Evidence = { source: string; type: string; timestamp: number };

// 只记处理凭据和证据出处，不在学习表里复制聊天正文。原聊天删除时同步移除其处理凭据。
export class LearningStore {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS learning_seen (
        project TEXT NOT NULL, source TEXT NOT NULL, event_key TEXT NOT NULL,
        type TEXT NOT NULL, timestamp INTEGER NOT NULL, topic TEXT,
        message_id INTEGER UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
        PRIMARY KEY(project,source,event_key)
      );
      CREATE INDEX IF NOT EXISTS learning_topic ON learning_seen(project,topic,timestamp) WHERE topic IS NOT NULL;
      CREATE TABLE IF NOT EXISTS learning_evidence (
        candidate INTEGER NOT NULL REFERENCES memory_candidates(id) ON DELETE CASCADE,
        source TEXT NOT NULL, type TEXT NOT NULL, timestamp INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS learning_by_candidate ON learning_evidence(candidate);
    `);
  }

  history(project: string, since: number, limit: number) {
    return this.db.prepare(`SELECT m.id, m.created_at, m.message_json FROM messages m
      JOIN sessions s ON s.id=m.session_id LEFT JOIN learning_seen l ON l.message_id=m.id
      WHERE s.task_key IS NULL AND s.project=? AND m.role='user' AND l.message_id IS NULL
      AND m.created_at>=? ORDER BY m.id LIMIT ?`).all(project, since, limit);
  }

  // 跨来源回顾还需要已经单独提取过的发言，只读本人普通会话，不改实时处理队列。
  recentChat(project:string, since:number) {
    return this.db.prepare(`SELECT m.id,m.message_json,m.created_at FROM messages m
      JOIN sessions s ON s.id=m.session_id WHERE s.task_key IS NULL AND s.project=?
      AND m.role='user' AND m.created_at>=? ORDER BY m.id DESC LIMIT 201`).all(project,since);
  }

  inbox(project: string, since: number, limit: number) {
    // 只取经收件通道核验的本人原始输入。任务会话中还可能有提醒引用、工具结果和系统指令。
    return this.db.prepare(`SELECT COALESCE(f.learning_key,f.message_key) AS event_key, t.created_at, t.prompt
      FROM feishu_turns f JOIN tasks t ON t.id=f.task_id JOIN sessions s ON s.id=t.session_id
      LEFT JOIN learning_seen l ON l.project=s.project AND l.source='feishu'
        AND l.event_key=COALESCE(f.learning_key,f.message_key)
      WHERE s.project=? AND s.task_key LIKE 'feishu:%' AND t.source='feishu'
        AND t.status='completed' AND t.created_at>=? AND l.event_key IS NULL
      ORDER BY t.id LIMIT ?`).all(project, since, limit);
  }

  seen(project: string, source: string, key: string) {
    return !!this.db.prepare("SELECT 1 FROM learning_seen WHERE project=? AND source=? AND event_key=?")
      .get(project, source, key);
  }

  record(project: string, key: string, event: Evidence, topic?: string) {
    this.db.prepare(`INSERT INTO learning_seen(project,source,event_key,type,timestamp,topic)
      VALUES (?,?,?,?,?,?)`).run(project, event.source, key, event.type, event.timestamp, topic ?? null);
  }

  recordChat(project: string, id: number, timestamp: number, plans: (Suggestion & {sourceIds?:number[]})[] = []) {
    const result = this.db.prepare(`INSERT INTO learning_seen(project,source,event_key,type,timestamp,message_id)
      SELECT ?, 'agent', CAST(m.id AS TEXT), 'message', m.created_at, m.id
      FROM messages m JOIN sessions s ON s.id=m.session_id
      WHERE m.id=? AND m.created_at=? AND m.role='user' AND s.project=? AND s.task_key IS NULL`)
      .run(project, id, timestamp, project);
    if (!result.changes) throw new Error("聊天记录已变化，请重新运行。");
    this.db.prepare("DELETE FROM memory_pending WHERE message_id=?").run(id);
    // 资料、偏好和项目约定由长期记忆统一管理。即使候选后来被拒绝，也不能借每日回顾再次进入请求。
    const excluded = plans.some(p=>p.kind!=="episodic" && p.sourceIds?.includes(id));
    if (excluded) this.db.prepare("INSERT OR IGNORE INTO memory_daily_hidden VALUES(?)").run(id);
    return !excluded;
  }

  // 行为信号仅保存主题指纹。同一主题被使用后清空关联，避免重复累加和拒绝后重新出现。
  signals(project: string, topic: string, now: number) {
    return this.db.prepare(`SELECT source,type,timestamp FROM learning_seen
      WHERE project=? AND topic=? AND timestamp BETWEEN ? AND ? ORDER BY timestamp`)
      .all(project, digest(topic), now - 30 * day, now) as Evidence[];
  }

  consume(project: string, topic: string) {
    this.db.prepare("UPDATE learning_seen SET topic=NULL WHERE project=? AND topic=?").run(project, digest(topic));
  }

  attach(candidate: number, rows: Evidence[]) {
    const insert = this.db.prepare("INSERT INTO learning_evidence VALUES (?,?,?,?)");
    for (const row of rows) insert.run(candidate, row.source, row.type, row.timestamp);
  }

  evidence(candidate: number) {
    const rows = this.db.prepare(`SELECT source,type,COUNT(*) AS n,MAX(timestamp) AS latest FROM learning_evidence
      WHERE candidate=? GROUP BY source,type ORDER BY source,type`).all(candidate);
    return rows.map(r => `${r.source}/${r.type} ×${r.n}（最近 ${new Date(Number(r.latest)).toLocaleDateString("zh-CN")}）`).join("、");
  }

  stats(project: string) {
    return this.db.prepare(`SELECT source,type,count(*) AS n,MAX(timestamp) AS latest FROM learning_seen
      WHERE project=? GROUP BY source,type ORDER BY source,type`).all(project);
  }
}
