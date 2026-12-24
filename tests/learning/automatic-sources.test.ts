import assert from "node:assert/strict";
import test from "node:test";
import { SessionManager } from "../../src/storage/session-manager.ts";
import { automaticPass, type AutomaticSources } from "../../src/learning/automatic.ts";
import { automatic, setAutomatic } from "../../src/learning/worker-control.ts";
import { dataset } from "../../src/learning/dataset.ts";
import { day } from "../../src/learning/identity.ts";

test("仅启用后拉取消息，综合回顾单独授权，绑定账号变化时立即停止", async t => {
  const db = new SessionManager(":memory:");
  t.after(() => db.close());
  const id = db.currentId();
  const signal = new AbortController().signal;
  let account = "bound", reads = 0, reports = 0;
  const sources: AutomaticSources = {
    async history(cancel) {
      assert.equal(cancel, signal);
      reads++;
      return { name: "feishu", scope: "p2p", account,
        async read() { return { events: [], more: false, cursor: "" }; } };
    },
    async collect(owner, since, cancel, now) {
      assert.equal(owner, "bound");
      assert.equal(cancel, signal);
      assert.equal(now - since, 30 * day);
      reports++;
      return dataset(now);
    },
  };
  const run = () => automaticPass(db, signal, sources, async () => assert.fail("空数据不应调用模型"));
  await run();
  assert.equal(reads, 0);
  setAutomatic(db, { enabled: true, id, account }, 0);
  await run();
  assert.equal(reports, 0);
  setAutomatic(db, { enabled: true, id, account, business: true }, automatic(db)!.revision);
  await run();
  assert.equal(reports, 1);
  assert.equal(automatic(db)?.businessOk, true);
  account = "other";
  await assert.rejects(run(), /账号不一致/);
  assert.equal(automatic(db)?.enabled, false);
  assert.equal(reads, 3);
  assert.equal(reports, 1);
});
