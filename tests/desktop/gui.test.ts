import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { startGui } from "../../src/desktop/server.ts";
import { setAutomatic } from "../../src/learning/automatic.ts";

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "personal-agent-gui-"));
  const file = join(dir, "sessions.db");
  const models = createModels();
  const mock = fauxProvider({ provider: "offline", models: [{ id: "test", reasoning: false }] });
  models.setProvider(mock.provider);
  const options = { workspace: join(dir, "workspace"), connection: { model: mock.getModel(), streamFn: models.streamSimple.bind(models) } };
  let app = await startGui(file, 0, options);
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function post(action: string, data = {}, headers = {}) {
    return fetch(app.origin + "/api", { method: "POST", headers: {
      "Content-Type": "application/json", Authorization: "Bearer " + app.token, ...headers,
    }, body: JSON.stringify({ action, id: app.runtime.current.id, ...data }), signal: AbortSignal.timeout(8000) });
  }
  async function send(action: string, data = {}) {
    const response = await post(action, data);
    const result = await response.json();
    assert.equal(response.status, 200, result.error);
    return result;
  }
  async function listen() {
    const response = await post("events");
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let pending = "";
    return async function next() {
      while (!pending.includes("\n")) {
        const part = await reader.read();
        assert.ok(!part.done);
        pending += part.value;
      }
      const end = pending.indexOf("\n");
      const data = JSON.parse(pending.slice(0, end));
      pending = pending.slice(end + 1);
      return data;
    };
  }
  async function restart() { await app.close(); app = await startGui(file, 0, options); }
  return { app, mock, post, send, listen, restart };
}

test("桌面聊天流式返回，重启保留会话与标题，隔离飞书和过期页面", async t => {
  const { app, mock, send, listen, post, restart } = await setup(t);
  const { sessions } = app.runtime;
  const bg = sessions.taskSession("feishu:private");
  const first = app.runtime.current.id;
  const next = await listen();
  assert.equal((await next()).state.sessions.length, 1);
  assert.equal((await post("switch", { target: bg })).status, 400);
  mock.setResponses([fauxAssistantMessage("答案是 **42**")]);
  await send("send", { text: "17+25" });
  let text = "";
  for (;;) {
    const event = await next();
    if (event.delta) text += event.delta;
    if (event.state && !event.state.busy) break;
  }
  assert.equal(text, "答案是 **42**");
  await send("rename", { text: "算术" });
  await send("new");
  assert.equal((await post("send", { id: first, text: "不能串话" })).status, 400);
  assert.deepEqual(app.runtime.current.agent.state.messages.map(m => m.role), ["system"]);
  assert.deepEqual(sessions.getMessages(app.runtime.current.id), []);
  await send("project", { text: "新项目" });
  await send("delete");
  await send("switch", { target: first });
  await restart();
  const state = (await (await listen())()).state;
  assert.equal(state.id, first);
  assert.equal(state.sessions.find((s: {id:number}) => s.id === first).title, "算术");
  assert.deepEqual(state.messages.map((m: {text:string}) => m.text), ["17+25", text]);
});

test("记忆按项目审核，保护自动学习的目标会话，验证本机接口来源", async t => {
  const { app, send, post } = await setup(t);
  const { sessions } = app.runtime;
  const first = app.runtime.current.id;
  const candidate = sessions.propose(first, { name:"语言", value:"中文", quote:"请说中文" });
  setAutomatic(sessions, { id:first, enabled:true, account:"offline" }, 0);
  assert.equal((await post("delete")).status, 400);
  assert.equal((await post("memory", {}, { Origin: "https://example.org" })).status, 403);
  assert.equal((await post("memory", {}, { Authorization:"" })).status, 403);
  assert.equal((await fetch(app.origin + "/../src/agent/agent.ts")).status, 403);
  await send("project", { text:"另一个项目" });
  assert.equal((await send("memory")).candidates.length, 0);
  assert.equal((await post("review", { candidate, accept:true })).status, 400);
  await send("switch", { target:first });
  await send("new");
  assert.equal((await send("memory")).candidates.length, 1);
  await send("review", { candidate, accept:true });
  assert.equal((await send("memory")).items[0].value, "中文");
});

test("默认连续搜索和读网页没有弹窗，逐项确认模式暂停同一工具，忙时不能提权", async t => {
  const { app, mock, send, post, listen } = await setup(t);
  const next = await listen();
  assert.equal((await next()).state.reviewMode, "auto");
  const { agent } = app.runtime.current;
  const calls: string[] = [];
  agent.state.tools = agent.state.tools.map(tool => !["web_search", "web_fetch"].includes(tool.name) ? tool : {
    ...tool, async execute() {
      calls.push(tool.name);
      return { content: [{ type: "text" as const, text: "离线结果" }], details: {} };
    },
  });
  const search = () => fauxAssistantMessage([fauxToolCall("web_search", { query: "徐家汇" })], { stopReason: "toolUse" });
  const read = () => fauxAssistantMessage([fauxToolCall("web_fetch", { url: "https://example.org/" })], { stopReason: "toolUse" });
  mock.setResponses([search(), read(), read(), fauxAssistantMessage("完成"), read(), fauxAssistantMessage("已拒绝")]);
  await send("send", { text: "搜索并查看两条结果" });
  while (true) {
    const event = await next();
    assert.ok(!event.approval && !event.state?.approval);
    if (event.state && !event.state.busy && event.state.messages.length) break;
  }
  await app.runtime.waitForIdle();
  assert.deepEqual(calls, ["web_search", "web_fetch", "web_fetch"]);
  await send("tools.review", { from: "auto", mode: "ask" });
  await send("send", { text: "再读一次" });
  let approval;
  while (!approval) approval = (await next()).approval;
  assert.equal(approval.request.tool, "web_fetch");
  assert.equal((await post("tools.review", { from: "ask", mode: "full", acknowledged: true })).status, 400);
  await send("answer", { ticket: approval.id, allow: false });
  await app.runtime.waitForIdle();
  assert.equal(calls.length, 3);
});

test("桌面完全访问须主动开启，切换和重启恢复普通模式，过期页面无法自动授权", async t => {
  const { app, mock, post, send, listen, restart } = await setup(t);
  const { workspace } = (await (await listen())()).state;
  const full = { from: "ask", mode: "full", acknowledged: true };
  assert.equal((await post("tools.review", { from: "auto", mode: "unknown" })).status, 400);
  assert.equal((await post("tools.review", full)).status, 400);
  await send("tools.review", { from: "auto", mode: "ask" });
  assert.equal((await post("tools.review", { ...full, acknowledged: false })).status, 400);
  await send("tools.review", full);
  assert.equal((await post("send", { text: "旧窗口", reviewMode: "ask" })).status, 400);
  const path = "full-test.txt";
  mock.setResponses([fauxAssistantMessage([fauxToolCall("write_file", { path, content: "已写入" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("完成")]);
  await send("send", { text: "创建样例", reviewMode: "full" });
  await app.runtime.waitForIdle();
  assert.equal(readFileSync(join(workspace, path), "utf8"), "已写入");
  await send("new");
  assert.equal(app.runtime.reviewMode, "ask");
  await send("tools.review", full);
  await restart();
  assert.equal((await (await listen())()).state.reviewMode, "ask");
  await send("tools.review", { from: "ask", mode: "auto" });
  await restart();
  assert.equal((await (await listen())()).state.reviewMode, "auto");
});

test("桌面工具清单展示工作目录，新建文件先展示参数，确认后才写入", async t => {
  const { app, mock, send, listen } = await setup(t);
  const next = await listen();
  const { state } = await next();
  assert.ok(state.tools.some((x: {name: string}) => x.name === "browser_run"));
  const args = { path: "test.txt", content: "确认样例" };
  const path = join(state.workspace, args.path);
  mock.setResponses([fauxAssistantMessage([fauxToolCall("write_file", args)], { stopReason: "toolUse" }), fauxAssistantMessage("完成")]);
  await send("send", { text: "生成测试文件" });
  let approval;
  while (!approval) approval = (await next()).approval;
  assert.deepEqual(approval.request.args, args);
  assert.equal(existsSync(path), false);
  await send("answer", { ticket: approval.id, allow: true });
  await app.runtime.waitForIdle();
  assert.equal(readFileSync(path, "utf8"), args.content);
});

test("停止生成，工具修改定时任务必须收到当前确认编号", async t => {
  const { app, mock, post, send, listen } = await setup(t);
  const next = await listen();
  const entered = Promise.withResolvers<void>();
  const plan = app.runtime.sessions.schedules.create({ name:"测试", prompt:"检查", cron:"0 8 * * *" });
  mock.setResponses([async (_, options) => {
    entered.resolve();
    await new Promise<void>(r => options!.signal!.addEventListener("abort", () => r(), { once:true }));
    return fauxAssistantMessage("已停止");
  }, fauxAssistantMessage([fauxToolCall("pause_schedule", { id:plan.id, paused:true })], { stopReason:"toolUse" }),
  fauxAssistantMessage("已暂停")]);
  await send("send", { text:"长消息" });
  await entered.promise;
  assert.equal((await post("new")).status, 400);
  await send("stop");
  await app.runtime.waitForIdle();
  await send("send", { text:"暂停提醒" });
  let ticket;
  while (!ticket) ticket = (await next()).approval?.id;
  assert.equal((await post("answer", { ticket:"old", allow:true })).status, 400);
  assert.equal(app.runtime.sessions.schedules.get(plan.id).enabled, 1);
  await send("answer", { ticket, allow:true });
  await app.runtime.waitForIdle();
  assert.equal((await send("tasks")).plans[0].status, "暂停");
});
