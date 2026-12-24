import { randomUUID } from "node:crypto";
import { readdirSync, realpathSync, watch, type FSWatcher } from "node:fs";
import type { EventSource } from "./index.ts";

export function fileWatcher(path: string): EventSource {
  if (!path.trim()) throw new Error("请指定要监听的文件夹。");
  const dir = realpathSync(path);
  let watcher: FSWatcher | undefined;
  let timer: NodeJS.Timeout | undefined;

  // 只列出当前目录的普通文件，不进入子目录、不打开文件。
  function names() {
    return new Set(readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && !/\.(crdownload|part|tmp)$/i.test(entry.name))
      .map(entry => entry.name));
  }

  return {
    name: "file-watcher",
    description: dir,
    start(emit, fail) {
      let known = names();
      watcher = watch(dir, () => {
        // 一次保存可能触发多次系统通知。合并之后比较新旧文件名。
        if (timer) return;
        timer = setTimeout(() => {
          timer = undefined;
          try {
            const files = names();
            for (const name of files) {
              if (known.has(name)) continue;
              emit({
                type: "file.created", id: randomUUID(), timestamp: Date.now(), fileName: name,
                content: "监听目录中新增文件，文件名为 " + JSON.stringify(name),
              });
            }
            known = files;
          } catch (error) {
            fail(error as Error);
          }
        }, 150);
      });
      watcher.on("error", fail);
    },
    stop() {
      watcher?.close();
      watcher = undefined;
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
