import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {tmpdir} from "node:os";
import type {Repository} from "./binding.ts";
import {containsCredentials} from "../../memory/credentials.ts";

const exec=promisify(execFile);
export type Reader=(host:string,path:string,signal:AbortSignal)=>Promise<unknown>;

// 主机和仓库来自用户在本机的绑定。模型没有传入 URL、命令、令牌或任意 API 路径的入口。
export const glab:Reader=async(host,path,signal)=>{
  signal.throwIfAborted();
  const env={...process.env,GLAB_NO_PROMPT:"1",NO_COLOR:"1"};
  // 使用 glab 已登录的主机账号，避免把环境中另一台主机的凭据带到新绑定。
  for(const key of ["GITLAB_TOKEN","GITLAB_ACCESS_TOKEN","OAUTH_TOKEN","CI_JOB_TOKEN","GITLAB_HOST","GITLAB_API_HOST"]) {
    Reflect.deleteProperty(env,key);
  }
  try {
    const options={env,signal,cwd:tmpdir(),windowsHide:true,maxBuffer:4*1024*1024,timeout:18000};
    const {hostname,port}=new URL("https://"+host);
    // glab --hostname 不接受端口。自建站点通过 glab 登录时的 api_host 指定自定义端口。
    if(port) {
      const configured=await exec("glab",["config","get","api_host","--host",hostname],options);
      if(configured.stdout.trim().toLowerCase()!==host) {
        throw new Error("请用 glab auth login 的 --api-host 配置与仓库一致的端口。");
      }
    }
    const {stdout}=await exec("glab",["api",path,"--hostname",hostname,"--method","GET","--output","json"],options);
    return JSON.parse(stdout);
  } catch(error) {
    signal.throwIfAborted();
    if(error instanceof Error && error.message.startsWith("请用 glab auth login")) throw error;
    const e=error as {code?:string;stderr?:string};
    if(e.code==="ENOENT") throw new Error("未找到 glab，请先安装 GitLab CLI。");
    const status=e.stderr?.match(/\b(401|403|404|429)\b/)?.[0];
    if(status==="429") throw new Error("GitLab 已限流，请稍后再试。");
    if(status==="404") throw new Error("GitLab 未找到仓库、分支或记录，请核对地址和可见权限。");
    if(status) throw new Error("GitLab 登录失效或权限不足，请核对 glab 登录账号和 read_api 权限。");
    throw new Error("GitLab 读取失败，请核对 glab 登录、仓库地址和网络。");
  }
};

export function excerpt(value:unknown,limit=120) {
  if(typeof value!=="string") return "";
  if(containsCredentials(value)||/\bglpat-[\w-]+|:\/\/\S+:\S+@/i.test(value)) return "（已隐藏可能含凭据的内容）";
  return value.replace(/\s+/g," ").trim().slice(0,limit);
}

type RecordData=Record<string,unknown>;
function object(value:unknown):RecordData {
  if(!value||typeof value!=="object"||Array.isArray(value)) throw new Error("GitLab 数据结构异常。");
  return value as RecordData;
}
function username(value:unknown) {
  return value ? excerpt(object(value).username,60) : "";
}
function users(value:unknown) {
  return Array.isArray(value)?value.map(username).filter(Boolean).slice(0,5):[];
}
function positive(id:unknown) {
  if(typeof id!=="number"||!Number.isSafeInteger(id)||id<1) throw new Error("GitLab 编号无效。");
  return id;
}

export type Kind="issues"|"merge_requests";
export type State="opened"|"closed"|"merged"|"all";
export type Role="all"|"author"|"assignee"|"reviewer";
export function gitlabClient(repo:Repository, signal:AbortSignal, read:Reader=glab) {
  const url=new URL(repo.url);
  const root="projects/"+encodeURIComponent(url.pathname.slice(1));
  const get=(path:string)=>read(url.host,path,signal);
  let me:Promise<number>|undefined;
  const userId=()=>me??=get("user").then(result=>positive(object(result).id));
  async function list<T>(path:string,params:Record<string,string>,map:(item:RecordData)=>T,limit=10) {
    const qs=new URLSearchParams({...params,per_page:String(limit+1)});
    const result=await get(root+"/"+path+"?"+qs);
    if(!Array.isArray(result)) throw new Error("GitLab 未返回列表，无法判断是否有记录。");
    return {items:result.slice(0,limit).map(item=>map(object(item))),more:result.length>limit};
  }
  return {
    async check(){
      const project=object(await get(root));
      if(typeof project.path_with_namespace!=="string" ||
         project.path_with_namespace.toLowerCase()!==url.pathname.slice(1).toLowerCase()) {
        throw new Error("GitLab 返回的项目与绑定地址不符，请核对仓库。");
      }
      return {project:project.path_with_namespace,defaultBranch:excerpt(project.default_branch)};
    },
    async commits(days:number,limit=10) {
      const since=new Date(Date.now()-days*86400000).toISOString();
      const params:Record<string,string>={since};
      if(repo.branch) params.ref_name=repo.branch;
      const page=await list("repository/commits",params,row=>{
        if(typeof row.id!=="string"||!/^[0-9a-f]{7,64}$/i.test(row.id)) throw new Error("GitLab 提交编号异常。");
        return {sha:row.id.slice(0,10),title:excerpt(row.title),author:excerpt(row.author_name,50),
          time:excerpt(row.committed_date),url:repo.url+"/-/commit/"+row.id};
      },limit);
      return {since,branch:repo.branch||"默认分支",...page};
    },
    async tickets(kind:Kind,state:State,role:Role,limit=10) {
      if(kind==="issues"&&(role==="reviewer"||state==="merged")) throw new Error("Issue 不支持评审人或已合并筛选。");
      const params:Record<string,string>={scope:"all",state,order_by:"updated_at",sort:"desc"};
      if(role!=="all") params[role+"_id"]=String(await userId());
      return list(kind,params,row=>{
        const iid=positive(row.iid);
        return {ref:(kind==="issues"?"#":"!")+iid,iid,title:excerpt(row.title),state:excerpt(row.state,24),
          author:username(row.author),assignees:users(row.assignees),updated:excerpt(row.updated_at),
          ...(kind==="issues"?{due:excerpt(row.due_date)}:{reviewers:users(row.reviewers),draft:row.draft===true,
            source:excerpt(row.source_branch,60),target:excerpt(row.target_branch,60)}),
          url:repo.url+"/-/"+kind+"/"+iid};
      },limit);
    },
    async comments(iid:number,limit=10) {
      const path="merge_requests/"+positive(iid)+"/notes";
      const result=await list(path,{order_by:"created_at",sort:"desc"},row=>({
        system:row.system===true,author:username(row.author),text:excerpt(row.body,300),time:excerpt(row.created_at),
        resolved:row.resolvable===true && typeof row.resolved==="boolean"?row.resolved:null,
        url:repo.url+"/-/merge_requests/"+iid+"#note_"+positive(row.id)
      }),limit);
      return {ref:"!"+iid,items:result.items.filter(row=>!row.system),more:result.more};
    },
  };
}
