import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Task } from "../storage/task-store.ts";

// 清单只涉及本次执行。允许续接时维护它，但不能据此认定原任务是只读任务。
const readOnly = new Set(["list_files", "search_history", "search_project_history", "memory_history", "list_schedules", "read_skill"]);
export const recoveryToolAllowed = (name: string) => readOnly.has(name) || name === "get_todos" || name === "update_todos";

type Call = { id: string; name: string; args: object };
export type Recovery =
  | { action: "prompt" | "continue"; automatic: boolean; reason: string }
  | { action: "completed" | "failed" | "cancelled"; reason: string }
  | { action: "review"; reason: string; missing?: Call[]; stale?: boolean };

export function decideRecovery(task: Task, messages: AgentMessage[]): Recovery {
  const last = messages.at(-1);
  if (last?.role === "assistant") {
    if (last.stopReason === "aborted") return { action: "cancelled", reason: "已停止，无需恢复。" };
    if (last.stopReason === "error" || last.stopReason === "length") {
      return { action: "failed", reason: last.errorMessage || "模型请求失败或回复被截断。" };
    }
  }

  // 每批调用单独配对，防止拿上一批的结果去补下一批。
  const missing = new Map<string, Call>();
  let sawRead = false, needsReview = false;
  for (const m of messages) {
    if (m.role === "toolResult") {
      const call = missing.get(m.toolCallId);
      if (!call || call.name !== m.toolName) return { action: "review", reason: "工具结果与请求不匹配或重复。" };
      missing.delete(call.id);
      if (m.isError || (m.details as { source?: string } | undefined)?.source === "manual") needsReview = true;
      continue;
    }
    if (missing.size) return { action: "review", reason: "历史中有未配对的工具调用，无法直接续接。" };
    if (m.role !== "assistant") continue;
    for (const part of m.content) {
      if (part.type !== "toolCall") continue;
      if (!part.id || missing.has(part.id)) return { action: "review", reason: "工具调用编号缺失或重复。" };
      missing.set(part.id, { id: part.id, name: part.name, args: part.arguments });
      if (readOnly.has(part.name)) sawRead = true;
      else if (!recoveryToolAllowed(part.name)) needsReview = true;
    }
  }
  if (missing.size) {
    const calls = [...missing.values()];
    const names = calls.map(c => `${c.name} (${c.id})`).join("、");
    return { action: "review", missing: calls, reason: "缺少工具结果，请先核实：" + names };
  }
  if (last?.role === "assistant") {
    if (last.stopReason === "stop" && last.content.some(p => p.type === "text" && p.text.trim())) {
      return { action: "completed", reason: "最终回答已经保存。" };
    }
    return { action: "review", reason: "没有可确认的最终答复。" };
  }
  if (last && last.role !== "user" && last.role !== "toolResult") {
    return { action: "review", reason: "不支持从此消息类型续接。" };
  }

  // 文字只用于判断是否需要人工确认，实际工具权限由 Runtime 单独限制。
  const requests = messages.filter(m => m.role === "user").map(m =>
    typeof m.content === "string" ? m.content : m.content.filter(p => p.type === "text").map(p => p.text).join(""));
  const text = [task.prompt, ...requests].join("\n");
  const sensitive = /删除|写入|发送|发邮件|修改|支付|付款|转账|记住|保存|创建|发布|提交|下单|\b(delete|write|send|pay|update|create)\b/i;
  const analysis = /查看|查找|查询|读取|总结|分析|解释|列出|列举|阅读|翻译|概括|\b(read|list|summarize|explain|analyze)\b/i;
  const automatic = !needsReview && (task.source === "file" ||
    (!sensitive.test(text) && (sawRead || task.source === "schedule" || analysis.test(text))));
  return {
    action: last ? "continue" : "prompt", automatic,
    reason: automatic ? "可续接，仅可读取信息和更新本次清单。" : "请先核实任务和已有结果，再手动续接。仅可读取信息和更新本次清单。",
  };
}
