import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AuthenticatedClient } from "../index.ts";
import { createTenantTokens } from "./tenant-token.ts";

const run = promisify(execFile);

// 凭证由 CLI 管理，模型不能指定身份、命令或账号。
export class ExpiredCalendarCursor extends Error {}

export async function cli(identity: "bot" | "user", args: string[], signal: AbortSignal, params?: object) {
  let result;
  try {
    const pending = run("lark-cli", [...args, "--as", identity, "--json"],
      { signal, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    // 同步游标通过标准输入传递，不出现在命令行或模型上下文里。
    if (params) pending.child.stdin?.on("error", () => {}).end(JSON.stringify(params));
    result = JSON.parse((await pending).stdout);
    // mail +triage 当前版本直接返回分页对象，没有标准的 ok/data 外层。
    if (identity === "user" && args[0] === "mail" && args[1] === "+triage"
      && !result.error && Array.isArray(result.messages)) return result;
  } catch (error) {
    signal.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("未找到 lark-cli，请安装飞书 CLI。");
    const output = error as { stdout?: string; stderr?: string };
    for (const text of [output.stderr, output.stdout]) {
      if (!text) continue;
      try { result = JSON.parse(text); break; } catch { /* 不输出含日历标识的原始错误 */ }
    }
  }
  if (result?.ok === true && (!result.identity || result.identity === identity)) return result.data;
  const code = result?.error?.code;
  if (params && code === 190008) throw new ExpiredCalendarCursor("飞书同步游标已过期。");
  if (typeof code === "number") throw new Error("飞书请求失败，错误码 " + code);
  if (identity === "user") {
    if (args[0] === "api" && args[1] !== "GET" && !args[2]?.endsWith("/search")) {
      throw new Error("飞书写入结果未确认，请检查登录和写权限，核对原记录后再操作。");
    }
    if (/^\/open-apis\/(docs_ai|docx|search|wiki)\//.test(args[2] ?? "")) {
      throw new Error("飞书文档查询失败，请核对用户登录、文档权限和文档编号。");
    }
    if (args[2]?.startsWith("/open-apis/im/") || args[2]?.startsWith("/open-apis/authen/")) {
      throw new Error("飞书个人消息查询失败，请检查 lark-cli 用户登录、消息权限和会话可见范围。");
    }
    throw new Error("飞书个人日历查询失败，请检查网络及用户只读授权。可在终端运行 npm run login:feishu。");
  }
  throw new Error("飞书 CLI 查询失败，请检查 lark-cli auth status 和应用机器人配置。");
}

const cliClient: AuthenticatedClient = {
  request: (path, signal) => cli("bot", ["api", "GET", path], signal),
};

export type CalendarQuery =
  | { type: "primary" }
  | { type: "changes"; calendarId: string; params: { page_size: number; anchor_time?: string; sync_token?: string; page_token?: string } }
  | { type: "instances"; calendarId: string; start: number; end: number };

const eventsPath = (id: string) => "/open-apis/calendar/v4/calendars/" + encodeURIComponent(id) + "/events";

// 仅由本地订阅管理命令调用，不作为模型工具或查询失败时的回退。
export async function changeSubscription(calendarId: string, subscribe: boolean, signal: AbortSignal) {
  const action = subscribe ? "subscription" : "unsubscription";
  await cli("user", ["api", "POST", eventsPath(calendarId) + "/" + action], signal);
}

// 个人查询失败不会降级到机器人。
export function createFeishuUserClient(): AuthenticatedClient<CalendarQuery> {
  return {
    request(query, signal) {
      if (query.type === "changes") {
        return cli("user", ["api", "GET", eventsPath(query.calendarId), "--params", "-"], signal, query.params);
      }
      const args = query.type === "primary"
        ? ["calendar", "calendars", "primary"]
        : ["calendar", "events", "instance_view", "--calendar-id", query.calendarId,
           "--start-time", String(query.start), "--end-time", String(query.end)];
      return cli("user", args, signal);
    },
  };
}

function httpClient(tokens: {
  getToken(signal: AbortSignal): Promise<string>;
  invalidate?(token: string): void;
}): AuthenticatedClient {
  async function read(path: string, signal: AbortSignal, retry: boolean): Promise<unknown> {
    signal.throwIfAborted();
    const token = await tokens.getToken(signal);
    signal.throwIfAborted();
    const response = await fetch("https://open.feishu.cn" + path, {
      headers: { Authorization: "Bearer " + token }, signal, redirect: "error",
    });
    const reply = await response.json().catch(() => null);
    signal.throwIfAborted();
    // 只在凭证遭拒时重取一次。权限不足等其他业务错误不重试，也不切换身份。
    if (tokens.invalidate && (response.status === 401 || reply?.code === 99991663)) {
      tokens.invalidate(token);
      if (retry) return read(path, signal, false);
    }
    if (!response.ok) throw new Error("飞书请求失败，HTTP " + response.status);
    if (typeof reply?.code !== "number") throw new Error("飞书响应无效。");
    if (reply.code !== 0) throw new Error("飞书业务错误，错误码 " + reply.code);
    // 机器人信息接口使用 bot 字段，常规飞书 API 使用 data 字段。
    return reply.data ?? reply.bot;
  }
  return {
    async request(path, signal) {
      if (!path.startsWith("/open-apis/")) throw new Error("请使用飞书开放平台接口路径。");
      return read(path, signal, true);
    },
  };
}

export function createFeishuClient(env: NodeJS.ProcessEnv = process.env): AuthenticatedClient {
  const token = env.FEISHU_TENANT_ACCESS_TOKEN?.trim();
  if (token) return httpClient({ getToken: async () => token });
  const id = env.FEISHU_APP_ID?.trim();
  const secret = env.FEISHU_APP_SECRET?.trim();
  if (!id && !secret) return cliClient;
  if (!id || !secret) throw new Error("请同时配置 FEISHU_APP_ID 和 FEISHU_APP_SECRET。");
  return httpClient(createTenantTokens(id, secret));
}
