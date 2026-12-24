import { normalizeContext, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { connectModel, type ModelConnection } from "../models/connection.ts";
import { levels, local, modelFor, validate, type Profile } from "../models/custom.ts";
import { protect } from "./windows-credentials.ts";
import { presets } from "./providers.ts";
import type { SyncStore } from "../storage/sync-store.ts";

type SettingsStore = { sync: Pick<SyncStore, "load" | "commit"> };
const scope = "gui:models:v1";
const initial = { key: "deepseek-flash", level: "off" } as const;
type Choice = { key: string; level: ModelThinkingLevel };
type Settings = {
  custom: Profile[]; sessions: Record<number, Choice>; defaultChoice: Choice; deepseekSecret?: string;
  vendorKeys?: Record<string,string>;
};

function environmentKey(vendor:string) {
  return vendor === "deepseek" ? process.env.DEEPSEEK_API_KEY?.trim() : undefined;
}

export class ChatModels {
  private store: SettingsStore;
  constructor(store: SettingsStore) { this.store = store; }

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
    return connectModel(model, level, () => {
      if (secret) return protect(secret, true);
      if (preset) return environmentKey(preset.vendor);
      return local(new URL(model.baseUrl)) ? "local" : undefined;
    });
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
