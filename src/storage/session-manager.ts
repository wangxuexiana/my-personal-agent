import { DatabaseSync } from "node:sqlite";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { ScheduleStore } from "../tasks/schedules.ts";
import { TaskStore } from "./task-store.ts";
import { HeartbeatStore } from "./heartbeat-store.ts";
import { PersonalStore } from "./personal-store.ts";
import { transaction } from "./transaction.ts";
import { personalIntent } from "../automation/personal-intent.ts";
import { SyncStore } from "./sync-store.ts";
import { LearningStore } from "./learning-store.ts";
import { StandingInstructions } from "../automation/standing-instructions.ts";
import { MemoryManager } from "../memory/memory-manager.ts";
import { DailyMemory } from "../memory/daily-memory.ts";
import { Experiences } from "../memory/experience.ts";
import { Maintenance } from "../memory/maintenance.ts";
import { userText } from "../context/message-text.ts";
import { initializeSessionSchema } from "./session-schema.ts";
import { PreferenceStore, type Preference } from "./preference-store.ts";
import { CandidateStore, type Batch, type Suggestion } from "./candidate-store.ts";

export { userText };
export type { Preference, Batch, Suggestion };
type Session = { id: number; title: string | null; project: string };
export type Checkpoint = { summary: string; through: number; created: number; count: number };

export class SessionManager {
  private db: DatabaseSync;
  readonly schedules: ScheduleStore;
  readonly tasks: TaskStore;
  readonly memory: MemoryManager;
  readonly daily: DailyMemory;
  readonly experiences: Experiences;
  readonly maintenance: Maintenance;
  readonly heartbeat: HeartbeatStore;
  readonly personal: PersonalStore;
  readonly sync: SyncStore;
  readonly learning: LearningStore;
  readonly instructions: StandingInstructions;
  private readonly pendingMemory: CandidateStore;
  private readonly sharedPreferences: PreferenceStore;

  constructor(file: string) {
    this.db = new DatabaseSync(file, { timeout:2000 });
    initializeSessionSchema(this.db);
    this.sharedPreferences = new PreferenceStore(this.db);
    this.memory = new MemoryManager(this.sharedPreferences, this.db, file);
    this.schedules = new ScheduleStore(this.db);
    this.tasks = new TaskStore(this.db, this.schedules);
    this.heartbeat = new HeartbeatStore(this.db);
    this.personal = new PersonalStore(this.db);
    this.sync = new SyncStore(this.db);
    this.learning = new LearningStore(this.db);
    this.daily = new DailyMemory(this.db);
    this.experiences = new Experiences(this.db);
    this.maintenance = new Maintenance(this.db,this.memory);
    this.instructions = new StandingInstructions(this.db);
    this.pendingMemory = new CandidateStore(this.db, this.memory, this.learning, id => this.projectOf(id));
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

  projectCandidates(project: string) { return this.pendingMemory.projectCandidates(project); }

  atomic<T>(fn:()=>T) { return transaction(this.db,fn); }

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

  // 本地回执也进入聊天历史。事务失败时，事项和消息一起回滚，恢复任务不会重复登记。
  personalTurn(sessionId: number, taskId: number, input: string, now = Date.now()) {
    const intent = personalIntent(input, now);
    if (!intent) return;
    return transaction(this.db, () => {
      const reply = this.personal.respond(this.projectOf(sessionId), sessionId, intent, now);
      if (!reply) return;
      const messages: AgentMessage[] = [
        { role: "user", content: input, timestamp: now },
        { role: "assistant", content: [{ type: "text", text: reply }], timestamp: now,
          api: "local", provider: "local", model: "personal", stopReason: "stop",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
      ];
      for (const message of messages) this.writeMessage(sessionId, message, taskId);
      this.tasks.finish(taskId, "completed");
      return messages;
    });
  }

  appendMessage(sessionId: number, message: AgentMessage, taskId?: number) {
    transaction(this.db, () => this.writeMessage(sessionId, message, taskId));
  }

  private writeMessage(sessionId: number, message: AgentMessage, taskId?: number) {
    // 系统提示词由当前配置和共享偏好生成，不把旧偏好复制进会话。
    if (message.role === "system") return;
    const now = Date.now();
    const title = message.role === "user" ? userText(message).trim().slice(0, 36) || null : null;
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

  otherChats(session:number, range?:{from:number; until:number}) {
    return this.db.prepare(`SELECT m.* FROM messages m JOIN sessions s ON s.id=m.session_id
      WHERE s.project=? AND s.task_key IS NULL AND s.id<>? AND m.role IN ('user','assistant')
      AND m.created_at>=? AND m.created_at<? ORDER BY m.id DESC`)
      .iterate(this.projectOf(session),session,range?.from??0,range?.until??Number.MAX_SAFE_INTEGER);
  }

  nextBatch(now: number, limit: number, idleMs: number) { return this.pendingMemory.nextBatch(now, limit, idleMs); }
  retryBatch(batch: Batch, when: number) { this.pendingMemory.retryBatch(batch, when); }
  propose(sessionId: number, item: Suggestion) { return this.pendingMemory.propose(sessionId, item); }
  finishBatch(batch: Batch, suggestions: (Suggestion & { timestamps: number[]; sourceIds?:number[] })[]) {
    return this.pendingMemory.finishBatch(batch, suggestions);
  }
  candidates(sessionId: number) { return this.pendingMemory.candidates(sessionId); }
  review(sessionId: number, id: number, accept: boolean) { this.pendingMemory.review(sessionId, id, accept); }

  // 本地 /remember 和 save_memory 工具共用同一份跨会话偏好。
  remember(name: string, value: string) {
    this.memory.save("默认", "preference", name, value);
  }

  preferences() { return this.sharedPreferences.preferences(); }
  vectors(version: string) { return this.sharedPreferences.vectors(version); }
  saveVector(item: Preference, version: string, vector: Float32Array) {
    this.sharedPreferences.saveVector(item, version, vector);
  }

  setPinned(name: string, pinned: boolean) {
    return this.memory.manage("默认", "preference", name, pinned ? "pin" : "unpin");
  }

  forget(name: string) {
    return this.memory.forget("默认", "preference", name);
  }

  close() { this.db.close(); }
}
