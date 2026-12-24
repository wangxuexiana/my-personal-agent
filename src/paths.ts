import { join, resolve } from "node:path";

// 入口、后台进程和工具共用仓库根目录，避免启动位置改变数据和资源路径。
export const projectRoot = resolve(import.meta.dirname, "..");
export const dataDirectory = () => resolve(process.env.MY_AGENT_DATA_DIR || join(projectRoot, "data"));
export const defaultWorkspace = () => resolve(process.env.MY_AGENT_WORKSPACE || join(projectRoot, "workspace"));
