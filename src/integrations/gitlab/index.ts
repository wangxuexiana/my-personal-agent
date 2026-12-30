import {int,obj,oneOf,opt} from "@earendil-works/pi-schema";
import {action} from "../../tools/action.ts";
import type {Integration} from "../index.ts";
import {gitlabBinding,type Repository} from "./binding.ts";
import {glab,gitlabClient,type Reader} from "./client.ts";
import {workBrief,renderBrief,type FeishuSources} from "./briefing.ts";

const days=opt(int({minimum:1,maximum:30,description:"最近多少个 24 小时，最多 30 天"}));
const roles=["all","author","assignee","reviewer"] as const;
export function createGitlabIntegration(read:Reader=glab,feishu?:FeishuSources) {
  const integration:Integration={
    name:"gitlab",tools:[],
    projectTools(project,store) {
      const {repo,revision}=gitlabBinding(store,project);
      if(!repo) return [];
      function check(signal:AbortSignal) {
        signal.throwIfAborted();
        if(gitlabBinding(store,project).revision!==revision) throw new Error("仓库绑定已改变，请重新打开当前对话。");
      }
      const guarded:Reader=async(host,path,signal)=>{
        check(signal);
        const data=await read(host,path,signal);
        check(signal);
        return data;
      };
      const client=(signal:AbortSignal)=>gitlabClient(repo,signal,guarded);
      // 让审查层按本次实际涉及的来源检查单项禁用和拒绝记录。
      const reads = ({scope}:Record<string,unknown>) => [
        "gitlab_commits","gitlab_merge_requests","gitlab_issues","gitlab_mr_comments",
        ...(feishu && scope!=="gitlab" ? [
          "feishu_today_agenda",
          ...(repo.topic ? ["feishu_search_docs"] : []),
          ...(repo.topic && repo.chatId ? ["feishu_search_messages"] : []),
        ] : []),
      ];
      return [
        action("gitlab_commits","查询 GitLab 提交","查当前项目绑定分支最近的提交，默认 7 天，最多 10 条。",obj({days}),
          ({days},signal)=>client(signal).commits(days??7)),
        action("gitlab_merge_requests","查询 GitLab 合并请求",
          "查当前项目最近更新的 MR。role 选 author 我创建、reviewer 指定我评审、assignee 分配给我、all 全部。默认开放状态。",
          obj({role:opt(oneOf(roles)),state:opt(oneOf(["opened","merged","closed","all"]))}),
          ({role,state},signal)=>client(signal).tickets("merge_requests",state??"opened",role??"all")),
        action("gitlab_issues","查询 GitLab Issue","查当前项目最近更新的 Issue。默认开放，assignee 表示分给我，author 表示我创建。",
          obj({role:opt(oneOf(["all","assignee","author"])),state:opt(oneOf(["opened","closed","all"]))}),
          ({role,state},signal)=>client(signal).tickets("issues",state??"opened",role??"all")),
        action("gitlab_mr_comments","查询 GitLab 评审评论",
          "按当前项目 MR 编号查最近 10 条记录中的人工评论，resolved 为空表示状态未知，不推断修改已完成。",
          obj({iid:int({minimum:1,maximum:2147483647,description:"项目内合并请求的数字编号，来自用户或查询结果"})}),
          ({iid},signal)=>client(signal).comments(iid)),
        Object.assign(action("gitlab_work_brief","生成项目工作简报",
          "用户要求工作简报或汇总跨应用项目进展时调用。查本项目提交、个人 MR、评审评论、分给本人的 Issue"+
          (feishu?"，默认包括本人飞书今日主日历、已配置主题的文档和绑定群消息。只查 GitLab 时必须设 scope 为 gitlab":"")+
          "。默认回看 2 天。标明读取失败和范围，按编号关联并附来源，不得推断未提交或未完成。",
          obj({days,scope:opt(oneOf(["gitlab","combined"]))}),async({days,scope},signal)=>{
            check(signal);
            const result=await workBrief(repo,days??2,signal,guarded,scope==="gitlab"?undefined:feishu);
            check(signal);
            // 保留完整来源，避免通用工具输出上限把 JSON 截成半个对象。
            return JSON.stringify(result).length<=12000 ? result : renderBrief(result);
          },55000),{reads}),
      ];
    }
  };
  return Object.assign(integration,{
    check:(repo:Repository,signal:AbortSignal)=>gitlabClient(repo,signal,read).check(),
    preview:(repo:Repository,signal:AbortSignal)=>workBrief(repo,2,signal,read,feishu),
  });
}
export type GitlabIntegration=ReturnType<typeof createGitlabIntegration>;
export function gitlabIntegration(items:readonly Integration[]|undefined) {
  return items?.find((i):i is GitlabIntegration=>i.name==="gitlab" && "preview" in i && "check" in i);
}
