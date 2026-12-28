import { BATCH_SIZE } from "../../memory/memory-worker.ts";
import { day, digest } from "../../learning/identity.ts";
import type { LearningEvent, LearningSource } from "../../learning/learner.ts";
import { cli } from "./client.ts";

type Cursor = { start: number; end: number; token?: string };
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

export async function feishuHistory(chat: string, days: number, signal: AbortSignal, request = cli): Promise<LearningSource> {
  if (chat !== "p2p" && !/^oc_[\w-]+$/.test(chat)) throw new Error("请指定 p2p 或一个 oc_ 开头的会话 ID。");
  const get = (path: string, signal: AbortSignal) => request("user", ["api","GET","/open-apis/" + path],
    AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
  const self = await get("authen/v1/user_info", signal);
  const me = self?.open_id;
  if (typeof me !== "string" || !/^ou_[\w-]+$/.test(me)) throw new Error("飞书未返回有效的本人标识。");
  return {
    name:"feishu", account:digest(me), scope:digest(chat, days),
    async read(saved, signal, seen) {
      const previous: Cursor | undefined = saved && JSON.parse(saved);
      const now = Date.now();
      // 分页中固定时间窗。完成后从上次结束前 5 分钟重叠读取，容忍索引延迟。
      const since = now - days * day;
      const range = previous?.token && previous.end >= since ? previous : {
        start:previous ? Math.max(since,previous.end - 300_000) : since, end:now, token:undefined,
      };
      const filter = { from_ids:[me], ...(chat === "p2p" ? {chat_type:"p2p"} : {chat_ids:[chat]}),
        time_range:{start_time:iso(range.start), end_time:iso(range.end)} };
      const page = await request("user", ["api","POST","/open-apis/im/v1/messages/search",
        "--params",JSON.stringify({page_size:BATCH_SIZE, page_token:range.token}),"--data","-"],
        AbortSignal.any([signal, AbortSignal.timeout(20_000)]), { query:"", filter });
      if (typeof page?.has_more !== "boolean" || !Array.isArray(page.items)
        || (page.has_more && (typeof page.page_token !== "string" || !page.page_token || page.page_token === range.token))) {
        throw new Error("飞书消息分页异常，未推进当前页。");
      }
      const events: LearningEvent[] = [];
      for (const hit of page.items) {
        const meta = hit?.meta_data;
        // 搜索接口返回 TEXT，详情接口返回 text。
        if (!meta || meta.from_id !== me || String(meta.type).toLowerCase() !== "text"
          || (chat === "p2p" ? meta.is_p2p_chat !== true : meta.chat_id !== chat)) continue;
        const id = meta.message_id;
        if (typeof id !== "string" || !/^om_[\w-]+$/.test(id)) throw new Error("飞书消息缺少编号。");
        if (seen(id)) continue;
        const item = (await get("im/v1/messages/" + id, signal))?.items?.[0];
        if (!item || item.message_id !== id || item.chat_id !== meta.chat_id || item.sender?.id !== me) {
          throw new Error("无法核对飞书消息和作者，未推进当前页。");
        }
        if (item.deleted || item.msg_type !== "text") continue;
        let content;
        try { content = JSON.parse(item.body.content).text; } catch { throw new Error("飞书消息正文解析失败。"); }
        const timestamp = Number(item.create_time);
        if (!Number.isSafeInteger(timestamp) || typeof content !== "string") throw new Error("飞书消息字段不完整。");
        if (timestamp < Math.max(since, Math.floor(range.start / 1000) * 1000) || timestamp > range.end || content.trimStart().startsWith("/")) continue;
        events.push({ id, timestamp, actor:"self", type:"message", content });
      }
      // 飞书可能整页受限而 has_more 仍为真，不能用返回条数判断结束。
      return { events, cursor:JSON.stringify({...range, token:page.has_more ? page.page_token : undefined}),
        more:page.has_more, filtered:!!page.notice };
    },
  };
}
