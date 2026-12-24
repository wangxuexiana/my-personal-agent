import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtempSync, rmSync, writeFileSync, existsSync, symlinkSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { workspaceTools } from "../../src/tools/workspace.ts";
import { documentTools } from "../../src/tools/documents.ts";
import { mcpTools } from "../../src/tools/mcp.ts";
import { browse } from "../../src/tools/browser.ts";
import { publicURL, searchResults } from "../../src/tools/web.ts";
import { createRuntime } from "../../src/app/runtime.ts";
import { createFeishuIntegration } from "../../src/integrations/feishu/index.ts";
import { feishuTools, toolPolicies } from "../../src/agent/tool-policy.ts";

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pa-tools-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function call(tools: readonly AgentTool<any>[]) {
  return async (name: string, args: object) => {
    const tool = tools.find(t => t.name === name)!;
    const result = await tool.execute("offline", args);
    const first = result.content[0];
    assert.ok(first.type === "text" && !result.isError);
    return first.text;
  };
}

test("工作目录读写、唯一替换、拒绝越界和目录链接，命令确实在工作目录执行", async t => {
  const dir = temp(t), root = join(dir, "files");
  const run = call(workspaceTools(root));
  const path = "新目录/记录.txt";
  await run("write_file", { path, content: "上海徐家汇\n预算 80" });
  await assert.rejects(run("write_file", { path, content: "再次写入" }), /EEXIST/);
  await run("edit_file", { path, oldText: "80", newText: "120" });
  assert.equal(JSON.parse(await run("read_file", { path })).text, "上海徐家汇\n预算 120");
  assert.match(await run("list_workspace", { path: "." }), /新目录/);
  await assert.rejects(run("edit_file", { path, oldText: "80", newText: "150" }), /不唯一/);
  for (const p of ["../outside", "X:/file", "dir/../../file", "text:stream", "nul.txt", "/tmp/file"]) {
    await assert.rejects(run("write_file", { path: p, content: "no" }));
  }
  mkdirSync(join(dir, "outside"));
  symlinkSync(join(dir, "outside"), join(root, "link"), "junction");
  await assert.rejects(run("write_file", { path: "link/out", content: "no" }), /链接/);
  assert.equal(existsSync(join(dir, "outside", "out")), false);
  assert.match(await run("run_command", { command: process.platform === "win32" ? "(Get-Location).Path" : "pwd" }), /pa-tools-.*files/);
  await assert.rejects(run("run_command", { command: "exit 9" }), /失败 9/);
});

test("DOCX、XLSX、带中文的 PDF 分别生成真实文件并读取，禁止覆盖", async t => {
  const root = temp(t), run = call(documentTools(root));
  for (const ext of ["docx", "xlsx", "pdf"]) {
    if (ext === "pdf" && !process.env.MY_AGENT_PDF_FONT && process.platform !== "win32") continue;
    const path = "报告." + ext;
    const content = ext === "xlsx" ? "地区\t金额\n上海\t120" : "上海徐家汇\n人均 120 元";
    await run("create_document", { path, content });
    const prefix = readFileSync(join(root, path)).subarray(0, 4).toString();
    assert.ok(prefix.startsWith(ext === "pdf" ? "%PDF" : "PK"));
    const data = JSON.parse(await run("read_document", { path }));
    assert.match(data.text, /上海[\s\S]*120/);
    await assert.rejects(run("create_document", { path, content }), /EEXIST/);
  }
});

test("公网请求拒绝本机、内网、凭据、特殊协议，搜索解析仅保留有效公开结果", async () => {
  for (const value of ["http://localhost/", "http://127.1", "http://[::1]", "https://[::ffff:127.0.0.1]", "http://169.254.169.254/",
    "http://192.168.0.8", "http://test.local/", "https://me:pwd@abc.com/", "file:///tmp", "https://a.com:9001/x"]) {
    assert.throws(() => publicURL(value));
  }
  assert.deepEqual(await searchResults("<rss><item><title>资料</title><link>https://example.org/a</link><description>测试</description></item><item><link>file:///bad</link></item></rss>"),
    [{ title: "资料", url: "https://example.org/a", snippet: "测试" }]);
});

test("独立浏览器打开离线 HTML，输入、选择、点击、等待，读取脚本生成的结果", {
  skip: !process.env.MY_AGENT_BROWSER && process.platform !== "win32" && !existsSync("/usr/bin/chromium"),
}, async () => {
  const body = Buffer.from('<input id="q"><select id="s"><option>1</option><option>2</option></select>' +
    '<button onclick="document.querySelector(' + "'#out'" + ').textContent=q.value+s.value">OK</button><div id="out"></div>');
  const result = await browse({ url: "https://demo.example/", steps: [
    { action: "type", selector: "#q", value: "hello" }, { action: "select", selector: "#s", value: "2" },
    { action: "click", selector: "button" }, { action: "wait", selector: "#out" },
  ], selector: "#out" }, AbortSignal.timeout(12000), async () => ({ status: 200, headers: { "content-type": "text/html" }, body }));
  assert.equal(result.text, "hello2");
});

test("只读浏览不转发页面脚本发起的 POST", {
  skip: !process.env.MY_AGENT_BROWSER && process.platform !== "win32" && !existsSync("/usr/bin/chromium"),
}, async () => {
  const methods: string[] = [];
  const body = Buffer.from('<main></main><script>fetch("/submit", {method:"POST"}).then(()=>"sent",()=>"blocked")' +
    '.then(text=>document.querySelector("main").textContent=text)</script>');
  const result = await browse({ url: "https://demo.example/", steps: [{ action: "wait", selector: "main" }], selector: "main" },
    AbortSignal.timeout(12000), async (_url, _signal, init) => {
      methods.push(init!.method);
      return { status: 200, headers: { "content-type": "text/html" }, body };
    });
  assert.equal(result.text, "blocked");
  assert.ok(!methods.includes("POST"));
});

test("MCP stdio 真实发现并调用示例课表服务，只能使用启动时配置的名称", async t => {
  const config = join(temp(t), "mcp.json");
  writeFileSync(config, JSON.stringify({ mcpServers: { class: { command: process.execPath,
    args: [join(import.meta.dirname, "../../examples/mcp/server.ts")] } } }));
  const run = call(mcpTools(config));
  assert.match(await run("mcp_list_tools", {}), /class/);
  assert.match(await run("mcp_list_tools", { server: "class" }), /find_room/);
  assert.match(await run("mcp_call_tool", { server: "class", tool: "find_room", argumentsJson: '{"code":"CS101"}' }), /明理楼 302/);
  await assert.rejects(run("mcp_list_tools", { server: "unknown" }), /未知服务/);
});

test("MCP Streamable HTTP 通过本地模拟服务完成握手、工具发现与调用", async t => {
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    let body = "";
    for await (const chunk of req) body += chunk;
    const { method, id, params } = JSON.parse(body);
    if (id === undefined) { res.writeHead(202).end(); return; }
    const result = method === "initialize"
      ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "local", version: "1" } }
      : method === "tools/list" ? { tools: [{ name: "echo", inputSchema: { type: "object" } }] }
      : { content: [{ type: "text", text: params.arguments.message }] };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const file = join(temp(t), "mcp.json");
  writeFileSync(file, JSON.stringify({ mcpServers: { remote: { url: "http://127.0.0.1:" + address.port + "/mcp" } } }));
  const run = call(mcpTools(file));
  assert.match(await run("mcp_call_tool", { server: "remote", tool: "echo", argumentsJson: '{"message":"测试成功"}' }), /测试成功/);
});

test("Pi 前台逐次确认，拒绝写入不落盘，后台和飞书私聊不开放新增工具", async t => {
  const workspace = temp(t);
  const models = createModels(), mock = fauxProvider({ provider: "offline", models: [{ id: "test", reasoning: false }] });
  models.setProvider(mock.provider);
  const asked: string[] = [];
  const r = createRuntime(":memory:", { workspace, integrations: [createFeishuIntegration()],
    confirmTool: async request => { asked.push(request.tool); return request.tool === "write_file"; },
    connection: { model: mock.getModel(), streamFn: models.streamSimple.bind(models) } });
  try {
    const added = r.current.agent.state.tools.filter(tool => toolPolicies[tool.name] === "confirm" && !tool.name.endsWith("_schedule"));
    assert.equal(added.length, 20);
    assert.ok(added.every(tool => !feishuTools.has(tool.name)));
    const path = "approval.txt";
    const action = (name: string, args: Record<string, string>) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
    mock.setResponses([action("write_file", { path, content: "已确认" }),
      action("edit_file", { path, oldText: "已确认", newText: "被拒绝" }), fauxAssistantMessage("完成"),
      action("write_file", { path: "background.txt", content: "no" }), fauxAssistantMessage("完成")]);
    r.send("创建测试文件并修改");
    await r.waitForIdle();
    const task = r.dispatch({ type: "schedule.triggered", source: "scheduler", taskId: "job", content: "测试" });
    await r.waitForIdle(task.sessionId);
    assert.deepEqual(asked, ["write_file", "edit_file"]);
    assert.equal(readFileSync(join(workspace, path), "utf8"), "已确认");
    assert.equal(existsSync(join(workspace, "background.txt")), false);
  } finally { await r.close(); }
});
