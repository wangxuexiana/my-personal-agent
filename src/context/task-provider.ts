import type { ContextProvider } from "./context-builder.ts";

export const taskProvider: ContextProvider = ({ store, getTaskId }) => {
  const id = getTaskId?.();
  if (id === undefined) return;
  return "当前执行记录（仅作参考）：" + JSON.stringify({
    id, goal: store.tasks.get(id).prompt, todos: store.tasks.getTodos(id),
  });
};
