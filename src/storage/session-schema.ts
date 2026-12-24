import type { DatabaseSync } from "node:sqlite";

// 保留旧版的建表与增量补列顺序。运行时只在打开数据库时调用一次。
export function initializeSessionSchema(db: DatabaseSync) {
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, active INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY, session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      role TEXT NOT NULL, message_json TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS message_order ON messages(session_id, id);
    CREATE TABLE IF NOT EXISTS compactions (
      id INTEGER PRIMARY KEY, session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      summary TEXT NOT NULL, last_message_id INTEGER NOT NULL,
      tokens_before INTEGER NOT NULL, tokens_after INTEGER NOT NULL, created_at INTEGER NOT NULL,
      UNIQUE(session_id, last_message_id)
    );
    CREATE TABLE IF NOT EXISTS preferences (name TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS preference_vectors (
      name TEXT PRIMARY KEY REFERENCES preferences(name) ON DELETE CASCADE,
      version TEXT NOT NULL, vector BLOB NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS invalidate_vector AFTER UPDATE OF value ON preferences
      WHEN OLD.value <> NEW.value BEGIN DELETE FROM preference_vectors WHERE name = OLD.name; END;
    CREATE TABLE IF NOT EXISTS memory_pending (
      message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      retry_after INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS memory_candidates (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      name TEXT NOT NULL, value TEXT NOT NULL, quote TEXT NOT NULL, UNIQUE(session_id, name, value)
    );
  `);
  // 旧库只有名称和内容。NULL 表示沿用默认分层，0 和 1 表示用户手动指定。
  if (!db.prepare("PRAGMA table_info(preferences)").all().some(c => c.name === "pinned")) {
    db.exec("ALTER TABLE preferences ADD COLUMN pinned INTEGER");
  }
  // 原来的会话都属于聊天，只有后台任务才有固定的 task_key。
  if (!db.prepare("PRAGMA table_info(sessions)").all().some(c => c.name === "task_key")) {
    db.exec("ALTER TABLE sessions ADD COLUMN task_key TEXT");
  }
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS session_task_key ON sessions(task_key)");
  if (!db.prepare("PRAGMA table_info(sessions)").all().some(c => c.name === "project")) {
    db.exec("ALTER TABLE sessions ADD COLUMN project TEXT NOT NULL DEFAULT '默认'");
  }
  if (!db.prepare("PRAGMA table_info(memory_candidates)").all().some(c => c.name === "kind")) {
    db.exec("ALTER TABLE memory_candidates ADD COLUMN kind TEXT NOT NULL DEFAULT 'preference'");
  }
  const columns = db.prepare("PRAGMA table_info(memory_candidates)").all().map(c => c.name);
  for (const [key, spec] of Object.entries({action:"TEXT DEFAULT 'ADD'", previous:"TEXT", revision:"INTEGER DEFAULT 0", reason:"TEXT DEFAULT ''"})) {
    if (!columns.includes(key)) db.exec(`ALTER TABLE memory_candidates ADD COLUMN ${key} ${spec}`);
  }
}
