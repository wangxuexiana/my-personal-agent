// 现有向量缓存、候选及版本历史都用 name 作键。场景使用同一套稳定键，旧的无前缀记录仍是通用偏好。
const contexts = {
  学习: /教学|学习|教我|讲解|解释|举例|原理|入门|带我|学技术|弄懂|为什么/,
  编程: /编程|代码|写程序|重构|实现|调试|修复|开发|排查|git\b/i,
  写作: /写作|写文章|文案|润色|写报告|写简历|写论文|改写/,
  工作: /办公|汇报|工作时|周报|会议|日报|工作中|联调/,
  生活: /出行|吃饭|餐厅|旅游|旅行|生活|饮食|运动/,
};
export const scenes = Object.keys(contexts);
// 模型可能只摘出「简短一点」，还要回看这段原话所在的分句。
export function temporaryPreference(text:string, quote:string) {
  const temporary=/这(?:一?[次轮回]|一?个问题|条回复)|本次|本轮|仅今天|今天先|暂时|临时/;
  if (!temporary.test(text)) return false;
  const standing=/以后|今后|往后|长期|始终|默认|每次|从现在起|平时|通常/;
  const clause=text.split(/[，,。！；\n]/).find(part=>part.includes(quote));
  if (clause && standing.test(clause) && !temporary.test(clause)) return false;
  return temporary.test(quote) || (clause!==undefined && temporary.test(clause)) || !standing.test(text);
}
export function baseName(name: string) {
  return name.replace(/^【(学习|编程|写作|工作|生活)】/, "");
}
export function sceneOf(name: string) {
  return name === baseName(name) ? "" : name.slice(1, name.indexOf("】"));
}
export function inScene(name: string, scene: string) {
  if (scene && !scenes.includes(scene)) throw new Error("未识别的偏好场景。");
  return (scene ? "【" + scene + "】" : "") + baseName(name);
}

// 优先识别用户先提出的动作。「教我写周报」要教学，「写周报，解释原因」要产出周报。
// 所有表达都没有明确动作时，仍可识别「编程时」「会议」这样的短场景描述。
const actions:Record<keyof typeof contexts,RegExp> = {
  学习: /教我|教会我|带我(?:学|理解|弄懂)|(?:想|要|正在)学(?:习|会)|讲解|讲讲|解释|帮我理解/,
  编程: /修复|调试|重构|排查|编程|(?:实现|写|改|优化|生成)[^，。！？,\n]{0,10}(?:代码|程序|接口|函数|脚本|组件|模块)/,
  写作: /润色|改写|翻译|(?:撰写|写|修改|起草|生成)[^，。！？,\n]{0,14}(?:文案|文章|简历|论文|报告|通知|邮件)/,
  工作: /(?:撰写|写|整理|总结|起草|准备|生成|做|修改)[^，。！？,\n]{0,10}(?:周报|日报|月报|汇报|纪要|会议|工作计划)/,
  生活: /(?:安排|规划|推荐|制定)[^，。！？,\n]{0,10}(?:旅行|出行|行程|餐厅|饮食|运动)/,
};
export function detectScene(text: string) {
  let first=text.length, scene="";
  for (const [name,action] of Object.entries(actions)) {
    const at=text.search(action);
    if (at>=0 && at<first) { first=at; scene=name; }
  }
  if (scene) return scene;
  return Object.entries(contexts).find(([,pattern]) => pattern.test(text))?.[0] ?? "";
}
export function preferenceKey(name: string, text: string, hint?: string) {
  if (sceneOf(name)) return name;
  const clause = text.match(/(?:在|当|以后|每次|默认|平时|我)?([^，。！？\n]{1,16}?)(?:的时候|时|场景下|过程中)/)?.[1];
  return inScene(name, clause && detectScene(clause) || (hint && scenes.includes(hint) ? hint : ""));
}
export function category(name: string) {
  return sceneOf(name) || (/风格|沟通|回复|讲解|语言|回答/.test(name) ? "表达" : /审美|设计/.test(name) ? "审美" : "通用");
}
