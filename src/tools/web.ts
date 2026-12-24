import { lookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import ip from "ipaddr.js";
import { Agent, fetch } from "undici";
import { obj, str } from "@earendil-works/pi-schema";
import { action, page } from "./action.ts";
import { offsetArg } from "./workspace.ts";

export const urlArg = str({ minLength: 1, maxLength: 3000 });
function checkIP(address: string) {
  if (ip.parse(address).range() !== "unicast") throw new Error("禁止访问内网、本机和保留地址。");
}
export function publicURL(value: string) {
  const url = new URL(value);
  if (!["https:", "http:"].includes(url.protocol) || url.port || url.username || url.password)
    throw new Error("只支持无凭据、标准端口的公网 HTTP(S) 地址。");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) checkIP(host);
  if (/(^|\.)(localhost|local|internal)\.?$/i.test(host)) throw new Error("禁止访问内网或本机。");
  return url;
}

// 在实际建连时检查 DNS 结果并使用同一个 IP，重定向逐跳检查。
const publicLookup: LookupFunction = (host, options, cb) => {
  lookup(host, { all: true, order: "ipv4first" }).then(records => {
    if (!records.length) throw new Error("域名解析失败。");
    for (const item of records) checkIP(item.address);
    if (options.all) cb(null, records);
    else cb(null, records[0].address, records[0].family);
  }).catch(error => cb(error, ""));
};
const network = new Agent({ connect: { lookup: publicLookup, timeout: 8000 }, connections: 4, keepAliveTimeout: 1000 });

export async function requestPage(value: string, signal: AbortSignal, init?: { method: string; body?: string; headers: Record<string,string> }) {
  const url = publicURL(value);
  const response = await fetch(url, { dispatcher: network, redirect: "manual", signal,
    headers: { "user-agent": "Mozilla/5.0 (compatible; PersonalAgent/1.0)" }, ...init });
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (response.body) for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > 3 * 1024 * 1024) throw new Error("页面超过 3 MB。");
    chunks.push(chunk);
  }
  return { status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.concat(chunks) };
}

async function download(value: string, signal: AbortSignal) {
  let url = publicURL(value);
  for (let i = 0; i <= 5; i++) {
    const { status, headers, body } = await requestPage(url.href, signal);
    if ([301, 302, 303, 307, 308].includes(status) && headers.location) {
      url = publicURL(new URL(headers.location, url).href);
      continue;
    }
    if (status < 200 || status >= 300) throw new Error("网页请求失败，HTTP " + status);
    const type = headers["content-type"] || "";
    if (!/^(text\/|application\/(rss\+xml|xml|xhtml\+xml|json))/i.test(type)) throw new Error("仅支持文本网页。");
    const charset = /charset=["']?([\w-]+)/i.exec(type)?.[1] || /charset=["']?([\w-]+)/i.exec(body.subarray(0, 1024).toString())?.[1];
    return { url, html: new TextDecoder(charset || "utf-8").decode(body) };
  }
  throw new Error("重定向过多。");
}

export async function searchResults(xml: string) {
  const { load } = await import("cheerio");
  const $ = load(xml, { xml: true });
  return $("item").slice(0, 8).toArray().flatMap(item => {
    const link = $(item).find("link").text().trim();
    try { publicURL(link); } catch { return []; }
    return [{ title: $(item).find("title").text().slice(0, 150), url: link,
      snippet: $(item).find("description").text().slice(0, 360) }];
  });
}

export const webTools = [
  action("web_search", "联网搜索", "使用必应 RSS 搜索公开网页，返回标题、网址和摘要。不要提交私密信息。",
    obj({ query: str({ minLength: 1, maxLength: 300 }) }), async ({ query }, signal) => {
      const { html } = await download("https://www.bing.com/search?format=rss&q=" + encodeURIComponent(query), signal);
      const results = await searchResults(html);
      if (!results.length) throw new Error("搜索源没有返回结果或请求受限。");
      return results;
    }),
  action("web_fetch", "读取网页", "提取公开网页标题、正文和链接。动态网页可用 browser_run。", obj({ url: urlArg, offset: offsetArg }),
    async ({ url, offset }, signal) => {
      const { html, url: final } = await download(url, signal);
      const { load } = await import("cheerio");
      const $ = load(html);
      $("script,style,noscript,svg,template,nav,footer,[hidden]").remove();
      const main = $("article,main").first();
      const root = main.length ? main : $("body");
      const links = root.find("a[href]").slice(0, 8).toArray().flatMap(a => {
        try {
          const link = publicURL(new URL($(a).attr("href")!, final).href);
          return [{ name: $(a).text().trim().slice(0, 60), url: link.href }];
        } catch { return []; }
      });
      root.find("p,li,div,br,h1,h2,h3,tr").after("\n");
      return { url: final.href, title: $("title").text().trim().slice(0, 200),
        ...page(root.text().replace(/[ \t]+/g, " ").replace(/\n\s*\n/g, "\n").trim(), offset), links };
    }),
];
