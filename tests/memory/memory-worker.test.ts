import assert from "node:assert/strict";
import { mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createMemoryWorker, IDLE_MS } from "../../src/memory/memory-worker.ts";
import { SessionManager } from "../../src/storage/session-manager.ts";

function say(db: SessionManager, id: number, content: string) {
  db.appendMessage(id, { role: "user", content, timestamp: Date.now() });
}

const result = JSON.stringify([{ name: "举例", value: "优先用 Java", quote: "用 Java 举例" }]);

test("第十条触发，分析期间的新消息和其他会话不会被一并清掉", async t => {
  const db = new SessionManager(":memory:");
  t.after(() => db.close());
  const id = db.currentId(), other = db.createSession();
  const batches: string[][] = [];
  const worker = createMemoryWorker(db, async texts => {
    batches.push(texts);
    return result;
  });
  for (let i = 0; i < 9; i++) say(db, id, "请用 Java 举例");
  say(db, other, "不相关的内容");
  await worker.wake();
  assert.equal(batches.length, 0);
  say(db, id, "第十条");
  const first = worker.wake();
  say(db, id, "第十一条");
  await Promise.all([first, worker.wake()]);
  assert.deepEqual(batches, [[...Array(9).fill("请用 Java 举例"), "第十条"]]);
  const item = db.candidates(id)[0];
  assert.equal(db.preferences().length, 0);
  assert.throws(() => db.review(other, item.id, true));
  db.review(id, item.id, true);
  assert.equal(db.preferences()[0].value, "优先用 Java");
  assert.equal(db.candidates(id).length, 0);
  assert.equal(db.nextBatch(Date.now() + IDLE_MS, 10, IDLE_MS)?.sessionId, other);
  db.deleteSession(other);
  assert.equal(db.nextBatch(Date.now() + IDLE_MS, 10, IDLE_MS)?.rows[0].text, "第十一条");
});

test("重启后按最后一条发言计算空闲时间，失败保留，成功只处理一次", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const dir = mkdtempSync(join(tmpdir(), "memory-test-"));
  const file = join(dir, "session.db");
  let db = new SessionManager(file);
  t.after(() => { db.close(); unlinkSync(file); rmdirSync(dir); });
  const id = db.currentId();
  say(db, id, "请用 Java 举例");
  t.mock.timers.tick(IDLE_MS - 1);
  say(db, id, "可以再用 Java 举例吗");
  db.close();
  db = new SessionManager(file);
  let calls = 0;
  const worker = createMemoryWorker(db, async () => ++calls === 1 ? "bad json" : result);
  t.mock.timers.tick(IDLE_MS - 1);
  await worker.wake();
  assert.equal(calls, 0);
  t.mock.timers.tick(1);
  await worker.wake();
  assert.equal(calls, 1);
  assert.equal(db.candidates(id).length, 0);
  t.mock.timers.tick(IDLE_MS);
  await worker.wake();
  db.review(id, db.candidates(id)[0].id, false);
  await worker.wake();
  assert.equal(calls, 2);
  assert.equal(db.candidates(id).length, 0);
  assert.equal(db.preferences().length, 0);
});

test("分析时删除会话不恢复旧内容，已确认的偏好不会被覆盖", async t => {
  const db = new SessionManager(":memory:");
  t.after(() => db.close());
  const worker = createMemoryWorker(db, async () => result);
  const id = db.currentId();
  for (let i = 0; i < 10; i++) say(db, id, "用 Java 举例");
  const running = worker.wake();
  db.deleteSession(id);
  const next = db.currentId();
  for (let i = 0; i < 10; i++) say(db, next, "用 Java 举例");
  await running;
  assert.equal(db.candidates(id).length, 0);
  db.remember("举例", "Python");
  assert.throws(() => db.review(next, db.candidates(next)[0].id, true), /未覆盖/);
  assert.equal(db.preferences()[0].value, "Python");
  assert.equal(db.candidates(next).length, 1);
});
