import type { AgentMessage } from "@earendil-works/pi-agent-core";

export function userText(message: Extract<AgentMessage, { role: "user" }>) {
  return typeof message.content === "string" ? message.content
    : message.content.filter(p => p.type === "text").map(p => p.text).join("");
}
