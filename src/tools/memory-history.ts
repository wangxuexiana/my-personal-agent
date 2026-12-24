import type { AgentTool } from "@earendil-works/pi-agent-core";
import { obj, str } from "@earendil-works/pi-schema";
import type { MemoryManager } from "../memory/memory-manager.ts";
import { localTime } from "../tasks/schedules.ts";

const parameters = obj({name:str({description:"要追溯的记忆名称，例如职业", minLength:1})});

export function createMemoryHistoryTool(memory: MemoryManager, project: string) {
  return {
    name:"memory_history", label:"查看记忆变更", parameters,
    description:"按名称查共享记忆和当前项目记忆最近的内容变更，按时间倒序。旧值仅作历史参考。",
    async execute(_id, { name }) {
      const changes = memory.history(project, name).slice(0, 10).map(row => ({
        kind:row.kind, before:row.before_value, after:row.after_value, recorded:localTime(row.created_at),
      }));
      return {content:[{type:"text", text:JSON.stringify(changes)}], details:{count:changes.length}};
    },
  } satisfies AgentTool<typeof parameters>;
}
