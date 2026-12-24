import type { Runtime } from "../../app/runtime.ts";
import type { Commands } from "../router.ts";
import { localTime } from "../../tasks/schedules.ts";
import { memoryTier, retrievalQuery } from "../../memory/retrieval.ts";
import { labels, memoryKinds } from "../../memory/memory-manager.ts";

export function registerMemoryCommands(commands: Commands, runtime: Runtime) {
  const { sessions } = runtime;
  const { memory } = sessions;

  commands.on("/memories /archives", ({ cmd }) => {
    const { project } = runtime.current;
    console.log("当前项目：" + project);
    for (const kind of memoryKinds) {
      for (const m of memory.list(project, kind)) {
        const tier = memoryTier(m);
        if (cmd === "/archives" && tier !== "归档") continue;
        const stats = kind === "profile" ? "" : ` · 重要性 ${m.importance}/10 · 提及 ${m.mentions} 次`;
        console.log(`[${labels[kind]} · ${tier}${stats}] ${m.name}：${m.value}`);
      }
    }
    if (cmd === "/memories") for (const skill of memory.skills.names(project)) console.log("[项目技能] " + skill);
  });

  commands.on("/memory-history", ({ name }) => {
    const { project } = runtime.current;
    const rows = memory.history(project, name);
    if (!rows.length) return console.log("没有匹配的记忆变更。");
    for (const row of rows) {
      console.log(`#${row.id} [${labels[row.kind]} · ${row.source} · ${localTime(row.created_at)}] ${row.name}：${row.before_value ?? "（无）"} → ${row.after_value}`);
      console.log(`  ${row.reason}${row.quote ? " · 原话：" + row.quote : ""}`);
    }
  });

  commands.on("/candidates", () => {
    const items = sessions.candidates(runtime.current.id);
    if (!items.length) return console.log("当前会话没有待确认的记忆。");
    for (const item of items) {
      const action = item.action === "MERGE" ? "补充" : item.action === "UPDATE" ? "更新" : item.previous ? "冲突" : "新增";
      console.log(`#${item.id} [${action} · ${labels[item.kind ?? "preference"]} · 重要性 ${item.importance} · 提及 ${item.mentions} 次] ${item.name}`);
      if (item.previous) console.log("  原内容：" + item.previous);
      const sources = sessions.learning.evidence(item.id);
      if (sources) console.log("  来源：" + sources);
      console.log(`  建议内容：${item.value}\n  依据：${item.quote}\n  原因：${item.reason ?? ""}`);
    }
  });

  commands.idle("/rollback", ({ name, args }) => {
    const { project } = runtime.current;
    if (args.length !== 1 || !/^#?[1-9]\d*$/.test(name)) return console.log("用法：/rollback 变更编号");
    const item = memory.rollback(project, Number(name.replace(/^#/, "")));
    return console.log(`已恢复[${labels[item.kind]}] ${item.name}：${item.value}`);
  });

  commands.idle("/skill", ({ name, args }) => {
    const { project } = runtime.current;
    if (!name) return console.log("本项目技能目录：" + memory.skills.directory(project));
    if (args.length === 1) return console.log(memory.skills.read(project, name));
    memory.skills.save(project, name, args.slice(1).join(" "));
    return console.log("已保存本项目技能：" + name);
  });

  commands.idle("/pin /unpin /archive /restore /importance", ({ cmd, args }) => {
    const { project } = runtime.current;
    const action = cmd.slice(1) as Parameters<typeof memory.manage>[3];
    const score = action === "importance" ? Number(args.pop()) : undefined;
    const kind = args.length === 2 ? memoryKinds.find(k => k === args[0]) : "preference";
    if (!kind || !args.length || args.length > 2) return console.log(`用法：${cmd} [类型] 名称${action === "importance" ? " 分数" : ""}`);
    const key = args.at(-1)!;
    if (!memory.manage(project, kind, key, action, score)) return console.log("找不到这条记忆。");
    const m = memory.list(project, kind).find(item => item.name === key)!;
    return console.log(`[${labels[kind]} · ${memoryTier(m)}] ${key} · 重要性 ${m.importance}/10`);
  });

  commands.idle("/recall", async ({ name, args }) => {
    const { project, agent } = runtime.current;
    const history = name === "--history";
    if (history) args.shift();
    if (!args.length) return console.log("用法：/recall [--history] 问题");
    const query = retrievalQuery([...agent.state.messages,
      { role: "user", content: args.join(" "), timestamp: Date.now() }]);
    const { pinned, hits } = await memory.recall(project, query, undefined, history || undefined);
    console.log("本地检索：" + query);
    for (const p of pinned) console.log(`[${labels[p.kind]} · 常驻] ${p.name}：${p.value}`);
    for (const { item, score, relevance, importance, recency, frequency } of hits) {
      console.log(`[${labels[item.kind]} · ${memoryTier(item)} · 综合 ${score.toFixed(3)}] ${item.name}：${item.value}`);
      console.log(`  相关 ${relevance.toFixed(3)} · 重要 ${importance.toFixed(2)} · 新鲜 ${recency.toFixed(2)} · 频率 ${frequency.toFixed(2)}`);
    }
    if (!hits.length) console.log("没有命中按需记忆。");
  });

  commands.idle("/accept /reject", ({ cmd, name, args }) => {
    if (args.length !== 1 || !/^#?[1-9]\d*$/.test(name)) return console.log(`用法：${cmd} 编号`);
    sessions.review(runtime.current.id, Number(name.replace(/^#/, "")), cmd === "/accept");
    return console.log(cmd === "/accept" ? "已按候选标注的范围保存。" : "已放弃这条候选。");
  });

  commands.idle("/remember /forget", ({ cmd, name, args }) => {
    const { project } = runtime.current;
    if (cmd === "/forget" && name === "skill" && args.length === 2) {
      return console.log(memory.skills.forget(project, args[1]) ? "已删除该项目技能。" : "没有该项目技能。");
    }
    const kind = memoryKinds.find(k => k === name);
    const [key, ...value] = kind ? args.slice(1) : args;
    const type = kind ?? "preference";
    if (cmd === "/remember") {
      if (!value.length) return console.log("用法：/remember [类型] 名称 内容");
      memory.save(project, type, key, value.join(" "));
      console.log(`已保存${labels[type]}，可用相同类型和名称更新。`);
    } else {
      if (!key || value.length) return console.log("用法：/forget [类型] 名称");
      if (!memory.forget(project, type, key)) return console.log("没有这条记忆。");
      console.log(`已移除${labels[type]}和对应的记忆版本，历史对话保持原样。`);
    }
  });
}
