import { automatic } from "../learning/worker-control.ts";
import { TaskScheduler } from "../tasks/task-scheduler.ts";
import { SCAN_MS } from "../tasks/schedules.ts";
import { closeEmbeddings } from "../memory/embedding-client.ts";
import { BATCH_SIZE, createMemoryWorker, IDLE_MS } from "../memory/memory-worker.ts";
import { SessionManager } from "../storage/session-manager.ts";
import { createFeishuInbox, listenFeishu } from "../integrations/feishu/inbox.ts";
import { registerChatTools } from "./chat-tools.ts";
import { gitlabIntegration } from "../integrations/gitlab/index.ts";
import { renderBrief } from "../integrations/gitlab/briefing.ts";
import { bindGitlab, gitlabBinding } from "../integrations/gitlab/binding.ts";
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
  const { chatTools, startSources, projectTools } = registerChatTools(options.integrations ?? [], database, options.workspace);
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

  const factory = createSessionFactory(sessions, options, chatTools, emit, checkMemory, projectTools);
  const { openSession } = factory;
  let current = openSession(sessions.currentId());
  const gitlab = gitlabIntegration(options.integrations);
  let morning:AbortController|undefined;
  const binding = ()=>gitlabBinding(sessions.sync,current.project);
  function configureGitlab(revision:number,input:Record<string,unknown>|null) {
    requireIdle();
    if(!gitlab) throw new Error("GitLab 工具未加载。");
    const result=bindGitlab(sessions.sync,current.project,revision,input);
    morning?.abort();
    switchSession(current.id);
    return result;
  }
  async function queryGitlab(operation:"check"|"brief",revision:number,cancel?:AbortSignal) {
    const {repo,revision:version}=binding();
    if(!gitlab||!repo) throw new Error("请先为当前项目绑定 GitLab 仓库。");
    if(version!==revision) throw new Error("仓库设置已变化，请刷新。");
    const {project}=current;
    const signal=AbortSignal.any([AbortSignal.timeout(55000),...(cancel?[cancel]:[])]);
    const result=operation==="check" ? await gitlab.check(repo,signal) : await gitlab.preview(repo,signal);
    signal.throwIfAborted();
    if(stopping||current.project!==project||binding().revision!==revision) throw new Error("项目或仓库设置已变化，已丢弃结果。");
    return result;
  }
  const automation = createAutomation(sessions, scheduler, options, () => current, emit, requireOpen, () => stopping);
  const { heartbeat, notifications, autonomy, instructions, restoreRule, sources } = automation;
  const runner = createTaskRunner(sessions, options, openSession, () => review.current,
    id => heartbeat.track(id), emit, () => stopping);
  const canRun = Boolean(options.connection || process.env.DEEPSEEK_API_KEY?.trim());
  const queue = createTaskQueue(sessions, scheduler, runner.execute, canRun, {
    current: () => current, switchSession, requireOpen, requireIdle, stopping: () => stopping,
    onChatIdle: () => { heartbeat.check(); checkPersonal(); },
  });
  const inbox = createFeishuInbox(sessions, scheduler, options.notificationChannel,
    options.feishuListener ?? listenFeishu, () => current.project,
    queue.executeInbox);
  const { dispatch, startChat, recoverTask } = queue;

  // 站内消息只走本地事件，不能进入可能连接飞书的通知通道。
  function checkPersonal(now = Date.now()) {
    if (stopping || current.running) return;
    try {
      if (!sessions.heartbeat.settings().enabled || heartbeat.quietUntil(now)) return;
      let occurrence:string|undefined;
      const messages = sessions.personal.tick(current.project, now, key=>{occurrence=key;});
      if (messages.length) emit({ type: "heartbeat", sessionId: current.id, project: current.project, text: messages.join("\n") });
      if (occurrence && gitlab) {
        const {revision,repo}=binding();
        if (repo?.morning) void supplementMorning(current.project,occurrence,revision);
      }
    } catch (error) { console.error("[主动服务] 检查失败，将在下一轮重试。", error); }
  }

  // 仅在本地早报成功入箱后补充一次。外部请求在 SQLite 事务之外执行，不交给模型或通知渠道。
  async function supplementMorning(project:string,key:string,revision:number) {
    const control=morning=new AbortController();
    try {
      const data=await queryGitlab("brief",revision,control.signal);
      if(!("scope" in data) || stopping || control.signal.aborted || project!==current.project) return;
      const text=renderBrief(data);
      const settings=sessions.personal.settings(project);
      if(sessions.heartbeat.settings().enabled && settings.enabled && settings.morning && sessions.personal.appendMorning(project,key,text)) {
        emit({type:"heartbeat",sessionId:current.id,project,text});
      }
    } catch {
      if(!stopping && !control.signal.aborted && current.project===project) {
        emit({type:"heartbeat",sessionId:current.id,project,text:"工作简报补充失败，原有事项仍保留。"});
      }
    } finally { if(morning===control) morning=undefined; }
  }

  // 所有服务就绪后再恢复队列，避免启动途中收到任务事件。
  queue.restore();
  startChat(current);
  restoreRule();
  startSources(current.project, sources.start);
  checkMemory();
  const timer = worker && setInterval(checkMemory, 15_000);
  timer?.unref();
  const personalTimer = setInterval(checkPersonal, SCAN_MS);
  personalTimer.unref();
  queueMicrotask(checkPersonal);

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
      morning?.abort();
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
    checkPersonal();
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
    morning?.abort();
    inbox.stop();
    clearInterval(timer);
    clearInterval(personalTimer);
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
    sessions, heartbeat, notifications, autonomy, instructions, checkPersonal,
    gitlab:gitlab ? {binding,configure:configureGitlab,query:queryGitlab} : undefined,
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
