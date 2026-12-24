export type Priority = "normal" | "low";
type Key = number | "memory" | "heartbeat";
type Job = { priority: Priority; order: number; run: () => Promise<void> };
type Queue = {
  active?: Job;
  waiting: Job[];
  idle: PromiseWithResolvers<void>;
};

// 只调度后台工作。聊天由 Runtime 自己执行，不占用这里的名额。
export class TaskScheduler {
  private queues = new Map<Key, Queue>();
  private limit: number;
  private running = 0;
  private order = 0;
  private stopped = false;
  private restoring = false;

  constructor(limit = 3) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("后台并发数必须是正整数。");
    this.limit = limit;
  }

  // 启动时先装回全部队列，再按优先级取任务，避免最先读到的低优先级任务抢占名额。
  restore(load: () => void) {
    this.restoring = true;
    try { load(); }
    finally {
      this.restoring = false;
      this.schedule();
    }
  }

  submit(key: Key, priority: Priority, run: Job["run"]) {
    if (this.stopped) throw new Error("调度器已关闭。");
    let queue = this.queues.get(key);
    if (!queue) {
      queue = { waiting: [], idle: Promise.withResolvers<void>() };
      this.queues.set(key, queue);
    }
    const job = { priority, order: this.order++, run };
    queue.waiting.push(job);
    if (!this.restoring) this.schedule();
    return queue.active === job ? "started" : "queued";
  }

  // 同一个会话只看队首。已经运行的任务不会被后来者打断。
  private next() {
    let best: Key | undefined;
    let first: Job | undefined;
    for (const [key, queue] of this.queues) {
      if (queue.active) continue;
      const job = queue.waiting[0];
      if (!job) continue;
      if (!first || (job.priority !== first.priority ? job.priority === "normal" : job.order < first.order)) {
        best = key;
        first = job;
      }
    }
    return best;
  }

  private schedule() {
    while (!this.stopped && this.running < this.limit) {
      const key = this.next();
      if (key === undefined) return;
      const queue = this.queues.get(key)!;
      const job = queue.waiting.shift()!;
      queue.active = job;
      this.running++;
      void this.execute(key, queue, job);
    }
  }

  private async execute(key: Key, queue: Queue, job: Job) {
    try {
      await job.run();
    } catch (error) {
      // 即使调用方没有等待，也报告任务启动或执行异常。
      console.error(`[后台任务 ${key}] 执行失败`, error);
    } finally {
      queue.active = undefined;
      this.running--;
      if (!queue.waiting.length) {
        this.queues.delete(key);
        queue.idle.resolve();
      }
      this.schedule();
    }
  }

  inspect(key: Key) {
    const queue = this.queues.get(key);
    return {
      busy: !!queue,
      status: queue?.active ? "running" : queue ? "queued" : "idle",
      priority: queue?.active?.priority ?? queue?.waiting[0]?.priority,
      waiting: queue?.waiting.length ?? 0,
    };
  }

  waitForIdle(key: Key) {
    return this.queues.get(key)?.idle.promise ?? Promise.resolve();
  }

  // 先关掉补位逻辑，再由 Runtime 中断正在执行的 Agent。
  stop() {
    this.stopped = true;
    for (const [key, queue] of this.queues) {
      queue.waiting.length = 0;
      if (!queue.active) {
        this.queues.delete(key);
        queue.idle.resolve();
      }
    }
    return Promise.all(Array.from(this.queues.values(), queue => queue.idle.promise));
  }
}
