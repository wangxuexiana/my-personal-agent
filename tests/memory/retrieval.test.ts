import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cosine, isPinned, retrievalQuery } from "../../src/memory/retrieval.ts";
import { SessionManager } from "../../src/storage/session-manager.ts";

test("追问带上前一问，新话题单独检索", () => {
  const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });
  const first = user("Redis 为什么这么快？");
  assert.equal(retrievalQuery([first, user("那它断电了怎么办？")]), first.content + "\n那它断电了怎么办？");
  assert.equal(retrievalQuery([first, user("我的论文实验该怎么设计？")]), "我的论文实验该怎么设计？");
  assert.equal(cosine(Float32Array.of(3, 4), Float32Array.of(6, 8)), 1);
  assert.equal(cosine(Float32Array.of(0, 1), Float32Array.of(1, 0)), 0);
});

test("旧库升级保留原文，向量可跨重启复用，修改、删除和更换模型不会读出旧向量", t => {
  const dir = mkdtempSync(join(tmpdir(), "retrieval-"));
  const file = join(dir, "memory.db");
  const old = new DatabaseSync(file);
  old.exec("CREATE TABLE preferences(name TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO preferences VALUES ('称呼','小禾')");
  old.close();
  let db = new SessionManager(file);
  t.after(() => { db.close(); unlinkSync(file); rmdirSync(dir); });
  assert.ok(isPinned(db.preferences()[0]));
  db.setPinned("称呼", false);
  const original = db.preferences()[0];
  const vector = new Float32Array(1024);
  vector[7] = 0.5;
  db.saveVector(original, "A", vector);
  db.close();
  db = new SessionManager(file);
  assert.equal(db.preferences()[0].value, "小禾");
  assert.equal(isPinned(db.preferences()[0]), false);
  assert.deepEqual(db.vectors("A").get("称呼"), vector);
  assert.equal(db.vectors("B").size, 0);
  db.remember("称呼", "小栀");
  db.saveVector(original, "A", vector);
  assert.equal(db.vectors("A").size, 0);
  db.saveVector(db.preferences()[0], "A", vector);
  db.forget("称呼");
  assert.equal(db.vectors("A").size, 0);
});
