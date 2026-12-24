import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { DeliveryError, type NotificationChannel } from "./index.ts";

const run = promisify(execFile);
type Reply = {
  appId?: string; brand?: string;
  identities?: { user?: { available?: boolean; openId?: string }; bot?: { available?: boolean } };
  ok?: boolean; identity?: string; dry_run?: boolean;
  data?: { message_id?: string };
  error?: { code?: number | string; type?: string; retry_after?: number; retry_after_ms?: number };
};

async function cli(args: string[], signal: AbortSignal, text?: string): Promise<Reply> {
  try {
    const child = run("lark-cli", args, { signal, windowsHide: true, maxBuffer: 1024 * 1024 });
    // --text - 从标准输入读字面文本，避免 @文件名、命令行参数和本机进程列表泄漏正文。
    if (text !== undefined) child.child.stdin?.on("error", () => {}).end(text);
    return JSON.parse((await child).stdout);
  } catch (error) {
    signal.throwIfAborted();
    const e = error as { stdout?: string; stderr?: string; code?: string };
    if (e.code === "ENOENT") throw new DeliveryError("未安装 lark-cli。");
    for (const output of [e.stdout, e.stderr]) {
      if (!output) continue;
      try {
        const reply = JSON.parse(output);
        if (reply?.error) return reply;
      } catch { /* 只记归类后的错误，不输出 CLI 原文。 */ }
    }
    throw new DeliveryError("飞书 CLI 未返回有效回执。");
  }
}

function failure(error: Reply["error"]) {
  const code = Number(error?.code);
  const type = error?.type?.toLowerCase();
  if ([429, 99991400, 230020].includes(code) || type === "rate_limit") {
    const delay = Number(error?.retry_after_ms) || Number(error?.retry_after) * 1000;
    return new DeliveryError("飞书限流。", delay > 0 ? delay : 60_000);
  }
  if ([408, 500, 502, 503, 504].includes(code) || type === "network" || type === "timeout") {
    return new DeliveryError("飞书网络或服务暂不可用。", 0);
  }
  return new DeliveryError("请检查飞书机器人发消息权限、应用可用范围和登录状态。" +
    (Number.isSafeInteger(code) ? " 错误码 " + code : ""));
}

export function createFeishuChannel(request = cli): NotificationChannel {
  return {
    name: "feishu",
    async self(signal) {
      const status = await request(["auth", "status", "--json"], signal);
      const openId = status.identities?.user?.openId;
      if (status.brand !== "feishu" || !status.appId || !status.identities?.bot?.available ||
        !status.identities.user?.available || !openId || !/^ou_[a-zA-Z0-9_-]+$/.test(openId)) {
        throw new DeliveryError("请用 lark-cli auth status 确认飞书应用和本人账号都可用。");
      }
      return {
        fingerprint: createHash("sha256").update(JSON.stringify([status.appId, openId])).digest("hex"),
        isSender: id => id === openId,
        async send(text, uuid, signal) {
          const args = ["im", "+messages-send", "--as", "bot", "--user-id", openId,
            "--text", "-", "--idempotency-key", uuid, "--json"];
          // 机器人凭证由 CLI 管理。凭证失效时允许它重新获取一次，绝不切换为用户发信。
          let reply = await request(args, signal, text);
          if (Number(reply.error?.code) === 99991663) reply = await request(args, signal, text);
          if (!reply.ok) throw failure(reply.error);
          const id = reply.data?.message_id;
          if (reply.dry_run || reply.identity !== "bot" || typeof id !== "string" || !/^om_[\w-]+$/.test(id)) {
            throw new DeliveryError("未收到有效的飞书机器人消息编号，请人工核对。");
          }
          return id;
        },
      };
    },
  };
}
