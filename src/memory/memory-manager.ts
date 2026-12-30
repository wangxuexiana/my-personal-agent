import type { DatabaseSync } from "node:sqlite";
import { constraints, fuse } from "./hybrid-retrieval.ts";
import { baseName, category, detectScene, sceneOf, inScene } from "./preference-context.ts";
import { asksAboutPast, bestMatches, memoryTier, rank, type MemoryStats } from "./retrieval.ts";
import type { PreferenceStore } from "../storage/preference-store.ts";
import { SkillLibrary } from "../storage/skill-library.ts";
import { MemoryVectors } from "../storage/memory-vectors.ts";
import { initializeMemorySchema } from "../storage/memory-schema.ts";

export const memoryKinds = ["profile", "preference", "semantic", "episodic"] as const;
export type MemoryKind = typeof memoryKinds[number];
export const labels = { profile: "共享画像", preference: "共享偏好", semantic: "项目事实", episodic: "项目经历" };
export type Item = MemoryStats & { value: string; id?: number; updated_at?: number; expires_at?: number | null;
  category?: string; applicable_context?: string; confirmed_at?: number; source_type?: string; confidence?: number };
type SaveOptions = { importance?: number; mentions?: number; standing?: boolean;
  source?: string; reason?: string; quote?: string; action?: "MERGE" | "ROLLBACK" };
type Change = {
  id: number; kind: MemoryKind; name: string; before_value: string | null; after_value: string;
  source: string; action: string; reason: string; quote: string; created_at: number;
};

function scope(project: string, kind: MemoryKind) {
  return kind === "profile" || kind === "preference" ? "" : project;
}

function checkImportance(value: number) {
  if (!Number.isInteger(value) || value < 1 || value > 10) throw new Error("重要性请填 1 到 10 的整数。");
}

// 防止把明确限定在本项目的内容误存为全局偏好。项目编号始终由会话提供。
export function scopedKind(kind: MemoryKind, text: string): MemoryKind {
  if (kind === "episodic" || kind === "semantic") return kind;
  return /(?:本|当前|这个|该|此|我们(?:的)?)\s*(?:项目|仓库|工程)|项目约定|仅限本项目/.test(text) ? "semantic" : kind;
}

type PreferenceReader = Pick<PreferenceStore, "preferences" | "vectors" | "saveVector">;

export class MemoryManager {
  private db: DatabaseSync;
  private readonly store: PreferenceReader;
  private readonly vectors: MemoryVectors;
  readonly skills: SkillLibrary;

  constructor(store: PreferenceReader, db: DatabaseSync, file: string) {
    this.db = db;
    this.store = store;
    this.skills = new SkillLibrary(file);
    initializeMemorySchema(db);
    this.vectors = new MemoryVectors(db, store);
  }

  list(project: string, kind: MemoryKind): Item[] {
    if (kind === "preference") return this.store.preferences().map(p => ({ ...p, kind }));
    if (kind === "profile") return this.db.prepare("SELECT 'profile' AS kind,name,value FROM user_profile ORDER BY name").all() as Item[];
    return this.db.prepare(`SELECT id,kind,name,value,updated_at,pinned,importance,mentions,archived,refreshed_at
      FROM project_memories WHERE project=? AND kind=? ORDER BY updated_at DESC,id DESC`)
      .all(project, kind) as Item[];
  }

  // 允许嵌套在工具回执或候选确认的事务中。正文和变更记录一起成功或一起撤销。
  private atomic<T>(fn: () => T) {
    this.db.exec("SAVEPOINT memory_change");
    try {
      const result = fn();
      this.db.exec("RELEASE memory_change");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK TO memory_change; RELEASE memory_change");
      throw error;
    }
  }

  revision(project: string, kind: MemoryKind, name: string) {
    const row = this.db.prepare("SELECT MAX(id) AS id FROM memory_changes WHERE project=? AND kind=? AND name=?")
      .get(scope(project, kind), kind, name);
    return Number(row?.id ?? 0);
  }

  changedAfter(project: string, kind: MemoryKind, name: string, time: number) {
    return !!this.db.prepare("SELECT 1 FROM memory_changes WHERE project=? AND kind=? AND name=? AND created_at>? LIMIT 1")
      .get(scope(project, kind), kind, name, time);
  }

  history(project: string, name?: string) {
    return this.db.prepare(`SELECT * FROM memory_changes WHERE project IN ('',?) AND (? IS NULL OR name=?)
      ORDER BY id DESC`).all(project, name ?? null, name ?? null) as Change[];
  }

  rollback(project: string, id: number) {
    return this.atomic(() => {
      const change = this.db.prepare("SELECT * FROM memory_changes WHERE project IN ('',?) AND id=?")
        .get(project, id) as Change | undefined;
      if (!change) throw new Error("找不到当前项目可用的变更编号。");
      if (change.before_value === null) throw new Error("这是首次新增，没有旧内容。需要删除请用 /forget。");
      const { kind, name, before_value } = change;
      const current = this.list(project, kind).find(m => m.name === name);
      if (current?.value === before_value) return { kind, name, value: before_value };
      this.save(project, kind, name, before_value, {
        importance:current?.importance,
        action: "ROLLBACK", source: "手动恢复", reason: `恢复到变更 #${id} 之前`,
      });
      return { kind, name, value: before_value };
    });
  }

  save(project: string, kind: MemoryKind, name: string, value: string, options: SaveOptions = {}) {
    name = name.trim();
    value = value.trim();
    if (!name || /\s/.test(name) || !value) throw new Error("记忆名称不能有空格，内容不能为空。");
    this.atomic(() => {
      const old = this.list(project, kind).find(m => m.name === name);
      this.writeValue(project, kind, name, value, options);
      if (old?.value === value) return;
      const action = options.action ?? (old ? "UPDATE" : "ADD");
      this.db.prepare(`INSERT INTO memory_changes(project,kind,name,before_value,after_value,action,source,reason,quote,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(scope(project, kind), kind, name, old?.value ?? null, value, action,
          options.source ?? "手动保存", options.reason ?? (old ? "用户指定新内容" : "首次保存"), options.quote ?? "", Date.now());
    });
  }

  private writeValue(project: string, kind: MemoryKind, name: string, value: string, options: SaveOptions) {
    if (kind === "profile") {
      this.db.prepare("INSERT INTO user_profile VALUES (?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value").run(name, value);
      return;
    }
    const { importance = 5, mentions = 1, standing = /^(?:以后|今后|长期|始终|默认|每次|从现在起)/.test(value) } = options;
    checkImportance(importance);
    const now = Date.now();
    // 同一内容再次得到用户确认才累计次数，内容改变时清零重算。重复确认不覆盖用户调过的分数。
    const update = `value=excluded.value, archived=0, refreshed_at=excluded.refreshed_at,
      mentions=CASE WHEN value=excluded.value THEN mentions+excluded.mentions ELSE excluded.mentions END,
      importance=CASE WHEN value=excluded.value THEN importance ELSE excluded.importance END`;
    if (kind === "preference") {
      this.db.prepare(`INSERT INTO preferences(name,value,importance,mentions,refreshed_at,pinned) VALUES (?,?,?,?,?,?)
        ON CONFLICT(name) DO UPDATE SET ${update}, pinned=COALESCE(pinned,excluded.pinned)`)
        .run(name, value, importance, mentions, now, standing ? 1 : null);
      const learned = options.source === "后台整合";
      this.db.prepare(`UPDATE preferences SET category=?,applicable_context=?,source_type=?,confirmed_at=?,confidence=? WHERE name=?`)
        .run(category(name),sceneOf(name),options.source ?? "手动保存", learned ? null : now,learned ? null : 1,name);
      return;
    }
    this.db.prepare(`INSERT INTO project_memories(project,kind,name,value,updated_at,importance,mentions,refreshed_at)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(project,kind,name) DO UPDATE SET ${update},
      updated_at=CASE WHEN value=excluded.value THEN updated_at ELSE excluded.updated_at END,
      version=CASE WHEN value=excluded.value THEN version END, vector=CASE WHEN value=excluded.value THEN vector END`)
      .run(project, kind, name, value, now, importance, mentions, now);
  }

  // 版本和原值在同一事务内核对，避免旧窗口覆盖刚确认的候选或其他窗口的修改。
  changeSaved(project: string, kind: MemoryKind, name: string, revision: number, previous: string, value: string | null) {
    return this.atomic(() => {
      const current = this.list(project, kind).find(m => m.name === name);
      if (!current || current.value !== previous || this.revision(project, kind, name) !== revision)
        throw new Error("这条记忆已经变化，请重新查看。");
      if (value === null) return this.forget(project, kind, name);
      if (scopedKind(kind, value) !== kind) throw new Error("这是跨项目共享的记忆，项目约定请单独保存在当前项目。");
      if (value !== current.value) {
        this.save(project, kind, name, value, {
          source:"桌面手动修改", importance:current.importance, standing:false, reason:"用户在记忆与画像中修正",
        });
        if (memoryTier(current) === "归档") this.manage(project, kind, name, "archive");
      }
      return true;
    });
  }

  configurePreference(project: string, name: string, revision: number, previous: string, scene: string, expires: number | null, value: string) {
    return this.atomic(() => {
      const target = inScene(name, scene);
      if (expires !== null && !Number.isSafeInteger(expires)) throw new Error("失效日期无效。");
      const old=this.list(project,"preference").find(m=>m.name===name);
      this.changeSaved(project, "preference", name, revision, previous, value);
      if (target===name && (old?.expires_at??null)===expires) return;
      if (target !== name) {
        if (this.db.prepare("SELECT 1 FROM preferences WHERE name=?").get(target)) throw new Error("这个场景已有同名偏好，请先核对。");
        this.db.prepare("DELETE FROM preference_vectors WHERE name=?").run(name);
        this.db.prepare("UPDATE preferences SET name=?,applicable_context=?,category=? WHERE name=?")
          .run(target, scene, category(target), name);
        this.db.prepare("UPDATE memory_changes SET name=? WHERE kind='preference' AND name=?").run(target,name);
        // 候选及原话属于各自的审核会话，改场景时保留。确认旧建议前仍需核对版本和原值。
      }
      const renewed=old?.expires_at!=null && old.expires_at<=Date.now() && (expires===null || expires>Date.now());
      this.db.prepare("UPDATE preferences SET expires_at=?, archived=CASE WHEN ? THEN 0 ELSE archived END WHERE name=?")
        .run(expires,renewed?1:0,target);
      this.db.prepare(`INSERT INTO memory_changes(project,kind,name,before_value,after_value,action,source,reason,quote,created_at)
        VALUES ('','preference',?,?,?,'OPTIONS','桌面手动修改','调整适用场景或有效期','',?)`).run(target,value,value,Date.now());
    });
  }

  // 后台分析只增加已有原话的证据，不覆盖内容、分数或用户的手动归档。
  reinforce(project: string, kind: MemoryKind, name: string, value: string, mentions: number) {
    const change = "SET mentions=mentions+?, refreshed_at=? WHERE name=? AND value=? AND archived=0";
    if (kind === "preference") {
      this.db.prepare("UPDATE preferences " + change).run(mentions, Date.now(), name, value);
    } else if (kind !== "profile") {
      this.db.prepare("UPDATE project_memories " + change + " AND project=? AND kind=?")
        .run(mentions, Date.now(), name, value, project, kind);
    }
  }

  manage(project: string, kind: MemoryKind, name: string, action: "pin" | "unpin" | "archive" | "restore" | "importance", score?: number) {
    if (kind === "profile") throw new Error("画像始终常驻。可用 /remember 修改或 /forget 删除。");
    const item = this.list(project, kind).find(m => m.name === name);
    if (!item) return false;
    if (action === "archive" && memoryTier(item) === "常驻") throw new Error("请先取消常驻，再归档。");
    if (action === "importance") checkImportance(score!);
    const changes = {
      pin: "pinned=1,archived=0", unpin: "pinned=0,refreshed_at=?",
      archive: "archived=1", restore: "archived=0,refreshed_at=?" +
        (kind==="preference" && item.expires_at!=null && item.expires_at<=Date.now() ? ",expires_at=NULL" : ""),
      importance: "importance=?",
    };
    const params = action === "importance" ? [score!] : action === "restore" || action === "unpin" ? [Date.now()] : [];
    const target = kind === "preference" ? "preferences" : "project_memories";
    const where = kind === "preference" ? "name=?" : "project=? AND kind=? AND name=?";
    return this.db.prepare(`UPDATE ${target} SET ${changes[action]} WHERE ${where}`)
      .run(...params, ...(kind === "preference" ? [name] : [project, kind, name])).changes > 0;
  }

  forget(project: string, kind: MemoryKind, name: string) {
    return this.atomic(() => {
      const removed = kind === "preference" ? this.db.prepare("DELETE FROM preferences WHERE name=?").run(name)
        : kind === "profile" ? this.db.prepare("DELETE FROM user_profile WHERE name=?").run(name)
        : this.db.prepare("DELETE FROM project_memories WHERE project=? AND kind=? AND name=?").run(project, kind, name);
      if (!removed.changes) return false;
      const key = scope(project, kind);
      this.db.prepare("DELETE FROM memory_changes WHERE project=? AND kind=? AND name=?").run(key, kind, name);
      this.db.prepare(`DELETE FROM memory_candidates WHERE kind=? AND name=? AND
        (?='' OR session_id IN (SELECT id FROM sessions WHERE project=?))`).run(kind, name, key, project);
      return true;
    });
  }

  // 先限定项目和层级，再做检索。只读操作不修改频次、日期或归档状态。
  pool(project: string, includeArchive: boolean, query?: string) {
    const profile = this.list(project, "profile");
    // 旧版本可能已把职业、称呼等存进偏好，优先使用用户新填的同名画像，旧记录保留。
    const scene = detectScene(query ?? "");
    const preferences = this.list(project, "preference").filter(p => !profile.some(field => field.name === p.name)
      && (query === undefined || !sceneOf(p.name) || sceneOf(p.name) === scene));
    const overrides = new Set(preferences.filter(p => scene && sceneOf(p.name) === scene && memoryTier(p) !== "归档")
      .map(p => baseName(p.name)));
    const pinned = [...profile], items: Item[] = [];
    for (const m of [...preferences, ...this.list(project, "semantic"), ...this.list(project, "episodic")]) {
      if (m.kind === "preference" && overrides.has(m.name)) continue;
      const tier = memoryTier(m);
      if (tier === "常驻" || (tier === "活跃" && m.kind === "preference" && scene && sceneOf(m.name) === scene)) pinned.push(m);
      else if (includeArchive || tier === "活跃") items.push(m);
    }
    return { pinned, items };
  }

  async recall(project: string, query: string, signal?: AbortSignal, includeArchive = asksAboutPast(query)) {
    const { pinned, items } = this.pool(project, includeArchive, query);
    const hits = await this.hybrid(project, items, query, signal);
    return { pinned, hits };
  }

  async hybrid(project: string, items: Item[], query: string, signal?: AbortSignal, strict = false) {
    signal?.throwIfAborted();
    items = items.filter(constraints(query));
    if (!items.length || !query) return [];
    const matches = await this.rankItems(project, items, query, signal, { compare:true, limit:24 }).catch(error => {
      signal?.throwIfAborted();
      if (strict) throw error;
      return [];
    });
    signal?.throwIfAborted();
    return fuse(this.db, items, query, matches);
  }

  // 整合时也需要找常驻画像、归档经历。匹配旧内容只看语义，不让时间衰减改变比对对象。
  async related(project: string, kind: MemoryKind, name: string, value: string, signal: AbortSignal) {
    const items = this.list(project, kind).filter(m => kind !== "preference" || sceneOf(m.name) === sceneOf(name));
    const exact = items.find(m => m.name === name);
    if (exact) return [exact];
    const hits = await this.search(project, items, name + "：" + value, signal, true);
    return hits.map(h => h.item);
  }

  private async search(project: string, items: Item[], query: string, signal?: AbortSignal, compare = false) {
    try {
      return await this.rankItems(project, items, query, signal, { compare });
    } catch (error) {
      signal?.throwIfAborted();
      console.error("[记忆] 向量检索失败，改用名称匹配。", error instanceof Error ? error.message : error);
      return bestMatches(items, item => query.includes(item.name) ? 1 : 0);
    }
  }

  rankItems(project: string, items: Item[], query: string, signal?: AbortSignal,
    options?: { compare?: boolean; minimum?: number; limit?: number }) {
    return rank(items, query,
      version => this.vectors.load(project, items, version),
      (item, version, vector) => this.vectors.save(project, item, version, vector),
      signal, options);
  }
}
