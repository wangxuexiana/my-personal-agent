import assert from "node:assert/strict";
import test from "node:test";
import { SessionManager } from "../../src/storage/session-manager.ts";
import { asksAboutPast, bestMatches, freshness, memoryTier, scored } from "../../src/memory/retrieval.ts";
import { createMemoryWorker } from "../../src/memory/memory-worker.ts";

const day = 86_400_000;
const now = Date.UTC(2030, 0, 1);

test("先过滤低相关项，再用四项评分选前三名，频率有上限", () => {
  const sample = { name:"经历", kind:"episodic" as const, refreshed_at:now - 30 * day, importance:5, mentions:1 };
  const hit = scored(sample, 0.8, now);
  assert.equal(hit.recency, 0.5);
  assert.equal(hit.frequency, 1 / 3);
  assert.equal(hit.score, 0.4 * 0.8 + 0.3 * 0.5 + 0.2 * 0.5 + 0.1 * (1 / 3));
  assert.equal(scored({ ...sample, mentions:1000 }, 1, now).frequency, 1);
  const rows = [0.9, 0.85, 0.8, 0.65, 0.49].map((similarity, i) =>
    ({...sample, similarity, importance:i >= 3 ? 10 : 1}));
  assert.deepEqual(bestMatches(rows, r => r.similarity, now).map(h => h.relevance), [0.65, 0.9, 0.85]);
  assert.ok(asksAboutPast("几个月前那个故障是怎么回事"));
  assert.ok(!asksAboutPast("不要查归档，只说今天的情况"));
});

test("模拟一年，只有低频低分的经历和普通偏好自动归档，画像、常驻、事实、技能保留", t => {
  t.mock.timers.enable({ apis:["Date"], now });
  const db = new SessionManager(":memory:");
  t.after(() => db.close());
  const m = db.memory;
  m.save("甲","profile","职业","开发");
  m.save("甲","preference","口味","辣");
  m.save("甲","preference","回答要求","先给结论",{standing:true});
  m.save("甲","semantic","语言","Java");
  m.skills.save("甲","排查","检查锁");
  m.save("甲","episodic","旧事","一次排查");
  m.save("甲","episodic","重要","关键决定",{importance:8});
  m.save("甲","episodic","反复","反复确认",{mentions:3});
  const active = () => m.pool("甲",false).items.map(i => i.name).sort();
  t.mock.timers.setTime(now + 60 * day - 1);
  assert.ok(active().includes("旧事"));
  t.mock.timers.tick(1);
  assert.ok(!active().includes("旧事"));
  assert.ok(active().includes("口味"));
  t.mock.timers.setTime(now + 360 * day);
  assert.deepEqual(active(), ["语言","重要","反复"].sort());
  assert.deepEqual(m.pool("甲",false).pinned.map(p=>p.name), ["职业","回答要求"]);
  assert.equal(m.skills.read("甲","排查"), "检查锁");
  assert.equal(m.pool("甲",true).items.length, 5);
  assert.equal(m.pool("乙",true).items.length, 1);
  assert.equal(freshness(m.list("甲","semantic")[0], Date.now()), 1);
  assert.ok(m.manage("甲","episodic","旧事","restore"));
  assert.ok(active().includes("旧事"));
  const old = m.list("甲","episodic").find(i=>i.name === "旧事")!;
  assert.equal(old.updated_at, now);
  assert.equal(old.mentions, 1);
  assert.equal(memoryTier(old), "活跃");
});

test("反复检索不会增加次数，重复保存保留手动评分，替换内容重置，手动归档不跨项目", async t => {
  const db = new SessionManager(":memory:");
  t.after(() => db.close());
  const m = db.memory;
  m.save("甲","episodic","故障","锁过期");
  m.manage("甲","episodic","故障","importance", 9);
  assert.throws(() => m.manage("甲","episodic","故障","importance", 11), /整数/);
  m.save("甲","episodic","故障","锁过期",{importance:2});
  m.manage("甲","episodic","故障","pin");
  assert.throws(() => m.manage("甲","episodic","故障","archive"), /常驻/);
  for (let i=0;i<5;i++) {
    const { pinned } = await m.recall("甲","上次出了什么故障");
    assert.equal(pinned[0].mentions, 2);
    assert.equal(pinned[0].importance, 9);
  }
  m.manage("甲","episodic","故障","unpin");
  m.manage("甲","episodic","故障","archive");
  assert.equal(m.pool("甲",false).items.length, 0);
  assert.equal(m.pool("乙",true).items.length, 0);
  assert.equal(m.pool("甲",true).items[0].value, "锁过期");
  m.save("甲","episodic","故障","网络超时");
  const [item] = m.pool("甲",false).items;
  assert.equal(item.mentions, 1);
  assert.equal(item.importance, 5);
});

test("候选只按有原话的不同用户消息计数，标签和估分保留，已处理批次不会被重复计算", async t => {
  const db = new SessionManager(":memory:");
  t.after(() => db.close());
  const id = db.currentId();
  const candidate = {kind:"preference", name:"举例", value:"用 Java 举例", importance:7,
    quote:"用 Java 举例", quotes:["用 Java 举例","使用 Java 讲解","没有出现的原话"], mentions:999};
  const worker = createMemoryWorker(db, async () => JSON.stringify([candidate,candidate]));
  function batch() {
    for (const content of ["请用 Java 举例，用 Java 举例","使用 Java 讲解","请记住用 Java 举例",
      "以后用 Java 举例",...Array(6).fill("其他内容")]) db.appendMessage(id,{role:"user",content,timestamp:Date.now()});
  }
  batch();
  await worker.wake();
  const [pending] = db.candidates(id);
  assert.equal(pending.mentions, 2);
  db.review(id,pending.id,true);
  batch();
  await worker.wake();
  await worker.wake();
  const [item] = db.memory.list("默认","preference");
  assert.equal(item.mentions, 4);
  assert.equal(item.importance, 7);
  assert.equal(db.candidates(id).length, 0);
});
