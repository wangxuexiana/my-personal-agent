import assert from "node:assert/strict";
import { mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createModels, fauxAssistantMessage as answer, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createMemoryWorker } from "../../src/memory/memory-worker.ts";
import { createRuntime } from "../../src/app/runtime.ts";
import { SCAN_MS } from "../../src/tasks/schedules.ts";
import { SessionManager } from "../../src/storage/session-manager.ts";

function offline() {
  const models = createModels();
  const mock = fauxProvider({ provider: "offline", models: [{ id: "test", reasoning: false }] });
  models.setProvider(mock.provider);
  const connection = { model: mock.getModel(), streamFn: models.streamSimple.bind(models) };
  return { mock, runtime: createRuntime(":memory:", { connection }) };
}

test("重启后保留画像、原偏好、项目事实、经历和 Markdown，同名更新和删除只影响指定项目及类型", t => {
  const dir = mkdtempSync(join(tmpdir(), "personal-memory-"));
  const file = join(dir, "test.db");
  let db = new SessionManager(file);
  const session = db.createSession("教学");
  db.selectSession(session);
  db.remember("讲解风格", "通俗");
  db.memory.save("教学", "profile", "职业", "后端");
  db.memory.save("教学", "semantic", "语言", "Java");
  db.memory.save("教学", "semantic", "语言", "TypeScript");
  db.memory.save("论文", "semantic", "语言", "Python");
  db.memory.save("教学", "episodic", "语言", "上周换了语言");
  const md = "# 检查\n\n1. 看日志\n2. 核对编号";
  db.memory.skills.save("教学", "排查", md);
  db.close();
  db = new SessionManager(file);
  const m = db.memory;
  t.after(() => {
    db.close();
    m.skills.forget("教学", "排查");
    rmdirSync(m.skills.directory("教学"));
    rmdirSync(file + ".skills");
    unlinkSync(file);
    rmdirSync(dir);
  });
  assert.equal(db.projectOf(db.currentId()), "教学");
  assert.equal(m.list("论文", "profile")[0].value, "后端");
  assert.equal(m.list("论文", "preference")[0].value, "通俗");
  assert.deepEqual(m.list("教学", "semantic").map(x => x.value), ["TypeScript"]);
  assert.equal(m.list("论文", "episodic").length, 0);
  assert.deepEqual(m.skills.names("教学"), ["排查"]);
  assert.deepEqual(m.skills.names("论文"), []);
  assert.equal(m.skills.read("教学", "排查"), md);
  assert.throws(() => m.skills.read("论文", "排查"), /没有/);
  assert.throws(() => m.skills.read("教学", "../test.db"), /技能名/);
  m.skills.save("教学", "排查", "更新");
  assert.equal(m.skills.read("教学", "排查"), "更新");
  assert.ok(m.skills.forget("教学", "排查"));
  assert.ok(m.forget("教学", "semantic", "语言"));
  assert.equal(m.list("教学", "episodic").length, 1);
  assert.equal(m.list("论文", "semantic")[0].value, "Python");
  assert.ok(m.forget("论文", "profile", "职业"));
  assert.deepEqual(m.list("教学", "profile"), []);
});

test("自然语言保存时纠正误标的项目事实，切换后不带旧对话和技能，画像继续共享", async t => {
  const { runtime: r, mock } = offline();
  t.after(() => r.close());
  r.switchProject("教学");
  const first = r.current.id;
  const memory = r.sessions.memory;
  r.sessions.remember("职业", "曾经的职业");
  memory.save("教学", "profile", "职业", "后端开发");
  memory.skills.save("教学", "旧技能", "私有步骤");
  let other = "";
  mock.setResponses([
    answer([fauxToolCall("save_memory", { name:"语言", value:"TypeScript", kind:"preference" })], {stopReason:"toolUse"}),
    answer("已保存"),
    ctx => { other = JSON.stringify(ctx.messages); return answer("其他项目"); },
  ]);
  // 第一次写入后不启动外部向量服务。新项目仍走真实的召回和请求组装。
  const recall = memory.recall.bind(memory);
  t.mock.method(memory, "recall", (project: string, query: string) => recall(project, project === "教学" ? "" : query));
  r.send("请记住这个项目用 TypeScript");
  await r.waitForIdle();
  assert.equal(memory.list("教学","semantic")[0].value, "TypeScript");
  assert.deepEqual(r.sessions.preferences().map(p => p.name), ["职业"]);
  r.switchProject("论文");
  r.send("我从事什么工作");
  await r.waitForIdle();
  assert.match(other, /后端开发/);
  assert.doesNotMatch(other, /TypeScript|旧技能|私有步骤|曾经的职业/);
  r.switchProject("教学");
  assert.equal(r.current.id, first);
  r.newSession();
  assert.equal(r.current.project, "教学");
  assert.notEqual(r.current.id, first);
});

test("后台提取的项目记忆在确认前不可用，用户在原会话确认后才保存", async t => {
  const db = new SessionManager(":memory:");
  t.after(() => db.close());
  const session = db.createSession("教学");
  for (let i = 0; i < 10; i++) {
    db.appendMessage(session, {role:"user", content:"这个项目的发布流程是先测试再上线", timestamp:Date.now()});
  }
  const worker = createMemoryWorker(db, async () => JSON.stringify([
    {kind:"preference", name:"发布流程", value:"先测试再上线", quote:"先测试再上线"},
  ]));
  await worker.wake();
  const [candidate] = db.candidates(session);
  assert.equal(candidate.kind, "semantic");
  assert.equal(db.memory.list("教学","semantic").length, 0);
  db.review(session, candidate.id, true);
  assert.equal(db.memory.list("教学","semantic")[0].value, "先测试再上线");
  assert.equal(db.memory.list("论文","semantic").length, 0);
  assert.equal(db.preferences().length, 0);
});

test("同名后台任务分项目，会话切换后定时任务仍读取创建时项目的技能", async t => {
  t.mock.timers.enable({apis:["Date","setInterval"],now:Date.parse("2030-01-01T07:59:55+08:00")});
  const {runtime:r, mock} = offline();
  t.after(() => r.close());
  r.switchProject("甲");
  r.sessions.memory.skills.save("甲","检查","只属于甲的步骤");
  const manual = {type:"schedule.triggered", source:"scheduler", taskId:"日报", content:"今天的任务"} as const;
  let received = "";
  mock.setResponses([answer("第一份"),
    answer([fauxToolCall("create_schedule", {name:"检查",prompt:"执行检查",cron:"0 8 * * *"})], {stopReason:"toolUse"}),
    answer("已创建"), answer("第二份"),
    answer([fauxToolCall("read_skill", {name:"检查"})], {stopReason:"toolUse"}),
    ctx => { received = JSON.stringify(ctx.messages); return answer("已读取"); },
  ]);
  const first = r.dispatch(manual);
  await r.waitForIdle(first.sessionId);
  r.send("每天早上八点提醒我执行检查");
  await r.waitForIdle();
  r.switchProject("乙");
  const other = r.dispatch(manual);
  await r.waitForIdle(other.sessionId);
  assert.notEqual(first.sessionId, other.sessionId);
  assert.equal(r.sessions.projectOf(first.sessionId), "甲");
  assert.equal(r.sessions.projectOf(other.sessionId), "乙");
  t.mock.timers.tick(SCAN_MS);
  await Promise.all(r.taskSessions().map(s => r.waitForIdle(s.id)));
  assert.match(received, /只属于甲的步骤/);
});
