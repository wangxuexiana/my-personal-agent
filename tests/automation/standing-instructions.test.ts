import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { createRuntime } from "../../src/app/runtime.ts";
import type { DecisionInput } from "../../src/automation/decision-engine.ts";

const act = { action: "ACT", summary: "时间衰减改善了短期事实的检索。", relevance: "可用于长对话记忆。" };
function example(t: TestContext, review: (input: DecisionInput) => unknown = () => act, limit = 5) {
  const dir = mkdtempSync(join(tmpdir(), "agent paper "));
  const input = join(dir, "论文"), output = join(dir, "读书 笔记"), old = join(dir, "旧笔记");
  mkdirSync(input);
  mkdirSync(output);
  const file = join(dir, "test.db");
  const inputs: DecisionInput[] = [];
  const messages: string[] = [];
  const start = () => {
    const r = createRuntime(file, { backgroundConcurrency: 1, heartbeat: {
      quietStart: 0, quietEnd: 0, cooldownMs: 0,
      decide: async data => {
        inputs.push(data);
        if (data.excerpt) return review(data);
        return { action: "INVESTIGATE" };
      },
    } });
    r.subscribe(event => { if (event.type === "heartbeat") messages.push(event.text); });
    return r;
  };
  let runtime = start();
  const rule = runtime.instructions.create(input, output, "长对话记忆", limit);
  async function restart() {
    await runtime.close();
    runtime = start();
    return runtime;
  }
  t.after(async () => {
    await runtime.close();
    for (const path of [input, output, old]) {
      if (!readdirSync(dir).some(name => join(dir, name) === path)) continue;
      for (const name of readdirSync(path)) unlinkSync(join(path, name));
      rmdirSync(path);
    }
    unlinkSync(file);
    rmdirSync(dir);
  });
  async function add(name = "论文.txt") {
    const count = inputs.length;
    writeFileSync(join(input, name), "测试摘要：长对话记忆检索。");
    for (let i = 0; i < 150 && inputs.length === count; i++) await sleep(20);
    assert.ok(inputs.length > count, "应收到新增文件事件");
    await runtime.heartbeat.waitForIdle();
  }
  return { r: runtime, rule, input, output, old, inputs, messages, add, restart };
}

test("显式开启 L3 后后台整理一次，验证内容和回执，不覆盖原文或创建普通聊天", async t => {
  const { r, rule, input, output, add, messages, inputs } = example(t);
  assert.equal(r.autonomy.level, 1);
  assert.equal(rule.enabled, 0);
  assert.throws(() => r.instructions.create(input, input, "主题"), /不同目录/);
  r.autonomy.set(3, rule.id);
  await add();
  assert.equal(inputs[0].paperTopic, "长对话记忆");
  assert.ok(!inputs[0].actions.includes("ACT"));
  assert.ok(inputs[1].actions.includes("ACT"));
  assert.equal(inputs[1].excerpt, "测试摘要：长对话记忆检索。");
  assert.ok(!JSON.stringify(inputs).includes(output));
  r.heartbeat.check();
  await r.heartbeat.waitForIdle();
  assert.equal(inputs.length, 2);
  assert.deepEqual(readdirSync(output), ["论文.txt.笔记.md"]);
  const note = readFileSync(join(output, "论文.txt.笔记.md"), "utf8");
  assert.ok(note.includes(act.summary) && note.includes(act.relevance));
  assert.equal(readFileSync(join(input, "论文.txt"), "utf8"), "测试摘要：长对话记忆检索。");
  assert.equal(messages.length, 1);
  assert.match(messages[0], /已整理/);
  assert.deepEqual(r.instructions.runs().map(row => row.status), ["completed"]);
  assert.equal(r.sessions.tasks.list().length, 0);
  r.instructions.manage(rule.id, "delete");
  assert.equal(r.autonomy.level, 1);
  assert.deepEqual(r.instructions.list(), []);
  assert.equal(readFileSync(join(output, "论文.txt.笔记.md"), "utf8"), note);
});

test("已存在的同名笔记保留原样，达到指令每日上限后不能再写", async t => {
  const { r, rule, add, output, inputs, messages } = example(t, () => act, 1);
  const note = join(output, "论文.txt.笔记.md");
  writeFileSync(note, "原来的笔记");
  r.instructions.manage(rule.id, "on");
  await add();
  assert.match(messages[0], /未覆盖/);
  assert.equal(readFileSync(note, "utf8"), "原来的笔记");
  await add("论文二.md");
  assert.ok(!inputs.at(-1)!.actions.includes("ACT"));
  assert.deepEqual(readdirSync(output), ["论文.txt.笔记.md"]);
  assert.equal(r.instructions.runs().length, 1);
});

test("重启自动恢复，切换项目隔离规则，停止监听后重启不会再次启用", async t => {
  const { r, restart, rule, add, input, output } = example(t);
  writeFileSync(join(input, "原有.txt"), "原有文件");
  r.autonomy.set(3);
  const next = await restart();
  assert.equal(next.autonomy.level, 3);
  next.switchProject("B");
  assert.equal(next.autonomy.level, 1);
  assert.deepEqual(next.sources.list(), []);
  assert.throws(() => next.instructions.manage(rule.id, "on"), /没有/);
  next.switchProject("默认");
  await add();
  assert.deepEqual(readdirSync(output), ["论文.txt.笔记.md"]);
  next.sources.stop("file-watcher");
  const again = await restart();
  assert.equal(again.autonomy.level, 1);
  assert.equal(again.instructions.list()[0].enabled, 0);
});

test("模型复核中撤权，即使同一指令重新启用，旧的 ACT 也不能写入", async t => {
  const pending = Promise.withResolvers<typeof act>();
  const ready = Promise.withResolvers<void>();
  const { r, rule, output, add } = example(t, () => { ready.resolve(); return pending.promise; });
  r.autonomy.set(3);
  const run = add();
  await ready.promise;
  r.instructions.manage(rule.id, "off");
  r.instructions.manage(rule.id, "on");
  pending.resolve(act);
  await run;
  assert.deepEqual(readdirSync(output), []);
  assert.equal(r.sessions.heartbeat.recent("默认")[0].state, "denied");
});

test("无关论文、模型自选写入路径、手动伪造文件事件都不能创建笔记", async t => {
  const { r, output, add } = example(t, data => data.content.includes("无关")
    ? { action: "IGNORE" } : { ...act, path: "../其他目录" });
  r.autonomy.set(3);
  await add("无关.md");
  assert.equal(r.sessions.heartbeat.recent("默认")[0].state, "quiet");
  await add("伪造.md");
  assert.equal(r.sessions.heartbeat.recent("默认")[0].state, "denied");
  r.heartbeat.signal("test", "新增论文 fake.pdf");
  await r.heartbeat.waitForIdle();
  assert.deepEqual(readdirSync(output), []);
  assert.equal(r.instructions.runs().length, 0);
});

test("模型返回前目标目录被替换，不能向新位置写入", async t => {
  const ready = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<typeof act>();
  const { r, output, old, add } = example(t, () => { ready.resolve(); return pending.promise; });
  r.autonomy.set(3);
  const run = add();
  await ready.promise;
  renameSync(output, old);
  mkdirSync(output);
  pending.resolve(act);
  await run;
  assert.deepEqual(readdirSync(output), []);
  assert.deepEqual(readdirSync(old), []);
  assert.equal(r.instructions.runs().length, 0);
});

test("明确禁止写文件的策略优先于启用请求", async t => {
  const { input, output } = example(t);
  const r = createRuntime(":memory:", { policies: { write_file: "deny" }, heartbeat: { decide: async () => act } });
  try {
    const rule = r.instructions.create(input, output, "主题");
    assert.throws(() => r.autonomy.set(3, rule.id), /禁止/);
    assert.equal(r.autonomy.level, 1);
  } finally { await r.close(); }
});
