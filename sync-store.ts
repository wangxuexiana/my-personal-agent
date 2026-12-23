import type { DatabaseSync } from "node:sqlite";

// 与事件收件箱复用同一个 SQLite 连接。网络请求全部在事务外完成。
export class SyncStore {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS source_sync (
      scope TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL
    )`);
  }

  load(scope: string) {
    return this.db.prepare("SELECT revision, state FROM source_sync WHERE scope=?").get(scope) as
      { revision: number; state: string } | undefined;
  }

  commit(scope: string, expected: number, state: object, publish: () => void) {
    const json = JSON.stringify(state);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = expected === 0
        ? this.db.prepare("INSERT OR IGNORE INTO source_sync VALUES (?,1,?)").run(scope, json)
        : this.db.prepare("UPDATE source_sync SET revision=revision+1,state=? WHERE scope=? AND revision=?")
          .run(json, scope, expected);
      if (!row.changes) throw new Error("其他进程已更新同步进度，请重新检查。");
      publish();
      this.db.exec("COMMIT");
    } finally {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
    }
  }
}
