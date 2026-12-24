import { dataDirectory } from "../../src/paths.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import { decideHeartbeat, type DecisionInput } from "../../src/automation/decision-engine.ts";
import type { AuthenticatedClient } from "../../src/integrations/index.ts";
import { primaryCalendar } from "../../src/integrations/feishu/calendar.ts";
import { createFeishuUserClient, type CalendarQuery } from "../../src/integrations/feishu/client.ts";
import { createCalendarWatcher } from "../../src/integrations/feishu/watcher.ts";
import { MemoryManager } from "../../src/memory/memory-manager.ts";
import { createFeishuChannel } from "../../src/notifications/feishu.ts";
import type { NotificationChannel } from "../../src/notifications/index.ts";
import { createRuntime } from "../../src/app/runtime.ts";
import { DEFAULT_ZONE, localTime } from "../../src/tasks/schedules.ts";

const subject = "Personal Agent 飞书通知联调验收";
const step = "完成 Personal Agent 飞书通知联调验收，核对机器人私信";
const run = promisify(execFile);
type Calendar = AuthenticatedClient<CalendarQuery>;
type Fixture = {
  client: Calendar;
  channel: NotificationChannel;
  create(calendar: string, title: string, start: number): Promise<string>;
  remove(calendar: string, id: string, title: string, start: number): Promise<void>;
  decide(input: DecisionInput, signal: AbortSignal): Promise<unknown>;
};

// 写日程只用于显式 --live 验收，不注册为 Agent 工具。只删除这次创建接口返回的编号。
async function command(action: "create" | "delete", calendar: string, args: string[], data?: object) {
  const task = run("lark-cli", ["calendar", "events", action, "--calendar-id", calendar,
    "--as", "user", "--json", ...args], { windowsHide: true, timeout: 25_000 });
  if (data) task.child.stdin?.on("error", () => {}).end(JSON.stringify(data));
  const output = await task.then(r => r.stdout, e => e.stdout || e.stderr || "{}");
  const result = JSON.parse(output);
  if (!result.ok || result.identity !== "user" || result.dry_run) {
    throw new Error("飞书日程 " + action + " 未确认，错误码 " + (result.error?.code ?? "未知"));
  }
  return result.data;
}

function liveFixture(): Fixture {
  const client = createFeishuUserClient();
  return {
    client, channel: createFeishuChannel(), decide: decideHeartbeat,
    async create(calendar, title, start) {
      const at = (seconds: number) => ({ timestamp: String(seconds), timezone: DEFAULT_ZONE });
      const data = await command("create", calendar, ["--idempotency-key", randomUUID(), "--data", "-"], {
        summary: title, start_time: at(start), end_time: at(start + 600),
        visibility: "private", free_busy_status: "free", need_notification: false, reminders: [],
      });
      const id = data?.event?.event_id;
      if (typeof id !== "string" || !id) throw new Error("未取得新日程编号，请在日历核对 " + title);
      return id;
    },
    async remove(calendar, id, title, start) {
      await command("delete", calendar, ["--event-id", id, "--need-notification", "false"]);
      for (let i = 0; i < 4; i++) {
        const page = await client.request({ type: "instances", calendarId: calendar,
          start: start - 60, end: start + 660 }, AbortSignal.timeout(15_000)) as
          { items?: { event_id?: string; summary?: string; status?: string }[]; has_more?: boolean };
        if (!page.has_more && !(page.items ?? []).some(e =>
          (e.event_id === id || e.summary === title) && e.status !== "cancelled")) return;
        await wait(1500);
      }
      throw new Error("未能确认临时日程已移除，请核对 " + title);
    },
  };
}

async function exercise(fixture: Fixture, live: boolean) {
  const title = subject + "（测试 " + randomUUID().slice(0, 6) + "）";
  const start = Math.ceil(Date.now() / 60_000) * 60 + 900;
  const calendar = await primaryCalendar(fixture.client, AbortSignal.timeout(15_000));
  let id: string | undefined, creating = false, calls = 0, incremental = false;
  // 保留真实分页和同步游标。其他日程（包括同名日程）不进入验收库和模型。
  const isolated: Calendar = { async request(query, signal) {
    const result = await fixture.client.request(query, signal);
    if (query.type !== "changes") return result;
    assert.equal(query.calendarId === calendar, true, "验收时主日历发生变化");
    const page = result as { items?: { event_id: string; summary: string }[] };
    const items = (page.items ?? []).filter(e => id && e.event_id === id && e.summary === title);
    if (items.length && query.params.sync_token) incremental = true;
    return { ...page, items };
  } };
  const r = createRuntime(":memory:", {
    notificationChannel: fixture.channel,
    heartbeat: { dailyLimit: 1, ...(!live && { calendarDebounceMs: 0 }),
      async decide(input, signal) {
        assert.equal(++calls, 1);
        assert.equal(input.calendar?.urgent, true);
        assert.ok(input.content.includes(title));
        console.log("进入决策", input.calendar.context?.method, "候选记忆",
          input.calendar.context?.memories.length, "候选待办", input.calendar.context?.tasks.length);
        return fixture.decide(input, signal);
      } },
  });
  const { project, id: session } = r.current;
  const { memory, tasks, heartbeat: store } = r.sessions;
  const terminal: string[] = [];
  r.subscribe(e => { if (e.type === "heartbeat") terminal.push(e.text); });
  const watcher = createCalendarWatcher(r.sessions.sync, project, () => !creating && !!store.settings().enabled,
    { client: isolated, interval: live ? 10_000 : 50, connect: async () => {} });
  try {
    if (r.heartbeat.quietUntil(Date.now())) throw new Error("当前处于免打扰时间，未创建日程。");
    memory.save(project, "semantic", "验收目标", subject + "需要本人在开始前核对飞书提醒。");
    const task = tasks.create(session, "chat", subject, "interactive")!;
    tasks.start(task);
    tasks.updateTodos(task.id, [{ content: step, status: "in_progress" }]);
    tasks.finish(task.id, "completed");
    r.heartbeat.setCalendarContext(true);
    await r.notifications.enable();
    r.sources.start(watcher);
    await watcher.idle();
    assert.match(watcher.status(), /初始化完成/);
    assert.equal(store.recent(project).length, 0);
    console.log("已建同步基准，准备创建", title);
    creating = true;
    id = await fixture.create(calendar, title, start);
    creating = false;
    console.log("临时日程已创建，等待自动增量同步。");
    const deadline = performance.now() + (live ? 150_000 : 5_000);
    while (performance.now() < deadline) {
      await wait(live ? 500 : 30);
      const row = store.recent(project)[0];
      if (!row || row.state === "pending" || row.state === "checking") continue;
      const deliveries = r.notifications.recent();
      const bot = deliveries.find(d => d.channel === "feishu");
      if (bot && ["pending", "sending", "retry"].includes(bot.status)) continue;
      const assessment = JSON.parse(row.assessment ?? "null");
      const report = { time: localTime(Date.now()), title, incremental, calls, event: row.id, state: row.state,
        decision: row.decision, assessment, message: row.message, deliveries: deliveries.map(d => ({
          channel: d.channel, event: d.event_id, status: d.status, attempts: d.attempts,
          messageId: d.message_id, error: d.error,
        })) };
      console.log(JSON.stringify(report, null, 2));
      assert.equal(incremental, true);
      assert.equal(store.recent(project).length, 1);
      assert.equal(calls, 1);
      assert.equal(row.decision, "NOTIFY", "模型未决定提醒，保留原始判断，不强制发信");
      assert.equal(row.state, "sent");
      assert.equal(assessment.method, live ? "semantic" : "keyword");
      assert.deepEqual(assessment.memories, ["验收目标"]);
      assert.deepEqual(assessment.tasks, [step]);
      assert.ok(assessment.importance && assessment.reason);
      assert.deepEqual(terminal, [row.message]);
      assert.equal(deliveries.length, 2);
      assert.ok(deliveries.every(d => d.event_id === row.id && d.status === "sent"));
      assert.ok(bot?.message_id);
      return report;
    }
    throw new Error("等待闭环超时，" + watcher.status());
  } finally {
    r.sources.stop(watcher.name);
    await watcher.idle();
    try {
      await r.close();
    } finally {
      if (id) {
        await fixture.remove(calendar, id, title, start);
        console.log("监听已停止，已清理临时日程。");
      }
    }
  }
}

const liveRun = process.argv.includes("--live");
test("离线闭环：隔离同名日程，真实调度、决策入库和通知路由，结束后清理", { skip: liveRun }, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2030-01-01T10:00:00+08:00") });
  t.mock.method(MemoryManager.prototype, "rankItems", async () => { throw new Error("离线"); });
  let event: object | undefined;
  const messages: string[] = [];
  await exercise({
    client: { async request(query) {
      if (query.type === "primary") return { calendars: [{ calendar: { calendar_id: "mock" } }] };
      return { has_more: false, sync_token: "cursor", items: event ? [event, { ...event, event_id: "other" }] : [] };
    } },
    async create(_, summary, start) {
      event = { summary, event_id: "own", start_time: { timestamp: String(start) }, end_time: { timestamp: String(start + 600) } };
      return "own";
    },
    async remove(_, id) { assert.equal(id, "own"); event = undefined; },
    async decide() { return { action: "NOTIFY", message: "联调提醒", importance: "high", reason: "验收即将开始" }; },
    channel: { name: "feishu", async self() {
      return { fingerprint: "self", async send(text) { messages.push(text); return "om_offline"; } };
    } },
  }, false);
  assert.equal(event, undefined);
  assert.deepEqual(messages, ["联调提醒"]);
});

if (liveRun) {
  test("真实主日历 → 本地向量检索 → DeepSeek → 本人飞书私信", async () => {
    assert.ok(process.env.DEEPSEEK_API_KEY?.trim(), "缺少 DEEPSEEK_API_KEY");
    const dir = dataDirectory();
    mkdirSync(dir, { recursive: true });
    const report = await exercise(liveFixture(), true);
    const path = join(dir, "feishu-e2e-" + Date.now() + ".json");
    writeFileSync(path, JSON.stringify({ ...report, cleanedUp: true }, null, 2), { flag: "wx" });
    console.log("验收记录", path);
  });
} else {
  console.log("默认仅离线验证。加 --live 将临时创建并删除本人私密日程，调用一次 DeepSeek，按判断向本人发送提醒。");
}
