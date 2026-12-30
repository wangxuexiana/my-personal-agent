import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Compactor } from "./compaction.ts";
import type { SessionManager } from "../storage/session-manager.ts";
import { systemProvider } from "./system-provider.ts";
import { timeProvider } from "./time-provider.ts";
import { historyProvider } from "./history-provider.ts";
import { memoryProvider, projectScope } from "./memory-provider.ts";
import { skillProvider } from "./skill-provider.ts";
import { taskProvider } from "./task-provider.ts";
import { BudgetManager, type BudgetOptions, type BudgetReport } from "./budget-manager.ts";

type SessionContext = {
  mode: "chat" | "task";
  localChat?: boolean;
  project: string;
  store: SessionManager;
  compactor?: Compactor;
  getTaskId?: () => number | undefined;
};

// 普通插件提供一段文本。记忆和技能按条提供，便于预算不足时筛选。
export type ContextProvider<T = string | undefined> = (input: Readonly<SessionContext & {
  history: readonly AgentMessage[];
  signal?: AbortSignal;
}>) => T | Promise<T>;

export function createContextBuilder(session: SessionContext, extra: readonly ContextProvider[] = [], options?: BudgetOptions) {
  const systemPrompt = systemProvider(session.mode, !!session.getTaskId);
  const budget = new BudgetManager(options);

  async function build(messages: AgentMessage[], signal?: AbortSignal,
    model?: { contextWindow: number; maxTokens: number },
    compact?: (report: BudgetReport) => Promise<AgentMessage[] | undefined>): Promise<AgentMessage[]> {
    const [system, ...history] = messages;
    if (system?.role !== "system") return messages;
    signal?.throwIfAborted();

    // 每次从固定规则重新组装，不把上一轮的动态信息再拼一遍。
    const input = { ...session, history, signal };
    const sections = {
      time: timeProvider(), summary: await historyProvider(input), scope: projectScope(session.project),
      memory: await memoryProvider(input), skills: await skillProvider(input), task: await taskProvider(input),
      extra: [] as string[],
    };
    for (const provide of extra) {
      signal?.throwIfAborted();
      const text = await provide(input);
      if (text) sections.extra.push(text);
    }
    signal?.throwIfAborted();

    // 先试排本次实际请求。需要压缩时，从完整会话生成摘要，同一轮不重复执行插件。
    const header = { ...system, content: systemPrompt };
    const preview = budget.fit(header, history, sections, model);
    const recent = compact && await compact(budget.last!);
    signal?.throwIfAborted();
    if (!recent) return preview;
    sections.summary = await historyProvider({ ...input, history: recent });
    return budget.fit(header, recent, sections, model);
  }

  return { systemPrompt, build, budget };
}
