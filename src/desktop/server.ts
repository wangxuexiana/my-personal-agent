import { createServer, type ServerResponse } from "node:http";
import { mkdirSync, readFileSync } from "node:fs";
import { join, extname } from "node:path";
import { randomUUID } from "node:crypto";
import { defaultWorkspace, projectRoot } from "../paths.ts";
import type { RuntimeOptions } from "../app/contracts.ts";
import { createDesktopController } from "./controller.ts";

const assets = new Map(Object.entries({
  "/": "index.html", "/app.js": "app.js", "/models.js":"models.js", "/memory.js":"memory.js", "/style.css": "style.css", "/mark.svg": "mark.svg",
  "/icons.js": "../node_modules/lucide/dist/umd/lucide.min.js",
  "/markdown.js": "../node_modules/marked/lib/marked.umd.js",
  "/purify.js": "../node_modules/dompurify/dist/purify.min.js",
}).map(([route, path]) => [route, {
  data: readFileSync(join(projectRoot, "gui", path)),
  type: extname(path) === ".svg" ? "image/svg+xml" : extname(path) === ".js" ? "text/javascript" :
    extname(path) === ".css" ? "text/css" : "text/html",
}]));

export async function startGui(database: string, port: number, options: RuntimeOptions = {}) {
  const workspace = options.workspace ?? defaultWorkspace();
  mkdirSync(workspace, { recursive: true });
  const token = randomUUID();
  const clients = new Set<ServerResponse>();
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
  function emit(data: object) {
    const line = JSON.stringify(data) + "\n";
    for (const client of clients) client.write(line);
  }

  let controller: ReturnType<typeof createDesktopController>;
  try {
    controller = createDesktopController(database, workspace, options, emit, () => clients.size > 0);
  } catch (error) {
    server.close();
    throw error;
  }
  const { runtime, snapshot, action } = controller;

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
      for (const client of clients) client.end();
      clients.clear();
      server.close();
      server.closeAllConnections();
      await controller.close();
    } };
}
