import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { estimateMessage, estimateRequest, estimateText, startsTurn } from "./token-estimator.ts";

// 先扣除系统规则、工具定义、当前轮和回答预留。以下模块才参与分配。
const policies = {
  task:    { priority: 1, base: 2_000, max: 8_000 },
  summary: { priority: 1, base: 4_000, max: 8_000 },
  history: { priority: 1, base: 16_000, max: 56_000 },
  memory:  { priority: 2, base: 2_000, max: 8_000 },
  skills:  { priority: 3, base: 1_000, max: 4_000 },
  extra:   { priority: 3, base: 1_000, max: 8_000 },
};
type Group = keyof typeof policies;
type Policy = { priority: number; base: number; max: number };
type ModelLimits = { contextWindow: number; maxTokens: number };
export type BudgetOptions = {
  total?: number;
  reply?: number;
  groups?: Partial<Record<Group, Partial<Policy>>>;
};
export type BudgetReport = {
  total: number; reply: number; input: number; required: number;
  groups: { name: Group; requested: number; used: number; omitted: number }[];
};
export type PromptList = { items: string[]; prefix: string; suffix: string; partialPrefix?: string; partialSuffix?: string };
type Sections = {
  time: string; scope: string; summary?: string; task?: string;
  memory: PromptList; skills: PromptList; extra: string[];
};

function sum(values: number[]) {
  return values.reduce((a, b) => a + b, 0);
}

// 成本按完整条目计算。列表的括号、说明文字只在选中第一条时计入。
function listCost(list: PromptList) {
  return Math.max(estimateText(list.prefix), estimateText(list.partialPrefix ?? "")) +
    Math.max(estimateText(list.suffix), estimateText(list.partialSuffix ?? "")) + 1;
}

function render(list: PromptList, selected: number[]) {
  if (!selected.length) return;
  const partial = selected.length < list.items.length;
  const prefix = partial ? list.partialPrefix ?? list.prefix : list.prefix;
  const suffix = partial ? list.partialSuffix ?? list.suffix : list.suffix;
  return prefix + selected.map(i => list.items[i]).join(",") + suffix;
}

export class BudgetManager {
  selectedMemory: string[] = [];
  private options: BudgetOptions;
  last?: BudgetReport;

  constructor(options: BudgetOptions = {}) {
    this.options = options;
  }

  limits(model?: ModelLimits) {
    const total = Math.min(this.options.total ?? 64_000, model?.contextWindow || Infinity);
    const reply = Math.min(this.options.reply ?? Math.min(8_000, Math.floor(total / 8)), model?.maxTokens || Infinity);
    if (!Number.isSafeInteger(total) || !Number.isSafeInteger(reply) || reply < 1 || reply >= total) {
      throw new Error("[上下文预算] 请检查总预算和回答预留。");
    }
    return { total, reply };
  }

  fit(system: Extract<AgentMessage, { role: "system" }> & { content: string },
    history: AgentMessage[], sections: Sections, model?: ModelLimits): AgentMessage[] {
    this.last = undefined;
    const { total, reply } = this.limits(model);
    const { time, scope, summary, memory, skills, task, extra } = sections;

    // 从新到旧划分完整对话。最新一轮可能包含多次工具调用，整轮保留。
    const previous: [number, number][] = [];
    let start = 0;
    for (let i = 1; i < history.length; i++) {
      if (!startsTurn(history, i)) continue;
      previous.push([start, i]);
      start = i;
    }
    previous.reverse();
    const fixed = { ...system, content: [system.content, time, scope].join("\n") };
    const required = estimateMessage(fixed) + estimateRequest(history.slice(start));
    if (required + reply > total) {
      throw new Error("[上下文预算] 系统规则、工具和当前轮约需 " + required +
        " Token，输入上限为 " + (total - reply) + "。请缩短本次输入或工具结果，未删减当前轮。");
    }

    const costs = (texts: string[]) => texts.map(text => estimateText(text) + 1);
    const group = (name: Group, items: number[], overhead = 0) => {
      const policy = { ...policies[name], ...this.options.groups?.[name] };
      if (![policy.priority, policy.base, policy.max].every(n => Number.isSafeInteger(n) && n >= 0)) {
        throw new Error("[上下文预算] " + name + " 的优先级和配额必须是非负整数。");
      }
      const requested = items.length ? sum(items) + overhead : 0;
      return { name, ...policy, items, overhead, requested, reserved: 0, used: 0, selected: [] as number[] };
    };
    const blocks = {
      task: group("task", task ? costs([task]) : []),
      history: group("history", previous.map(([a, b]) => estimateRequest(history.slice(a, b)))),
      summary: group("summary", summary ? costs([summary]) : []),
      memory: group("memory", costs(memory.items), listCost(memory)),
      skills: group("skills", costs(skills.items), listCost(skills)),
      extra: group("extra", costs(extra)),
    };
    const ordered = Object.values(blocks).sort((a, b) => a.priority - b.priority);

    // 先按实际需求预留基础份额。没用到的预算自动留在共享池中。
    let pool = total - reply - required;
    for (const block of ordered) {
      block.reserved = Math.min(block.requested, block.base, block.max, pool);
      pool -= block.reserved;
    }
    // 按优先级借用余额。放不下的整条材料不截断，剩余空间交还给其他模块。
    function select(block: typeof ordered[number], share: number) {
      const available = Math.min(block.max, share + pool);
      block.selected = [];
      block.used = 0;
      for (const [index, cost] of block.items.entries()) {
        const charge = cost + (block.selected.length ? 0 : block.overhead);
        if (block.used + charge > available) {
          if (block.name === "history") break; // 只保留连续的近期对话。
          continue;
        }
        block.used += charge;
        block.selected.push(index);
      }
      pool += share - block.used;
    }
    for (const block of ordered) select(block, block.reserved);
    // 后面的模块可能连一条都放不下。再让前面被挤掉的整轮对话使用退回的份额。
    for (const block of ordered) {
      if (pool && block.used < Math.min(block.max, block.requested)) select(block, block.used);
    }

    const content = [
      system.content, time, blocks.summary.used ? summary : undefined, scope,
      render(memory, blocks.memory.selected), render(skills, blocks.skills.selected),
      blocks.task.used ? task : undefined, ...blocks.extra.selected.map(i => extra[i]),
    ].filter(Boolean).join("\n");
    const first = previous[blocks.history.selected.length - 1]?.[0] ?? start;
    const messages = [{ ...system, content }, ...history.slice(first)];
    const input = estimateRequest(messages);
    if (input + reply > total) throw new Error("[上下文预算] 最终请求超限，已停止发送。");
    this.selectedMemory = blocks.memory.selected.map(i=>memory.items[i]);
    this.last = { total, reply, input, required, groups: ordered.map(b => ({
      name: b.name, requested: b.requested, used: b.used, omitted: b.items.length - b.selected.length,
    })) };
    return messages;
  }
}
