import { createHash } from "node:crypto";
import { DateTime } from "luxon";
import type { EventSource } from "../../automation/sources/index.ts";
import { describeChange, type Meeting } from "../../automation/calendar-changes.ts";
import { DEFAULT_ZONE } from "../../tasks/schedules.ts";
import type { SyncStore } from "../../storage/sync-store.ts";
import type { AuthenticatedClient } from "../index.ts";
import { eventTime, type CalendarEvent } from "./calendar.ts";
import { ExpiredCalendarCursor, type CalendarQuery } from "./client.ts";

type Event = CalendarEvent & { event_id: string; recurrence?: string };
type Page = { items?: Event[]; has_more: boolean; page_token?: string; sync_token?: string };
type State = { token: string; anchor: string; entries: [string, Meeting][] };
type Emit = Parameters<EventSource["start"]>[0];
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

// 拉完所有页之后才能确认进度。分页标记只在这一轮使用。
async function fetchPages(client: AuthenticatedClient<CalendarQuery>, calendarId: string,
  anchor: string, signal: AbortSignal, token?: string) {
  const events = new Map<string, Event>();
  const seen = new Set<string>();
  let pageToken: string | undefined;
  while (true) {
    signal.throwIfAborted();
    const cursor = pageToken ? { page_token: pageToken } : token ? { sync_token: token } : { anchor_time: anchor };
    const page = await client.request({ type: "changes", calendarId,
      params: { page_size: 50, ...cursor } }, signal) as Page;
    if (typeof page?.has_more !== "boolean" || (page.items != null && !Array.isArray(page.items))) {
      throw new Error("飞书没有返回完整的同步结果。");
    }
    for (const event of page.items ?? []) {
      if (!event.event_id) throw new Error("日程缺少编号，保留原同步进度。");
      events.set(hash(event.event_id), event);
    }
    if (!page.has_more) {
      if (!page.sync_token) throw new Error("飞书未返回同步进度。");
      return { events, token: page.sync_token };
    }
    if (!page.page_token || seen.has(page.page_token)) throw new Error("飞书分页标记异常。");
    pageToken = page.page_token;
    seen.add(pageToken);
  }
}

export async function syncCalendar(store: SyncStore, project: string, calendarId: string,
  client: AuthenticatedClient<CalendarQuery>, signal: AbortSignal, emit: Emit) {
  const calendar = hash(calendarId);
  const scope = JSON.stringify(["feishu", project, calendar]);
  const saved = store.load(scope);
  const revision = saved?.revision ?? 0;
  const old: State | undefined = saved && JSON.parse(saved.state);
  const anchor = old?.anchor ?? String(DateTime.now().setZone(DEFAULT_ZONE).startOf("day").toUnixInteger());
  let mode = old ? "增量" : "初始化";
  let batch;
  try {
    batch = await fetchPages(client, calendarId, anchor, signal, old?.token);
  } catch (error) {
    if (!(error instanceof ExpiredCalendarCursor)) throw error;
    mode = "重新对账";
    batch = await fetchPages(client, calendarId, anchor, signal);
  }
  signal.throwIfAborted();

  const entries = new Map(old?.entries);
  // 兼容上一版快照，空重复规则曾保存为空字符串的摘要。
  const emptyRule = hash("");
  for (const item of entries.values()) if (item.recurrence === emptyRule) item.recurrence = "";
  const changes: Parameters<Emit>[0][] = [];
  const time = Date.now();
  for (const [id, event] of batch.events) {
    const before = entries.get(id);
    const cancelled = event.status === "cancelled";
    const removed = event.self_rsvp_status === "removed" || event.self_rsvp_status === "decline";
    let kind: string;
    if (cancelled || removed) {
      if (!before) continue;
      entries.delete(id);
      kind = cancelled ? "cancelled" : "removed";
    } else {
      const next = {
        title: event.summary?.trim().slice(0, 150) || "无标题日程",
        start: eventTime(event.start_time), end: eventTime(event.end_time),
        recurrence: event.recurrence ? hash(event.recurrence) : "", reply: event.self_rsvp_status ?? "",
      };
      if (JSON.stringify(next) === JSON.stringify(before)) continue;
      entries.set(id, next);
      kind = before ? "updated" : "created";
    }
    // 首次只建基准。未出现在列表里不代表取消，只有明确状态才生成取消事件。
    if (old) {
      const change = { key: calendar + ":" + id, before, after: entries.get(id), removed: removed && !cancelled };
      changes.push({ type: "calendar." + kind, id: change.key + ":" + (revision + 1),
        timestamp: time, content: describeChange(change), calendar: change });
    }
  }
  const state: State = { token: batch.token, anchor, entries: [...entries] };
  store.commit(scope, revision, state, () => {
    for (const event of changes) {
      if (emit(event) === false) throw new Error("事件未写入，本次同步进度已回滚。");
    }
  });
  return { mode, fetched: batch.events.size, changes: changes.length };
}
