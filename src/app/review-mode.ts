import type { ReviewMode } from "../agent/tool-policy.ts";
import type { SyncStore } from "../storage/sync-store.ts";

export function createReviewMode(store: Pick<SyncStore, "load" | "commit">) {
  // 仅保存普通模式。完全访问不写入数据库，切离当前对话就失效。
  const reviewScope = "chat:tool-review";
  const storedReview = store.load(reviewScope);
  let preferred: Exclude<ReviewMode, "full"> = storedReview && JSON.parse(storedReview.state).mode === "ask" ? "ask" : "auto";
  let reviewMode: ReviewMode = preferred;

  function set(mode: unknown, acknowledged = false) {
    if (mode !== "ask" && mode !== "auto" && mode !== "full") throw new Error("未知的工具审查模式。");
    if (mode === "full") {
      if (!acknowledged) throw new Error("请先确认完全访问的风险。");
    } else {
      const row = store.load(reviewScope);
      store.commit(reviewScope, row?.revision ?? 0, { mode }, () => {});
      preferred = mode;
    }
    reviewMode = mode;
  }

  return {
    get current() { return reviewMode; },
    set,
    leaveSession() { reviewMode = preferred; },
  };
}
