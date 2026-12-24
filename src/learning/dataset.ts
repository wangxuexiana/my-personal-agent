import { digest } from "./identity.ts";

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
