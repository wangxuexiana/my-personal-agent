import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { getSupportedThinkingLevels, normalizeContext, type Model, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { streamSimple as completions } from "@earendil-works/pi-ai/api/openai-completions";
import { streamSimple as responses } from "@earendil-works/pi-ai/api/openai-responses";
import { presets } from "./providers.ts";
import type { ModelConnection } from "../subagents.ts";
import type { SessionManager } from "../session-manager.ts";

const scope = "gui:models:v1";
const initial = { key: "deepseek-flash", level: "off" } as const;
type Choice = { key: string; level: ModelThinkingLevel };
type Mode = "none" | "effort" | "extended" | "deepseek" | "qwen";
type Profile = {
  key: string; name: string; modelId: string; baseUrl: string;
  api: "openai-completions" | "openai-responses"; mode: Mode;
  contextWindow: number; maxTokens: number; secret?: string;
};
type Settings = {
  custom: Profile[]; sessions: Record<number, Choice>; defaultChoice: Choice; deepseekSecret?: string;
  vendorKeys?: Record<string,string>;
};

function environmentKey(vendor:string) {
  return vendor === "deepseek" ? process.env.DEEPSEEK_API_KEY?.trim() : undefined;
}

// Windows DPAPI 将密钥绑定到当前登录用户。只通过标准输入传递，不放进命令行或日志。
function protect(value: string, decrypt = false) {
  if (process.platform !== "win32") throw new Error("本机密钥保存需要 Windows。");
  const script = `$ErrorActionPreference='Stop'
    Add-Type -AssemblyName System.Security
    $bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd())
    $out=[Security.Cryptography.ProtectedData]::${decrypt ? "Unprotect" : "Protect"}($bytes,$null,'CurrentUser')
    [Console]::Write([Convert]::ToBase64String($out))`;
  const ps = join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const result = spawnSync(ps, ["-NoProfile", "-NonInteractive", "-Command", script], {
    input: decrypt ? value : Buffer.from(value).toString("base64"), encoding: "utf8", windowsHide: true, timeout: 8000,
  });
  if (result.status || !result.stdout) throw new Error("无法使用 Windows 密钥保护，请重新录入密钥。");
  return decrypt ? Buffer.from(result.stdout, "base64").toString() : result.stdout;
}

function local(base: URL) { return ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname); }
function field(value: unknown, limit = 128) {
  if (typeof value !== "string" || !value.trim() || value.length > limit || /[\x00-\x1f]/.test(value)) {
    throw new Error("请检查模型名称、模型 ID 和接口地址。");
  }
  return value.trim();
}
function validate(input: Record<string, unknown>, previous?: Profile): Profile {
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

function modelFor(p: Profile): Model<Profile["api"]> {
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

function levels(p: Profile) {
  if (p.mode === "none") return ["off"] as ModelThinkingLevel[];
  // 通用兼容接口的第一项沿用服务端默认值，因此不传推理参数。
  return ["off" as const, ...getSupportedThinkingLevels(modelFor(p)).filter(l => l !== "off")];
}

export class ChatModels {
  private store: SessionManager;
  constructor(store: SessionManager) { this.store = store; }

  private load() {
    const row = this.store.sync.load(scope);
    const settings: Settings = row ? JSON.parse(row.state) : { custom:[], sessions:{}, defaultChoice:initial };
    // 老版本只保存了一把 DeepSeek 密钥，沿用已加密的值。
    if (settings.deepseekSecret) {
      settings.vendorKeys = { deepseek:settings.deepseekSecret, ...settings.vendorKeys };
      delete settings.deepseekSecret;
    }
    return { settings, revision:row?.revision ?? 0 };
  }

  view(id: number) {
    const { settings:s, revision } = this.load();
    const builtin = Array.from(presets.values(), ({ model, ...preset }) => {
      const hasKey = !!s.vendorKeys?.[preset.vendor], env = !!environmentKey(preset.vendor);
      return { ...preset, name:model.name, modelId:model.id, baseUrl:model.baseUrl,
        builtin:true as const, hasKey, env, ready:hasKey || env };
    });
    const custom = s.custom.map(({ secret, ...p }) => ({
      ...p, builtin:false as const, hasKey:!!secret, env:false, ready:!!secret || local(new URL(p.baseUrl)), levels:levels(p),
    }));
    const profiles = [...builtin, ...custom];
    const choice = s.sessions[id] ?? initial;
    const active = profiles.find(p => p.key === choice.key)!;
    return { profiles, choice, active, defaultChoice:s.defaultChoice, revision };
  }

  update(id: number, input: Record<string, unknown>) {
    const { settings:s, revision } = this.load();
    if (input.revision !== revision) throw new Error("模型设置已变更，请重新打开设置。");
    const previous = s.custom.find(p => p.key === input.key);
    const preset = typeof input.key === "string" ? presets.get(input.key) : undefined;
    if (input.key && !previous && !preset) throw new Error("模型配置已删除。");
    if (input.action === "model.save") {
      const firstSetup = !this.view(id).profiles.some(p => p.ready);
      const key = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
      if (key && (!/^[\x21-\x7e]+$/.test(key) || key.length > 4096)) throw new Error("请检查 API Key 格式。");
      if (preset) {
        // 预设永远使用服务端目录中的厂商和地址，浏览器不能指定密钥的发送目标。
        const secrets = s.vendorKeys ??= {};
        if (input.clearKey === true) delete secrets[preset.vendor];
        else {
          if (key) secrets[preset.vendor] = protect(key);
          if (!secrets[preset.vendor] && !environmentKey(preset.vendor)) throw new Error("请填写厂商 API Key。");
          if (input.activate === true && (s.sessions[id] ?? initial).key !== preset.key) {
            s.sessions[id] = { key:preset.key, level:s.defaultChoice.key === preset.key ? s.defaultChoice.level : preset.levels[0] };
          }
        }
      } else {
        const profile = validate(input, previous);
        if (previous?.secret && previous.baseUrl !== profile.baseUrl && !key && !input.clearKey) {
          throw new Error("地址已改变，请重新输入密钥，或清除原密钥。");
        }
        const secret = key ? protect(key) : input.clearKey ? undefined : previous?.secret;
        if (!secret && !local(new URL(profile.baseUrl))) throw new Error("请为远程服务填写 API Key。");
        if (this.view(id).profiles.some(p => p.key !== profile.key && p.name === profile.name)) throw new Error("请使用不同的显示名称。");
        s.custom = s.custom.filter(p => p.key !== profile.key);
        s.custom.push({ ...profile, secret });
        for (const choice of [s.defaultChoice, ...Object.values(s.sessions)]) {
          if (choice.key === profile.key && !levels(profile).includes(choice.level)) choice.level = "off";
        }
        if (input.activate === true && s.sessions[id]?.key !== profile.key) s.sessions[id] = { key:profile.key, level:"off" };
      }
      if (firstSetup && input.activate === true && !input.clearKey) s.defaultChoice = s.sessions[id] ?? initial;
    } else if (input.action === "model.delete") {
      if (!previous || preset) throw new Error("只能删除自定义模型。");
      s.custom = s.custom.filter(p => p.key !== previous.key);
      for (const [session, choice] of Object.entries(s.sessions)) if (choice.key === previous.key) delete s.sessions[Number(session)];
      if (s.defaultChoice.key === previous.key) s.defaultChoice = initial;
    } else if (input.action === "model.select") {
      const p = this.view(id).profiles.find(p => p.key === input.key);
      if (!p || !p.levels.includes(input.level as ModelThinkingLevel)) throw new Error("该模型不支持这个推理强度。");
      if (!p.ready) throw new Error("请先配置厂商 API Key。");
      s.sessions[id] = { key:p.key, level:input.level as ModelThinkingLevel };
    } else if (input.action === "model.default") s.defaultChoice = s.sessions[id] ?? initial;
    else throw new Error("未知模型操作。");
    this.store.sync.commit(scope, revision, s, () => {});
  }

  initialize(id: number) {
    const { settings:s, revision } = this.load();
    if (s.defaultChoice.key === initial.key && s.defaultChoice.level === initial.level) return;
    s.sessions[id] = s.defaultChoice;
    this.store.sync.commit(scope, revision, s, () => {});
  }

  connection(id: number): ModelConnection {
    const { settings:s } = this.load();
    const { key, level } = s.sessions[id] ?? initial;
    const preset = presets.get(key);
    const custom = s.custom.find(p => p.key === key);
    if (!preset && !custom) throw new Error("找不到已选的模型。");
    const model = preset?.model ?? modelFor(custom!);
    const secret = preset ? s.vendorKeys?.[preset.vendor] : custom?.secret;
    let apiKey: string | undefined;
    return { model, thinkingLevel:level, streamFn: async (_model, context, options) => {
      apiKey ??= secret ? protect(secret, true) : preset ? environmentKey(preset.vendor) :
        local(new URL(model.baseUrl)) ? "local" : undefined;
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

  async test(id: number, revision: unknown) {
    if (this.load().revision !== revision) throw new Error("模型设置已变化，请重新测试。");
    const { model, streamFn, thinkingLevel } = this.connection(id);
    const context = normalizeContext({ messages:[{ role:"user", content:"Reply OK", timestamp:Date.now() }] });
    const stream = await streamFn(model, context, { signal:AbortSignal.timeout(30000), maxTokens:64,
      reasoning:thinkingLevel === "off" ? undefined : thinkingLevel });
    const reply = await stream.result();
    if (!["stop","length"].includes(reply.stopReason)) {
      const code = reply.errorMessage?.match(/\b(400|401|403|404|429|5\d\d)\b/)?.[1];
      throw new Error("测试失败" + (code ? "（" + code + "）" : "") + "，请检查密钥、账户余额和模型访问权限。");
    }
    return { ok:true };
  }
}
