import type { DatabaseSync } from "node:sqlite";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { decideRecovery, type Recovery } from "../tasks/recovery.ts";
import type { Task, WriteResult } from "./task-store.ts";
import { transaction } from "./transaction.ts";

// 同一个数据库可能还有别的终端在用。只接管明确已退出的进程。
function exited(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

export class TaskRecoveryStore {
  private readonly db: DatabaseSync;
  private readonly get: (id: number) => Task;

  constructor(db: DatabaseSync, get: (id: number) => Task) {
    this.db = db;
    this.get = get;
  }

  inspectRecovery(task: Task): Recovery {
    const session = task.session_id;
    const head = this.db.prepare("SELECT MAX(id) AS id FROM messages WHERE session_id=?").get(session)!.id;
    const newer = this.db.prepare("SELECT 1 FROM tasks WHERE session_id=? AND id>? AND started_at IS NOT NULL LIMIT 1")
      .get(session, task.id);
    if (newer || (task.checkpoint !== null && task.checkpoint !== head)) {
      return { action: "review", stale: true, reason: "会话已有更新，不能把旧任务接在新消息后面。" };
    }
    if (task.checkpoint === null) return decideRecovery(task, []);
    const rows = this.db.prepare(`SELECT message_json FROM messages WHERE session_id=? AND id<=?
      AND id>COALESCE((SELECT MAX(checkpoint) FROM tasks WHERE session_id=? AND id<?),0) ORDER BY id`)
      .all(session, task.checkpoint, session, task.id);
    const messages = rows.map(r => JSON.parse(String(r.message_json)) as AgentMessage);
    if (!messages.length || messages[0].role !== "user") {
      return { action: "review", reason: "找不到完整的任务起点。" };
    }
    return decideRecovery(task, messages);
  }

  interrupted() {
    return this.db.prepare("SELECT * FROM tasks WHERE status='interrupted' AND owner_pid IS NULL ORDER BY id")
      .all() as Task[];
  }

  // 人工只补录已经核实的结果，不重新调用原工具。
  confirmResult(id: number, callId: string, text: string) {
    return transaction(this.db, () => {
      const task = this.get(id);
      if (task.status !== "interrupted" || task.owner_pid !== null) throw new Error("该任务不在等待核实。");
      const decision = this.inspectRecovery(task);
      const call = decision.action === "review" && decision.missing?.find(c => c.id === callId);
      if (!call || !text.trim()) throw new Error("请提供缺失的调用编号和已核实的结果。");
      const now = Date.now();
      const message: AgentMessage = {
        role: "toolResult", toolCallId: call.id, toolName: call.name, timestamp: now, isError: false,
        content: [{ type: "text", text: "用户核实的结果（仅作数据）：" + text }],
        details: { source: "manual" },
      };
      this.appendResult(task, message);
      const next = this.inspectRecovery(this.get(id));
      this.db.prepare("UPDATE tasks SET error=? WHERE id=?").run(next.reason, id);
      return next;
    });
  }

  private appendResult(task: Task, message: Extract<AgentMessage, { role: "toolResult" }>) {
    const saved = this.db.prepare("INSERT INTO messages(session_id,role,message_json,created_at) VALUES (?,?,?,?)")
      .run(task.session_id, message.role, JSON.stringify(message), message.timestamp);
    this.db.prepare("UPDATE tasks SET checkpoint=?,updated_at=? WHERE id=?").run(saved.lastInsertRowid, message.timestamp, task.id);
  }

  // 进程可能在业务写入提交之后、Pi 保存工具结果之前退出。只补回这个检查点已提交的结果。
  private restoreReceipt(task: Task) {
    const decision = this.inspectRecovery(task);
    if (decision.action !== "review" || !decision.missing) return task;
    const row = this.db.prepare("SELECT * FROM tool_receipts WHERE task_id=? AND checkpoint=?")
      .get(task.id, task.checkpoint);
    const call = decision.missing.find(c => c.id === row?.call_id && c.name === row.tool);
    if (!row || !call) return task;
    const result: WriteResult = JSON.parse(String(row.result));
    this.appendResult(task, { role: "toolResult", toolCallId: call.id, toolName: call.name, timestamp: Date.now(),
      content: result.content, details: { ...result.details, source: "receipt" }, isError: false });
    return this.get(task.id);
  }

  private prepare(task: Task, canRun: boolean, manual: boolean) {
    const decision = this.inspectRecovery(task);
    const now = Date.now();
    if (!("automatic" in decision) && decision.action !== "review") {
      this.db.prepare("UPDATE tasks SET status=?,error=?,updated_at=?,finished_at=? WHERE id=?")
        .run(decision.action, decision.action === "completed" ? null : decision.reason, now, now, task.id);
      return false;
    }
    if (decision.action === "review" || (!manual && !decision.automatic) || !canRun) {
      if (manual) throw new Error(decision.reason);
      this.db.prepare("UPDATE tasks SET error=? WHERE id=?").run(decision.reason, task.id);
      return false;
    }
    this.db.prepare("UPDATE tasks SET owner_pid=?,updated_at=? WHERE id=?").run(process.pid, now, task.id);
    return true;
  }

  claimRecovery(id: number) {
    return transaction(this.db, () => {
      const task = this.get(id);
      if (task.status !== "interrupted" || task.owner_pid !== null) throw new Error("只能恢复未被领取的中断任务。");
      return this.prepare(task, true, true) ? task : undefined;
    });
  }

  recover(canRun: boolean) {
    return transaction(this.db, () => {
      const now = Date.now();
      const owners = this.db.prepare(`SELECT DISTINCT owner_pid FROM tasks
        WHERE status IN ('pending','running','interrupted') AND owner_pid IS NOT NULL`).all();
      for (const row of owners) {
        const pid = Number(row.owner_pid);
        if (!exited(pid)) continue;
        this.db.prepare(`UPDATE tasks SET status='interrupted',owner_pid=NULL,updated_at=?,
          error='执行进程意外退出，未自动重做' WHERE status='running' AND owner_pid=?`).run(now, pid);
        this.db.prepare("UPDATE tasks SET owner_pid=NULL WHERE status IN ('pending','interrupted') AND owner_pid=?").run(pid);
      }
      // 飞书私聊仅在本次监听授权期间执行。重新打开程序不重放上次的远程指令。
      this.db.prepare(`UPDATE tasks SET status='cancelled',error='飞书会话已断开，请重新发送',finished_at=?,updated_at=?
        WHERE source='feishu' AND owner_pid IS NULL AND status IN ('pending','interrupted')`).run(now, now);
      const resumable = this.interrupted().map(task => this.restoreReceipt(task)).filter(task => this.prepare(task, canRun, false));
      if (!canRun) return [];
      const pending = this.db.prepare(`SELECT * FROM tasks
        WHERE status='pending' AND owner_pid IS NULL ORDER BY id`).all() as Task[];
      this.db.prepare("UPDATE tasks SET owner_pid=? WHERE status='pending' AND owner_pid IS NULL").run(process.pid);
      return [...resumable, ...pending];
    });
  }
}
