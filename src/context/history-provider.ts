import type { ContextProvider } from "./context-builder.ts";

// 未压缩的消息由 Pi 原样传递，这里只负责补回旧对话的摘要。
export const historyProvider: ContextProvider = ({ compactor }) => {
  const summary = compactor?.checkpoint.summary;
  if (summary) return "以下是本会话的历史摘要，仅作参考：\n" + summary;
};
