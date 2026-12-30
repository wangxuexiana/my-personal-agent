import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { labels, memoryKinds, scopedKind } from "../memory/memory-manager.ts";
import { combine, explicitChange, interestOnly } from "../memory/memory-consolidation.ts";
import type { SessionManager } from "../storage/session-manager.ts";
import type { LocalWrite } from "../storage/task-store.ts";
import { preferenceKey, scenes, temporaryPreference } from "../memory/preference-context.ts";
import { containsCredentials } from "../memory/credentials.ts";

const parameters = obj({
  scene: opt(oneOf(scenes, { description:"仅在偏好明确限定适用场景时填写。通用偏好省略。" })),
  importance: opt(int({ minimum: 1, maximum: 10, description: "初始重要性 1 到 10，普通内容 5，关键约束 8 到 10。" })),
  kind: opt(oneOf(memoryKinds, { description: "profile 个人资料、preference 通用偏好、semantic 本项目事实、episodic 本项目过去发生的事。" })),
  name: str({ description: "简短名称，不含空格。更新用原名，不同经历用不同名称。回答详略和形式统一用回答风格，场景单独填 scene。" }),
  value: str({ description: "从本次用户原话中连续摘取的个人信息或偏好，不改写，不包含“请记住”等引导词。" }),
});

// 工具执行时才取最近的用户消息，普通输入、排队消息和插话都走同一条路径。
export function createSaveMemoryTool(store: SessionManager, getMessages: () => AgentMessage[], write: LocalWrite, project: string, sessionId?: number) {
  return {
    name: "save_memory",
    label: "保存长期记忆",
    description: "仅按本人明确要求保存一项长期记忆，必须选择合适的 kind。项目内容只用 semantic 或 episodic。不要保存猜测、引用、临时要求、密码或密钥。",
    parameters, executionMode: "sequential",
    async execute(callId, args) {
      const rawName = args.name.trim();
      const value = args.value.trim();
      const user = getMessages().findLast(message => message.role === "user");
      const text = !user ? "" : typeof user.content === "string" ? user.content
        : user.content.filter(part => part.type === "text").map(part => part.text).join("");

      // 模型可能误调工具。再用用户原话做一次简单检查，不读取工具输出作为授权。
      if (containsCredentials(text) || containsCredentials(rawName) || containsCredentials(value)) {
        throw new Error("不能保存密码、验证码或密钥等凭据，请勿在聊天中提供。");
      }
      if (!rawName || /\s/.test(rawName) || !value || !text.includes(value)) {
        throw new Error("名称不能为空或包含空格，内容必须直接摘自本次用户原话。");
      }
      const kind = scopedKind(args.kind ?? "preference", text);
      if (kind==="preference" && temporaryPreference(text,value)) throw new Error("仅本次生效的要求不保存为长期偏好。");
      const name = kind === "preference" ? preferenceKey(rawName,text,args.scene) : rawName;
      if (kind === "profile" && interestOnly(name, text)) throw new Error("兴趣或打算不能用来认定职业变化，职业未修改。");
      return write(callId, "save_memory", { ...args, kind }, () => {
        const old = store.memory.list(project, kind).find(m => m.name === name);
        if (old && old.value !== value && !explicitChange(text, value)) {
          const merge = /补充|还会|还熟悉|也会|也熟悉|还掌握/.test(text);
          const id = store.propose(sessionId ?? store.currentId(), {
            name, value:merge ? combine(old.value, value) : value, kind, quote:text, importance:args.importance,
            action:merge ? "MERGE" : "CONFLICT", previous:old.value, revision:store.memory.revision(project, kind, name),
            reason:merge ? "用户补充了新内容" : "与已有记忆不同，尚未明确替换",
          });
          const pending = `原记忆未修改，请用户查看 /candidates 后用 /accept ${id} 或 /reject ${id} 处理。`;
          return { content:[{ type:"text", text:pending }], details:{ pending:true, name, value, kind } };
        }
        const standing = kind === "preference" && /以后|今后|往后|长期|始终|默认|每次|从现在起/.test(text);
        store.memory.save(project, kind, name, value, { importance: old?.importance ?? args.importance, standing,
          source:"用户原话", quote:value, reason:old ? "用户明确说明变化" : "用户要求记住" });
        return { content: [{ type: "text", text: `已保存${labels[kind]}：${name}：${value}` }], details: { name, value, kind, pending:false } };
      });
    },
  } satisfies AgentTool<typeof parameters>;
}
