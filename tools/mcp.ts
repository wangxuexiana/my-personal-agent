import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { action } from "./action.ts";

type Server = { command?: string; args?: string[]; cwd?: string; url?: string; tokenEnv?: string };
function configuration(file: string): Map<string, Server> {
  let raw;
  try { raw = readFileSync(file, "utf8"); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw err;
  }
  const servers = JSON.parse(raw.replace(/^\uFEFF/, "")).mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) throw new Error("缺少 mcpServers 对象。");
  return new Map(Object.entries(servers));
}

export function mcpTools(file: string) {
  // 启动时固定服务端配置。模型只能提供逻辑名和调用参数，不能指定启动命令或地址。
  let servers: Map<string, Server>;
  let invalid = false;
  try { servers = configuration(file); }
  catch { invalid = true; servers = new Map(); }

  async function invoke(name: string | undefined, signal: AbortSignal, call?: { tool: string; args: Record<string, unknown> }) {
    if (invalid) throw new Error("mcp.json 配置不可用，请修正后重启。");
    if (!name) return { servers: [...servers.keys()] };
    const server = servers.get(name);
    if (!server || !!server.command === !!server.url) throw new Error("未知服务或 MCP 配置有误。");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const client = new Client({ name: "personal-agent", version: "1.0" });
    let endSession: (() => Promise<void>) | undefined;
    try {
      let transport;
      if (server.url) {
        const url = new URL(server.url);
        if (url.username || url.password || !(url.protocol === "https:" ||
          (url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)))) throw new Error("MCP 地址需要 HTTPS 或本地 HTTP。");
        const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
        const token = server.tokenEnv ? process.env[server.tokenEnv] : undefined;
        if (server.tokenEnv && !token) throw new Error("MCP 认证环境变量未设置。");
        const remote = new StreamableHTTPClientTransport(url, { requestInit: { redirect: "error",
          headers: token ? { Authorization: "Bearer " + token } : {} } });
        transport = remote;
        endSession = () => remote.terminateSession();
      } else {
        const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
        transport = new StdioClientTransport({ command: server.command!, args: server.args,
          cwd: resolve(dirname(file), server.cwd ?? "."), stderr: "ignore" });
      }
      signal.throwIfAborted();
      await client.connect(transport, { signal, timeout: 12000 });
      const tools = [];
      let cursor: string | undefined;
      do {
        const list = await client.listTools({ cursor }, { signal });
        tools.push(...list.tools);
        cursor = list.nextCursor;
      } while (cursor && tools.length < 200 && tools.length > 0);
      if (!call) return tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
      if (!tools.some(tool => tool.name === call.tool)) throw new Error("该服务没有注册此工具。");
      const { CallToolResultSchema } = await import("@modelcontextprotocol/sdk/types.js");
      const result = CallToolResultSchema.parse(await client.callTool({ name: call.tool, arguments: call.args }, undefined, { signal }));
      if (result.isError) throw new Error("MCP 服务执行失败，请核对参数和服务状态。");
      return result.structuredContent ?? result.content.filter(c => c.type === "text").map(c => c.text);
    } catch (error) {
      signal.throwIfAborted();
      // SDK 异常可能带认证头、远端响应或进程参数，不回填原始报错。
      if (error instanceof Error && /^(MCP 地址|MCP 认证|该服务没有|MCP 服务执行)/.test(error.message)) throw error;
      throw new Error("MCP 请求未能确认，请检查服务配置和参数。写入类操作请先核实结果。");
    } finally {
      if (!signal.aborted) await endSession?.().catch(() => {});
      await client.close();
    }
  }
  const server = str({ minLength: 1, maxLength: 128 });
  return [
    action("mcp_list_tools", "查询 MCP 工具", "不传 server 列出本机配置的服务名，传入后连接并查询工具和参数。",
      obj({ server: opt(server) }), ({ server }, signal) => invoke(server, signal)),
    action("mcp_call_tool", "调用 MCP 工具", "按列表中的服务、工具名和 JSON 对象字符串调用一次。", obj({
      server, tool: str({ minLength: 1 }), argumentsJson: str({ maxLength: 30000 }),
    }), ({ server, tool, argumentsJson }, signal) => {
      const args = JSON.parse(argumentsJson);
      if (!args || Array.isArray(args) || typeof args !== "object") throw new Error("工具参数必须是 JSON 对象。");
      return invoke(server, signal, { tool, args });
    }),
  ];
}
