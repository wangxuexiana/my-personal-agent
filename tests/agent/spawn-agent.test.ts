import assert from "node:assert/strict";
import test from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAssistant } from "../../src/agent/agent.ts";
import { SessionManager } from "../../src/storage/session-manager.ts";
import { SubagentScheduler } from "../../src/agent/subagents.ts";

function offline() {
  const models = createModels();
  const mock = fauxProvider({ provider: "offline", models: [{ id: "test", reasoning: false }] });
  models.setProvider(mock.provider);
  return { mock, model: mock.getModel(), streamFn: models.streamSimple.bind(models) };
}

const call = (name: string, args: Record<string, string>) =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

test("主助手先拿编号，稍后按编号取结论，目录助手只拿到指定材料和只读工具", async t => {
  const db = new SessionManager(":memory:");
  t.after(() => db.close());
  db.remember("称呼", "小禾");
  db.setPinned("称呼", true);
  const progress: string[] = [];
  const tasks = new SubagentScheduler(3, line => progress.push(line));
  const agent = createAssistant([fauxAssistantMessage("上次讨论的旧项目")], db, undefined, tasks);
  const parent = offline(), child = offline();
  agent.state.model = parent.model;
  agent.streamFunction = (model, ctx, options) => {
    const isParent = ctx.messages.some(m => m.role === "system" && m.toolsAdded?.some(t => t.name === "spawn_agent"));
    return (isParent ? parent : child).streamFn(model, ctx, options);
  };
  let main = "", sent = "", listing = "", tools: string[] = [];
  const release = Promise.withResolvers<void>();
  child.mock.setResponses([
    async ctx => {
      sent = JSON.stringify(ctx.messages);
      tools = ctx.messages.flatMap(m => m.role === "system" ? m.toolsAdded?.map(t => t.name) ?? [] : []);
      await release.promise;
      return call("list_files", { path: "src/tools" });
    },
    ctx => {
      listing = JSON.stringify(ctx.messages.at(-1));
      return fauxAssistantMessage("查到委派工具");
    },
  ]);
  parent.mock.setResponses([
    ctx => {
      main = JSON.stringify(ctx.messages);
      return call("spawn_agent", { role: "explorer", task: "查看目录", context: "目标是 src/tools" });
    },
    () => call("list_agents", {}),
    () => {
      release.resolve();
      return call("wait_agent", { id: tasks.list()[0].id });
    },
    fauxAssistantMessage("主助手已汇总"),
  ]);
  await agent.prompt("请找帮手，只告诉我结论");
  assert.match(main, /小禾/);
  assert.match(sent, /查看目录/);
  assert.match(sent, /目标是 src\/tools/);
  assert.doesNotMatch(sent, /旧项目|小禾|只告诉我结论/);
  assert.deepEqual(tools, ["list_files"]);
  assert.ok(progress.some(line => line.includes("list_files")));
  assert.match(listing, /spawn-agent\.ts/);
  const results = agent.state.messages.filter(m => m.role === "toolResult");
  assert.deepEqual(results.map(m => m.toolName), ["spawn_agent", "list_agents", "wait_agent"]);
  assert.match(JSON.stringify(results[0].content), /running/);
  assert.match(JSON.stringify(results[1].content), /running/);
  assert.match(JSON.stringify(results[2].content), /查到委派工具/);
  assert.doesNotMatch(JSON.stringify(results), /spawn-agent\.ts/);
  assert.match(JSON.stringify(agent.state.messages.at(-1)), /主助手已汇总/);
});

test("通用助手没有工具，每次从空白会话开始，截断的答复不能冒充成功", async () => {
  const runtime = offline();
  const tasks = new SubagentScheduler();
  let second = "", tools: string[] = [];
  runtime.mock.setResponses([
    fauxAssistantMessage("第一份分析"),
    ctx => {
      second = JSON.stringify(ctx.messages);
      tools = ctx.messages.flatMap(m => m.role === "system" ? m.toolsAdded?.map(t => t.name) ?? [] : []);
      return fauxAssistantMessage("半句话", { stopReason: "length" });
    },
  ]);
  const first = tasks.spawn({ role: "general", task: "分析第一组" }, runtime);
  assert.equal((await tasks.wait(first.id)).result, "第一份分析");
  const next = tasks.spawn({ role: "general", task: "分析第二组" }, runtime);
  assert.equal((await tasks.wait(next.id)).status, "failed");
  assert.doesNotMatch(tasks.inspect(next.id).result!, /半句话/);
  assert.deepEqual(tools, []);
  assert.match(second, /分析第二组/);
  assert.doesNotMatch(second, /第一组|第一份分析/);
});

test("两个任务同时运行，空位按顺序补上，排队时可追加要求或取消，任务跨会话不可见", async () => {
  const tasks = new SubagentScheduler(2);
  const runtime = offline();
  const release = Promise.withResolvers<void>();
  let third = "";
  runtime.mock.setResponses([
    async () => { await release.promise; return fauxAssistantMessage("第一份"); },
    fauxAssistantMessage("第二份"),
    ctx => { third = JSON.stringify(ctx.messages); return fauxAssistantMessage("第三份"); },
  ]);
  const [a, b, c, d] = ["一", "二", "三", "四"].map(task => tasks.spawn({ role: "general", task }, runtime));
  assert.deepEqual(tasks.list().map(j => j.status), ["running", "running", "queued", "queued"]);
  tasks.send(c.id, "限定只看本周");
  tasks.cancel(d.id);
  assert.equal((await tasks.wait(d.id)).status, "cancelled");
  assert.equal((await tasks.wait(b.id)).result, "第二份");
  assert.equal((await tasks.wait(c.id)).result, "第三份");
  assert.match(third, /限定只看本周/);
  assert.equal(tasks.inspect(a.id).status, "running");
  assert.throws(() => new SubagentScheduler().inspect(a.id), /找不到/);
  release.resolve();
  assert.equal((await tasks.wait(a.id)).result, "第一份");
  assert.equal(runtime.mock.state.callCount, 3);
  assert.throws(() => tasks.send(a.id, "迟到的要求"), /已结束/);
});

test("运行中追加的指令实际进入子助手下一次请求", async () => {
  const tasks = new SubagentScheduler();
  const runtime = offline();
  let next = "";
  runtime.mock.setResponses([
    () => {
      tasks.send(tasks.list()[0].id, "改成一句话");
      return fauxAssistantMessage("初稿");
    },
    ctx => { next = JSON.stringify(ctx.messages.at(-1)); return fauxAssistantMessage("精简版"); },
  ]);
  const job = tasks.spawn({ role: "general", task: "整理" }, runtime);
  assert.equal((await tasks.wait(job.id)).result, "精简版");
  assert.match(next, /改成一句话/);
});

test("单独取消只停止指定任务，主任务中断同时取消运行和排队的子任务", async () => {
  const tasks = new SubagentScheduler(1);
  const runtime = offline();
  const parent = new AbortController();
  const aborted: boolean[] = [];
  runtime.mock.setResponses([
    (_, options) => {
      tasks.cancel(tasks.list()[0].id);
      aborted.push(options?.signal?.aborted === true);
      return fauxAssistantMessage("不应返回");
    },
    (_, options) => {
      parent.abort();
      aborted.push(options?.signal?.aborted === true);
      return fauxAssistantMessage("不应返回");
    },
  ]);
  const [a,b,c] = ["一", "二", "三"].map(task => tasks.spawn({ role: "general", task }, runtime, parent.signal));
  const waiting = tasks.wait(b.id, parent.signal);
  await assert.rejects(waiting, { name: "AbortError" });
  for (const job of [a,b,c]) {
    const result = await tasks.wait(job.id);
    assert.equal(result.status, "cancelled");
    assert.equal(result.result, undefined);
  }
  assert.deepEqual(aborted, [true, true]);
  assert.equal(runtime.mock.state.callCount, 2);
});
