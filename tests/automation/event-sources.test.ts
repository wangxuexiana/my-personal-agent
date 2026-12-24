import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { EventSource } from "../../src/automation/sources/index.ts";
import { fileWatcher } from "../../src/automation/sources/file-watcher.ts";
import { createRuntime } from "../../src/app/runtime.ts";

test("新增文件触发一次心跳，只发送文件名，旧文件、临时文件和子目录不触发", { timeout: 6000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "agent watch "));
  const old = join(dir, "旧文档.txt");
  const draft = join(dir, "草稿.tmp");
  const paper = join(dir, "论文 待核对.pdf");
  const sub = join(dir, "子目录");
  const nested = join(sub, "另一个文件.txt");
  const inputs: string[] = [];
  const messages: string[] = [];
  const r = createRuntime(":memory:", { heartbeat: { quietStart: 0, quietEnd: 0, cooldownMs: 0,
    decide: async input => {
      inputs.push(input.content);
      return { notify: true, message: "有新文件待核对。" };
    },
  } });
  t.after(async () => {
    await r.close();
    for (const path of [old, draft, paper, nested]) {
      try { unlinkSync(path); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    }
    rmdirSync(sub);
    rmdirSync(dir);
  });
  mkdirSync(sub);
  writeFileSync(old, "已有内容");
  const notice = Promise.withResolvers<void>();
  r.subscribe(m => {
    if (m.type === "heartbeat") {
      messages.push(m.text);
      notice.resolve();
    }
  });
  r.sources.start(fileWatcher(dir));
  writeFileSync(old, "更新旧文档");
  writeFileSync(nested, "子文件");
  writeFileSync(draft, "仅保存在本地的正文");
  await sleep(350);
  assert.equal(inputs.length, 0);
  renameSync(draft, paper);
  await notice.promise;
  writeFileSync(paper, "再次保存");
  await sleep(350);
  assert.equal(inputs.length, 1);
  assert.match(inputs[0], /论文 待核对\.pdf/);
  assert.doesNotMatch(inputs[0], /正文|agent watch|子文件/);
  assert.deepEqual(messages, ["有新文件待核对。"]);
  assert.equal(r.sessions.tasks.list().length, 0);
  assert.equal(r.sources.stop("file-watcher"), true);
  writeFileSync(draft, "内容");
  renameSync(draft, join(dir, "停止后.txt"));
  try {
    await sleep(350);
    assert.equal(inputs.length, 1);
  } finally {
    unlinkSync(join(dir, "停止后.txt"));
  }
});

test("插件按来源去重，重启后丢弃旧回调，切项目和退出会清理所有监听", async t => {
  const r = createRuntime(":memory:");
  t.after(() => r.close());
  const callbacks: Parameters<EventSource["start"]>[0][] = [];
  const stopped: string[] = [];
  function plugin(name: string): EventSource {
    return { name, start(emit) { callbacks.push(emit); }, stop() { stopped.push(name); } };
  }
  const a = plugin("a");
  const event = { id: "1", type: "test.created", content: "测试", timestamp: Date.now() - 1000 };
  r.sources.start(a);
  assert.throws(() => r.sources.start(a), /已启动/);
  r.sources.start(plugin("b"));
  callbacks[0](event);
  callbacks[0](event);
  callbacks[1](event);
  const store = r.sessions.heartbeat;
  assert.equal(store.recent("默认").length, 2);
  assert.equal(store.recent("默认")[0].created_at, event.timestamp);
  r.heartbeat.enable(false);
  callbacks[0]({ ...event, id: "off" });
  r.heartbeat.enable(true);
  r.sources.stop("a");
  r.sources.start(a);
  callbacks[0]({ ...event, id: "late" });
  assert.equal(store.recent("默认").length, 2);
  r.newSession();
  assert.equal(r.sources.list().length, 2);
  r.switchProject("另一个项目");
  assert.deepEqual(stopped, ["a", "b", "a"]);
  callbacks[2](event);
  assert.deepEqual(store.recent("另一个项目"), []);
  r.sources.start(plugin("c"));
  await r.close();
  assert.deepEqual(stopped, ["a", "b", "a", "c"]);
  callbacks[3](event);
  assert.throws(() => r.sources.start(a), /已关闭/);
});

test("启动失败会释放监听位置，不影响其他插件", async t => {
  const r = createRuntime(":memory:");
  t.after(() => r.close());
  r.sources.start({ name: "正常", start() {}, stop() {} });
  assert.throws(() => r.sources.start({ name: "异常", start() { throw new Error("无法启动"); }, stop() {} }), /无法启动/);
  assert.deepEqual(r.sources.list().map(s => s.name), ["正常"]);
  r.sources.start({ name: "异常", start() {}, stop() {} });
  assert.equal(r.sources.list().length, 2);
});
