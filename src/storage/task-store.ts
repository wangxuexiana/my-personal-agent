import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_ZONE, type Schedule, type ScheduleStore } from "../tasks/schedules.ts";
import type { Priority } from "../tasks/task-scheduler.ts";
import { transaction } from "./transaction.ts";
import { TaskRecoveryStore } from "./task-recovery-store.ts";

export type TaskStatus = "pending" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
export const todoStates = ["pending", "in_progress", "completed", "blocked"] as const;
export type Todo = { content: string; status: typeof todoStates[number]; result?: string };
export type WriteResult = { content: { type: "text"; text: string }[]; details: Record<string, string | boolean> };
export type LocalWrite = (callId: string, name: string, args: object, apply: () => WriteResult) => WriteResult;

// 这些本地写工具的参数都是平铺的。忽略属性顺序、首尾空格和显式填写的默认值。
function operation(name: string, args: object) {
  const data: Record<string, unknown> = { ...args };
  if (name === "save_memory") delete data.importance; // 同一次保存的估分改变，不算用户又说了一次。
  for (const [key, value] of Object.entries(data)) if (typeof value === "string") data[key] = value.trim();
  if (name === "create_schedule") {
    data.timezone ??= DEFAULT_ZONE;
    data.missed ??= "catch_up";
    if (typeof data.cron === "string") data.cron = data.cron.replace(/\s+/g, " ");
    if (typeof data.at === "string") data.at = data.at.replace("T", " ").replace(/( \d\d:\d\d)$/, "$1:00");
  }
  const key = JSON.stringify(data, Object.keys(data).sort());
  // 同一目标先暂停、再恢复、又暂停，最后一次暂停是新操作。
  const target = name === "create_schedule" ? "create:" + key
    : name === "save_memory" ? "memory:" + data.kind + ":" + data.name : "schedule:" + data.id;
  return { key, target };
}
export type Task = {
  id: number; session_id: number; source: "chat" | "manual" | "file" | "schedule" | "feishu";
  prompt: string; priority: Priority | "interactive"; status: TaskStatus;
  schedule_id: number | null; schedule_version: number | null;
  checkpoint: number | null; retry_count: number; error: string | null;
  created_at: number; updated_at: number; started_at: number | null; finished_at: number | null;
  owner_pid: number | null;
};

export class TaskStore {
  private db: DatabaseSync;
  private schedules: ScheduleStore;
  private readonly recovery: TaskRecoveryStore;

  constructor(db: DatabaseSync, schedules: ScheduleStore) {
    this.db = db;
    this.schedules = schedules;
    this.recovery = new TaskRecoveryStore(db, id => this.get(id));
    db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        source TEXT NOT NULL, prompt TEXT NOT NULL, priority TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','running','completed','failed','cancelled','interrupted')),
        schedule_id INTEGER, schedule_version INTEGER, owner_pid INTEGER,
        checkpoint INTEGER REFERENCES messages(id) ON DELETE SET NULL,
        retry_count INTEGER NOT NULL DEFAULT 0, error TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER,
        UNIQUE(schedule_id, schedule_version)
      );
      CREATE INDEX IF NOT EXISTS task_status ON tasks(status, id);
      CREATE INDEX IF NOT EXISTS task_session ON tasks(session_id, id);
      CREATE TABLE IF NOT EXISTS feishu_turns (
        message_key TEXT PRIMARY KEY, task_id INTEGER NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
        reply_id TEXT, error TEXT, learning_key TEXT
      );
      CREATE TABLE IF NOT EXISTS task_todos (
        id INTEGER PRIMARY KEY,
        task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        content TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','in_progress','completed','blocked')),
        result TEXT NOT NULL, sort_order INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        UNIQUE(task_id, sort_order)
      );
      CREATE TABLE IF NOT EXISTS tool_receipts (
        id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        checkpoint INTEGER NOT NULL, call_id TEXT NOT NULL, tool TEXT NOT NULL,
        target TEXT NOT NULL, args TEXT NOT NULL, result TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS receipt_target ON tool_receipts(task_id, target, id);
    `);
    if (!db.prepare("PRAGMA table_info(feishu_turns)").all().some(c => c.name === "learning_key")) {
      db.exec("ALTER TABLE feishu_turns ADD COLUMN learning_key TEXT");
    }
  }

  // 先写 pending 再进内存队列。同一版定时计划只能产生一条执行记录。
  create(sessionId: number, source: Task["source"], prompt: string, priority: Task["priority"], plan?: Schedule) {
    const now = Date.now();
    return this.db.prepare(`INSERT INTO tasks
      (session_id,source,prompt,priority,status,schedule_id,schedule_version,owner_pid,created_at,updated_at)
      VALUES (?,?,?,?,'pending',?,?,?,?,?)
      ON CONFLICT(schedule_id,schedule_version) DO NOTHING RETURNING *`)
      .get(sessionId, source, prompt, priority, plan?.id ?? null, plan?.version ?? null, process.pid, now, now) as Task | undefined;
  }

  // 消息去重与创建执行记录同一事务，重投时不再调用模型。
  receiveFeishu(sessionId: number, key: string, text: string, learningKey?: string) {
    return transaction(this.db, () => {
      if (this.db.prepare("SELECT 1 FROM feishu_turns WHERE message_key=?").get(key)) return;
      const task = this.create(sessionId, "feishu", text, "normal")!;
      this.db.prepare("INSERT INTO feishu_turns(message_key,task_id,learning_key) VALUES(?,?,?)")
        .run(key, task.id, learningKey ?? null);
      return task;
    });
  }

  feishuResult(id: number, replyId?: string, error?: string) {
    this.db.prepare("UPDATE feishu_turns SET reply_id=?,error=? WHERE task_id=?").run(replyId ?? null, error ?? null, id);
  }

  feishuHistory(project: string) {
    return this.db.prepare(`SELECT t.id, t.session_id, t.status, f.reply_id, f.error
      FROM feishu_turns f JOIN tasks t ON t.id=f.task_id JOIN sessions s ON s.id=t.session_id
      WHERE s.project=? ORDER BY t.id DESC LIMIT 10`).all(project);
  }

  previousResult(taskId: number, name: string, args: object): WriteResult | undefined {
    const { target, key } = operation(name, args);
    const row = this.db.prepare(`SELECT tool,args,result FROM tool_receipts
      WHERE task_id=? AND target=? ORDER BY id DESC LIMIT 1`).get(taskId, target);
    if (row?.tool === name && row.args === key) return JSON.parse(String(row.result));
  }

  // 只包住同一个 SQLite 连接上的同步写入，不在事务中等模型、等确认或发网络请求。
  localWriter(getTaskId: () => number | undefined): LocalWrite {
    return (callId, name, args, apply) => transaction(this.db, () => {
      const id = getTaskId();
      if (id === undefined) throw new Error("缺少当前执行编号。");
      const task = this.get(id);
      if (task.status !== "running" || task.owner_pid !== process.pid || task.checkpoint === null) {
        throw new Error("当前任务没有可用的执行记录。");
      }
      const { target, key } = operation(name, args);
      const cached = this.previousResult(id, name, args);
      const result = cached ?? apply();
      if (cached) result.details.replayed = true;
      this.db.prepare(`INSERT INTO tool_receipts(task_id,checkpoint,call_id,tool,target,args,result,created_at)
        VALUES (?,?,?,?,?,?,?,?)`).run(id, task.checkpoint, callId, name, target, key, JSON.stringify(result), Date.now());
      return result;
    });
  }

  getTodos(id: number) {
    return this.db.prepare("SELECT content,status,result FROM task_todos WHERE task_id=? ORDER BY sort_order")
      .all(id) as Todo[];
  }

  // 每次交整张清单。哪怕最后一项有错，也要保留原来的完整进度。
  updateTodos(id: number, todos: Todo[]) {
    if (!todos.length) throw new Error("请提交完整的非空清单。");
    return transaction(this.db, () => {
      const task = this.get(id);
      if (task.status !== "running" || task.owner_pid !== process.pid) throw new Error("只能更新本进程正在执行的任务。");
      this.db.prepare("DELETE FROM task_todos WHERE task_id=?").run(id);
      const insert = this.db.prepare(`INSERT INTO task_todos(task_id,content,status,result,sort_order,updated_at)
        VALUES (?,?,?,?,?,?)`);
      const now = Date.now();
      todos.forEach(({ content, status, result }, index) => {
        if (!content.trim() || !todoStates.includes(status)) throw new Error(`第 ${index + 1} 步缺少内容或状态无效。`);
        insert.run(id, content.trim(), status, result?.trim() ?? "", index, now);
      });
      return this.getTodos(id);
    });
  }

  latestId(sessionId: number) {
    const row = this.db.prepare("SELECT id FROM tasks WHERE session_id=? ORDER BY id DESC LIMIT 1").get(sessionId);
    return row ? Number(row.id) : undefined;
  }

  start(task: Task) {
    // 领取任务和推进计划在同一个事务里完成，任一步出错都回滚。
    return transaction(this.db, () => {
      const now = Date.now();
      if (task.status === "interrupted") {
        // 排队期间可能有新消息，真正启动前再检查一次。原定时计划已经推进过。
        const decision = this.inspectRecovery(task);
        if (decision.action !== "continue" && decision.action !== "prompt") {
          this.release([task.id]);
          return;
        }
        const claim = this.db.prepare(`UPDATE tasks SET status='running',updated_at=?,error=NULL
          WHERE id=? AND status='interrupted' AND owner_pid=? AND checkpoint IS ?`)
          .run(now, task.id, process.pid, task.checkpoint);
        if (!claim.changes) return;
        const plan = task.schedule_id === null ? undefined : this.db.prepare("SELECT id,name FROM schedules WHERE id=?")
          .get(task.schedule_id) as Pick<Schedule, "id" | "name"> | undefined;
        return { plan, resume: decision.action };
      }
      const result = this.db.prepare(`UPDATE tasks SET status='running',started_at=?,updated_at=?
        WHERE id=? AND status='pending' AND owner_pid=?`).run(now, now, task.id, process.pid);
      if (!result.changes) return;
      let plan: Schedule | undefined;
      if (task.schedule_id !== null) {
        plan = this.db.prepare("SELECT * FROM schedules WHERE id=? AND version=? AND enabled=1")
          .get(task.schedule_id, task.schedule_version) as Schedule | undefined;
        if (!plan || !this.schedules.advance(plan, now)) {
          this.finish(task.id, "cancelled", "计划已变更或失效");
          return;
        }
      }
      return { plan, resume: undefined };
    });
  }

  // 由 appendMessage 在保存消息的同一事务中调用。这里只记录最后一条完整消息的位置。
  checkpoint(id: number, messageId: number) {
    this.db.prepare("UPDATE tasks SET checkpoint=?,updated_at=? WHERE id=? AND status='running'")
      .run(messageId, Date.now(), id);
  }

  finish(id: number, status: "completed" | "failed" | "cancelled", error?: string) {
    const now = Date.now();
    this.db.prepare(`UPDATE tasks SET status=?,error=?,finished_at=?,updated_at=?,owner_pid=NULL
      WHERE id=? AND status IN ('pending','running') AND owner_pid=?`)
      .run(status, error ?? null, now, now, id, process.pid);
  }

  inspectRecovery(task: Task) { return this.recovery.inspectRecovery(task); }
  interrupted() { return this.recovery.interrupted(); }
  confirmResult(id: number, callId: string, text: string) { return this.recovery.confirmResult(id, callId, text); }
  claimRecovery(id: number) { return this.recovery.claimRecovery(id); }
  recover(canRun: boolean) { return this.recovery.recover(canRun); }

  release(ids: Iterable<number>) {
    const release = this.db.prepare("UPDATE tasks SET owner_pid=NULL WHERE id=? AND status IN ('pending','interrupted') AND owner_pid=?");
    for (const id of ids) release.run(id, process.pid);
  }

  list(limit = 30) {
    return this.db.prepare("SELECT * FROM tasks ORDER BY id DESC LIMIT ?").all(limit) as Task[];
  }

  get(id: number) {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id=?").get(id);
    if (!row) throw new Error("找不到这条执行记录。");
    return row as Task;
  }
}
