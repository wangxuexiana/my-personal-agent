import type { AuthenticatedClient } from "../index.ts";
import { createFeishuClient, createFeishuUserClient } from "./client.ts";
import { todayAgenda } from "./calendar.ts";

// 保留上一版直接传入临时 Token 的用法。通常由启动配置选择客户端。
export function createFeishuConnector(input: AuthenticatedClient | string = createFeishuClient(),
  userClient = createFeishuUserClient()) {
  const botClient = typeof input === "string" ? createFeishuClient({ FEISHU_TENANT_ACCESS_TOKEN: input }) : input;
  return {
    async getBotInfo(cancel?: AbortSignal) {
      const timeout = AbortSignal.timeout(12_000);
      const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout;
      const bot = await botClient.request("/open-apis/bot/v3/info/", signal);
      if (!bot || typeof bot !== "object" ||
          !("app_name" in bot) || typeof bot.app_name !== "string" || !bot.app_name.trim() ||
          !("activate_status" in bot) || typeof bot.activate_status !== "number") {
        throw new Error("飞书未返回有效的机器人名称和状态。");
      }
      return { name: bot.app_name, status: bot.activate_status };
    },
    getTodayAgenda(cancel?: AbortSignal) {
      const timeout = AbortSignal.timeout(20_000);
      return todayAgenda(userClient, cancel ? AbortSignal.any([cancel, timeout]) : timeout);
    },
  };
}
