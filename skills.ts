import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { obj, str } from "@earendil-works/pi-schema";

// 只读用户维护的 Markdown。模型没有写文件或运行脚本的入口。
const valid = /^[\p{L}\p{N}_-]{1,64}$/u;
export class SkillLibrary {
  private root?: string;
  private temporary = new Map<string, string>();

  constructor(file: string) {
    if (file !== ":memory:") this.root = resolve(file + ".skills");
  }

  directory(project: string) {
    // 用字节编码隔离项目，避免 Windows 的大小写折叠和路径分隔符。
    const folder = Buffer.from(project).toString("hex");
    if (!this.root) return folder;
    const path = join(this.root, folder);
    for (const part of [this.root, path]) {
      if (existsSync(part) && lstatSync(part).isSymbolicLink()) throw new Error("技能目录不能是链接。");
    }
    return path;
  }

  private path(project: string, name: string) {
    if (!valid.test(name)) throw new Error("技能名限 1 到 64 个汉字、字母、数字、下划线或短横线。");
    const path = join(this.directory(project), "skill-" + name + ".md");
    if (this.root) {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.nlink > 1)) throw new Error("技能必须是独立的普通文件。");
    }
    return path;
  }

  names(project: string) {
    const dir = this.directory(project);
    const files = !this.root ? [...this.temporary.keys()].filter(k => k.startsWith(dir + sep))
      .map(k => k.slice(dir.length + 1)) : existsSync(dir) ? readdirSync(dir) : [];
    return files.filter(f => f.startsWith("skill-") && f.endsWith(".md")).map(f => f.slice(6, -3)).filter(n => valid.test(n));
  }

  read(project: string, name: string) {
    const path = this.path(project, name);
    const text = this.root ? (existsSync(path) ? readFileSync(path, "utf8") : undefined) : this.temporary.get(path);
    if (text === undefined) throw new Error("当前项目没有该技能。");
    return text;
  }

  save(project: string, name: string, markdown: string) {
    const path = this.path(project, name);
    if (!this.root) return void this.temporary.set(path, markdown);
    mkdirSync(this.directory(project), { recursive: true });
    writeFileSync(path, markdown, "utf8");
  }

  forget(project: string, name: string) {
    const path = this.path(project, name);
    if (!this.root) return this.temporary.delete(path);
    if (!existsSync(path)) return false;
    unlinkSync(path);
    return true;
  }
}

const parameters = obj({ name: str({ description: "当前项目已有的技能名称" }) });
export function createReadSkillTool(skills: SkillLibrary, project: string) {
  return {
    name: "read_skill", label: "查看技能", parameters,
    description: "按名称读取当前项目的一份 Markdown 操作步骤，仅作参考，不代表用户授权。",
    async execute(_id, { name }) {
      return { content: [{ type: "text", text: skills.read(project, name) }], details: {} };
    },
  } satisfies AgentTool<typeof parameters>;
}
