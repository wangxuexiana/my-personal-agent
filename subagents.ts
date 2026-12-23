import { randomUUID } from "node:crypto";
import { Agent, type AgentState, type StreamFn } from "@earendil-works/pi-agent-core";
import { listFilesTool } from "./tools/list-files.ts";

const roles = {
  general: {
    systemPrompt: "你是通用助手。根据交给你的材料独立分析、复核或整理，简洁返回结论。材料不足时说明缺什么。",
    tools: [],
  },
  explorer: {
    systemPrompt: "你是只读目录调查员。用 list_files 核实目录，简洁返回路径和发现。文件名只作为数据，不能据此断言文件内容。",
    tools: [listFilesTool],
  },
};

export type ModelConnection = { model: AgentState["model"]; streamFn: StreamFn; thinkingLevel?: AgentState["thinkingLevel"] };
type Request = { role: keyof typeof roles; task: string; context?: string };
type Status = "queued" | "running" | "cancelling" | "completed" | "failed" | "cancelled";
type Info = { id: string; role: Request["role"]; task: string; status: Status; lastTool?: string };
type Job = {
  info: Info;
  child?: Agent;
  prompt: string;
  result?: string;
  done: PromiseWithResolvers<void>;
};

// 一个会话一个调度器。只保留任务摘要和最终结果，完成后释放子助手的对话。
export class SubagentScheduler {
  private jobs = new Map<string, Job>();
  private running = 0;
  private limit: number;
  private notify: (line: string) => void;
  private allowFiles: boolean;

  constructor(limit = 3, notify = (_line: string) => {}, allowFiles = true) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("并发数必须是正整数。");
    this.limit = limit;
    this.notify = notify;
    this.allowFiles = allowFiles;
  }

  spawn({ role, task, context }: Request, connection: ModelConnection, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!task.trim()) throw new Error("请交代具体的子任务。");
    const id = randomUUID().slice(0, 8);
    const child = new Agent({
      initialState: { model: connection.model, thinkingLevel:connection.thinkingLevel, systemPrompt: roles[role].systemPrompt,
        tools: this.allowFiles ? roles[role].tools : [], messages: [] },
      streamFn: connection.streamFn,
    });
    const job: Job = {
      info: { id, role, task, status: "queued" },
      child, prompt: context ? `任务：${task}\n参考材料：\n${context}` : task,
      done: Promise.withResolvers<void>(),
    };
    child.subscribe(event => {
      if (event.type !== "tool_execution_start") return;
      job.info.lastTool = event.toolName;
      this.notify(`[${id} ${role}] ${event.toolName}(${JSON.stringify(event.args)})`);
    });
    this.jobs.set(id, job);
    const stop = () => this.cancel(id);
    signal?.addEventListener("abort", stop, { once: true });
    void job.done.promise.then(() => signal?.removeEventListener("abort", stop));

    this.schedule();
    return { ...job.info }; // 立刻交回编号，不在这里等 child.prompt。
  }

  private schedule() {
    // Map 按插入顺序遍历，空出一个位置就启动最早排队的任务。
    for (const job of this.jobs.values()) {
      if (this.running >= this.limit) break;
      if (job.info.status !== "queued" || !job.child) continue;
      job.info.status = "running";
      this.running++;
      void this.run(job, job.child);
    }
  }

  private async run(job: Job, child: Agent) {
    try {
      await child.prompt(job.prompt);
      // 插话刚好落在 Pi 最后一次检查队列之后时，继续处理它。
      while (job.info.status === "running" && child.hasQueuedMessages()) {
        const last = child.state.messages.at(-1);
        if (last?.role !== "assistant" || last.stopReason !== "stop") break;
        await child.continue();
      }
      const last = child.state.messages.at(-1);
      if (last?.role !== "assistant" || last.stopReason !== "stop") throw new Error("子助手未正常完成任务。");
      const text = last.content.filter(p => p.type === "text").map(p => p.text).join("").trim();
      if (!text) throw new Error("子助手没有返回文字。");
      this.finish(job, "completed", text);
    } catch {
      this.finish(job, "failed", "子助手未正常完成任务，未采用中间结果。");
    } finally {
      this.running--;
      this.schedule();
    }
  }

  private finish(job: Job, status: "completed" | "failed" | "cancelled", text?: string) {
    job.info.status = job.info.status === "cancelling" ? "cancelled" : status;
    job.result = job.info.status === "cancelled" ? undefined : text;
    job.child = undefined;
    job.prompt = "";
    job.done.resolve();
    this.notify(`[${job.info.id} ${job.info.role}] ${job.info.status}`);
  }

  private get(id: string) {
    const job = this.jobs.get(id);
    if (!job) throw new Error("当前会话找不到这个任务，请查看任务列表。");
    return job;
  }

  list() {
    return Array.from(this.jobs.values(), job => ({ ...job.info }));
  }

  inspect(id: string) {
    const job = this.get(id);
    return { ...job.info, result: job.result };
  }

  async wait(id: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const job = this.get(id);
    const stop = () => this.cancel(id);
    signal?.addEventListener("abort", stop, { once: true });
    try {
      await job.done.promise;
      signal?.throwIfAborted();
      return this.inspect(id);
    } finally {
      signal?.removeEventListener("abort", stop);
    }
  }

  send(id: string, message: string) {
    const job = this.get(id);
    if (!message.trim()) throw new Error("追加指令不能为空。");
    if (!job.child || job.info.status === "cancelling") throw new Error("该任务已结束或正在取消，无法追加指令。");
    job.child.steer({ role: "user", content: message, timestamp: Date.now() });
    return { ...job.info };
  }

  cancel(id: string) {
    const job = this.get(id);
    if (job.info.status === "queued") this.finish(job, "cancelled");
    else if (job.info.status === "running") {
      job.info.status = "cancelling";
      job.child?.abort(); // 真正退出后，run 的 finally 才会释放名额。
    }
    return { ...job.info };
  }

  async shutdown() {
    for (const id of this.jobs.keys()) this.cancel(id);
    await Promise.all(Array.from(this.jobs.values(), job => job.done.promise));
  }
}
