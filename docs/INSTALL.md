# 首次安装与配置（Windows）

从一台新电脑开始，完成第 1～4 步就可以聊天。第 5 步起按需选择。以下系统命令在 **PowerShell** 里运行，斜杠开头的命令在 **Personal Agent 的终端提示符** 下输入。

## 1. 准备环境

| 必需项 | 准备方式 |
| --- | --- |
| Git | 安装 [Git for Windows](https://git-scm.com/download/win)，用于下载和更新代码。 |
| Node.js | 安装 [Node.js](https://nodejs.org/zh-cn/download) 24 或以上版本，安装包包含 npm。本项目直接运行 TypeScript。 |
| 浏览器 | Windows 独立窗口使用 Edge 或 Chrome。 |
| GitHub 权限 | 这是私有仓库。请先确认登录后能在浏览器打开 [项目主页](https://github.com/wangxuexiana/my-personal-agent)。 |
| 聊天模型 | 到所选厂商的开发者平台创建 API Key，确认可用模型和计费方式。只检查界面时可以跳过。 |

安装软件后重新打开 PowerShell，逐条执行以下命令。

```powershell
git --version
node --version
npm.cmd --version
```

三个命令都应显示版本号。若 Node.js 低于 v24，请先升级再继续。

## 2. 下载项目并安装依赖

在准备存放代码的文件夹里打开 PowerShell。首次克隆时，如果弹出 GitHub 登录窗口，请选择有仓库权限的账号。

```powershell
git clone https://github.com/wangxuexiana/my-personal-agent.git
cd my-personal-agent
npm.cmd ci
```

已有代码时直接进入含有 `package.json` 的项目根目录，从 `npm.cmd ci` 开始。该命令按照锁文件安装依赖，会重建 `node_modules/`。安装成功后再启动，无需全局安装 TypeScript 或手动创建数据库。

## 3. 打开助手

```powershell
npm.cmd run gui
```

第一次启动会自动创建 `data/sessions.db`。窗口左侧应能看到「新建对话」和「记忆与画像」，右侧是聊天区。测试时保持终端打开。

以后可以直接双击根目录里的 **启动助手.cmd**。需要桌面入口时，右键该文件，选择「发送到 → 桌面快捷方式」。在快捷方式的「属性 → 更改图标」里选择本项目的 `gui\agent.ico`。

## 4. 配置模型并完成第一次对话

1. 点击输入框下方的 **选择厂商**。若已显示模型名称，点击名称后选择 **添加厂商**。
2. 选择厂商，粘贴对应的 API Key，在「使用模型」中挑选有权限的模型，点击 **保存并使用**。同一厂商的多个预设模型可以共用密钥。
3. 打开左侧 **设置 → 管理模型与密钥 → 测试连接**。测试发送一条简短的 `Reply OK` 请求，不带聊天记录，服务商可能计费。看到「连接成功」表示当前配置可用。
4. 点击 **新建对话**，发送“我周末会去上海”。收到回复后，在同一个对话中追问“我刚才说要去哪里？”。从左侧切换对话，再切回来，检查两条消息是否仍在。

推理强度按钮只在当前模型支持调整时出现。需要给新对话设置默认值时，先选好模型和强度，再打开「管理模型与密钥」，点击「将当前模型和强度设为默认」。已经是默认值时不会显示该按钮。

**到这里就能使用桌面聊天。** 如果只想使用这一功能，后续配置均可跳过。

## 5. 可选，用终端聊天或生成记忆候选

桌面界面中填写的密钥只供桌面聊天使用。终端对话、后台记忆分析和飞书机器人回复使用环境变量 `DEEPSEEK_API_KEY`。启动脚本不会自动读取 `.env`。

以下命令通过隐藏输入临时设置密钥。输入时不要加引号，按回车后启动助手。请在同一个 PowerShell 窗口继续运行后续命令。

```powershell
$secret = Read-Host "DeepSeek API Key" -AsSecureString
$env:DEEPSEEK_API_KEY = [System.Net.NetworkCredential]::new("", $secret).Password
Remove-Variable secret
npm.cmd start
```

密钥会传给当前终端启动的子进程。重新打开 PowerShell 或从桌面双击启动时不会继承这次临时设置。退出助手后可用 `Remove-Item Env:DEEPSEEK_API_KEY` 清除本窗口的变量。

> 设置该变量后，程序可以调用 DeepSeek 分析新发言、生成记忆候选，可能产生额外费用。请先确认相关内容可以交给模型处理。

| 在助手终端中输入 | 预期结果 |
| --- | --- |
| `/sessions` | 查看本地会话 |
| `/context` | 查看上下文用量和压缩阈值 |
| `/memories` | 查看已保存的记忆 |
| `/candidates` | 查看候选及依据，可用 `/accept 编号` 或 `/reject 编号` 处理 |
| `/exit` | 退出终端助手，回到 PowerShell |

## 6. 可选，接入飞书

### 安装与授权

项目通过本机的 [飞书官方 CLI](https://github.com/larksuite/cli/blob/main/README.zh.md) 访问个人数据。先退出终端助手，在 PowerShell 里安装。

```powershell
npx.cmd @larksuite/cli@latest install
```

安装后重新打开 PowerShell，回到项目根目录，执行 `lark-cli --version`。如已配置飞书，先用 `lark-cli auth status` 核实账号。首次使用时执行以下命令，按引导选择或创建飞书应用，完成用户登录。

```powershell
lark-cli config init
lark-cli auth login
lark-cli auth status
```

在 [飞书开放平台](https://open.feishu.cn/app) 核对应用权限、可用范围和发布状态。部分权限需要管理员审批。建议先只开需要的功能。

| 想做的事 | 配置和验证 |
| --- | --- |
| 查看主日历 | 授予日历和日程读取权限，运行 `npm.cmd run login:feishu` 申请对应用户授权，再运行 `npm.cmd run test:feishu:calendar`。 |
| 查看机器人信息 | 给应用启用机器人能力，运行 `npm.cmd run test:feishu`。 |
| 接收本人私聊 | 启用机器人私聊消息接收和发送权限，配置长连接事件 `im.message.receive_v1`，确认本人可使用机器人。 |
| 读取文档或历史消息 | 按具体用途申请相应用户权限。可读范围还受文档共享范围和会话成员身份限制。 |

上表的两条测试命令会访问真实飞书服务，仅读取信息，不调用聊天模型。桌面「设置」中显示「飞书工具已加载」只表示工具已注册，授权情况以实际查询结果为准。

### 让机器人回复本人消息

在当前 PowerShell 窗口按第 5 步设置 DeepSeek 密钥，把最后一行启动命令换成以下命令。

```powershell
npm.cmd run start:feishu
```

在助手终端输入 `/inbox on`，再向机器人私聊发送一条无敏感内容的测试消息。新消息会保存到独立会话，交给 DeepSeek 处理，并由机器人发出真实回复。输入 `/inbox off` 停止接收。仅使用桌面聊天无需开启此功能。

### 按需学习

在助手终端输入 `/learn` 查看状态。确认数据可交给付费模型后，输入 `/learn chats 7` 可分析本项目最近 7 天已保存的聊天和机器人私聊中的本人发言。通过 `/candidates` 审核结果。此命令不额外拉取云端历史。

批量读取云端历史、持续学习和每日综合回顾的范围各不相同。启用前请阅读 [多来源学习说明](../learning/README.md)。独立学习进程可以在关窗后继续运行，输入 `/learn off` 可停用。

## 7. 可选，调整本地目录和检索

| 环境变量 | 默认行为 |
| --- | --- |
| `MY_AGENT_DATA_DIR` | 在项目的 `data/` 保存会话、记忆和设置 |
| `MY_AGENT_WORKSPACE` | 文件工具默认操作项目的 `workspace/` |
| `MY_AGENT_GUI_PORT` | 在本机 `127.0.0.1:41731` 提供界面 |
| `BGE_M3_PATH` | 可指定本机 BGE-M3 的 GGUF 文件，详见 [本机检索配置](../embedding/README.md) |

例如，想把聊天数据放在当前用户的本地应用目录，可以在首次启动前设置以下变量。修改路径不会自动搬迁旧数据，之后应使用同一路径启动。

```powershell
$env:MY_AGENT_DATA_DIR = Join-Path $env:LOCALAPPDATA "PersonalAgent\data"
npm.cmd run gui
```

## 常见问题

| 现象 | 处理方法 |
| --- | --- |
| 克隆提示 Repository not found | 确认当前 GitHub 账号有私有仓库权限。使用 GitHub CLI 时可执行 `gh auth status` 核对账号。 |
| PowerShell 阻止运行 npm.ps1 | 使用上文的 `npm.cmd` 或 `npx.cmd`，无需修改系统执行策略。 |
| 双击后窗口没出现 | 在项目根目录运行 `npm.cmd run gui` 查看错误。检查 Edge 或 Chrome，也可以用 `npm.cmd run gui -- --serve` 并在本机浏览器打开终端打印的完整临时网址。请勿分享该地址。 |
| 端口已占用或仍显示旧版 | 先保存草稿并等任务结束，关闭旧窗口，等待约 20 秒后重开。其他程序占用了默认端口时，可先执行 `$env:MY_AGENT_GUI_PORT = "41732"` 再启动。 |
| API 返回 401、403 或 429 | 核对密钥、模型权限、地域、余额和请求频率。通义千问预设使用百炼北京地域的普通 API Key。 |
| 新电脑上没有原来的聊天和文件 | Git 只同步代码。请检查原电脑的数据和工作目录，恢复前先备份，避免覆盖已有数据。 |

## 更新已有安装

先保存草稿、结束任务并关闭助手。在根目录运行 `git status`，确认本地修改已妥善保存，再执行以下命令。

```powershell
git pull --ff-only
npm.cmd ci
npm.cmd run gui
```

需要检查开发环境时，可按 [README 的开发与验证部分](../README.md#开发与验证) 执行类型检查和桌面离线测试。
