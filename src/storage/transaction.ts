import type { DatabaseSync } from "node:sqlite";

// 仅用于同步 SQLite 操作。调用者负责在事务外完成网络请求与授权等待。
export function transaction<T>(db: DatabaseSync, fn: () => T) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = fn();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
