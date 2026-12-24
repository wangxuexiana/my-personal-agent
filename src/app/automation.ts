import { toolPolicies } from "../agent/tool-policy.ts";
import type { TaskScheduler } from "../tasks/task-scheduler.ts";
import type { SessionManager } from "../storage/session-manager.ts";
import { createHeartbeat } from "../automation/heartbeat.ts";
import { createNotificationManager } from "../notifications/manager.ts";
import { createEventSources, type EventSource } from "../automation/sources/index.ts";
import { grantFolder } from "../automation/investigation.ts";
import { fileWatcher } from "../automation/sources/file-watcher.ts";
import { checkFolders, type PaperRule } from "../automation/standing-instructions.ts";
import type { Emit, RuntimeOptions } from "./contracts.ts";
import type { Session } from "./session-factory.ts";

// 文件授权绑定当前项目。切换前撤销授权和监听，切换后仅恢复用户已明确启用的规则。
export function createAutomation(sessions: SessionManager, scheduler: TaskScheduler,
  options: Pick<RuntimeOptions, "heartbeat" | "notificationChannel" | "policies">,
  current: () => Pick<Session, "id" | "project" | "running">, emit: Emit,
  requireOpen: () => void, stopping: () => boolean) {
  let folder: ReturnType<typeof grantFolder> | undefined;
  const rules = sessions.instructions;
  let activeRule: PaperRule | undefined;
  function instruction() {
    return activeRule && rules.active(activeRule) ? activeRule : undefined;
  }
  function pauseRule() {
    const rule = rules.list(current().project).find(r => r.enabled);
    if (rule) rules.pause(current().project, rule.id);
    activeRule = undefined;
  }
  function readGrant() {
    if (activeRule) {
      if (!instruction()) return;
      try { checkFolders(activeRule); }
      catch { return; }
    }
    return folder;
  }
  const service = createHeartbeat(sessions, scheduler,
    () => ({ id: current().id, project: current().project, busy: !!current().running }),
    item => {
      emit({ type: "heartbeat", sessionId: item.session_id, project: item.project, text: item.message! });
      notifications.check();
    },
    options.heartbeat, readGrant, instruction);
  const notifications = createNotificationManager(sessions.heartbeat.notifications, options.notificationChannel,
    () => current().project, () => !stopping() && !current().running && !!sessions.heartbeat.settings().enabled
      && !service.quietUntil(Date.now()));
  const heartbeat = {
    ...service,
    enable(enabled: boolean) {
      if (!enabled) {
        notifications.pause();
        pauseRule();
        folder = undefined;
      }
      service.enable(enabled);
      if (enabled) notifications.check();
    },
  };
  const sources = createEventSources(event => {
    if (stopping() || !sessions.heartbeat.settings().enabled) return false;
    if (event.source === "file-watcher" && activeRule && !readGrant()) {
      sources.stop("file-watcher");
      console.error("[长期指令] 授权或目录已变化，已停止监听。请检查 /rules。");
      return;
    }
    const key = "source:" + JSON.stringify([event.source, event.type, event.id]);
    const ref = event.source === "file-watcher" && event.type === "file.created" && event.fileName
      ? readGrant()?.capture(event.fileName) : undefined;
    heartbeat.signal(key, event.content, event.timestamp, ref, event.source === "feishu:calendar" ? event.calendar : undefined);
  }, name => {
    if (name === "feishu:calendar") heartbeat.setCalendarContext(false);
    if (name === "file-watcher") {
      folder = undefined;
      activeRule = undefined;
    }
  });
  function requireRead() {
    if ((options.policies?.list_files ?? toolPolicies.list_files) !== "allow" ||
        (options.policies?.read_file ?? "allow") !== "allow") throw new Error("当前文件访问策略不允许自主调查。");
  }

  // 只有终端用户可启用长期指令。每次重新监听都生成新授权，不补读原有文件。
  function startRule(rule: PaperRule) {
    requireOpen();
    requireRead();
    if ((options.policies?.write_file ?? "allow") !== "allow") throw new Error("当前文件策略禁止自动创建笔记。");
    if (!options.heartbeat?.decide) throw new Error("请配置心跳模型后再开启 L3。");
    const existing = rules.list(current().project).find(r => r.enabled);
    if (existing && existing.id !== rule.id) throw new Error("请先暂停当前项目正在运行的长期指令。");
    if (instruction()?.id === rule.id) return;
    checkFolders(rule);
    const watcher = sources.list().find(s => s.name === "file-watcher");
    if (watcher && watcher.description !== rule.input) throw new Error("请先用 /watch off 停止原目录的监听。");
    const grant = grantFolder(rule.input);
    if (watcher) sources.stop("file-watcher");
    sources.start(fileWatcher(rule.input));
    try {
      activeRule = rule.enabled ? rule : rules.enable(rule);
      folder = grant;
      heartbeat.enable(true);
    } catch (error) {
      sources.stop("file-watcher");
      throw error;
    }
  }
  function restoreRule() {
    if (!options.heartbeat?.decide || !sessions.heartbeat.settings().enabled) return;
    const rule = rules.list(current().project).find(r => r.enabled);
    if (!rule) return;
    try { startRule(rule); }
    catch (error) { console.error("[长期指令] 恢复失败，请检查 /rules。", error); }
  }
  const instructions = {
    list: () => rules.list(current().project),
    runs: () => rules.runs(current().project),
    create(input: string, output: string, topic: string, limit = 5) {
      requireOpen();
      return rules.create(current().project, input, output, topic, limit);
    },
    manage(id: number, action: "on" | "off" | "delete") {
      requireOpen();
      const rule = rules.list(current().project).find(r => r.id === id);
      if (!rule) throw new Error("当前项目没有这条长期指令。");
      if (action === "on") return startRule(rule);
      if (action === "delete") rules.remove(current().project, id);
      else rules.pause(current().project, id);
      if (activeRule?.id === id) sources.stop("file-watcher");
    },
  };
  const autonomy = {
    get level() { return !sessions.heartbeat.settings().enabled ? 0 : !readGrant() ? 1 : activeRule ? 3 : 2; },
    get directory() { return readGrant()?.root; },
    set(level: number, id?: number) {
      requireOpen();
      if (level === 3) {
        const list = instructions.list();
        const rule = id === undefined && list.length === 1 ? list[0] : list.find(r => r.id === id);
        if (!rule) throw new Error("L2 以上需要指定长期指令，请先查看 /rules，再用 /autonomy 3 编号。");
        return startRule(rule);
      }
      if (level === 2) {
        const dir = sources.list().find(s => s.name === "file-watcher")?.description;
        if (!dir) throw new Error("请先用 /watch 指定要授权的文件夹。");
        requireRead();
        if (activeRule) {
          pauseRule();
          folder = undefined;
        }
        folder ??= grantFolder(dir);
      } else if (level === 0 || level === 1) {
        if (level === 1) pauseRule();
        folder = undefined;
      } else throw new Error("当前只开放 L0 到 L3。");
      heartbeat.enable(level !== 0);
    },
  };
  return {
    heartbeat, notifications, instructions, autonomy, restoreRule,
    leaveProject() {
      notifications.pause();
      heartbeat.setCalendarContext(false);
      sources.stopAll();
    },
    stopSources: sources.stopAll,
    sources: {
      start(source: EventSource) { requireOpen(); sources.start(source); },
      stop(name: string) {
        if (name === "file-watcher" && activeRule) pauseRule();
        return sources.stop(name);
      },
      list: sources.list,
    },
  };
}
