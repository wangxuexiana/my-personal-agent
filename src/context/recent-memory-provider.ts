import type { SessionManager } from "../storage/session-manager.ts";
import { words } from "../memory/hybrid-retrieval.ts";
import { timeRange } from "../memory/daily-memory.ts";

export function recentMemory(store:SessionManager,project:string,query:string,now=Date.now()) {
  if (!query || /(?:不要|无需|不用|别|忽略).{0,5}(?:回顾|历史|回忆|以前|之前)/.test(query)) return [];
  const review = !!timeRange(query,now) || /最近|之前|上次|进展|回顾|聊到|上回|接着|接下来|继续|做到哪/.test(query);
  const terms=words(query);
  const days=store.daily.list(project,now,query).map(d=>{
    const topics:string[]=JSON.parse(d.topics);
    return {...d, matches:terms.filter(t=>topics.includes(t)).length};
  }).filter(d=>review || d.matches>=2).sort((a,b)=>b.matches-a.matches || b.day.localeCompare(a.day));
  const entries=days.slice(0,review?7:1).map(d=>JSON.stringify({
    type:"近期回顾",name:d.day,via:"按日期",value:d.summary,recorded:d.day,
  }));
  if (review && /待办|任务|跟进|进度|进展|完成|提醒|接下来|接着|继续/.test(query)) {
    const {items,completed}=store.personal.view(project,now);
    const range=timeRange(query,now);
    const current=items.filter(i=>!i.paused).slice(0,4).map(i=>"待跟进 "+i.title);
    const done=completed.filter(i=>i.done && (!range || (i.done>=range.from && i.done<range.until)))
      .slice(0,3).map(i=>"已完成 "+i.title);
    if (current.length || done.length) entries.unshift(JSON.stringify({
      type:"事项状态",name:"当前项目",via:"任务与日程",value:[...current,...done].join("，")
    }));
  }
  return entries;
}
