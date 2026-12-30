# 本机 BGE-M3 检索

这项配置用于按语义找回相关记忆，基础聊天可以跳过。首次检索时，Node 启动 Python，服务只监听本机随机端口。向量计算在本机完成，选入对话的记忆仍会发送给当前聊天模型。桌面后台学习使用开启学习时选定的模型，详见[学习设置](../docs/LEARNING.md)。

先安装 [uv](https://docs.astral.sh/uv/getting-started/installation/)，在项目根目录运行以下 PowerShell 命令，创建 Python 3.11 环境并安装 CPU 版 llama-cpp-python。

```powershell
uv venv --python 3.11 .venv
uv pip install --python .venv\Scripts\python.exe -r embedding\requirements.txt
```

模型权重需要自行准备。已安装 [Ollama](https://ollama.com/) 且使用 Windows 默认模型目录时，可在同一个 PowerShell 窗口运行以下命令。

```powershell
ollama pull bge-m3
$env:OLLAMA_MODELS = Join-Path $HOME ".ollama\models"
npm.cmd start
```

使用其他目录时，请把 `OLLAMA_MODELS` 指向包含 `manifests` 和 `blobs` 的目录。项目未指定该变量时默认查找 `D:\models`。已有 BGE-M3 GGUF 文件也可以直接设置 `BGE_M3_PATH` 为文件的完整路径，优先于 Ollama 目录。变更后重启 Agent。首次编码会把按需记忆的向量保存到当前会话数据库。查询文本的向量不入库。

用 `/memories` 查看分层，用 `/pin 名称` 和 `/unpin 名称` 修改。用 `/recall 问题` 查看当前会话下的选择和得分，这条命令不会作为聊天消息保存。聊天时若向量服务不可用，仍可使用 SQLite 关键词检索。个人画像和偏好跨项目共享，项目事实和经历按项目区分。

运行 `npm.cmd run eval:memory` 可以用合成数据验证混合检索。该命令要求本机向量服务正常运行，报告保存在 `evals/memory/results/`。
