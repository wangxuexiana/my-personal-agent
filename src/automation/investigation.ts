import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, type BigIntStats } from "node:fs";
import { dirname, join } from "node:path";

function identityOf(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.mtimeNs, stat.size].join(":");
}

// 每次授权生成新编号。数据库中的文件记录本身没有读取权限。
export function grantFolder(dir: string) {
  const root = realpathSync(dir);
  const token = randomUUID();
  // 系统的文件变化通知可能晚于授权到达，不能把原有文件算成本次新增。
  const existing = new Set(readdirSync(root));

  function capture(name: string) {
    if (!name || /[\\/:\x00-\x1f]/.test(name) || !/\.(md|txt|pdf)$/i.test(name)) return;
    if (existing.has(name)) return;
    const path = join(root, name);
    try {
      const stat = lstatSync(path, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || dirname(realpathSync(path)) !== root) return;
      if (stat.size > 10n * 1024n * 1024n) return;
      return JSON.stringify({ token, name, identity: identityOf(stat) });
    } catch { return; } // 文件可能已移走。
  }

  function matches(ref: string | null) {
    return !!ref && JSON.parse(ref).token === token;
  }

  // 路径只来自事件源。模型没有选择目录、文件名或读取长度的参数。
  async function preview(ref: string) {
    if (!matches(ref)) throw new Error("本次授权已失效。");
    const { name, identity } = JSON.parse(ref);
    if (capture(name) !== ref) throw new Error("文件已发生变化。");
    const pdf = /\.pdf$/i.test(name);
    const fd = openSync(join(root, name), "r");
    let data: Uint8Array;
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || identityOf(stat) !== identity) {
        throw new Error("文件已发生变化。");
      }
      data = new Uint8Array(pdf ? Number(stat.size) : Math.min(Number(stat.size), 4800));
      const n = readSync(fd, data);
      data = data.subarray(0, n);
    } finally { closeSync(fd); }

    let text: string;
    if (pdf) {
      const { extractText } = await import("unpdf");
      const result = await extractText(data, { pages: [1], mergePages: true });
      text = result.text;
    } else {
      text = new TextDecoder().decode(data);
      if (text.includes("\0")) throw new Error("不是纯文本。");
    }
    const excerpt = text.replace(/\s+/g, " ").trim().slice(0, 1200);
    if (!excerpt) throw new Error("未提取到文字。");
    return excerpt;
  }
  return { root, capture, matches, preview };
}
