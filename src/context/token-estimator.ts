import type { AgentMessage } from "@earendil-works/pi-agent-core";

// 本地粗估，不调用模型。沿用压缩模块的规则：中文按每字约一个 Token，ASCII 按四字符一个。
export function estimateText(text: string) {
  const wide = text.replace(/[\x00-\x7f]/g, "").length;
  return wide + Math.ceil((text.length - wide) / 4);
}

export function estimateMessage(message: AgentMessage) {
  const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
  let tokens = 5 + estimateText(text);
  if (message.role === "system") {
    for (const field of [message.toolsAdded, message.toolsRemoved, message.sections]) {
      if (field) tokens += estimateText(JSON.stringify(field));
    }
  }
  if (message.role === "toolResult") tokens += estimateText(message.toolName + message.toolCallId);
  return tokens;
}

// 请求可能已换过记忆或筛掉旧对话，不能拿上次的总用量代替本次输入。
export function estimateRequest(messages: readonly AgentMessage[]) {
  return messages.reduce((sum, message) => sum + estimateMessage(message), 0);
}

// 用户插话和未完成的工具调用都属于同一轮；压缩和临时筛选共用这个边界。
export function startsTurn(history: readonly AgentMessage[], index: number) {
  const prev = history[index - 1];
  return history[index].role === "user" && prev?.role === "assistant" &&
    !prev.content.some(part => part.type === "toolCall");
}
