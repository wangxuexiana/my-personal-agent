import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Notice } from "./heartbeat-store.ts";
import type { CalendarAssessment } from "../automation/event-context.ts";

export type Delivery = {
  id: number; event_id: number | null; project: string; channel: "terminal" | "feishu";
  status: "pending" | "sending" | "retry" | "sent" | "failed" | "expired" | "cancelled";
  attempts: number; next_retry_at: number; created_at: number; sent_at: number | null;
  idempotency_key: string; message_id: string | null; error: string | null;
  owner: string | null; first_attempt: number | null;
};

const active = "status IN ('pending','retry','sending')";
const newer = `EXISTS (SELECT 1 FROM heartbeat_events e JOIN heartbeat_events n
  ON n.project=e.project AND n.calendar_key=e.calendar_key AND n.id>e.id
  WHERE e.id=notification_deliveries.event_id)`;

export class NotificationStore {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS notification_settings(project TEXT PRIMARY KEY, owner TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS notification_deliveries(
        id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL,
        event_id INTEGER REFERENCES heartbeat_events(id) ON DELETE CASCADE,
        channel TEXT NOT NULL, owner TEXT, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        idempotency_key TEXT NOT NULL UNIQUE, message_id TEXT, error TEXT,
        created_at INTEGER NOT NULL, next_retry_at INTEGER NOT NULL, first_attempt INTEGER, sent_at INTEGER,
        UNIQUE(event_id,channel)
      );
      CREATE INDEX IF NOT EXISTS notification_due ON notification_deliveries(project,status,next_retry_at);
    `);
  }

  owner(project: string) {
    return this.db.prepare("SELECT owner FROM notification_settings WHERE project=?").get(project)?.owner as string | undefined;
  }

  // 私聊引用已有提醒时，只取本项目、本账号真正发过的那一句。
  quoted(project: string, owner: string, messageId: string) {
    return this.db.prepare(`SELECT e.message FROM notification_deliveries d
      JOIN heartbeat_events e ON e.id=d.event_id WHERE d.project=? AND d.owner=?
      AND d.channel='feishu' AND d.message_id=? AND d.status='sent'`)
      .get(project, owner, messageId)?.message as string | undefined;
  }

  enable(project: string, owner: string) {
    this.db.prepare("INSERT OR IGNORE INTO notification_settings VALUES (?,?)").run(project, owner);
    if (this.owner(project) !== owner) throw new Error("绑定账号已变化，请先关闭旧绑定再开启。");
  }

  disable(project: string) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM notification_settings WHERE project=?").run(project);
      this.db.prepare(`UPDATE notification_deliveries SET status='cancelled',
        error=CASE WHEN attempts>0 THEN '已停止后续发送，先前请求是否送达请在飞书核对' ELSE '已关闭飞书通知' END
        WHERE project=? AND channel='feishu' AND ${active}`).run(project);
      this.db.exec("COMMIT");
    } finally {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
    }
  }

  // 与本地提醒共用 HeartbeatStore.deliver 的事务。只引用原消息，不复制模型的记忆和待办。
  record(item: Notice, now: number) {
    this.db.prepare(`INSERT INTO notification_deliveries
      (project,event_id,channel,status,attempts,idempotency_key,created_at,next_retry_at,sent_at)
      VALUES (?,?,'terminal','sent',1,?,?,?,?)`).run(item.project, item.id, randomUUID(), now, now, now);
    if (!item.calendar_key || item.decision !== "NOTIFY" || !item.message) return;
    const assessment: CalendarAssessment | null = item.assessment ? JSON.parse(item.assessment) : null;
    const urgent = item.urgent_at !== null && item.urgent_at <= now;
    if (!urgent && assessment?.importance !== "high") return;
    this.db.prepare(`INSERT INTO notification_deliveries
      (project,event_id,channel,owner,status,idempotency_key,created_at,next_retry_at)
      SELECT project,?,'feishu',owner,'pending',?,?,? FROM notification_settings WHERE project=?`)
      .run(item.id, randomUUID(), now, now, item.project);
  }

  hasWork(project: string) {
    return !!this.db.prepare(`SELECT 1 FROM notification_deliveries WHERE project=? AND ${active} LIMIT 1`).get(project);
  }

  // 已经在终端出现的旧改期不再参与聚合，但它的飞书重试也应被新变化取代。
  expire(project: string, now: number) {
    this.db.prepare(`UPDATE notification_deliveries SET status='expired',error='日程已结束或已更新'
      WHERE project=? AND ${active} AND (event_id IN
        (SELECT id FROM heartbeat_events WHERE project=? AND expires_at<=?) OR ${newer})`).run(project, project, now);
    // 网络超时后无法断言对方没收到。只在短窗口内复用同一个 uuid，长时间离线后交给本人核对。
    this.db.prepare(`UPDATE notification_deliveries SET status='failed',error='未确认送达，请在飞书核对'
      WHERE project=? AND ${active} AND next_retry_at<=? AND (attempts>=3 OR first_attempt<=?)`)
      .run(project, now, now - 240_000);
  }

  claim(project: string, now: number) {
    // 用一次条件更新领取。崩溃后等待 45 秒再接手，超过单次 CLI 调用时限。
    return this.db.prepare(`UPDATE notification_deliveries SET status='sending',attempts=attempts+1,
      first_attempt=coalesce(first_attempt,?),next_retry_at=? WHERE id=(
        SELECT id FROM notification_deliveries WHERE project=? AND channel='feishu' AND ${active}
        AND owner=(SELECT owner FROM notification_settings WHERE project=?)
        AND next_retry_at<=? AND attempts<3 AND (first_attempt IS NULL OR first_attempt>?)
        ORDER BY next_retry_at,id LIMIT 1) RETURNING *`)
      .get(now, now + 45_000, project, project, now, now - 240_000) as Delivery | undefined;
  }

  message(job: Delivery, now: number) {
    return this.db.prepare(`SELECT message FROM heartbeat_events WHERE id=?
      AND (expires_at IS NULL OR expires_at>?) AND EXISTS (
        SELECT 1 FROM notification_deliveries WHERE id=? AND attempts=? AND status='sending'
        AND owner=(SELECT owner FROM notification_settings WHERE project=?) AND NOT ${newer})`)
      .get(job.event_id, now, job.id, job.attempts, job.project)?.message as string | undefined;
  }

  finish(job: Delivery, status: "sent" | "retry" | "failed" | "expired", error?: string, next = 0, messageId?: string) {
    this.db.prepare(`UPDATE notification_deliveries SET status=?,error=?,next_retry_at=?,sent_at=?,message_id=?
      WHERE id=? AND status='sending' AND attempts=?`)
      .run(status, error ?? null, next, status === "sent" ? Date.now() : null, messageId ?? null, job.id, job.attempts);
  }

  // 本地命令只发送一次测试消息，不进入后台重试队列，也不影响心跳冷却。
  recordTest(project: string, key: string, messageId?: string, error?: string) {
    const now = Date.now();
    this.db.prepare(`INSERT INTO notification_deliveries
      (project,channel,status,attempts,idempotency_key,created_at,next_retry_at,sent_at,message_id,error)
      VALUES (?,'feishu',?,1,?,?,0,?,?,?)`).run(project, messageId ? "sent" : "failed", key, now,
        messageId ? now : null, messageId ?? null, error ?? null);
  }

  recent(project: string) {
    return this.db.prepare(`SELECT d.*,e.message,json_extract(e.assessment,'$.importance') AS importance,
      e.urgent_at<=d.created_at AS urgent FROM notification_deliveries d
      LEFT JOIN heartbeat_events e ON e.id=d.event_id WHERE d.project=? ORDER BY d.id DESC LIMIT 20`)
      .all(project) as (Delivery & { message: string | null; importance?: CalendarAssessment["importance"]; urgent: number | null })[];
  }
}
