import { join } from 'node:path';
import { openCampus } from './state.mjs';
import { MAX_ICS } from './local-agenda.mjs';
import { createAccountLifecycle } from './account-lifecycle.mjs';
import { createFeedProfile } from './feed-profile.mjs';
import { createLibraryApprovals } from './library-approvals.mjs';
import { createSchool } from './school.mjs';
import { SchoolTotpError } from './school-totp.mjs';
import { localMidnight } from './calendar.mjs';
import { createSchoolVault } from './school-vault.mjs';
import { createYouth, localTime } from './youth.mjs';
import { createAccountData } from './account-data.mjs';
import { createYouthActions } from './youth-actions.mjs';
import { BbError, createBb } from './bb.mjs';
import { createBbActions } from './bb-actions.mjs';
import { BbTodoError } from './bb-todos.mjs';
import { createGrades, GradesError } from './grades.mjs';
import { createLibrarySpaces } from './library-spaces.mjs';
import { createLibraryBooking } from './library-booking.mjs';
import { createHsLibrary } from './hs-library.mjs';
import { createExams, ExamsError } from './exams.mjs';
import { createCampusTransit } from './campus-transit.mjs';
import { createTrainingPlan } from './training-plan.mjs';
import { createPlanner } from './planning.mjs';
import { createNotifAi } from './notifai.mjs';
import { createUpdater, readPackageInfo } from './updater.mjs';
import { CampusInputError, classifyError, makeFault } from './faults.mjs';

const BB_UPLOAD_LIMIT = 51 * 1024 * 1024;

async function readBoundedBody(request, limit) {
  const reader = request.body?.getReader();
  if (!reader) throw new CampusInputError('请求为空');
  const parts = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw new CampusInputError('请求太大');
      parts.push(value);
    }
  } finally { await reader.cancel().catch(()=>{}); }
  return parts;
}

async function readBbMaterials(request, type) {
  const parts=await readBoundedBody(request,BB_UPLOAD_LIMIT);
  let form;
  try { form=await new Response(new Blob(parts),{headers:{'content-type':type}}).formData(); }
  catch { throw new CampusInputError('无法解析附件表单'); }
  const files=form.getAll('files');
  if (!files.length || files.length>10 || files.some(file=>typeof file==='string'||file.size===0)
    || files.reduce((sum,file)=>sum+file.size,0)>50*1024*1024) throw new CampusInputError('请选择 1–10 个非空附件，总计最多 50 MiB');
  return {
    id:form.get('id'), comment:form.get('comment')??'', resubmit:form.get('resubmit')==='on', allowLate:form.get('allowLate')==='on',
    files:await Promise.all(files.map(async file=>({filename:file.name,data:Buffer.from(await file.arrayBuffer())})))
  };
}

export const inject = ['profileContext'];
export function apply(ctx, config) {
  const dir = join(ctx.profileContext.dir, 'ustc-campus');
  const { setAccountOwner, ...campus } = openCampus(dir);
  const account = createAccountLifecycle({
    clearDrafts() {
      bbActions.clear();
      booking.clear();
      hsLibrary.clear();
      youthActions.clear();
    },
    clearPersonalData() {
      try { setAccountOwner(null); }
      finally {
        profile.clear();
        personal.invalidate();
      }
    }
  });
  const { read: readForAccount, refreshOnVerified } = account;
  const school = createSchool({ dir, vault: createSchoolVault(dir),
    invalidateAccountData: account.invalidate, onAccountVerified: setAccountOwner });
  setAccountOwner(school.feedAccountKey());
  const bb = createBb({ withSchoolContext: school.withSchoolContext });
  const bbActions=createBbActions({bb});
  const youth = createYouth({withSchoolContext:school.withSchoolContext});
  const youthActions = createYouthActions({withSchoolContext:school.withSchoolContext});
  const libraryBooking = createLibraryBooking({withSchoolContext:school.withSchoolContext,dataDir:dir});
  const hsLibrary = createHsLibrary({withSchoolContext:school.withSchoolContext});
  const personal = createAccountData({ dir, school, youth, bb, libraryBooking, hsLibrary,
    currentEpoch: account.currentEpoch,
    onYouthRegistrations: campus.syncYouthRegistrationSnapshot,
    createExams: cache => createExams({ withSchoolContext: school.withSchoolContext, cache }) });
  const { exams } = personal;
  const notifai = createNotifAi({ dir, recommender: campus.recommender,
    recommendationContext: () => campus.recommendationContext(personal.courseTitles(), reconcileIdentity()),
    localRevision: campus.localRevision,
    mutateItem: campus.mutateItem,
    findTodo: id => campus.findItems({ id }).items.find(item => item.kind === 'task')
  });
  const updater = config?.selfUpdate === false ? null : createUpdater({ ctx, dir, beforeReplace: () => school.prepareReplacement() });
  const localOps = new Map([
    ['notifai-list', notifai.list], ['notifai-sync', notifai.sync], ['notifai-detail', notifai.detail],
    ['notifai-bookmark', notifai.bookmark], ['notifai-to-todo', notifai.toTodo], ['notifai-feedback', notifai.feedback],
    ['plugin-info', updater?.info ?? (() => ({ ...readPackageInfo(), selfUpdate: false }))]
  ]);
  if (updater) {
    localOps.set('plugin-set-beta', updater.setBeta);
    localOps.set('plugin-check-update', updater.checkUpdate);
    localOps.set('plugin-apply-update', updater.applyUpdate);
  }
  const grades = createGrades({withSchoolContext:school.withSchoolContext, cache:personal.cache});
  const librarySpaces = createLibrarySpaces({withSchoolContext:school.withSchoolContext});
  const trainingPlan = createTrainingPlan({
    withSchoolContext: school.withSchoolContext,
    readGrades: async () => {
      const state = school.status().state;
      if (state !== 'connected' && state !== 'pending' && !school.ownsCachedData()) {
        return { state: 'not_connected' };
      }
      try {
        return await grades.read({ trainTypeId: 1, includeDetails: true });
      } catch (error) {
        if (error?.code === 'not_found') return { state: 'not_applicable' };
        throw error;
      }
    },
    readSelectedCourses: personal.selectedCourses,
    currentEpoch: account.currentEpoch
  });
  const transit = createCampusTransit({ dir });
  const booking = createLibraryApprovals({ libraryBooking, account,
    refresh: date => personal.refreshReservations('west', date) });
  const profile = createFeedProfile({ campus, school, personal, transit, trainingPlan, account, sourceLabels: notifai.sourceLabels });
  const { reconcileIdentity, refreshIdentity, readFeedProfile, recordFeedFeedback, queryFeed, refreshFeed } = profile;

  function verifiedYouth(result) {
    const accountKey = school.feedAccountKey();
    if (accountKey && Number.isFinite(result.verifiedAt)) {
      const { itemId, title, holdStart, holdEnd, seriesKey } = result.plan;
      if (result.action === 'cancel') {
        campus.cancelYouthRegistration({ accountKey, itemId, verifiedAt: result.verifiedAt });
      } else if (result.action === 'enroll') {
        campus.syncYouthRegistrationSnapshot({ accountKey, complete: false, readAt: result.verifiedAt,
          items: [{ itemId, title, start: localTime(holdStart)?.epoch, end: localTime(holdEnd)?.epoch, seriesKey }] });
      }
    }
    personal.refreshEnrollment();
  }

  function prepareYouthAction({ action, itemId }) {
    const prepare = action === 'enroll' ? youthActions.prepareEnroll : action === 'cancel' ? youthActions.prepareCancel : null;
    if (!prepare) throw new CampusInputError('请选择报名或取消报名。');
    return readForAccount(() => prepare({ itemId, channel: 'desktop' }), '学校账号已切换，请重新准备。');
  }

  function confirmYouthAction({ planId, digest }) {
    return readForAccount(() => refreshOnVerified(
      youthActions.confirm({ planId, digest, channel: 'desktop' }, undefined, account.signal), verifiedYouth
    ), '学校账号已切换，无法继续核对此计划。');
  }

  async function submitBb(operation) {
    const result = await readForAccount(() => operation(account.signal));
    if (result.state === 'submitted') personal.refreshAssignments();
    return result;
  }

  function canUseDemo() {
    return !school.ownsCachedData() && school.status().state === 'signed_out';
  }

  async function dispatchOwner(op,data) {
    const localOp = localOps.get(op);
    if (localOp) return localOp(data);
    if(op==='agenda-local') return campus.agenda({ ...data, includeDemo: false });
    if(op==='demo-agenda') {
      if (!canUseDemo()) throw new CampusInputError('示例日程只在未登录学校账号时使用。');
      if (typeof data.enabled !== 'boolean') throw new CampusInputError('请选择导入或移除示例日程。');
      return campus.setDemoAgenda(data.enabled);
    }
    if(op==='agenda') {
      campus.validateAgendaRange(data.from, data.through);
      const epoch = account.currentEpoch();
      const { schoolEntries, ...metadata } = await personal.agenda(data);
      if (epoch === account.currentEpoch()) refreshIdentity();
      const accountState = school.status().state;
      const demoAvailable = accountState === 'signed_out' && !school.ownsCachedData();
      const range = { from: data.from, through: data.through, includeDemo: demoAvailable };
      if (epoch !== account.currentEpoch()) {
        const unavailable = { state: 'not_connected', complete: false };
        return { ...campus.agenda(range), localTasks: campus.localTaskBoard(), demoAvailable, accountState, school: { state: accountState, complete: false },
          exams: unavailable, assignments: { ...unavailable, open: [], completed: [] }, reservations: { count: 0, complete: false },
          youth: { ...unavailable, verifiedCount: 0 }, stale: false, syncing: false, cachedAt: null };
      }
      return { ...campus.agenda(range, { schoolEntries }), localTasks: campus.localTaskBoard(), ...metadata, demoAvailable, accountState };
    }
    if(op==='bb-todo') {
      const epoch = account.currentEpoch();
      const result = personal.mutateAssignment(data);
      if(epoch!==account.currentEpoch()) throw new CampusInputError('学校账号已切换，请重新打开日程');
      return result;
    }
    if(op==='item-mutate' && data.action==='remove' && typeof data.id==='string' && /^(?:school|youth|library)_/.test(data.id)) {
      const epoch = account.currentEpoch();
      localMidnight(data.date);
      const { schoolEntries } = await personal.agenda({ from: data.date, through: data.date });
      if(epoch!==account.currentEpoch()) throw new CampusInputError('学校账号已切换，请重新打开日程');
      return campus.mutateItem(data,{schoolEntries,includeSchool:true});
    }
    if(op==='item-find') return campus.findItems(data,{includeSchool:true});
    if(op==='item-mutate') return campus.mutateItem(data,{includeSchool:true});
    if (op === 'school-install-browser') {
      if (data.confirm !== true) throw new CampusInputError('请先确认下载专用 Chromium');
      if (school.status().reason !== 'browser_missing') throw new CampusInputError('请先重新核对浏览器状态');
      return school.installBrowser();
    }
    if(op==='school-logout') return school.logout();
    if(op==='school-login') {
      const result = await school.login({ manual: data.manual === true });
      refreshIdentity();
      return result;
    }
    if(op==='bb-login') return school.openBlackboardLogin();
    if(op==='school-credentials-save') return school.saveCredentials(data);
    if(op==='school-totp-import') return school.importTotp(data);
    if(op==='school-totp-remove') return school.removeTotp();
    if(op==='school-totp-export') return school.exportTotp();
    if(op==='school-totp-test') return school.testTotp();
    if(op==='school-totp-enroll-browser') return school.startTotpEnrollment();
    if(op==='school-totp-enroll-status') return school.totpEnrollmentStatus();
    if(op==='school-totp-enroll-cancel') return school.stopTotpEnrollment();
    if(op==='bb-requests') return bbActions.list();
    if(op==='grade-terms') return grades.terms();
    if(op==='grade-read') return grades.read(data);
    if(op==='plan-read') {
      const opened = trainingPlan.read();
      refreshIdentity(() => opened);
      return opened;
    }
    if(op==='school-exams') return exams.read(data);
    if(op==='campus-shuttle') return transit.read({ ...data, autoResolve: true });
    if(op==='library-space-categories') return librarySpaces.categories();
    if(op==='library-space-availability') return librarySpaces.availability(data);
    if(op==='library-booking-prepare') return booking.prepare(data);
    if(op==='library-booking-status') return booking.status(data);
    if(op==='library-booking-reservations') return booking.reservations(data);
    if(op==='library-booking-unresolved') return readForAccount(libraryBooking.unresolved);
    if(op==='youth-detail') return readForAccount(() => youth.getActivityDetail({ itemId: data.itemId }));
    if(op==='youth-list') {
      const { mode, keyword, page, pageSize } = data;
      return readForAccount(() => youth.listActivities({ mode, keyword, page, pageSize }));
    }
    if(op==='youth-credits') return readForAccount(() => youth.readCredits({ page: data.page, pageSize: data.pageSize }));
    if(op==='youth-prepare') return prepareYouthAction(data);
    if(op==='youth-status') return readForAccount(() => refreshOnVerified(youthActions.status({ planId: data.planId }), verifiedYouth));
    if(op==='youth-confirm') return confirmYouthAction(data);
    if(op==='feed') return queryFeed({ ...data, searchChannel: 'feed' });
    if(op==='refresh') {
      await refreshFeed({ force: data.force === true });
      return queryFeed({ ...data, recordSearch: false });
    }
    if(op==='feed-feedback') return recordFeedFeedback(data);
    if(op==='feed-profile') return readFeedProfile();
    if(op==='feed-profile-identity') return profile.changeIdentity(data);
    if(op==='feed-tune') {
      if (data.action !== 'undo') throw new CampusInputError('请通过对话工具调整单个话题。');
      return campus.undoFeedTopicAdjustment(data);
    }
    if(op==='feed-custom-list') return campus.listCustomFeeds();
    if(op==='feed-custom-add') {
      const added = campus.addCustomFeed(data);
      await campus.refresh({ force: false }).catch(() => {});
      return { ...added, subscriptions: campus.listCustomFeeds() };
    }
    if(op==='feed-custom-remove') return { ...campus.removeCustomFeed(data), subscriptions: campus.listCustomFeeds() };
    return dispatch(campus,school,op,data);
  }
  const plan = createPlanner({
    async readAgenda({from,through,refresh}) {
      campus.validateAgendaRange(from,through);
      const {schoolEntries,...metadata} = await personal.agenda({from,through,refresh},{waitForSources:true});
      return {...campus.agenda({from,through},{schoolEntries}), ...metadata};
    },
  });
  ctx.provide('ustcCampus', {
    ...campus,
    plan:(name,args) => readForAccount(()=>plan(name,args)),
    agenda: data => campus.agenda({ ...data, includeDemo: data?.includeDemo === true && canUseDemo() }),
    queryFeed,
    feedProfile: readFeedProfile,
    refresh: refreshFeed
  });
  ctx.provide('ustcNotifAi', { list: notifai.list, sync: notifai.sync, status: notifai.status, detail: notifai.detail, cachedDetail: notifai.cachedDetail });
  ctx.provide('ustcSchool', { ...school, async agenda(data) {
    campus.validateAgendaRange(data?.from, data?.through);
    return personal.timetableFor(data);
  } });
  ctx.provide('ustcBb', {listCourses:bb.listCourses,listAssignments:bb.listAssignments,inspectAssignment:bb.inspectAssignment,request:bbActions.request,
    submitDirect:data=>submitBb(signal=>bbActions.submitDirect(data,signal))});
  ctx.provide('ustcGrades', grades);
  ctx.provide('ustcLibrarySpaces', librarySpaces);
  ctx.provide('ustcLibraryBooking', { prepare: booking.prepare, status: booking.status,
    reservations: booking.reservations, confirm: booking.confirm });
  ctx.provide('ustcHsLibrary', {
    categories: hsLibrary.categories,
    availability: hsLibrary.availability,
    reservations: hsLibrary.reservations,
    prepareBooking: hsLibrary.prepareBooking,
    prepareCancel: hsLibrary.prepareCancel,
    status: data => refreshOnVerified(hsLibrary.status(data), () => personal.refreshReservations('hs')),
    confirm: (data, approve, signal) => refreshOnVerified(
      hsLibrary.confirm(data, approve, AbortSignal.any([signal, account.signal])), () => personal.refreshReservations('hs'))
  });
  ctx.provide('ustcYouth', youth);
  ctx.provide('ustcYouthActions', {
    prepareEnroll: youthActions.prepareEnroll,
    prepareCancel: youthActions.prepareCancel,
    status: data => refreshOnVerified(youthActions.status(data), verifiedYouth),
    confirm: (data, approve, signal) => refreshOnVerified(
      youthActions.confirm(data, approve, AbortSignal.any([signal, account.signal])), verifiedYouth)
  });
  ctx.provide('ustcExams', exams);
  ctx.provide('ustcTransit', transit);
  ctx.effect(() => async () => {
    account.close();
    notifai.close();
    personal.close();
    campus.close();
    await school.close();
  });
  ctx.inject(['connection'], scope => scope.connection.fetch.register({
    path: '/api/ustc-campus', methods: ['POST'], requestBody: 'streaming',
    async fetch(request) {
      const headers = { 'cache-control': 'no-store' };
      const type = request.headers.get('content-type') ?? '';
      try {
        if(type.split(';',1)[0].trim().toLowerCase()==='multipart/form-data') {
          const data=await readBbMaterials(request,type);
          return Response.json({value:await submitBb(signal=>bbActions.upload(data,signal))}, {headers});
        }
        if(type.split(';',1)[0].trim().toLowerCase()!=='application/json') {
          return Response.json({ error: '支持 JSON 请求或 BB 附件表单' }, {status:415,headers});
        }
        const parts=await readBoundedBody(request,MAX_ICS * 6 + 4096);
        let body;
        try { body = JSON.parse(Buffer.concat(parts).toString('utf8')); }
        catch { throw new CampusInputError('无法解析 JSON 请求'); }
        if (!body || typeof body !== 'object' || (body.data != null && typeof body.data !== 'object')) throw new CampusInputError('请求格式无效');
        const value = await dispatchOwner(body.op, body.data ?? {});
        return Response.json({ value }, { headers });
      } catch (error) {
        if (error instanceof GradesError || error instanceof ExamsError) {
          return error.fault
            ? Response.json({ error: error.message, fault: error.fault }, { status: 502, headers })
            : Response.json({ error: error.message, code: error.code }, { status: 400, headers });
        }
        if (error instanceof CampusInputError || error instanceof BbTodoError || error instanceof SchoolTotpError
          || ['VAULT_UNAVAILABLE', 'ACCOUNT_REQUIRED', 'TOTP_NOT_FOUND', 'SCHOOL_CLOSED'].includes(error?.code)
          || (error instanceof BbError && !classifyError(error))) return Response.json({ error: error.message }, { status: 400, headers });
        if (['SCHOOL_NOT_CONNECTED', 'SCHOOL_LOGIN_PENDING', 'SCHOOL_MFA_REQUIRED', 'BB_LOGIN_PENDING', 'BB_MFA_REQUIRED', 'BB_SESSION_EXPIRED'].includes(error?.code)) {
          return Response.json({ error: error.message, code: error.code }, { status: 409, headers });
        }
        return Response.json({
          error: '校园操作失败；请检查本地存储或稍后重试',
          fault: classifyError(error) ?? makeFault('internal', 'host_error')
        }, { status: 500, headers });
      }
    },
  }));
}

function dispatch(campus, school, op, data) {
  switch (op) {
    case 'import': return campus.importCalendar(data);
    case 'forget': return campus.forgetCalendar(data);
    case 'save': return campus.saveEvent(data);
    case 'school-status': return school.status();
    case 'school-summary': return school.summary();
    case 'school-credential-status': return school.credentialStatus();
    case 'school-credentials-forget': return school.forgetCredentials();
    default: throw new CampusInputError('未知的校园操作');
  }
}
