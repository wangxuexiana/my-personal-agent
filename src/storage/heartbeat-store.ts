import type { DatabaseSync } from "node:sqlite";
import type { Task, Todo } from "./task-store.ts";
import type { CalendarAssessment } from "../automation/event-context.ts";
import { NotificationStore } from "./notification-store.ts";
import { mergeCalendarChange, type CalendarChange, type CalendarPolicy } from "../automation/calendar-changes.ts";

export type SignalKind = "event" | "failure" | "blocked" | "followup";
export type Notice = {
  id: number; project: string; session_id: number; event_key: string; kind: SignalKind; content: string;
  created_at: number; due_at: number; state: string; message: string | null; attempts: number;
  file_ref: string | null; decision: string | null;
  calendar_key: string | null; calendar_window: string | null;
  calendar_title: string | null; assessment: string | null;
  urgent_at: number | null; expires_at: number | null;
};

// 先记下线索，等有必要时再判断。quiet 表示模型决定保持安静，ready 表示已有提醒待展示。
export class HeartbeatStore {
  private db: DatabaseSync;
  readonly notifications: NotificationStore;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS heartbeat_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        project TEXT NOT NULL, event_key TEXT NOT NULL, kind TEXT NOT NULL, content TEXT NOT NULL,
        created_at INTEGER NOT NULL, due_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'pending', message TEXT, UNIQUE(project,event_key)
      );
      CREATE INDEX IF NOT EXISTS heartbeat_due ON heartbeat_events(project,state,due_at);
      CREATE TABLE IF NOT EXISTS heartbeat_usage (day TEXT PRIMARY KEY, calls INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS heartbeat_settings (id INTEGER PRIMARY KEY, enabled INTEGER NOT NULL, sent_at INTEGER);
      INSERT OR IGNORE INTO heartbeat_settings(id,enabled) VALUES(1,1);
    `);
    const columns = db.prepare("PRAGMA table_info(heartbeat_events)").all().map(row => row.name);
    if (!columns.includes("file_ref")) db.exec("ALTER TABLE heartbeat_events ADD COLUMN file_ref TEXT");
    if (!columns.includes("decision")) db.exec("ALTER TABLE heartbeat_events ADD COLUMN decision TEXT");
    for (const column of ["calendar_key TEXT", "calendar_window TEXT", "urgent_at INTEGER", "expires_at INTEGER",
      "calendar_title TEXT", "assessment TEXT"]) {
      if (!columns.includes(column.split(" ")[0])) db.exec("ALTER TABLE heartbeat_events ADD COLUMN " + column);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS heartbeat_calendar ON heartbeat_events(project,calendar_key,state)
      WHERE calendar_key IS NOT NULL`);
    this.notifications = new NotificationStore(db);
  }

  get writing() { return this.db.isTransaction; }

  settings() {
    return this.db.prepare("SELECT enabled,sent_at FROM heartbeat_settings WHERE id=1").get() as
      { enabled:number; sent_at:number | null };
  }

  enable(enabled: boolean) {
    this.db.prepare("UPDATE heartbeat_settings SET enabled=? WHERE id=1").run(Number(enabled));
  }

  calls(day: string) {
    return Number(this.db.prepare("SELECT calls FROM heartbeat_usage WHERE day=?").get(day)?.calls ?? 0);
  }

  add(sessionId: number, kind: SignalKind, key: string, content: string, delay = 0, createdAt = Date.now(), fileRef?: string) {
    if (!key.trim() || !content.trim()) throw new Error("事件编号和内容不能为空。");
    const row = this.db.prepare(`INSERT INTO heartbeat_events(session_id,project,event_key,kind,content,created_at,due_at,file_ref)
      SELECT id,project,?,?,?,?,?,? FROM sessions WHERE id=? ON CONFLICT(project,event_key) DO NOTHING`)
      .run(kind + ":" + key.trim(), kind, content.trim().slice(0, 600), createdAt, Date.now() + delay, fileRef ?? null, sessionId);
    return row.changes === 1;
  }

  addCalendar(sessionId: number, key: string, change: CalendarChange, timestamp: number, policy: CalendarPolicy) {
    // 正常同步已在 SyncStore 事务里，单独上报时也要保证去重与替换原子完成。
    const own = !this.db.isTransaction;
    if (own) this.db.exec("BEGIN IMMEDIATE");
    try {
      const previous = this.db.prepare(`SELECT id,calendar_window FROM heartbeat_events
        WHERE project=(SELECT project FROM sessions WHERE id=?) AND calendar_key=?
        AND state IN ('pending','checking','ready') ORDER BY id DESC LIMIT 1`)
        .get(sessionId, change.key) as Pick<Notice, "id" | "calendar_window"> | undefined;
      const plan = mergeCalendarChange(change, previous?.calendar_window ?? null, Date.now(), policy);
      const row = this.db.prepare(`INSERT INTO heartbeat_events
        (session_id,project,event_key,kind,content,created_at,due_at,calendar_key,calendar_window,urgent_at,expires_at,calendar_title,state)
        SELECT id,project,?,'event',?,?,?,?,?,?,?,?,? FROM sessions WHERE id=?
        ON CONFLICT(project,event_key) DO NOTHING`).run("event:" + key, plan.content, timestamp,
          plan.due, change.key, JSON.stringify(plan.window), plan.urgentAt, plan.expires, plan.title ?? null,
          plan.quiet ? "quiet" : "pending", sessionId);
      // 迟到的模型结果只能更新 checking 行，不能让旧提醒重新生效。
      if (row.changes && previous) {
        this.db.prepare("UPDATE heartbeat_events SET state='merged',message=NULL WHERE id=?").run(previous.id);
      }
      if (own) this.db.exec("COMMIT");
      return row.changes === 1;
    } finally {
      if (own && this.db.isTransaction) this.db.exec("ROLLBACK");
    }
  }

  // 一次任务只挑一条最重要的线索。正常的定时通知已有自己的展示通道。
  track(task: Task, todos: Todo[], followUpMs: number) {
    const key = String(task.id);
    if (task.source === "file" || /(?:不要|别|不用|无需)(?:再)?(?:提醒|跟进)/.test(task.prompt)) return false;
    if (task.status === "failed") {
      // 本地已拦下的超限输入不再作为失败线索转交给心跳模型。
      if (task.error?.startsWith("[上下文预算]")) return false;
      return this.add(task.session_id, "failure", key, "执行 #" + key + " 失败，任务：" + task.prompt);
    }
    if (task.status !== "completed") return false;
    const blocked = todos.filter(t => t.status === "blocked");
    if (blocked.length) {
      return this.add(task.session_id, "blocked", key, blocked.map(t => t.content + " " + (t.result ?? "")).join("\n"));
    }
    if (task.source !== "chat") return false;
    const open = todos.filter(t => t.status !== "completed");
    if (todos.length && !open.length) return false;
    if (!open.length && !/还没|还差|还剩|没做完|没写完|尚未|未完成|待跟进/.test(task.prompt)) return false;
    return this.add(task.session_id, "followup", key, open.length ? open.map(t => t.content).join("\n") : task.prompt, followUpMs);
  }

  recent(project: string) {
    return this.db.prepare("SELECT * FROM heartbeat_events WHERE project=? ORDER BY id DESC LIMIT 10").all(project) as Notice[];
  }

  openSteps(sessionId: number) {
    return this.openTodos(sessionId, 3).map(row => row.content);
  }

  openTodos(sessionId: number, limit: number) {
    return this.db.prepare(`SELECT substr(content,1,120) AS content,status FROM task_todos
      WHERE task_id=(SELECT max(id) FROM tasks WHERE session_id=? AND source='chat')
      AND status!='completed' ORDER BY sort_order LIMIT ?`).all(sessionId, limit) as Todo[];
  }

  // 只看同一会话里后来的几句，避免用户已经做完了还去追问。
  updates(item: Notice) {
    if (item.kind !== "followup") return [];
    const taskId = Number(item.event_key.split(":")[1]);
    return this.db.prepare(`SELECT substr(prompt,1,160) AS text FROM tasks
      WHERE session_id=? AND id>? AND source='chat' ORDER BY id DESC LIMIT 3`)
      .all(item.session_id, taskId).reverse().map(row => String(row.text));
  }

  expire(project: string, now: number) {
    this.db.prepare(`UPDATE heartbeat_events SET state='quiet',message=NULL
      WHERE project=? AND calendar_key IS NOT NULL AND expires_at<=?
      AND state IN ('pending','checking','ready')`).run(project, now);
  }

  // 正常冷却和临近开会两者先到的时间，就是该条日程允许唤醒的时间。
  calendarWake(project: string, cooledAt: number, budget: boolean) {
    const row = this.db.prepare(`SELECT min(max(due_at,min(coalesce(urgent_at,?),?))) AS wake
      FROM heartbeat_events WHERE project=? AND calendar_key IS NOT NULL
      AND (state='ready' OR (? AND state IN ('pending','checking')))`)
      .get(cooledAt, cooledAt, project, Number(budget));
    return row?.wake == null ? undefined : Number(row.wake);
  }

  next(project: string, now: number, cooling = false, budget = true) {
    return this.db.prepare(`SELECT * FROM heartbeat_events WHERE project=? AND
      (state='ready' OR (? AND state IN ('pending','checking') AND due_at<=?))
      AND (?=0 OR urgent_at<=?) AND (expires_at IS NULL OR expires_at>?)
      ORDER BY CASE WHEN urgent_at<=? THEN 0 ELSE 1 END,
        CASE WHEN urgent_at<=? THEN urgent_at END,state='ready' DESC,due_at,id LIMIT 1`)
      .get(project, Number(budget), now, Number(cooling), now, now, now, now) as Notice | undefined;
  }

  // 领取和计费在同一事务。多个终端同时打开同一个库时，只有一个能拿到该事件。
  claim(item: Notice, day: string, limit: number, now: number) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.settings().enabled || this.calls(day) >= limit) return false;
      const row = this.db.prepare(`UPDATE heartbeat_events SET state='checking',attempts=attempts+1,due_at=?
        WHERE id=? AND state IN ('pending','checking') AND due_at<=? AND attempts=?`)
        .run(now + 120_000, item.id, now, item.attempts);
      if (!row.changes) return false;
      this.db.prepare("INSERT INTO heartbeat_usage VALUES (?,1) ON CONFLICT(day) DO UPDATE SET calls=calls+1").run(day);
      this.db.exec("COMMIT");
      return true;
    } finally {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
    }
  }

  // 调查后的第二次判断同样占用一天的额度，多个进程也不能抢到最后一次名额。
  chargeReview(item: Notice, day: string, limit: number) {
    return this.db.prepare(`INSERT INTO heartbeat_usage(day,calls)
      SELECT ?,1 WHERE EXISTS(SELECT 1 FROM heartbeat_events WHERE id=? AND state='checking' AND attempts=?)
      AND (SELECT enabled FROM heartbeat_settings WHERE id=1)=1
      ON CONFLICT(day) DO UPDATE SET calls=calls+1 WHERE calls<?`)
      .run(day, item.id, item.attempts + 1, limit).changes === 1;
  }

  finish(item: Notice, state: "ready" | "quiet" | "failed" | "pending" | "denied",
    message?: string, decision?: string, delay = 0, assessment?: CalendarAssessment) {
    this.db.prepare(`UPDATE heartbeat_events SET state=?,message=?,decision=?,due_at=?,assessment=?
      WHERE id=? AND state='checking' AND attempts=?`).run(state, message ?? null, decision ?? null,
      Date.now() + delay, assessment ? JSON.stringify(assessment) : null, item.id, item.attempts + 1);
  }

  deliver(id: number, now: number, cooldownMs: number) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const gate = this.db.prepare(`UPDATE heartbeat_settings SET sent_at=?
        WHERE id=1 AND enabled=1 AND (sent_at IS NULL OR sent_at<=?)`).run(now, now - cooldownMs);
      if (!gate.changes) return;
      const item = this.db.prepare(`UPDATE heartbeat_events SET state='sent' WHERE id=? AND state='ready'
        AND (expires_at IS NULL OR expires_at>?) RETURNING *`)
        .get(id, now) as Notice | undefined;
      if (!item) return;
      this.notifications.record(item, now);
      this.db.exec("COMMIT");
      return item;
    } finally {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
    }
  }
}
