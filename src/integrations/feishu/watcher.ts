import type { EventSource } from "../../automation/sources/index.ts";
import type { SyncStore } from "../../storage/sync-store.ts";
import { primaryCalendar } from "./calendar.ts";
import { createFeishuUserClient } from "./client.ts";
import { connectCalendar } from "./push.ts";
import { syncCalendar } from "./sync.ts";

export function createCalendarWatcher(store: SyncStore, project: string, enabled: () => boolean,
  { client = createFeishuUserClient(), connect = connectCalendar, interval = 300_000 } = {}) {
  const life = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let emit: Parameters<EventSource["start"]>[0];
  let fail: (error: Error) => void;
  let pending: Promise<void> | undefined;
  let again = false;
  let calendarId: string | undefined;
  let last = "等待首次同步", push = "未连接";

  function status(message: string) {
    if (!life.signal.aborted) push = message;
  }

  async function run() {
    do {
      again = false;
      if (life.signal.aborted) return;
      if (!enabled()) { last = "主动提醒已关闭，暂停同步"; return; }
      const signal = AbortSignal.any([life.signal, AbortSignal.timeout(90_000)]);
      try {
        const id = await primaryCalendar(client, signal);
        signal.throwIfAborted();
        if (calendarId && calendarId !== id) {
          last = "主日历已变化，已停止。请核对账号后重新开启。";
          fail(new Error(last));
          return;
        }
        if (!calendarId) {
          calendarId = id;
          void connect(id, life.signal, () => { void check(); }, status)
            .catch(() => status("长连接不可用，仅定时同步"));
        }
        const result = await syncCalendar(store, project, id, client, signal, event =>
          enabled() && emit(event) !== false);
        last = result.mode + "完成，读取 " + result.fetched + " 条，记录 " + result.changes + " 项变化";
      } catch (error) {
        if (life.signal.aborted) return;
        last = "同步失败，已保留进度。下次检查将重试。" +
          (signal.aborted ? "请求超时。" : error instanceof Error ? error.message : "");
        console.error("[飞书日历]", last);
      }
    } while (again);
  }

  // 定时、手动检查、推送及重连共用同一入口。同步期间的多次唤醒只补查一轮。
  function check() {
    if (pending) { again = true; return pending; }
    pending = run().finally(() => { pending = undefined; });
    return pending;
  }

  function stop() {
    clearInterval(timer);
    life.abort();
  }

  return {
    name: "feishu:calendar", description: "个人主日历",
    start(send: typeof emit, onFail: typeof fail) {
      emit = send;
      fail = onFail;
      timer = setInterval(() => { void check(); }, interval);
      timer.unref();
      void check();
    },
    stop, check, idle: () => pending ?? Promise.resolve(),
    get active() { return !!timer && !life.signal.aborted; },
    status: () => [last, push].join(" · "),
  } satisfies EventSource & Record<string, unknown>;
}
