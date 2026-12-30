import type { DatabaseSync } from "node:sqlite";
import type { Item, MemoryKind, MemoryManager } from "./memory-manager.ts";
import { memoryTier } from "./retrieval.ts";
import { sceneOf } from "./preference-context.ts";
import { words } from "./hybrid-retrieval.ts";
import { localTime } from "../tasks/schedules.ts";
import type { Judge } from "./memory-consolidation.ts";

type Change = {id:number; batch:number; kind:MemoryKind; keep_name:string; target:string; keep_revision:number;
  target_revision:number; reason:string; state:string; merged_revision:number|null};

function normalized(name:string) {
  return name.replace(/[，。、\s！,;；.]/g,"").toLowerCase();
}

function relation(a:Item,b:Item,index:Map<Item,Set<string>>) {
  if (sceneOf(a.name)!==sceneOf(b.name)) return;
  const same = normalized(a.value)===normalized(b.value);
  const left = index.get(a)!, right = index.get(b)!;
  let common=0;
  for (const term of right) if (left.has(term)) common++;
  const similarity = common / Math.max(1,left.size+right.size-common);
  if (a.name.normalize("NFC")===b.name.normalize("NFC") && a.value===b.value) return "完全重复";
  if (same || (similarity>=0.55 && common>=2)) return "可能重复";
  if (common && words(a.name).some(w=>b.name.includes(w)) &&
      (/简短|详细|不要|不再|禁止|允许|改为/.test(a.value+b.value) || similarity>=0.35)) return "可能冲突";
}

// 整理只记录引用和版本。不复制记忆正文，手动删除后不能从整理记录复活。
export class Maintenance {
  private db:DatabaseSync;
  private memory:MemoryManager;
  constructor(db:DatabaseSync,memory:MemoryManager) {
    this.db=db;
    this.memory=memory;
    db.exec(`CREATE TABLE IF NOT EXISTS memory_batches(
      id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, day TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS memory_actions(
        id INTEGER PRIMARY KEY AUTOINCREMENT,batch INTEGER NOT NULL REFERENCES memory_batches(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,keep_name TEXT NOT NULL,target TEXT NOT NULL,keep_revision INTEGER NOT NULL,
        target_revision INTEGER NOT NULL,reason TEXT NOT NULL,state TEXT NOT NULL,merged_revision INTEGER);
      CREATE INDEX IF NOT EXISTS maintenance_project ON memory_batches(project,day);
      CREATE TRIGGER IF NOT EXISTS remove_memory_actions AFTER DELETE ON memory_changes BEGIN
        DELETE FROM memory_actions WHERE keep_revision=OLD.id OR target_revision=OLD.id OR merged_revision=OLD.id;
      END;`);
  }

  private rows(project:string) {
    return this.db.prepare(`SELECT a.*,b.created_at FROM memory_actions a JOIN memory_batches b ON a.batch=b.id
      WHERE b.project=? ORDER BY a.id DESC`).all(project) as Change[];
  }

  private pair(project:string,c:Change) {
    const items=this.memory.list(project,c.kind);
    const find=(name:string,revision:number)=>this.memory.revision(project,c.kind,name)===revision
      ? items.find(m=>m.name===name) : undefined;
    return {keep:find(c.keep_name,c.merged_revision??c.keep_revision),target:find(c.target,c.target_revision)};
  }

  view(project:string) {
    return this.rows(project).filter(c=>c.state==="pending"||c.state==="applied").flatMap(c=>{
      const {keep,target}=this.pair(project,c);
      return keep && target && (c.keep_name===c.target || !keep.archived) &&
        !!target.archived===(c.state==="applied") ? [{...c,keep:keep.value,other:target.value}] : [];
    });
  }

  run(project:string, manual=false, now=Date.now()) {
    const day=localTime(now).slice(0,10);
    if (!manual && this.db.prepare("SELECT 1 FROM memory_batches WHERE project=? AND day=?").get(project,day)) return;
    const batch=Number(this.db.prepare("INSERT INTO memory_batches(project,day,created_at) VALUES(?,?,?)")
      .run(project,day,now).lastInsertRowid);
    const seen=this.rows(project);
    const add=this.db.prepare(`INSERT INTO memory_actions(batch,kind,keep_name,target,keep_revision,target_revision,reason,state)
      VALUES(?,?,?,?,?,?,?,?)`);
    for (const kind of ["preference","semantic","episodic"] as const) {
      const active=this.memory.list(project,kind).filter(m=>!m.archived);
      const terms=new Map(active.map(m=>[m,new Set(words(m.name+" "+m.value))]));
      const canonical:Item[]=[];
      for (const target of active.sort((a,b)=>(b.refreshed_at??0)-(a.refreshed_at??0))) {
        const revision=this.memory.revision(project,kind,target.name);
        const expired=memoryTier(target,now)==="归档";
        const keep=expired ? target : canonical.find(m=>relation(m,target,terms));
        if (!keep) { canonical.push(target); continue; }
        const version=this.memory.revision(project,kind,keep.name);
        if (seen.some(c=>c.kind===kind && (c.target===target.name && c.keep_name===keep.name &&
          c.target_revision===revision && c.keep_revision===version || c.keep_name===target.name &&
          c.target===keep.name && c.target_revision===version && c.keep_revision===revision))) continue;
        const reason=expired?"已过期或长期低频":relation(keep,target,terms)!;
        // 同一批中每条记忆只参与一次，避免多次合并改变彼此的版本号。
        if (!expired) canonical.splice(canonical.indexOf(keep),1);
        const auto=expired || reason==="完全重复" && memoryTier(target,now)!=="常驻";
        add.run(batch,kind,keep.name,target.name,version,revision,reason,auto?"applied":"pending");
        if (auto) this.memory.manage(project,kind,target.name,"archive");
      }
    }
    return batch;
  }

  // 网络调用放在批次事务之外。模型只给关系判断，合并正文和归档仍由用户选择。
  async refine(project:string,batch:number,judge:Judge,signal:AbortSignal,check:()=>void,safe:(s:string)=>boolean) {
    const pending=this.view(project).filter(c=>c.batch===batch && c.state==="pending" &&
      [c.keep_name,c.target,c.keep,c.other].every(safe)).slice(0,3);
    for (const c of pending) {
      check();
      const incoming={kind:c.kind,name:c.target,value:c.other,quote:c.other};
      const related=[{name:c.keep_name,value:c.keep}];
      let decision;
      try {
        const reply=await judge({incoming,related},signal);
        decision=JSON.parse(reply.trim().replace(/^```(?:json)?\s*/i,"").replace(/\s*```$/,""));
      } catch {
        check();
        continue; // 模型临时不可用，仍可审核本地建议。
      }
      check();
      const {target,keep}=this.pair(project,c);
      if (!target || !keep || decision?.target!==0) continue;
      const reason = new Map([["MERGE","可合并的补充"],["REINFORCE","语义重复"],
        ["CONFLICT","内容冲突"],["UPDATE","新旧信息有变化"]]).get(decision.action);
      if (reason) this.db.prepare("UPDATE memory_actions SET reason=? WHERE id=? AND state='pending'").run(reason,c.id);
    }
  }

  decide(project:string,id:number,action:string) {
    const rows=this.rows(project);
    if (action==="undo") {
      const changes=rows.filter(c=>c.batch===id && c.state==="applied");
      if (!changes.length) throw new Error("该批次没有可撤销的操作。");
      for (const c of changes) {
        const {keep,target}=this.pair(project,c);
        if (!keep || !target?.archived || (c.keep_name!==c.target && keep.archived))
          throw new Error("整理后内容或状态已变化，未撤销本批。");
        if (c.merged_revision) this.memory.rollback(project,c.merged_revision);
        this.memory.manage(project,c.kind,c.target,"restore");
        this.db.prepare("UPDATE memory_actions SET state='undone' WHERE id=?").run(c.id);
      }
      return;
    }
    const c=rows.find(r=>r.id===id && r.state==="pending");
    if (!c) throw new Error("请重新查看整理建议。");
    const {keep,target}=this.pair(project,c);
    if (!keep || !target || keep.archived || target.archived) throw new Error("记忆已变化，请重新核对。");
    let merged:number|null=null;
    if (action!=="ignore") {
      if (action!=="keep" && action!=="merge") throw new Error("不支持的整理操作。");
      if (memoryTier(target)==="常驻") throw new Error("请先取消待归档项的常驻。");
      if (action==="merge" && !keep.value.includes(target.value)) {
        if (keep.value.length+target.value.length>=4000) throw new Error("合并后内容过长，请先精简。");
        this.memory.save(project,c.kind,keep.name,keep.value+"，"+target.value,{
          action:"MERGE",source:"整理确认",reason:"合并 "+target.name,importance:keep.importance});
        merged=this.memory.revision(project,c.kind,keep.name);
      }
      this.memory.manage(project,c.kind,c.target,"archive");
    }
    this.db.prepare("UPDATE memory_actions SET state=?,merged_revision=? WHERE id=?")
      .run(action==="ignore"?"ignored":"applied",merged,id);
  }
}
