import { randomUUID } from "node:crypto";
import { getSupportedThinkingLevels, type Model, type ModelThinkingLevel } from "@earendil-works/pi-ai";

type Mode = "none" | "effort" | "extended" | "deepseek" | "qwen";
export type Profile = {
  key: string; name: string; modelId: string; baseUrl: string;
  api: "openai-completions" | "openai-responses"; mode: Mode;
  contextWindow: number; maxTokens: number; secret?: string;
};

export function local(base: URL) { return ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname); }
function field(value: unknown, limit = 128) {
  if (typeof value !== "string" || !value.trim() || value.length > limit || /[\x00-\x1f]/.test(value)) {
    throw new Error("请检查模型名称、模型 ID 和接口地址。");
  }
  return value.trim();
}
export function validate(input: Record<string, unknown>, previous?: Profile): Profile {
  const api = input.api, mode = input.mode as Mode;
  if (api !== "openai-completions" && api !== "openai-responses") throw new Error("请选择支持的接口协议。");
  if (!["none", "effort", "extended", "deepseek", "qwen"].includes(mode) ||
      (api === "openai-responses" && ["deepseek", "qwen"].includes(mode))) throw new Error("请检查推理方式。");
  const base = URL.parse(field(input.baseUrl, 512));
  if (!base || !(base.protocol === "https:" || (local(base) && base.protocol === "http:")) ||
      base.username || base.password || base.search || base.hash || /\/(chat\/completions|responses)\/*$/i.test(base.pathname)) {
    throw new Error("请填写 HTTPS 基础地址，不含密钥、参数或接口后缀。本机服务也可使用 HTTP。");
  }
  const baseUrl = base.href.replace(/\/+$/, "");
  const modelId = field(input.modelId);
  if (/\s/.test(modelId)) throw new Error("模型 ID 不能包含空格。");
  const contextWindow = Number(input.contextWindow), maxTokens = Number(input.maxTokens);
  if (!Number.isSafeInteger(contextWindow) || contextWindow < 8192 || contextWindow > 10000000 ||
      !Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > contextWindow) {
    throw new Error("上下文长度应在 8192 到 10000000 之间，最大输出不能超过上下文长度。");
  }
  return { key: previous?.key ?? randomUUID(), name: field(input.name, 64), api, mode, modelId, baseUrl, contextWindow, maxTokens };
}

export function modelFor(p: Profile): Model<Profile["api"]> {
  const { mode } = p;
  const common = {
    provider: "gui-" + p.key, id: p.modelId, name: p.name, input: ["text" as const],
    baseUrl: p.baseUrl, contextWindow: p.contextWindow, maxTokens: p.maxTokens,
    cost: { input:0, output:0, cacheRead:0, cacheWrite:0 }, reasoning: mode !== "none",
    thinkingLevelMap: {
      minimal: null, low: mode === "qwen" ? null : "low", medium: ["qwen","deepseek"].includes(mode) ? null : "medium",
      high: "high", xhigh: mode === "extended" ? "xhigh" : null, max: mode === "deepseek" ? "max" : null,
      off: ["deepseek","qwen"].includes(mode) ? undefined : null,
    },
  };
  if (p.api === "openai-responses") return { ...common, api:p.api };
  return { ...common, api: p.api, compat: {
    supportsStore:false, supportsStrictMode:false, supportsReasoningEffort:mode !== "qwen",
    maxTokensField: new URL(p.baseUrl).hostname === "api.openai.com" ? "max_completion_tokens" : "max_tokens",
    thinkingFormat: mode === "deepseek" || mode === "qwen" ? mode : "openai",
    requiresReasoningContentOnAssistantMessages: mode === "deepseek",
  }};
}

export function levels(p: Profile) {
  if (p.mode === "none") return ["off"] as ModelThinkingLevel[];
  // 通用兼容接口的第一项沿用服务端默认值，因此不传推理参数。
  return ["off" as const, ...getSupportedThinkingLevels(modelFor(p)).filter(l => l !== "off")];
}
