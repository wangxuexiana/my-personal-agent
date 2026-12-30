import type { DatabaseSync } from "node:sqlite";
import { DateTime } from "luxon";
import { DEFAULT_ZONE } from "../tasks/schedules.ts";
import { userText } from "../context/message-text.ts";
import { words } from "./hybrid-retrieval.ts";
import { temporaryPreference } from "./preference-context.ts";

const date = (now: number) => DateTime.fromMillis(now, {zone:DEFAULT_ZONE}).startOf("day");
type Day = {id:number; day:string; summary:string; topics:string; revision:number; updated_at:number};
type Source = {id:number; text:string};
export type Topic = {quote:string; topic:string};
export function timeRange(query: string, now = Date.now()) {
  const today = date(now);
  const week = today.startOf("week");
  let start = today.minus({days:6}), end = today.plus({days:1});
  if (/上周|上星期/.test(query)) { start = week.minus({weeks:1}); end = week; }
  else if (/本周|这周/.test(query)) start = week;
  else if (/上个月|上月/.test(query)) { end = today.startOf("month"); start = end.minus({months:1}); }
  else if (/今天|今日/.test(query)) start = today;
  else if (/昨天|昨日|前天/.test(query)) {
    start = today.minus({days:query.includes("前天") ? 2 : 1});
    end = start.plus({days:1});
  } else if (!/(?:最近|近|过去) ?(?:7|七) ?天/.test(query)) return;
  return {from:start.toMillis(), until:end.toMillis()};
}

// 只摘录被后台学习处理过的本机本人发言。来源失效立即移除整天的派生正文，下一轮从幸存消息重新整理。
export class DailyMemory {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_daily(
        id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, day TEXT NOT NULL, summary TEXT NOT NULL,
        topics TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL,
        edited INTEGER NOT NULL DEFAULT 0, UNIQUE(project,day));
      CREATE TABLE IF NOT EXISTS memory_daily_sources(
        daily_id INTEGER NOT NULL REFERENCES memory_daily(id) ON DELETE CASCADE,
        message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS memory_daily_hidden(
        message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS memory_topics(
        message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE, topic TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS invalidate_daily BEFORE DELETE ON messages BEGIN
        DELETE FROM memory_daily WHERE id IN (SELECT daily_id FROM memory_daily_sources WHERE message_id=OLD.id);
      END;
    `);
  }

  // 学习请求返回的主题只接受可以逐字回指本条输入的片段，不能把模型推测当成项目进度。
  attach(id:number,text:string,topics:Topic[]) {
    const topic=topics.find(t=>text.includes(t.quote) && t.quote.includes(t.topic));
    if (topic) this.db.prepare("INSERT OR IGNORE INTO memory_topics VALUES(?,?)").run(id,topic.topic);
  }

  refresh(project:string, safe:(s:string)=>boolean, now=Date.now()) {
    const days = new Map<string,Source[]>();
    const start = date(now).minus({days:6});
    const from = start.toMillis();
    this.db.prepare("DELETE FROM memory_daily WHERE project=? AND day<?").run(project,start.toISODate()!);
    this.db.prepare(`DELETE FROM memory_topics WHERE message_id IN (SELECT m.id FROM messages m
      JOIN sessions s ON s.id=m.session_id WHERE s.project=? AND m.created_at<?)`).run(project,from);
    const rows = this.db.prepare(`SELECT m.id,m.created_at,m.message_json,t.topic FROM learning_seen l
      JOIN messages m ON l.message_id=m.id JOIN sessions s ON s.id=m.session_id
      LEFT JOIN memory_topics t ON t.message_id=m.id
      WHERE s.project=? AND s.task_key IS NULL AND m.role='user' AND m.created_at BETWEEN ? AND ?
      AND NOT EXISTS(SELECT 1 FROM memory_daily_hidden h WHERE h.message_id=m.id) ORDER BY m.id`).iterate(project,from,now);
    for (const row of rows) {
      const text = userText(JSON.parse(String(row.message_json))).trim();
      if (text.length < 5 || !safe(text) || /(?:别|不要|不用|无需|不必|禁止|请勿|不能|不想).{0,8}(?:记|保存|存入)|记住|记下|存入记忆/.test(text)) continue;
      // 避免将未确认或已拒绝的自述和协作指令从回顾旁路送回模型。
      if (/^(?:以后|今后|从现在起|默认)|我(?:现在|已经|平时)?(?:叫|是|喜欢|偏好|习惯|住在|转行|改行|从事)|我的(?:名字|称呼|职业|学校|偏好|住址)/.test(text)) continue;
      // 旧聊天可能没有来源标记，也要排除明确的偏好和项目字段赋值。
      if (/我希望.{0,18}(?:回答|回复|讲解)|^(?:本|当前|这个|该)(?:项目|仓库|工程)的[^，。！？\n]{1,24}(?:是|改为|更新为|改成|换成)/.test(text)) continue;
      if (/(?:回答|回复|讲解|只给|只要|简短|详细|不用解释|不要解释)/.test(text) &&
          temporaryPreference(text,text) && (!row.topic || temporaryPreference(String(row.topic),String(row.topic)))) continue;
      if (!row.topic && !/讨论|学习|调研|设计|研究|计划|准备|进行|方案|文档|修复|优化|代码|实现|进度|开发|测试|上线|项目|问题|会议|任务|完成|解决|分析|整理|安排|复盘|总结|报告|论文|决定|技术|进展|下一步|排查|工作|接入|练习|面试|评测|部署/.test(text)) continue;
      const at = Number(row.created_at), key = date(at).toISODate()!;
      const sources = days.get(key) ?? [];
      sources.push({id:Number(row.id),text:typeof row.topic==="string"?row.topic:text.replace(/\s+/g," ").slice(0,96)});
      days.set(key,sources);
    }
    // 新规则筛掉旧来源时，同步清掉过时的自动摘录和关联。尊重用户手动修改过的内容。
    for(const row of this.db.prepare("SELECT id,day FROM memory_daily WHERE project=? AND edited=0").all(project)) {
      if(!days.has(String(row.day))) this.db.prepare("DELETE FROM memory_daily WHERE id=?").run(row.id);
    }
    for (const [key,sources] of days) {
      const old = this.db.prepare("SELECT id,edited FROM memory_daily WHERE project=? AND day=?").get(project,key);
      if (old?.edited) continue;
      const previous = old && this.db.prepare("SELECT message_id FROM memory_daily_sources WHERE daily_id=? ORDER BY message_id").all(old.id);
      if (previous?.length===sources.length && previous.every((row,i)=>row.message_id===sources[i].id)) continue;
      if (old) this.db.prepare("DELETE FROM memory_daily_sources WHERE daily_id=?").run(old.id);
      // 取近期不重复的讨论片段，保留时间顺序。原话中的计划、提问不能当作完成回执。
      const lines = [...new Set(sources.map(s => s.text).reverse())].slice(0,4).reverse();
      const topics = [...new Set(lines.flatMap(words))].slice(0,16);
      const row = this.db.prepare(`INSERT INTO memory_daily(project,day,summary,topics,updated_at) VALUES(?,?,?,?,?)
        ON CONFLICT(project,day) DO UPDATE SET summary=excluded.summary,topics=excluded.topics,
        updated_at=excluded.updated_at,revision=revision+1 RETURNING id`).get(project,key,lines.join("\n"),JSON.stringify(topics),now)!;
      const save = this.db.prepare("INSERT OR IGNORE INTO memory_daily_sources VALUES(?,?)");
      for (const src of sources) save.run(row.id,src.id);
    }
  }

  list(project:string, now=Date.now(), query="") {
    const range = timeRange(query,now);
    const earliest = date(now).minus({days:6});
    const start = range && range.from>earliest.toMillis() ? date(range.from) : earliest;
    const end = range ? date(range.until) : date(now).plus({days:1});
    return this.db.prepare("SELECT * FROM memory_daily WHERE project=? AND day>=? AND day<? ORDER BY day DESC")
      .all(project,start.toISODate()!,end.toISODate()!) as Day[];
  }

  sources(project:string, id:number) {
    return this.db.prepare(`SELECT m.id,m.session_id,m.created_at FROM memory_daily_sources r
      JOIN messages m ON m.id=r.message_id JOIN sessions s ON s.id=m.session_id
      WHERE s.project=? AND r.daily_id=? ORDER BY m.id DESC LIMIT 25`).all(project,id);
  }

  change(project:string,id:number,revision:number,value:string|null) {
    const row = this.db.prepare("SELECT id FROM memory_daily WHERE project=? AND id=? AND revision=?").get(project,id,revision);
    if (!row) throw new Error("当天记录已变化，请刷新后再试。");
    if (value === null) {
      this.db.prepare("DELETE FROM memory_topics WHERE message_id IN (SELECT message_id FROM memory_daily_sources WHERE daily_id=?)").run(id);
      this.db.prepare("INSERT OR IGNORE INTO memory_daily_hidden SELECT message_id FROM memory_daily_sources WHERE daily_id=?").run(id);
      this.db.prepare("DELETE FROM memory_daily WHERE id=?").run(id);
    } else {
      if (!value.trim() || value.length>1200) throw new Error("每天的回顾需要 1 到 1200 个字符。");
      this.db.prepare("UPDATE memory_daily SET summary=?,topics=?,edited=1,revision=revision+1,updated_at=? WHERE id=?")
        .run(value,JSON.stringify(words(value).slice(0,16)),Date.now(),id);
    }
  }
}
