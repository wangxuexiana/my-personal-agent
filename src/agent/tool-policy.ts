import type { Agent } from "@earendil-works/pi-agent-core";
import { scopedKind, type MemoryKind } from "../memory/memory-manager.ts";
import { recoveryToolAllowed } from "../tasks/recovery.ts";
import { describeSchedule } from "../tasks/schedules.ts";
import type { SessionManager } from "../storage/session-manager.ts";
import type { Task } from "../storage/task-store.ts";

type Policy = "allow" | "require_intent" | "confirm" | "deny";
export type ReviewMode = "ask" | "auto" | "full";
export const reviewLabels = { ask: "逐项确认", auto: "自动审查", full: "完全访问" } as const;

const automaticReads = new Set(["web_search", "web_fetch", "list_workspace", "read_file", "read_document"]);

// 只对原本需要弹窗的调用分级。新增工具没有明确归类时，自动模式仍询问。
export function needsConfirmation(mode: ReviewMode, name: string, args: Record<string, unknown>) {
  if (mode === "full") return false;
  if (mode !== "auto") return true;
  if (automaticReads.has(name)) return false;
  if (name === "mcp_list_tools") return args.server !== undefined; // 连接服务可能启动本机进程
  if (name === "browser_run") {
    const steps = args.steps;
    return steps !== undefined && (!Array.isArray(steps) || !steps.every(step => step?.action === "wait"));
  }
  return true;
}

// 在这里配置每个工具。未列出的新工具默认禁止。
export const toolPolicies: Record<string, Policy> = {
  search_project_history: "allow",
  gitlab_commits:"confirm", gitlab_merge_requests:"confirm", gitlab_issues:"confirm",
  gitlab_mr_comments:"confirm", gitlab_work_brief:"confirm",
  list_workspace: "confirm", read_file: "confirm", write_file: "confirm", edit_file: "confirm", run_command: "confirm",
  web_search: "confirm", web_fetch: "confirm", browser_run: "confirm",
  read_document: "confirm", create_document: "confirm", mcp_list_tools: "confirm", mcp_call_tool: "confirm",
  feishu_search_messages: "confirm", feishu_search_docs: "confirm", feishu_read_doc: "confirm", feishu_edit_doc: "confirm",
  feishu_list_events: "confirm", feishu_create_event: "confirm", feishu_update_event: "confirm", feishu_delete_event: "confirm",
  feishu_get_bot_info: "allow", feishu_today_agenda: "require_intent",
  list_files: "allow", search_history: "allow", memory_history: "allow", list_schedules: "allow", read_skill: "allow",
  get_todos: "allow", update_todos: "allow",
  spawn_agent: "allow", list_agents: "allow", wait_agent: "allow", send_message: "allow", cancel_agent: "allow",
  save_memory: "require_intent", create_schedule: "require_intent",
  update_schedule: "confirm", pause_schedule: "confirm", delete_schedule: "confirm",
};

export type Confirmation = { taskId: number; tool: string; args: object; current?: object };
export type PolicyOptions = {
  policies?: Record<string, Policy>;
  confirmTool?: (request: Confirmation, signal?: AbortSignal) => Promise<boolean>;
};

// 仅识别用户本人这次的直接请求。没有明确规则的工具不能靠猜测放行。
function hasIntent(name: string, text: string) {
  if (name === "feishu_today_agenda") {
    // “今天有哪些安排？”本身是查询，允许问号。示例和否定表达不能触发个人查询。
    if (/举例|例如|假如|如果|假设|示例|怎么查|如何|不要|不用|别|无需|禁止|不必|请勿/.test(text)) return false;
    const question = text.trim().replace(/^(?:请问|请|麻烦|帮我|你|给我|能否|可以|再)+/, "");
    if (!/(今天|今日|今晚|今早)/.test(question) || !/(安排|日历|日程|会议|开会|行程|有会)/.test(question)) return false;
    return /^(查|看|列|读|告诉我|总结|整理|汇总|显示|获取|分析|检查|打开|提醒我)/.test(question)
      || /^(我|今天|今日|今晚|今早|飞书).*(哪些|有啥|什么|有没有|几个|几场|几点|吗|[?？])/.test(question);
  }
  if (/举例|例如|假如|如果|假设|示例|怎么|如何|[?？]/.test(text)) return false;
  const request = text.trim().replace(/^(?:请|麻烦|帮我|你|给我|能否|可以|再)+/, "");
  if (name === "save_memory") {
    // “请记住以后不要用术语”仍是保存请求，“不要记住”才是否定保存。
    if (/(?:别|不要|不用|无需|不必|不能|不想|请勿|禁止|不许).{0,6}(?:记住|记下|记录|记忆|保存|存入)/.test(text)) return false;
    return /^(?:记住|记下|记到|存入记忆|保存到记忆|以后|今后|往后|从现在起|默认)/.test(request);
  }
  if (name === "create_schedule") {
    if (/(?:别|不要|不用|无需|不必|不能|不想|请勿|禁止|不许|不再|取消).{0,10}(?:创建|建|设|添加|安排|提醒|定时|通知|叫我)/.test(text)) return false;
    return /^(?:创建|新建|设置|添加|安排|设定|新增|设)(?:一个|个|一条|条)?.{0,24}(?:定时任务|提醒|闹钟)/.test(request)
      || /^(?:每天|每日|每周|每月|每隔|每个|今天|明天|后天|早上|上午|下午|晚上|\d).{0,30}(?:提醒我|叫我|通知我)/.test(request)
      || /^提醒我.{0,24}(?:每天|每周|每月|明天|后天|点|分钟|小时|\d+:\d+)/.test(request);
  }
  return false;
}

const block = (reason: string) => ({ block: true, reason: reason + "不要重试，请告知用户。" });

// 本人私聊只开放明确列出的能力，不能通过私聊确认本地操作或把任务转派给其他助手。
export const feishuTools = new Set(["feishu_today_agenda", "feishu_get_bot_info", "search_history",
  "get_todos", "update_todos", "read_skill", "list_schedules", "save_memory", "create_schedule"]);

export function createToolGuard(task: Task, recovering: boolean, store: SessionManager, options: PolicyOptions,
  previous?: Agent["beforeToolCall"], mode: ReviewMode = "ask"): NonNullable<Agent["beforeToolCall"]> {
  const refused = new Set<string>();
  return async (ctx, signal) => {
    const name = ctx.toolCall.name;
    if (task.source === "feishu" && !feishuTools.has(name)) return block("飞书私聊未开放此工具。");
    const args = ctx.args as Record<string, unknown>;
    let policy = options.policies?.[name] ?? toolPolicies[name];
    if (!policy || policy === "deny") return block("工具策略禁止本次操作。");
    const prior = await previous?.(ctx, signal);
    if (prior?.block) return prior;
    const user = ctx.context.messages.findLast(m => m.role === "user");
    const text = !user ? "" : typeof user.content === "string" ? user.content
      : user.content.filter(p => p.type === "text").map(p => p.text).join("");
    const tool = ctx.context.tools?.find(t => t.name === name);
    const reads: string[] = tool && "reads" in tool && typeof tool.reads === "function" ? tool.reads(args) : [];
    if (reads.some(key => options.policies?.[key] === "deny" || refused.has(key))) {
      return block("简报涉及已禁止或本轮已拒绝的查询。");
    }
    if ((name.startsWith("feishu_") || reads.some(key => key.startsWith("feishu_"))) &&
        /(?:不(?:要|用|必|许)?|别|禁止|无需|请勿)\s*(?:再|去)?(?:查(?:询)?|看|读取|访问|搜(?:索)?|用|结合|包含)?\s*飞书|只(?:查(?:询)?|看|读取|用)\s*gitlab(?!\s*(?:和|与|、|及))/i.test(text)) {
      return block("用户限制了飞书访问范围，本次未读取。");
    }
    const confirmRead = reads.some(key => options.policies?.[key] === "confirm");
    if (confirmRead && policy === "allow") policy = "confirm";
    // 复用时也按照最终写入的记忆类型匹配，不能把共享记忆的执行结果套给项目记忆。
    const effective = name === "save_memory"
      ? { ...args, kind: scopedKind((args.kind ?? "preference") as MemoryKind, text) } : args;
    if ((policy !== "allow" || recovering) && store.tasks.previousResult(task.id, name, effective)) return;
    if (recovering && !recoveryToolAllowed(name)) return block("恢复期间只允许查询和更新本次清单。");
    if (policy === "allow") return;
    if (task.source !== "chat" && !(task.source === "feishu" && policy === "require_intent")) {
      return block("后台任务不能代表用户授权。");
    }
    if (policy === "require_intent") {
      return hasIntent(name, text) ? undefined : block("没有识别到用户本人明确要求这次操作，未执行。");
    }
    if (policy !== "confirm") return block("工具策略禁止本次操作。");
    if (refused.has(name)) return block("用户已经拒绝该操作。");
    const target = ["delete_schedule", "pause_schedule", "update_schedule"].includes(name)
      ? store.schedules.get(Number(args.id)) : undefined;
    if (target && target.project !== store.projectOf(task.session_id)) return block("当前项目没有这条定时任务。");
    // 显式策略、恢复限制、来源和项目检查优先于前台审查模式。
    if (!confirmRead && !options.policies?.[name] && !needsConfirmation(mode, name, args)) return;
    if (!options.confirmTool) return block("当前无法确认，未执行。");
    const approved = await options.confirmTool({ taskId: task.id, tool: name, args: { ...args },
      current: target && describeSchedule(target) }, signal);
    if (approved !== true || signal?.aborted) {
      refused.add(name);
      return block("用户未同意，操作已取消。");
    }
    if (target && store.schedules.get(target.id).version !== target.version) {
      return block("确认期间定时任务已变化，未执行。");
    }
  };
}
