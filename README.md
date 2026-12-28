<p align="center"><img src="gui/mark.svg" width="80" alt="Personal Agent 六瓣苹果图标"></p>

# Personal Agent

一个在 Windows 上运行的个人 AI 助手。你可以在独立窗口里切换对话和模型，找回聊过的内容，让助手处理文件、管理待办，也可以按需接入飞书。

**[第一次安装与配置](docs/INSTALL.md)** · [项目结构](#项目结构) · [架构与扩展](docs/ARCHITECTURE.md) · [工具和权限](docs/TOOLS.md) · [记忆与多来源学习](docs/LEARNING.md) · [本机语义检索](embedding/README.md)

## 快速开始

准备好 Git、Node.js 24 或更高版本，以及 Edge 或 Chrome。公开仓库可直接克隆，在 PowerShell 中执行以下命令。

```powershell
git clone https://github.com/wangxuexiana/my-personal-agent.git
cd my-personal-agent
npm.cmd ci
npm.cmd run gui
```

点左侧 **切换模型**，选厂商和模型，填入 API Key 并点 **保存并使用**。之后点击输入框下方的模型名即可切换，无需重复填密钥。下次直接双击项目里的 **启动助手.cmd**。只使用桌面对话时，可跳过 Python、飞书和后台学习配置。

> 聊天记录默认保存在本机。使用云端模型时，提问、相关上下文、记忆和工具结果会发送给对应厂商，可能产生费用。请勿分享带登录凭据的本机临时网址。

## 可以做什么

| 场景 | 试一试 |
| --- | --- |
| 切换对话 | 新建一个对话讨论出行，再从左侧回到原来的工作对话。不同对话可以使用不同模型和推理强度。 |
| 连续追问 | 在同一对话里先说“我周末去上海”，再问“刚才说的是哪个城市？”长对话会逐步摘要，原文保留在本地。 |
| 管理记忆 | 在「记忆与画像」里开启学习，核对 Agent 和飞书的来源，确认、修改或删除记忆。新对话会参考已确认的画像和相关偏好。 |
| 处理文件 | 把文件放到 `workspace/`，再说“列出工作目录中的文件，先不要修改”。支持常见办公文档、网页和命令工具。 |
| 接入飞书 | 授权后查询日历、消息或文档。机器人私聊与本地对话分别保存，可共同提取记忆候选。 |
| 安排任务 | 管理待办、定时任务和子任务。工具调用的确认方式可在输入框下方调整。 |

桌面端预设 DeepSeek、通义千问、Kimi、智谱 GLM、MiniMax、OpenAI、Claude 和 Gemini，也支持自定义接口。具体模型以服务商为该密钥开通的权限为准。

## 项目结构

桌面端和终端共用同一个助手。界面代码负责接收输入和显示结果，`src/app/` 负责协调一次对话，记忆、工具、任务和外部服务分别由对应模块处理。

```text
my-personal-agent/
├── src/                         TypeScript 源码
│   ├── desktop/                 桌面入口、HTTP 鉴权、会话和记忆界面操作
│   ├── cli/                     终端入口、命令路由和消息输出
│   │   └── commands/            按会话、上下文、任务、学习等功能分组的命令
│   ├── app/                     应用服务与生命周期
│   │   ├── runtime.ts           启动、切换会话和关闭
│   │   ├── session-factory.ts   恢复历史、创建助手和保存消息
│   │   ├── task-queue.ts        派发、排队和中断恢复
│   │   ├── task-runner.ts       执行任务、检查工具权限和记录结果
│   │   ├── schedule-loop.ts     扫描到期计划
│   │   ├── automation.ts        监听、主动提醒和目录授权
│   │   ├── review-mode.ts       工具审查模式的保存与重置
│   │   ├── chat-tools.ts        注册前台扩展工具
│   │   └── contracts.ts         输入、事件和运行选项类型
│   ├── agent/                   Pi Agent、子助手和工具审查策略
│   ├── models/                  厂商预设、已保存的模型、密钥保护和模型请求
│   ├── context/                 历史消息、上下文预算和长对话摘要
│   ├── memory/                  长期记忆、候选分析、合并和检索
│   ├── learning/                多来源学习、定时分析和后台进程
│   ├── tasks/                   任务调度、定时计划和中断恢复
│   ├── automation/              文件与日历事件、后台判断和长期指令
│   ├── tools/                   文件、文档、网页、浏览器和 MCP 工具
│   ├── integrations/            外部应用接入，飞书实现在 feishu/
│   ├── notifications/           通知发送与飞书渠道
│   ├── storage/                 SQLite 会话、任务、学习进度等数据存取
│   └── paths.ts                 统一定位项目、数据和工作目录
├── gui/                         窗口使用的 HTML、CSS、JavaScript 和图标
├── embedding/                   可选的 Python 本地向量服务
├── tests/                       按功能分组的测试
├── docs/                        安装、工具、学习和产品设计文档
├── examples/mcp/                MCP 示例服务与客户端
├── data/                        本机数据库和配置，运行时创建，Git 忽略
├── workspace/                   助手处理的工作文件，Git 忽略
├── mcp.example.json             MCP 配置示例
├── package.json                 启动命令、测试脚本和依赖
├── package-lock.json            锁定依赖版本
├── tsconfig.json                TypeScript 类型检查配置
└── 启动助手.cmd                  Windows 双击启动入口
```

### 一条消息怎么变成回复

1. **接收消息**　[桌面操作](src/desktop/controller.ts) 和 [终端入口](src/cli/main.ts) 把输入交给同一个 [运行时](src/app/runtime.ts)。[任务队列](src/app/task-queue.ts) 确定执行次序，随后由 [任务执行器](src/app/task-runner.ts) 调用助手。
2. **准备上下文**　[Agent](src/agent/agent.ts) 在请求模型前调用 [上下文构建器](src/context/context-builder.ts)，组合最近的原文、历史摘要和相关记忆。内容过长时由 [压缩模块](src/context/compaction.ts) 生成摘要。
3. **调用工具**　模型需要工具时，按 [工具审查策略](src/agent/tool-policy.ts) 执行或等待确认。前台扩展工具在 [chat-tools.ts](src/app/chat-tools.ts) 注册，子助手和后台任务有各自的权限范围。
4. **显示与保存**　桌面端逐段显示回复。每条消息结束时，运行时调用 [会话管理器](src/storage/session-manager.ts) 保存原文，后续切换会话时可以恢复。

### 想改一个功能，从哪里开始

| 需求 | 先看这里 | 对应测试 |
| --- | --- | --- |
| 新增终端命令 | [命令路由](src/cli/router.ts) 和 [分组命令](src/cli/commands/) | [命令与审批](tests/cli/router.test.ts) |
| 增加模型厂商 | [模型预设](src/models/providers.ts) 和 [模型选择界面](gui/models.js) | [桌面模型](tests/desktop/gui-models.test.ts) |
| 排查连续追问丢失上下文 | [历史消息](src/context/history-provider.ts) 和 [上下文预算](src/context/budget-manager.ts) | [对话历史](tests/context/conversation-history.test.ts) |
| 新增文件或网页工具 | [工具实现](src/tools/)、[工具注册](src/app/chat-tools.ts) 和 [审查策略](src/agent/tool-policy.ts) | [工作工具](tests/tools/work-tools.test.ts) |
| 管理画像和自动学习 | [记忆界面](gui/memory.js)、[桌面记忆操作](src/desktop/memory.ts) 和 [模型读取](src/models/saved.ts) | [桌面学习](tests/desktop/gui-memory.test.ts) |
| 接入新的学习来源 | [学习接口](src/learning/learner.ts) 和 [飞书示例](src/integrations/feishu/learning.ts) | [多来源学习](tests/learning/learning.test.ts) |
| 排查异常退出后的恢复 | [任务恢复存储](src/storage/task-recovery-store.ts) 和 [恢复决策](src/tasks/recovery.ts) | [中断恢复](tests/tasks/recovery.test.ts) |

[架构与扩展指南](docs/ARCHITECTURE.md) 包含消息调用图、模块依赖规则、事务边界和新增功能的接入步骤。

## 数据与权限

- **本地数据** 默认保存在 `data/sessions.db`，包含会话、记忆和设置。Windows 使用当前登录账户加密保存桌面模型密钥。换电脑后请重新配置密钥。
- **工具审查** 默认使用「自动审查」。可切换到「逐项确认」。仅在信任当前任务时使用「完全访问」，命令可以使用你的系统权限。详见 [工具使用指南](docs/TOOLS.md)。
- **后台学习** 在「记忆与画像」点「开启学习」，使用开启时选定的模型分析本项目近 30 天本机聊天和已保存的飞书机器人私聊中的本人发言。读取飞书云端私聊需要另外勾选。模型会收到筛选后的发言和比对所需的记忆，可能收费。每 30 分钟检查一次，关窗后继续。点「关闭学习」或在终端输入 `/learn off` 停止独立进程。详见[学习范围与费用](docs/LEARNING.md)。
- **备份** Git 忽略 `data/`、`workspace/`、本机密钥配置及安装依赖。克隆仓库会得到一份空白助手。备份个人数据前请先停用独立学习并关闭助手，单独安全保存数据目录及工作文件。

## 开发与验证

在项目根目录运行类型检查和完整测试。默认测试使用模拟模型，不需要真实飞书授权或付费模型密钥。

```powershell
npm.cmd run check
npm.cmd test
```

只验证桌面端时，运行 `node --test "tests/desktop/*.test.ts"`。单独运行真实飞书测试前，请先查看 [安装指南](docs/INSTALL.md) 中的授权和数据范围。

设计记录见 [产品说明](docs/PRODUCT.md) 和 [桌面设计](docs/DESIGN.md)。
