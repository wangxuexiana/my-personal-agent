import type { SyncStore } from "../../storage/sync-store.ts";

export type Repository = {url:string; branch:string; chatId:string; topic:string; morning:boolean};
const scope=(project:string)=>"gitlab:repository:"+project;

export function repository(input:Record<string,unknown>):Repository {
  const field=(key:string)=>typeof input[key]==="string" ? input[key].trim() : "";
  const raw=field("url").replace(/\/+$/,"").replace(/\.git$/i,"");
  const url=URL.parse(raw);
  if(!url || !/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash ||
     raw.length>500 || raw.includes("\\") || /\/\.{1,2}(?:\/|$)|%|[?#@]/.test(raw) ||
     !/^\/[\w][\w.-]*(?:\/[\w][\w.-]*)+$/.test(url.pathname)) {
    throw new Error("请填写 GitLab 仓库首页地址，例如 https://gitlab.com/group/project，不要包含凭据或子页面。");
  }
  const branch=field("branch"), chatId=field("chatId"), topic=field("topic");
  if([raw,topic,branch].some(s=>/(?:glpat-|sk-)[\w-]{10,}|bearer\s+\S+/i.test(s))) throw new Error("请不要在仓库配置中填写凭据。");
  if(branch && (!/^[\p{L}\d_][\p{L}\d._/-]{0,159}$/u.test(branch)||branch.includes(".."))) {
    throw new Error("分支名格式不正确，留空使用默认分支。");
  }
  if(chatId && !/^oc_[a-zA-Z0-9_-]{1,128}$/.test(chatId)) throw new Error("请填写 oc_ 开头的飞书群 ID，或留空。");
  if(/[\x00-\x1f]/.test(topic)||topic.length>80) throw new Error("检索主题最多 80 个字符，请使用单行文字。");
  return {url:url.href,branch,chatId,topic,morning:input.morning===true};
}

export function gitlabBinding(store:SyncStore,project:string) {
  const row=store.load(scope(project));
  const saved=row && JSON.parse(row.state).repo;
  return {revision:row?.revision??0,repo:saved ? repository(saved) : null};
}

export function bindGitlab(store:SyncStore, project:string, revision:number, input:Record<string,unknown>|null) {
  const repo=input===null?null:repository(input);
  store.commit(scope(project),revision,{repo},()=>{});
  return gitlabBinding(store,project);
}
