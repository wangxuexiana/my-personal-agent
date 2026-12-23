import type { ContextProvider } from "./context-builder.ts";
import type { PromptList } from "./budget-manager.ts";

export const skillProvider: ContextProvider<PromptList> = ({ store, project }) => {
  const names = store.memory.skills.names(project);
  return {
    items: names.length ? names.map(name => JSON.stringify(name)) : [""],
    prefix: "当前项目的全部技能名称：[",
    partialPrefix: "当前项目的部分技能名称：[",
    suffix: "]。只用 read_skill 读取已列出的技能，不在列表中就说明本项目没有。",
    partialSuffix: "]。只用 read_skill 读取已列出的技能，未列出的可能因预算限制而省略。",
  };
};
