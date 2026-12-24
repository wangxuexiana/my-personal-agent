import type { AgentTool } from "@earendil-works/pi-agent-core";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { ModelConnection } from "../models/connection.ts";
import type { SubagentScheduler } from "../agent/subagents.ts";

const request = obj({
  role: oneOf(["general", "explorer"], { description: "general 分析给定材料，explorer 只读查询项目目录" }),
  task: str({ description: "一项可独立完成的具体任务，包括期望返回什么" }),
  context: opt(str({ description: "仅提供完成任务所需的背景或材料" })),
});
const id = str({ description: "spawn_agent 返回的任务编号" });
const target = obj({ id });
const instruction = obj({ id, message: str({ description: "要补充给子助手的要求" }) });

function reply(data: object) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }], details: {} };
}

export function createSubagentTools(tasks: SubagentScheduler, getModel: () => ModelConnection) {
  return [
    {
      name: "spawn_agent", label: "创建子任务", parameters: request,
      description: "派给独立子助手，立即返回任务编号和状态。子助手没有主会话历史、记忆和委派权限。用 wait_agent 取结果。",
      async execute(_callId, args, signal) {
        return reply(tasks.spawn(args, getModel(), signal));
      },
    } satisfies AgentTool<typeof request>,
    {
      name: "list_agents", label: "查看子任务", parameters: obj({}),
      description: "列出当前会话的子任务编号、角色、任务、状态和最近调用的工具。",
      async execute() {
        return reply(tasks.list());
      },
    } satisfies AgentTool,
    {
      name: "wait_agent", label: "等待子任务", parameters: target,
      description: "按编号等待一个子任务结束并取得最终结果，其他任务继续执行。可同时等待多个编号，每次调用传一个。",
      async execute(_callId, { id }, signal) {
        const job = await tasks.wait(id, signal);
        if (job.status !== "completed") throw new Error(`任务 ${id}：${job.result ?? "已取消。"}`);
        return reply(job);
      },
    } satisfies AgentTool<typeof target>,
    {
      name: "send_message", label: "追加子任务指令", parameters: instruction,
      description: "给排队中或运行中的子助手追加指令，在下一次请求模型时生效。",
      async execute(_callId, { id, message }) {
        return reply(tasks.send(id, message));
      },
    } satisfies AgentTool<typeof instruction>,
    {
      name: "cancel_agent", label: "取消子任务", parameters: target,
      description: "仅停止指定编号的子任务。已结束的任务保留原状态。",
      async execute(_callId, { id }) {
        return reply(tasks.cancel(id));
      },
    } satisfies AgentTool<typeof target>,
  ];
}
