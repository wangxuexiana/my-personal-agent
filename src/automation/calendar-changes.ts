import { DateTime } from "luxon";
import { DEFAULT_ZONE } from "../tasks/schedules.ts";

export type Meeting = {
  title: string; start: string; end: string; recurrence: string; reply: string;
};

// key 是日历和会议的稳定标识，区别于每次修改都有的事件编号。
export type CalendarChange = {
  key: string; before?: Meeting; after?: Meeting; removed?: boolean;
};

export const calendarDefaults = {
  calendarDebounceMs: 60_000, calendarWindowMs: 180_000,
  urgentLeadMs: 30 * 60_000, urgentDebounceMs: 5_000, urgentWindowMs: 15_000,
};

export type CalendarPolicy = typeof calendarDefaults;
type Window = { before?: Meeting; since: number; count: number; urgentSince?: number };

export function describeChange({ before, after, removed }: CalendarChange) {
  if (!after && before) return "飞书日程「" + before.title + "」（" + before.start + "）" +
    (removed ? "已拒绝或不再参加" : "已取消");
  if (!after) return "新日程已撤销";
  return (before ? "飞书日程更新，原定 " + before.start + " 至 " + before.end : "飞书新增日程") +
    "，当前「" + after.title + "」" + after.start + " 至 " + after.end +
    (before && before.recurrence !== after.recurrence ? "，重复规则有变更" : "") +
    (before && before.reply !== after.reply ? "，参与状态有变更" : "");
}

function instant(time: string) {
  return DateTime.fromISO(time.replace(" ", "T"), { zone: DEFAULT_ZONE }).toMillis();
}

// 只合并还未送达的变化。已送达后下一次从新的状态重新比较。
export function mergeCalendarChange(change: CalendarChange, previous: string | null,
  now: number, policy: CalendarPolicy) {
  const window: Window = previous ? JSON.parse(previous) : { before: change.before, since: now, count: 0 };
  window.count++;
  const { before } = window;
  const { after } = change;
  const net = { ...change, before };
  const meeting = after ?? before;
  const unchanged = !before || !after ? !meeting :
    before.title === after.title && before.start === after.start && before.end === after.end &&
    before.recurrence === after.recurrence;
  // 重复会议的主记录可能从数年前开始，不能用首场结束时间判断整个系列已过期。
  const expires = meeting && !meeting.recurrence ? instant(meeting.end) : null;
  const quiet = unchanged || (expires !== null && expires <= now);
  const moved = !before || !after || before.start !== after.start || before.end !== after.end;
  const starts = [before, after].flatMap(m =>
    m && !m.recurrence && m.start.includes(" ") && instant(m.end) > now ? [instant(m.start)] : []);
  const urgentAt = moved && starts.length ? Math.min(...starts) - policy.urgentLeadMs : null;
  // 紧急变更保留短暂防抖，普通变更进入紧急区间时提前唤醒。
  if (urgentAt !== null && urgentAt <= now) window.urgentSince ??= now;
  else delete window.urgentSince;
  const deadline = Math.min(window.since + policy.calendarWindowMs,
    window.urgentSince === undefined ? Infinity : window.urgentSince + policy.urgentWindowMs);
  const due = Math.min(deadline, now + policy.calendarDebounceMs,
    urgentAt === null ? Infinity : Math.max(urgentAt, now + policy.urgentDebounceMs));
  return { content: describeChange(net), title: meeting?.title, window, due, urgentAt, expires, quiet };
}
