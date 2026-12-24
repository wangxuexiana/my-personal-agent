import type { DatabaseSync } from "node:sqlite";
import { closeSync, openSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { localTime } from "../tasks/schedules.ts";
import type { Notice } from "../storage/heartbeat-store.ts";
import type { grantFolder } from "./investigation.ts";

export type PaperRule = {
  id: number; project: string; topic: string; input: string; output: string;
  input_id: string; output_id: string; daily_limit: number; enabled: number; version: number;
};
export type PaperNote = { summary: string; relevance: string };

function directory(path: string) {
  if (!path.trim()) throw new Error("请指定已有的文件夹。");
  const root = realpathSync(path);
  const stat = statSync(root, { bigint: true });
  if (!stat.isDirectory()) throw new Error("请选择文件夹。");
  return { root, id: [stat.dev, stat.ino, stat.birthtimeNs].join(":") };
}

// 同名目录也可能已经被替换或改成指向别处的链接。
export function checkFolders(rule: PaperRule) {
  const input = directory(rule.input), output = directory(rule.output);
  if (input.root !== rule.input || output.root !== rule.output ||
      input.id !== rule.input_id || output.id !== rule.output_id) {
    throw new Error("授权目录已变化，请重新创建长期指令。");
  }
}

// 只接受纯文本，Markdown 的结构和目标路径都由程序提供。
function plain(text: string) {
  return text.replace(/[\\!#*_<>`\[\]~|]/g, "\\$&");
}

function saveNote(rule: PaperRule, name: string, note: PaperNote) {
  const path = join(rule.output, name + ".笔记.md");
  const body = [
    "# " + plain(name), "", "研究主题：" + plain(rule.topic),
    "", "## 核心观点", "", plain(note.summary),
    "", "## 与研究主题的关系", "", plain(note.relevance),
    "", "来源：" + plain(name) + "（仅依据" + (/\.pdf$/i.test(name) ? "首页" : "开头") + "节选整理）", "",
  ].join("\n");
  const bytes = Buffer.from(body);
  if (bytes.length > 102400) throw new Error("笔记超出大小限制。");
  const fd = openSync(path, "wx+", 0o600); // 文件已存在时直接失败，绝不截断。
  try {
    writeFileSync(fd, bytes);
    const check = Buffer.alloc(bytes.length);
    if (readSync(fd, check, 0, check.length, 0) !== bytes.length || !check.equals(bytes)) {
      throw new Error("笔记写入校验失败。");
    }
  } finally { closeSync(fd); }
  return path;
}

// 第一种长期指令只支持一个固定动作：根据已授权文件的节选创建 Markdown 笔记。
export class StandingInstructions {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS paper_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, topic TEXT NOT NULL,
        input TEXT NOT NULL, output TEXT NOT NULL, input_id TEXT NOT NULL, output_id TEXT NOT NULL,
        daily_limit INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1
      );
      CREATE UNIQUE INDEX IF NOT EXISTS active_paper_rule ON paper_rules(project) WHERE enabled=1;
      CREATE TABLE IF NOT EXISTS paper_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, rule_id INTEGER NOT NULL,
        event_id INTEGER NOT NULL UNIQUE, day TEXT NOT NULL, file TEXT NOT NULL,
        created_at INTEGER NOT NULL, status TEXT NOT NULL, result TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS paper_daily ON paper_runs(rule_id,day);
    `);
  }

  create(project: string, input: string, output: string, topic: string, limit = 5) {
    const src = directory(input), dest = directory(output);
    if (src.id === dest.id) throw new Error("论文和笔记请选择不同目录，防止笔记再次触发整理。");
    if (!topic.trim() || topic.length > 160 || /\p{Cc}/u.test(topic)) throw new Error("请填写简短的研究主题。");
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("每日上限必须是正整数。");
    return this.db.prepare("INSERT INTO paper_rules(project,input,output,input_id,output_id,topic,daily_limit) " +
      "VALUES(?,?,?,?,?,?,?) RETURNING *").get(project, src.root, dest.root, src.id, dest.id, topic.trim(), limit) as PaperRule;
  }

  list(project: string) {
    return this.db.prepare("SELECT * FROM paper_rules WHERE project=? ORDER BY id").all(project) as PaperRule[];
  }

  runs(project: string) {
    return this.db.prepare("SELECT * FROM paper_runs WHERE project=? ORDER BY id DESC LIMIT 20").all(project);
  }

  enable(rule: PaperRule) {
    checkFolders(rule);
    const row = this.db.prepare("UPDATE paper_rules SET enabled=1,version=version+1 " +
      "WHERE id=? AND project=? AND version=? RETURNING *").get(rule.id, rule.project, rule.version) as PaperRule | undefined;
    if (!row) throw new Error("指令已变更，请重新查看。");
    return row;
  }

  pause(project: string, id: number) {
    this.db.prepare("UPDATE paper_rules SET enabled=0,version=version+1 WHERE project=? AND id=?").run(project, id);
  }

  remove(project: string, id: number) {
    this.db.prepare("DELETE FROM paper_rules WHERE project=? AND id=?").run(project, id);
  }

  active(rule: PaperRule) {
    return !!this.db.prepare("SELECT 1 FROM paper_rules WHERE id=? AND project=? AND enabled=1 AND version=?")
      .get(rule.id, rule.project, rule.version);
  }

  remaining(rule: PaperRule, day = localTime(Date.now()).slice(0, 10)) {
    const row = this.db.prepare("SELECT count(*) AS used FROM paper_runs WHERE rule_id=? AND day=?").get(rule.id, day);
    return rule.daily_limit - Number(row?.used);
  }

  // 模型已经返回。短事务内重新检查权限、当前事件和额度，避免两个终端同时写同一条笔记。
  execute(rule: PaperRule, grant: ReturnType<typeof grantFolder>, item: Notice, note: PaperNote) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const day = localTime(Date.now()).slice(0, 10);
      if (!this.active(rule) || rule.project !== item.project || grant.root !== rule.input ||
          !item.file_ref || !grant.matches(item.file_ref) || this.remaining(rule, day) <= 0) return;
      const event = this.db.prepare("SELECT 1 FROM heartbeat_events WHERE id=? AND project=? AND file_ref=? " +
        "AND state='checking' AND attempts=? AND (SELECT enabled FROM heartbeat_settings WHERE id=1)=1")
        .get(item.id, rule.project, item.file_ref, item.attempts + 1);
      if (!event) return;
      checkFolders(rule);
      const { name } = JSON.parse(item.file_ref);
      if (grant.capture(name) !== item.file_ref) return;
      const row = this.db.prepare("INSERT OR IGNORE INTO paper_runs(project,rule_id,event_id,day,file,created_at,status,result) " +
        "VALUES(?,?,?,?,?,?,'running','')").run(rule.project, rule.id, item.id, day, name, Date.now());
      if (!row.changes) return;
      let status: string, message: string;
      try {
        const path = saveNote(rule, name, note);
        status = "completed";
        message = "已整理论文笔记：" + path;
      } catch (error) {
        const exists = (error as NodeJS.ErrnoException).code === "EEXIST";
        status = exists ? "skipped" : "failed";
        message = exists ? "已有同名笔记，未覆盖：" + name : "笔记写入或校验失败，请检查目标目录：" + name;
      }
      this.db.prepare("UPDATE paper_runs SET status=?,result=? WHERE id=?").run(status, message, row.lastInsertRowid);
      this.db.exec("COMMIT");
      return message;
    } finally {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
    }
  }
}
