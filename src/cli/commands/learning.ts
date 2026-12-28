import type { SessionManager } from "../../storage/session-manager.ts";
import { learn, type LearningSource } from "../../learning/learner.ts";
import { chatHistory, inboxHistory, importFile } from "../../learning/sources.ts";
import { analyze } from "../../memory/memory-worker.ts";
import { automatic, setAutomatic, workerRunning } from "../../learning/worker-control.ts";
import { lastBusiness } from "../../learning/business.ts";

const help = [
  "/learn business [on|off]  查看或切换每日综合分析。开启后飞书可见的他人消息、文档和邮件等业务片段也会提交给 DeepSeek。",
  "/learn chats [天数] [oc_会话ID|p2p]  统一学习当前项目的终端和飞书机器人私聊。指定范围时额外搜索飞书云端",
  "/learn watch chats [天数] [oc_会话ID|p2p]  立即统一学习，之后每 30 分钟检查",
  "/learn agent [天数]  补学当前项目普通聊天中尚未处理的本人发言",
  "/learn feishu <oc_会话ID|p2p> [天数]  指定会话或全部私聊中本人的文本",
  "/learn watch <oc_会话ID|p2p> [天数]  立即同步飞书，之后每 30 分钟检查",
  "/learn import 来源名 文件路径  导入本地 JSONL，格式见 docs/LEARNING.md",
  "/learn off  停止定时学习，切换会话和退出也会停止",
  "时间范围默认 7 天，最多 365 天。每个来源最多 10 页，重复命令可继续。消息和比对用的相关记忆会提交给 DeepSeek。",
  "候选保存在本机，输入 /candidates 核对，/accept 编号 或 /reject 编号 处理。",
].join("\n");

async function extractMessages(texts: string[], signal: AbortSignal) {
  if (!process.env.DEEPSEEK_API_KEY?.trim()) throw new Error("分析聊天需要 DEEPSEEK_API_KEY。");
  return analyze(texts, signal);
}

type HistoryReader = (chat: string, days: number, signal: AbortSignal) => Promise<LearningSource>;

export function learningCommands(sessions: SessionManager, feishu: boolean, history?: HistoryReader, extract = extractMessages) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let active: AbortController | undefined;
  let background: Promise<void> | undefined;
  function stop() {
    clearInterval(timer);
    timer = undefined;
    active?.abort();
  }

  async function run(id: number, task: (signal: AbortSignal) => Promise<LearningSource[]>, account?: string) {
    if (active) throw new Error("正在学习，请稍后再试。");
    const control = active = new AbortController();
    try {
      const sources = await task(control.signal);
      control.signal.throwIfAborted();
      const remote = sources.find(s => s.name === "feishu" && s.account !== "local-inbox");
      if (account && remote?.account !== account) {
        console.error("[学习] 飞书登录账号变化，定时学习已停止。");
        stop();
        throw new Error("飞书登录账号变化，定时学习已停止。");
      }
      for (const source of sources) {
        const result = await learn(sessions, id, source, control.signal, { extract });
        const label = source.account === "local-inbox" ? "飞书机器人私聊" : source.name;
        console.log(`[学习 · ${label} · 会话 #${id}] 处理 ${result.processed} 条，跳过 ${result.skipped} 条，候选新增或合并 ${result.candidates} 次。`
          + (result.candidates ? " 输入 /candidates 核对。" : "")
          + (result.filtered ? " 飞书提示部分结果受限。" : "")
          + (result.more ? " 仍有下一页，再次运行可继续。" : ""));
      }
      return remote?.account;
    } finally {
      active = undefined;
    }
  }

  async function command(id: number, args: string[]) {
    const project = sessions.projectOf(id);
    const [mode, target] = args;
    const scheduled = automatic(sessions);
    if (mode==="business") {
      if(!scheduled || scheduled.id!==id) throw new Error("请切换到后台学习绑定会话。");
      if(target){
        if(args.length!==2 || !["on","off"].includes(target))throw new Error("用法：/learn business [on|off]");
        if(scheduled.binding && target==="on") throw new Error("桌面自动学习仅限本人聊天，综合回顾需要单独启用终端后台模式。");
        if(!scheduled.enabled && target==="on")throw new Error("请先开启独立后台学习。");
        const {revision,...settings}=scheduled;
        setAutomatic(sessions,{...settings,business:target==="on"},revision);
        console.log(target==="on"?"每日综合分析已启用。":"已关闭综合分析，保留本人聊天增量学习。");
      }
      const report=lastBusiness(sessions,id,scheduled.account);
      if(report) {
        console.log(`最近回顾 ${new Date(report.at).toLocaleString("zh-CN")} · 送审片段 ${report.submitted} · 候选 ${report.candidates} · Token ${report.tokens} · 估算 USD ${report.estimatedUSD.toFixed(5)}`);
        console.table(report.coverage);
      }
      return;
    }
    if (!mode || mode === "status") {
      console.log(`当前项目 ${project} · 终端定时学习${timer ? "已开启" : "已关闭"}`);
      if (scheduled) {
        const last = scheduled.last ? new Date(scheduled.last).toLocaleString("zh-CN") + (scheduled.ok ? " 成功" : " 未完成") : "尚未完成";
        const state = !scheduled.enabled ? "已停用" : workerRunning(scheduled) ? "运行中" : "已启用，进程未就绪";
        console.log(`系统后台学习${state} · 会话 #${scheduled.id} · ${scheduled.localOnly ? "本机聊天和机器人私聊" : "本机及飞书云端本人私聊"} · 最近一轮 ${last}`);
        if (scheduled.enabled) console.log("退出终端后仍会调用 " + (scheduled.binding?.name ?? "DeepSeek") + "，/learn off 可停止。");
        if (scheduled.enabled && scheduled.business) console.log("每日综合分析已开启，包括飞书他人发言、文档、邮件等可见业务片段。/learn business 查看上次统计，/learn business off 单独关闭。" + (scheduled.businessOk===false?"上一轮未完成。":""));
      }
      for (const row of sessions.learning.stats(project)) {
        console.log(`${row.source}/${row.type} · 已处理 ${row.n} 条 · 最近记录 ${new Date(Number(row.latest)).toLocaleString("zh-CN")}`);
      }
      return console.log(help);
    }
    if (mode === "off") {
      stop();
      if (scheduled?.enabled) {
        const {revision,...settings} = scheduled;
        setAutomatic(sessions,{...settings,enabled:false},revision);
      }
      await background;
      return console.log("定时学习已停止。");
    }
    if (mode === "watch" && scheduled?.enabled) throw new Error("已经启用系统后台学习，请先用 /learn off 停止，避免重复调用。");
    if (mode === "import" && args.length >= 3) {
      const path = args.slice(2).join(" ").replace(/^"(.+)"$/, "$1");
      await run(id, async () => [await importFile(target, path)]);
      return;
    }
    const combined = mode === "chats" || (mode === "watch" && target === "chats");
    const dayIndex = mode === "agent" || mode === "chats" ? 1 : 2;
    const days = Number(args[dayIndex] ?? 7);
    if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error("天数应为 1 到 365 的整数。");
    if (mode === "agent" && args.length <= 2) {
      await run(id, async () => [chatHistory(sessions, project, days)]);
      return;
    }
    if (combined || ((mode === "feishu" || mode === "watch") && target)) {
      const chat = combined ? args[dayIndex + 1] : target;
      if (args.length > (combined ? dayIndex + 2 : 3)) throw new Error(help);
      if (chat && !feishu) throw new Error("请用 npm run start:feishu 启动。");
      if (mode === "watch" && timer) throw new Error("请先用 /learn off 停止当前定时学习。");
      const task = async (signal: AbortSignal) => {
        const sources = combined ? [chatHistory(sessions, project, days), inboxHistory(sessions, project, days)] : [];
        if (chat) {
          if (!history) throw new Error("未配置云端消息来源。");
          sources.push(await history(chat, days, signal));
        }
        return sources;
      };
      const account = await run(id, task);
      if (mode === "watch") {
        timer = setInterval(() => {
          if (active) return;
          background = run(id, task, account).then(() => {}).catch(() => {
            if (timer) console.error("[学习] 本次同步中断，保留已完成页，下次重试。");
          });
        }, 30 * 60_000);
        console.log("已开启本会话定时学习，下次检查在 30 分钟后。");
      }
      return;
    }
    console.log(help);
  }
  return { command, interrupt() { if (!active) return false; active.abort(); return true; },
    async close() { stop(); await background; } };
}
