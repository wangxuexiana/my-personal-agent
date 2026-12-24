import { randomUUID } from "node:crypto";
import { DeliveryError, type NotificationChannel } from "./index.ts";
import type { NotificationStore, Delivery } from "../storage/notification-store.ts";

const testText = "Personal Agent 飞书通知测试。收到这条消息说明机器人可以向你发送私信。";

function failure(error: unknown) {
  if (error instanceof DeliveryError) return error;
  if (error instanceof Error && error.name === "TimeoutError") return new DeliveryError("飞书请求超时。", 0);
  return new DeliveryError("飞书未确认发送，请核对登录状态和消息记录。");
}

export function createNotificationManager(store: NotificationStore, channel: NotificationChannel | undefined,
  current: () => string, allowed: () => boolean) {
  let stopped = false;
  let active: AbortController | undefined;
  let running: Promise<void> | undefined;

  function requireChannel() {
    if (!channel || stopped) throw new Error("请用 npm run start:feishu 启动。");
    return channel;
  }

  async function enable() {
    const project = current();
    const self = await requireChannel().self(AbortSignal.timeout(10_000));
    if (stopped || project !== current()) return;
    store.enable(project, self.fingerprint);
    check();
  }

  async function test() {
    const project = current(), key = randomUUID();
    const api = requireChannel();
    const signal = AbortSignal.timeout(20_000);
    try {
      const self = await api.self(signal);
      const bound = store.owner(project);
      if (bound && bound !== self.fingerprint) throw new DeliveryError("当前登录账号与通知绑定不符。");
      if (stopped || current() !== project) return;
      const id = await self.send(testText, key, signal);
      store.recordTest(project, key, id);
      return id;
    } catch (error) {
      const problem = failure(error);
      store.recordTest(project, key, undefined, problem.message);
      throw problem;
    }
  }

  async function send(job: Delivery, cancel: AbortSignal) {
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(20_000)]);
    try {
      const self = await requireChannel().self(signal);
      signal.throwIfAborted();
      if (self.fingerprint !== job.owner) throw new DeliveryError("应用或登录账号已变化，已拦截发送。");
      // 身份查询期间可能切换项目、关闭通知、进入免打扰或收到改期，发送前再检查。
      if (job.project !== current() || !allowed()) {
        return store.finish(job, "retry", "等待允许发送", Date.now() + 5_000);
      }
      const message = store.message(job, Date.now());
      if (!message) return store.finish(job, "expired", "日程已更新或不再有效");
      const id = await self.send(message, job.idempotency_key, signal);
      store.finish(job, "sent", undefined, 0, id);
    } catch (error) {
      const problem = cancel.aborted ? new DeliveryError("发送中断，等待恢复", 0) : failure(error);
      if (problem.retryAfter !== undefined && job.attempts < 3) {
        const delay = Math.max(problem.retryAfter, job.attempts === 1 ? 15_000 : 60_000);
        if (Date.now() + delay < job.first_attempt! + 240_000) {
          return store.finish(job, "retry", problem.message, Date.now() + delay);
        }
      }
      store.finish(job, "failed", problem.message);
    }
  }

  async function drain() {
    while (!stopped && channel && allowed()) {
      const project = current();
      if (!store.hasWork(project) || !store.owner(project)) return;
      store.expire(project, Date.now());
      const job = store.claim(project, Date.now());
      if (!job) return;
      active = new AbortController();
      await send(job, active.signal);
      active = undefined;
    }
  }

  function check() {
    if (stopped || !channel || running) return;
    running = drain().catch(() => console.error("[通知] 无法处理本地队列，请查看 /notifications。"))
      .finally(() => { running = undefined; });
  }

  // 新提醒立即唤醒；轮询只查本地库，负责重试和进程重启后的恢复。
  const timer = channel && setInterval(check, 5_000);
  timer?.unref();
  if (channel) queueMicrotask(check);
  return {
    enable, test, check,
    enabled: () => !!store.owner(current()),
    recent: () => store.recent(current()),
    disable() {
      store.disable(current());
      active?.abort();
    },
    pause() { active?.abort(); },
    waitForIdle: () => running ?? Promise.resolve(),
    stop() {
      stopped = true;
      clearInterval(timer);
      active?.abort();
      return running;
    },
  };
}
