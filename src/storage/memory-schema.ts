import type { DatabaseSync } from "node:sqlite";

export function initializeMemorySchema(db: DatabaseSync) {
  const existing = new Set(db.prepare("PRAGMA table_info(preferences)").all().map(c => c.name));
  for (const [field, spec] of Object.entries({
    category: "TEXT DEFAULT '通用'", applicable_context: "TEXT DEFAULT ''", confidence: "REAL",
    confirmed_at: "INTEGER", source_type: "TEXT DEFAULT '旧版'", expires_at: "INTEGER",
  })) {
    if (!existing.has(field)) db.exec(`ALTER TABLE preferences ADD COLUMN ${field} ${spec}`);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_profile (name TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS memory_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL,
      before_value TEXT, after_value TEXT NOT NULL, action TEXT NOT NULL, source TEXT NOT NULL,
      reason TEXT NOT NULL, quote TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS memory_version ON memory_changes(project,kind,name,id);
    CREATE TABLE IF NOT EXISTS project_memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('semantic','episodic')),
      name TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL,
      version TEXT, vector BLOB, UNIQUE(project,kind,name)
    );
  `);
  // 给旧库补上评分信息。老偏好没有日期，从升级当天开始计时。
  for (const table of ["preferences", "project_memories", "memory_candidates"]) {
    const columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
    const add = (name: string, spec: string) => {
      if (!columns.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} INTEGER ${spec}`);
    };
    add("importance", "NOT NULL DEFAULT 5");
    add("mentions", "NOT NULL DEFAULT 1");
    if (table === "memory_candidates") continue;
    add("pinned", "");
    add("archived", "NOT NULL DEFAULT 0");
    add("refreshed_at", "");
    if (table === "preferences") db.prepare("UPDATE preferences SET refreshed_at=? WHERE refreshed_at IS NULL").run(Date.now());
    else db.exec("UPDATE project_memories SET refreshed_at=updated_at WHERE refreshed_at IS NULL");
  }
}
