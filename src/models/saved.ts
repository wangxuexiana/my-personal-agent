import { createHash } from "node:crypto";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { connectModel, type ModelConnection } from "./connection.ts";
import { levels, local, modelFor, type Profile } from "./custom.ts";
import { protect } from "./windows-credentials.ts";
import { presets } from "./providers.ts";
import type { SyncStore } from "../storage/sync-store.ts";

type SettingsStore = { sync: Pick<SyncStore, "load" | "commit"> };
export const scope = "gui:models:v1";
export const initial = { key: "deepseek-flash", level: "off" } as const;
type Choice = { key: string; level: ModelThinkingLevel };
type Settings = {
  custom: Profile[]; sessions: Record<number, Choice>; defaultChoice: Choice; deepseekSecret?: string;
  vendorKeys?: Record<string,string>;
};

export function environmentKey(vendor:string) {
  return vendor === "deepseek" ? process.env.DEEPSEEK_API_KEY?.trim() : undefined;
}

export class LearningModelError extends Error {}
export type LearningModel = Choice & { name:string; host:string; fingerprint:string };

// 后台授权固定到选中的模型、服务地址和密钥。切换聊天不改变已授权的目标。
export class SavedModels {
  protected store: SettingsStore;
  constructor(store: SettingsStore) { this.store = store; }

  protected load() {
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

  connection(id: number): ModelConnection {
    const { settings:s } = this.load();
    return this.connect(s, s.sessions[id] ?? initial);
  }

  private connect(s: Settings, { key, level }: Choice): ModelConnection {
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

  private binding(s: Settings, choice: Choice): LearningModel {
    const { key, level } = choice;
    const p = presets.get(key);
    const custom = s.custom.find(c => c.key === key);
    if (!p && !custom) throw new LearningModelError("学习模型已删除，请重新开启自动学习。");
    const model = p?.model ?? modelFor(custom!);
    const secret = p ? s.vendorKeys?.[p.vendor] : custom?.secret;
    const env = p && !secret && environmentKey(p.vendor);
    if (!secret && !env && !(custom && local(new URL(custom.baseUrl)))) throw new LearningModelError("请先配置模型密钥。");
    const fingerprint = createHash("sha256").update(JSON.stringify([
      key, level, model.id, model.baseUrl, model.api, custom?.mode, secret || env || "local",
    ])).digest("hex");
    return { key, level, name:model.name, host:new URL(model.baseUrl).host, fingerprint };
  }

  bindLearning(id: number, revision: unknown) {
    const current = this.load();
    if (current.revision !== revision) throw new Error("模型已切换，请重新打开记忆与画像。");
    return this.binding(current.settings, current.settings.sessions[id] ?? initial);
  }

  learningConnection(binding: LearningModel) {
    const {settings, revision} = this.load();
    if (this.binding(settings, binding).fingerprint !== binding.fingerprint)
      throw new LearningModelError("学习模型配置已变化，请重新开启自动学习。");
    const connection = this.connect(settings, binding);
    return () => {
      const current = this.load();
      if (current.revision !== revision && this.binding(current.settings, binding).fingerprint !== binding.fingerprint)
        throw new LearningModelError("学习模型配置已变化，请重新开启自动学习。");
      return connection;
    };
  }
}
