import type { DatabaseSync } from "node:sqlite";
import { DateTime } from "luxon";
import { localDate, type PersonalIntent } from "../automation/personal-intent.ts";
import { DEFAULT_ZONE, localTime } from "../tasks/schedules.ts";
import { transaction } from "./transaction.ts";

type Item = {
  id: number; session: number; kind: "promise" | "waiting" | "weekly" | "reminder";
  title: string; owner: string | null; day: string | null; at: number | null; until: number | null;
  progress: number; paused: number; done: number | null; anchor: number | null;
};
type Settings = { enabled: boolean; morning: string; evening: string; limit: number };
type Notice = { id: number; text: string; sent: number; seen: number };
const defaults: Settings = { enabled: true, morning: "", evening: "", limit: 6 };
const label = (i: Item) => i.owner ? i.owner + "的" + i.title : i.title;

export class PersonalStore {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS personal_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL,
        session INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        kind TEXT NOT NULL, title TEXT NOT NULL, owner TEXT, day TEXT, at INTEGER, until INTEGER,
        anchor INTEGER, progress INTEGER NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0, done INTEGER
      );
      CREATE INDEX IF NOT EXISTS personal_due ON personal_items(project,done,at);
      CREATE TABLE IF NOT EXISTS personal_settings(project TEXT PRIMARY KEY, config TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS personal_notices (
        id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, item INTEGER REFERENCES personal_items(id) ON DELETE CASCADE,
        occurrence TEXT NOT NULL, text TEXT NOT NULL, sent INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 0,
        UNIQUE(project,occurrence)
      );
      CREATE INDEX IF NOT EXISTS personal_inbox ON personal_notices(project,sent);
      CREATE TRIGGER IF NOT EXISTS remove_personal_briefs BEFORE DELETE ON personal_items BEGIN
        UPDATE personal_notices SET text='关联事项已移除，简报内容已清除。',seen=1
          WHERE project=OLD.project AND item IS NULL AND instr(text,OLD.title)>0;
      END;
    `);
  }

  settings(project: string): Settings {
    const row = this.db.prepare("SELECT config FROM personal_settings WHERE project=?").get(project);
    return row ? JSON.parse(String(row.config)) : { ...defaults };
  }

  configure(project: string, config: Settings) {
    const { enabled, morning, evening, limit } = config;
    if (typeof enabled !== "boolean" || ![morning,evening].every(t => typeof t === "string" && /^(?:([01]\d|2[0-3]):[0-5]\d)?$/.test(t))
      || !Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error("检查简报时间和每日提醒上限（1 到 50 次）。");
    this.db.prepare("INSERT OR REPLACE INTO personal_settings VALUES(?,?)")
      .run(project, JSON.stringify({ enabled, morning, evening, limit }));
  }

  private items(project: string, now: number) {
    return this.db.prepare(`SELECT * FROM personal_items WHERE project=? AND done IS NULL AND (until IS NULL OR until>?)
      ORDER BY at IS NULL,at,id DESC`).all(project, now) as Item[];
  }

  unread(project: string) {
    return Number(this.db.prepare("SELECT count(*) n FROM personal_notices WHERE project=? AND seen=0").get(project)!.n);
  }

  view(project: string, now = Date.now()) {
    const notices = this.db.prepare("SELECT id,text,sent,seen FROM personal_notices WHERE project=? ORDER BY id DESC LIMIT 30")
      .all(project) as Notice[];
    const completed = this.db.prepare("SELECT * FROM personal_items WHERE project=? AND done IS NOT NULL ORDER BY done DESC LIMIT 10")
      .all(project) as Item[];
    return { settings: this.settings(project), items: this.items(project, now), completed, notices };
  }

  markRead(project: string, through: number) {
    this.db.prepare("UPDATE personal_notices SET seen=1 WHERE project=? AND id<=?").run(project, through);
  }

  change(project: string, id: number, action: string, now = Date.now(), time?: string) {
    transaction(this.db, () => {
      const item = this.items(project, now).find(i => i.id === id);
      if (!item) throw new Error("事项已变化，请重新打开任务与日程。");
      switch (action) {
        case "schedule": {
          const at = DateTime.fromISO(time ?? "", { zone: DEFAULT_ZONE });
          if (!at.isValid || at.toFormat("yyyy-MM-dd'T'HH:mm") !== time || at.toMillis() <= now)
            throw new Error("请指定将来的提醒时间。");
          this.db.prepare("UPDATE personal_items SET at=?,anchor=?,day=NULL,paused=0 WHERE id=?")
            .run(at.toMillis(), at.toMillis(), id);
          break;
        }
        case "done": this.db.prepare("UPDATE personal_items SET done=?,at=NULL WHERE id=?").run(now, id); break;
        case "remove": this.db.prepare("DELETE FROM personal_items WHERE id=?").run(id); break;
        case "pause": this.db.prepare("UPDATE personal_items SET paused=1 WHERE id=?").run(id); break;
        case "resume": {
          const at = item.kind === "weekly" ? this.nextWeek(item, now) : item.at;
          this.db.prepare("UPDATE personal_items SET paused=0,at=? WHERE id=?").run(at, id);
          break;
        }
        case "later": this.delay(item, now, 60); break;
        default: throw new Error("未知事项操作。");
      }
    });
  }

  private delay(item: Item, now: number, minutes: number) {
    const at = Math.max(now, item.at ?? 0) + minutes * 60000;
    this.db.prepare("UPDATE personal_items SET at=?,day=NULL,paused=0 WHERE id=?").run(at, item.id);
    return localTime(at);
  }

  private nextWeek(item: Item, now: number) {
    const week = 7 * 86400000;
    const anchor = item.anchor!;
    return anchor + Math.max(0, Math.floor((now - anchor) / week) + 1) * week;
  }

  // 由聊天事务调用，和本轮消息、任务回执一起提交。找不到对应事项时交回普通聊天。
  respond(project: string, session: number, intent: PersonalIntent, now: number) {
    if (intent.type === "invalid") return intent.reason;
    if (intent.type === "brief") return this.brief(project, now, "事项简报", intent.period);
    const items = this.items(project, now);
    if (intent.type === "add") {
      const { kind, title, owner, day, at, until } = intent;
      if (items.some(i => i.kind === kind && i.title === title && i.owner === (owner ?? null)
        && i.at === (at ?? null) && i.day === (day ?? null))) return "已有相同事项，未重复添加。";
      this.db.prepare(`INSERT INTO personal_items(project,session,kind,title,owner,day,at,until,anchor)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(project, session, kind, title, owner ?? null, day ?? null,
          at ?? null, until ?? null, kind === "weekly" ? at! : null);
      if (kind === "promise") return "已记入项目事项，暂不提醒。可在「任务与日程」中查看或标记完成。";
      if (day) return "已记下 " + day + " 的事项。具体几点提醒？例如「上午九点」。";
      const what = kind === "weekly" ? "每周提醒，下次" : kind === "waiting" ? "如果还没有收到记录，将询问一次，时间" : "提醒时间";
      return what + "为 " + localTime(at!) + "（北京时间）。仅在项目内提醒，静默时段顺延。";
    }
    if (intent.type === "time") {
      const pending = items.filter(i => i.session === session && i.day && !i.paused);
      if (!pending.length) return;
      if (pending.length > 1) return "有多项提醒待补充时间，请在「任务与日程」中分别设置。";
      const item = pending[0];
      const at = DateTime.fromISO(item.day!, { zone: DEFAULT_ZONE }).set(intent.clock).toMillis();
      if (at <= now) return "这个时间已经过去，请重新指定时间。";
      this.db.prepare("UPDATE personal_items SET at=?,day=NULL WHERE id=?").run(at, item.id);
      return "已设置「" + item.title + "」的提醒，时间为 " + localTime(at) + "（北京时间）。";
    }
    const matches = items.filter(i => {
      if (intent.type === "stop" || intent.type === "delay")
        return (i.at || i.day || i.kind !== "promise") && label(i).includes(intent.subject);
      if (intent.type === "received") return i.kind === "waiting" && i.owner === intent.owner && i.title === intent.subject;
      if (intent.type === "progress") return i.kind === "weekly" && i.title.startsWith(intent.subject);
      return i.kind !== "waiting" && i.kind !== "weekly" && i.title.includes(intent.subject);
    });
    if (!matches.length) return;
    if (matches.length > 1) return "有多项记录与这句话相关，请在「任务与日程」中选择，暂未修改。";
    const item = matches[0];
    if (intent.type === "stop") {
      this.db.prepare("UPDATE personal_items SET paused=1 WHERE id=?").run(item.id);
      return "已停止提醒「" + label(item) + "」。事项仍保留，可在「任务与日程」恢复。";
    }
    if (intent.type === "delay") {
      if (item.day || item.paused) return "这条提醒已暂停或缺少时间，请先在「任务与日程」设置时间。";
      return "「" + label(item) + "」已推迟到 " + this.delay(item, now, intent.minutes) + "（北京时间）。";
    }
    if (intent.type === "progress") {
      this.db.prepare("UPDATE personal_items SET progress=progress+1 WHERE id=?").run(item.id);
      return "已记录「" + label(item) + "」的第 " + (item.progress + 1) + " 个里程碑。";
    }
    this.db.prepare("UPDATE personal_items SET done=?,at=NULL WHERE id=?").run(now, item.id);
    return "已完成「" + label(item) + "」，不会再提醒。";
  }

  private brief(project: string, now: number, title: string, period: "day" | "week" | "month" = "day") {
    const start = localDate(now).startOf(period).toMillis();
    const done = this.db.prepare("SELECT * FROM personal_items WHERE project=? AND done BETWEEN ? AND ? ORDER BY done DESC")
      .all(project, start, now) as Item[];
    const open = this.items(project, now).filter(i => !i.paused);
    return [title + " · " + localTime(now).slice(0,10), "已完成 " + done.length + " 项，待跟进 " + open.length + " 项",
      ...done.slice(0, 5).map(i => "已完成 · " + label(i)),
      ...open.slice(0, 8).map(i => (i.kind === "waiting" ? "待确认" : "待办") + " · " + label(i)
        + (i.at ? "（" + localTime(i.at).slice(5,16) + "）" : i.day ? "（时间待补充）" : ""))].join("\n");
  }

  // 到期、写入收件箱和推进下次时间在同一事务完成。关机错过多个周期只补一次。
  tick(project: string, now: number, onMorning?:(occurrence:string)=>void) {
    const { enabled, morning, evening, limit } = this.settings(project);
    if (!enabled) return [];
    const today = localDate(now);
    const hhmm = today.toFormat("HH:mm");
    const slots = Object.entries({ morning, evening }).filter(([,time]) => time && hhmm >= time);
    const key = today.toISODate()!;
    const due = this.db.prepare(`SELECT * FROM personal_items WHERE project=? AND done IS NULL AND paused=0
      AND at<=? AND (until IS NULL OR until>?) ORDER BY at,id`);
    const sent = this.db.prepare("SELECT 1 FROM personal_notices WHERE project=? AND occurrence=?");
    if (!due.get(project, now, now) && slots.every(([slot]) => sent.get(project, key + "/" + slot))) return [];
    return transaction(this.db, () => {
      let left = limit - Number(this.db.prepare("SELECT count(*) n FROM personal_notices WHERE project=? AND sent>=?")
        .get(project, today.startOf("day").toMillis())!.n);
      const messages: string[] = [];
      const publish = (id: number | null, occurrence: string, text: string) => {
        if (left <= 0) return;
        if (this.db.prepare("INSERT OR IGNORE INTO personal_notices(project,item,occurrence,text,sent) VALUES(?,?,?,?,?)")
          .run(project, id, occurrence, text, now).changes) {
          messages.push(text);
          if (occurrence===key+"/morning") onMorning?.(occurrence);
          left--;
        }
      };
      for (const item of due.all(project, now, now) as Item[]) {
        if (left <= 0) break;
        publish(item.id, item.id + "/" + item.at, item.kind === "waiting"
          ? "尚未看到" + label(item) + "的记录，是否已收到？" : "提醒 · " + label(item));
        const at = item.kind === "weekly" ? this.nextWeek(item, now) : null;
        this.db.prepare("UPDATE personal_items SET at=? WHERE id=?").run(at, item.id);
      }
      for (const [slot] of slots) {
        const occurrence = key + "/" + slot;
        if (left > 0 && !sent.get(project, occurrence))
          publish(null, occurrence, this.brief(project, now, slot === "morning" ? "早间简报" : "晚间回顾"));
      }
      return messages;
    });
  }

  appendMorning(project:string, occurrence:string, detail:string) {
    return this.db.prepare(`UPDATE personal_notices SET text=text||char(10)||char(10)||?,seen=0
      WHERE project=? AND occurrence=? AND item IS NULL AND text LIKE '早间简报%'`)
      .run(detail,project,occurrence).changes===1;
  }
}
