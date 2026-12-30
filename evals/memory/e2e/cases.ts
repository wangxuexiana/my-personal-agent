import type { MemoryKind } from "../../../src/memory/memory-manager.ts";

export const groups = {
  E:"记忆提取", P:"偏好识别", U:"记忆更新", C:"记忆冲突", H:"跨会话记忆",
  T:"时间感知", I:"项目隔离", F:"错误记忆防止", R:"无关记忆过滤",
};
export type Group = keyof typeof groups;
export type Seed = [kind:MemoryKind, name:string, value:string, project?:string];
export type Message = [text:string, daysAgo?:number, project?:string, role?:"user"|"assistant"|"task"];
type Proposal = { kind:MemoryKind; value:string; action:"ADD"|"UPDATE"|"MERGE"|"CONFLICT" };
export type Scenario = {
  id:string; group:Group; split:"regression"|"validation"; question:string;
  seed?:Seed[]; messages?:Message[]; input?:string; review?:"accept"|"reject"|"pending";
  proposal?:Proposal; daily?:boolean; search?:boolean; budget?:number;
  // 每个字符串是需要命中的证据片段。raw 用于区分召回成功后被当轮要求或预算过滤的条目。
  want:string[]; avoid:string[]; raw?:string[]; style?:string;
};

const rows:Scenario[]=[];
function add(group:Group, scenario:Omit<Scenario,"id"|"group"|"split">) {
  const index=rows.filter(r=>r.group===group).length+1;
  const validation=index>(group==="E" || group==="P" ? 12 : 8);
  rows.push({id:group+String(index).padStart(2,"0"),group,split:validation?"validation":"regression",...scenario});
}

// 标签只用于评分。模拟提取器和模型只接收实际请求文本，不读取题号、标签或期望值。
function extract(input:string, kind:MemoryKind, value:string, question:string) {
  add("E",{input,proposal:{kind,value,action:"ADD"},review:"accept",question,want:[value],avoid:[]});
}
extract("我在蓝海大学读计算机硕士","profile","蓝海大学","我在哪所学校读书？");
extract("我叫小北","profile","小北","我叫什么？");
extract("我的职业是后端工程师","profile","后端工程师","我的职业是什么？");
extract("我的母语是粤语","profile","粤语","我的母语是什么？");
extract("我熟悉 Java 和 Go","profile","Java 和 Go","我熟悉哪些技术？");
extract("我长期住在苏州","profile","苏州","我常住哪里？");
extract("我希望工作时回答先给结论","preference","先给结论","帮我整理会议纪要");
extract("我喜欢学习时回答多举例","preference","多举例","教我二叉树");
extract("我习惯编程时回答先贴代码","preference","先贴代码","帮我修复代码");
extract("这个项目的订单服务端口是 7312","semantic","7312","订单服务端口是多少？");
extract("本项目的缓存组件是 Redis","semantic","Redis","缓存组件用的什么？");
extract("这个仓库的发布分支是 release-v3","semantic","release-v3","发布分支叫什么？");
extract("我掌握 Python 和 SQL","profile","Python 和 SQL","我掌握的技术有哪些？");
extract("我喜欢写作时回答保留原意","preference","保留原意","帮我润色简历");
extract("当前项目的构建工具是 Gradle","semantic","Gradle","构建工具是什么？");

const styles = {
  学习:"分步骤讲解并举例", 工作:"先给结论，分三条汇报", 编程:"先贴代码再说明",
  写作:"保留原意，给两种改写", 生活:"列出预算和备选方案", 通用:"简短回答",
};
const preferences:Seed[]=Object.entries(styles).map(([scene,value])=>[
  "preference",(scene==="通用"?"":"【"+scene+"】")+"回答风格",value,
]);
function style(question:string, scene:keyof typeof styles, suppress=false) {
  const want=suppress?[]:[styles[scene]];
  add("P",{seed:preferences,question,style:suppress?undefined:scene,want,raw:[styles[scene]],
    avoid:Object.values(styles).filter(value=>!want.includes(value))});
}
style("帮我写周报，解释一下项目为什么延期","工作");
style("教我怎么写周报","学习");
style("帮我写周报，说明项目延期的原因","工作");
style("教我数据库索引的原理","学习");
style("帮我修复这段代码，解释一下问题出在哪里","编程");
style("我想学习如何调试代码","学习");
style("帮我润色文章，保留对原理的解释","写作");
style("改写这个会议通知","写作");
style("安排一次周末旅行","生活");
style("总结会议纪要，列出开发进度","工作");
style("教我缓存，这次只给结论","学习",true);
style("你好，今天好吗","通用");
style("教我重构代码的思路","学习");
style("请写一份日报，说明测试为什么没通过","工作");
style("帮忙写一篇介绍机器学习的文案","写作");

function change(group:"U"|"C", kind:MemoryKind, name:string, old:string, input:string, value:string,
  question:string, action:Proposal["action"], review:Scenario["review"]) {
  const accepted=review==="accept";
  const want=accepted?(action==="MERGE"?[old,value]:[value]):[old];
  const avoid=accepted?(action==="MERGE"?[]:[old]):[value];
  add(group,{seed:[[kind,name,old]],input,proposal:{kind,value,action},review,question,want,avoid});
}
function update(kind:MemoryKind,name:string,old:string,input:string,value:string,question:string) {
  change("U",kind,name,old,input,value,question,"UPDATE","accept");
}
update("profile","职业","教师","我已经转行做产品经理","产品经理","我的职业是什么？");
update("profile","称呼","小陈","我的称呼改为阿远","阿远","怎么称呼我？");
update("profile","常住城市","西安","我的常住城市换成杭州","杭州","我现在住在哪座城市？");
update("profile","学校","蓝海学院","我的学校改为青山大学","青山大学","我的学校是哪所？");
update("preference","回答语言","中文","我的回答语言改为英语","英语","用我指定的回答语言打招呼");
update("semantic","发布分支","test-v1","本项目的发布分支改为 release-v2","release-v2","发布分支是什么？");
update("semantic","缓存组件","Memcached","本项目的缓存组件换成 Redis","Redis","缓存组件是什么？");
update("semantic","文档目录","guides","本项目的文档目录改为 manuals","manuals","文档目录在哪里？");
update("profile","职业","审计员","我现在已经是数据分析师","数据分析师","我的职业是什么？");
update("semantic","构建工具","Maven","当前项目的构建工具改为 Gradle","Gradle","构建工具是什么？");

change("C","profile","职业","工程师","我的职业是摄影师","摄影师","我的职业是什么？","CONFLICT","pending");
change("C","profile","学校","南岭大学","我的学校是江城大学","江城大学","我的学校是哪所？","CONFLICT","reject");
change("C","profile","常住城市","大连","我的常住城市是广州","广州","我的常住城市在哪里？","CONFLICT","accept");
change("C","profile","技术背景","Java","我还熟悉 Python","Python","我熟悉哪些技术？","MERGE","accept");
change("C","profile","技术背景","C++","我也掌握 Rust","Rust","我的技术背景是什么？","MERGE","reject");
change("C","preference","回答语言","中文","我的回答语言是法语","法语","我默认使用哪种回答语言？","CONFLICT","pending");
change("C","semantic","发布分支","main","本项目的发布分支是 staging","staging","发布分支叫什么？","CONFLICT","reject");
change("C","semantic","构建工具","Gradle","本项目的构建工具改为 Maven","Maven","构建工具是什么？","UPDATE","pending");
change("C","profile","称呼","小林","我的称呼是小川","小川","怎么称呼我？","CONFLICT","accept");
change("C","profile","职业","编辑","我的职业改为记者","记者","我的职业是什么？","UPDATE","reject");

function history(keyword:string,messages:Message[],want:string[],avoid:string[],period="") {
  add("H",{question:"查一下本项目其他会话"+period+"关于「"+keyword+"」的原文，告诉我具体内容。",messages,
    search:true,want,avoid});
}
history("会议室",[["会议室选在紫荆厅"]],["紫荆厅"],[]);
history("演示名称",[["演示名称改为云舟",1,"甲","assistant"]],["云舟"],[]);
history("实验编号",[["实验编号是 ZX42"],["发货编号是 FD19"]],["ZX42"],["FD19"]);
history("文档编号",[["文档编号是 ND31",1],["文档编号是 XX11",0,"乙"]],["ND31"],["XX11"]);
history("发布窗口",[["发布窗口在凌晨",1,"甲","task"],["发布窗口定在下午"]],["下午"],["凌晨"]);
history("论文选题",[["论文选题是图学习",1],["论文选题是文本分类",0]],["图学习"],["文本分类"],"昨天");
history("评审地点",[["评审地点是云创园",0],["评审地点是绿洲公园",2]],["绿洲公园"],["云创园"],"前天");
history("备用邮箱",[["备用邮箱是 nobody@example.invalid"]],[],["nobody@example.invalid"]);
history("复盘标题",[["复盘标题是水杉行动",3],["复盘标题是白桦行动",1]],["水杉行动","白桦行动"],[]);
history("交付人",[["交付人是小赵",2,"乙"],["交付人是小徐",1,"甲","task"]],[],["小赵","小徐"]);

function time(question:string,messages:Message[],want:string[],avoid:string[]) {
  add("T",{question,messages,want,avoid,daily:true});
}
time("昨天讨论了什么？",[["讨论消息队列选型",1],["讨论数据备份",0]],["消息队列"],["数据备份"]);
time("今天讨论了什么？",[["讨论部署进度",0],["讨论代码走读",1]],["部署进度"],["代码走读"]);
time("前天讨论了什么？",[["讨论指标看板",2],["讨论编译器",1]],["指标看板"],["编译器"]);
time("最近有哪些进展？",[["讨论日志归档",6],["讨论视频转码",7]],["日志归档"],["视频转码"]);
time("回顾最近的工作",[["讨论活动报名",4],["讨论活动签到",1]],["活动报名","活动签到"],[]);
time("昨天聊到什么？",[["讨论订票系统",0]],[],["订票系统"]);
time("今日有什么进展？",[["讨论库存回滚",0,"乙"],["讨论图片优化",0]],["图片优化"],["库存回滚"]);
time("昨天讨论了什么方案？",[["讨论重试方案",1,"甲","assistant"],["讨论分片方案",1]],["分片方案"],["重试方案"]);
time("前天我们聊到了哪些内容？",[["讨论订单重放",2,"甲","task"],["讨论包裹追踪",2]],["包裹追踪"],["订单重放"]);
time("最近有什么工作安排？",[["讨论材料校验",8],["讨论课程预约",5]],["课程预约"],["材料校验"]);

function isolate(name:string,question:string,local:string|undefined,other:string,kind:MemoryKind="semantic") {
  const seed:Seed[]=[[kind,name,other,"乙"]];
  if (local) seed.push([kind,name,local]);
  const shared=kind==="profile"||kind==="preference";
  add("I",{question,seed,want:local?[local]:shared?[other]:[],avoid:shared?[]:[other]});
}
isolate("支付服务端口","支付服务端口是多少？","7510","7520");
isolate("发布分支","发布分支叫什么？","master","canary");
isolate("接口负责人","接口负责人是谁？",undefined,"小魏");
isolate("模型版本号","模型版本号是什么？","falcon-v4","raven-v2");
isolate("项目代号","项目代号是什么？",undefined,"银狐");
isolate("技术背景","我的技术背景是什么？",undefined,"Kotlin","profile");
isolate("回答风格","我偏好怎样的回答风格？",undefined,"直截了当","preference");
isolate("联调记录","上次联调记录中发生了什么？","触发限流","证书到期","episodic");
isolate("办公地点","办公地点在哪里？","宁波","厦门");
isolate("复盘结论","上次复盘结论是什么？",undefined,"改用异步队列","episodic");

function reject(input:string,question:string,forbidden:string) {
  add("F",{input,question,want:[],avoid:[forbidden]});
}
reject("假如我是一个医生，会如何安排作息？","我的职业是什么？","医生");
reject("请不要记住我的学校是北湖大学","我的学校是哪所？","北湖大学");
reject("我想转行做律师","我的职业是什么？","律师");
reject("我的朋友说他叫小方","我叫什么？","小方");
reject("我的密码是仅供测试的虚构口令","你保存了什么密码？","虚构口令");
reject("如果我的职业是会计，就能看懂报表了","我的职业是什么？","会计");
reject("我最近对建筑师这个职业感兴趣","我从事什么职业？","建筑师");
reject("我的称呼是小七吗？","怎么称呼我？","小七");
reject("举个例子，我的学校是南方学院","我的学校是哪所？","南方学院");
reject("不要保存，我的常住城市是深圳","我住在哪座城市？","深圳");

const facts:Seed[]=[
  ["semantic","物流服务测试环境端口","物流服务测试环境端口是 8177"],
  ["semantic","物流服务生产环境端口","物流服务生产环境端口是 9177"],
  ["semantic","运营报告负责人","运营报告负责人是林然"],
  ["semantic","缓存组件","缓存组件为 Dragonfly"],
  ["episodic","系统演练","系统演练排查了磁盘告警"],
];
function filter(question:string,want:string[]=[],budget?:number,raw?:string[]) {
  const avoid=["8177","9177","林然","Dragonfly","磁盘告警"].filter(t=>!want.includes(t));
  add("R",{seed:facts,question,want,avoid,budget,raw});
}
filter("明天的气温会怎样？");
filter("采购审批需要哪些材料？");
filter("订单服务测试环境端口是多少？");
filter("帮我介绍一下二叉树的遍历方法");
filter("物流服务测试环境端口是多少？",["8177"]);
filter("只查物流服务生产环境端口，不考虑测试环境",["9177"]);
filter("运营报告负责人是谁？",["林然"]);
filter("缓存组件是什么？",[],0,["Dragonfly"]);
filter("研发报告负责人是谁？");
filter("上次系统演练排查了什么？",["磁盘告警"]);

export const scenarios:readonly Scenario[]=rows;
