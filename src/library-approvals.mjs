import { approvalFailure, approvalText } from './approval.mjs';

export function createLibraryApprovals({ libraryBooking, account, refresh }) {
  const libraryApprovals = new Map();
  async function prepareBooking(data) {
    const result=await account.read(()=>libraryBooking.prepare(data));
    if(result.state!=='ready') return result;
    for(const [id,item] of libraryApprovals) if(item.expiry<=Date.now()) libraryApprovals.delete(id);
    const message='等待本人确认，尚未提交。';
    libraryApprovals.set(result.planId,{plan:result.plan,digest:result.digest,expiry:Date.parse(result.plan.expiresAt),busy:false,message});
    return {...result,message};
  }
  async function bookingStatus({planId}) {
    const approval=libraryApprovals.get(planId);
    if(approval?.busy) return {state:'busy',planId,message:'正在处理此预约，请勿重复提交。'};
    const result=await account.read(()=>libraryBooking.status({planId}));
    if (result.state === 'verified' && result.plan?.date) refresh(result.plan.date);
    if(result.state!=='ready') return result;
    if(!approval || libraryApprovals.get(planId)!==approval || approval.expiry<=Date.now()) {
      return {state:'expired',planId,message:'预约草稿已失效，没有提交。请重新核对时段。'};
    }
    return {...result,message:approval.message};
  }
  const reservations=({date})=>account.read(()=>libraryBooking.reservations({date}));

  async function confirmBooking({planId},approve,signal) {
    const draft=await bookingStatus({planId});
    if(draft.state!=='ready') return draft;
    const approval=libraryApprovals.get(planId);
    if(!approval || approval.expiry<=Date.now()) return bookingStatus({planId});
    if(approval.busy) return {state:'busy',planId,message:'正在处理此预约，请勿重复提交。'};
    const approvalSignal=AbortSignal.any([signal,account.signal]);
    const p=approval.plan;
    approval.busy=true;
    try {
      const decision=await approve('library',[
        `场地：西区图书馆 · ${approvalText(p.resource.devName)}`,
        `位置：${approvalText(p.resource.labName||'未提供')}`,
        `时段：${p.begin} 至 ${p.end}（北京时间）`,
        `人数：${p.people}（含本人）`,
        `其他参加者：${p.participants.map(approvalText).join('、')||'无'}`,
        `用途：${approvalText(p.purpose)}`
      ].join('\n'),approvalSignal);
      if(approvalSignal.aborted || libraryApprovals.get(planId)!==approval || approval.expiry<=Date.now()) {
        return {state:'expired',planId,message:'确认已失效，没有提交。'};
      }
      if(decision!=='approved') {
        approval.message=approvalFailure(decision);
        return {state:decision,planId,requestSent:false,message:approval.message};
      }
      try {
        const result = await libraryBooking.confirm({planId,digest:approval.digest,authorized:true},approvalSignal);
        if (result.state === 'verified' && !approvalSignal.aborted) refresh(p.date);
        return result;
      } finally { libraryApprovals.delete(planId); }
    } finally { approval.busy=false; }
  }

  return { prepare: prepareBooking, status: bookingStatus, reservations, confirm: confirmBooking,
    clear: () => libraryApprovals.clear() };
}
