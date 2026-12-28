import { createModels, getSupportedThinkingLevels, type Api, type Model, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { moonshotaiCnProvider } from "@earendil-works/pi-ai/providers/moonshotai-cn";
import { minimaxCnProvider } from "@earendil-works/pi-ai/providers/minimax-cn";
import { zaiProvider } from "@earendil-works/pi-ai/providers/zai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";

const catalog = createModels();
for (const provider of [deepseekProvider(), moonshotaiCnProvider(), zaiProvider(), minimaxCnProvider(),
  openaiProvider(), anthropicProvider(), googleProvider()]) catalog.setProvider(provider);

// 普通百炼 API Key 使用北京地域的兼容接口，不能用千问 Token Plan 的地址。
function qwen(id: string, name: string, reasoning = true): Model<"openai-completions"> {
  return {
    provider:"dashscope", id, name, api:"openai-completions", input:["text"],
    baseUrl:"https://dashscope.aliyuncs.com/compatible-mode/v1",
    cost:{ input:0, output:0, cacheRead:0, cacheWrite:0 }, contextWindow:64000, maxTokens:8000,
    reasoning, compat:{ thinkingFormat:"qwen", supportsReasoningEffort:false, supportsStore:false,
      supportsStrictMode:false, maxTokensField:"max_tokens" },
  };
}

type Preset = {
  key:string; vendor:string; vendorName:string; model:Model<Api>; toggle:boolean; levels:ModelThinkingLevel[];
};
export const presets = new Map<string, Preset>();

function register(vendor:string, vendorName:string, entries:(string | Model<Api>)[]) {
  for (const entry of entries) {
    let model = typeof entry === "string" ? catalog.getModel(vendor, entry) : entry;
    if (!model) throw new Error("找不到预设模型 " + entry);
    // 复用 GLM 的模型能力和协议，普通按量计费密钥走通用开放平台。
    if (vendor === "zai") model = { ...model, provider:"bigmodel", baseUrl:"https://open.bigmodel.cn/api/paas/v4" };
    const key = vendor === "deepseek" ? model.id : model.provider + ":" + model.id;
    const toggle = model.reasoning && model.api === "openai-completions" &&
      (model as Model<"openai-completions">).compat?.supportsReasoningEffort === false;
    const levels: ModelThinkingLevel[] = toggle ? ["off", "high"] : getSupportedThinkingLevels(model);
    presets.set(key, { key, vendor:model.provider, vendorName, model, levels, toggle });
  }
}

register("deepseek", "DeepSeek", ["deepseek-flash", "deepseek-v4-pro"]);
register("dashscope", "通义千问", [qwen("qwen-plus","Qwen Plus"), qwen("qwen-flash","Qwen Flash"), qwen("qwen-max","Qwen Max",false)]);
register("moonshotai-cn", "Kimi", ["kimi-k2.6", "kimi-k3", "kimi-k3.1-pro"]);
register("zai", "智谱 GLM", ["glm-4.7", "glm-5.2", "glm-5.3"]);
register("minimax-cn", "MiniMax", ["MiniMax-M2.7", "MiniMax-M3", "MiniMax-M3.1-Flash"]);
register("openai", "OpenAI", ["gpt-5.4-mini", "gpt-5.4", "gpt-5.5", "gpt-6.2-sol", "gpt-4.1"]);
register("anthropic", "Anthropic · Claude", ["claude-sonnet-4-6", "claude-haiku-4-5", "claude-opus-4-6"]);
register("google", "Google · Gemini", ["gemini-flash-latest", "gemini-pro-latest", "gemini-flash-lite-latest"]);
