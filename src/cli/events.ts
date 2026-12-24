import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { labels, type MemoryKind } from "../memory/memory-manager.ts";

export function createTerminalListener() {
  // 一条助手消息可以分很多段到达，只在第一段前打印一次“助手 >”。
  let printing = false;

  return (event: AgentEvent) => {
    switch (event.type) {
      case "message_update": {
        const part = event.assistantMessageEvent;
        if (part.type !== "text_delta" || !part.delta) break;
        if (!printing) process.stdout.write("助手 > ");
        process.stdout.write(part.delta);
        printing = true;
        break;
      }

      case "message_end": {
        const message = event.message;
        if (message.role !== "assistant") break;
        if (printing) {
          process.stdout.write("\n");
          printing = false;
        } else {
          // 有些模型只给出完整消息。仅在没收到文字片段时补打正文。
          const text = message.content.filter(part => part.type === "text").map(part => part.text).join("");
          if (text) console.log("助手 >", text);
          else if (message.stopReason === "stop") console.log("助手 > 本轮没有返回文字。");
        }
        if (message.stopReason === "error") {
          console.error(message.errorMessage?.startsWith("[上下文预算]") ? message.errorMessage :
            "模型请求失败，请检查网络、密钥和账户余额。");
        }
        break;
      }

      case "tool_execution_start":
        if (event.toolName === "update_todos" || event.toolName === "get_todos") break;
        console.log(`[请求] ${event.toolName}(${JSON.stringify(event.args)})`);
        break;

      case "tool_execution_end": {
        if (event.isError) {
          const reason = event.result.content[0]?.text ?? "工具执行出错";
          console.error(`[失败] ${event.toolName} · ${reason}`);
        } else if (event.result.details?.replayed) {
          console.log(`[复用上次结果] ${event.toolName}，没有重复执行。`);
        } else if (event.toolName === "update_todos" || event.toolName === "get_todos") {
          console.log(event.result.content[0].text);
        } else if (event.toolName === "spawn_agent" || event.toolName === "list_agents") {
          console.log(`[子任务] ${event.result.content[0].text}`);
        } else if (event.toolName === "save_memory") {
          if (event.result.details.pending) {
            console.log("[记忆待确认]", event.result.content[0].text);
            break;
          }
          const { name, value, kind } = event.result.details;
          console.log(`[已更新${labels[kind as MemoryKind]}] ${name}：${value}`);
        } else {
          const count = event.result.details?.count;
          console.log(`[成功] ${event.toolName}` + (typeof count === "number" ? ` · 共 ${count} 项` : ""));
        }
        break;
      }
    }
  };
}

// 可选的第二个监听器。等整次执行结束再打印顺序，避免把事件名插进回答。
export function createEventTrace() {
  const steps: string[] = [];
  return (event: AgentEvent) => {
    if (event.type === "message_update") steps.push(`message_update ${event.assistantMessageEvent.type}`);
    else if (event.type === "message_start" || event.type === "message_end") steps.push(`${event.type} ${event.message.role}`);
    else steps.push(event.type);

    if (event.type === "agent_end") {
      console.error("[事件顺序]\n" + steps.join("\n"));
      steps.length = 0;
    }
  };
}
