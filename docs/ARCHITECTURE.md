# Personal Agent 架构与扩展指南

[返回 README](../README.md) · [安装配置](INSTALL.md) · [工具权限](TOOLS.md) · [多来源学习](LEARNING.md)

项目采用模块化单体架构。桌面端和终端各自在本机创建运行时，共用同一套业务代码和默认 SQLite 数据库。后台学习可以在独立的 Node.js 进程中运行。不同进程各有内存状态，共享数据靠数据库完成。

## 一条对话的执行路径

下面以桌面对话为例。终端普通消息也进入同一套分发流程，斜杠命令由终端单独解析。

```mermaid
flowchart TD
  GUI["桌面页面"] --> HTTP["本机 HTTP 服务和鉴权"]
  HTTP --> UI["桌面操作与状态"]
  UI --> RT["运行时"]
  CLI["终端"] -->|普通消息| RT
  CLI -->|斜杠命令| CMD["命令路由和分组处理"]
  CMD --> RT
  RT --> Q["队列和恢复"]
  TIMER["定时计划扫描"] --> Q
  Q -->|成功领取| RUN["任务执行器"]
  RUN --> AGENT["Agent"]
  AGENT --> CTX["原文、摘要与相关记忆"]
  CTX --> MODEL["模型请求"]
  AGENT --> POLICY["工具权限检查"]
  POLICY --> TOOLS["本地工具和外部应用"]
  AGENT -->|消息结束| SESSION["会话事件处理"]
  SESSION --> DB[("本地 SQLite")]
  Q --> DB
  RUN --> DB
  SESSION -->|流式事件| UI
```

- [运行时](../src/app/runtime.ts) 负责组装服务、恢复队列、切换项目和退出清理。输入事件和配置定义在 [contracts.ts](../src/app/contracts.ts)。
- [会话工厂](../src/app/session-factory.ts) 读取摘要之后的历史，为指定会话创建助手并订阅事件。消息按创建时绑定的会话编号保存，即使界面已经切换也不会写到其他会话。
- [队列](../src/app/task-queue.ts) 管理待执行和待核实任务。[执行器](../src/app/task-runner.ts) 处理一次已领取的任务，安装本次工具审查、执行模型调用、记录结果并清理临时状态。
- [自动化服务](../src/app/automation.ts) 管理事件源、目录授权、长期指令、主动提醒和通知。项目切换时先停止原项目的监听，再按新项目配置恢复。
- [定时扫描](../src/app/schedule-loop.ts) 判断计划是否到期。到期任务与普通消息共用任务执行器。后台并发数和优先级由 [调度器](../src/tasks/task-scheduler.ts) 控制。

## 模块边界

| 变更 | 负责模块 | 要保持的约束 |
| --- | --- | --- |
| URL、鉴权、静态资源和推送连接 | [桌面 HTTP 服务](../src/desktop/server.ts) | 只监听本机。校验来源、请求头和访问令牌后才把操作交给控制器。 |
| 聊天、会话、审批和模型选择 | [桌面控制器](../src/desktop/controller.ts) | 校验会话编号、审查模式、设置版本和确认票据，避免过期页面执行操作。 |
| 模型协议与密钥 | [模型请求](../src/models/connection.ts)、[自定义接口](../src/models/custom.ts)、[Windows 密钥保护](../src/models/windows-credentials.ts) | 模型协议层只接收取密钥的函数。桌面设置保留加密值，不把明文密钥返回页面。 |
| 终端交互 | [命令路由](../src/cli/router.ts)、[命令分组](../src/cli/commands/) | 命令名不可重复。会修改会话状态的命令应声明空闲要求。审批仅接受本次编号。 |
| 数据学习 | [自动学习](../src/learning/automatic.ts)、[数据集](../src/learning/dataset.ts) | 由启动入口传入外部数据读取方法。单独控制聊天学习与综合回顾，核对账号、作者和设置版本。 |
| 存储和恢复 | [会话管理器](../src/storage/session-manager.ts)、[任务仓库](../src/storage/task-store.ts) | 使用同一 SQLite 连接协调需要一起生效的写入。保留原有数据库文件和表结构。 |

[架构测试](../tests/app/architecture.test.ts) 检查源码中的本地运行时导入、再导出和使用字符串路径的动态导入。测试禁止循环依赖、业务代码反向加载界面、模型层依赖上层模块。外部学习来源由 [后台进程入口](../src/learning/scheduled.ts) 和 [终端入口](../src/cli/main.ts) 接入。

## 关键数据与权限约束

### 任务领取和异常退出

先在数据库里领取任务，确认后再从待执行队列移除。领取抛错时保留记录，运行时退出时释放所有权。[恢复存储](../src/storage/task-recovery-store.ts) 检查进程是否已退出、消息检查点与工具回执，再由 [恢复决策](../src/tasks/recovery.ts) 判断能否继续。未确认的外部操作需要人工核实。上一次飞书监听期间留下的指令不会在重启时重新执行。

### 记忆和用户画像

一次请求会先根据当前问题与必要的上文生成检索词。[场景偏好](../src/memory/preference-context.ts) 用「【学习】回答风格」这样的名称区分场景，复用现有版本和向量缓存。无前缀的旧条目仍表示通用偏好。[混合检索](../src/memory/hybrid-retrieval.ts) 在当前 SQLite 连接里为本次候选构建临时 FTS5 索引，把关键词排名与本地 BGE-M3 的语义排名结合。最后由[预算管理器](../src/context/budget-manager.ts) 选出放得下的完整条目。桌面「本次使用」来自当前会话最近一次发起模型请求时的选择结果。

[近七天回顾](../src/memory/daily-memory.ts) 通过消息编号关联到本项目已处理的本人发言。[工作经验](../src/memory/experience.ts) 与长期候选共用提取请求，确认后按场景选取。回顾与经验只进入本机主聊天。[跨会话搜索](../src/tools/search-project-history.ts) 按需查同项目的其他普通聊天，不查询任务或机器人会话。

[记忆整理](../src/memory/maintenance.ts) 在本机按批次记录候选对、版本和决定。整理只自动归档满足条件的记录。可选的模型判断在事务外执行，限制每个自动批次最多三对。确认和撤销在 SQLite 事务里完成。删除记忆的变更记录时清除相应整理引用。

[桌面记忆操作](../src/desktop/memory.ts) 在开启学习时绑定当前项目的审核会话和[已保存的模型](../src/models/saved.ts)。独立进程按绑定读取模型和密钥，提取和比对使用同一个连接。切换聊天模型只改变对话。后台发起请求前和提交进度时核对设置版本，关闭学习或更改授权目标会中止旧任务。桌面通过 SQLite 的版本变化刷新状态。

[候选存储](../src/storage/candidate-store.ts) 管理待分析消息、证据和候选审核。确认前再次核对原记忆版本。候选变更、证据和对应的记忆写入在同一事务里完成。模型请求在数据库事务外执行。

[记忆管理](../src/memory/memory-manager.ts) 负责记忆范围、重要性、归档和版本变更。[偏好存储](../src/storage/preference-store.ts) 与 [向量缓存](../src/storage/memory-vectors.ts) 分别处理共享偏好和检索数据。项目记忆按项目隔离，保存向量时核对原文，避免异步编码覆盖新内容。桌面编辑和删除时同时校验项目、记忆版本和原值。确认后来源保存在变更记录，编辑保留原始依据。[记忆上下文](../src/context/memory-provider.ts) 每次请求重新选取已保存的画像与相关记忆，待确认候选不进入对话。

### 工具授权

[审查模式](../src/app/review-mode.ts) 只保存「逐项确认」或「自动审查」。完全访问限当前聊天会话。每次运行按 [工具策略](../src/agent/tool-policy.ts) 重新判断。新增前台工具时要检查飞书私聊、子助手和后台任务各自的授权范围。

[GitLab 工具](../src/integrations/gitlab/index.ts) 由 `projectTools` 根据当前项目的绑定创建，仅提供给本机前台对话。绑定版本改变后旧工具失效。聊天、桌面预览、终端和早报复用[工作简报](../src/integrations/gitlab/briefing.ts)。早报先写入本地通知，再在事务外查询，核对项目和绑定版本后追加到原通知。详见[配置和查询范围](GITLAB.md)。

## 如何扩展

1. **新增终端命令**　在对应的 `src/cli/commands/` 模块使用 `commands.on` 或 `commands.idle` 注册。新分组在 `src/cli/main.ts` 接入，帮助文案放入 `src/cli/help.ts`。多入口共用的逻辑放到应用或业务模块。
2. **新增模型厂商**　先看 [厂商预设](../src/models/providers.ts)。已有协议可以复用模型请求模块。新协议需要补充请求、推理参数、密钥目标地址和失败响应的测试。
3. **新增外部数据源**　在 `src/integrations/` 实现 [LearningSource](../src/learning/learner.ts)。核对账号、作者、稳定事件编号和分页游标。先用模拟数据验证去重、关停和账号切换，再接入明确授权的业务范围。
4. **修改数据库字段**　在负责该表的初始化模块补充旧库升级逻辑，并用临时数据库测试旧数据读取、失败回滚和重复启动。会话和记忆的初始化分别在 [session-schema.ts](../src/storage/session-schema.ts) 和 [memory-schema.ts](../src/storage/memory-schema.ts)。

## 本地验证

```powershell
npm.cmd run check
npm.cmd test
```

单独检查依赖边界可执行 `node --test tests/app/architecture.test.ts`。真实飞书、付费模型和已有私人数据库不属于默认测试环境。
