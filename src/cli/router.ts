type Command = { input: string; cmd: string; name: string; args: string[] };
type Handler = (command: Command) => void | Promise<void>;

export function createCommandRouter(isBusy: () => boolean) {
  const handlers = new Map<string, { handler: Handler; idleOnly: boolean }>();
  function register(names: string, handler: Handler, idleOnly: boolean) {
    const keys = names.split(" ");
    const invalid = keys.find((key, i) => !key.startsWith("/") || handlers.has(key) || keys.indexOf(key) !== i);
    if (invalid !== undefined) throw new Error("无效或重复的命令：" + invalid);
    for (const key of keys) handlers.set(key, { handler, idleOnly });
  }

  return {
    on: (names: string, handler: Handler) => register(names, handler, false),
    idle: (names: string, handler: Handler) => register(names, handler, true),
    async run(input: string) {
      const [cmd, ...args] = input.trim().split(/\s+/);
      const entry = handlers.get(cmd);
      if (!entry) return console.log("未知命令。输入 /sessions 查看会话。");
      if (entry.idleOnly && isBusy()) return console.log("请等任务结束后再操作，或按 Ctrl+C 停止。");
      await entry.handler({ input, cmd, name: args[0], args });
    },
  };
}

export type Commands = Pick<ReturnType<typeof createCommandRouter>, "on" | "idle">;
