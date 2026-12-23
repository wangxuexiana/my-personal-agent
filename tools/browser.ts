import { existsSync } from "node:fs";
import { join } from "node:path";
import { arr, obj, oneOf, opt, str, type Static } from "@earendil-works/pi-schema";
import { action } from "./action.ts";
import { publicURL, requestPage, urlArg } from "./web.ts";

const params = obj({ url: urlArg, steps: opt(arr(obj({
  action: oneOf(["click", "type", "wait", "select"]), selector: str({ minLength: 1, maxLength: 300 }),
  value: opt(str({ maxLength: 1500 })),
}), { maxItems: 12 })), selector: opt(str({ maxLength: 300, description: "最终读取的 CSS 选择器" })) });

function browserPath() {
  const dirs = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA];
  const paths = [process.env.MY_AGENT_BROWSER, ...dirs.flatMap(dir => dir ?
    ["Google/Chrome/Application/chrome.exe", "Microsoft/Edge/Application/msedge.exe"].map(p => join(dir, p)) : []),
    "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"];
  const path = paths.find(p => p && existsSync(p));
  if (!path) throw new Error("请安装 Chrome 或 Edge，或用 MY_AGENT_BROWSER 指定浏览器路径。");
  return path;
}

export async function browse({ url, steps, selector }: Static<typeof params>, signal: AbortSignal, request = requestPage) {
  publicURL(url);
  const { default: puppeteer } = await import("puppeteer-core");
  signal.throwIfAborted();
  // 不连接用户浏览器。阻断直接联网，所有网页请求由下方带地址检查的客户端转发。
  const browser = await puppeteer.launch({ executablePath: browserPath(), headless: true, pipe: true,
    args: ["--proxy-server=http://127.0.0.1:0", "--proxy-bypass-list=<-loopback>", "--disable-quic",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"], timeout: 12000 });
  const stop = () => { void browser.close().catch(() => {}); };
  signal.addEventListener("abort", stop, { once: true });
  try {
    signal.throwIfAborted();
    const context = await browser.createBrowserContext({ downloadBehavior: { policy: "deny" } });
    const tab = await context.newPage();
    tab.setDefaultTimeout(7000);
    await tab.setBypassServiceWorker(true);
    await tab.setRequestInterception(true);
    // 仅浏览时连页面脚本发起的 POST 也拦截，和自动审查的只读范围保持一致。
    const interactive = steps?.some(step => step.action !== "wait");
    const methods = interactive ? ["GET", "HEAD", "OPTIONS", "POST"] : ["GET", "HEAD"];
    let count = 0, total = 0;
    tab.on("request", async req => {
      try {
        if (++count > 100 || total > 16_000_000 || !methods.includes(req.method()) ||
          ["image", "font", "media"].includes(req.resourceType())) return await req.abort();
        const headers = Object.fromEntries(Object.entries(req.headers()).filter(([name]) =>
          ["accept", "accept-language", "user-agent", "content-type", "origin", "cookie", "referer"].includes(name)));
        const response = await request(req.url(), signal, { method: req.method(), headers, body: req.postData() });
        total += response.body.length;
        for (const name of ["content-encoding", "content-length", "transfer-encoding", "connection"]) delete response.headers[name];
        await req.respond(response);
      } catch { if (!req.isInterceptResolutionHandled()) await req.abort().catch(() => {}); }
    });
    const response = await tab.goto(url, { waitUntil: "domcontentloaded", timeout: 15000 });
    if (!response?.ok()) throw new Error("浏览器打开网页失败，HTTP " + response?.status());
    for (const step of steps ?? []) {
      signal.throwIfAborted();
      const target = await tab.waitForSelector(step.selector, { visible: true, signal });
      if (!target) throw new Error("未找到操作目标。");
      if (step.action === "click") await target.click();
      if (step.action === "select") await tab.select(step.selector, step.value ?? "");
      if (step.action === "type") {
        const field = await target.evaluate(el => el instanceof HTMLTextAreaElement ||
          (el instanceof HTMLInputElement && !["file", "password", "hidden"].includes(el.type)));
        if (!field) throw new Error("仅限普通可见文本输入框。");
        await target.type(step.value ?? "");
      }
    }
    await tab.waitForNetworkIdle({ timeout: 2500, idleTime: 350 }).catch(() => {});
    if (selector) await tab.waitForSelector(selector, { signal });
    const text = await tab.$eval(selector || "body", el => ((el as HTMLElement).innerText || el.textContent || "").slice(0, 8000));
    const controls = await tab.$$eval("a,button,input,select,textarea", items => items.slice(0, 25).map(el =>
      [el.tagName, el.id, el.getAttribute("name"), (el.textContent || el.getAttribute("placeholder") || "").trim().slice(0, 50)]));
    return { title: await tab.title(), url: tab.url(), text, controls };
  } finally {
    signal.removeEventListener("abort", stop);
    await browser.close();
  }
}

export const browserTool = action("browser_run", "自动操作网页",
  "在一次性隔离浏览器打开公网网页，按 CSS 选择器依次点击、输入、选择、等待并读取结果。单次完成，不登录，不输入凭据。", params, browse, 45000);
