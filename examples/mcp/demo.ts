import { join } from "node:path";
import { Agent, type AgentTool } from "@earendil-works/pi-agent-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { deepSeek } from "../../agent.ts";

// 1. 启动独立的课表进程，通过标准输入输出与它通信。
const client = new Client({ name: "pi-demo", version: "1.0.0" });
try {
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [join(import.meta.dirname, "server.ts")],
  }));

  // 2. 将服务提供的工具说明转成 Pi 认识的格式。这里只演示文本结果。
  const { tools } = await client.listTools();
  console.log("发现工具", tools.map(tool => tool.name));
  const externalTools: AgentTool[] = tools.map(tool => ({
    name: tool.name,
    label: tool.name,
    description: tool.description ?? tool.name,
    parameters: tool.inputSchema,
    async execute(_id, args, signal) {
      // 3. 模型给出参数，真正的查询交给课表进程。
      console.log("调用工具", tool.name, args);
      const request = { name: tool.name, arguments: args as Record<string, unknown> };
      const result = CallToolResultSchema.parse(await client.callTool(request, undefined, { signal }));
      const content = result.content.filter(part => part.type === "text");
      console.log("服务返回", content.map(part => part.text).join(" "));
      return { content, details: {}, isError: result.isError === true };
    },
  }));

  const { models, model } = deepSeek();
  const agent = new Agent({
    initialState: { model, tools: externalTools, systemPrompt: "查询教室时使用工具，只根据结果简短作答。" },
    streamFn: models.streamSimple.bind(models),
  });
  const code = process.argv[2] ?? "CS101";
  await agent.prompt(`${code} 在哪个教室上课？`);
  const reply = agent.state.messages.at(-1);
  if (reply?.role !== "assistant" || reply.stopReason === "error") throw new Error("模型请求失败，请检查 DEEPSEEK_API_KEY 和网络。");
  console.log("助手回答", reply.content.filter(p => p.type === "text").map(p => p.text).join(""));
} finally {
  await client.close();
}
