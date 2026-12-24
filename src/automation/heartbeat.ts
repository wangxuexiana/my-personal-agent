import { calendarAssessment, decisionInput, parseDecision, type DecisionInput } from "./decision-engine.ts";
import { calendarContext, type EventContext } from "./event-context.ts";
import type { grantFolder } from "./investigation.ts";
import type { Notice } from "../storage/heartbeat-store.ts";
import { DateTime } from "luxon";
import { DEFAULT_ZONE, localTime } from "../tasks/schedules.ts";
import type { SessionManager } from "../storage/session-manager.ts";
import type { TaskScheduler } from "../tasks/task-scheduler.ts";
import type { PaperRule } from "./standing-instructions.ts";
import { calendarDefaults, type CalendarChange } from "./calendar-changes.ts";
export { decideHeartbeat } from "./decision-engine.ts";

const hour = 3_600_000;
const defaults = {
  ...calendarDefaults,
  intervalMs: hour / 2, followUpMs: 12 * hour, cooldownMs: 2 * hour,
  quietStart: 23, quietEnd: 8, dailyLimit: 6,
};
export type HeartbeatOptions = Partial<typeof defaults> & {
  decide?: (input: DecisionInput, signal: AbortSignal) => Promise<unknown>;
};

export function createHeartbeat(sessions: SessionManager, scheduler: TaskScheduler,
  current: () => { id: number; project: string; busy: boolean },
  notify: (item: Notice) => void, options: HeartbeatOptions = {},
  folder?: () => ReturnType<typeof grantFolder> | undefined, instruction?: () => PaperRule | undefined) {
  const { decide, ...overrides } = options;
  const config = { ...defaults, ...overrides };
  const store = sessions.heartbeat;
  let stopped = false;
  let active: AbortController | undefined;
  let calendarGrant: AbortController | undefined;
  function setCalendarContext(enabled: boolean) {
    if (enabled) calendarGrant ??= new AbortController();
    else {
      calendarGrant?.abort();
      calendarGrant = undefined;
    }
  }
  let wake: NodeJS.Timeout | undefined;
  let checkQueued = false;

  function quietUntil(now: number) {
    const time = DateTime.fromMillis(now, { zone: DEFAULT_ZONE });
    const { quietStart: start, quietEnd: end } = config;
    const quiet = start > end ? time.hour >= start || time.hour < end : time.hour >= start && time.hour < end;
    if (!quiet) return 0;
    return time.startOf("day").plus({ days: time.hour >= end ? 1 : 0, hours: end }).toMillis();
  }

  function allowed(now: number, bypassCooldown = false) {
    if (stopped || !decide || current().busy) return false;
    const { enabled, sent_at } = store.settings();
    if (!enabled || (!bypassCooldown && sent_at !== null && now - sent_at < config.cooldownMs)) return false;
    return !quietUntil(now);
  }

  function schedule(now: number) {
    const sent = store.settings().sent_at;
    const cooledAt = sent === null ? 0 : sent + config.cooldownMs;
    const budget = store.calls(localTime(now).slice(0, 10)) < config.dailyLimit;
    return { cooledAt, budget };
  }

  function next(now: number) {
    if (!allowed(now, true)) return;
    const { cooledAt, budget } = schedule(now);
    return store.next(current().project, now, now < cooledAt, budget);
  }

  // 只为当前项目最近的一条日历任务设闹钟，不靠半小时一次的常规心跳碰运气。
  function armCalendar() {
    clearTimeout(wake);
    const now = Date.now();
    if (stopped || !decide || current().busy || !store.settings().enabled) return;
    const { cooledAt, budget } = schedule(now);
    const at = store.calendarWake(current().project, cooledAt, budget);
    if (at === undefined) return;
    const delay = Math.max(at, quietUntil(now)) - now;
    if (delay > config.intervalMs) return;
    wake = setTimeout(check, Math.max(1, delay));
    wake.unref();
  }

  // 排队期间可能已经开始聊天或切换了项目，真正轮到时再检查一遍。
  async function run() {
    let now = Date.now();
    const item = next(now);
    if (!item) return;
    if (item.state !== "ready") {
      const permission = item.calendar_key ? calendarGrant?.signal : undefined;
      let context: EventContext | undefined;
      if (permission) {
        // 本地检索不占判断额度。等待期间可能发生撤权、改期或另一终端领取。
        try {
          context = await calendarContext(sessions, item, permission);
        } catch {
          if (permission.aborted) return;
          console.error("[日历] 无法读取关联信息，本次只判断日程。");
        }
        now = Date.now();
        if (permission.aborted || next(now)?.id !== item.id) return;
      }
      const time = localTime(now);
      if (!decide || !store.claim(item, time.slice(0, 10), config.dailyLimit, now)) return;
      const cancel = new AbortController();
      active = cancel;
      const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(45_000), ...(permission ? [permission] : [])]);
      const grant = folder?.();
      const enough = () => store.calls(localTime(Date.now()).slice(0, 10)) < config.dailyLimit;
      const canRead = () => !!grant && grant === folder?.() && grant.matches(item.file_ref)
        && current().project === item.project && allowed(Date.now()) && enough();
      let action = "";
      try {
        const readable = !item.calendar_key && canRead();
        const rule = readable ? instruction?.() : undefined;
        const input = decisionInput(sessions, item, readable, now, rule?.topic, context);
        const reply = await decide(input, signal);
        signal.throwIfAborted();
        let result = parseDecision(reply);
        const assessment = calendarAssessment(input, reply);
        action = result.action;
        if (!input.actions.includes(action)) {
          const reason = action === "ACT" ? "未授权写入。请用 /rules 核对主题和目录，确认后再启用 L3。" : undefined;
          return store.finish(item, "denied", reason, action);
        }
        if (result.action === "DEFER") {
          const delay = result.minutes * 60_000;
          const untilUrgent = item.urgent_at === null ? delay : Math.max(0, item.urgent_at - Date.now());
          return store.finish(item, "pending", undefined, action, Math.min(delay, untilUrgent), assessment);
        }
        if (result.action === "INVESTIGATE") {
          if (!grant || !canRead()) return store.finish(item, "denied", undefined, action);
          const excerpt = await grant.preview(item.file_ref!);
          signal.throwIfAborted();
          const reviewTime = localTime(Date.now());
          if (!canRead() || !store.chargeReview(item, reviewTime.slice(0, 10), config.dailyLimit)) {
            return store.finish(item, "denied", undefined, action);
          }
          // 只有拿到了原文节选且长期指令仍然有效，才允许模型提出 ACT。
          const actions = ["IGNORE", "NOTIFY"];
          if (rule && rule === instruction?.() && sessions.instructions.remaining(rule) > 0) actions.push("ACT");
          result = parseDecision(await decide({ ...input, now: reviewTime, excerpt, actions }, signal));
          signal.throwIfAborted();
          action += " → " + result.action;
          if (grant !== folder?.()) return store.finish(item, "denied", undefined, action);
          if (result.action === "ACT") {
            const note = result.note;
            if (!rule || !note || !actions.includes("ACT")) {
              const reason = !rule ? "未授权写入，请先用 /rules 确认长期指令。" :
                !note ? "笔记格式不符合要求。" : "指令已变更或今日执行次数已用完。";
              return store.finish(item, "denied", reason, action);
            }
            // 独立的低优先级后台任务。与心跳共用队列，即使后台只有一个位置也不互相等待。
            scheduler.submit("heartbeat", "low", async () => {
              try {
                const valid = !stopped && grant === folder?.() && rule === instruction?.() && current().project === item.project;
                const message = valid && sessions.instructions.execute(rule, grant, item, note);
                if (!message) return store.finish(item, "denied", undefined, action);
                store.finish(item, "ready", message, action);
              } catch {
                store.finish(item, "failed", "执行前检查失败，请查看长期指令和目录。", action);
                return;
              }
              deliver(item);
            });
            return;
          }
        }
        if (result.action === "IGNORE") return store.finish(item, "quiet", undefined, action, 0, assessment);
        if (result.action !== "NOTIFY") return store.finish(item, "denied", undefined, action);
        store.finish(item, "ready", result.message, action, 0, assessment);
      } catch {
        store.finish(item, cancel.signal.aborted || permission?.aborted ? "pending" : "failed", undefined, action || undefined);
        return;
      } finally {
        active = undefined;
      }
    }
    deliver(item);
  }

  function deliver(item: Notice) {
    // 模型回答时可能已经到了免打扰时间。保留结果，下次只展示，不再花一次额度。
    const sentAt = Date.now();
    if (item.expires_at !== null && item.expires_at <= sentAt) return store.expire(item.project, sentAt);
    const urgent = item.urgent_at !== null && item.urgent_at <= sentAt;
    if (!allowed(sentAt, urgent) || current().project !== item.project) return;
    const sent = store.deliver(item.id, sentAt, urgent ? 0 : config.cooldownMs);
    if (sent) notify(sent);
  }

  function check() {
    try {
      if (stopped) return;
      clearTimeout(wake);
      const now = Date.now();
      store.expire(current().project, now);
      const item = next(now);
      if (!item) return armCalendar();
      const priority = item.urgent_at !== null && item.urgent_at <= now ? "normal" : "low";
      if (!scheduler.inspect("heartbeat").waiting) {
        scheduler.submit("heartbeat", priority, async () => {
          try { await run(); }
          finally { armCalendar(); }
        });
      }
    } catch (error) {
      console.error("[心跳] 本轮检查失败。", error);
    }
  }

  const timer = decide && setInterval(check, config.intervalMs);
  timer?.unref();
  if (decide) queueMicrotask(check);

  return {
    config, check, quietUntil,
    setCalendarContext,
    calendarContextEnabled: () => !!calendarGrant,
    waitForIdle: () => scheduler.waitForIdle("heartbeat"),
    enable(enabled: boolean) {
      if (stopped) return;
      store.enable(enabled);
      if (enabled) check();
      else { setCalendarContext(false); clearTimeout(wake); active?.abort(); }
    },
    signal(key: string, content: string, timestamp = Date.now(), fileRef?: string, calendar?: CalendarChange) {
      if (stopped || !store.settings().enabled) throw new Error("主动提醒已关闭。");
      const added = calendar ? store.addCalendar(current().id, key, calendar, timestamp, config)
        : store.add(current().id, "event", key, content, 0, timestamp, fileRef);
      // 增量同步会把事件和进度一起提交。等写事务结束后再调度模型判断。
      if (added) {
        if (!store.writing) check();
        else if (!checkQueued) {
          checkQueued = true;
          queueMicrotask(() => { checkQueued = false; check(); });
        }
      }
      return added;
    },
    track(id: number) {
      if (stopped || !decide) return;
      try {
        if (!store.settings().enabled) return;
        const task = sessions.tasks.get(id);
        if (store.track(task, sessions.tasks.getTodos(id), config.followUpMs)) check();
      } catch (error) {
        console.error("[心跳] 记录线索失败。", error);
      }
    },
    stop() {
      stopped = true;
      setCalendarContext(false);
      clearTimeout(wake);
      clearInterval(timer);
      active?.abort();
    },
  };
}
