import type {Runtime} from "../../app/runtime.ts";
import type {Commands} from "../router.ts";
import {renderBrief} from "../../integrations/gitlab/briefing.ts";

export function registerGitlabCommands(commands:Commands,runtime:Runtime) {
  commands.idle("/gitlab",async({args,name})=>{
    const gitlab=runtime.gitlab;
    if(!gitlab) throw new Error("GitLab 未加载。");
    const {revision,repo}=gitlab.binding();
    if(!name) return console.log("当前项目",runtime.current.project,repo??"未绑定 GitLab");
    if(name==="bind"&&args[1]) {
      const [,url,branch,chatId,...topic]=args;
      gitlab.configure(revision,{url,branch:branch==="-"?"":branch,chatId:chatId==="-"?"":chatId,topic:topic.join(" ")});
      return console.log("已绑定当前项目，输入 /gitlab check 核对仓库。");
    }
    if(args.length===1 && name==="off") {
      gitlab.configure(revision,null);
      return console.log("已解除当前项目的绑定。");
    }
    if(args.length===1 && (name==="check"||name==="brief")) {
      const data=await gitlab.query(name,revision);
      return console.log("scope" in data?renderBrief(data):data);
    }
    console.log("用法：/gitlab bind 仓库URL [分支或-] [群ID或-] [主题]，或 /gitlab check|brief|off");
  });
}
