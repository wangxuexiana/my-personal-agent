import type { DatabaseSync } from "node:sqlite";

export type Preference = { name: string; value: string; pinned: number | null };

export class PreferenceStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) { this.db = db; }

  preferences() {
    return this.db.prepare("SELECT name,value,pinned,importance,mentions,archived,refreshed_at,category,applicable_context,confidence,confirmed_at,source_type,expires_at FROM preferences ORDER BY name").all() as Preference[];
  }

  vectors(version: string) {
    const rows = this.db.prepare("SELECT name, vector FROM preference_vectors WHERE version = ?").all(version);
    const cache = new Map<string, Float32Array>();
    for (const {name, vector} of rows) {
      if (vector instanceof Uint8Array && vector.byteLength === 1024 * 4) {
        cache.set(String(name), new Float32Array(Uint8Array.from(vector).buffer));
      }
    }
    return cache;
  }

  saveVector(item: Preference, version: string, vector: Float32Array) {
    // 编码期间若原文被修改或删除，不写回过时的向量。
    this.db.prepare(`INSERT OR REPLACE INTO preference_vectors(name, version, vector)
      SELECT name, ?, ? FROM preferences WHERE name = ? AND value = ?`)
      .run(version, new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength), item.name, item.value);
  }
}
