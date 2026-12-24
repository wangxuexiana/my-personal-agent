import type { DatabaseSync } from "node:sqlite";
import { CronExpressionParser } from "cron-parser";
import { DateTime, IANAZone } from "luxon";

export const DEFAULT_ZONE = "Asia/Shanghai";
export const SCAN_MS = 10_000;
export type ScheduleInput = {
  name: string; prompt: string; cron?: string; at?: string;
  timezone?: string; missed?: "catch_up" | "skip";
};
export type Schedule = {
  project: string;
  id: number; name: string; prompt: string; cron: string | null; at: string | null;
  timezone: string; missed: "catch_up" | "skip"; enabled: number;
  nextRunAt: number | null; lastRunAt: number | null; version: number;
};

export function localTime(ms: number, timezone = DEFAULT_ZONE) {
  return DateTime.fromMillis(ms, { zone: timezone }).toFormat("yyyy-MM-dd HH:mm:ss");
}

export function describeSchedule(s: Schedule) {
  return {
    id: s.id, name: s.name, prompt: s.prompt, timezone: s.timezone,
    ...(s.cron ? { cron: s.cron } : { at: s.at }),
    missed: s.missed, status: s.enabled ? "启用" : s.nextRunAt === null ? "已结束" : "暂停",
    nextRunAt: s.enabled && s.nextRunAt !== null ? localTime(s.nextRunAt, s.timezone) : null,
    lastRunAt: s.lastRunAt === null ? null : localTime(s.lastRunAt, s.timezone),
  };
}

function nextCron(cron: string, timezone: string, now: number) {
  if (cron.split(/\s+/).length !== 5) throw new Error("请用五段 Cron，例如每天八点是 0 8 * * *。");
  try {
    return CronExpressionParser.parse(cron, { currentDate: new Date(now), tz: timezone }).next().getTime();
  } catch {
    throw new Error("Cron 无效或没有下一次执行时间。");
  }
}

function validate(input: ScheduleInput, now: number) {
  const name = input.name.trim(), prompt = input.prompt.trim();
  const timezone = input.timezone?.trim() ?? DEFAULT_ZONE;
  const cron = input.cron?.trim() || null, at = input.at?.trim() || null;
  const missed = input.missed ?? "catch_up";
  if (!name || !prompt) throw new Error("名称和任务内容不能为空。");
  if (!IANAZone.isValidZone(timezone)) throw new Error("时区无效，请用 Asia/Shanghai 等 IANA 时区。");
  if (!!cron === !!at) throw new Error("周期任务填 cron，一次性任务填 at，只能选一个。");
  let nextRunAt: number;
  if (cron) nextRunAt = nextCron(cron, timezone, now);
  else {
    const value = at!.replace(" ", "T");
    const time = DateTime.fromISO(value, { zone: timezone });
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d)?$/.test(value) || !time.isValid ||
        time.toFormat("yyyy-MM-dd'T'HH:mm:ss") !== (value.length === 16 ? value + ":00" : value)) {
      throw new Error("请提供该时区真实存在的本地时间 YYYY-MM-DD HH:mm[:ss]。");
    }
    nextRunAt = time.toMillis();
    if (nextRunAt <= now) throw new Error("一次性任务的时间必须在未来。");
  }
  return { name, prompt, timezone, cron, at, missed, nextRunAt };
}

export class ScheduleStore {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS schedules (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, prompt TEXT NOT NULL,
        cron TEXT, at TEXT, timezone TEXT NOT NULL, missed TEXT NOT NULL CHECK(missed IN ('skip','catch_up')),
        enabled INTEGER NOT NULL DEFAULT 1, nextRunAt INTEGER, lastRunAt INTEGER,
        version INTEGER NOT NULL DEFAULT 1, CHECK((cron IS NULL) <> (at IS NULL))
      );
      CREATE INDEX IF NOT EXISTS schedule_due ON schedules(enabled, nextRunAt);
    `);
    if (!db.prepare("PRAGMA table_info(schedules)").all().some(c => c.name === "project")) {
      db.exec("ALTER TABLE schedules ADD COLUMN project TEXT NOT NULL DEFAULT '默认'");
    }
  }

  list() {
    return this.db.prepare("SELECT * FROM schedules ORDER BY id").all() as Schedule[];
  }

  get(id: number) {
    const s = this.db.prepare("SELECT * FROM schedules WHERE id = ?").get(id) as Schedule | undefined;
    if (!s) throw new Error("找不到这个定时任务，请先查列表。");
    return s;
  }

  create(input: ScheduleInput, now = Date.now(), project = "默认") {
    const s = validate(input, now);
    const row = this.db.prepare(`INSERT INTO schedules(name,prompt,cron,at,timezone,missed,nextRunAt,project)
      VALUES(?,?,?,?,?,?,?,?)`).run(s.name, s.prompt, s.cron, s.at, s.timezone, s.missed, s.nextRunAt, project);
    return this.get(Number(row.lastInsertRowid));
  }

  update(id: number, patch: Partial<ScheduleInput>, now = Date.now()) {
    const old = this.get(id);
    const replaceTime = patch.cron !== undefined || patch.at !== undefined;
    const s = validate({
      name: patch.name ?? old.name, prompt: patch.prompt ?? old.prompt,
      timezone: patch.timezone ?? old.timezone, missed: patch.missed ?? old.missed,
      cron: replaceTime ? patch.cron : old.cron ?? undefined,
      at: replaceTime ? patch.at : old.at ?? undefined,
    }, now);
    const next = replaceTime || s.timezone !== old.timezone ? s.nextRunAt : old.nextRunAt;
    this.db.prepare(`UPDATE schedules SET name=?,prompt=?,cron=?,at=?,timezone=?,missed=?,nextRunAt=?,
      enabled=?,version=version+1 WHERE id=?`)
      .run(s.name, s.prompt, s.cron, s.at, s.timezone, s.missed, next, old.nextRunAt === null ? 1 : old.enabled, id);
    return this.get(id);
  }

  pause(id: number, paused: boolean, now = Date.now()) {
    const s = this.get(id);
    if (s.nextRunAt === null) throw new Error("一次性任务已结束，请另设执行时间。");
    if (Boolean(s.enabled) === !paused) return s;
    // 主动暂停期间不补跑。恢复周期任务时，从现在重新计算。
    const next = !paused && s.cron ? nextCron(s.cron, s.timezone, now) : s.nextRunAt;
    if (!paused && next <= now) throw new Error("一次性任务时间已过，请先修改时间。");
    this.db.prepare("UPDATE schedules SET enabled=?,nextRunAt=?,version=version+1 WHERE id=?")
      .run(Number(!paused), next, id);
    return this.get(id);
  }

  remove(id: number) {
    const s = this.get(id);
    this.db.prepare("DELETE FROM schedules WHERE id=?").run(id);
    return s;
  }

  due(now: number) {
    return this.db.prepare("SELECT * FROM schedules WHERE enabled=1 AND nextRunAt<=? ORDER BY nextRunAt,id")
      .all(now) as Schedule[];
  }

  // 拿到执行名额时才领取。版本已变化表示排队时被改过，或另一个进程已领取。
  advance(s: Schedule, now: number, skip = false) {
    const next = s.cron ? nextCron(s.cron, s.timezone, now) : null;
    const result = this.db.prepare(`UPDATE schedules SET nextRunAt=?, enabled=?, lastRunAt=?, version=version+1
      WHERE id=? AND enabled=1 AND version=? AND nextRunAt<=?`)
      .run(next, Number(next !== null), skip ? s.lastRunAt : now, s.id, s.version, now);
    return result.changes === 1;
  }
}
