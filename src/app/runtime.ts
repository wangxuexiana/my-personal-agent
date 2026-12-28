import { automatic } from "../learning/worker-control.ts";
import { TaskScheduler } from "../tasks/task-scheduler.ts";
import { closeEmbeddings } from "../memory/embedding-client.ts";
import { BATCH_SIZE, createMemoryWorker, IDLE_MS } from "../memory/memory-worker.ts";
import { SessionManager } from "../storage/session-manager.ts";
import { createFeishuInbox, listenFeishu } from "../integrations/feishu/inbox.ts";
import { registerChatTools } from "./chat-tools.ts";
import { createAutomation } from "./automation.ts";
import { createReviewMode } from "./review-mode.ts";
import { createSessionFactory } from "./session-factory.ts";
import { createTaskQueue } from "./task-queue.ts";
import { createTaskRunner } from "./task-runner.ts";
import { startScheduleLoop } from "./schedule-loop.ts";
import type { RuntimeEvent, RuntimeInput, RuntimeOptions } from "./contracts.ts";

export type { RuntimeInput, RuntimeOptions } from "./contracts.ts";
export type Runtime = ReturnType<typeof createRuntime>;

function userMessage(text: string) {
  return { role: "user" as const, content: [{ type: "text" as const, text }], timestamp: Date.now() };
}

// 一个前台聊天会话，多个相互独立的后台会话。
export function createRuntime(database: string, options: RuntimeOptions = {}) {
  const { chatTools, startSources } = registerChatTools(options.integrations ?? [], database, options.workspace);
  const scheduler = new TaskScheduler(options.backgroundConcurrency);
  const sessions = new SessionManager(database);
  const review = createReviewMode(sessions.sync);
  // 桌面开关接管后，同一数据库的终端和桌面都不再另外发起旧版 DeepSeek 请求。
  const legacyMemory = () => !automatic(sessions)?.managed;
  const worker = options.backgroundMemory ? createMemoryWorker(sessions, undefined, undefined, legacyMemory) : undefined;
  const listeners = new Set<(event: RuntimeEvent) => void>();
  let stopping = false;
  let closing: Promise<void> | undefined;

  function emit(event: RuntimeEvent) {
    for (const listener of listeners) listener(event);
  }

  function checkMemory() {
    if (!worker || closing || scheduler.inspect("memory").busy || !legacyMemory()) return;
    // 没有待分析的消息时，不占用后台名额。
    if (sessions.nextBatch(Date.now(), BATCH_SIZE, IDLE_MS)) scheduler.submit("memory", "low", worker.wake);
  }

  const factory = createSessionFactory(sessions, options, chatTools, emit, checkMemory);
  const { openSession } = factory;
  let current = openSession(sessions.currentId());
  const automation = createAutomation(sessions, scheduler, options, () => current, emit, requireOpen, () => stopping);
  const { heartbeat, notifications, autonomy, instructions, restoreRule, sources } = automation;
  const runner = createTaskRunner(sessions, options, openSession, () => review.current,
    id => heartbeat.track(id), emit, () => stopping);
  const canRun = Boolean(options.connection || process.env.DEEPSEEK_API_KEY?.trim());
  const queue = createTaskQueue(sessions, scheduler, runner.execute, canRun, {
    current: () => current, switchSession, requireOpen, requireIdle, stopping: () => stopping,
    onChatIdle: () => heartbeat.check(),
  });
  const inbox = createFeishuInbox(sessions, scheduler, options.notificationChannel,
    options.feishuListener ?? listenFeishu, () => current.project,
    queue.executeInbox);
  const { dispatch, startChat, recoverTask } = queue;

  // 所有服务就绪后再恢复队列，避免启动途中收到任务事件。
  queue.restore();
  startChat(current);
  restoreRule();
  startSources(current.project, sources.start);
  checkMemory();
  const timer = worker && setInterval(checkMemory, 15_000);
  timer?.unref();

  // 启动先补查一次。无模型连接时不消耗到期计划，保留给下次启动。
  const stopScan = canRun ? startScheduleLoop(sessions,
    id => queue.isHeld(id) || scheduler.inspect(id).busy,
    plan => dispatch({ type: "schedule.triggered", source: "scheduler",
      taskId: String(plan.id), content: plan.prompt }, plan)) : undefined;

  function requireOpen() {
    if (stopping) throw new Error("Runtime 已关闭。");
  }

  function requireIdle() {
    requireOpen();
    if (current.running) throw new Error("请等任务结束后再切换会话，或先停止任务。");
  }

  function switchSession(id: number) {
    requireIdle();
    const next = openSession(id);
    if (id !== current.id) review.leaveSession();
    const changed = next.project !== current.project;
    if (changed) {
      inbox.stop();
      automation.leaveProject();
    }
    current.detach();
    current = next;
    if (changed) {
      restoreRule();
      startSources(current.project, sources.start);
    }
    startChat(current);
    heartbeat.check();
    notifications.check();
  }

  function send(content: string) {
    return dispatch({ type: "message.received", source: "terminal", content }).status;
  }

  function steer(text: string) {
    requireOpen();
    const { agent } = current;
    if (!text.trim() || !agent.state.isStreaming || agent.signal?.aborted) return false;
    agent.steer(userMessage(text));
    return true;
  }

  function interrupt() {
    if (!current.running) return false;
    current.agent.clearSteeringQueue();
    current.agent.abort();
    return true;
  }

  async function shutdown() {
    stopping = true;
    inbox.stop();
    clearInterval(timer);
    stopScan?.();
    automation.stopSources();
    heartbeat.stop();
    const notificationsStopped = notifications.stop();
    const drained = scheduler.stop();
    const memoryStopped = worker?.stop();
    runner.abortAll(current);
    try {
      await Promise.allSettled([current.running, drained, memoryStopped, notificationsStopped]);
    } finally {
      current.detach();
      await factory.close();
      queue.release();
      closeEmbeddings();
      listeners.clear();
      sessions.close();
    }
  }

  return {
    sessions, heartbeat, notifications, autonomy, instructions,
    inbox: { ...inbox, start() {
      requireOpen();
      if (!canRun) throw new Error("请先配置 DEEPSEEK_API_KEY 并重启。");
      return inbox.start();
    } },
    sources,
    get current() { return current; },
    get reviewMode() { return review.current; },
    setReviewMode(mode: unknown, acknowledged = false) {
      requireIdle();
      review.set(mode, acknowledged);
    },
    get busy() { return current.running !== undefined; },
    subscribe(listener: (event: RuntimeEvent) => void) {
      requireOpen();
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispatch: (input: RuntimeInput) => dispatch(input), send, steer, interrupt, recoverTask,
    waitForIdle(id = current.id) {
      return id === current.id ? current.running ?? Promise.resolve() : scheduler.waitForIdle(id);
    },
    taskSessions() {
      return sessions.listTaskSessions().map(item => ({ ...item, ...scheduler.inspect(item.id) }));
    },
    newSession() {
      requireIdle();
      switchSession(sessions.createSession(current.project));
    },
    switchProject(name: string) {
      requireIdle();
      const project = name.trim();
      if (!project || Buffer.byteLength(project) > 100) throw new Error("请使用简短的项目名。");
      if (current.project === project) return;
      const existing = sessions.listSessions().find(s => s.project === project);
      switchSession(existing?.id ?? sessions.createSession(project));
    },
    switchSession,
    async deleteSession(id: number) {
      requireIdle();
      sessions.deleteSession(id);
      queue.removeSession(id);
      if (id === current.id) switchSession(sessions.currentId());
      await factory.remove(id);
    },
    close() { return closing ??= shutdown(); },
  };
}
