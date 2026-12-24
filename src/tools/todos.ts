import type { AgentTool } from "@earendil-works/pi-agent-core";
import { arr, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { todoStates, type TaskStore, type Todo } from "../storage/task-store.ts";

const update = obj({
  todos: arr(obj({
    content: str({ description: "一个具体步骤", minLength: 1 }),
    status: oneOf(todoStates),
    result: opt(str({ description: "简短的实际结果，或受阻原因" })),
  }), { minItems: 1 }),
});

export function formatTodos(id: number, todos: Todo[]) {
  const labels = { pending: "待办", in_progress: "进行中", completed: "已完成", blocked: "受阻" };
  const lines = todos.map((t, i) => `${i + 1}. [${labels[t.status]}] ${t.content}${t.result ? " · " + t.result : ""}`);
  return `[任务清单 #${id}]\n${lines.join("\n") || "本次执行还没有清单。"}`;
}

export function createTodoTools(store: TaskStore, getTaskId: () => number | undefined) {
  // 模型只能给出步骤，执行编号始终由 Runtime 提供。
  function currentId() {
    const id = getTaskId();
    if (id === undefined) throw new Error("当前没有正在执行的任务。");
    return id;
  }
  function reply(id: number, todos: Todo[]) {
    return { content: [{ type: "text" as const, text: formatTodos(id, todos) }], details: {} };
  }
  return [
    {
      name: "update_todos", label: "更新任务清单", parameters: update, executionMode: "sequential",
      description: "创建或替换本次执行的清单。按顺序提交全部步骤，保留已完成项和结果。受阻时标 blocked 并写明原因。",
      async execute(_callId, { todos }) {
        const id = currentId();
        return reply(id, store.updateTodos(id, todos));
      },
    } satisfies AgentTool<typeof update>,
    {
      name: "get_todos", label: "查看任务清单", parameters: obj({}), executionMode: "sequential",
      description: "查看本次执行的最新清单和结果。",
      async execute() {
        const id = currentId();
        return reply(id, store.getTodos(id));
      },
    } satisfies AgentTool,
  ];
}
