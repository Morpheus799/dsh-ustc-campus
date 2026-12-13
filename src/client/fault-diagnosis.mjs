import { DESKTOP_FAULT_TOOLS, FAULT_CATEGORIES, agendaDiagnostic } from '../faults.mjs';

export async function openFaultDiagnosis({ sessions, uiWorkspace }, tool, fault) {
  const kind = fault?.category;
  if (fault?.reportable !== true || !DESKTOP_FAULT_TOOLS.includes(tool) || !FAULT_CATEGORIES.includes(kind)) return;

  const agenda = tool === 'desktop_agenda' ? agendaDiagnostic(fault) : null;
  const prompt = [
    `请排查科大校园工作台故障：入口 ${tool}，故障类别 ${kind}。`,
    ...(agenda ? [`子来源：${agenda.label}（${agenda.source}），故障码：${agenda.code}。${agenda.message}`] : []),
    '可以只读查看能访问的本机插件源码、版本、运行状态和相关日志，必要时问我补充。不要搜集凭据；不要修改文件、重启或更新软件，也不要用提交作业、报名、预约等写操作复现。若提交结果不明，只核对官方记录，不要重交。',
    '请区分已确认和未确认的结论，整理现象、脱敏证据和复现步骤。公开草稿不能包含个人信息、账号、Cookie、密钥、对话原文、原始日志、本机路径或真实业务记录；用通用例子代替。',
    '先把草稿给我看并问我是否愿意报给作者。我同意后才可调用 campus_report_issue（mode=bug）；仍须让我在工具确认框核对即将公开的全文。不要用其他方式发送，不要在拒绝或发送结果不明后重试。'
  ].join('\n\n');

  // Passing no session ID asks the host for a fresh session, not an existing blank draft.
  const id = await sessions.create();
  await sessions.using(id, { source: 'campus-diagnosis' }, async ({ binding }) => {
    const result = await binding.session.prompt([{ type: 'text', text: prompt }], 'queue');
    if (!result.ok) throw new Error('DSH did not accept the diagnostic prompt');
    uiWorkspace.openSession(id);
  });
}
