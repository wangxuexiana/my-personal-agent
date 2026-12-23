import { lstat, mkdir, readFile, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { action, page } from "./action.ts";

export const pathArg = str({ minLength: 1, maxLength: 500, description: "工作目录内相对路径" });
export const offsetArg = opt(int({ minimum: 0 }));
export const defaultWorkspace = () => resolve(process.env.MY_AGENT_WORKSPACE || join(import.meta.dirname, "..", "workspace"));

// 只接受相对路径，逐层拒绝链接、Windows 设备名和备用数据流。
export async function localPath(root: string, path: string, create = false) {
  const parts = path.split(/[\\/]/);
  if (path !== "." && parts.some(s => !s || /[. ]$|[:*?"<>|\x00-\x1f]|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s)))
    throw new Error("请使用工作目录中的普通相对路径。");
  await mkdir(root, { recursive: true });
  if ((await lstat(root)).isSymbolicLink()) throw new Error("工作目录不能是链接。");
  let base = await realpath(root);
  if (path === ".") return base;
  for (const [i, part] of parts.entries()) {
    base = join(base, part);
    const last = i === parts.length - 1;
    const stat = await lstat(base).catch(e => {
      if (e.code !== "ENOENT" || !create) throw e;
    });
    if (!stat) {
      if (!last) await mkdir(base);
    } else if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink > 1))) {
      throw new Error("不能操作链接或特殊文件。");
    }
  }
  return base;
}

export async function loadFile(file: string, max: number) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > max) throw new Error("需要普通文件，大小上限 " + max / 1024 / 1024 + " MB。");
  return readFile(file);
}
async function textFile(file: string) {
  const bytes = await loadFile(file, 2 * 1024 * 1024);
  if (bytes.includes(0)) throw new Error("请提供 UTF-8 文本文件。");
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

async function runCommand(cwd: string, command: string, signal: AbortSignal) {
  if (/[\u0000\u202a-\u202e\u2066-\u2069]/.test(command)) throw new Error("命令包含不可见的控制符。");
  const win = process.platform === "win32";
  const shell = win ? join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "/bin/sh";
  const args = win ? ["-NoProfile", "-NonInteractive", "-Command",
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8; $ErrorActionPreference='Stop'; " + command +
    "\nif ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }"] : ["-c", command];
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(path|pathext|systemroot|windir|temp|tmp|home|userprofile|appdata|localappdata|programfiles|comspec|lang)$/i.test(k)));
  signal.throwIfAborted();
  return new Promise<string>((accept, reject) => {
    const child = execFile(shell, args, { cwd, env, windowsHide: true, maxBuffer: 128 * 1024 },
      (err, out, stderr) => {
        signal.removeEventListener("abort", stop);
        if (signal.aborted) return reject(signal.reason);
        const text = (out + (stderr ? "\n" + stderr : "")).trim();
        if (err) return reject(new Error("命令失败 " + err.code + " " + text.slice(0, 3000)));
        accept(text || "命令已完成，退出码 0。");
      });
    function stop() {
      if (win && child.pid) {
        const kill = spawn(join(process.env.SystemRoot!, "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"],
          { windowsHide: true, stdio: "ignore" });
        kill.once("error", () => child.kill());
      } else child.kill();
    }
    child.stdin?.end();
    signal.addEventListener("abort", stop, { once: true });
  });
}

export function workspaceTools(root: string) {
  return [
    action("list_workspace", "查看工作目录", "列出工作目录下一层，根目录写 .", obj({ path: pathArg }),
      async ({ path }) => (await readdir(await localPath(root, path), { withFileTypes: true }))
        .filter(x => !x.isSymbolicLink()).map(x => x.name + (x.isDirectory() ? "/" : ""))),
    action("read_file", "读取文本", "读取 UTF-8 文本，可用 nextOffset 继续。", obj({ path: pathArg, offset: offsetArg }),
      async ({ path, offset }) => page(await textFile(await localPath(root, path)), offset)),
    action("write_file", "新建文本", "新建 UTF-8 文件及父目录，不覆盖已有文件。", obj({ path: pathArg, content: str({ maxLength: 100000 }) }),
      async ({ path, content }, signal) => {
        await writeFile(await localPath(root, path, true), content, { flag: "wx", signal });
        return { created: path };
      }),
    action("edit_file", "修改文本", "精确替换唯一匹配的原文。", obj({ path: pathArg, oldText: str({ minLength: 1 }), newText: str() }),
      async ({ path, oldText, newText }, signal) => {
        const file = await localPath(root, path);
        const original = await textFile(file);
        const at = original.indexOf(oldText);
        if (at < 0 || at !== original.lastIndexOf(oldText)) throw new Error("原文不存在或匹配不唯一，请重新读取。");
        const tmp = join(dirname(file), randomUUID() + ".tmp");
        try {
          await writeFile(tmp, original.replace(oldText, () => newText), { flag: "wx", signal, mode: (await lstat(file)).mode });
          if (original !== await textFile(file)) throw new Error("文件已变化，未修改。");
          signal.throwIfAborted();
          await rename(tmp, file);
        } finally { await unlink(tmp).catch(() => {}); }
        return { updated: path };
      }),
    action("run_command", "运行本机命令", "在工作目录运行单次命令，Windows 为 PowerShell，其他为 sh。具备当前用户权限，禁止输入密钥。",
      obj({ command: str({ minLength: 1, maxLength: 4000 }) }), async ({ command }, signal) =>
        runCommand(await localPath(root, "."), command, signal), 30_000),
  ];
}
