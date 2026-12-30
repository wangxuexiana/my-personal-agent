import type { Task } from "../storage/task-store.ts";
import type { SessionManager } from "../storage/session-manager.ts";
import { createToolGuard, type PolicyOptions, type ReviewMode } from "../agent/tool-policy.ts";
import type { OpenSession, Session } from "./session-factory.ts";
import type { Emit } from "./contracts.ts";

type Claim = NonNullable<ReturnType<SessionManager["tasks"]["start"]>>;

export function createTaskRunner(sessions: SessionManager, options: PolicyOptions, openSession: OpenSession,
  reviewMode: () => ReviewMode, track: (id: number) => void, emit: Emit, stopping: () => boolean) {
  const background = new Map<number, Session>();

  // 一次普通发言或一次后台触发对应一条执行记录。插话属于当前任务。
  async function execute(task: Task, claimed: Claim, chat?: Session, signal?: AbortSignal, quote?: string) {
    let session: Session | undefined;
    let reply = "";
    let local = false;
    const cancel = () => session?.agent.abort();
    try {
      signal?.throwIfAborted();
      session = chat ?? openSession(task.session_id, task.source === "feishu" ? "feishu" : "task", quote);
      signal?.addEventListener("abort", cancel, { once: true });
      if (!chat) background.set(session.id, session);
      session.taskId = task.id;
      const { agent } = session;
      if (chat && task.source === "chat" && !claimed.resume) {
        const messages = sessions.personalTurn(session.id, task.id, task.prompt);
        if (messages) {
          local = true;
          agent.state.messages = [...agent.state.messages, ...messages];
          for (const message of messages) emit({ type: "agent", sessionId: session.id, event: { type: "message_end", message } });
          return;
        }
      }
      // 每次执行单独检查权限，确认和拒绝都不能沿用到下一个任务。
      const previous = agent.beforeToolCall;
      agent.beforeToolCall = createToolGuard(task, !!claimed.resume, sessions, options, previous,
        task.source === "chat" ? reviewMode() : "ask");
      try {
        if (claimed.resume === "continue") await agent.continue();
        else await agent.prompt(task.prompt);
        // 只补处理刚好落在本轮结束时的插话。普通消息由 Runtime 逐条派发。
        while (!stopping() && agent.hasQueuedMessages()) {
          const last = agent.state.messages.at(-1);
          if (last?.role === "assistant" && (last.stopReason === "aborted" || last.stopReason === "error")) {
            agent.clearSteeringQueue();
          }
          if (agent.hasQueuedMessages()) await agent.continue();
        }
      } finally {
        agent.beforeToolCall = previous;
      }
      const last = agent.state.messages.at(-1);
      if (last?.role === "assistant" && last.stopReason === "stop") {
        reply = last.content.filter(p => p.type === "text").map(p => p.text).join("").trim();
      }
      if (reply) sessions.tasks.finish(task.id, "completed");
      else if (last?.role === "assistant" && last.stopReason === "aborted") {
        sessions.tasks.finish(task.id, "cancelled", "本次执行已停止");
      } else {
        const reason = last?.role === "assistant" ? last.errorMessage || last.stopReason : "未收到最终回答";
        sessions.tasks.finish(task.id, "failed", reason);
      }
    } catch (error) {
      sessions.tasks.finish(task.id, signal?.aborted ? "cancelled" : "failed", error instanceof Error ? error.message : String(error));
      if (task.source === "feishu") return;
      throw error;
    } finally {
      signal?.removeEventListener("abort", cancel);
      if (session) {
        session.taskId = undefined;
        if (background.delete(session.id)) session.detach();
      }
      if (!local && task.source !== "feishu") track(task.id);
    }
    const { plan } = claimed;
    if (plan) {
      emit({ type: "schedule_result", sessionId: task.session_id, scheduleId: plan.id, name: plan.name,
        ok: !!reply, text: reply || "任务未正常完成，请检查模型连接和任务记录。" });
    }
    return reply;
  }

  function abortAll(current: Session) {
    const active = [current, ...background.values()];
    for (const { agent } of active) {
      agent.clearAllQueues();
      agent.abort();
    }
  }

  return { execute, abortAll };
}

export type ExecuteTask = ReturnType<typeof createTaskRunner>["execute"];
