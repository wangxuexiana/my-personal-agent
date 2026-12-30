import { Agent, type AgentMessage, type AgentTool } from "@earendil-works/pi-agent-core";
import { normalizeContext, toToolDeclaration } from "@earendil-works/pi-ai";
import { deepSeek } from "../models/deepseek.ts";
import { feishuTools } from "./tool-policy.ts";
import { listFilesTool } from "../tools/list-files.ts";
import { createSaveMemoryTool } from "../tools/save-memory.ts";
import { createMemoryHistoryTool } from "../tools/memory-history.ts";
import type { SessionManager } from "../storage/session-manager.ts";
import { createContextBuilder, type ContextProvider } from "../context/context-builder.ts";
import type { BudgetOptions } from "../context/budget-manager.ts";
import { createReadSkillTool } from "../tools/read-skill.ts";
import { limits, type Compactor } from "../context/compaction.ts";
import { createHistoryTool } from "../tools/search-history.ts";
import { createProjectHistoryTool, historyAccess } from "../tools/search-project-history.ts";
import { createSubagentTools } from "../tools/spawn-agent.ts";
import type { ModelConnection } from "../models/connection.ts";
import { SubagentScheduler } from "./subagents.ts";
import { createScheduleTools } from "../tools/schedules.ts";
import { createTodoTools } from "../tools/todos.ts";

// 单独请求一次摘要，不注册工具，也不把这次请求写进聊天记录。
async function requestSummary(prompt: string, source: string, signal: AbortSignal, connection?: ModelConnection) {
  const context = normalizeContext({
    systemPrompt: prompt,
    messages: [{ role: "user", content: source, timestamp: Date.now() }],
  });
  if (connection) {
    const { contextWindow, maxTokens } = connection.model;
    const stream = await connection.streamFn(connection.model, context, {
      signal, maxTokens: Math.min(limits.output, maxTokens, Math.floor(contextWindow / 8)),
    });
    return stream.result();
  }
  const { models, model } = deepSeek();
  return models.completeSimple(model, context, { signal, maxTokens: limits.output });
}

export async function summarize(prompt: string, source: string, signal: AbortSignal, connection?: ModelConnection) {
  const reply = await requestSummary(prompt, source, signal, connection);
  if (reply.stopReason !== "stop") throw new Error("摘要生成失败或被截断。");
  return reply.content.filter(p => p.type === "text").map(p => p.text).join("");
}

export function createAssistant(history: AgentMessage[], store: SessionManager, compactor?: Compactor,
  tasks = new SubagentScheduler(), mode: "chat" | "task" | "feishu" = "chat", getTaskId?: () => number | undefined,
  contextProviders?: readonly ContextProvider[],
  options: { contextBudget?: BudgetOptions; connection?: ModelConnection } = {},
  externalTools: readonly AgentTool<any>[] = []) {
  const { models, model } = deepSeek();
  const project = compactor ? store.projectOf(compactor.id) : "默认";
  const memory = store.memory;
  const builder = createContextBuilder({ mode: mode === "feishu" ? "chat" : mode, project, store,
    compactor, getTaskId, localChat:mode==="chat" }, contextProviders, options.contextBudget);
  const stream = options.connection?.streamFn ?? models.streamSimple.bind(models);
  const sentMemory: string[] = [];
  const write = store.tasks.localWriter(getTaskId ?? (() => undefined));
  const builtins: AgentTool<any>[] = [
    listFilesTool,
    ...(getTaskId ? createTodoTools(store.tasks, getTaskId) : []),
    createReadSkillTool(memory.skills, project),
    ...(mode !== "task" ? [createSaveMemoryTool(store, () => agent.state.messages, write, project, compactor?.id),
      createMemoryHistoryTool(memory, project)] : []),
    ...(mode !== "task" ? createScheduleTools(store.schedules, write, project) : []),
    ...createSubagentTools(tasks, () => ({ model: agent.state.model, streamFn: agent.streamFunction, thinkingLevel:agent.state.thinkingLevel })),
    ...(compactor ? [createHistoryTool(store, compactor.id)] : []),
    ...(compactor && mode==="chat" ? [createProjectHistoryTool(store, compactor.id, () => agent.state.messages)] : []),
  ];
  if (new Set(externalTools.map(t=>t.name)).size!==externalTools.length) throw new Error("外部工具名称重复。");
  for (const tool of externalTools) {
    if (builtins.some(t => t.name === tool.name)) throw new Error("应用不能覆盖内置工具：" + tool.name);
  }
  const agent: Agent = new Agent({
    initialState: {
      model: options.connection?.model ?? model,
      thinkingLevel: options.connection?.thinkingLevel,
      messages: history,
      systemPrompt: builder.systemPrompt,
      tools: mode === "task" ? builtins : [...builtins, ...externalTools]
        .filter(tool => mode !== "feishu" || feishuTools.has(tool.name)),
    },
    // Pi 的循环会复用上次请求的副本。每次从会话原文重新组装，避免把临时裁剪写回历史。
    prepareRequest: async ({ context, model }, signal) => {
      const access = historyAccess(agent.state.messages);
      const firstUser = agent.state.messages.findIndex(m=>m.role==="user");
      const hasHistory = !!compactor?.checkpoint.summary ||
        (firstUser >= 0 && firstUser < agent.state.messages.findLastIndex(m=>m.role==="user"));
      const tools = agent.state.tools.filter(tool => {
        if (tool.name === "search_project_history") return access.project;
        if (tool.name === "memory_history") return access.versions;
        if (tool.name === "search_history") return access.current && hasHistory;
        return true;
      });
      // Pi 用 system 中的声明告诉模型有哪些工具，用 context.tools 执行。
      // 每轮从注册表生成同一份清单，旧的工具增减记录只留在会话原文中。
      const forRequest = () => agent.state.messages.map((message, index) => message.role !== "system" ? message : {
        ...message, toolsAdded: index === 0 ? tools.map(toToolDeclaration) : undefined, toolsRemoved: undefined,
      });
      const messages = await builder.build(forRequest(), signal, model, async report => {
        if (!compactor) return;
        try {
          const result = await compactor.compact(agent, false, signal, report);
          if (result) {
            console.log(`[自动压缩] 约 ${result.before} → ${result.after} Token，原文已保留。`);
            return forRequest().slice(1);
          }
        } catch {
          signal?.throwIfAborted();
          console.error("[压缩] 未能生成有效摘要，保留原文，本次按可用空间发送。");
        }
      });
      return { context: { ...context, messages, tools } };
    },
    // 回答预留同时约束实际请求，已有更小的输出限制时沿用它。
    streamFn: (model, context, options) => {
      const result = stream(model, context, {
        ...options, maxTokens: Math.min(options?.maxTokens ?? Infinity, builder.budget.limits(model).reply),
      });
      sentMemory.splice(0,sentMemory.length,...builder.budget.selectedMemory);
      return result;
    },
  });
  return Object.assign(agent, { budget: builder.budget, sentMemory });
}
