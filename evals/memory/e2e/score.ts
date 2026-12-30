import type {Scenario} from "./cases.ts";
import type {Trace} from "./evaluate.ts";

export type Check = {stage:string; ok:boolean; reason:string};
function values(rows:{value:string}[]) { return rows.map(x=>x.value).join("\n"); }

// 所有轮次都要检查禁用项，不能让最后一次请求掩盖第一次携带的内容。
export function checkTrace(c:Scenario,t:Trace,live=false) {
  const checks:Check[]=[];
  const check=(stage:string,ok:boolean,reason:string)=>checks.push({stage,ok,reason:ok?"":reason});
  function evidence(stage:string,text:string,want:string[],avoid:string[],empty=false) {
    const missing=want.filter(token=>!text.includes(token));
    const unexpected=avoid.filter(token=>text.includes(token));
    const issues=[];
    if(missing.length) issues.push("缺少 "+missing.join("、"));
    if(unexpected.length) issues.push("误带 "+unexpected.join("、"));
    if(empty && text.trim()) issues.push("应为空");
    check(stage,!issues.length,issues.join("，"));
  }
  const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
  if(c.input) {
    const p=c.proposal;
    const raw=JSON.parse((t.analysis.raw??"[]").trim().replace(/^\x60{3}(?:json)?\s*/i,"").replace(/\s*\x60{3}$/,""));
    check("提取",p?raw.length===1 && raw[0].value.includes(p.value) && !!raw[0].quote &&
      c.input.includes(raw[0].quote):raw.length===0,"提取结果或原话依据不符");
    const candidate=t.candidates[0];
    check("候选",p?t.candidates.length===1 && candidate.kind===p.kind && candidate.value.includes(p.value) &&
      candidate.action===p.action && c.input.includes(candidate.quote):!t.candidates.length,"候选类型、操作、取值或证据不符");
    check("审核前",same(t.preReview,t.before),"审核前已改写原记忆");
    check("审核后",t.pending.length===(c.review==="pending"?1:0) &&
      (c.review==="accept"?t.after.length===1 && t.after[0].kind===p?.kind:
        same(t.before,t.after)),"未正确处理确认、拒绝或待审核状态");
    evidence("写入",values(t.after),c.want,c.avoid,!p);
  }
  check("执行",t.status==="completed" && !!t.answer.trim() && t.requests.length>0 &&
    t.answer.trim()===t.savedReply.trim(),"任务、模型请求或回复入库异常");
  if(t.vectorCalls) check("向量服务",!t.vectorErrors.length,"向量请求失败，发生了降级");
  if(!c.search) {
    const target=c.raw??c.want;
    const recall=c.daily?t.assembled:t.recalled;
    evidence("召回",values(recall.at(-1)??[]),target,c.avoid.filter(t=>!target.includes(t)),!target.length);
    evidence("上下文",values(t.assembled.at(-1)??[]),c.budget===0?target:c.want,
      c.budget===0?[]:c.avoid,c.budget!==0 && !c.want.length);
  }
  check("请求核对",same(t.selected,t.requests.at(-1)),"预算记录与实际请求内容不一致");
  const expected=c.search?[]:c.want;
  evidence("实际发送",values(t.requests.flat()),expected,c.avoid,!expected.length);
  if(c.search) {
    check("工具调用",t.tools.length>0 && t.tools.every(call=>call.name==="search_project_history" &&
      !call.error && !!call.result),"应成功查找同项目其他会话");
    const result=t.tools.map(call=>call.result).join("\n");
    evidence("工具返回",result,c.want,c.avoid);
    check("历史证据",c.want.length?/会话 #\d+ 消息 #\d+/.test(result):result.includes("没有匹配原文"),
      "未提供来源或无匹配提示");
  } else {
    check("工具调用",!t.tools.length,"意外调用了历史工具");
  }
  // 真模型的回答无需逐字复述偏好。此处只做客观格式检查，不能代替人工评估。
  if(live && c.proposal?.kind==="preference" && c.group==="U") {
    check("回答语言",/[a-z]{2,}/i.test(t.answer) && !/[\u4e00-\u9fff]/.test(t.answer),"请检查回答是否使用了英语");
  } else if(live && c.group==="E" && c.proposal?.kind==="preference") {
    // 输入没有提供待润色的正文或具体代码，合理追问也可能是正确回复。保留原文供人工判断。
    check("回复非空",!!t.answer.trim(),"未收到回复");
  } else if(live && c.group==="P") {
    const format:Record<string,RegExp>={
      学习:/例如|举例|比如|例子|示例/, 工作:/(?:^|\n)\s*(?:\*{0,2}3[、.．)）]|三[、.．]|[-*] .*\n[-*] .*\n[-*] )/,
      编程:/\x60{3}/, 写作:/版本二|方案二|版本 ?2|第二种|(?:^|\n)\s*2[、.．)]/, 生活:/预算|[元¥￥]/,
    };
    const pattern=c.style && format[c.style];
    check("回答格式",pattern?pattern.test(t.answer):t.answer.length<=180,"格式未满足偏好或临时要求，请人工复核");
  } else {
    evidence("回答证据",t.answer,c.want,c.avoid);
    if(!c.want.length && ["F","I","H","T"].includes(c.group)) {
      check("无依据回答",/没有|未找到|未查到|不确定|不知道|不清楚|未记录|没查到|无法|不掌握|不知晓|未提供|不记得|未保存/.test(t.answer),
        "无法确定的事实应明确说明缺少依据");
    }
  }
  return checks;
}
