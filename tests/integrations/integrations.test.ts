import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createModels, fauxAssistantMessage as answer, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createRuntime } from "../../src/app/runtime.ts";
import { registerIntegrations, type Integration } from "../../src/integrations/index.ts";
import { createFeishuClient, type CalendarQuery } from "../../src/integrations/feishu/client.ts";
import { todayAgenda } from "../../src/integrations/feishu/calendar.ts";
import { createFeishuConnector } from "../../src/integrations/feishu/connector.ts";
import { createFeishuIntegration } from "../../src/integrations/feishu/index.ts";

const tool = "feishu_get_bot_info";
const agendaTool = "feishu_today_agenda";
// 模拟模型选择工具。使用真实的 Runtime、Pi 工具循环和内存数据库。
function setup(t: TestContext, plugins: Integration[], deny = false) {
  const models = createModels();
  const mock = fauxProvider({ provider: "offline", models: [{ id: "test", reasoning: false }] });
  models.setProvider(mock.provider);
  const runtime = createRuntime(":memory:", {
    integrations: plugins, policies: deny ? { [tool]: "deny" } : undefined,
    connection: { model: mock.getModel(), streamFn: models.streamSimple.bind(models) },
  });
  t.after(() => runtime.close());
  return { runtime, mock };
}

async function query(t: TestContext, plugin: Integration, deny = false,
  name = tool, prompt = "当前接入的飞书机器人叫什么？", expectError = deny) {
  const { runtime, mock } = setup(t, [plugin], deny);
  let returned = "";
  mock.setResponses([
    answer([fauxToolCall(name, {})], { stopReason: "toolUse" }),
    ctx => {
      const last = ctx.messages.at(-1);
      if (last?.role === "toolResult") returned = JSON.stringify(last.content);
      return answer("结束");
    },
  ]);
  runtime.send(prompt);
  await runtime.waitForIdle();
  const results = runtime.sessions.getMessages(runtime.current.id).filter(m => m.role === "toolResult");
  assert.equal(results.length, 1);
  const [result] = results;
  assert.equal(result.toolName, name);
  assert.equal(returned, JSON.stringify(result.content));
  assert.equal(result.isError, expectError, JSON.stringify(result.content));
  const text = result.content[0];
  assert.equal(text.type, "text");
  return text.text;
}

test("只读飞书工具只向模型回填名称和状态，令牌只用于固定 API", async t => {
  const request = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://open.feishu.cn/open-apis/bot/v3/info/");
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer fake-token");
    return Response.json({ code: 0, bot: { app_name: "小助手", activate_status: 2, open_id: "private" } });
  });
  const text = await query(t, createFeishuIntegration(createFeishuConnector("fake-token")));
  assert.deepEqual(JSON.parse(text), { name: "小助手", status: 2 });
  assert.equal(request.mock.callCount(), 1);
});

test("权限拒绝时不会请求飞书，未启用时不注册工具", async t => {
  const { runtime } = setup(t, []);
  assert.ok(!runtime.current.agent.state.tools.some(item => item.name === tool));
  const getBotInfo = t.mock.fn(async () => ({ name: "小助手", status: 2 }));
  assert.match(await query(t, createFeishuIntegration({ ...createFeishuConnector(), getBotInfo }), true), /禁止/);
  assert.equal(getBotInfo.mock.callCount(), 0);
});

test("飞书 HTTP 错误和业务错误均不能当作成功", async t => {
  const connector = createFeishuConnector("fake-token");
  const request = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 401 }));
  await assert.rejects(connector.getBotInfo(), /HTTP 401/);
  request.mock.mockImplementation(async () => Response.json({ code: 99991663, msg: "secret" }));
  await assert.rejects(connector.getBotInfo(), { message: "飞书业务错误，错误码 99991663" });
});

const app = { FEISHU_APP_ID: "fake-app", FEISHU_APP_SECRET: "fake-secret" };
const authUrl = "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal";
const grant = (token: string) => Response.json({ code: 0, tenant_access_token: token, expire: 7200 });
const botInfo = () => Response.json({ code: 0, bot: { app_name: "测试机器人", activate_status: 2 } });

test("应用认证按需发起，三次并发只申请一次，提前五分钟按需更新", async t => {
  let now = 0, issued = 0;
  t.mock.method(Date, "now", () => now);
  const used: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, "error");
    if (url === authUrl) {
      assert.equal(init.method, "POST");
      assert.deepEqual(JSON.parse(String(init.body)), { app_id: "fake-app", app_secret: "fake-secret" });
      return grant("t" + ++issued);
    }
    assert.equal(url, "https://open.feishu.cn/open-apis/bot/v3/info/");
    used.push(new Headers(init.headers).get("Authorization")!);
    return botInfo();
  });
  const connector = createFeishuConnector(createFeishuClient(app));
  assert.equal(issued, 0);
  await Promise.all(Array.from({ length: 3 }, () => connector.getBotInfo()));
  assert.equal(issued, 1);
  now = 6_899_999;
  await connector.getBotInfo();
  assert.equal(issued, 1);
  now++;
  await connector.getBotInfo();
  assert.equal(issued, 2);
  assert.deepEqual(used, ["Bearer t1", "Bearer t1", "Bearer t1", "Bearer t1", "Bearer t2"]);
});

test("应用凭证失效后重新认证，最多重查一次，权限不足直接报错", async t => {
  let issued = 0, reads = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === authUrl) return grant("t" + ++issued);
    reads++;
    if (reads === 1) return Response.json({ code: 99991663 }, { status: 400 });
    if (reads === 2) return botInfo();
    if (reads === 3) return Response.json({ code: 99991672 });
    return new Response(null, { status: 401 });
  });
  const connector = createFeishuConnector(createFeishuClient(app));
  const text = await query(t, createFeishuIntegration(connector));
  assert.deepEqual(JSON.parse(text), { name: "测试机器人", status: 2 });
  assert.deepEqual([issued, reads], [2, 2]);
  await assert.rejects(connector.getBotInfo(), /99991672/);
  assert.deepEqual([issued, reads], [2, 3]);
  await assert.rejects(connector.getBotInfo(), /HTTP 401/);
  assert.deepEqual([issued, reads], [3, 5]);
});

test("缺少应用配置时不换身份，认证失败可重试，错误不包含原始密钥", async t => {
  assert.throws(() => createFeishuClient({ FEISHU_APP_ID: "app" }), /同时配置/);
  assert.throws(() => createFeishuClient({ FEISHU_APP_SECRET: "secret" }), /同时配置/);
  let issued = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url !== authUrl) return botInfo();
    if (++issued === 1) return Response.json({ code: 10014, msg: app.FEISHU_APP_SECRET });
    if (issued === 2) return Response.json({ code: 0, tenant_access_token: "invalid" });
    return grant("recovered");
  });
  const connector = createFeishuConnector(createFeishuClient(app));
  await assert.rejects(connector.getBotInfo(), { message: "飞书应用认证失败，错误码 10014" });
  await assert.rejects(connector.getBotInfo(), /有效期/);
  assert.equal((await connector.getBotInfo()).status, 2);
  assert.equal(issued, 3);
});

test("一个调用取消等待，不影响其他调用共享认证结果", async t => {
  const pending = Promise.withResolvers<Response>();
  const request = t.mock.method(globalThis, "fetch", async (url: string) =>
    url === authUrl ? pending.promise : botInfo());
  const connector = createFeishuConnector(createFeishuClient(app));
  const controller = new AbortController();
  const cancelled = connector.getBotInfo(controller.signal);
  const other = connector.getBotInfo();
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  pending.resolve(grant("t1"));
  assert.equal((await other).name, "测试机器人");
  assert.equal(request.mock.callCount(), 2);
});

test("重复注册会被拦截，同项目复用监听，切项目重建，退出停止", async t => {
  const events: string[] = [];
  const plugin: Integration = {
    name: "demo", tools: [],
    eventSources: project => [{
      name: "changes", start: () => events.push("+" + project), stop: () => events.push("-" + project),
    }],
  };
  assert.throws(() => registerIntegrations([plugin, plugin]), /重复注册应用/);
  const { runtime } = setup(t, [plugin, createFeishuIntegration()]);
  const original = runtime.current.project;
  runtime.newSession();
  runtime.switchProject("另一个项目");
  assert.ok(runtime.current.agent.state.tools.some(item => item.name === tool));
  await runtime.close();
  assert.deepEqual(events, ["+" + original, "-" + original, "+另一个项目", "-另一个项目"]);
});

const primary = { calendars: [{ calendar: { calendar_id: "primary-id" } }] };

test("个人日程只走用户身份，回填和落库前只保留标题与时间", async t => {
  const bot = { request: t.mock.fn(async () => assert.fail("不能使用机器人")) };
  const calls: CalendarQuery[] = [];
  const user = { async request(q: CalendarQuery) {
    calls.push(q);
    if (q.type === "primary") return primary;
    return { items: [
      { summary: "评审", start_time: { timestamp: "1797919200" }, end_time: { timestamp: "1797922800" },
        attendees: ["private"], description: "private", app_link: "private", location: "private" },
      { summary: "全天", start_time: { date: "2026-12-22" }, end_time: { date: "2026-12-23" } },
      { status: "cancelled" }, { self_rsvp_status: "decline" }, { self_rsvp_status: "removed" },
    ] };
  } };
  const plugin = createFeishuIntegration(createFeishuConnector(bot, user));
  const text = await query(t, plugin, false, agendaTool, "帮我看看今天有哪些安排");
  assert.deepEqual(JSON.parse(text).events, [
    { title: "全天", start: "2026-12-22", end: "2026-12-23" },
    { title: "评审", start: "2026-12-22 14:00", end: "2026-12-22 15:00" },
  ]);
  assert.doesNotMatch(text, /private|primary-id/);
  assert.deepEqual(calls.map(c => c.type), ["primary", "instances"]);
  assert.equal(bot.request.mock.callCount(), 0);
});

test("北京时间零点切日，空日程和请求失败分开，取消后不再查询日程", async () => {
  const signal = new AbortController().signal;
  const client = { async request(q: CalendarQuery) {
    if (q.type === "primary") return primary;
    assert.deepEqual(q, { type: "instances", calendarId: "primary-id", start: 1797868800, end: 1797955199 });
    return { items: [] };
  } };
  const day = await todayAgenda(client, signal, Date.parse("2026-12-21T16:00:00Z"));
  assert.deepEqual(day, { date: "2026-12-22", timezone: "Asia/Shanghai", events: [] });
  const empty = await todayAgenda({ request: async q => q.type === "primary" ? primary : {} }, signal);
  assert.deepEqual(empty.events, []);
  await assert.rejects(todayAgenda({ request: async () => ({}) }, signal), /主日历/);
  await assert.rejects(todayAgenda({ request: async () => primary }, signal), /日程列表/);
  const stop = new AbortController();
  await assert.rejects(todayAgenda({ request: async () => { stop.abort(); return primary; } },
    stop.signal), { name: "AbortError" });
});

test("没有明确要求时不读取日程，用户授权失败时不会回退到机器人", async t => {
  const bot = { request: t.mock.fn(async () => primary) };
  const user = { request: t.mock.fn(async () => { throw new Error("未授权"); }) };
  const plugin = createFeishuIntegration(createFeishuConnector(bot, user));
  for (const prompt of ["不要查今天的会议", "今天的安排我已经知道了", "举例说明今天有哪些安排"]) {
    assert.match(await query(t, plugin, false, agendaTool, prompt, true), /没有识别/);
  }
  assert.equal(user.request.mock.callCount(), 0);
  assert.match(await query(t, plugin, false, agendaTool, "今天有哪些安排？", true), /未授权/);
  assert.equal(user.request.mock.callCount(), 1);
  assert.equal(bot.request.mock.callCount(), 0);
});

// 真实用户数据只在显式测试时读取；仅向终端输出日期和条数。
if (process.argv.includes("--calendar")) {
  test("真实个人主日历查询，不调用 DeepSeek，不写入磁盘", async t => {
    const agenda = JSON.parse(await query(t, createFeishuIntegration(), false, agendaTool, "今天有哪些安排？"));
    assert.ok(Array.isArray(agenda.events));
    console.log("主日历查询成功", agenda.date, agenda.timezone, agenda.events.length, "条");
  });
}

// 默认测试只走本地模拟。显式运行 npm run test:feishu 才查询真实机器人。
if (process.argv.includes("--live")) {
  test("真实飞书只读查询，不调用 DeepSeek", async t => {
    const info = JSON.parse(await query(t, createFeishuIntegration()));
    assert.deepEqual(Object.keys(info).sort(), ["name", "status"]);
    console.log("飞书查询成功", info);
  });
}
