import { DatabaseSync } from "node:sqlite";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { ScheduleStore } from "./schedules.ts";
import { TaskStore } from "./task-store.ts";
import { HeartbeatStore } from "./heartbeat-store.ts";
import { SyncStore } from "./sync-store.ts";
import { LearningStore } from "./learning/store.ts";
import { StandingInstructions } from "./standing-instructions.ts";
import { MemoryManager, type MemoryKind } from "./memory-manager.ts";

type Session = { id: number; title: string | null; project: string };
export type Preference = { name: string; value: string; pinned: number | null };
export type Checkpoint = { summary: string; through: number; created: number; count: number };
export type Suggestion = { name: string; value: string; quote: string; kind?: MemoryKind; importance?: number; mentions?: number;
  action?: "ADD" | "UPDATE" | "MERGE" | "CONFLICT" | "REINFORCE"; previous?: string | null; revision?: number; reason?: string };
export type Batch = { sessionId: number; rows: { id: number; text: string; createdAt: number }[] };

export function userText(message: Extract<AgentMessage, { role: "user" }>) {
  return typeof message.content === "string" ? message.content
    : message.content.filter(p => p.type === "text").map(p => p.text).join("");
}

export class SessionManager {
  private db: DatabaseSync;
  readonly schedules: ScheduleStore;
  readonly tasks: TaskStore;
  readonly memory: MemoryManager;
  readonly heartbeat: HeartbeatStore;
  readonly sync: SyncStore;
  readonly learning: LearningStore;
  readonly instructions: StandingInstructions;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, active INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY, session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        role TEXT NOT NULL, message_json TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS message_order ON messages(session_id, id);
      CREATE TABLE IF NOT EXISTS compactions (
        id INTEGER PRIMARY KEY, session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        summary TEXT NOT NULL, last_message_id INTEGER NOT NULL,
        tokens_before INTEGER NOT NULL, tokens_after INTEGER NOT NULL, created_at INTEGER NOT NULL,
        UNIQUE(session_id, last_message_id)
      );
      CREATE TABLE IF NOT EXISTS preferences (name TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS preference_vectors (
        name TEXT PRIMARY KEY REFERENCES preferences(name) ON DELETE CASCADE,
        version TEXT NOT NULL, vector BLOB NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS invalidate_vector AFTER UPDATE OF value ON preferences
        WHEN OLD.value <> NEW.value BEGIN DELETE FROM preference_vectors WHERE name = OLD.name; END;
      CREATE TABLE IF NOT EXISTS memory_pending (
        message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
        retry_after INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS memory_candidates (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        name TEXT NOT NULL, value TEXT NOT NULL, quote TEXT NOT NULL, UNIQUE(session_id, name, value)
      );
    `);
    // 旧库只有名称和内容。NULL 表示沿用默认分层，0 和 1 表示用户手动指定。
    if (!this.db.prepare("PRAGMA table_info(preferences)").all().some(c => c.name === "pinned")) {
      this.db.exec("ALTER TABLE preferences ADD COLUMN pinned INTEGER");
    }
    // 原来的会话都属于聊天，只有后台任务才有固定的 task_key。
    if (!this.db.prepare("PRAGMA table_info(sessions)").all().some(c => c.name === "task_key")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN task_key TEXT");
    }
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS session_task_key ON sessions(task_key)");
    if (!this.db.prepare("PRAGMA table_info(sessions)").all().some(c => c.name === "project")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN project TEXT NOT NULL DEFAULT '默认'");
    }
    if (!this.db.prepare("PRAGMA table_info(memory_candidates)").all().some(c => c.name === "kind")) {
      this.db.exec("ALTER TABLE memory_candidates ADD COLUMN kind TEXT NOT NULL DEFAULT 'preference'");
    }
    const columns = this.db.prepare("PRAGMA table_info(memory_candidates)").all().map(c => c.name);
    for (const [key, spec] of Object.entries({action:"TEXT DEFAULT 'ADD'", previous:"TEXT", revision:"INTEGER DEFAULT 0", reason:"TEXT DEFAULT ''"})) {
      if (!columns.includes(key)) this.db.exec(`ALTER TABLE memory_candidates ADD COLUMN ${key} ${spec}`);
    }
    this.memory = new MemoryManager(this, this.db, file);
    this.schedules = new ScheduleStore(this.db);
    this.tasks = new TaskStore(this.db, this.schedules);
    this.heartbeat = new HeartbeatStore(this.db);
    this.sync = new SyncStore(this.db);
    this.learning = new LearningStore(this.db);
    this.instructions = new StandingInstructions(this.db);
  }

  projectOf(id: number) {
    const row = this.db.prepare("SELECT project FROM sessions WHERE id=?").get(id);
    if (!row) throw new Error("找不到此会话。");
    return String(row.project);
  }

  createSession(project = "默认"): number {
    const now = Date.now();
    return Number(this.db.prepare("INSERT INTO sessions(created_at, updated_at, project) VALUES (?, ?, ?)").run(now, now, project).lastInsertRowid);
  }

  // 重启时回到上次打开的会话。删除当前会话后，优先打开最近使用的一个。
  currentId(): number {
    const row = this.db.prepare("SELECT id FROM sessions WHERE task_key IS NULL ORDER BY active DESC, updated_at DESC, id DESC LIMIT 1").get();
    return row ? Number(row.id) : this.createSession();
  }

  selectSession(id: number) {
    if (!this.db.prepare("SELECT id FROM sessions WHERE id = ? AND task_key IS NULL").get(id)) throw new Error("找不到这个聊天会话。");
    this.db.prepare("UPDATE sessions SET active = (id = ?) WHERE active = 1 OR id = ?").run(id, id);
  }

  listSessions() {
    return this.db.prepare("SELECT id, title, project FROM sessions WHERE task_key IS NULL ORDER BY updated_at DESC, id DESC").all() as Session[];
  }

  renameSession(id: number, title: string) {
    const name = title.trim();
    if (!name || name.length > 80) throw new Error("对话名称需要 1 到 80 个字符。");
    const result = this.db.prepare("UPDATE sessions SET title=? WHERE id=? AND task_key IS NULL").run(name, id);
    if (!result.changes) throw new Error("找不到这个聊天会话。");
  }

  projectCandidates(project: string) {
    return this.db.prepare(`SELECT c.* FROM memory_candidates c JOIN sessions s ON s.id=c.session_id
      WHERE s.project=? AND s.task_key IS NULL ORDER BY c.id DESC`)
      .all(project) as (Suggestion & { id: number; session_id: number })[];
  }

  findTaskSession(key: string) {
    const row = this.db.prepare("SELECT id FROM sessions WHERE task_key = ?").get(key);
    return row ? Number(row.id) : undefined;
  }

  taskSession(key: string, project = "默认") {
    const existing = this.findTaskSession(key);
    if (existing !== undefined) return existing;
    const now = Date.now();
    this.db.prepare("INSERT INTO sessions(task_key, created_at, updated_at, project) VALUES (?, ?, ?, ?) ON CONFLICT(task_key) DO NOTHING")
      .run(key, now, now, project);
    return this.findTaskSession(key)!;
  }

  listTaskSessions() {
    return this.db.prepare("SELECT id, task_key AS key FROM sessions WHERE task_key IS NOT NULL ORDER BY updated_at DESC, id DESC")
      .all() as { id: number; key: string }[];
  }

  deleteSession(id: number) {
    if (!this.db.prepare("DELETE FROM sessions WHERE id = ? AND task_key IS NULL").run(id).changes) throw new Error("找不到这个聊天会话。");
  }

  appendMessage(sessionId: number, message: AgentMessage, taskId?: number) {
    // 系统提示词由当前配置和共享偏好生成，不把旧偏好复制进会话。
    if (message.role === "system") return;
    const now = Date.now();
    const title = message.role === "user" ? userText(message).trim().slice(0, 36) || null : null;
    this.db.exec("BEGIN");
    try {
      const saved = this.db.prepare("INSERT INTO messages(session_id, role, message_json, created_at) VALUES (?, ?, ?, ?)")
        .run(sessionId, message.role, JSON.stringify(message), now);
      if (taskId !== undefined) this.tasks.checkpoint(taskId, Number(saved.lastInsertRowid));
      // 和原消息一起提交，只登记编号，不复制正文，也不扫描升级前的旧对话。
      if (message.role === "user") {
        // Pi 也用 user 角色接收后台指令，只有聊天会话中的发言才参与偏好提取。
        this.db.prepare(`INSERT INTO memory_pending(message_id)
          SELECT ? FROM sessions WHERE id = ? AND task_key IS NULL`).run(saved.lastInsertRowid, sessionId);
      }
      this.db.prepare("UPDATE sessions SET title = COALESCE(title, ?), updated_at = ? WHERE id = ?")
        .run(title, now, sessionId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getMessages(sessionId: number, after = 0): AgentMessage[] {
    const rows = this.db.prepare("SELECT message_json FROM messages WHERE session_id = ? AND id > ? ORDER BY id").all(sessionId, after);
    return rows.map(row => JSON.parse(String(row.message_json)));
  }

  checkpoint(id: number): Checkpoint {
    const row = this.db.prepare(`SELECT summary, last_message_id AS through, created_at AS created,
      COUNT(*) OVER () AS count FROM compactions WHERE session_id = ? ORDER BY last_message_id DESC LIMIT 1`).get(id);
    return row ? row as Checkpoint : { summary: "", through: 0, created: 0, count: 0 };
  }

  // 消息编号在不同会话间交错，必须查实际编号，不能直接把条数当成编号。
  messageIds(id: number, after: number) {
    return this.db.prepare("SELECT id FROM messages WHERE session_id = ? AND id > ? ORDER BY id")
      .all(id, after).map(row => Number(row.id));
  }

  saveCheckpoint(id: number, previous: number, head: number, through: number, summary: string, before: number, after: number) {
    // 生成摘要时如果原会话被删除、继续写入或被另一次压缩更新，放弃这份过期结果。
    const saved = this.db.prepare(`INSERT INTO compactions
      (session_id, summary, last_message_id, tokens_before, tokens_after, created_at)
      SELECT ?,?,?,?,?,? WHERE (SELECT MAX(id) FROM messages WHERE session_id = ?) = ?
      AND (SELECT COALESCE(MAX(last_message_id),0) FROM compactions WHERE session_id = ?) = ?`)
      .run(id, summary, through, before, after, Date.now(), id, head, id, previous);
    if (!saved.changes) throw new Error("会话已变化，未写入过期摘要。");
    return this.checkpoint(id);
  }

  *historyNewestFirst(id: number) {
    const rows = this.db.prepare(`SELECT id, message_json FROM messages
      WHERE session_id = ? ORDER BY id DESC`).iterate(id);
    for (const row of rows) yield { id: Number(row.id), message: JSON.parse(String(row.message_json)) as AgentMessage };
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

  finishBatch(batch: Batch, suggestions: (Suggestion & { timestamps: number[] })[]) {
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
      for (const row of batch.rows) this.learning.recordChat(project, row.id, row.createdAt);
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

  // 本地 /remember 和 save_memory 工具共用同一份跨会话偏好。
  remember(name: string, value: string) {
    this.memory.save("默认", "preference", name, value);
  }

  preferences() {
    return this.db.prepare("SELECT name,value,pinned,importance,mentions,archived,refreshed_at FROM preferences ORDER BY name").all() as Preference[];
  }

  setPinned(name: string, pinned: boolean) {
    return this.memory.manage("默认", "preference", name, pinned ? "pin" : "unpin");
  }

  vectors(version: string) {
    const rows = this.db.prepare("SELECT name, vector FROM preference_vectors WHERE version = ?").all(version);
    const cache = new Map<string, Float32Array>();
    for (const {name, vector} of rows) {
      if (vector instanceof Uint8Array && vector.byteLength === 1024 * 4) {
        cache.set(String(name), new Float32Array(Uint8Array.from(vector).buffer));
      }
    }
    return cache;
  }

  saveVector(item: Preference, version: string, vector: Float32Array) {
    // 编码期间若原文被修改或删除，不写回过时的向量。
    this.db.prepare(`INSERT OR REPLACE INTO preference_vectors(name, version, vector)
      SELECT name, ?, ? FROM preferences WHERE name = ? AND value = ?`)
      .run(version, new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength), item.name, item.value);
  }

  forget(name: string) {
    return this.memory.forget("默认", "preference", name);
  }

  close() { this.db.close(); }
}
