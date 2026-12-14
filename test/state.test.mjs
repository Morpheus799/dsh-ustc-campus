import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { openCampus } from '../src/state.mjs';

const offline = async () => { throw new TypeError('offline'); };
const friday = { from: '2026-12-04', through: '2026-12-04' };
const ics = readFileSync(new URL('./fixtures/demo.ics', import.meta.url), 'utf8');
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ustc-campus-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('same-source ICS update replaces in place; invalid update preserves both sources; removal is scoped', t => {
  const dir = directory(t);
  let campus = openCampus(dir, { fetch: offline });
  const importOptions = { kind: 'course', source: '测试 A' };
  const { id } = campus.importCalendar({ ...importOptions, text: ics });
  campus.importCalendar({ kind: 'course', source: '测试 B', text: ics });
  campus.importCalendar({ ...importOptions, text: ics.replace('东区教学楼 101', '更新地点') });
  assert.throws(() => campus.importCalendar({ ...importOptions, text: 'invalid ICS' }));
  campus.close();
  campus = openCampus(dir, { fetch: offline });
  t.after(() => campus.close());
  const result = campus.agenda(friday);
  assert.equal(result.imported.length, 2);
  assert.deepEqual(result.entries.filter(item => item.source === '测试 A').map(item => item.location), ['更新地点']);
  campus.forgetCalendar({ id });
  assert.deepEqual(campus.agenda(friday).imported.map(x => x.label), ['测试 B']);
});

test('mixed ICS imported separately exposes each explicitly typed entry once', t => {
  const campus = openCampus(directory(t), { fetch: offline });
  t.after(() => campus.close());
  campus.importCalendar({ kind: 'course', source: '合并文件', text: ics });
  assert.deepEqual(campus.agenda(friday).entries.map(row => row.kind), ['course']);
  campus.importCalendar({ kind: 'exam', source: '合并文件', text: ics });
  assert.deepEqual(campus.agenda(friday).entries.map(row => row.kind), ['course', 'exam']);
  assert.throws(() => campus.agenda({ ...friday, from: '0001-01-01' }), /有效/);
});

test('a dense calendar is reported separately and never hides another source', t => {
  const campus = openCampus(directory(t), { fetch: offline });
  t.after(() => campus.close());
  const dense = ics.replace('FREQ=WEEKLY;COUNT=4', 'FREQ=SECONDLY').replace('20261204T140000', '20200101T140000').replace('20261204T153000', '20200101T153000');
  campus.importCalendar({ kind: 'course', source: '高频', text: dense });
  campus.importCalendar({ kind: 'exam', source: '考试', text: ics });
  const view = campus.agenda(friday);
  assert.equal(view.truncated, true);
  assert.deepEqual(view.imported.map(x => [x.label, x.truncated]), [['高频', true], ['考试', false]]);
  assert(view.entries.some(x => x.kind === 'exam'));
});

test('corrupt schedule is reported and never overwritten', t => {
  const dir = directory(t), file = join(dir, 'schedule.json');
  writeFileSync(file, '{ incomplete');
  const campus = openCampus(dir, { fetch: offline });
  t.after(() => campus.close());
  assert.match(campus.agenda(friday).warnings.join(), /无法读取本地课表/);
  assert.throws(() => campus.importCalendar({ kind: 'course', source: '测试', text: ics }), /存储不可用/);
  assert.equal(readFileSync(file, 'utf8'), '{ incomplete');
});

test('public event saved multiple times persists once across process state', async t => {
  const dir = directory(t);
  const news = '<li class="row"><a href="info/1055/123.htm">测试新闻</a><div class="date">2026-12-01</div></li>';
  const lug = '<table><thead><tr><th>日期</th><th>时间</th><th>地点</th><th>内容</th></tr></thead><tbody><tr><td>2026-12-04</td><td>19:00–20:00</td><td>3A101</td><td>测试活动</td></tr></tbody></table>';
  let campus = openCampus(dir, { fetch: async url => new Response(String(url).includes('lug.') ? lug : news, { headers: { 'content-type': 'text/html' } }) });
  await campus.refresh();
  const item = campus.queryFeed({ source: 'lug' }).items[0];
  assert.equal(campus.saveEvent({ id: item.id }).status, 'saved');
  assert.equal(campus.saveEvent({ id: item.id }).status, 'already_saved');
  campus.close();
  campus = openCampus(dir, { fetch: offline });
  t.after(() => campus.close());
  assert.equal(campus.agenda(friday).entries.filter(x => x.id === item.id).length, 1);
  assert.equal(campus.saveEvent({ id: item.id, action: 'remove' }).status, 'removed');
  assert.equal(campus.saveEvent({ id: item.id, action: 'remove' }).status, 'not_saved');
});

test('feed filters and deduplicates before paging, then invalidates ranks after feedback', t => {
  let net = 0;
  const now = () => Date.UTC(2026, 11, 4);
  const campus = openCampus(directory(t), { now, fetch: async () => { net++; throw new Error('unexpected fetch'); } });
  t.after(() => campus.close());
  const make = (id, title, intent = 'activity') => ({ id, source: 'fixture', title, intent, date: '2026-12-10' });
  const extraItems = [make('a', '主题 A'), make('b', '主题 B'), make('b', '主题 B'), make('c', '主题 C'), make('d', '别的通知', 'notice')];
  const options = { source: 'fixture', keyword: '主题', intent: 'activity', sort: 'recommended', extraItems };
  const whole = campus.queryFeed(options);
  const one = campus.queryFeed({ ...options, page: -4, pageSize: 2 });
  const two = campus.queryFeed({ ...options, page: 20, pageSize: 2 });
  assert.deepEqual([one.total, one.page, one.pageSize, one.totalPages, one.hasMore], [3, 1, 2, 2, true]);
  assert.deepEqual([two.total, two.page, two.totalPages, two.hasMore], [3, 2, 2, false]);
  assert.deepEqual([...one.items, ...two.items], whole.items);
  assert.equal(campus.queryFeed({ ...options, page: 1, pageSize: 0 }).items.length, 1);
  const withoutKeyword = { ...options, keyword: '', page: 1 };
  const removed = campus.queryFeed(withoutKeyword).items[0].id;
  campus.recordFeedFeedback({ action: 'dislike', itemId: removed });
  const reranked = campus.queryFeed(withoutKeyword);
  assert.equal(reranked.total, 2);
  assert.ok(!reranked.items.some(item => item.id === removed));
  assert.equal(net, 0);
});

test('queryFeed records explicit search topics without persisting query text and passes available sources', t => {
  const dir = directory(t);
  const now = () => Date.UTC(2026, 11, 4);
  const campus = openCampus(dir, { now, fetch: offline });
  t.after(() => campus.close());
  const extraItems = [{
    id: 'fixture:music', source: 'fixture', title: '古琴专场音乐会', intent: 'activity', date: '2026-12-10'
  }];
  const result = campus.queryFeed({
    source: 'fixture', extraItems, keyword: '音乐会', sort: 'recommended',
    recordSearch: true, searchChannel: 'feed'
  });
  assert.ok(Array.isArray(result.availableSources));
  assert.equal(readFileSync(join(dir, 'recommender.json'), 'utf8').includes('音乐会'), false);
  const topic = campus.feedProfile().topics.find((entry) => entry.id === 'activity_club');
  assert.ok(topic.sourceLabels.includes('资讯反馈'));

  campus.setAccountOwner('local-account');
  campus.syncYouthRegistrationSnapshot({
    accountKey: 'local-account',
    items: [{ itemId: 'music-1', title: '古琴专场音乐会', start: now() + 2 * 24 * 60 * 60_000 }],
    complete: true,
    readAt: now()
  });
  assert.equal(campus.feedProfile().registeredActivities, 1);
  assert.equal(campus.cancelYouthRegistration({ accountKey: 'local-account', itemId: 'music-1' }).status, 'canceled');
  assert.equal(campus.feedProfile().registeredActivities, 0);
});

test('topic tune and undo invalidate the current-minute recommended snapshot immediately', t => {
  const campus = openCampus(directory(t), { now: () => Date.UTC(2026, 11, 4), fetch: offline });
  t.after(() => campus.close());
  const options = {
    source: 'fixture',
    sort: 'recommended',
    extraItems: [{ id: 'fixture:music', source: 'fixture', title: '古琴专场音乐会', intent: 'activity', date: '2026-12-10' }]
  };
  const before = campus.queryFeed(options);
  assert.doesNotMatch(before.items[0].reason, /希望多推/);

  const tuned = campus.tuneFeedTopic({ topic: 'activity_club', direction: 'more', strength: 'light' });
  assert.equal(tuned.status, 'adjusted');
  assert.equal(campus.feedProfile().topicAdjustments.length, 1);
  const after = campus.queryFeed(options);
  assert.match(after.items[0].reason, /希望多推/);

  campus.undoFeedTopicAdjustment({ adjustmentId: tuned.undoId });
  const undone = campus.queryFeed(options);
  assert.doesNotMatch(undone.items[0].reason, /希望多推/);
  assert.equal(campus.feedProfile().topicAdjustments.length, 0);
});

test('recommended activities use trusted school timetable and never accept a client-supplied agenda', t => {
  const now = Date.parse('2026-12-04T09:00:00+08:00');
  const campus = openCampus(directory(t), { now: () => now, fetch: offline });
  t.after(() => campus.close());
  const start = Date.parse('2026-12-07T15:00:00+08:00');
  const exam = { id: 'school_exam', kind: 'exam', title: '官方考试', date: '2026-12-07', start, end: start + 3600_000 };
  const extraItems = ['busy', 'free'].map((id, index) => ({ id, source: 'fixture', title: `报名讲座 ${id}`, intent: 'activity',
    date: '2026-12-07', start: start + index * 3600_000, end: start + (index + 1) * 3600_000 }));
  const request = { source: 'fixture', sort: 'recommended', extraItems, schoolEntries: [exam] };
  const clientOnly = campus.queryFeed(request);
  assert.doesNotMatch(clientOnly.items.find(item => item.id === 'busy').reason, /冲突；|日程冲突/);
  const official = campus.queryFeed(request, { schoolEntries: [exam], complete: true, fingerprint: 'verified' });
  assert.equal(official.items[0].id, 'free');
  assert.match(official.items.find(item => item.id === 'busy').reason, /冲突/);
  assert.match(official.items.find(item => item.id === 'free').reason, /不冲突/);
  campus.recommender.setIdentityPreferences({ autoEnabled: false });
  const disabled = campus.queryFeed(request, { schoolEntries: [exam], complete: true, fingerprint: 'verified' });
  assert.doesNotMatch(disabled.items.find(item => item.id === 'busy').reason, /与本机日程冲突/);
});

test('hiding a school occurrence is scoped to the account that hid it', t => {
  const campus = openCampus(directory(t), { fetch: offline });
  t.after(() => campus.close());
  const schoolEntries = [{ id: 'school_shared', kind: 'course', title: '共享课程', date: '2026-12-04',
    startTime: '10:00', endTime: '11:00' }];
  const range = { from: '2026-12-04', through: '2026-12-04' };
  const trusted = { schoolEntries, includeSchool: true };
  const titles = () => campus.agenda(range, { schoolEntries }).entries.map(entry => entry.title);

  campus.setAccountOwner('account-a');
  assert.deepEqual(titles(), ['共享课程']);
  assert.equal(campus.mutateItem({ action: 'remove', id: 'school_shared', date: '2026-12-04' }, trusted).status,
    'hidden_imported');
  assert.deepEqual(titles(), []);
  assert.equal(campus.findItems({ id: 'school_shared' }, trusted).hidden.length, 1);

  campus.setAccountOwner('account-b');
  assert.deepEqual(titles(), ['共享课程'], 'another account still sees the same school row');
  assert.deepEqual(campus.findItems({ id: 'school_shared' }, trusted).hidden, []);
  const late = campus.syncYouthRegistrationSnapshot({ accountKey: 'account-a', complete: true,
    items: [{ itemId: 'old-owner', title: '晚到的活动' }], readAt: Date.now() });
  assert.equal(late.status, 'stale');
  assert.equal(campus.feedProfile().registeredActivities, 0);
  assert.throws(() => campus.mutateItem({ action: 'restore', id: 'school_shared', date: '2026-12-04' }, trusted),
    /找不到可恢复的日程/);

  campus.setAccountOwner('account-a');
  assert.deepEqual(titles(), []);
  assert.equal(campus.mutateItem({ action: 'restore', id: 'school_shared', date: '2026-12-04' }, trusted).status,
    'restored');
  assert.deepEqual(titles(), ['共享课程']);
});

