import type { Runtime } from "../app/runtime.ts";
import { reviewLabels } from "../agent/tool-policy.ts";

export function showHelp(runtime: Runtime, workspace: string, feishu: boolean) {
  const { sessions } = runtime;
  console.log("工作目录", workspace, " · /tools 查看已加载的工具。工具结果随会话保存，并交给聊天模型。");
  console.log("工具审查", reviewLabels[runtime.reviewMode], " · /review ask|auto|full 切换模式。");
  console.log("/gitlab 查看项目绑定，/gitlab bind 仓库URL [分支] [飞书群ID] [主题]，/gitlab check 核对仓库，/gitlab brief 本地简报，/gitlab off 解绑。");
  if (feishu) console.log("[飞书] 可查机器人、消息、文档和日历，编辑文档或管理日程。确认前请核对目标和内容。");
  if (feishu) console.log("/calendar [on|check|off] 本项目日历监听，默认关闭。开启后在本机保存标题、时间和进度，变化可由 DeepSeek 判断。/calendar subscribe 或 unsubscribe 单独管理飞书端订阅。");
  if (feishu) console.log("/calendar context [on|off] 单独授权日程判断使用相关项目记忆、共享偏好和待办并提交给 DeepSeek，默认关闭。");
  if (feishu) console.log("/inbox [on|off|history] 飞书本人私聊，默认关闭。开启后新文本会保存到本项目独立会话、交给 DeepSeek 并以机器人身份回复。切换项目或退出时停止。");
  console.log("/notify 查看本项目通知设置，/notifications 查看最近发送记录。");
  if (feishu) console.log(`飞书通知${runtime.notifications.enabled() ? "已开启" : "已关闭"}。/notify feishu on|off 持久设置本项目高重要性或紧急日程私信。/notify feishu test 会给当前登录的本人实际发送一条测试消息。`);
  console.log(`个人助手 · 项目 ${runtime.current.project} · 会话 #${runtime.current.id} · 聊天保存在本机。当前会话、工具结果、相关记忆和技能会发送给 DeepSeek。`);
  console.log("/project [名称] 切换记忆项目，不改变文件工具的目录。/new 在当前项目新建会话。");
  console.log("/remember [profile|preference|semantic|episodic] 名称 内容，/forget [类型] 名称。省略类型表示共享偏好。");
  console.log("/skill 名称 [Markdown内容] 查看或保存本项目步骤，/forget skill 名称 删除。");
  console.log("/new  /sessions  /switch 编号  /delete 编号  /remember 名称 内容  /memories  /forget 名称  /exit");
  console.log("/context 查看上下文用量和压缩阈值，/compact 手动压缩，/summary 看摘要，/search 关键词 查本会话原文。");
  console.log("也可以直接说“请记住，以后讲代码多举例”。已保存的偏好会跨会话共享。");
  console.log("/pin [类型] 名称 设为常驻，/unpin 取消，/importance [类型] 名称 1到10 调整分数。");
  console.log("/archive [类型] 名称 归档，/archives 查看归档，/restore [类型] 名称 重新激活。");
  console.log("/recall 问题 预览评分，/recall --history 问题 同时查归档。");
  console.log("每 10 条用户消息或空闲 5 分钟，后台会请 DeepSeek 分析新发言，必要时对照相关旧记忆。");
  console.log("/candidates 查看本会话候选和依据，/accept 编号 接受，/reject 编号 放弃。");
  console.log("/learn chats 30 统一学习本项目终端和飞书机器人私聊，原始会话分开。执行时会将符合条件的本人消息及相关记忆提交给 DeepSeek。/learn 查看范围和定时设置。");
  console.log("/memory-history [名称] 查看记忆变更，/rollback 变更编号 恢复到该次修改前的内容。");
  console.log("忙时普通消息排队，/steer 内容 用于插话，Ctrl+C 停止当前任务并继续队列。");
  console.log("/agents 查看子任务，/agents 编号 查看结果，/send 编号 内容 追加要求，/cancel 编号 取消。退出程序后子任务列表清空。");
  console.log("/trigger 任务名 内容 手动派活，/trigger --low 任务名 内容 模拟低优先级定时任务，/file 路径 模拟文件通知（只发送路径）。");
  console.log("/tasks [会话编号] 查看后台队列或最近结果，/runs [执行编号] 查看执行记录。未开始的任务重启后继续排队。");
  console.log("/todos [执行编号] 查看任务清单，默认查看当前会话正在执行或最近一次的任务。");
  console.log("/recover 执行编号 续接时只可读取信息和更新本次清单。缺少工具结果时，先用 /recover 执行编号 --result 调用编号 已核实的结果 补录。");
  for (const task of sessions.tasks.interrupted()) {
    console.log(`[需核实] /runs ${task.id} · 会话 #${task.session_id} · ${task.error}`);
  }
  console.log("直接说“每天早上八点提醒我喝水”。/schedules 查看计划，/pause 编号 暂停，/resume 编号 恢复。程序运行时每 10 秒检查一次。");
  console.log("/heartbeat [on|off|check] 查看、开启、关闭或检查主动提醒。/event 事件编号 内容 模拟事件。符合条件的线索和跟进时的近期发言会交给 DeepSeek 判断。");
  console.log("/watch 文件夹路径 监听本层新增文件，默认只发送文件名。/watch 查看，/watch off 停止。切换项目或退出会自动停止。");
  console.log("/autonomy [0|1|2|3 编号] 关闭主动判断、仅提醒、授权调查、执行长期指令。L2 和 L3 允许向 DeepSeek 提交新增 PDF 首页或 TXT、MD 开头最多 1200 个字符，以及相关项目事实和待办。");
  console.log('/rule add "论文目录" "笔记目录" 研究主题 创建暂停的指令。/rules 查看，/rule on|off|delete 编号 启用、暂停或删除，/rule runs 查看记录。启用后会自动新建笔记，重启后继续监听。');
  if (runtime.autonomy.level === 3) console.log("已恢复 L3 论文整理，正在监听：" + runtime.autonomy.directory);
}
