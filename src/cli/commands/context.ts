import type { Runtime } from "../../app/runtime.ts";
import type { Commands } from "../router.ts";
import { compressionLimits, estimateContext } from "../../context/compaction.ts";
import { searchHistory } from "../../tools/search-history.ts";

export function registerContextCommands(commands: Commands, runtime: Runtime) {
  const { sessions } = runtime;
  let compacting: AbortController | undefined;

  commands.on("/context", () => {
    const { agent, compactor } = runtime.current;
    const tokens = estimateContext(agent.state.messages, compactor.checkpoint);
    console.log(`${agent.state.model.id} · 模型窗口 ${agent.state.model.contextWindow} Token · 压缩检查用量约 ${tokens} Token`);
    const { total, reply } = agent.budget.limits(agent.state.model);
    const { trigger, keep } = compressionLimits({ total, reply });
    console.log(`输入约 ${trigger} Token 或历史放不下时自动压缩，近期原文目标约 ${keep} Token · 已压缩 ${compactor.checkpoint.count} 次`);
    console.log(`单次预算 ${total} Token · 输入最多约 ${total - reply} · 回答预留 ${reply}`);
    const report = agent.budget.last;
    if (report) {
      console.log(`上次组装的输入约 ${report.input} Token，其中系统规则、工具和当前轮约 ${report.required} Token。`);
      const names = { task: "当前任务", history: "历史对话", summary: "历史摘要", memory: "长期记忆", skills: "技能列表", extra: "其他插件" };
      console.table(report.groups.map(g => ({
        模块: names[g.name], 申请估值: g.requested, 采用估值: g.used, 省略条数或轮数: g.omitted,
      })));
    }
  });

  commands.on("/summary", () => {
    const { compactor } = runtime.current;
    return console.log(compactor.checkpoint.summary || "当前会话还没有摘要。");
  });

  commands.on("/search", ({ args }) => {
    const hits = searchHistory(sessions, runtime.current.id, args.join(" "), true);
    return console.log(hits.join("\n") || "本会话没有匹配原文。");
  });

  commands.idle("/compact", async () => {
    const { agent, compactor } = runtime.current;
    if (!process.env.DEEPSEEK_API_KEY?.trim()) return console.log("生成摘要需要 DEEPSEEK_API_KEY。");
    compacting = new AbortController();
    try {
      const result = await compactor.compact(agent, true, compacting.signal);
      console.log(result ? `已整理 ${result.cut} 条消息，约 ${result.before} → ${result.after} Token，原文已保留。`
        : "可压缩的旧消息太少，或摘要没有变短，保留原上下文。");
    } catch {
      console.error(compacting.signal.aborted ? "已取消压缩。" : "压缩失败，原上下文保持不变。");
    } finally {
      compacting = undefined;
    }
  });

  return function interruptCompression() {
    if (!compacting) return false;
    compacting.abort();
    return true;
  };
}
