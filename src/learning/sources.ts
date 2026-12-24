import { readFile } from "node:fs/promises";
import { userText } from "../context/message-text.ts";
import type { SessionManager } from "../storage/session-manager.ts";
import { BATCH_SIZE } from "../memory/memory-worker.ts";
import { checkEvent, type LearningEvent, type LearningSource } from "./learner.ts";
import { day, digest } from "./identity.ts";

export function chatHistory(sessions: SessionManager, project: string, days: number): LearningSource {
  const since = Date.now() - days * day;
  return {
    name:"agent", account:"local", scope:project, eventKey:id => id,
    async read() {
      // 以消息外键而非最大编号作为进度，扩大时间窗口后仍能找到较早的对话。
      const rows = sessions.learning.history(project, since, BATCH_SIZE + 1);
      const events = rows.slice(0, BATCH_SIZE).map(row => ({
        id:String(row.id), timestamp:Number(row.created_at), actor:"self" as const,
        type:"message" as const, content:userText(JSON.parse(String(row.message_json))),
      }));
      return { events, more:rows.length > BATCH_SIZE, cursor:"" };
    },
  };
}

export function inboxHistory(sessions: SessionManager, project: string, days: number): LearningSource {
  const since = Date.now() - days * day;
  return {
    name:"feishu", account:"local-inbox", scope:project, eventKey:id => id,
    async read() {
      const rows = sessions.learning.inbox(project, since, BATCH_SIZE + 1);
      const events = rows.slice(0, BATCH_SIZE).map(row => ({
        id:String(row.event_key), timestamp:Number(row.created_at), actor:"self" as const,
        type:"message" as const, content:String(row.prompt),
      }));
      return { events, more:rows.length > BATCH_SIZE, cursor:"" };
    },
  };
}

// 对尚无直连 API 的软件，允许用户把授权导出内容整理成统一 JSONL 再手动导入。
export async function importFile(name: string, path: string): Promise<LearningSource> {
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name) || ["agent","feishu"].includes(name)) {
    throw new Error("请使用小写来源名，例如 wechat 或 douyin。agent 和 feishu 为内置来源。");
  }
  const text = await readFile(path, "utf8");
  const events: LearningEvent[] = [];
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      checkEvent(e);
      events.push(e);
    } catch {
      throw new Error(`第 ${i+1} 行格式无效。每行应为一个 JSON 对象，时间使用毫秒。`);
    }
  }
  return {
    name, account:"import", scope:digest(text),
    async read(cursor) {
      const offset = Number(cursor ?? 0);
      const next = offset + BATCH_SIZE;
      return { events:events.slice(offset, next), cursor:String(Math.min(next, events.length)), more:next < events.length };
    },
  };
}
