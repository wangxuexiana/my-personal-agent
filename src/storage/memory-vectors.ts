import type { DatabaseSync } from "node:sqlite";
import type { Item } from "../memory/memory-manager.ts";
import type { PreferenceStore } from "./preference-store.ts";

// 共享偏好按名称缓存，项目记忆必须同时匹配项目、编号与原文。
export class MemoryVectors {
  private readonly db: DatabaseSync;
  private readonly store: Pick<PreferenceStore, "vectors" | "saveVector">;

  constructor(db: DatabaseSync, store: Pick<PreferenceStore, "vectors" | "saveVector">) {
    this.db = db;
    this.store = store;
  }

  load(project: string, items: Item[], version: string) {
    const cache = new Map<Item, Float32Array>();
    const prefs = this.store.vectors(version);
    const vectors = new Map(this.db.prepare("SELECT id,vector FROM project_memories WHERE project=? AND version=?")
      .all(project, version).map(row => [Number(row.id), row.vector]));
    for (const item of items) {
      if (item.kind === "profile") continue;
      if (item.id === undefined) {
        const v = prefs.get(item.name);
        if (v) cache.set(item, v);
      } else {
        const v = vectors.get(item.id);
        if (v instanceof Uint8Array && v.byteLength === 4096) cache.set(item, new Float32Array(Uint8Array.from(v).buffer));
      }
    }
    return cache;
  }

  save(project: string, item: Item, version: string, vector: Float32Array) {
    if (item.kind === "profile") return;
    if (item.id === undefined) return this.store.saveVector({ ...item, pinned: null }, version, vector);
    this.db.prepare("UPDATE project_memories SET version=?,vector=? WHERE id=? AND project=? AND value=?")
      .run(version, new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength), item.id, project, item.value);
  }
}
