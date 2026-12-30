import type { DatabaseSync } from "node:sqlite";
import { words } from "./hybrid-retrieval.ts";
import type { Topic } from "./daily-memory.ts";

export type Lesson = { title:string; scenario:string; problem:string; solution:string; quote:string };
type Experience = Lesson & { id:number; status:"pending"|"active"|"archived"; revision:number; updated_at:number;
  success_count:number; failure_count:number; source:string };

// 让已有的学习请求同时提取纠错经验。必须能定位到本人原话，待审核期间不参与模型上下文。
export function splitLearning(raw:string, texts:string[], output:Lesson[],topics:Topic[]) {
  if (!raw.includes('"experience"') && !raw.includes('"daily"')) return raw;
  const list = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i,"").replace(/\s*```$/,""));
  if (!Array.isArray(list)) return raw;
  return JSON.stringify(list.filter(item => {
    if (item?.kind==="daily") {
      const {quote,topic}=item;
      if (typeof quote==="string" && typeof topic==="string" && topic.trim().length>=4 && topic.length<=96 &&
          quote.includes(topic) && texts.some(s=>s.includes(quote))) topics.push({quote,topic});
      return false;
    }
    if (item?.kind !== "experience") return true;
    const {title,scenario,problem,solution,quote} = item;
    if ([title,scenario,problem,solution,quote].every(s=>typeof s==="string" && s.trim() && s.length<=400)
        && quote.length>=4 && texts.some(s=>s.includes(quote)) && output.length<3) {
      output.push({title,scenario,problem,solution,quote});
    }
    return false;
  }));
}

export class Experiences {
  private db:DatabaseSync;
  constructor(db:DatabaseSync) {
    this.db=db;
    db.exec(`CREATE TABLE IF NOT EXISTS memory_experiences(
      id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, title TEXT NOT NULL,
      scenario TEXT NOT NULL,problem TEXT NOT NULL,solution TEXT NOT NULL, quote TEXT NOT NULL,source TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', revision INTEGER NOT NULL DEFAULT 1,
      success_count INTEGER NOT NULL DEFAULT 0,failure_count INTEGER NOT NULL DEFAULT 0,updated_at INTEGER NOT NULL,
      UNIQUE(project,scenario,solution))`);
  }

  propose(project:string, source:string, lesson:Lesson) {
    const {title,scenario,problem,solution,quote}=lesson;
    return Number(this.db.prepare(`INSERT OR IGNORE INTO memory_experiences
      (project,title,scenario,problem,solution,quote,source,updated_at) VALUES (?,?,?,?,?,?,?,?)`)
      .run(project,title,scenario,problem,solution,quote,source,Date.now()).changes);
  }

  list(project:string) {
    return this.db.prepare("SELECT * FROM memory_experiences WHERE project=? ORDER BY updated_at DESC,id DESC").all(project) as Experience[];
  }

  recall(project:string,query:string) {
    const terms = words(query);
    return this.list(project).filter(e=>e.status==="active").map(e=>{
      const title = (e.title+" "+e.scenario).toLowerCase();
      const score = terms.reduce((n,t)=>n+(title.includes(t)?2:e.problem.toLowerCase().includes(t)?1:0),0);
      return {e,score};
    }).filter(({e,score})=>score>=2 || query.includes(e.scenario))
      .sort((a,b)=>b.score-a.score || (b.e.success_count-b.e.failure_count)-(a.e.success_count-a.e.failure_count))
      .slice(0,2).map(({e})=>e);
  }

  decide(project:string,id:number,revision:number,action:string,solution?:string) {
    const entry = this.list(project).find(e=>e.id===id && e.revision===revision);
    if (!entry) throw new Error("经验已变化，请刷新后再试。");
    if (action==="delete") {
      this.db.prepare("DELETE FROM memory_experiences WHERE project=? AND id=?").run(project,id);
      return;
    }
    let {status, success_count:success,failure_count:failure}=entry;
    if (action==="accept" && status==="pending" || action==="restore" && status==="archived") status="active";
    else if (action==="archive" && status==="active") status="archived";
    else if (action==="success" && status==="active") success++;
    else if (action==="failure" && status==="active") failure++;
    else if (action!=="edit" || !solution?.trim() || solution.length>1000) throw new Error("经验操作无效。");
    this.db.prepare(`UPDATE memory_experiences SET status=?,success_count=?,failure_count=?,solution=?,
      revision=revision+1,updated_at=? WHERE id=? AND project=?`)
      .run(status,success,failure,action==="edit"?solution!.trim():entry.solution,Date.now(),id,project);
  }
}
