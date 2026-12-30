import { dirname, join } from "node:path";
import { registerIntegrations, type Integration } from "../integrations/index.ts";
import { browserTool } from "../tools/browser.ts";
import { documentTools } from "../tools/documents.ts";
import { mcpTools } from "../tools/mcp.ts";
import { webTools } from "../tools/web.ts";
import { workspaceTools } from "../tools/workspace.ts";

// 只组装前台对话的扩展工具。机器人、子任务和后台任务各自限制可用工具。
export function registerChatTools(plugins: readonly Integration[], database: string, workspace?: string) {
  const { tools, startSources, projectTools } = registerIntegrations(plugins);
  const chatTools = [...tools];
  if (workspace) {
    chatTools.push(...workspaceTools(workspace), ...documentTools(workspace),
      ...webTools, browserTool, ...mcpTools(join(dirname(database), "mcp.json")));
  }
  if (new Set(chatTools.map(tool => tool.name)).size !== chatTools.length) throw new Error("外部工具名称重复。");
  return { chatTools, startSources, projectTools };
}
