import { localTime } from "../tasks/schedules.ts";

export function timeProvider() {
  return "当前北京时间（Asia/Shanghai）：" + localTime(Date.now());
}
