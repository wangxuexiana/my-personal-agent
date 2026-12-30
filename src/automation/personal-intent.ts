import { DateTime } from "luxon";
import { DEFAULT_ZONE } from "../tasks/schedules.ts";

export type PersonalIntent =
  | { type: "add"; kind: "promise" | "reminder" | "waiting" | "weekly"; title: string;
      at?: number; day?: string; until?: number; owner?: string }
  | { type: "time"; clock: Clock }
  | { type: "received"; owner: string; subject: string }
  | { type: "done" | "progress"; subject: string }
  | { type: "stop"; subject: string }
  | { type: "delay"; subject: string; minutes: number }
  | { type: "brief"; period: "day" | "week" | "month" }
  | { type: "invalid"; reason: string };

export const localDate = (ms: number) => DateTime.fromMillis(ms, { zone: DEFAULT_ZONE });
const digits = "零一二三四五六七八九";
function number(text: string) {
  if (/^\d+$/.test(text)) return Number(text);
  const value = text.replace("两", "二");
  if (value.length === 1 && digits.includes(value)) return digits.indexOf(value);
  const parts = /^([一二三四五]?)十([一二三四五六七八九]?)$/.exec(value);
  if (!parts) return NaN;
  return (parts[1] ? digits.indexOf(parts[1]) : 1) * 10 + digits.indexOf(parts[2]);
}

type Clock = { hour: number; minute: number };
function clock(text: string): Clock | undefined {
  const m = /^(早上|上午|中午|下午|晚上|凌晨)?([零一二两三四五六七八九十\d]{1,3})(?:[点时](半|[零一二三四五六七八九十\d]{1,3}分?)?|[:：](\d{2}))$/.exec(text);
  if (!m) return;
  let hour = number(m[2]);
  const minute = m[3] === "半" ? 30 : number(m[4] || m[3]?.replace("分", "") || "0");
  if (m[1] && hour > 12) return;
  if (m[1] && ["下午","晚上","中午"].includes(m[1]) && hour < 12) hour += 12;
  if (m[1] === "凌晨" && hour === 12) hour = 0;
  if (hour >= 0 && hour < 24 && minute >= 0 && minute < 60) return { hour, minute };
}

function date(day: string, now: DateTime) {
  if (day.startsWith("周") || day.startsWith("下周")) {
    const weekday = "一二三四五六日".indexOf(day.at(-1)!.replace("天", "日")) + 1;
    return now.startOf("week").plus({ days: weekday - 1 + (day.startsWith("下") ? 7 : 0) });
  }
  return now.startOf("day").plus({ days: day === "后天" ? 2 : day === "明天" ? 1 : 0 });
}

const invalid = { type: "invalid", reason: "没有设置提醒。请给出将来的具体时间，例如「明天上午九点提醒我交材料」。" } as const;

// 只接管独立的用户交代。引用、问句、复合任务和常规定时工具请求继续走原聊天流程。
export function personalIntent(input: string, ms: number): PersonalIntent | undefined {
  const text = input.trim().replace(/[。！!]$/, "").trim();
  if (!text || text.length > 150 || /[\r\n“”「」"？?；;]|例如|假如|怎么|如何|帮我写|顺便|然后|再帮我|(?:吗|呢|么)$/.test(text)) return;
  const stop = /^取消([^，,。]+?)的提醒$/.exec(text)
    ?? /^(?:不要|别|不用)再?提醒我([^，,。]+?)了?$/.exec(text);
  if (stop && !text.includes("如果")) return { type: "stop", subject: stop[1] };
  const delay = /^([^，,。]+?)的提醒(?:晚|推迟|延后)([一二两三四五六七八九十\d]{1,3})(小时|分钟)$/.exec(text);
  if (delay) {
    const minutes = number(delay[2]) * (delay[3] === "小时" ? 60 : 1);
    if (minutes > 0) return { type: "delay", subject: delay[1], minutes };
  }
  if (/不要再?提醒|别再?提醒|不用再?提醒/.test(text)) return;
  if (/^(?:查看|生成|给我一份)?(?:今天|今日|本周|本月)的?(?:简报|回顾)$/.test(text))
    return { type: "brief", period: text.includes("周") ? "week" : text.includes("月") ? "month" : "day" };
  const now = localDate(ms);
  const time = clock(text);
  if (time) return { type: "time", clock: time };
  const received = /^(?:我)?(?:已(?:经)?)?收到(?:了)?([\p{Script=Han}a-zA-Z]{1,8})的([^，,。]+?)了?(?:[，,]\s*\d+(?:\.\d+)?\s*元)?$/u.exec(text);
  if (received) return { type: "received", owner: received[1], subject: received[2] };
  const finished = /^([^，,。]{2,40}?)(?:已经|已)?(?:交了|已提交|提交了|已交付|完成了|已完成)$/.exec(text);
  if (finished && !/没|未|还差|不确定|打算|准备|等到|等我/.test(text)) return { type: "done", subject: finished[1] };
  const progress = /^(.+?)里程碑完成了(.+)$/.exec(text);
  if (progress) return { type: "progress", subject: progress[1] };

  const wait = /^([\p{Script=Han}a-zA-Z]{1,8})答应(?:我)?(?:今天|明天)?(?:给我|给|提供|发来)?([^，,。]+)[，,]\s*(?:如果)?(明天|后天)(.*?)(?:如果)?还?(?:没|未)(?:有)?(?:收到|记录)(?:就)?问我一次$/u.exec(text);
  if (wait) {
    const at = wait[4] ? clock(wait[4]) : { hour: now.hour, minute: now.minute };
    if (!at) return invalid;
    return { type: "add", kind: "waiting", owner: wait[1], title: wait[2], at: date(wait[3], now).set(at).toMillis() };
  }

  if (text.includes("如果")) return;
  const weekly = /^(?:(?:我有一个)?([一二两三四五六七八九十\d]{1,2})个月的?(.+?)目标[，,]\s*)?每周([一二三四五六日天])(.+?)提醒我([^，,。]+)$/.exec(text);
  if (weekly) {
    const at = clock(weekly[4]);
    const months = weekly[1] ? number(weekly[1]) : undefined;
    if (!at || (months !== undefined && !(months > 0))) return invalid;
    let next = date("周" + weekly[3], now).set(at);
    if (next <= now) next = next.plus({ weeks: 1 });
    return { type: "add", kind: "weekly", title: (weekly[2] ?? "") + weekly[5],
      at: next.toMillis(), until: months ? now.plus({ months }).toMillis() : undefined };
  }

  if (/[，,。]/.test(text)) return;
  const reminder = /^(?:请|帮我)?(.*?)(?:请)?提醒我\s*(.+)$/.exec(text);
  if (reminder) {
    const [, when, title] = reminder;
    if (/(?:并|同时)(?:帮|给|把|发|将)/.test(title) || /每天|每月|每年|工作日/.test(when)) return;
    const relative = /^([零一二两三四五六七八九十\d]{1,4})(分钟|小时|秒)后$/.exec(when);
    if (relative) {
      const n = number(relative[1]);
      if (!(n > 0)) return invalid;
      const unit = relative[2] === "小时" ? 3600 : relative[2] === "分钟" ? 60 : 1;
      return { type: "add", kind: "reminder", title, at: ms + n * unit * 1000 };
    }
    const match = /^(今天|明天|后天|下?周[一二三四五六日天])?(.*)$/.exec(when);
    if (!match || (!match[1] && !clock(match[2]))) return;
    const day = date(match[1] ?? "", now);
    if (!match[2]) return { type: "add", kind: "reminder", title, day: day.toISODate()! };
    const at = clock(match[2]);
    if (!at || day.set(at) <= now) return invalid;
    return { type: "add", kind: "reminder", title, at: day.set(at).toMillis() };
  }
  if (/^(?:我(?:答应|承诺|负责|要交|会交)|[\p{Script=Han}a-zA-Z]{1,8}答应我).+/u.test(text)
    && !/帮我|请你|没答应|不答应|没承诺|不要记|别记|不用记|不要保存|不记录/.test(text)) {
    return { type: "add", kind: "promise", title: text };
  }
}
