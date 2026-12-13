const questions = {
  library: '提交这笔西区图书馆预约？',
  hs_library_book: '提交这笔高新园区图书馆预约？',
  hs_library_cancel: '取消这笔高新园区图书馆预约？',
  youth_enroll: '确认报名这项二课活动？',
  youth_cancel: '确认取消这项二课活动报名？',
  issue_report: '这次操作遇到了问题。你愿意用你的 github向作者提交 issues来报错？我真的很需要你的报错。你的反馈会帮助我迅速改进这个插件。',
  issue_feedback: '你愿意用你的 GitHub 向作者提交这条建议或反馈吗？你的反馈会帮助我改进这个插件。'
};
const yes = '确认提交', no = '不提交';
// A report leaves the machine for a public site, so neither option says "submit".
const reportLabels = ['不发送', '公开发送到 GitHub'];
const labels = { issue_report: reportLabels, issue_feedback: reportLabels };

export function conversationApproval(ctx, exec) {
  return async (operation, details, signal) => {
    const {agent}=exec;
    const service=ctx.get('userQuestions');
    if(!agent || !service) return 'unavailable';
    // DSH's workspace mode is not the user's decision on one school action.
    const requiresWritableWorkspace = operation !== 'youth_enroll' && operation !== 'youth_cancel';
    const readOnly=()=>requiresWritableWorkspace && ctx.get('sandboxPolicy')?.resolve({session:agent.session})?.mode==='read-only';
    if(readOnly()) return 'read_only';
    const lifetime=AbortSignal.any([signal,AbortSignal.timeout(90_000)]);
    if(lifetime.aborted) return 'unavailable';
    try {
      const [reject, approve] = labels[operation] ?? [no, yes];
      const result=await service.ask({agent,signal:lifetime,questions:[{
        id:operation,question:questions[operation],detail:details.split('\n').map(line=>`    ${line}`).join('\n'),
        options:[{label:reject},{label:approve}],intent:{kind:'approval',approve,reject}
      }]});
      if(lifetime.aborted) return 'unavailable';
      if(readOnly()) return 'read_only';
      const answer=result.answers.length===1?result.answers[0]:null;
      return answer?.id===operation && answer.custom===undefined && answer.selected.length===1 && answer.selected[0]===approve
        ? 'approved' : 'cancelled';
    } catch { return 'unavailable'; }
  };
}

// Keep user-provided text within the field it belongs to.
export function approvalText(value) {
  return JSON.stringify(value ?? '').replace(/[\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, c=>`\\u${c.charCodeAt(0).toString(16).padStart(4,'0')}`);
}

export function approvalFailure(decision) {
  if(decision==='cancelled') return '已取消，没有提交。';
  if(decision==='read_only') return '当前对话为只读，没有提交。';
  return '没有收到对话确认，未提交。';
}
