import type { Confirmation } from "../agent/tool-policy.ts";
import type { Commands } from "./router.ts";

export function createApprovals(commands: Commands) {
  // 只有终端本人输入的本地命令能答复，普通聊天消息和模型输出都不能确认。
  let nextApproval = 0;
  let pendingApproval: { id: number; resolve: (yes: boolean) => void } | undefined;
  async function confirmTool(request: Confirmation, signal?: AbortSignal) {
    if (pendingApproval || signal?.aborted) return false;
    const id = ++nextApproval;
    const { promise, resolve } = Promise.withResolvers<boolean>();
    pendingApproval = { id, resolve };
    const cancel = () => resolve(false);
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      console.log(`[等待确认 #${id}] 执行 #${request.taskId} · ${request.tool}`);
      if (request.current) console.log("当前定时任务", JSON.stringify(request.current));
      console.log("请求参数", JSON.stringify(request.args));
      console.log(`同意请输入 /approve ${id}，拒绝请输入 /deny ${id}。`);
      return await promise;
    } finally {
      signal?.removeEventListener("abort", cancel);
      pendingApproval = undefined;
    }
  }

  commands.on("/approve /deny", ({ cmd, name, args }) => {
    if (!pendingApproval || args.length !== 1 || name !== String(pendingApproval.id)) {
      return console.log("没有匹配的待确认操作。");
    }
    pendingApproval.resolve(cmd === "/approve");
  });
  return confirmTool;
}
