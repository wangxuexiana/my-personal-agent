import { readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { obj, str } from "@earendil-works/pi-schema";

// 项目根目录固定在 tools 的上一级，和启动命令所在的目录无关。
const root = await realpath(join(import.meta.dirname, ".."));
const parameters = obj({
  path: str({ description: "相对项目根目录的路径，根目录写 .，子目录例如 tools" }),
});

async function projectDirectory(path: string) {
  if (!path.trim() || isAbsolute(path) || path.includes(":") || path.split(/[\\/]/).includes("..")) {
    throw new Error("请使用项目内的相对路径，不能包含 .. 路径段。");
  }

  // 链接看起来在项目内，实际可能指向外部。按真实位置判断能否读取。
  const directory = await realpath(join(root, path)).catch(() => {
    throw new Error("找不到该目录或没有访问权限。");
  });
  const fromRoot = relative(root, directory);
  if (isAbsolute(fromRoot) || fromRoot === ".." || fromRoot.startsWith(".." + sep)) {
    throw new Error("只能查看当前项目内的目录。");
  }
  return directory;
}

export const listFilesTool = {
  name: "list_files",
  label: "查看目录",
  description: "列出个人助手源码目录中的文件和文件夹名称，根目录固定，与当前记忆项目无关。只看一层，不读取文件内容。",
  parameters,

  async execute(_callId, { path }) {
    const directory = await projectDirectory(path);
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => {
      throw new Error("无法列出目录，请确认路径指向可读的文件夹。");
    });
    const names = entries.map(entry => entry.isDirectory() ? entry.name + "/" : entry.name);
    return {
      content: [{ type: "text", text: names.join("\n") || "空目录" }],
      details: { count: names.length },
    };
  },
} satisfies AgentTool<typeof parameters>;
