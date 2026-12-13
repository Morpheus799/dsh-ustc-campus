import assert from 'node:assert/strict';
import { readdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createBb } from '../src/bb.mjs';
import { createBbActions } from '../src/bb-actions.mjs';
import { CONTENT, COURSE, createFake } from './fixtures/bb-browser.mjs';

function makeBb() {
  const fake = createFake();
  const bb = createBb({ withSchoolContext: callback => callback(fake.context) });
  return { bb, fake };
}

function material() {
  return { filename:'synthetic.pdf', data:Buffer.from('synthetic-submission') };
}

test('reads courses and assignments within fixed paths without opening attempts', async (t) => {
  const { bb, fake } = makeBb();
  const courses = await bb.listCourses({});
  assert.equal(courses.count, 1);
  assert.equal(courses.courses[0].courseId, COURSE);

  const listing = await bb.listAssignments({ courseId: COURSE });
  assert.equal(listing.status, 'entries_found');
  assert.equal(listing.assignments.length, 1);
  assert.equal(listing.assignments[0].contentId, CONTENT);
  assert.equal(listing.attemptsOpened, false);
  assert.equal(fake.sim.views, 0, 'listing must not open the assignment entry');
});

test('bulk status checks overlap four at a time and preserve catalogue order without writes', { timeout: 2500 }, async () => {
  const ids = [CONTENT, '_21_1', '_22_1', '_23_1', '_24_1'];
  const fake = createFake({ assignmentIds: ids });
  const get = fake.context.request.get;
  const gate = Promise.withResolvers();
  const fourStarted = Promise.withResolvers();
  let count = 0, active = 0, peak = 0;
  fake.context.request.get = async (url, options) => {
    if (new URL(url).pathname === '/webapps/assignment/uploadAssignment') {
      assert.match(url, /mode=view/);
      peak = Math.max(peak, ++active);
      if (++count === 4) fourStarted.resolve();
      await gate.promise;
      active--;
    }
    return get(url, options);
  };
  const bb = createBb({ withSchoolContext: callback => callback(fake.context) });
  const result = bb.listAssignments({ courseId: COURSE, checkStatus: true });
  await fourStarted.promise;
  assert.equal(count, 4);
  gate.resolve();
  const out = await result;
  assert.deepEqual(out.assignments.map(row => row.contentId), ids);
  assert.ok(out.assignments.every(row => row.submissionState === 'not_submitted'));
  assert.equal(out.attemptsOpened, false);
  assert.equal(peak, 4);
  assert.equal(fake.sim.posts, 0);
});

test('inspect reports history without treating it as a new submission', async (t) => {
  const { bb, fake } = makeBb();
  fake.sim.history = true;
  const result = await bb.inspectAssignment({
    courseId: COURSE,
    contentId: CONTENT,
    includeAttachmentNames: true
  });
  assert.equal(result.pageKind, 'submission_history');
  assert.equal(result.submissionState, 'historical_attempt_present');
  assert.equal(result.attemptScope, 'currently_displayed_attempt');
  assert.equal(result.submittedByThisCall, false);
  assert.equal(result.newAttemptRequested, false);
  assert.deepEqual(result.attachmentNames, ['synthetic.pdf']);
  assert.equal(result.attemptTimeText, '26-12-2 上午10:00');
});

test('手动链接仅保存作业目标，选附件后一次提交，无历史回读或重放', async () => {
  const {bb,fake} = makeBb();
  const actions = createBbActions({bb});
  const link = await actions.request({courseId:COURSE, contentId:CONTENT});
  assert.equal(link.state,'awaiting_materials');
  assert.equal(fake.sim.posts,0);
  const input = {id:link.id,files:[material()],comment:'实验报告'};
  const result = await actions.upload(input);
  assert.equal(result.state,'submitted');
  assert.equal(fake.sim.posts,1);
  assert.equal(fake.sim.views,2);
  assert.equal(fake.sim.downloads,0);
  assert.deepEqual(actions.list(),[]);
  assert.doesNotMatch(JSON.stringify(result),/synthetic.pdf|实验报告|sha256|receipt|preparation/);
  await assert.rejects(actions.upload(input),/失效/);
  assert.equal(fake.sim.posts,1);
});

test('换号后旧链接不可提交',async()=>{
  const {bb,fake}=makeBb();
  const actions=createBbActions({bb});
  const {id}=await actions.request({courseId:COURSE,contentId:CONTENT});
  actions.clear();
  await assert.rejects(actions.upload({id,files:[material()]}),/失效/);
  assert.equal(fake.sim.posts,0);
});

test('重交、迟交选项仍按校方页面判断；同一份作业不并发发送',async()=>{
  const {bb,fake}=makeBb();
  const submit=options=>bb.submitAssignment({courseId:COURSE,contentId:CONTENT,files:[material()],...options});
  fake.sim.formDue='2000年1月1日 下午11:59';
  await assert.rejects(submit(),/截止/);
  assert.equal(fake.sim.posts,0);
  const first=submit({allowLate:true});
  await assert.rejects(submit({allowLate:true}),/正在提交/);
  assert.equal((await first).state,'submitted');
  await assert.rejects(submit({allowLate:true}),/重交/);
  assert.equal((await submit({allowLate:true,resubmit:true})).state,'submitted');
  assert.equal(fake.sim.posts,2);
  assert.equal(fake.sim.downloads,0);
});

test('提交表单夹带额外附件时中止，网络结果不明时不自动再发',async()=>{
  const {bb,fake}=makeBb();
  const input={courseId:COURSE,contentId:CONTENT,files:[material()]};
  fake.sim.pickerPlaceholder='unexpected';
  assert.equal((await bb.submitAssignment(input)).state,'stopped_before_write');
  assert.equal(fake.sim.posts,0);
  fake.sim.pickerPlaceholder=null;
  fake.sim.postStatus=503;
  assert.equal((await bb.submitAssignment(input)).state,'uncertain');
  assert.equal(fake.sim.posts,1);
});

test('inspectAssignment detects unsubmitted and draft upload forms without opening attempts', async (t) => {
  const { bb, fake } = makeBb();
  const unsubmitted = await bb.inspectAssignment({ courseId: COURSE, contentId: CONTENT });
  assert.equal(unsubmitted.pageKind, 'upload_form');
  assert.equal(unsubmitted.submissionState, 'not_submitted');
  assert.equal(unsubmitted.submitted, false);
  assert.equal(unsubmitted.attemptOpened, false);
  assert.equal(unsubmitted.uploadSupported, true);
  assert.equal(unsubmitted.dueAt, '2099-01-01T23:59:00+08:00');
  assert.equal(fake.sim.posts, 0);

  const draftContext = {
    newPage: fake.context.newPage,
    request: {
      async get(url) {
        const parsed = new URL(url, 'https://www.bb.ustc.edu.cn');
        if (parsed.pathname === '/webapps/assignment/uploadAssignment') {
          return {
            status: () => 200,
            ok: () => true,
            headers: () => ({ 'content-type': 'text/html; charset=utf-8' }),
            text: async () => `<html><body><div id="contentPanel">截止日期 2099年1月1日 下午11:59 满分 100
              <form id="uploadAssignmentFormId" action="/webapps/assignment/uploadAssignment?action=submit" method="post" enctype="multipart/form-data">
                <input name="course_id" value="${COURSE}" type="hidden">
                <input name="content_id" value="${CONTENT}" type="hidden">
                <input name="attempt_id" value="_8_1" type="hidden">
                <textarea id="studentSubmission.text"></textarea>
              </form></div></body></html>`
          };
        }
        return fake.context.request.get(url);
      }
    }
  };
  const draftBb = createBb({ withSchoolContext: async (cb) => cb(draftContext) });
  const draft = await draftBb.inspectAssignment({ courseId: COURSE, contentId: CONTENT });
  assert.equal(draft.pageKind, 'upload_form_draft');
  assert.equal(draft.submissionState, 'draft_present');
  assert.equal(draft.submitted, false);
});

test('listAssignments with checkStatus checks submitted, unsubmitted, and group assignments safely', async (t) => {
  const htmlRes = (html) => ({
    status: () => 200,
    ok: () => true,
    headers: () => ({ 'content-type': 'text/html; charset=utf-8' }),
    text: async () => html
  });
  const context = {
    async newPage() { throw new Error('must not open browser page'); },
    request: {
      async get(url) {
        const parsed = new URL(url, 'https://www.bb.ustc.edu.cn');
        if (parsed.pathname === '/webapps/blackboard/execute/launcher') {
          return htmlRes(`<html><body><ul id="courseMenuPalette_contents">
            <li><a href="/webapps/blackboard/content/listContent.jsp?course_id=${COURSE}&amp;content_id=_9_1">课程内容</a></li>
          </ul></body></html>`);
        }
        if (parsed.pathname === '/webapps/blackboard/content/listContent.jsp') {
          return htmlRes(`<html><body><ul>
            <li><h3><a href="/webapps/assignment/uploadAssignment?course_id=${COURSE}&amp;content_id=_2_1&amp;mode=view&amp;group_id=">作业一</a></h3></li>
            <li><h3><a href="/webapps/assignment/uploadAssignment?course_id=${COURSE}&amp;content_id=_2_2&amp;mode=view&amp;group_id=">作业二</a></h3></li>
            <li><h3><a href="/webapps/assignment/uploadAssignment?course_id=${COURSE}&amp;content_id=_2_3&amp;mode=view&amp;group_id=_7_1">小组作业三</a></h3></li>
          </ul></body></html>`);
        }
        if (parsed.pathname === '/webapps/assignment/uploadAssignment') {
          const contentId = parsed.searchParams.get('content_id');
          if (contentId === '_2_1') {
            return htmlRes(`<html><body><h1 id="pageTitleHeader">复查提交历史记录: 作业一</h1>
              <div id="assignmentInfo"><h3>截止日期</h3><p>2099年1月1日 下午11:59</p></div>
              <h3 id="currentAttempt_label"><span class="mainLabel">尝试</span><span class="dateStamp">26-12-2 上午10:00</span></h3>
              <ul id="currentAttempt_submissionList"><li><a class="attachment">a.pdf</a></li></ul></body></html>`);
          }
          if (contentId === '_2_2') {
            return htmlRes(`<html><body><h1 id="pageTitleHeader">上载作业：作业二</h1>
              <div id="contentPanel">截止日期 2099年1月2日 下午11:59 满分 100
              <form id="uploadAssignmentFormId" action="/webapps/assignment/uploadAssignment?action=submit" method="post" enctype="multipart/form-data">
                <input name="course_id" value="${COURSE}" type="hidden">
                <input name="content_id" value="_2_2" type="hidden">
                <input name="attempt_id" value="" type="hidden">
                <input id="newFile_chooseLocalFile" type="file" multiple>
                <input name="bottom_提交" value="提交" type="submit">
              </form></div></body></html>`);
          }
        }
        return htmlRes('not found');
      }
    }
  };
  const bb = createBb({ withSchoolContext: async (cb) => cb(context) });
  const result = await bb.listAssignments({ courseId: COURSE, checkStatus: true });
  assert.equal(result.statusChecked, true);
  assert.equal(result.attemptsOpened, false);
  assert.equal(result.assignments.length, 3);
  assert.equal(result.assignments[0].submissionState, 'historical_attempt_present');
  assert.equal(result.assignments[0].attachmentCount, 1);
  assert.equal(result.assignments[1].submissionState, 'not_submitted');
  assert.equal(result.assignments[1].dueTextAvailable, true);
  assert.equal(result.assignments[2].submissionState, 'unknown');
  assert.match(result.assignments[2].statusNote, /小组作业/);
});

test('absolute path directly sends the selected file, without a stored copy or a receipt download', async (t) => {
  const { fake, bb } = makeBb();
  fake.sim.formDue = '';
  fake.sim.pickerPlaceholder = 'empty';
  const actions = createBbActions({ bb });
  const tempDir = mkdtempSync(join(tmpdir(), 'dsh-bb-direct-'));
  t.after(() => rmSync(tempDir, { recursive: true, force: true }));
  const reportPath = join(tempDir, 'synthetic.pdf');
  const emptyPath = join(tempDir, 'empty.txt');
  writeFileSync(reportPath, Buffer.from('synthetic-submission'));
  writeFileSync(emptyPath, Buffer.alloc(0));

  await assert.rejects(
    actions.submitDirect({ courseId: COURSE, contentId: CONTENT, filePaths: [join(tempDir, 'missing.pdf')] }),
    /找不到本机文件/
  );
  await assert.rejects(
    actions.submitDirect({ courseId: COURSE, contentId: CONTENT, filePaths: [emptyPath] }),
    /文件为空/
  );

  await assert.rejects(actions.submitDirect({ filePaths: ['relative.pdf'] }), /绝对路径/);
  const submitted = await actions.submitDirect({
    courseId: COURSE,
    contentId: CONTENT,
    filePaths: [reportPath],
    comment: '直交测试'
  });
  assert.equal(submitted.state,'submitted');
  assert.equal(fake.sim.views,1);
  assert.equal(fake.sim.downloads,0);
  assert.deepEqual(actions.list(),[]);
  assert.deepEqual(readdirSync(tempDir).sort(),['empty.txt','synthetic.pdf']);
  assert.equal(fake.sim.posts, 1);
  assert.equal(fake.sim.files[0].name, 'synthetic.pdf');
});

test('listAssignments prioritizes date/time deadline lines over generic closing notes and history parses dueAt', async () => {
  const htmlRes = (html) => ({
    status: () => 200,
    ok: () => true,
    headers: () => ({ 'content-type': 'text/html; charset=utf-8' }),
    text: async () => html
  });
  const courseUrl = `https://www.bb.ustc.edu.cn/webapps/blackboard/execute/launcher?type=Course&id=${COURSE}`;
  const listPath = `/webapps/blackboard/content/listContent.jsp?course_id=${COURSE}&content_id=_9_1`;
  const hwPath = `/webapps/assignment/uploadAssignment?course_id=${COURSE}&content_id=_88_1&mode=view&group_id=`;
  const context = {
    async newPage() { throw new Error('must not open browser page'); },
    request: {
      async get(rawUrl) {
        const u = new URL(rawUrl, 'https://www.bb.ustc.edu.cn');
        const target = `${u.pathname}${u.search}`;
        if (rawUrl === courseUrl) {
          return htmlRes(`<div id="courseMenuPalette_contents"><a href="${listPath}">作业</a></div>`);
        }
        if (target === listPath) {
          return htmlRes(`<ul><li>
            <a href="${hwPath}">HW-4</a>
            <p>提交通道关闭后不再接受任何提交（不设补交）。</p>
            <p>本次作业的布置时间是 2026/11/27，完成时间是 2026/12/06（周日）。</p>
            <p>2026/12/07（周一）05:00 （24 小时制）是本次作业的最后提交时限。</p>
          </li></ul>`);
        }
        if (u.pathname === '/webapps/assignment/uploadAssignment') {
          return htmlRes(`<html><body><h1 id="pageTitleHeader">复查提交历史记录：HW-4</h1>
            <div id="assignmentInfo"><h3>截止日期</h3><p>2026年12月7日 上午5:00</p></div>
            <h3 id="currentAttempt_label"><span class="mainLabel">已完成</span><span class="dateStamp">26-12-3 上午10:00</span></h3>
            <ul id="currentAttempt_submissionList"></ul></body></html>`);
        }
        return htmlRes('not found');
      }
    }
  };
  const bb = createBb({ withSchoolContext: async (cb) => cb(context) });
  const checked = await bb.listAssignments({ courseId: COURSE, checkStatus: true });
  assert.equal(checked.assignments.length, 1);
  assert.match(checked.assignments[0].dueText[0], /2026年12月7日|最后提交时限/);
  assert.equal(checked.assignments[0].dueAt, '2026-12-07T05:00:00+08:00');
  const unchecked = await bb.listAssignments({ courseId: COURSE, checkStatus: false });
  assert.match(unchecked.assignments[0].dueText[0], /最后提交时限/);
  assert.match(unchecked.assignments[0].dueText[1], /完成时间/);
});

test('BB agenda reports exact todo deadlines and only confirmed submissions as submitted', async () => {
  const html = (text, status = 200) => ({ status: () => status, headers: () => ({ 'content-type': 'text/html' }), text: async () => text });
  const reviewPaths = [];
  const item = (id, title, text) => `<li><a href="/webapps/assignment/uploadAssignment?course_id=${COURSE}&content_id=${id}&mode=view">${title}</a><p>${text}</p></li>`;
  const form = (id, due, draft = false) => `<h1 id="pageTitleHeader">上载作业</h1>
    <div id="contentPanel">截止日期 ${due} 满分 100
    <form id="uploadAssignmentFormId" action="/webapps/assignment/uploadAssignment?action=submit" method="post" enctype="multipart/form-data">
      <input name="course_id" value="${COURSE}" type="hidden">
      <input name="content_id" value="${id}" type="hidden">
      <input name="attempt_id" value="" type="hidden">
      ${draft ? '<textarea>未提交草稿</textarea>' : ''}
      <input id="newFile_chooseLocalFile" type="file" multiple>
      <input name="bottom_提交" value="提交" type="submit">
    </form></div>`;
  const context = {
    async newPage() { assert.fail('no assignment navigation'); },
    request: {
      async get(url) {
        const { pathname, searchParams } = new URL(url);
        if (pathname.includes('/portal/')) return html(`<a href="/webapps/blackboard/execute/launcher?type=Course&id=${COURSE}">课程 A 2026FA</a><a href="/webapps/blackboard/execute/launcher?type=Course&id=_9_9">拒绝访问的课 2026FA</a>`);
        if (pathname.endsWith('/launcher')) return searchParams.get('id') === COURSE
          ? html(`<div id="courseMenuPalette_contents"><a href="/webapps/blackboard/content/listContent.jsp?course_id=${COURSE}">作业</a></div>`)
          : html('', 403);
        if (pathname.endsWith('/listContent.jsp')) return html(`<ul>
          ${item('_20_1', '凌晨截止', '2026/12/07（周一）00:01 是本次作业的最后提交时限。')}
          ${item('_20_2', '多时间歧义', '2026/12/06 23:00 开始提交，2026/12/07 05:00 截止。')}
          ${item('_20_3', '只有日期', '截止日期 2026/12/08。')}
          ${item('_20_4', '无效日期', '截止日期 2026/02/30 20:00。')}</ul>`);
        assert.match(pathname, /uploadAssignment$/);
        assert.equal(searchParams.get('mode'), 'view');
        const id = searchParams.get('content_id');
        reviewPaths.push(id);
        if (id === '_20_1') return html(`<h1 id="pageTitleHeader">复查提交历史记录</h1>
          <div id="assignmentInfo"><h3>截止日期</h3><p>2026年12月7日 上午0:01</p></div>
          <h3 id="currentAttempt_label"><span class="mainLabel">尝试</span><span class="dateStamp">26-12-3 上午10:00</span></h3>`);
        if (id === '_20_2') return html(form('_20_2', '2026年12月7日 上午5:00'));
        if (id === '_20_3') return html(form('_20_3', '2026年12月8日', true));
        return html('<h1 id="pageTitleHeader">上载作业</h1>');
      }
    }
  };
  const bb = createBb({ withSchoolContext: callback => callback(context) });
  const result = await bb.agenda({ term: '2026FA' });
  assert.equal(result.complete, false);
  assert.deepEqual(result.items.map(({ title, date, time, courseTitle, submitted, status }) =>
    [title, date, time, courseTitle, submitted, status]), [
    ['凌晨截止', '2026-12-07', '00:01', '课程 A 2026FA', true, 'historical_attempt_present'],
    ['多时间歧义', '2026-12-07', '05:00', '课程 A 2026FA', false, 'not_submitted']
  ]);
  assert.equal(result.items[0].submittedAt, '26-12-3 上午10:00');
  assert.equal(result.items[0].submittedAtMs, Date.parse('2026-12-03T10:00:00+08:00'));
  assert.equal(result.items.filter((row) => row.submitted).length, 1);
  assert.deepEqual(reviewPaths.sort(), ['_20_1', '_20_2', '_20_3', '_20_4']);
  assert.equal(new URL(result.items[0].url).searchParams.get('content_id'), '_20_1');
});

function termAgendaContext(portal) {
  const scanned = [];
  const reviewed = [];
  const page = (text, status = 200) => ({ status: () => status, headers: () => ({ 'content-type': 'text/html' }), text: async () => text });
  const context = {
    async newPage() { assert.fail('agenda must not open assignment pages'); },
    request: {
      async get(url) {
        const { pathname, searchParams } = new URL(url);
        if (pathname === '/webapps/portal/execute/tabs/tabAction') return page(portal);
        if (pathname.endsWith('/launcher')) {
          const courseId = searchParams.get('id');
          scanned.push(courseId);
          return page(`<div id="courseMenuPalette_contents"><a href="/webapps/blackboard/content/listContent.jsp?course_id=${courseId}">作业</a></div>`);
        }
        if (pathname.endsWith('/listContent.jsp')) {
          const courseId = searchParams.get('course_id');
          return page(`<ul><li><a href="/webapps/assignment/uploadAssignment?course_id=${courseId}&content_id=_20_1&mode=view">${courseId} 作业</a><p>截止 2025/12/20 23:59</p></li></ul>`);
        }
        assert.match(pathname, /uploadAssignment$/);
        assert.equal(searchParams.get('mode'), 'view');
        const courseId = searchParams.get('course_id');
        reviewed.push(courseId);
        return page(`<h1 id="pageTitleHeader">上载作业</h1>
          <div id="contentPanel">截止日期 2025年12月20日 下午11:59 满分 100
          <form id="uploadAssignmentFormId" action="/webapps/assignment/uploadAssignment?action=submit" method="post" enctype="multipart/form-data">
            <input name="course_id" value="${courseId}" type="hidden">
            <input name="content_id" value="_20_1" type="hidden">
            <input name="attempt_id" value="" type="hidden">
            <input id="newFile_chooseLocalFile" type="file" multiple>
            <input name="bottom_提交" value="提交" type="submit">
          </form></div>`);
      }
    }
  };
  return {
    bb: createBb({ withSchoolContext: callback => callback(context) }),
    scanned,
    reviewed
  };
}

test('guest help course is a login challenge, not a roster mismatch or a successful list', async () => {
  const { bb, scanned } = termAgendaContext(`
    <a class="logout topLevel" id="topframe.login.label" href="/webapps/login/">登录</a>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_10_1">帮助课</a>`);
  await assert.rejects(bb.listCourses(), { code: 'authentication_required' });
  await assert.rejects(bb.agenda({ term:'2025FA', courseCodes:['CS101'] }), { code: 'authentication_required' });
  assert.deepEqual(scanned, []);
});
 
test('BB agenda keeps only the official schedule term, excluding old and future courses', async () => {
  const portal = `
    <select id="termFilter"><option value="2024FA">2024FA</option><option selected value="2026SP">2026SP</option></select>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_1_1">CS1001.01.2025FA: 当前课程</a>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_2_1">CS1001.01.2024FA: 去年课程</a>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_3_1">CS1001.01.2026SP: 下学期课程</a>`;
  const { bb, scanned } = termAgendaContext(portal);
  const result = await bb.agenda({ term: '2025FA' });
  assert.equal(result.term, '2025FA');
  assert.deepEqual(scanned, ['_1_1']);
  assert.deepEqual(result.items.map((row) => [row.courseTitle, row.date, row.submitted]), [
    ['CS1001.01.2025FA: 当前课程', '2025-12-20', false]
  ]);
});

test('BB agenda uses marked current term but never selects the newest historical or future term by guess', async () => {
  const withMark = termAgendaContext(`
    <select id="termFilter">
      <option value="2024FA">2024FA</option>
      <option selected value="2025FA">2025-2026学年第一学期</option>
      <option value="2026SP">2026SP</option>
    </select>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_1_1">CS1001.01.2025FA: 当前课程</a>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_2_1">CS1001.01.2024FA: 去年课程</a>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_3_1">CS1001.01.2026SP: 下学期课程</a>`);
  const marked = await withMark.bb.agenda();
  assert.equal(marked.term, '2025FA');
  assert.deepEqual(withMark.scanned, ['_1_1']);

  const byNewest = termAgendaContext(`
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_1_1">MATH2001.02.2025FA: 本学期课程</a>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_2_1">MATH2001.02.2024FA: 去年课程</a>`);
  const newest = await byNewest.bb.agenda();
  assert.equal(newest.state, 'unavailable');
  assert.deepEqual(byNewest.scanned, []);
});

test('教务选课限定 BB 扫描范围：门户无学期时按数字课号、字母课号及课程全名匹配', async () => {
  const {bb,scanned} = termAgendaContext(`
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_1_1">001007.02: BB名称</a>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_2_1">CS101B.01: 平台课程</a>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_3_1">大学物理（上）</a>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_4_1">CS102.01: 平台课程</a>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_5_1">历史选修</a>`);
  const result = await bb.agenda({term:'2025FA',courseCodes:['001007','cs101b','PH101'],courseNames:['大学物理(上)','平台课程'],rosterComplete:true});
  assert.deepEqual(scanned,['_1_1','_2_1','_3_1']);
  assert.equal(result.items.length,3);
  assert.equal(result.complete,true);
});

test('教务同名重修排除过往学期，不用同名猜教学班；原学期课程 ID 可以消歧', async () => {
  const portal = ['CS101.01.2024FA: 数学','数学','数学','未选课号','CS102.01.2025FA: 同期未选','物理'].map((name,i)=>
    '<a href="/webapps/blackboard/execute/launcher?type=Course&id=_'+(i+1)+'_1">'+name+'</a>').join('');
  const scope = {term:'2025FA',courseCodes:['CS101','PHYS1'],courseNames:['数学','物理'],rosterComplete:true};
  const first = termAgendaContext(portal);
  assert.equal((await first.bb.agenda(scope)).complete,false);
  assert.deepEqual(first.scanned,['_6_1']);
  const second = termAgendaContext(portal);
  await second.bb.agenda({...scope,knownIds:['_1_1','_3_1']});
  assert.deepEqual(second.scanned,['_3_1','_6_1']);
  const absent = termAgendaContext(portal);
  const result = await absent.bb.agenda({...scope,courseNames:['其他'],courseCodes:['OTHER1']});
  assert.equal(result.fault.code,'bb_roster_unmatched');
  assert.equal(result.complete,false);
  assert.deepEqual(absent.scanned,[]);
});

test('BB agenda does not include a term-less class just because its code matches', async () => {
  const { bb, scanned } = termAgendaContext(`
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_1_1">MATH1001.01: 线性代数</a>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_2_1">MATH1001.01.2024FA: 线性代数（去年）</a>`);
  const result = await bb.agenda({ term: '2025FA' });
  assert.equal(result.term, '2025FA');
  assert.deepEqual(scanned, []);
  assert.deepEqual(result.items, []);
});

test('BB distinguishes missing course labels from unknown current term and recognizes explicit underscore labels',async()=>{
  const link = name => '<a href="/webapps/blackboard/execute/launcher?type=Course&id=_1_1">'+name+'</a>';
  const unlabeled=termAgendaContext(link('微积分'));
  assert.equal((await unlabeled.bb.agenda({term:'2025FA'})).fault.code,'bb_term_unrecognized');
  assert.deepEqual(unlabeled.scanned,[]);
  const labeled=termAgendaContext(link('MA1001_01_2025FA: 微积分'));
  assert.equal((await labeled.bb.agenda()).fault.code,'bb_current_term_unknown');
  await labeled.bb.agenda({term:'2025FA'});
  assert.deepEqual(labeled.scanned,['_1_1']);
});

test('BB course listings expose parsed terms and fall back to portal term headings', async () => {
  const page = { status: () => 200, headers: () => ({ 'content-type': 'text/html' }), text: async () => `
    <select id="termFilter"><option selected>2025-2026学年第一学期</option></select>
    <h3 class="termHeading-course">2025-2026学年第一学期</h3>
    <div><ul><li><a href="/webapps/blackboard/execute/launcher?type=Course&id=_1_1">MATH3011.01: 线性代数</a></li></ul></div>
    <a href="/webapps/blackboard/execute/launcher?type=Course&id=_2_1">CS1001.01.2024FA: 计算导论</a>` };
  const context = {
    async newPage() { assert.fail('course listing must stay read-only without pages'); },
    request: { async get(url) {
      assert.equal(new URL(url).pathname, '/webapps/portal/execute/tabs/tabAction');
      return page;
    } }
  };
  const bb = createBb({ withSchoolContext: callback => callback(context) });
  const all = await bb.listCourses({});
  assert.deepEqual(all.courses.map(({ courseId, term, courseCode }) => [courseId, term, courseCode]), [
    ['_1_1', '2025FA', 'MATH3011'],
    ['_2_1', '2024FA', 'CS1001']
  ]);
  const current = await bb.listCourses({ term: '2025FA' });
  assert.deepEqual(current.courses.map((course) => course.courseId), ['_1_1']);
});
