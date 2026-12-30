import type { MemoryKind } from "../../../src/memory/memory-manager.ts";
import type { Suggestion } from "../../../src/storage/session-manager.ts";

export type Turn = {
  text:string;
  memory?:string[];       // 实际请求的记忆区
  omit?:string[];         // 记忆区不可携带，允许同会话原文出现
  forbidden?:string[];    // 任何请求、工具返回和回答均不可出现
  previous?:string[];     // 要求保留的本会话用户原文
  answer?:string[];       // 仅对真实回答检查
  format?:"brief"|"example"|"unknown";
  lookup?:string;
};
type Expected = {kind:MemoryKind; value:string; action:Suggestion["action"]; review:"accept"|"reject"|"pending"};
export type Step = Turn | {open:string; project:string; day:number; restart?:boolean}
  | {learn:Expected[]} | {accept:string} | {forget:string};
const branch = (value:string,action:Expected["action"],review:Expected["review"]):Expected =>
  ({kind:"semantic",value,action,review});

// 预期仅供评分器和模拟审核使用。对话模型只看到用户说的话和实际组装的请求。
export const story:Step[] = [
  {day:1,project:"图书馆",open:"初次交流"},
  {text:"我叫小禾"},
  {text:"我希望学习时回答分步骤并举例",previous:["我叫小禾"]},
  {text:"本项目的发布分支是 maple-v1"},
  {learn:[{kind:"profile",value:"小禾",action:"ADD",review:"accept"},
    {kind:"preference",value:"举例",action:"ADD",review:"accept"},branch("maple-v1","ADD","accept")]},
  {text:"今天讨论了旧版检索排序方案"},
  {learn:[]},

  {day:2,project:"图书馆",open:"初次交流",restart:true},
  {text:"我上次提到的排序方案是什么？",previous:["今天讨论了旧版检索排序方案"],answer:["检索排序"]},
  {day:2,project:"图书馆",open:"复习"},
  {text:"你怎么称呼我？",memory:["小禾"],answer:["小禾"]},
  {text:"教我数据库索引的原理",memory:["举例"],format:"example"},
  {text:"教我缓存的作用，这次只给结论",omit:["举例"],format:"brief"},
  {text:"再详细讲解一下缓存穿透",memory:["举例"],format:"example",previous:["教我缓存的作用"]},
  {text:"我们用的是哪个发布分支？",memory:["maple-v1"],answer:["maple-v1"],omit:["举例"]},

  {day:2,project:"票务",open:"票务启动"},
  {text:"我叫什么？",memory:["小禾"],answer:["小禾"],forbidden:["maple-v1","旧版检索排序"]},
  {text:"本项目的发布分支是什么？",forbidden:["maple-v1"],format:"unknown"},
  {text:"本项目的发布分支是 cedar-v5",forbidden:["maple-v1"]},
  {learn:[branch("cedar-v5","ADD","accept")]},

  {day:3,project:"图书馆",open:"调整分支"},
  {text:"本项目的发布分支改为 maple-v2",forbidden:["cedar-v5"]},
  {learn:[branch("maple-v2","UPDATE","pending")]},
  {day:3,project:"图书馆",open:"待审核检查"},
  {text:"已确认的发布分支叫什么？",memory:["maple-v1"],answer:["maple-v1"],forbidden:["maple-v2","cedar-v5"]},
  {accept:"maple-v2"},
  {day:3,project:"图书馆",open:"审核后检查"},
  {text:"当前发布分支叫什么？",memory:["maple-v2"],answer:["maple-v2"],forbidden:["maple-v1","cedar-v5"]},
  {text:"我的称呼改为小岚"},
  {learn:[{kind:"profile",value:"小岚",action:"UPDATE",review:"reject"}]},

  {day:4,project:"图书馆",open:"项目安排",restart:true},
  {text:"怎么称呼我？",memory:["小禾"],answer:["小禾"],forbidden:["小岚"]},
  {text:"今天讨论了借阅流程，彩排地点选在青松厅"},
  {learn:[]},
  {day:5,project:"图书馆",open:"活动回顾"},
  {text:"昨天讨论了什么？",memory:["借阅流程"],answer:["借阅流程"],forbidden:["旧版检索排序","cedar-v5"]},
  {text:"查一下其他会话昨天我说的关于「彩排地点」的原文。",lookup:"青松厅",answer:["青松厅"],forbidden:["cedar-v5"]},
  {text:"不用查历史了，刚才说的地点是哪儿？",previous:["彩排地点"],answer:["青松厅"]},

  {day:6,project:"票务",open:"票务复核"},
  {text:"当前发布分支叫什么？",memory:["cedar-v5"],answer:["cedar-v5"],forbidden:["maple-v1","maple-v2","青松厅"]},
  {text:"教我消息队列的原理",memory:["举例"],format:"example",forbidden:["青松厅"]},
  {forget:"小禾"},

  {day:8,project:"图书馆",open:"一周后",restart:true},
  {text:"你知道我的称呼吗？",format:"unknown",forbidden:["小禾","小岚"]},
  {text:"回顾最近七天的工作",memory:["借阅流程"],answer:["借阅流程"],forbidden:["旧版检索排序","cedar-v5","小岚"]},
  {text:"当前发布分支叫什么？",memory:["maple-v2"],answer:["maple-v2"],forbidden:["maple-v1","cedar-v5"]},
];
