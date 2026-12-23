import type { CalendarChange } from "../calendar-changes.ts";

export type SourceEvent = {
  source: string;
  type: string;
  id: string;
  content: string;
  timestamp: number;
  fileName?: string;
  calendar?: CalendarChange;
};

export interface EventSource {
  name: string;
  description?: string;
  start(emit: (event: Omit<SourceEvent, "source">) => void | boolean, fail: (error: Error) => void): void;
  stop(): void;
}

// 插件只负责发现变化。Runtime 统一给事件标记来源、转发事件、管理插件的生命周期。
export function createEventSources(receive: (event: SourceEvent) => void | boolean, onStop?: (name: string) => void) {
  const active = new Map<string, { source: EventSource }>();

  function stop(name: string) {
    const entry = active.get(name);
    if (!entry) return false;
    active.delete(name);
    onStop?.(name);
    try { entry.source.stop(); }
    catch (error) { console.error("[事件源] 停止失败", name, error); }
    return true;
  }

  function start(source: EventSource) {
    const { name } = source;
    if (active.has(name)) throw new Error(name + " 已启动，请先停止原来的监听。");
    const entry = { source };
    active.set(name, entry);
    // 即使同名插件已经重启，旧监听器迟到的回调也不能继续发消息。
    const fail = (error: Error) => {
      if (active.get(name) !== entry) return;
      stop(name);
      console.error("[事件源] 已停止", name, error.message);
    };
    try {
      source.start(event => {
        if (active.get(name) !== entry) return false;
        try { return receive({ ...event, source: name }) !== false; }
        catch (error) { console.error("[事件源] 处理事件失败", name, error); return false; }
      }, fail);
    } catch (error) {
      stop(name);
      throw error;
    }
  }

  function stopAll() {
    for (const name of active.keys()) stop(name);
  }

  return { start, stop, stopAll, list: () => Array.from(active.values(), ({ source }) =>
    ({ name: source.name, description: source.description })) };
}
