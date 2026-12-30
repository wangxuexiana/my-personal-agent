import type { Item, MemoryManager } from "./memory-manager.ts";
import type { Suggestion } from "../storage/session-manager.ts";
import { sceneOf, temporaryPreference } from "./preference-context.ts";

export type Comparison = {
  incoming: Suggestion;
  related: { name: string; value: string }[];
};
export type Judge = (comparison: Comparison, signal: AbortSignal) => Promise<string>;

// 原话中必须有明确变化，不能把转述、假设、打算和兴趣当作已经发生的变化。
export function explicitChange(text: string, value: string) {
  if (/(?:吗|么|如何|怎么样|好不好)[。！\s]*$/.test(text)) return false;
  if (!text.includes(value) || /如果|假设|假如|比如|例如|打算|计划|准备|可能|想要|想转行|希望|没有|还没|并未|并不|尚未|不要|不想|不会|不打算|不改|不换|不是|暂时|临时|仅这次|他说|她说|[?？“”「」"]/.test(text)) return false;
  return text.split(/[。！？；\n]/).some(sentence => sentence.includes(value) &&
    /(?:转行|转岗|改行|改成|改为|换成|更新为|变为|变成|迁移到|从现在起|以后都|现在(?:已经)?是)/.test(sentence));
}

export function interestOnly(name: string, text: string) {
  return /职业|工作岗位|职务|职位|职业身份/.test(name) &&
    /想(?:要)?(?:了解|学|尝试|转)|考虑|感兴趣|打算|准备|正在学|最近在学/.test(text);
}

export function combine(previous: string, value: string) {
  return value.includes(previous) ? value : previous + "，" + value;
}

// 模型只能选择我们给出的序号，不能指定项目、编造新正文或删除记录。
export async function consolidate(memory: MemoryManager, project: string, incoming: Suggestion,
  original: string, judge: Judge, signal: AbortSignal): Promise<Suggestion | undefined> {
  const { name, value, kind = "preference", quote } = incoming;
  if (kind==="preference" && temporaryPreference(original,quote)) return;
  if (/^我(?:最近|这几天|这两天|暂时|刚刚)对[^，。！？\n]+感兴趣[。！]?$|^我(?:想|打算|准备|考虑)(?:要)?转行[^，。！？\n]*[。！]?$/.test(original.trim())) return;
  if (kind === "profile" && interestOnly(name, original)) return;
  const rows = memory.list(project, kind).filter(m => kind !== "preference" || sceneOf(m.name) === sceneOf(name));
  const same = rows.find(m => m.name === name);
  const duplicate = same ?? rows.find(m => m.value === value);
  const link = (old: Item) => ({ ...incoming, name: old.name, previous: old.value,
    revision: memory.revision(project, kind, old.name) });
  if (duplicate?.value === value) {
    if (!quote.includes(value)) return;
    return { ...link(duplicate), action: "REINFORCE" };
  }
  const add: Suggestion = { ...incoming, action: "ADD", reason:"新内容，等待确认" };
  if (!rows.length) return add;
  const related = await memory.related(project, kind, name, value, signal);
  if (!related.length) return add;
  const targets = related.map(link);
  const conflict = (index: number, reason: string): Suggestion =>
    ({ ...targets[index], action: "CONFLICT", reason });
  try {
    const raw = await judge({ incoming, related: related.map(({ name, value }) => ({ name, value })) }, signal);
    const { action, target, reason } = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
    if (typeof reason !== "string" || !reason.trim()) throw new Error("缺少判断依据");
    if (action === "IGNORE") return;
    if (action === "ADD") return same ? conflict(0, "同名内容不同，需要核实") : { ...add, reason };
    if (!Number.isInteger(target) || !related[target]) throw new Error("无效的目标");
    const old = related[target], plan = targets[target];
    if (kind === "profile" && interestOnly(old.name, original)) return;
    if (action === "REINFORCE") return { ...plan, action, value:old.value, reason };
    if (action === "MERGE") {
      return { ...plan, action, value:combine(old.value, value), reason };
    }
    if (action === "UPDATE" && !old.archived && explicitChange(original, value) && quote.includes(value)) {
      return { ...plan, action, reason };
    }
    if (action === "UPDATE" || action === "CONFLICT") return conflict(target, reason);
    throw new Error("未知的关系");
  } catch {
    signal.throwIfAborted();
    // 比对服务异常时保留待核实内容，绝不靠相似度覆盖。
    return same ? conflict(0, "自动比对未完成，请核实") : { ...add, reason:"自动比对未完成，请核实是否重复" };
  }
}
