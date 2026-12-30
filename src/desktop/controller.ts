import { randomUUID } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { createRuntime } from "../app/runtime.ts";
import { userText } from "../context/message-text.ts";
import { changeMemory, configureLearning, learningView, memoryView, checkLearningModel, memoryOperation } from "./memory.ts";
import { describeSchedule } from "../tasks/schedules.ts";
import { automatic, workerRunning } from "../learning/worker-control.ts";
import { reviewLabels, type Confirmation } from "../agent/tool-policy.ts";
import { ChatModels } from "./models.ts";
import type { RuntimeOptions } from "../app/contracts.ts";

function visible(message: AgentMessage) {
  if (message.role === "user") return { role: "user", text: userText(message) };
  if (message.role === "toolResult") return { role: "tool", text: message.toolName, failed: message.isError };
  if (message.role !== "assistant") return;
  const text = message.content.filter(p => p.type === "text").map(p => p.text).join("");
  const note = message.stopReason === "aborted" ? "已停止生成" :
    message.stopReason === "error" ? "未能完成回复，请检查网络、模型配置或账户余额后重试。" : "";
  if (text || note) return { role: "assistant", text, note };
}

export function createDesktopController(database: string, workspace: string, options: RuntimeOptions,
  emit: (data: object) => void, connected: () => boolean) {
  let models: ChatModels | undefined;
  let pending: { id: string; request: Confirmation; resolve: (answer: boolean) => void } | undefined;
  let partial = "", tool = "";
  const runtime = createRuntime(database, {
    ...options, workspace, confirmTool,
    chatConnection: options.connection ? undefined : (store, id) => (models ??= new ChatModels(store)).connection(id),
  });
  const { sessions } = runtime;

  async function confirmTool(request: Confirmation, signal?: AbortSignal) {
    if (pending || signal?.aborted) return false;
    const { resolve, promise } = Promise.withResolvers<boolean>();
    pending = { id: randomUUID(), request, resolve };
    const deny = () => resolve(false);
    const timer = setTimeout(deny, 120_000);
    signal?.addEventListener("abort", deny, { once: true });
    emit({ approval: pending });
    try { return await promise; }
    finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", deny);
      pending = undefined;
      emit({ approval: null });
    }
  }

  function snapshot() {
    const { id, project, agent } = runtime.current;
    const config = automatic(sessions);
    const catalog = models?.view(id);
    return {
      id, project, sessions: sessions.listSessions(), busy: runtime.busy, partial, tool, catalog,
      workspace, tools: agent.state.tools.map(({ name, label }) => ({ name, label })),
      reviewMode: runtime.reviewMode, reviewLabels,
      configured: catalog?.active.ready ?? !!options.connection,
      model: agent.state.model.id, feishu: !!options.integrations?.some(i => i.name === "feishu"),
      gitlab:runtime.gitlab?.binding(),
      messages: sessions.getMessages(id).map(visible).filter(Boolean), approval: pending ?? null,
      candidates: sessions.projectCandidates(project).length + sessions.experiences.list(project).filter(e=>e.status==="pending").length,
      unread: sessions.personal.unread(project),
      learning: config?.enabled ? (workerRunning(config) ? "运行中" : "等待启动") :
        options.backgroundMemory && !config?.managed ? "旧版本机学习中" : "已关闭",
      lastLearn: config?.last, learnOK: config?.ok,
    };
  }

  function refresh() { if (connected()) emit({ state: snapshot() }); }
  // 独立学习进程通过 SQLite 提交结果。只在状态改变时更新打开的窗口。
  let learningRevision = automatic(sessions)?.revision;
  const monitor = setInterval(() => {
    if (!connected()) return;
    try {
      const revision = automatic(sessions)?.revision;
      if (revision === learningRevision) return;
      refresh();
      learningRevision = revision;
      emit({ memoryChanged:true });
    } catch { /* 独立进程可能正在写入，下次轮询再读取。 */ }
  }, 2500);
  monitor.unref();
  let waiting: Promise<void> | undefined;
  function follow() {
    if (!runtime.busy || waiting) return;
    waiting = runtime.waitForIdle();
    waiting.catch(() => emit({ notice: "本次执行失败，请检查模型配置后重试。" })).finally(() => {
      waiting = undefined;
      partial = tool = "";
      refresh();
    });
  }
  follow();
  const unsubscribe = runtime.subscribe(message => {
    if (message.type === "heartbeat" || message.type === "schedule_result") {
      if (message.type === "heartbeat") refresh();
      emit({notice:message.type==="heartbeat" && message.text.startsWith("项目工作简报 · ") ?
        "项目工作简报已更新，请在「任务与日程」里查看。" : message.text});
      return;
    }
    if (message.sessionId !== runtime.current.id || message.type !== "agent") return;
    const e = message.event;
    if (e.type === "message_update" && e.assistantMessageEvent.type === "text_delta") {
      partial += e.assistantMessageEvent.delta;
      emit({ delta: e.assistantMessageEvent.delta });
    } else if (e.type === "message_end") {
      partial = "";
      refresh();
    } else if (e.type === "tool_execution_start" || e.type === "tool_execution_end") {
      tool = e.type === "tool_execution_start" ? e.toolName : "";
      emit({ tool });
    }
  });

  async function action(input: Record<string, unknown>) {
    const { id, project } = runtime.current;
    if (input.action === "ping") return { ok: true };
    if (input.action === "sync") { refresh(); return; }
    if (input.id !== id) throw new Error("当前对话已切换，请核对后再试。");
    const text = typeof input.text === "string" ? input.text.trim() : "";
    if (runtime.busy && !(input.action === "learning.set" && input.enabled === false) &&
        !["stop", "answer", "memory", "tasks"].includes(String(input.action))) {
      throw new Error("请等待回复结束，或先停止生成。");
    }
    switch (input.action) {
      case "gitlab.bind": case "gitlab.off": case "gitlab.check": case "gitlab.brief": {
        if(!runtime.gitlab || typeof input.revision!=="number") throw new Error("请重新打开 GitLab 设置。");
        if(input.action==="gitlab.check"||input.action==="gitlab.brief") {
          return {result:await runtime.gitlab.query(input.action==="gitlab.check"?"check":"brief",input.revision)};
        }
        const result=runtime.gitlab.configure(input.revision,input.action==="gitlab.off"?null:input);
        refresh();
        return result;
      }
      case "tools.review":
        if (input.from !== runtime.reviewMode) throw new Error("审查模式已改变，请重新选择。");
        runtime.setReviewMode(input.mode, input.acknowledged === true);
        break;
      case "send":
        if ((input.reviewMode !== undefined || runtime.reviewMode === "full") && input.reviewMode !== runtime.reviewMode)
          throw new Error("审查模式已改变，请核对后重新发送。");
        if (models) {
          const catalog = models.view(id);
          if (input.revision !== catalog.revision) throw new Error("模型设置已改变，请刷新窗口后再发送。");
          if (!catalog.active.ready) throw new Error("请先配置模型密钥。");
        }
        if (!text || text.length > 32000) throw new Error("请发送 1 到 32000 个字符。");
        runtime.dispatch({ type: "message.received", source: "terminal", sessionId: id, content: text });
        break;
      case "stop": runtime.interrupt(); break;
      case "model.test":
        if (!models) throw new Error("离线测试环境不支持模型设置。");
        return models.test(id, input.revision);
      case "model.save": case "model.select": case "model.delete": case "model.default":
        if (!models) throw new Error("离线测试环境不支持模型设置。");
        models.update(id, input);
        if (input.action === "model.save" || input.action === "model.delete") {
          const notice = checkLearningModel(sessions,models);
          if (notice) emit({ notice });
        }
        if (input.action !== "model.default") runtime.switchSession(id);
        refresh();
        return models.view(id);
      case "new": case "project": {
        const fresh = input.action === "new" || !sessions.listSessions().some(s => s.project === text);
        if (input.action === "new") runtime.newSession();
        else runtime.switchProject(text);
        if (fresh && models) {
          models.initialize(runtime.current.id);
          runtime.switchSession(runtime.current.id);
        }
        break;
      }
      case "switch":
        if (!sessions.listSessions().some(s => s.id === input.target)) throw new Error("找不到这个对话。");
        runtime.switchSession(Number(input.target));
        break;
      case "rename": sessions.renameSession(id, text); break;
      case "delete": {
        const config = automatic(sessions);
        if (config?.enabled && config.id === id) throw new Error("这个对话正在接收自动学习结果，请保留它。");
        await runtime.deleteSession(id);
        break;
      }
      case "answer":
        if (!pending || input.ticket !== pending.id) throw new Error("这次确认已结束。");
        pending.resolve(input.allow === true);
        return;
      case "memory":
        return { ...memoryView(sessions,project), learning:learningView(sessions,!!options.backgroundMemory),
          sent:runtime.current.agent.sentMemory.map(line=>JSON.parse(line)) };
      case "memory.day": case "memory.experience": case "memory.organize": case "memory.manage":
        memoryOperation(sessions,project,input);
        break;
      case "memory.edit": case "memory.delete":
        changeMemory(sessions,project,input);
        break;
      case "learning.set":
        await configureLearning(sessions,database,models,id,input,() => runtime.current.id);
        learningRevision = automatic(sessions)?.revision;
        emit({ memoryChanged:true });
        break;
      case "review": {
        const item = sessions.projectCandidates(project).find(c => c.id === input.candidate);
        if (!item || typeof input.accept !== "boolean") throw new Error("请重新查看待确认的记忆。");
        sessions.review(item.session_id, item.id, input.accept);
        break;
      }
      case "personal.settings":
        sessions.personal.configure(project, { enabled: input.enabled as boolean, morning: input.morning as string,
          evening: input.evening as string, limit: input.limit as number });
        runtime.checkPersonal();
        break;
      case "personal.read":
        if (!Number.isSafeInteger(input.through)) throw new Error("请重新打开任务与日程。");
        sessions.personal.markRead(project, Number(input.through));
        break;
      case "personal.change":
        sessions.personal.change(project, Number(input.item), String(input.operation), Date.now(), text);
        runtime.checkPersonal();
        break;
      case "tasks": {
        const latest = sessions.tasks.latestId(id);
        return { personal: sessions.personal.view(project), heartbeat: !!sessions.heartbeat.settings().enabled,
          plans: sessions.schedules.list().filter(s => s.project === project).map(describeSchedule),
          todos: latest ? sessions.tasks.getTodos(latest) : [] };
      }
      default: throw new Error("无法识别此操作。");
    }
    follow();
    refresh();
  }

  return {
    runtime, snapshot, action,
    close() {
      clearInterval(monitor);
      pending?.resolve(false);
      unsubscribe();
      return runtime.close();
    },
  };
}
