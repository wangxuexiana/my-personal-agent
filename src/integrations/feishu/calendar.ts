import { DateTime } from "luxon";
import { DEFAULT_ZONE } from "../../tasks/schedules.ts";
import type { AuthenticatedClient } from "../index.ts";
import type { CalendarQuery } from "./client.ts";

type EventTime = { date?: string; timestamp?: string };
export type CalendarEvent = {
  summary?: string; status?: string; self_rsvp_status?: string;
  start_time?: EventTime; end_time?: EventTime;
};

export function eventTime(value?: EventTime) {
  // 全天事件使用日期，保留飞书给出的结束日期，不将其换算成北京时间。
  if (value?.date && /^\d{4}-\d{2}-\d{2}$/.test(value.date)) return value.date;
  if (value?.timestamp && /^\d+$/.test(value.timestamp)) {
    const time = DateTime.fromSeconds(Number(value.timestamp), { zone: DEFAULT_ZONE });
    if (time.isValid) return time.toFormat("yyyy-MM-dd HH:mm");
  }
  throw new Error("飞书日程时间格式异常，无法完整展示。");
}

export async function primaryCalendar(client: AuthenticatedClient<CalendarQuery>, signal: AbortSignal) {
  const primary = await client.request({ type: "primary" }, signal) as
    { calendars?: { calendar?: { calendar_id?: string } }[] };
  const calendarId = primary?.calendars?.[0]?.calendar?.calendar_id;
  if (!calendarId || typeof calendarId !== "string") throw new Error("未能获取当前飞书用户的主日历。");
  return calendarId;
}

export async function todayAgenda(client: AuthenticatedClient<CalendarQuery>, signal: AbortSignal,
  now = Date.now()) {
  const today = DateTime.fromMillis(now, { zone: DEFAULT_ZONE }).startOf("day");
  const calendarId = await primaryCalendar(client, signal);
  signal.throwIfAborted();
  const result = await client.request({
    type: "instances", calendarId, start: today.toUnixInteger(),
    end: today.plus({ days: 1 }).toUnixInteger() - 1,
  }, signal) as { items?: CalendarEvent[] };
  // instance_view 没有日程时，飞书也可能返回成功的 data: {}。
  if (result && typeof result === "object" && !Array.isArray(result) && Object.keys(result).length === 0) {
    result.items = [];
  }
  if (!Array.isArray(result?.items)) throw new Error("飞书返回的日程列表格式异常。");

  // 在交给 Pi 之前筛选，参会人、正文、地点、链接和账号 ID 不进入工具结果或会话记录。
  const events = result.items
    .filter(e => e.status !== "cancelled" && e.self_rsvp_status !== "decline" && e.self_rsvp_status !== "removed")
    .map(e => ({
      title: typeof e.summary === "string" && e.summary.trim() ? e.summary.trim() : "无标题日程",
      start: eventTime(e.start_time), end: eventTime(e.end_time),
    }))
    .sort((a, b) => a.start.localeCompare(b.start));
  return { date: today.toISODate(), timezone: DEFAULT_ZONE, events };
}
