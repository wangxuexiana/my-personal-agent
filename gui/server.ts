import { createServer, type ServerResponse } from "node:http";
import { mkdirSync, readFileSync } from "node:fs";
import { join, extname } from "node:path";
import { randomUUID } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { createRuntime } from "../runtime.ts";
import { userText } from "../session-manager.ts";
import { memoryKinds, labels } from "../memory-manager.ts";
import { describeSchedule } from "../schedules.ts";
import { automatic, workerRunning } from "../learning/automatic.ts";
import { reviewLabels, type Confirmation } from "../tool-policy.ts";
import { ChatModels } from "./models.ts";
import { defaultWorkspace } from "../tools/workspace.ts";

const assets = new Map(Object.entries({
  "/": "index.html", "/app.js": "app.js", "/models.js":"models.js", "/style.css": "style.css", "/mark.svg": "mark.svg",
  "/icons.js": "../node_modules/lucide/dist/umd/lucide.min.js",
  "/markdown.js": "../node_modules/marked/lib/marked.umd.js",
  "/purify.js": "../node_modules/dompurify/dist/purify.min.js",
}).map(([route, path]) => [route, {
  data: readFileSync(join(import.meta.dirname, path)),
  type: extname(path) === ".svg" ? "image/svg+xml" : extname(path) === ".js" ? "text/javascript" :
    extname(path) === ".css" ? "text/css" : "text/html",
}]));

function visible(message: AgentMessage) {
  if (message.role === "user") return { role: "user", text: userText(message) };
  if (message.role === "toolResult") return { role: "tool", text: message.toolName, failed: message.isError };
  if (message.role !== "assistant") return;
  const text = message.content.filter(p => p.type === "text").map(p => p.text).join("");
  const note = message.stopReason === "aborted" ? "已停止生成" :
    message.stopReason === "error" ? "未能完成回复，请检查网络、模型配置或账户余额后重试。" : "";
  if (text || note) return { role: "assistant", text, note };
}

type Options = NonNullable<Parameters<typeof createRuntime>[1]>;
export async function startGui(database: string, port: number, options: Options = {}) {
  const workspace = options.workspace ?? defaultWorkspace();
  mkdirSync(workspace, { recursive: true });
  const token = randomUUID();
  const clients = new Set<ServerResponse>();
  let models: ChatModels | undefined;
  let pending: { id: string; request: Confirmation; resolve: (answer: boolean) => void } | undefined;
  let partial = "", tool = "";
  const server = createServer();
  // 先占用端口，防止重复打开窗口时第二个运行时抢走正在执行的任务。
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("本机端口不可用。");
  const host = "127.0.0.1:" + address.port;
  const origin = "http://" + host;
  const runtime = (() => {
    try { return createRuntime(database, { ...options, workspace, confirmTool,
      chatConnection: options.connection ? undefined : (store, id) => (models ??= new ChatModels(store)).connection(id),
    }); }
    catch (error) { server.close(); throw error; }
  })();
  const { sessions } = runtime;

  function emit(data: object) {
    const line = JSON.stringify(data) + "\n";
    for (const client of clients) client.write(line);
  }
  async function confirmTool(request: Confirmation, signal?: AbortSignal) {
    if (pending || signal?.aborted) return false;
    const { resolve, promise } = Promise.withResolvers<boolean>();
    pending = { id: randomUUID(), request, resolve };
    const deny = () => resolve(false);
    const timer = setTimeout(deny, 120_000);
    signal?.addEventListener("abort", deny, { once: true });
    emit({ approval: pending });
    try { return await promise; }
    finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", deny);
      pending = undefined;
      emit({ approval: null });
    }
  }

  function snapshot() {
    const { id, project, agent } = runtime.current;
    const config = automatic(sessions);
    const catalog = models?.view(id);
    return {
      id, project, sessions: sessions.listSessions(), busy: runtime.busy, partial, tool, catalog,
      workspace, tools: agent.state.tools.map(({ name, label }) => ({ name, label })),
      reviewMode: runtime.reviewMode, reviewLabels,
      configured: catalog?.active.ready ?? !!options.connection,
      model: agent.state.model.id, feishu: !!options.integrations?.some(i => i.name === "feishu"),
      messages: sessions.getMessages(id).map(visible).filter(Boolean), approval: pending ?? null,
      candidates: sessions.projectCandidates(project).length,
      learning: !config?.enabled ? "已关闭" : workerRunning(config) ? "运行中" : "等待启动",
      lastLearn: config?.last, learnOK: config?.ok,
    };
  }

  function refresh() { if (clients.size) emit({ state: snapshot() }); }
  let waiting: Promise<void> | undefined;
  function follow() {
    if (!runtime.busy || waiting) return;
    waiting = runtime.waitForIdle();
    waiting.catch(() => emit({ notice: "本次执行失败，请检查模型配置后重试。" })).finally(() => {
      waiting = undefined;
      partial = tool = "";
      refresh();
    });
  }
  follow();
  runtime.subscribe(message => {
    if (message.type === "heartbeat" || message.type === "schedule_result") {
      emit({ notice: message.text });
      return;
    }
    if (message.sessionId !== runtime.current.id || message.type !== "agent") return;
    const e = message.event;
    if (e.type === "message_update" && e.assistantMessageEvent.type === "text_delta") {
      partial += e.assistantMessageEvent.delta;
      emit({ delta: e.assistantMessageEvent.delta });
    } else if (e.type === "message_end") {
      partial = "";
      refresh();
    } else if (e.type === "tool_execution_start" || e.type === "tool_execution_end") {
      tool = e.type === "tool_execution_start" ? e.toolName : "";
      emit({ tool });
    }
  });

  async function action(input: Record<string, unknown>) {
    const { id, project } = runtime.current;
    if (input.action === "ping") return { ok: true };
    if (input.action === "sync") { refresh(); return; }
    if (input.id !== id) throw new Error("当前对话已切换，请核对后再试。");
    const text = typeof input.text === "string" ? input.text.trim() : "";
    if (runtime.busy && !["stop", "answer", "memory", "tasks"].includes(String(input.action))) {
      throw new Error("请等待回复结束，或先停止生成。");
    }
    switch (input.action) {
      case "tools.review":
        if (input.from !== runtime.reviewMode) throw new Error("审查模式已改变，请重新选择。");
        runtime.setReviewMode(input.mode, input.acknowledged === true);
        break;
      case "send":
        if ((input.reviewMode !== undefined || runtime.reviewMode === "full") && input.reviewMode !== runtime.reviewMode)
          throw new Error("审查模式已改变，请核对后重新发送。");
        if (models) {
          const catalog = models.view(id);
          if (input.revision !== catalog.revision) throw new Error("模型设置已改变，请刷新窗口后再发送。");
          if (!catalog.active.ready) throw new Error("请先配置模型密钥。");
        }
        if (!text || text.length > 32000) throw new Error("请发送 1 到 32000 个字符。");
        runtime.dispatch({ type: "message.received", source: "terminal", sessionId: id, content: text });
        break;
      case "stop": runtime.interrupt(); break;
      case "model.test":
        if (!models) throw new Error("离线测试环境不支持模型设置。");
        return models.test(id, input.revision);
      case "model.save": case "model.select": case "model.delete": case "model.default":
        if (!models) throw new Error("离线测试环境不支持模型设置。");
        models.update(id, input);
        if (input.action !== "model.default") runtime.switchSession(id);
        refresh();
        return models.view(id);
      case "new": case "project": {
        const fresh = input.action === "new" || !sessions.listSessions().some(s => s.project === text);
        if (input.action === "new") runtime.newSession();
        else runtime.switchProject(text);
        if (fresh && models) {
          models.initialize(runtime.current.id);
          runtime.switchSession(runtime.current.id);
        }
        break;
      }
      case "switch":
        if (!sessions.listSessions().some(s => s.id === input.target)) throw new Error("找不到这个对话。");
        runtime.switchSession(Number(input.target));
        break;
      case "rename": sessions.renameSession(id, text); break;
      case "delete": {
        const config = automatic(sessions);
        if (config?.enabled && config.id === id) throw new Error("这个对话正在接收自动学习结果，请保留它。");
        await runtime.deleteSession(id);
        break;
      }
      case "answer":
        if (!pending || input.ticket !== pending.id) throw new Error("这次确认已结束。");
        pending.resolve(input.allow === true);
        return;
      case "memory": return {
        items: memoryKinds.flatMap(kind => sessions.memory.list(project, kind)
          .map(m => ({ label: labels[kind], name: m.name, value: m.value }))),
        candidates: sessions.projectCandidates(project).map(c => ({
          id: c.id, label: labels[c.kind ?? "preference"], name: c.name, value: c.value, previous: c.previous,
          quote: c.quote, evidence: sessions.learning.evidence(c.id),
        })),
      };
      case "review": {
        const item = sessions.projectCandidates(project).find(c => c.id === input.candidate);
        if (!item || typeof input.accept !== "boolean") throw new Error("请重新查看待确认的记忆。");
        sessions.review(item.session_id, item.id, input.accept);
        break;
      }
      case "tasks": {
        const latest = sessions.tasks.latestId(id);
        return { plans: sessions.schedules.list().filter(s => s.project === project).map(describeSchedule),
          todos: latest ? sessions.tasks.getTodos(latest) : [] };
      }
      default: throw new Error("无法识别此操作。");
    }
    follow();
    refresh();
  }

  server.on("request", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'");
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin)) {
      res.writeHead(403).end(); return;
    }
    const file = assets.get(req.url ?? "");
    if (req.method === "GET" && file) {
      res.writeHead(200, { "Content-Type": file.type + "; charset=utf-8" }).end(file.data);
      return;
    }
    if (req.method !== "POST" || req.url !== "/api" || req.headers.authorization !== "Bearer " + token
      || req.headers["content-type"] !== "application/json") {
      res.writeHead(403).end(); return;
    }
    res.setHeader("Content-Type", "application/json");
    try {
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 200000) { res.writeHead(413).end(); return; }
      }
      const input = JSON.parse(body);
      if (input.action === "events") {
        const state = snapshot();
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        clients.add(res);
        res.on("close", () => clients.delete(res));
        res.write(JSON.stringify({ state }) + "\n");
        return;
      }
      res.end(JSON.stringify((await action(input)) ?? { ok: true }));
    } catch (error) {
      const message = error instanceof Error && /[\u4e00-\u9fa5]/.test(error.message)
        ? error.message : "操作失败，请重新打开窗口后再试。";
      res.writeHead(400).end(JSON.stringify({ error: message }));
    }
  });
  return { runtime, origin, token, get connected() { return clients.size > 0; },
    async close() {
      pending?.resolve(false);
      for (const client of clients) client.end();
      clients.clear();
      server.close();
      server.closeAllConnections();
      await runtime.close();
    } };
}
