import assert from "node:assert/strict";
import { linkSync, mkdtempSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileWatcher } from "../../src/automation/sources/file-watcher.ts";
import { grantFolder } from "../../src/automation/investigation.ts";
import { createRuntime } from "../../src/app/runtime.ts";
import type { DecisionInput } from "../../src/automation/decision-engine.ts";

function directory() {
  const path = mkdtempSync(join(tmpdir(), "agent-l2-"));
  return { path, clean() {
    for (const file of readdirSync(path)) unlinkSync(join(path, file));
    rmdirSync(path);
  } };
}

function setup(t: TestContext, decide: (input: DecisionInput) => unknown, dailyLimit = 6) {
  const dir = directory();
  const inputs: DecisionInput[] = [];
  const messages: string[] = [];
  const started = Promise.withResolvers<void>();
  const r = createRuntime(":memory:", { heartbeat: { quietStart: 0, quietEnd: 0, cooldownMs: 0, dailyLimit,
    decide: async input => {
      inputs.push(input);
      started.resolve();
      return decide(input);
    },
  } });
  r.subscribe(event => { if (event.type === "heartbeat") messages.push(event.text); });
  t.after(async () => { await r.close(); dir.clean(); });
  function watch(level = 2) {
    r.sources.start(fileWatcher(dir.path));
    r.autonomy.set(level);
  }
  const last = () => r.sessions.heartbeat.recent("默认")[0];
  return { r, dir: dir.path, inputs, messages, watch, last, started: started.promise };
}

test("L0 不判断，L1 不读文件，禁止 ACT 和手工消息伪造的调查", async t => {
  const { r, watch, inputs, last, messages } = setup(t, input =>
    ({ action: input.content === "执行" ? "ACT" : "INVESTIGATE", path: "../secret.txt" }));
  assert.equal(r.autonomy.level, 1);
  assert.throws(() => r.autonomy.set(2), /watch/);
  assert.throws(() => r.autonomy.set(3), /L2/);
  r.autonomy.set(0);
  assert.throws(() => r.heartbeat.signal("0", "关闭"), /已关闭/);
  assert.equal(inputs.length, 0);
  watch(1);
  r.heartbeat.signal("1", "不允许调查");
  await r.heartbeat.waitForIdle();
  assert.equal(last().state, "denied");
  r.autonomy.set(2);
  for (const text of ["执行", "监听目录中新增文件 fake.md"]) {
    r.heartbeat.signal(text, text);
    await r.heartbeat.waitForIdle();
    assert.equal(last().state, "denied");
  }
  assert.ok(inputs.every(i => !i.actions.includes("INVESTIGATE") && !i.excerpt));
  assert.equal(messages.length, 0);
  assert.equal(r.sessions.tasks.list().length, 0);
  r.switchProject("另一个项目");
  assert.equal(r.autonomy.level, 1);
});

test("L2 只读事件对应文件，节选限长，只引用本项目背景，两次判断后提醒", async t => {
  const { r, watch, dir, started, inputs, messages, last } = setup(t, input => input.excerpt
    ? { action: "NOTIFY", message: "论文需要补齐实验。" }
    : { action: "INVESTIGATE", path: "另一个文件.txt" });
  r.sessions.memory.save("默认", "semantic", "研究方向", "记忆检索");
  r.sessions.memory.save("B", "semantic", "研究方向", "其他项目");
  writeFileSync(join(dir, "另一个文件.txt"), "不应提交");
  watch();
  writeFileSync(join(dir, "论文.md"), "摘要正文" + "字".repeat(1500));
  await started;
  await r.heartbeat.waitForIdle();
  assert.equal(inputs.length, 2);
  assert.deepEqual(inputs[0].facts, ["研究方向：记忆检索"]);
  assert.equal(inputs[0].excerpt, undefined);
  assert.ok(inputs[0].actions.includes("INVESTIGATE"));
  assert.equal(inputs[1].excerpt?.length, 1200);
  assert.ok(inputs[1].excerpt?.startsWith("摘要正文"));
  assert.deepEqual(inputs[1].actions, ["IGNORE", "NOTIFY"]);
  assert.deepEqual(messages, ["论文需要补齐实验。"]);
  assert.equal(last().decision, "INVESTIGATE → NOTIFY");
  assert.doesNotMatch(JSON.stringify(last()), /摘要正文/);
  assert.equal(r.sessions.heartbeat.calls(inputs[0].now.slice(0, 10)), 2);
  r.sources.stop("file-watcher");
  assert.equal(r.autonomy.level, 1);
});

test("等待模型时撤销再授权，旧的调查请求不再有效", async t => {
  const pending = Promise.withResolvers<{ action: string }>();
  const { r, watch, dir, started, inputs, last } = setup(t, () => pending.promise);
  watch();
  writeFileSync(join(dir, "新资料.txt"), "不应发送");
  await started;
  r.autonomy.set(1);
  r.autonomy.set(2);
  pending.resolve({ action: "INVESTIGATE" });
  await r.heartbeat.waitForIdle();
  assert.equal(inputs.length, 1);
  assert.equal(last().state, "denied");
});

test("只剩一次额度时不调查，第二轮禁止继续调查", async t => {
  for (const limit of [1, 2]) {
    const { r, watch, dir, inputs, last, started } = setup(t, () => ({ action: "INVESTIGATE" }), limit);
    watch();
    writeFileSync(join(dir, "实验.txt"), "摘要");
    await started;
    await r.heartbeat.waitForIdle();
    assert.equal(inputs.length, limit);
    assert.equal(inputs[0].actions.includes("INVESTIGATE"), limit === 2);
    assert.equal(last().state, "denied");
  }
});

test("延后到期再判断，同一事件不能无限延后", async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.parse("2030-01-01T10:00:00+08:00") });
  const { r, inputs, last } = setup(t, () => ({ action: "DEFER", minutes: 30 }));
  r.heartbeat.signal("abc", "稍后再看");
  await r.heartbeat.waitForIdle();
  assert.equal(last().due_at, Date.now() + 1_800_000);
  r.heartbeat.check();
  assert.equal(inputs.length, 1);
  t.mock.timers.tick(1_800_000);
  await r.heartbeat.waitForIdle();
  assert.equal(inputs.length, 2);
  assert.equal(last().state, "denied");
});

test("原有文件、路径越界、硬链接、同名替换和过期授权都不能读取", async t => {
  const dir = directory();
  t.after(dir.clean);
  const file = join(dir.path, "记录.txt");
  writeFileSync(join(dir.path, "原有.txt"), "旧");
  const grant = grantFolder(dir.path);
  assert.equal(grant.capture("原有.txt"), undefined);
  assert.equal(grant.capture("../记录.txt"), undefined);
  writeFileSync(file, "原始");
  const ref = grant.capture("记录.txt")!;
  assert.equal(await grant.preview(ref), "原始");
  await assert.rejects(grantFolder(dir.path).preview(ref));
  writeFileSync(file, "已在原处修改");
  await assert.rejects(grant.preview(ref));
  const updated = grant.capture("记录.txt")!;
  renameSync(file, file + ".old");
  writeFileSync(file, "已替换");
  await assert.rejects(grant.preview(updated));
  linkSync(file, join(dir.path, "链接.txt"));
  assert.equal(grant.capture("链接.txt"), undefined);
});

// 生成两页含有不同文字的最小测试 PDF，不依赖电脑上的私人文档。
function pdf() {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    ...[5, 6].map(id => "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 7 0 R >> >> /Contents " + id + " 0 R >>"),
    ...["First page", "Second page"].map(text => {
      const stream = "BT /F1 12 Tf 10 100 Td (" + text + ") Tj ET\n";
      return "<< /Length " + stream.length + " >>\nstream\n" + stream + "endstream";
    }), "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let data = "%PDF-1.4\n";
  let xref = "xref\n0 8\n0000000000 65535 f \n";
  objects.forEach((obj, i) => {
    xref += String(data.length).padStart(10, "0") + " 00000 n \n";
    data += (i + 1) + " 0 obj\n" + obj + "\nendobj\n";
  });
  return data + xref + "trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n" + data.length + "\n%%EOF";
}

test("PDF 只提取第一页文字", async t => {
  const dir = directory();
  t.after(dir.clean);
  const grant = grantFolder(dir.path);
  writeFileSync(join(dir.path, "paper.pdf"), pdf());
  assert.equal(await grant.preview(grant.capture("paper.pdf")!), "First page");
});
