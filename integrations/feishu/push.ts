import { execFile } from "node:child_process";
import { promisify } from "node:util";

export const eventType = "calendar.calendar.event.changed_v4";

// 推送只负责唤醒同步。通知里的标题、指令或时间都不直接进入数据库和模型。
export function calendarHandler(calendarId: string, wake: () => void) {
  return (event: { calendar_id?: string }) => {
    if (event.calendar_id === calendarId) wake();
  };
}

export async function connectCalendar(calendarId: string, signal: AbortSignal,
  wake: () => void, status: (message: string) => void) {
  const appId = process.env.FEISHU_APP_ID?.trim(), appSecret = process.env.FEISHU_APP_SECRET?.trim();
  if (!appId || !appSecret) return status("未配置长连接凭证，仅定时同步");
  const { stdout } = await promisify(execFile)("lark-cli", ["auth", "status", "--json"],
    { signal, windowsHide: true, timeout: 10_000 });
  if (JSON.parse(stdout).appId !== appId) return status("应用与 CLI 不一致，仅定时同步");
  const { EventDispatcher, WSClient, LoggerLevel } = await import("@larksuiteoapi/node-sdk");
  signal.throwIfAborted();
  const eventDispatcher = new EventDispatcher({ loggerLevel: LoggerLevel.error })
    .register({ [eventType]: calendarHandler(calendarId, wake) });
  const ready = () => { status("长连接已就绪，请确保已订阅日程变更"); wake(); };
  const ws = new WSClient({
    appId, appSecret, loggerLevel: LoggerLevel.error, autoReconnect: true,
    onReady: ready, onReconnected: ready,
    onReconnecting: () => status("长连接重连中，定时同步仍在运行"),
    onError: () => status("长连接异常，定时同步仍在运行"),
  });
  signal.addEventListener("abort", () => ws.close({ force: true }), { once: true });
  status("正在连接飞书");
  await ws.start({ eventDispatcher });
}
