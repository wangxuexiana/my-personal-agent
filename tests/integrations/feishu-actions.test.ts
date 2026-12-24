import assert from "node:assert/strict";
import test from "node:test";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { feishuActions } from "../../src/integrations/feishu/actions.ts";
import type { cli } from "../../src/integrations/feishu/client.ts";

function setup(mock: typeof cli) {
  const tools: AgentTool<any>[] = feishuActions(mock);
  return async (name: string, args: object) => {
    const result = await tools.find(t => t.name === name)!.execute("test", args);
    const content = result.content[0];
    assert.equal(content.type, "text");
    return JSON.parse(content.text);
  };
}

test("飞书查询只返回指定会话中作者和正文匹配的消息，区分本人和他人", async () => {
  const run = setup(async (identity, args, _signal, params) => {
    assert.equal(identity, "user");
    if (args[2].endsWith("user_info")) return { open_id: "self" };
    if (args[2].endsWith("/search")) {
      assert.deepEqual(params, { query: "测试", filter: { chat_type: "group", from_types: ["user"], chat_ids: ["oc_a"] } });
      return { items: ["self", "other", "bad", "deleted"].map(from_id => ({
        meta_data: { from_id, chat_id: "oc_a", message_id: "om_" + from_id, is_p2p_chat: false },
      })) };
    }
    assert.ok(args[2].endsWith("/mget"));
    return { items: ["self", "other", "bad", "deleted"].map(id => ({
      message_id: "om_" + id, chat_id: id === "bad" ? "oc_b" : "oc_a", deleted: id === "deleted",
      sender: { id, sender_type: "user" }, msg_type: "text", create_time: "1797920487701",
      body: { content: JSON.stringify({ text: "发言 " + id }) },
    })) };
  });
  const res = await run("feishu_search_messages", { query: "测试", scope: "group", chatId: "oc_a" });
  assert.deepEqual(res.messages.map((x: { author: string }) => x.author), ["本人", "other"]);
  assert.doesNotMatch(JSON.stringify(res), /bad|deleted/);
});

test("云文档搜索解析知识库，按修订号追加或替换，用户正文只经标准输入", async () => {
  const writes: object[] = [];
  const run = setup(async (identity, args, _, data) => {
    assert.equal(identity, "user");
    assert.doesNotMatch(args.join(" "), /新内容/);
    if (args[2].endsWith("search")) return { results: [{ entity_type: "WIKI", result_meta: { token: "abc" } }] };
    if (args[2].endsWith("get_node")) return { node: { obj_token: "doc1", obj_type: "docx", title: "周报" } };
    if (args[2].endsWith("raw_content")) return { content: "旧内容" };
    if (args[1] === "GET") return { document: { title: "周报", revision_id: 22 } };
    assert.equal(args[1], "PUT");
    assert.equal(args[2], "/open-apis/docs_ai/v1/documents/doc1");
    writes.push(data!);
    return { revision_id: 23 };
  });
  const [doc] = await run("feishu_search_docs", { query: "周报" });
  const id = { documentId: doc.documentId };
  const { text, revision } = await run("feishu_read_doc", id);
  await run("feishu_edit_doc", { ...id, revision, content: "新内容", oldText: text });
  await run("feishu_edit_doc", { ...id, revision: 23, content: "新内容" });
  assert.deepEqual(writes[0], { command: "str_replace", pattern: "旧内容", format: "markdown", content: "新内容", revision_id: 22 });
  assert.equal((writes[1] as { command: string }).command, "append");
});

test("主日历增查改删，校验时间、标题和重复日程，禁用参会人通知", async () => {
  let event: any;
  const writes: string[] = [];
  const run = setup(async (identity, args, _, body) => {
    assert.equal(identity, "user");
    if (args[0] === "calendar") return { calendars: [{ calendar: { calendar_id: "primary" } }] };
    assert.match(args[2], /^\/open-apis\/calendar\/v4\/calendars\/primary\/events/);
    if (args[1] === "GET") return args[2].endsWith("/instance_view") ? { items: [event] } : { event };
    writes.push(args[1]);
    if (args[1] === "DELETE") {
      assert.equal(JSON.parse(args[4]).need_notification, false);
      return {};
    }
    event = { event_id: "event_0", ...event, ...body };
    assert.equal(event.need_notification, false);
    return { event };
  });
  const range = { start: "2027-01-15 10:30", end: "2027-01-15 11:00" };
  await assert.rejects(run("feishu_create_event", { ...range, title: "例会", end: range.start }), /晚于/);
  await run("feishu_create_event", { ...range, title: "例会" });
  const [item] = await run("feishu_list_events", range);
  assert.deepEqual(item, { eventId: "event_0", title: "例会", ...range });
  const target = { eventId: item.eventId, originalTitle: item.title };
  await run("feishu_update_event", { ...target, title: "新标题" });
  await assert.rejects(run("feishu_delete_event", target), /标题/);
  event.recurrence = "FREQ=WEEKLY";
  await assert.rejects(run("feishu_delete_event", { ...target, originalTitle: "新标题" }), /重复/);
  event.recurrence = "";
  await run("feishu_delete_event", { ...target, originalTitle: "新标题" });
  assert.deepEqual(writes, ["POST", "PATCH", "DELETE"]);
});
