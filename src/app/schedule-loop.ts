import type { SessionManager } from "../storage/session-manager.ts";
import { SCAN_MS, type Schedule } from "../tasks/schedules.ts";

// 扫描只负责判断到期和错过策略。进入队列后仍要检查计划版本和暂停状态。
export function startScheduleLoop(sessions: Pick<SessionManager, "schedules" | "findTaskSession">,
  unavailable: (id: number) => boolean, submit: (plan: Schedule) => void) {
  function scanSchedules() {
    const now = Date.now();
    try {
      for (const plan of sessions.schedules.due(now)) {
        // 已排队的任务在准点扫描时就已到达，等执行位置不算错过。
        const id = sessions.findTaskSession("cron:" + plan.id);
        if (id !== undefined && unavailable(id)) continue;
        // 给十秒轮询留出五秒抖动余量，以免正常触发被当作错过。
        if (plan.missed === "skip" && now - plan.nextRunAt! > SCAN_MS + 5000) {
          sessions.schedules.advance(plan, now, true);
          continue;
        }
        submit(plan);
      }
    } catch (error) {
      console.error("[定时检查] 下轮将再次检查。", error);
    }
  }

  scanSchedules();
  const timer = setInterval(scanSchedules, SCAN_MS);
  timer.unref();
  return () => clearInterval(timer);
}
