// 接收人由本机登录身份决定。调用者只能提交纯文本和这条通知的固定编号。
export interface NotificationChannel {
  name: "feishu";
  self(signal: AbortSignal): Promise<{
    fingerprint: string;
    isSender?(openId: string): boolean;
    send(text: string, uuid: string, signal: AbortSignal): Promise<string>;
  }>;
}

export class DeliveryError extends Error {
  retryAfter?: number;
  constructor(message: string, retryAfter?: number) {
    super(message);
    this.retryAfter = retryAfter;
  }
}
