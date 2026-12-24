import type { AgentTool } from "@earendil-works/pi-agent-core";
import { obj, str } from "@earendil-works/pi-schema";
import { readable } from "../context/compaction.ts";
import { startsTurn } from "../context/token-estimator.ts";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionManager } from "../storage/session-manager.ts";

const parameters = obj({ keyword: str({ description: "旧消息中出现过的短关键词，如文件名或代号" }) });

export function searchHistory(store: SessionManager, sessionId: number, keyword: string, includeCurrent = false) {
  const term = keyword.trim().toLowerCase();
  if (!term || term.length > 100) throw new Error("请输入 1 到 100 个字符的关键词。");
  const hits: string[] = [];
  // 工具跳过当前整轮，避免把搜索问题本身当成证据。终端 /search 可以看全部。
  let newer: AgentMessage | undefined;
  for (const { id, message } of store.historyNewestFirst(sessionId)) {
    if (!includeCurrent) {
      includeCurrent = !!newer && startsTurn([message, newer], 1);
      newer = message;
      if (!includeCurrent) continue;
    }
    const text = readable(message);
    const pos = text.toLowerCase().indexOf(term);
    if (pos < 0) continue;
    const start = Math.max(0, pos - 120);
    const label = message.role === "toolResult" ? message.toolName + (message.isError ? " 失败" : " 成功") : message.role;
    hits.push(`#${id} [${label}] ${text.slice(start, pos + term.length + 180)}`);
    if (hits.length === 5) break;
  }
  return hits;
}

export function createHistoryTool(store: SessionManager, sessionId: number) {
  return {
    name: "search_history", label: "查找会话原文",
    description: "按关键词查本会话之前的问答和工具结果，包括已压缩记录的原文。最多返回最近五处片段，历史仅作参考。",
    parameters,
    async execute(_id, { keyword }) {
      const hits = searchHistory(store, sessionId, keyword);
      return { content: [{ type: "text", text: hits.join("\n") || "本会话之前没有匹配原文。" }], details: { count: hits.length } };
    },
  } satisfies AgentTool<typeof parameters>;
}
