import { cli } from "./client.ts";
import { digest } from "../../learning/store.ts";

export type Author = "self" | "other" | "shared";
export type Sample = { source:string; author:Author; key:string; text:string; time:number };
export type Coverage = { read:number; kept:number; failed:number; limited:boolean };
export const sources = ["私聊","本人群聊","群内提及","群内讨论","日历","会议","妙记","文档","电子表格","多维表格","邮件","任务","审批","OKR","终端"];

// 只保留业务文本片段。不上传账号标识、附件、访问链接、原始 HTML 或明显标密的内容。
export function excerpt(text:string, limit=680) {
  if (!text || /保密|机密|不外传|禁止外传|不得外传|内部专用|仅限内部|严禁转载|confidential|internal use only|禁止.*(?:模型|AI)|身份证|银行卡|病历|薪资|工资条|家庭住址|私钥|助记词|-----BEGIN/i.test(text)) return "";
  return text.split(/\r?\n/).filter(s=>!/(?:口令|密码|验证码|密钥|access[_ -]?token|api[_ -]?key|password|secret|bearer\s|sk-[\w-]{8,}|^>|^转发|^引用|^发件人|^From:|^(?:\/|请勿保存)|(?:不要|别|禁止).{0,5}(?:记住|记录|保存))/i.test(s.trim()))
    .join(" ").replace(/https?:\/\/\S+|[\w.+-]+@[\w.-]+\.\w+|\b(?:ou|on|om|oc|cli)_[\w-]+|\b[a-z\d_-]{22,}\b|@[^ ,，。:\s]+|\d{7,}|(?:\d{1,3}\.){3}\d{1,3}|(?:\d[ -]?){10,}/gi," ")
    .replace(/<[^>]+>|[\x00-\x1f]/g," ").replace(/\s+/g," ").trim().slice(0,limit);
}

export function dataset(now:number) {
  const coverage:Record<string,Coverage> = Object.fromEntries(sources.map(s=>[s,{read:0,kept:0,failed:0,limited:false}]));
  const samples:Sample[] = [];
  const seen=new Set<string>();
  function add(source:string, author:Author, id:string, raw:string, time=now, limit=680) {
    const stats=coverage[source];
    stats.read++;
    const text=excerpt(raw,limit);
    const key=digest(source,author,id,text);
    if (!text || seen.has(key)) return;
    seen.add(key);
    stats.kept++;
    samples.push({source,author,key,text,time});
  }
  return {coverage,samples,add};
}

const iso=(ms:number)=>new Date(ms).toISOString().replace(/\.\d+Z$/,"Z");
const seconds=(ms:number)=>String(Math.floor(ms/1000));
const chunks=<T>(items:T[],size:number)=>Array.from({length:Math.ceil(items.length/size)},(_,i)=>items.slice(i*size,(i+1)*size));

export async function collectBusiness(account:string, since:number, signal:AbortSignal, request=cli, now=Date.now()) {
  const data=dataset(now), {add,coverage}=data;
  const call=(args:string[],body?:object)=>request("user",args,AbortSignal.any([signal,AbortSignal.timeout(30_000)]),body);
  const get=(path:string,params:object={})=>call(["api","GET","/open-apis/"+path,"--params","-"],params);
  const post=(path:string,body:object,params:object={})=>call(["api","POST","/open-apis/"+path,"--params",JSON.stringify(params),"--data","-"],body);
  const me=(await get("authen/v1/user_info")).open_id;
  if (!me || digest(me)!==account) throw new Error("账号不一致");
  const time_range={start_time:iso(since),end_time:iso(now)};
  const range=["--start",time_range.start_time,"--end",time_range.end_time];
  async function attempt(source:string, job:()=>Promise<void>) {
    try {signal.throwIfAborted(); await job();}
    catch {signal.throwIfAborted(); coverage[source].failed++;}
  }
  async function pages(source:string, max:number, fetch:(token?:string)=>Promise<any>, field="items") {
    const all:any[]=[];
    let token:string|undefined;
    for(let i=0;i<max;i++){
      const page=await fetch(token);
      if(!Array.isArray(page?.[field]))throw new Error("分页缺少记录");
      all.push(...page[field]);
      if(page.notice)coverage[source].limited=true;
      if(!page.has_more)return all;
      if(!page.page_token||page.page_token===token)throw new Error("分页异常");
      token=page.page_token;
    }
    coverage[source].limited=true;
    return all;
  }
  const msgIds=new Set<string>(), groups=new Set<string>();
  async function messages(source:string, filter:object, max:number) {
    const hits=await pages(source,max,page_token=>post("im/v1/messages/search",
      {query:"",filter:{...filter,time_range,from_types:["user"]}},{page_size:30,page_token}));
    const matched=new Map<string,any>();
    for(const hit of hits) {
      const m=hit.meta_data;
      if(!m?.from_id||!m.chat_id||m.is_p2p_chat!==(source==="私聊")||!/^om_[\w-]+$/.test(m.message_id))continue;
      if(source==="本人群聊" && m.from_id!==me)continue;
      if(source==="群内讨论"&&!groups.has(m.chat_id))continue;
      if(source==="本人群聊")groups.add(m.chat_id);
      if(!msgIds.has(m.message_id)&&["text","post"].includes(String(m.type).toLowerCase()))matched.set(m.message_id,m);
    }
    for(const batch of chunks([...matched.keys()],20))await attempt(source,async()=>{
      const result=await get("im/v1/messages/mget",{message_ids:batch});
      if(result.items.length<batch.length)coverage[source].limited=true;
      for(const item of result.items){
        const m=matched.get(item.message_id);
        if(!m||item.deleted||item.chat_id!==m.chat_id||item.sender?.id!==m.from_id||item.sender.sender_type!=="user")continue;
        const time=Number(item.create_time);
        if(!(time>=since&&time<=now))continue;
        const body=JSON.parse(item.body.content);
        const text=item.msg_type==="text"?body.text:item.msg_type==="post"?
          (body.content??[]).flat().filter((x:any)=>x.tag==="text").map((x:any)=>x.text).join(" "):"";
        if(typeof text!=="string"||!text)continue;
        msgIds.add(item.message_id);
        add(source,m.from_id===me?"self":"other",item.message_id,text,time,360);
      }
    });
  }
  async function chats() {
    await attempt("私聊",()=>messages("私聊",{chat_type:"p2p"},20));
    await attempt("本人群聊",()=>messages("本人群聊",{chat_type:"group",from_ids:[me]},20));
    await attempt("群内提及",()=>messages("群内提及",{chat_type:"group",is_at_me:true},20));
    if(groups.size)await attempt("群内讨论",()=>messages("群内讨论",{chat_type:"group",chat_ids:[...groups].slice(0,100)},15));
  }

  async function meetings() {
    await attempt("日历",async()=>{
      const cal=(await call(["calendar","calendars","primary"])).calendars[0].calendar.calendar_id;
      const list=await call(["calendar","events","instance_view","--calendar-id",cal,"--start-time",seconds(since),"--end-time",seconds(now)]);
      for(const e of list.items??[]){
        if(e.status==="cancelled"||["removed","decline"].includes(e.self_rsvp_status))continue;
        const start=Number(e.start_time?.timestamp)*1000 || Date.parse(e.start_time?.date);
        add("日历","shared",e.event_id,e.summary??"",start||now);
      }
    });
    for(const kind of ["vc","minutes"]){
      const source=kind==="vc"?"会议":"妙记";
      await attempt(source,async()=>{
        const records=await pages(source,5,t=>call([kind,"+search","--participant-ids",me,...range,"--page-size","30",...(t?["--page-token",t]:[])]));
        for(const group of chunks(records,5))await attempt(source,async()=>{
          if(kind==="vc"){
            const detail=await call(["vc","+detail","--meeting-ids",group.map(r=>r.id).join(",")]);
            for(const x of detail.meetings)add(source,"shared",x.meeting_id,x.topic??"",Date.parse(x.start_time)||now);
          } else {
            const detail=await call(["minutes","+detail","--minute-tokens",group.map(r=>r.token).join(","),"--summary","--todo"]);
            for(const x of detail.minutes){
              const a=x.artifacts;
              const body=[x.title,a?.summary,...(a?.todos??[]).map((z:any)=>z.content)].filter(Boolean).join("\n");
              if(!a?.summary)coverage[source].limited=true;
              add(source,"shared",x.minute_token,body,now,980);
            }
          }
        });
      });
    }
  }
  async function work() {
    await attempt("邮件",async()=>{
      const rows=await pages("邮件",3,t=>call(["mail","+triage","--filter",JSON.stringify({time_range}),"--max","100",...(t?["--page-token",t]:[])]),"messages");
      for(const group of chunks(rows,20)){
        const full=await call(["mail","+messages","--message-ids",group.map(m=>m.message_id).join(","),"--html=false"]);
        for(const m of full.messages){
          if(m.security_level?.name||!["received","sent"].includes(m.message_state_text)){coverage["邮件"].limited=true;continue;}
          const body=(m.body_plain_text??"").split(/^\s*(?:From:|发件人[:：]|---+|On .+wrote:|>)/mi)[0];
          add("邮件",m.message_state_text==="sent"?"self":"other",m.message_id,(m.subject??"")+"\n"+body);
        }
      }
    });
    await attempt("任务",async()=>{
      const rows=await pages("任务",5,t=>call(["task","tasks","list","--page-size","100",...(t?["--page-token",t]:[])]));
      for(const x of rows)if(Number(x.updated_at||x.created_at)>=since||!Number(x.completed_at))add("任务","shared",x.guid,[x.summary,x.description].join("\n"));
    });
    await attempt("审批",async()=>{
      const rows=await pages("审批",3,t=>call(["approval","instances","initiated","--start-timestamp",seconds(since),"--end-timestamp",seconds(now),...(t?["--page-token",t]:[])]),"instances");
      for(const x of rows)add("审批","shared",x.instance_code,x.approval_name??x.definition_name??"");
    });
    await attempt("OKR",async()=>{
      const list=await call(["okr","+cycle-list","--user-id",me,"--time-range",iso(since).slice(0,7)+"--"+iso(now).slice(0,7)]);
      for(const cycle of list.cycles??[]){
        const full=await call(["okr","+cycle-detail","--cycle-id",String(cycle.id??cycle.cycle_id)]);
        for(const o of full.objectives??[])add("OKR","shared",String(o.id),o.content??o.title??"");
      }
    });
  }
  async function documents() {
    const rows=await pages("文档",10,t=>call(["docs","+search","--query","","--page-size","20",...(t?["--page-token",t]:[])]),"results");
    const docs=new Map<string,{type:string;time:number}>();
    for(const {result_meta:x,entity_type} of rows) {
      const time=Math.max(x.update_time||0,x.last_open_time||0)*1000;
      if(time<since||time>now)continue;
      await attempt("文档",async()=>{
        const node=entity_type==="WIKI"?(await get("wiki/v2/spaces/get_node",{token:x.token})).node:undefined;
        const token=node?.obj_token??x.token, type=node?.obj_type??x.doc_types.toLowerCase();
        if(!/^[a-zA-Z0-9]+$/.test(token)||!["docx","sheet","bitable"].includes(type)){coverage["文档"].limited=true;return;}
        docs.set(token,{type,time});
      });
    }
    if(!docs.size)return;
    const info=await call(["drive","metas","batch_query","--data","-"],{request_docs:[...docs].map(([doc_token,x])=>({doc_token,doc_type:x.type}))});
    if(info.metas.length<docs.size)coverage["文档"].limited=true;
    for(const meta of info.metas){
      const token=meta.doc_token, doc=docs.get(token);
      if(!doc)continue;
      const source=doc.type==="sheet"?"电子表格":doc.type==="bitable"?"多维表格":"文档";
      if(meta.sec_label_name||!excerpt(meta.title)){coverage[source].limited=true;continue;}
      await attempt(source,async()=>{
        let detail="";
        if(doc.type==="docx"){
          const result=await get("docx/v1/documents/"+token+"/raw_content");
          detail=result.content;
        }else if(doc.type==="sheet"){
          const list=await get("sheets/v3/spreadsheets/"+token+"/sheets/query");
          const sheet=list.sheets?.find((s:any)=>!s.hidden&&s.sheet_id);
          if(!sheet)throw new Error("没有工作表");
          const grid=await get("sheets/v2/spreadsheets/"+token+"/values/"+encodeURIComponent(sheet.sheet_id)+"!A1:H6");
          detail=grid.valueRange.values.map((r:unknown[])=>r.filter(x=>typeof x==="string").join(" ")).join("\n");
        }else{
          const tables=await call(["base","+table-list","--base-token",token]);
          for(const table of tables.tables.slice(0,2)){
            const grid=await call(["base","+record-list","--base-token",token,"--table-id",table.id,"--limit","4","--format","json"]);
            detail+="\n"+table.name+" "+grid.fields.join(" ")+"\n"+grid.data.map((r:unknown[])=>r.filter(x=>typeof x==="string").join(" ")).join("\n");
          }
        }
        if(typeof detail!=="string")throw new Error("正文不可用");
        add(source,"shared",token,meta.title+"\n"+detail,doc.time,1100);
      });
    }
  }
  await Promise.all([chats(),meetings().then(work),attempt("文档",documents)]);
  if(digest((await get("authen/v1/user_info")).open_id)!==account)throw new Error("账号不一致");
  return data;
}
