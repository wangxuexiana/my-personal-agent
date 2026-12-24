import { createModels } from "@earendil-works/pi-ai";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";

// 终端与后台分析的默认模型。桌面对话可单独指定连接。
export function deepSeek() {
  const models = createModels();
  models.setProvider(deepseekProvider());
  const model = models.getModel("deepseek", "deepseek-flash");
  if (!model) throw new Error("Pi 的模型列表中找不到 deepseek-flash。");
  return { models, model };
}
