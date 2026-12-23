import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// 虚构课表。只有这个独立进程知道教室信息。
const rooms = new Map([["CS101", "明理楼 302"], ["CS205", "知行楼 416"]]);
const server = new McpServer({ name: "classroom", version: "1.0.0" });
server.registerTool("find_room", {
  description: "按课号查教室，例如 CS101。",
  inputSchema: { code: z.string() },
}, ({ code }) => {
  const room = rooms.get(code.trim().toUpperCase());
  return { content: [{ type: "text", text: room ?? "查不到这个课号" }] };
});

await server.connect(new StdioServerTransport());
