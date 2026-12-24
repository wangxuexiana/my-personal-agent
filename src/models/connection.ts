import type { AgentState, StreamFn } from "@earendil-works/pi-agent-core";
import type { Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { streamSimple as completions } from "@earendil-works/pi-ai/api/openai-completions";
import { streamSimple as responses } from "@earendil-works/pi-ai/api/openai-responses";

export type ModelConnection = { model: AgentState["model"]; streamFn: StreamFn; thinkingLevel?: AgentState["thinkingLevel"] };

// 绑定模型与凭据读取函数。真正发请求时再取密钥，并禁止重定向到其他地址。
export function connectModel(model: ModelConnection["model"], level: ModelThinkingLevel,
  readKey: () => string | undefined): ModelConnection {
  let apiKey: string | undefined;
  return { model, thinkingLevel: level, streamFn: async (_model, context, options) => {
    apiKey ??= readKey();
    if (!apiKey) throw new Error("请先在模型设置中填写 API Key。");
    const request = { ...options, apiKey, maxRetries:0,
      fetch: (url: Parameters<typeof fetch>[0], init?: RequestInit) => fetch(url, { ...init, redirect:"error" }) };
    if (model.api === "anthropic-messages") {
      const api = await import("@earendil-works/pi-ai/api/anthropic-messages");
      return api.streamSimple(model as Model<"anthropic-messages">, context, request);
    }
    if (model.api === "google-generative-ai") {
      const api = await import("@earendil-works/pi-ai/api/google-generative-ai");
      return api.streamSimple(model as Model<"google-generative-ai">, context, request);
    }
    return model.api === "openai-responses" ? responses(model as Model<"openai-responses">, context, request) :
      completions(model as Model<"openai-completions">, context, request);
  }};
}
