import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Schema, Static } from "@earendil-works/pi-schema";

// 有外部影响的操作串行执行，逐次经过 Runtime 的确认。结果进入聊天历史前限制长度。
export function action<S extends Schema>(name: string, label: string, description: string, parameters: S,
  run: (args: Static<S>, signal: AbortSignal) => Promise<unknown>, timeout = 35_000): AgentTool<S> {
  return { name, label, description, parameters, executionMode: "sequential", replay: "never",
    async execute(_id, args, cancel) {
      const timer = AbortSignal.timeout(timeout);
      const signal = cancel ? AbortSignal.any([cancel, timer]) : timer;
      signal.throwIfAborted();
      const result = await run(args as Static<S>, signal);
      signal.throwIfAborted();
      if (result === undefined) throw new Error("工具未返回有效结果。");
      const raw = typeof result === "string" ? result : JSON.stringify(result);
      const text = raw.length > 12000 ? raw.slice(0, 12000) + "\n[结果过长，已截断]" : raw;
      return { content: [{ type: "text", text: text || "（空）" }], details: {} };
    },
  };
}

export function page(text: string, offset = 0) {
  const part = text.slice(offset, offset + 8000);
  return { text: part, length: text.length, nextOffset: offset + part.length < text.length ? offset + part.length : null };
}
