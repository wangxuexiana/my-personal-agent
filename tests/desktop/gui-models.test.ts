import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startGui } from "../../src/desktop/server.ts";
import { ChatModels } from "../../src/desktop/models.ts";

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "gui-models-"));
  const db = join(dir, "sessions.db");
  const requests: { path:string; auth?:string; body:any; host?:string }[] = [];
  const upstream = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const auth = req.headers.authorization ?? req.headers["x-api-key"] ?? req.headers["x-goog-api-key"];
    requests.push({ path:req.url!, auth:String(auth), body, host:String(req.headers["x-test-host"]) });
    res.writeHead(200, { "Content-Type":"text/event-stream" });
    if (req.url?.includes("streamGenerateContent")) {
      res.end('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"OK"}]},"finishReason":"STOP"}]}\n\n');
      return;
    }
    if (req.url?.includes("/messages")) {
      for (const event of [
        { type:"message_start", message:{ id:"local",model:body.model,usage:{input_tokens:1,output_tokens:0} } },
        { type:"content_block_start", index:0, content_block:{ type:"text",text:"" } },
        { type:"content_block_delta", index:0, delta:{ type:"text_delta",text:"OK" } },
        { type:"content_block_stop", index:0 },
        { type:"message_delta",delta:{stop_reason:"end_turn"},usage:{output_tokens:1} },
        { type:"message_stop" },
      ]) res.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
      res.end();
      return;
    }
    if (req.url === "/v1/responses") {
      const response = { id:"resp-test", object:"response", model:body.model, status:"completed", output:[] };
      res.write("event: response.completed\ndata: " + JSON.stringify({ type:"response.completed", response }) + "\n\n");
    } else {
      res.write("data: " + JSON.stringify({ id:"test", model:body.model, choices:[{ index:0, delta:{ role:"assistant",content:"本地测试成功" }, finish_reason:"stop" }] }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as { port:number }).port;
  const baseUrl = "http://127.0.0.1:" + port + "/v1";
  const saved = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = "offline-test-token";
  const original = globalThis.fetch;
  // 内置模型也只能发往这个测试进程的回环地址。
  globalThis.fetch = (resource, init) => {
    const url = new URL(resource instanceof Request ? resource.url : resource);
    if (url.protocol === "https:") {
      const headers = new Headers(init?.headers);
      headers.set("x-test-host",url.host);
      return original(new URL(baseUrl).origin + url.pathname, { ...init, headers });
    }
    if (url.hostname !== "127.0.0.1") throw new Error("离线测试禁止出网");
    return original(resource, init);
  };
  let app = await startGui(db, 0);
  t.after(async () => {
    globalThis.fetch = original;
    if (saved === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = saved;
    await app.close();
    upstream.close();
    rmSync(dir, { recursive:true, force:true });
  });
  function view() { return new ChatModels(app.runtime.sessions).view(app.runtime.current.id); }
  async function call(action:string, data = {}, status = 200) {
    const res = await fetch(app.origin + "/api", { method:"POST", headers:{
      Authorization:"Bearer " + app.token, "Content-Type":"application/json",
    }, body:JSON.stringify({ id:app.runtime.current.id, action, revision:view().revision, ...data }) });
    const result = await res.json();
    assert.equal(res.status, status, result.error);
    return result;
  }
  async function restart() { await app.close(); app = await startGui(db, 0); }
  return { call, view, requests, db, restart, runtime:() => app.runtime,
    profile:{ name:"本机模型", modelId:"local-test", api:"openai-completions", baseUrl, mode:"effort",
      contextWindow:32000, maxTokens:1300, activate:true } };
}

test("内置 DeepSeek 使用模型目录的档位，选择传入真实 SDK 请求，后台保持默认", async t => {
  const { call, view, runtime, requests } = await setup(t);
  assert.deepEqual(view().profiles.filter(p => p.builtin && p.vendor === "deepseek").map(p => p.levels),
    [["off","low","high","max"],["off","high","max"]]);
  const key = "deepseek-v4-pro";
  await call("model.select", { key,level:"low" }, 400);
  await call("model.select", { key,level:"max" });
  await call("send", { text:"测试", revision:0 }, 400);
  await call("send", { text:"测试" });
  await runtime().waitForIdle();
  assert.equal(requests[0].body.model, key);
  assert.equal(requests[0].body.reasoning_effort, "max");
  assert.equal(requests[0].body.thinking.type, "enabled");
  const task = runtime().dispatch({ type:"schedule.triggered", source:"scheduler", taskId:"offline",content:"测试后台" });
  await runtime().waitForIdle(task.sessionId);
  assert.equal(requests.at(-1)!.body.model, "deepseek-flash");
  assert.equal(requests.at(-1)!.body.thinking.type, "disabled");
});

test("按厂商配置一次，跨模型共用密钥，API 协议和推理档位来自预设", { skip:process.platform !== "win32" }, async t => {
  const { call, view, requests, db, restart } = await setup(t);
  const hosts:Record<string,string> = {
    deepseek:"api.deepseek.com", dashscope:"dashscope.aliyuncs.com", "moonshotai-cn":"api.moonshot.cn",
    bigmodel:"open.bigmodel.cn", "minimax-cn":"api.minimaxi.com", openai:"api.openai.com",
    anthropic:"api.anthropic.com", google:"generativelanguage.googleapis.com",
  };
  const vendors = Map.groupBy(view().profiles.filter(p => "vendor" in p), p => p.vendor);
  assert.equal(vendors.size, Object.keys(hosts).length);
  for (const [vendor, items] of vendors) {
    assert.ok(items.length >= 2);
    const first = items[0], second = items[1];
    const apiKey = "local-fake-" + vendor;
    if (vendor !== "deepseek") {
      assert.ok(items.every(m => !m.ready));
      await call("model.save", { key:first.key, activate:true }, 400);
    }
    const result = await call("model.save", { key:first.key, apiKey, activate:true, baseUrl:"https://example.invalid" });
    assert.equal(result.active.key, first.key);
    assert.equal(result.choice.level, first.levels[0]);
    assert.ok(!JSON.stringify(result).includes(apiKey));
    assert.ok(!readFileSync(db).includes(apiKey));
    assert.ok(result.profiles.filter((p:any) => p.vendor === vendor).every((p:any) => p.ready && p.hasKey));
    await call("model.select", { key:second.key, level:second.levels.at(-1) });
    await call("model.test");
    const req = requests.at(-1)!;
    assert.equal(req.host, hosts[vendor]);
    assert.equal(req.auth?.replace(/^Bearer /,""), apiKey);
    if (vendor === "google") assert.ok(req.path.includes(second.modelId));
    else assert.equal(req.body.model, second.modelId);
    if (vendor === "dashscope") assert.equal(req.body.enable_thinking,true);
    if (vendor === "openai") assert.equal(req.body.reasoning.effort,"xhigh");
  }
  await restart();
  assert.ok(view().profiles.every(p => p.hasKey));
  await call("model.save", { key:"dashscope:qwen-plus", clearKey:true });
  assert.ok(view().profiles.every(p => p.hasKey !== p.key.startsWith("dashscope:")));
});

test("没有旧配置时首个厂商可用于新对话，移除后不能继续调用", {skip:process.platform !== "win32"}, async t => {
  const {call, view, requests} = await setup(t);
  delete process.env.DEEPSEEK_API_KEY;
  assert.ok(!view().profiles.some(p => p.ready));
  const key = "google:gemini-pro-latest";
  await call("model.save", {key, apiKey:"first-test-key", activate:true});
  await call("new");
  assert.equal(view().active.key, key);
  assert.equal(view().choice.level, "low");
  await call("model.save", {key,clearKey:true});
  await call("send", {text:"不会发送"}, 400);
  assert.equal(requests.length, 0);
});

test("已有 DeepSeek 密钥继续可用，新增厂商不会覆盖它", {skip:process.platform !== "win32"}, async t => {
  const {call, view, runtime, restart, requests} = await setup(t);
  await call("model.save", {key:"deepseek-flash",apiKey:"old-deepseek-key"});
  const sync = runtime().sessions.sync, scope = "gui:models:v1";
  const row = sync.load(scope)!;
  const legacy = JSON.parse(row.state);
  legacy.deepseekSecret = legacy.vendorKeys.deepseek;
  delete legacy.vendorKeys;
  sync.commit(scope, row.revision, legacy, () => {});
  await restart();
  assert.ok(view().active.hasKey);
  await call("model.save", {key:"openai:gpt-5.4",apiKey:"new-test-key"});
  await call("model.test");
  assert.equal(requests.at(-1)?.auth, "Bearer old-deepseek-key");
});

test("自定义模型、默认值、会话隔离、重启、删除及探测请求", async t => {
  const { call, view, requests, profile, restart, runtime } = await setup(t);
  const first = runtime().current.id;
  const { active } = await call("model.save", profile);
  assert.deepEqual(active.levels, ["off","low","medium","high"]);
  await call("model.select", { key:active.key, level:"medium" });
  await call("send", { text:"本次私有消息" });
  await runtime().waitForIdle();
  const request = requests[0];
  assert.equal(request.auth, "Bearer local");
  assert.equal(request.path, "/v1/chat/completions");
  assert.equal(request.body.model, "local-test");
  assert.equal(request.body.reasoning_effort, "medium");
  assert.equal(request.body.max_tokens, 1300);
  assert.ok(request.body.tools.length > 0);
  assert.equal(runtime().sessions.getMessages(first).at(-1)?.role, "assistant");
  await call("model.test");
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /本次私有消息/);
  await call("new");
  assert.equal(view().active.key, "deepseek-flash");
  await call("switch", { target:first });
  await call("model.default");
  await call("new");
  await restart();
  assert.equal(view().active.key, active.key);
  assert.equal(runtime().current.agent.state.thinkingLevel, "medium");
  await call("model.save", { ...profile, key:active.key, api:"openai-responses", mode:"extended" });
  await call("model.select", { key:active.key, level:"xhigh" });
  await call("model.test");
  assert.equal(requests.at(-1)!.path, "/v1/responses");
  assert.equal(requests.at(-1)!.body.reasoning.effort, "xhigh");
  await call("model.delete", { key:active.key });
  assert.ok(view().profiles.every(p => p.builtin));
  assert.equal(view().defaultChoice.key, "deepseek-flash");
});

test("密钥经 Windows 保护，界面无明文，变更接口不可沿用原密钥", { skip:process.platform !== "win32" }, async t => {
  const { call, view, requests, profile, db, restart } = await setup(t);
  const apiKey = "test-fake-secret-123456";
  const result = await call("model.save", { ...profile, apiKey });
  assert.ok(!JSON.stringify(result).includes(apiKey));
  assert.ok(!readFileSync(db).includes(apiKey));
  const { key } = result.active;
  await call("model.save", { ...profile, key, baseUrl:"https://example.invalid/v1" }, 400);
  await call("model.save", { ...profile, baseUrl:"http://example.invalid/v1" }, 400);
  await restart();
  assert.equal(view().active.hasKey, true);
  await call("model.test");
  assert.equal(requests[0].auth, "Bearer " + apiKey);
  await call("model.save", { ...profile, key, clearKey:true, mode:"none" });
  await call("model.test");
  assert.equal(requests[1].auth, "Bearer local");
  assert.equal(requests[1].body.reasoning_effort, undefined);
});
