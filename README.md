<p align="center"><img src="gui/mark.svg" width="80" alt="Personal Agent 六瓣苹果图标"></p>

# Personal Agent

一个在 Windows 上运行的个人 AI 助手。你可以在独立窗口里切换对话和模型，找回聊过的内容，让助手处理文件、管理待办，也可以按需接入飞书。

**[第一次安装与配置](docs/INSTALL.md)** · [工具和权限](TOOLS.md) · [记忆与多来源学习](learning/README.md) · [本机语义检索](embedding/README.md)

## 快速开始

准备好 Git、Node.js 24 或更高版本、Edge 或 Chrome，以及有权访问本仓库的 GitHub 账号。在 PowerShell 中执行以下命令。

```powershell
git clone https://github.com/wangxuexiana/my-personal-agent.git
cd my-personal-agent
npm.cmd ci
npm.cmd run gui
```

在输入框下方点 **选择厂商**，填入对应的 API Key，选好模型后点 **保存并使用**。下次直接双击项目里的 **启动助手.cmd**。只使用桌面对话时，可跳过 Python、飞书和后台学习配置。

> 聊天记录默认保存在本机。使用云端模型时，提问、相关上下文、记忆和工具结果会发送给对应厂商，可能产生费用。请勿分享带登录凭据的本机临时网址。

## 可以做什么

| 场景 | 试一试 |
| --- | --- |
| 切换对话 | 新建一个对话讨论出行，再从左侧回到原来的工作对话。不同对话可以使用不同模型和推理强度。 |
| 连续追问 | 在同一对话里先说“我周末去上海”，再问“刚才说的是哪个城市？”长对话会逐步摘要，原文保留在本地。 |
| 管理记忆 | 说“请记住，我喜欢先看结论再看细节”。在「记忆与画像」里查看已保存的内容和待审核候选。 |
| 处理文件 | 把文件放到 `workspace/`，再说“列出工作目录中的文件，先不要修改”。支持常见办公文档、网页和命令工具。 |
| 接入飞书 | 授权后查询日历、消息或文档。机器人私聊与本地对话分别保存，可共同提取记忆候选。 |
| 安排任务 | 管理待办、定时任务和子任务。工具调用的确认方式可在输入框下方调整。 |

桌面端预设 DeepSeek、通义千问、Kimi、智谱 GLM、MiniMax、OpenAI、Claude 和 Gemini，也支持自定义接口。具体模型以服务商为该密钥开通的权限为准。

## 数据与权限

- **本地数据** 默认保存在 `data/sessions.db`，包含会话、记忆和设置。Windows 使用当前登录账户加密保存桌面模型密钥。换电脑后请重新配置密钥。
- **工具审查** 默认使用「自动审查」。可切换到「逐项确认」。仅在信任当前任务时使用「完全访问」，命令可以使用你的系统权限。详见 [工具使用指南](TOOLS.md)。
- **后台学习** 桌面模型选择只控制桌面对话。终端聊天和后台分析使用 `DEEPSEEK_API_KEY`。独立学习启用后，关闭窗口仍可继续运行。可在助手终端输入 `/learn` 检查，输入 `/learn off` 停止。
- **备份** Git 忽略 `data/`、`workspace/`、本机密钥配置及安装依赖。克隆仓库会得到一份空白助手。备份个人数据前请先停用独立学习并关闭助手，单独安全保存数据目录及工作文件。

## 开发与验证

在项目根目录运行以下命令。桌面测试使用临时数据库和模拟模型，无需真实密钥。

```powershell
npm.cmd run check
node --test gui.test.ts gui-models.test.ts
```

| 位置 | 用途 |
| --- | --- |
| [gui.ts](gui.ts) 和 [gui/](gui/) | 桌面启动、界面、本机服务与模型设置 |
| [main.ts](main.ts)、[runtime.ts](runtime.ts) 和 [agent.ts](agent.ts) | 终端入口、运行时和模型调用 |
| [session-manager.ts](session-manager.ts) 和 [context/](context/) | SQLite 会话存储与上下文组装 |
| [learning/](learning/) 和 [embedding/](embedding/) | 记忆候选、多来源分析和可选的本地向量检索 |
| [tools/](tools/) 和 [integrations/feishu/](integrations/feishu/) | 文件、网页、MCP 工具与飞书接入 |

设计记录见 [PRODUCT.md](PRODUCT.md) 和 [DESIGN.md](DESIGN.md)。安装问题请看 [首次安装指南](docs/INSTALL.md)。
