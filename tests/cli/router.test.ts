import assert from "node:assert/strict";
import test from "node:test";
import { createCommandRouter } from "../../src/cli/router.ts";
import { createApprovals } from "../../src/cli/approvals.ts";

test("忙时保留只读命令，阻止空闲命令，别名注册失败不留下半组命令", async t => {
  t.mock.method(console, "log", () => {});
  let busy = true;
  const router = createCommandRouter(() => busy);
  const seen: string[] = [];
  router.on("/status", () => { seen.push("status"); });
  assert.throws(() => router.on("/add /status", () => {}), /重复/);
  router.idle("/add /save", ({ cmd, args }) => { seen.push(cmd + " " + args.join(" ")); });
  await router.run("/add ignored");
  await router.run("/status");
  busy = false;
  await router.run("/save   上海 晴天");
  assert.deepEqual(seen, ["status", "/save 上海 晴天"]);
});

test("审批只接受当前编号，取消后迟到的批准不会授权下一次操作", async t => {
  t.mock.method(console, "log", () => {});
  const router = createCommandRouter(() => true);
  const confirm = createApprovals(router);
  const abort = new AbortController();
  const request = { taskId: 1, tool: "write_file", args: { path: "note.txt" } };
  const first = confirm(request, abort.signal);
  abort.abort();
  assert.equal(await first, false);
  const second = confirm(request);
  await router.run("/approve 1");
  await router.run("/deny 2");
  assert.equal(await second, false);
  const third = confirm(request);
  await router.run("/approve 3");
  assert.equal(await third, true);
});
