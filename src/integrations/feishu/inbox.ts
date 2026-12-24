import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import type { NotificationChannel } from "../../notifications/index.ts";
import type { SessionManager } from "../../storage/session-manager.ts";
import type { TaskScheduler } from "../../tasks/task-scheduler.ts";
import type { Task } from "../../storage/task-store.ts";

const eventKey = "im.message.receive_v1";
const hash = (...fields: string[]) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
type Envelope = {
  type: string; sender_type: string; sender_id: string; chat_id: string; chat_type: string;
  message_type: string; message_id: string; content: string; reply_to?: string; create_time: string;
};

// CLI 负责长连接和凭证管理。只停止自己的消费进程，不停止其他程序共用的事件总线。
export type FeishuListener = (signal: AbortSignal, receive: (event: unknown) => void,
  status: (state: string) => void, ended: () => void) => void;

export const listenFeishu: FeishuListener = (signal, receive, status, ended) => {
  const child = spawn("lark-cli", ["event", "consume", eventKey, "--as", "bot"], { windowsHide: true });
  child.stdin.on("error", () => {});
  const stop = () => {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 3000);
    timer.unref();
    child.once("close", () => clearTimeout(timer));
  };
  signal.addEventListener("abort", stop, { once: true });
  child.once("error", ended);
  child.once("close", () => {
    signal.removeEventListener("abort", stop);
    if (!signal.aborted) ended();
  });
  createInterface({ input: child.stderr }).on("line", line => {
    if (line.includes("ready event_key=")) status("已订阅本人私聊");
    if (line.includes("feishu-websocket: connected")) status("长连接已就绪");
    if (/disconnect|reconnecting/i.test(line)) status("连接中断，等待重连");
  });
  createInterface({ input: child.stdout }).on("line", line => {
    if (signal.aborted) return;
    let event: unknown;
    try { event = JSON.parse(line); } catch { return; }
    receive(event);
  });
};

export function createFeishuInbox(sessions: SessionManager, scheduler: TaskScheduler,
  channel: NotificationChannel | undefined, listen: FeishuListener, current: () => string,
  execute: (task: Task, signal: AbortSignal, quote?: string) => Promise<string | undefined>) {
  let life: AbortController | undefined;
  let state = "未开启";
  let sessionId: number | undefined;
  const queued = new Set<number>();
  function stop() {
    life?.abort();
    life = undefined;
    // 调度器退出时会直接丢弃等待队列，先结束尚未开始的执行记录。
    for (const id of queued) {
      sessions.tasks.finish(id, "cancelled", "监听已停止");
      sessions.tasks.feishuResult(id, undefined, "监听已停止");
    }
    queued.clear();
    state = "未开启";
  }

  async function start() {
    if (life) return;
    if (!channel) throw new Error("请用 npm run start:feishu 启动。");
    const project = current();
    const controller = life = new AbortController();
    const { signal } = controller;
    state = "正在核对飞书身份";
    const valid = () => !signal.aborted && current() === project;
    function ended() {
      if (!valid()) return;
      stop();
      state = "监听已断开，请检查飞书登录、事件订阅和权限，再用 /inbox on 开启。";
      console.error("[飞书私聊]", state);
    }
    try {
      const self = await channel.self(AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
      if (!valid()) return;
      if (!self.isSender) throw new Error("飞书渠道无法核对发送人。");
      const since = Date.now();
      state = "正在连接";
      listen(signal, value => {
        if (!valid()) return;
        const e = value as Partial<Envelope> | null;
        if (e?.type !== eventKey || e.chat_type !== "p2p" || e.sender_type !== "user" ||
          e.message_type !== "text" || !e.sender_id || !self.isSender?.(e.sender_id) ||
          typeof e.content !== "string" || !e.content.trim() || e.content.trimStart().startsWith("/") ||
          typeof e.chat_id !== "string" || !e.chat_id.startsWith("oc_") ||
          typeof e.message_id !== "string" || !e.message_id.startsWith("om_") ||
          !(Number(e.create_time) >= since)) return;
        const key = hash(self.fingerprint, e.message_id);
        try {
          sessionId = sessions.taskSession("feishu:" + hash(project, self.fingerprint, e.chat_id), project);
          // 与以用户身份搜索历史消息共用学习键。收件去重键仍绑定原应用，避免重放旧任务。
          const learningKey = hash(hash(e.sender_id), e.message_id);
          const task = sessions.tasks.receiveFeishu(sessionId, key, e.content.trim(), learningKey);
          if (!task) return;
          const quote = typeof e.reply_to === "string"
            ? sessions.heartbeat.notifications.quoted(project, self.fingerprint, e.reply_to) : undefined;
          queued.add(task.id);
          scheduler.submit(sessionId, "normal", async () => {
            if (!queued.delete(task.id)) return;
            const checkIdentity = async () => {
              signal.throwIfAborted();
              const account = await channel.self(AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
              if (!valid() || account.fingerprint !== self.fingerprint) {
                if (valid()) ended();
                throw new Error("飞书账号或项目发生变化");
              }
              return account;
            };
            try {
              await checkIdentity();
              const reply = await execute(task, signal, quote);
              const account = await checkIdentity();
              const text = reply || "本次任务没有正常完成，请在电脑上查看 /runs " + task.id + "。";
              // 复用只给本人的机器人通道，不让模型选择收件人，也不依赖主动通知开关。
              const id = await account.send(text, "chat-" + key.slice(0, 40),
                AbortSignal.any([signal, AbortSignal.timeout(20_000)]));
              sessions.tasks.feishuResult(task.id, id);
              console.log("[飞书私聊] 已回复执行 #" + task.id);
            } catch {
              const error = signal.aborted ? "监听已停止" : "执行或回信失败，请核对飞书账号与任务记录";
              sessions.tasks.finish(task.id, "cancelled", error);
              sessions.tasks.feishuResult(task.id, undefined, error);
              console.error("[飞书私聊] 执行 #" + task.id, error);
            }
          });
        } catch {
          console.error("[飞书私聊] 消息入队失败，请核对本地数据库。");
        }
      }, status => {
        if (valid()) {
          state = status;
          console.log("[飞书私聊]", state);
        }
      }, ended);
    } catch (error) {
      if (!valid()) return;
      stop();
      throw error;
    }
  }
  return {
    start, stop, status: () => state,
    history: () => sessions.tasks.feishuHistory(current()),
    waitForIdle: () => sessionId ? scheduler.waitForIdle(sessionId) : Promise.resolve(),
  };
}
