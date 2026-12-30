import { DateTime } from "luxon";
import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { action, page } from "../../tools/action.ts";
import { cli } from "./client.ts";
import { eventTime } from "./calendar.ts";
import { DEFAULT_ZONE } from "../../tasks/schedules.ts";

const keyword = str({ minLength: 1, maxLength: 160 });
const documentId = str({ pattern: "^[a-zA-Z0-9]+$", description: "飞书新版文档 token" });
const eventId = str({ pattern: "^[a-zA-Z0-9_-]+$", description: "从日程列表取得的完整 event_id" });
const time = str({ description: "北京时间 YYYY-MM-DD HH:mm" });
const title = str({ minLength: 1, maxLength: 300 });

function seconds(text: string) {
  const t = DateTime.fromFormat(text, "yyyy-MM-dd HH:mm", { zone: DEFAULT_ZONE });
  if (!t.isValid || t.toFormat("yyyy-MM-dd HH:mm") !== text) throw new Error("请填写有效的北京时间 YYYY-MM-DD HH:mm。");
  return t.toUnixInteger();
}
function period(start: string, end: string) {
  const a = seconds(start), b = seconds(end);
  if (a >= b) throw new Error("结束时间必须晚于开始时间。");
  return { start_time: { timestamp: String(a), timezone: DEFAULT_ZONE }, end_time: { timestamp: String(b), timezone: DEFAULT_ZONE } };
}

function feishuApi(request:typeof cli) {
  return (signal: AbortSignal, method: string, path: string, data?: object, params?: object) =>
    request("user", ["api", method, "/open-apis/" + path, ...(params ? ["--params", JSON.stringify(params)] : []),
      ...(data ? [method === "GET" ? "--params" : "--data", "-"] : [])], signal, data);
}

// 前台搜索和工作简报共用相同的身份、群范围与原文核验。
export function feishuSearch(request=cli) {
  const api=feishuApi(request);
  async function messages({query,scope,chatId}:{query:string;scope:string;chatId?:string},signal:AbortSignal) {
    const me = (await api(signal, "GET", "authen/v1/user_info"))?.open_id;
    if (!me) throw new Error("无法核对飞书身份。");
    const search = await api(signal, "POST", "im/v1/messages/search",
      { query, filter: { chat_type: scope, from_types: ["user"], ...(chatId && { chat_ids: [chatId] }) } }, { page_size: 10 });
    const hits = new Map<string, any>();
    for (const { meta_data: meta } of search.items ?? []) {
      if (meta?.from_id && meta.chat_id && meta.is_p2p_chat === (scope === "p2p") && (!chatId || meta.chat_id === chatId)
        && /^om_[\w-]+$/.test(meta.message_id)) hits.set(meta.message_id, meta);
    }
    if (!hits.size) return { messages: [], more: !!search.has_more };
    const result = await api(signal, "GET", "im/v1/messages/mget", { message_ids: [...hits.keys()] });
    const messages = [];
    for (const item of result.items ?? []) {
      const m = hits.get(item.message_id);
      if (!m || item.deleted || m.chat_id !== item.chat_id || item.sender?.sender_type !== "user" ||
        item.sender.id !== m.from_id || !["text", "post"].includes(item.msg_type)) continue;
      const body = JSON.parse(item.body.content);
      const text = item.msg_type === "text" ? body.text :
        (body.content ?? []).flat().filter((p: { tag: string }) => p.tag === "text").map((p: { text: string }) => p.text).join(" ");
      if (typeof text === "string" && text) messages.push({ messageId: String(item.message_id), chatId: String(item.chat_id), author: m.from_id === me ? "本人" : String(m.from_id),
        time: DateTime.fromMillis(Number(item.create_time), { zone: DEFAULT_ZONE }).toISO(), text: String(text).slice(0, 700) });
    }
    return { messages, more: !!search.has_more };
  }
  async function documents({query}:{query:string},signal:AbortSignal) {
    const data = await api(signal, "POST", "search/v2/doc_wiki/search", { query, doc_filter: {}, wiki_filter: {}, page_size: 10 });
    const results = [];
    for (const row of data.results ?? []) {
      const meta = row.result_meta;
      if (!meta?.token) continue;
      const node = row.entity_type === "WIKI" ? (await api(signal, "GET", "wiki/v2/spaces/get_node", { token: meta.token }))?.node : undefined;
      results.push({ title: node?.title ?? meta.title ?? row.title, type: node?.obj_type ?? meta.doc_types,
        documentId: node?.obj_token ?? meta.token, url: meta.url });
    }
    return results;
  }
  return {messages,documents};
}

export function feishuActions(request = cli) {
  const api=feishuApi(request);
  const search=feishuSearch(request);
  async function calendar(signal: AbortSignal) {
    const result = await request("user", ["calendar", "calendars", "primary"], signal);
    const id = result?.calendars?.[0]?.calendar?.calendar_id;
    if (!id) throw new Error("未找到本人主日历。");
    return "calendar/v4/calendars/" + encodeURIComponent(id) + "/events";
  }
  async function existing(signal: AbortSignal, id: string, expected: string) {
    const path = await calendar(signal) + "/" + encodeURIComponent(id);
    const e = (await api(signal, "GET", path))?.event;
    if (!e || e.event_id !== id || e.summary !== expected || e.status === "cancelled" || e.recurrence)
      throw new Error("日程不存在、标题已变化或属于重复系列，请先核对。");
    return path;
  }
  return [
    action("feishu_search_messages", "查询飞书消息", "按关键词搜索本人可见的群聊或私聊，返回最多 10 条文本，标明作者。", obj({
      query: keyword, scope: oneOf(["group", "p2p"]), chatId: opt(str({ pattern: "^oc_[a-zA-Z0-9_-]+$" })),
    }), search.messages),
    action("feishu_search_docs", "搜索飞书文档", "按关键词查本人可见的飞书文档及知识库条目。", obj({ query: keyword }),
      search.documents),
    action("feishu_read_doc", "读取飞书文档", "读取 DOCX 云文档正文和修订号，按 nextOffset 继续。",
      obj({ documentId, offset: opt(int({ minimum: 0 })) }), async ({ documentId, offset }, signal) => {
        const path = "docx/v1/documents/" + encodeURIComponent(documentId);
        const doc = (await api(signal, "GET", path))?.document;
        const { content } = await api(signal, "GET", path + "/raw_content");
        if (!doc || typeof content !== "string") throw new Error("飞书未返回文档正文。");
        return { documentId, title: doc.title, revision: doc.revision_id, ...page(content, offset) };
      }),
    action("feishu_edit_doc", "编辑飞书文档", "使用读取到的修订号。提供 oldText 替换一段行内文字，省略则追加 Markdown。",
      obj({ documentId, revision: int({ minimum: 1 }), oldText: opt(str({ minLength: 1 })), content: str({ minLength: 1, maxLength: 20000 }) }),
      async ({ documentId, revision, oldText, content }, signal) => {
        const data = await api(signal, "PUT", "docs_ai/v1/documents/" + encodeURIComponent(documentId), {
          command: oldText ? "str_replace" : "append", pattern: oldText, content, format: "markdown", revision_id: revision,
        });
        return { updated: documentId, revision: data?.revision_id, mode: oldText ? "replace" : "append" };
      }),
    action("feishu_list_events", "查询飞书日程", "查询主日历指定时间段的日程及编号，最多 31 天。",
      obj({ start: time, end: time }), async ({ start, end }, signal) => {
        const a = seconds(start), b = seconds(end);
        if (a >= b || b - a > 31 * 86400) throw new Error("请选择 31 天以内的有效时间段。");
        const data = await api(signal, "GET", await calendar(signal) + "/instance_view", { start_time: String(a), end_time: String(b) });
        return (data.items ?? []).filter((e: any) => e.status !== "cancelled").map((e: any) => ({
          eventId: e.event_id, title: e.summary, start: eventTime(e.start_time), end: eventTime(e.end_time),
        }));
      }),
    action("feishu_create_event", "新建飞书日程", "在本人主日历新建单次日程，不邀请其他人。", obj({ title, start: time, end: time }),
      async ({ title, start, end }, signal) => {
        const times = period(start, end);
        const data = await api(signal, "POST", await calendar(signal), { summary: title, ...times, need_notification: false });
        if (!data?.event?.event_id) throw new Error("未取得新日程编号，先查询日历核实，不要重复创建。");
        return { created: data.event.event_id, title, start, end };
      }),
    action("feishu_update_event", "修改飞书日程", "先查编号和原标题。可改标题或同时修改起止时间，限单次日程。",
      obj({ eventId, originalTitle: title, title: opt(title), start: opt(time), end: opt(time) }),
      async ({ eventId, originalTitle, title, start, end }, signal) => {
        if ((start === undefined) !== (end === undefined) || (!title && !start)) throw new Error("请给出新标题或完整时间段。");
        const times = start && end ? period(start, end) : {};
        await api(signal, "PATCH", await existing(signal, eventId, originalTitle), { summary: title, ...times, need_notification: false });
        return { updated: eventId };
      }),
    action("feishu_delete_event", "删除飞书日程", "核对编号和原标题后，删除主日历的一条非重复日程。",
      obj({ eventId, originalTitle: title }), async ({ eventId, originalTitle }, signal) => {
        await api(signal, "DELETE", await existing(signal, eventId, originalTitle), undefined, { need_notification: false });
        return { deleted: eventId };
      }),
  ];
}
