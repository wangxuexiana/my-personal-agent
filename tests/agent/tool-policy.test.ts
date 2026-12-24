import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createModels, fauxProvider, fauxAssistantMessage as answer, fauxToolCall } from "@earendil-works/pi-ai";
import { createRuntime } from "../../src/app/runtime.ts";
import { SessionManager } from "../../src/storage/session-manager.ts";
import { needsConfirmation, toolPolicies } from "../../src/agent/tool-policy.ts";

test("三档审查按工具和浏览器动作分类，连接 MCP 服务需要单独审查", () => {
  for (const [name, policy] of Object.entries(toolPolicies)) {
    if (policy !== "confirm") continue;
    assert.equal(needsConfirmation("ask", name, {}), true, name);
    assert.equal(needsConfirmation("full", name, {}), false, name);
    const automatic = ["web_search", "web_fetch", "browser_run", "list_workspace", "read_file", "read_document", "mcp_list_tools"];
    assert.equal(needsConfirmation("auto", name, {}), !automatic.includes(name), name);
  }
  assert.ok(needsConfirmation("auto", "mcp_list_tools", { server: "local" }));
  assert.ok(!needsConfirmation("auto", "browser_run", { steps: [{ action: "wait", selector: "main" }] }));
  for (const action of ["click", "type", "select", "unknown"]) {
    assert.ok(needsConfirmation("auto", "browser_run", { steps: [{ action: "wait" }, { action }] }));
  }
  assert.ok(needsConfirmation("auto", "new_tool", {}));
});

test("完全访问仍保留显式禁用、强制确认、本人意图和项目边界", async t => {
  const { connection, mock } = offline();
  const asked: string[] = [];
  const r = createRuntime(":memory:", { connection, policies: { list_files: "deny", read_skill: "confirm" },
    confirmTool: async request => { asked.push(request.tool); return false; } });
  t.after(() => r.close());
  r.sessions.schedules.create(daily);
  r.switchProject("另一个项目");
  r.setReviewMode("full", true);
  mock.setResponses([call("list_files", { path: "." }), call("read_skill", { name: "示例" }), create(), remove(), answer("结束")]);
  r.send("说明功能即可");
  await r.waitForIdle();
  const results = r.sessions.getMessages(r.current.id).filter(m => m.role === "toolResult");
  assert.deepEqual(results.map(m => m.isError), [true, true, true, true]);
  assert.deepEqual(asked, ["read_skill"]);
  assert.equal(r.sessions.schedules.list().length, 1);
});

const daily = { name: "喝水", prompt: "提醒喝水", cron: "0 8 * * *" };
const call = (name: string, args: Record<string, string | number | boolean>, id?: string) =>
  answer([fauxToolCall(name, args, { id })], { stopReason: "toolUse" });
const create = () => call("create_schedule", daily);
const remove = () => call("delete_schedule", { id: 1 });
function offline() {
  const models = createModels();
  const mock = fauxProvider({ provider: "offline", models: [{ id: "test", reasoning: false }] });
  models.setProvider(mock.provider);
  return { mock, connection: { model: mock.getModel(), streamFn: models.streamSimple.bind(models) } };
}

test("按本次发言授权，忽略历史、否定和举例，禁止策略优先，无确认入口时不删除", async t => {
  const { connection, mock } = offline();
  const r = createRuntime(":memory:", { connection, policies: { list_files: "deny" } });
  t.after(() => r.close());
  const memory = call("save_memory", { name: "称呼", value: "小甲" });
  mock.setResponses([
    create(), answer("已创建"), create(), remove(), call("list_files",{ path: "." }), answer("完成"),
    create(), memory, answer("讨论"), memory, answer("已保存"),
  ]);
  r.send("每天早八点提醒我喝水");
  r.send("只查看目录，不要创建或删除提醒");
  r.send("举例，假如我说每天早八点提醒我喝水，记住小甲");
  r.send("请记住我的称呼是小甲");
  await r.waitForIdle();
  const results = r.sessions.getMessages(r.current.id).filter(m => m.role === "toolResult");
  assert.deepEqual(results.map(m => m.isError), [false,true,true,true,true,true,false]);
  assert.equal(r.sessions.schedules.list().length, 1);
  assert.equal(r.sessions.preferences()[0].value, "小甲");
});

test("区分否定保存和要求保存一条否定偏好，插话可以撤回授权", async t => {
  const { connection, mock } = offline();
  const r = createRuntime(":memory:", { connection });
  t.after(() => r.close());
  const save = call("save_memory", { name: "讲解方式", value: "不要用术语" });
  mock.setResponses([
    save, answer("不保存"), save, answer("已保存"),
    () => { r.steer("现在不用创建提醒了"); return answer("准备"); },
    create(), answer("不创建"),
  ]);
  r.send("以后不要记住这句，不要用术语");
  r.send("请记住，以后不要用术语");
  r.send("每天早八点提醒我喝水");
  await r.waitForIdle();
  const results = r.sessions.getMessages(r.current.id).filter(m => m.role === "toolResult");
  assert.deepEqual(results.map(m => m.isError), [true,false,true]);
  assert.equal(r.sessions.preferences()[0].value, "不要用术语");
  assert.equal(r.sessions.schedules.list().length, 0);
});

test("同次执行换调用编号、换属性顺序仍复用，下一次明确要求可以重新创建", async t => {
  const { connection, mock } = offline();
  const r = createRuntime(":memory:", { connection });
  t.after(() => r.close());
  mock.setResponses([
    call("create_schedule", daily, "first"),
    call("create_schedule", { cron: "0  8 * * *", timezone: "Asia/Shanghai", missed: "catch_up",
      prompt: daily.prompt, name: daily.name }, "again"),
    answer("完成"), create(), answer("完成"),
  ]);
  r.send("每天早八点提醒我喝水");
  r.send("再创建一个喝水提醒，每天八点");
  await r.waitForIdle();
  const results = r.sessions.getMessages(r.current.id).filter(m => m.role === "toolResult");
  assert.deepEqual(results[0].content, results[1].content);
  assert.deepEqual(results[1].details, { replayed: true });
  assert.equal(r.sessions.schedules.list().length, 2);
});

test("确认只对指定操作有效，拒绝后不反复询问，重复删除只需确认一次", async t => {
  const { connection, mock } = offline();
  const prompts: number[] = [];
  const r = createRuntime(":memory:", { connection, confirmTool: async req => {
    prompts.push(req.taskId);
    assert.match(JSON.stringify(req.current), /喝水/);
    return prompts.length > 1;
  } });
  t.after(() => r.close());
  r.sessions.schedules.create(daily);
  mock.setResponses([remove(), remove(), answer("取消"), remove(), remove(), answer("已删除")]);
  r.send("删除提醒 1");
  await r.waitForIdle();
  assert.equal(r.sessions.schedules.list().length, 1);
  r.send("删除提醒 1");
  await r.waitForIdle();
  assert.deepEqual(prompts, [1,2]);
  assert.equal(r.sessions.schedules.list().length, 0);
  const results = r.sessions.getMessages(r.current.id).filter(m => m.role === "toolResult");
  assert.deepEqual(results.map(m => m.isError), [true,true,false,false]);
  assert.deepEqual(results[3].details, { replayed: true });
});

test("用户确认期间目标有更改，旧确认不能删除新版", async t => {
  const { connection, mock } = offline();
  const r = createRuntime(":memory:", { connection, confirmTool: async () => {
    r.sessions.schedules.update(1, { name:"新版" });
    return true;
  } });
  t.after(() => r.close());
  r.sessions.schedules.create(daily);
  mock.setResponses([remove(), answer("取消")]);
  r.send("删除提醒 1");
  await r.waitForIdle();
  assert.equal(r.sessions.schedules.get(1).name, "新版");
  assert.match(JSON.stringify(r.sessions.getMessages(r.current.id)), /确认期间/);
});

test("写入中途失败，业务数据和执行记录一起回滚", t => {
  const db = new SessionManager(":memory:");
  t.after(() => db.close());
  const task = db.tasks.create(db.currentId(), "chat", "创建提醒", "interactive")!;
  db.tasks.start(task);
  db.appendMessage(task.session_id, call("create_schedule", daily), task.id);
  const write = db.tasks.localWriter(() => task.id);
  assert.throws(() => write("x", "create_schedule", daily, () => {
    db.schedules.create(daily);
    throw new Error("模拟失败");
  }), /模拟失败/);
  assert.equal(db.tasks.previousResult(task.id, "create_schedule", daily), undefined);
  assert.equal(db.schedules.list().length, 0);
});

test("写入已提交但 Pi 尚未保存结果时进程退出，重启补回结果，续接只复用成功写入", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-receipt-"));
  const file = join(dir, "test.db");
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { createRuntime } from "../../src/app/runtime.ts";
    import { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
    const models = createModels();
    const mock = fauxProvider({provider:"offline",models:[{id:"test",reasoning:false}]});
    models.setProvider(mock.provider);
    mock.setResponses([fauxAssistantMessage([fauxToolCall("create_schedule", ${JSON.stringify(daily)}, {id:"original"})],
      {stopReason:"toolUse"})]);
    const r = createRuntime(process.argv[1], {connection:{model:mock.getModel(),streamFn:models.streamSimple.bind(models)}});
    r.subscribe(m => {
      if (m.type === "agent" && m.event.type === "tool_execution_end" && !m.event.isError) process.exit(75);
    });
    r.send("每天早八点提醒我喝水");
    await r.waitForIdle();
  `, file], { cwd: import.meta.dirname, encoding: "utf8", windowsHide: true, timeout: 10000 });
  assert.equal(child.status, 75, child.stderr);
  const { connection, mock } = offline();
  const r = createRuntime(file, { connection });
  try {
    const [task] = r.sessions.tasks.list();
    assert.equal(task.status, "interrupted");
    const restored = r.sessions.getMessages(task.session_id).at(-1);
    assert.ok(restored?.role === "toolResult");
    assert.equal(restored.toolCallId, "original");
    assert.deepEqual(restored.details, { source: "receipt" });
    assert.equal(mock.state.callCount, 0);
    mock.setResponses([create(), call("create_schedule", { ...daily, cron:"0 9 * * *" }), answer("核实完成")]);
    r.recoverTask(task.id);
    await r.waitForIdle();
    const results = r.sessions.getMessages(task.session_id).filter(m => m.role === "toolResult");
    assert.deepEqual(results.map(m => m.isError), [false,false,true]);
    assert.deepEqual(results[1].content, restored.content);
    assert.equal(r.sessions.schedules.list().length, 1);
    assert.equal(r.sessions.tasks.get(task.id).status, "completed");
  } finally {
    await r.close();
    unlinkSync(file);
    rmdirSync(dir);
  }
});
