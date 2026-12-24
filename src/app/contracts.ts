import type { PolicyOptions } from "../agent/tool-policy.ts";
import type { ModelConnection } from "../models/connection.ts";
import type { Priority } from "../tasks/task-scheduler.ts";
import type { SessionManager } from "../storage/session-manager.ts";
import type { HeartbeatOptions } from "../automation/heartbeat.ts";
import type { FeishuListener } from "../integrations/feishu/inbox.ts";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import type { ContextProvider } from "../context/context-builder.ts";
import type { BudgetOptions } from "../context/budget-manager.ts";
import type { NotificationChannel } from "../notifications/index.ts";
import type { Integration } from "../integrations/index.ts";

// 输入事件决定消息送到哪个会话。输出事件仍然用 sessionId 区分去向。
export type RuntimeInput =
  | { type: "message.received"; source: "terminal"; sessionId?: number; content: string }
  | { type: "schedule.triggered"; source: "scheduler"; taskId: string; content: string; priority?: Priority }
  | { type: "file.created"; source: "file-watcher"; path: string };

export type RuntimeEvent =
  | { type: "heartbeat"; sessionId: number; project: string; text: string }
  | { type: "agent"; sessionId: number; event: AgentEvent }
  | { type: "schedule_result"; sessionId: number; scheduleId: number; name: string; text: string; ok: boolean }
  | { type: "subagent"; sessionId: number; line: string };

export type Emit = (event: RuntimeEvent) => void;

export type RuntimeOptions = PolicyOptions & {
  workspace?: string;
  integrations?: readonly Integration[];
  heartbeat?: HeartbeatOptions;
  notificationChannel?: NotificationChannel;
  feishuListener?: FeishuListener;
  contextProviders?: readonly ContextProvider[];
  contextBudget?: BudgetOptions;
  chatConnection?: (store: SessionManager, id: number) => ModelConnection;
  backgroundMemory?: boolean; connection?: ModelConnection; backgroundConcurrency?: number;
};
