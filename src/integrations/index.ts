import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { EventSource } from "../automation/sources/index.ts";
import type { SyncStore } from "../storage/sync-store.ts";

// 只读请求由 Connector 构造，身份在创建客户端时固定。
export interface AuthenticatedClient<Query = string> {
  request(query: Query, signal: AbortSignal): Promise<unknown>;
}

// 一个应用可以只提供工具，也可以在进入指定项目时创建监听器。
// 监听器沿用 EventSource 的 start / stop，切换项目和退出由 Runtime 统一停止。
export interface Integration {
  name: string;
  tools: readonly AgentTool<any>[];
  projectTools?(project:string, store:SyncStore): readonly AgentTool<any>[];
  eventSources?(project: string): readonly EventSource[];
}

export function registerIntegrations(plugins: readonly Integration[]) {
  const names = new Set<string>();
  const tools: AgentTool<any>[] = [];
  for (const plugin of plugins) {
    if (names.has(plugin.name)) throw new Error("重复注册应用：" + plugin.name);
    names.add(plugin.name);
    for (const tool of plugin.tools) {
      if (!tool.name.startsWith(plugin.name + "_")) throw new Error("工具名需要应用前缀：" + tool.name);
      if (tools.some(t => t.name === tool.name)) throw new Error("重复注册工具：" + tool.name);
      tools.push(tool);
    }
  }

  function startSources(project: string, start: (source: EventSource) => void) {
    for (const plugin of plugins) {
      try {
        for (const source of plugin.eventSources?.(project) ?? []) {
          start({
            name: plugin.name + ":" + source.name, description: source.description,
            start: (emit, fail) => source.start(emit, fail), stop: () => source.stop(),
          });
        }
      } catch {
        console.error("[应用] %s 的事件源启动失败。", plugin.name);
      }
    }
  }
  function projectTools(project:string, store:SyncStore) {
    return plugins.flatMap(plugin=>(plugin.projectTools?.(project,store)??[]).map(tool=>{
      if(!tool.name.startsWith(plugin.name+"_")) throw new Error("工具名需要应用前缀："+tool.name);
      return tool;
    }));
  }
  return { tools, startSources, projectTools };
}
