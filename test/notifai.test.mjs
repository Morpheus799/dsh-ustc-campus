import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import { createNotifAi } from '../src/notifai.mjs';
import { openCampus } from '../src/state.mjs';
import { CampusInputError } from '../src/faults.mjs';

const NOW = Date.parse('2026-12-07T18:00:00Z'); // Dec 8 in Beijing
const sources = [{ id: 'teach', name: '教务处', group: '校级部门', noticeCount: 14 }];
const categories = [{ key: 'course_selection', name: '选课通知', description: '选课、退课与补选', noticeCount: 10 }];
const notice = (id, data = {}) => ({ id, title: `公告 ${id}`, source: '教务处', firstSeen: '2026-12-06T05:25:00+08:00',
  publishDate: '2026-12-05', deadline: null, categories: ['course_selection'], contentType: 'notice',
  aiSummary: '', targetAudience: '', originUrl: `https://teach.ustc.edu.cn/notice/${id}`, cleanContent: '', attachments: [], ...data });
const page = (items, nextCursor = null) => ({ items, total: items.length, nextCursor });

function setup(t, fetchRoute, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'campus-notifai-'));
  const dbPath = join(dir, 'notifai.sqlite');
  const delays = [], calls = [];
  let inFlight = 0, peak = 0;
  let ts = NOW, store, campus;
  let rankCalls = 0;
  const now = () => ts;
  const baseOptions = { dir, now, baseUrl: 'https://notifai.example/api', wait: async delay => delays.push(delay),
    async fetch(value, init) {
      const url = new URL(value), path = url.pathname.replace(/^\/api/, '');
      calls.push([path, url.searchParams, init.body ? JSON.parse(init.body) : null, init]);
      peak = Math.max(++inFlight, peak);
      try {
        await tick();
        const result = await fetchRoute(path, url.searchParams, init);
        if (result instanceof Response) return result;
        return Response.json(result ?? (path === '/stats' ? { lastCrawlAt: '2026-12-07T14:00:00+00:00' }
          : path === '/sources' ? sources : path === '/categories' ? categories : page([])));
      } finally { inFlight--; }
    } };
  function reopen() {
    store?.close();
    campus?.close();
    campus = openCampus(dir, { now });
    const rank = campus.recommender.rank;
    campus.recommender.rank = (...args) => { rankCalls++; return rank(...args); };
    store = createNotifAi({ ...baseOptions, recommender: campus.recommender, recommendationContext: campus.recommendationContext,
      localRevision: campus.localRevision, mutateItem: campus.mutateItem,
      findTodo: id => campus.findItems({ id }).items.find(item => item.kind === 'task'), ...options });
  }
  reopen();
  t.after(() => { store.close(); campus.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, dbPath, calls, delays, peak: () => peak, ranks: () => rankCalls, setTime: value => { ts = value; }, reopen,
    get store() { return store; }, get campus() { return campus; } };
}

const ids = result => result.items.map(item => item.id);

test('cold start is single-flight, paginated, credentialless, and shares its serial queue with detail', async t => {
  const a = notice('select', { title: '选课安排', aiSummary: '请看补考要求', targetAudience: 'BCD' });
  const b = notice('exam', { title: '补考安排' });
  const older = { id: 'late-deadline', title: '截止补齐', source: '教务处', publishDate: '2026-04-11', deadline: '2026-12-08' };
  const kit = setup(t, (path, params, init) => {
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.cookie, undefined);
    assert.equal(init.headers.authorization, undefined);
    assert.equal(params.has('keyword'), false);
    if (path === '/notices') return params.get('cursor') === 'second' ? page([b]) : page([a], 'second');
    if (path === '/notices/deadlines') return page([older]);
    if (path === '/notices/select') return { ...a, cleanContent: '## 正文\r\nABC\u0000 补考：全部详情' };
  });
  assert.equal(kit.store.list().sync.state, 'idle');
  const worker = kit.store.sync({ query: { keyword: '选课', sort: 'time', recordSearch: true } });
  const coalesced = kit.store.sync({ force: true, query: { keyword: '补考', sort: 'time' } });
  assert.equal(kit.store.list().sync.state, 'syncing');
  const [first, second] = await Promise.all([worker, coalesced]);
  assert.deepEqual(ids(first.list), ['select']);
  assert.deepEqual(ids(second.list), ['exam', 'select']);
  assert.equal(first.syncedNew, 3);
  assert.equal(second.syncedNew, 3);
  assert.equal(first.sync.cachedCount, 3);
  assert.equal(first.sync.lastUpstreamCrawlAt, '2026-12-07T14:00:00.000Z');
  assert.deepEqual(kit.calls.map(([path]) => path), ['/stats', '/sources', '/categories', '/notices', '/notices', '/notices/deadlines']);
  assert.equal(kit.calls[3][1].get('dateFrom'), '2026-06-11');
  assert.equal(kit.calls[4][1].get('cursor'), 'second');
  assert.equal(kit.calls[3][1].get('light'), 'true');
  assert.equal(kit.calls[3][1].get('pageSize'), '1000');
  assert.equal(kit.calls[5][1].get('days'), '90');
  assert.equal(kit.store.list({ view: 'deadlines', deadlineDays: 7 }).items[0].deadline, '2026-12-08');
  assert.deepEqual(ids(kit.store.list({ keyword: '选课 bcd 补考' })), ['select']);
  assert.deepEqual(ids(kit.store.list({ keyword: '补', sort: 'time' })), ['exam', 'select', 'late-deadline']);
  assert.equal(kit.store.list({ keyword: '%' }).total, 0);
  assert.equal(kit.store.list({ keyword: 'ABC' }).total, 0);
  assert.equal(kit.store.list({ source: 'teach', category: 'course_selection', pageSize: 1, page: 23 }).page, 2);
  assert.equal(kit.store.list().categories[0].count, 2);
  assert.equal(kit.store.list().sources[0].count, 3);
  assert.equal(kit.calls.length, 6);
  assert.equal((await kit.store.sync()).syncedNew, 0);
  assert.equal(kit.calls.length, 6);
  const [refreshed, detail, joinedDetail] = await Promise.all([
    kit.store.sync({ force: true }), kit.store.detail({ id: 'select' }), kit.store.detail({ id: 'select' })
  ]);
  assert.equal(refreshed.sync.state, 'ok');
  assert.equal(kit.peak(), 1);
  assert.equal(kit.calls.filter(([path]) => path === '/notices/select').length, 1);
  assert.equal(kit.calls.find(([, params]) => params.has('since'))[1].get('since'), '2026-12-05T21:20:00.000Z');
  assert.equal(detail.item.cleanContent, '## 正文\nABC 补考：全部详情');
  assert.deepEqual(joinedDetail, detail);
  assert.equal((await kit.store.detail({ id: 'select' })).fromCache, true);
  assert.equal(kit.store.list({ keyword: 'abc 全部详情' }).items[0].contentLoaded, true);
  assert.equal(Object.hasOwn(kit.store.list().items.find(item => item.id === 'select'), 'cleanContent'), false);
  assert.throws(() => kit.store.list({ pageSize: 51 }), CampusInputError);
  assert.throws(() => kit.store.list({ deadlineDays: 91 }), CampusInputError);
  assert.equal(kit.store.list({ view: 'deadlines', deadlineDays: 8 }).total, 1);
});

test('short-lived 500s back off; failed sync and detail preserve SQLite snapshots across restart', async t => {
  let statsFailures = 2, offline = false;
  const a = notice('a', { title: '退课补考' });
  const b = notice('b');
  const kit = setup(t, path => {
    if (offline) return new Response('private remote text', { status: 503 });
    if (path === '/stats' && statsFailures-- > 0) return new Response('internal', { status: 500 });
    if (path === '/notices') return page([a, b]);
    if (path === '/notices/a') return { ...a, cleanContent: '仅缓存正文字段' };
  });
  assert.equal((await kit.store.sync()).sync.state, 'ok');
  assert.deepEqual(kit.delays.slice(0, 3), [500, 1500, 200]);
  await kit.store.detail({ id: 'a' });
  kit.store.bookmark({ id: 'a', action: 'save' });
  offline = true;
  const fallback = await kit.store.sync({ force: true, query: { keyword: '缓存正文' } });
  assert.equal(fallback.sync.state, 'degraded');
  assert.match(fallback.sync.upstreamError, /503/);
  assert.doesNotMatch(fallback.sync.upstreamError, /private/);
  assert.deepEqual(ids(fallback.list), ['a']);
  assert.equal((await kit.store.detail({ id: 'a' })).item.cleanContent, '仅缓存正文字段');
  const result = await kit.store.detail({ id: 'b' });
  assert.equal(result.item.contentLoaded, false);
  assert.match(result.upstreamError, /503/);
  assert.equal(kit.calls.filter(([path]) => path === '/notices/b').length, 3);
  assert.equal(kit.store.status().lastSyncAt, NOW);
  kit.store.close();
  const reopened = new DatabaseSync(kit.dbPath);
  assert.equal(reopened.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  reopened.close();
  renameSync(kit.dbPath, `${kit.dbPath}.closed`);
  renameSync(`${kit.dbPath}.closed`, kit.dbPath);
  kit.reopen();
  assert.equal(kit.store.status().state, 'degraded');
  assert.deepEqual(ids(kit.store.list({ view: 'saved', keyword: '仅缓存正文字段' })), ['a']);
});

test('retention honors 180 days, first discovery, seven-day grace, bookmark and confirmed to-do', async t => {
  let cold = true;
  const discovery = notice('undated', { publishDate: null });
  const kit = setup(t, path => {
    if (path === '/notices' && cold) return page([notice('plain'), notice('keep'), notice('todo'), discovery, notice('undated-never', { publishDate: null, firstSeen: null }),
      notice('grace', { deadline: '2027-06-01' }), notice('expired', { deadline: '2027-05-31' })]);
  });
  await kit.store.sync();
  assert.equal(kit.store.cachedDetail({ id: 'undated' }).publishDate, null);
  kit.store.bookmark({ id: 'keep', action: 'save' });
  kit.store.toTodo({ id: 'todo' });
  cold = false;
  kit.setTime(Date.parse('2027-06-08T02:00:00Z'));
  const result = await kit.store.sync({ force: true });
  assert.equal(result.pruned, 4);
  assert.deepEqual(ids(kit.store.list()).sort(), ['grace', 'keep', 'todo']);
  kit.setTime(Date.parse('2027-06-09T02:00:00Z'));
  assert.equal((await kit.store.sync({ force: true })).pruned, 1);
  assert.deepEqual(ids(kit.store.list()).sort(), ['keep', 'todo']);
  assert.deepEqual(kit.calls.filter(([path]) => path === '/notices/batch'), []);
});

test('404 and public-window batch confirmation preserve snapshots without leaking bookmarks or todo IDs', async t => {
  let cold = true, withdrawn = false;
  const a = notice('with-bookmark');
  const b = notice('with-todo');
  const c = notice('ordinary');
  const d = notice('legacy', { publishDate: '2026-10-05' });
  const kit = setup(t, path => {
    if (path === '/notices' && cold) return page([a, b, c, d]);
    if (path === '/notices/with-bookmark') return withdrawn ? new Response('gone', { status: 404 }) : { ...a, cleanContent: '保留的正文' };
    if (path === '/notices/batch') return { items: [], missing: ['ordinary', 'with-todo', 'unexpected'] };
  });
  await kit.store.sync();
  await kit.store.detail({ id: a.id });
  kit.store.bookmark({ id: a.id, action: 'save' });
  kit.store.bookmark({ id: d.id, action: 'save' });
  kit.store.toTodo({ id: b.id });
  cold = false;
  withdrawn = true;
  const current = await kit.store.detail({ id: a.id, refresh: true });
  assert.equal(current.item.contentLoaded, true);
  assert.equal(current.item.upstreamMissing, true);
  assert.equal(current.item.cleanContent, '保留的正文');
  assert.equal(kit.calls.filter(([path]) => path === '/notices/with-bookmark').length, 2);
  kit.setTime(NOW + 13 * 60 * 60_000);
  assert.equal((await kit.store.sync({ force: true })).sync.state, 'ok');
  const batches = kit.calls.filter(([path]) => path === '/notices/batch').map(([, , body]) => body);
  assert.deepEqual(batches, [{ ids: ['ordinary', 'with-bookmark', 'with-todo'], light: true }]);
  assert.deepEqual(ids(kit.store.list()).sort(), ['legacy', 'with-bookmark', 'with-todo']);
  assert.deepEqual(ids(kit.store.list({}, { publicOnly: true })), ['legacy']);
  assert.equal(kit.store.cachedDetail({ id: b.id }).upstreamMissing, true);
  assert.equal(kit.store.bookmark({ id: b.id, action: 'remove' }).item.todoItemId, kit.campus.findItems().items[0].id);
});

test('known categories, deadline urgency, search topics and feedback share the existing profile', async t => {
  const mapping = {
    course_selection: 'academic_course', exam: 'academic_course', course_info: 'academic_course', graduation: 'academic_course',
    academic_lecture: 'research_lab', research: 'research_lab', scholarship: 'scholarship', campus_event: 'activity_club',
    internship_job: 'career', competition: 'competition', abroad: 'exchange', library: 'campus_life', logistics: 'campus_life',
    admin: 'campus_life', party: 'activity_club', enrollment: 'research_lab', other: 'research_lab'
  };
  const mapped = Object.keys(mapping).map(key => notice(key, { title: '公告',
    categories: [key], aiSummary: ['enrollment', 'other'].includes(key) ? '量子科研' : '' }));
  const due = Array.from(['2026-12-08', '2026-12-11', '2026-12-12', '2026-12-16', '2026-12-22', '2026-12-23', '2026-12-07'],
    (deadline, index) => notice(`due-${index}`, { title: `日期说明 ${index}`, deadline }));
  const kit = setup(t, path => path === '/notices' ? page([...mapped, ...due]) : undefined);
  await kit.store.sync();
  const all = kit.store.list({ sort: 'recommended', pageSize: 50 });
  for (const [key, topic] of Object.entries(mapping)) assert.ok(all.items.find(item => item.id === key).topics.includes(topic), key);
  assert.ok(all.items.find(item => item.id === 'party').topics.includes('campus_life'));
  assert.ok(ids(all).indexOf('due-0') < ids(all).indexOf('due-2'));
  assert.ok(ids(all).indexOf('due-2') < ids(all).indexOf('due-4'));
  assert.ok(ids(all).indexOf('due-4') < ids(all).indexOf('due-5'));
  assert.ok(ids(all).indexOf('due-5') < ids(all).indexOf('due-6'));
  assert.match(all.items.find(item => item.id === 'due-0').reason, /今日截止/);
  assert.match(all.items.find(item => item.id === 'due-6').reason, /已过截止/);
  const called = kit.calls.length;
  kit.store.list({ keyword: '补考 PRIVATE', recordSearch: true });
  kit.store.feedback({ id: 'research', action: 'like' });
  kit.store.feedback({ id: 'exam', action: 'dislike' });
  assert.equal(kit.calls.length, called);
  assert.equal(kit.campus.feedProfile().stats.totalPositive, 1);
  assert.equal(kit.campus.feedProfile().dislikedCount, 1);
  assert.equal(kit.store.list({ sort: 'recommended', pageSize: 50 }).items.some(item => item.id === 'exam'), false);
  const legacy = { id: 'exam', source: 'teach', title: '补考' };
  assert.equal(kit.campus.recommender.rank([legacy])[0].id, 'exam');
  assert.match(kit.campus.recommender.rank([legacy])[0].reason, /最近搜索过/);
  kit.campus.recordFeedFeedback({ action: 'reset', confirm: true });
  assert.equal(kit.store.list({ sort: 'recommended', pageSize: 50 }).items.some(item => item.id === 'exam'), true);
});

test('conversion is confirm-only, all-day by default, idempotent, and recovers between its two durable writes', async t => {
  const a = notice('one', { title: '截止任务', aiSummary: '摘要文本', deadline: '2026-12-11' });
  const b = notice('two', { title: '恢复测试' });
  const kit = setup(t, path => path === '/notices' ? page([a, b]) : undefined);
  await kit.store.sync();
  kit.store.bookmark({ id: a.id, action: 'save' });
  assert.deepEqual(kit.campus.findItems().items, []);
  assert.throws(() => kit.store.toTodo({ id: a.id, endTime: '03:00' }), CampusInputError);
  assert.equal(kit.store.cachedDetail({ id: a.id }).todoItemId, null);
  assert.deepEqual(kit.campus.findItems().items, []);
  const result = kit.store.toTodo({ id: a.id });
  assert.equal(result.status, 'created');
  assert.equal(result.todoItem.date, '2026-12-11');
  assert.equal(result.todoItem.startTime, undefined);
  assert.match(result.todoItem.notes, /教务处.*NotifAI/);
  assert.match(result.todoItem.notes, /摘要文本/);
  assert.match(result.todoItem.notes, /https:\/\/teach.ustc.edu.cn/);
  assert.equal(kit.campus.agenda({ from: '2026-12-11', through: '2026-12-11' }).entries[0].allDay, true);
  assert.equal(kit.store.toTodo({ id: a.id, title: '重复点击' }).status, 'exists');
  const unscheduled = kit.store.toTodo({ id: b.id, date: null });
  assert.equal(unscheduled.todoItem.date, undefined);
  const db = new DatabaseSync(kit.dbPath);
  db.prepare('UPDATE bookmarks SET todo_created_at = NULL WHERE notice_id = ?').run(b.id);
  db.close();
  kit.reopen();
  assert.equal(kit.store.cachedDetail({ id: b.id }).todoItemId, unscheduled.todoItem.id);
  assert.equal(kit.store.toTodo({ id: b.id }).status, 'exists');
  assert.equal(kit.campus.findItems().items.length, 2);
});

test('unsafe links are dropped and incomplete cursor windows never advance the sync checkpoint', async t => {
  const valid = notice('safe', { originUrl: 'https://ustclug.org/news/', publishDate: '2026-11-31',
    attachments: [{ name: '正常', url: 'https://example.org/file' }, ...[
      'file:///c:/profile', 'http://127.1/a', 'https://[::ffff:127.0.0.1]/', 'http://192.168.1.3/a',
      'https://localhost./a', 'https://intranet.local/a', 'https://u:p@example.org/file'
    ].map(url => ({ name: '拒绝', url }))] });
  const forged = notice('forged', { originUrl: 'https://teach.ustc.edu.cn.evil.example/' });
  let loop = false;
  const kit = setup(t, path => path === '/notices' ? page([valid, forged], loop ? 'repeat' : null) : undefined);
  await kit.store.sync();
  assert.equal(kit.store.cachedDetail({ id: 'safe' }).publishDate, null);
  assert.equal(kit.store.cachedDetail({ id: 'safe' }).originUrl, 'https://ustclug.org/news/');
  assert.deepEqual(kit.store.cachedDetail({ id: 'safe' }).attachments, [{ name: '正常', url: 'https://example.org/file' }]);
  assert.equal(kit.store.cachedDetail({ id: 'forged' }).originUrl, null);
  loop = true;
  kit.setTime(NOW + 30 * 60_000);
  assert.equal((await kit.store.sync({ force: true })).sync.state, 'degraded');
  assert.equal(kit.store.status().lastSyncAt, NOW);
});

test('historical backfill skips expired rows, resumes a capped cursor, and retains its watermark across restart', async t => {
  let incremental = false;
  const kit = setup(t, (path, params) => {
    if (path !== '/notices') return;
    if (!incremental || !params.has('since')) return page([notice('existing')]);
    const visited = Number(params.get('cursor') ?? 0);
    if (visited < 10) return page([notice(`old-${visited}`, { publishDate: '2023-11-08', firstSeen: '2026-12-08T18:00:00Z' }),
      ...(visited === 0 ? [notice('valid-during-cap', { firstSeen: '2026-12-08T16:00:00Z' })] : [])], String(visited + 1));
    if (visited === 10) return page([notice('valid-tail', { firstSeen: '2026-12-07T17:55:00Z' })]);
    assert.fail('unexpected cursor');
  });
  await kit.store.sync();
  incremental = true;
  kit.setTime(NOW + 24 * 3600_000);
  const partial = await kit.store.sync();
  assert.equal(partial.sync.state, 'degraded');
  assert.equal(partial.syncedNew, 1);
  assert.equal(partial.pruned, 0, 'expired backfill was not written then deleted');
  assert.equal(partial.sync.lastSyncAt, NOW);
  kit.reopen();
  const done = await kit.store.sync();
  assert.equal(done.sync.state, 'ok');
  assert.equal(done.syncedNew, 1);
  assert.deepEqual(ids(kit.store.list({ sort: 'time' })).sort(), ['existing', 'valid-during-cap', 'valid-tail']);
  assert.equal(kit.calls.filter(([path, query]) => path === '/notices' && query.get('cursor') === '10').length, 1);
  const db = new DatabaseSync(kit.dbPath);
  try { assert.equal(db.prepare(`SELECT value FROM sync_meta WHERE key = 'lastFirstSeen'`).get().value, '2026-12-08T18:00:00.000Z'); }
  finally { db.close(); }
});

test('same-name source IDs stay separate, Beijing discovery dates order undated rows, and null body is cached', async t => {
  const late = notice('beijing-dec8', { sourceId: 'TEACH', publishDate: null, firstSeen: '2026-12-07T17:00:00Z',
    originUrl: 'http://teach.ustc.edu.cn/old', contentType: '', cleanContent: null });
  const earlier = notice('beijing-dec7', { sourceId: 'teach-old', publishDate: '2026-12-07', firstSeen: '2026-12-07T20:00:00Z' });
  const kit = setup(t, path => path === '/sources' ? [...sources, { ...sources[0], id: 'teach-old' }, sources[0]]
    : path === '/notices' ? page([earlier, late]) : path === '/notices/beijing-dec8' ? late : undefined);
  assert.equal((await kit.store.sync()).sync.state, 'ok');
  const time = kit.store.list({ contentType: '', sort: 'time' });
  assert.deepEqual(ids(time), [late.id, earlier.id]);
  assert.equal(time.items[0].publishDate, null);
  assert.equal(time.items[0].contentType, null);
  assert.equal(time.items[0].originUrl, late.originUrl);
  assert.deepEqual(time.sources.map(({ id, count }) => [id, count]), [['teach', 1], ['teach-old', 1]]);
  const body = await kit.store.detail({ id: late.id });
  assert.equal(body.item.contentLoaded, true);
  assert.equal(body.item.cleanContent, '');
  assert.equal((await kit.store.detail({ id: late.id })).fromCache, true);
  assert.equal(kit.calls.filter(([path]) => path === '/notices/beijing-dec8').length, 1);
});

test('ranking snapshots share pages, evict the oldest query, and invalidate across all sorts after feedback', async t => {
  const a = notice('a', { title: '讲座甲', deadline: '2026-12-09' });
  const b = notice('b', { title: '讲座乙', source: '其他学院', sourceId: 'other-school', deadline: '2026-12-10' });
  const kit = setup(t, path => path === '/notices' ? page([a, b]) : undefined);
  await kit.store.sync();
  const query = { keyword: '讲座', pageSize: 1 };
  const first = kit.store.list(query), second = kit.store.list({ ...query, page: 2 });
  assert.equal(kit.ranks(), 1);
  assert.notEqual(first.items[0].id, second.items[0].id);
  for (let index = 0; index < 11; index++) kit.store.list({ keyword: `unseen-${index}` });
  kit.store.list(query);
  assert.equal(kit.ranks(), 12);
  kit.store.list({ keyword: 'next' });
  kit.store.list(query);
  assert.equal(kit.ranks(), 13, 'a hit promotes the query beyond the oldest slot');
  kit.store.list({ keyword: 'unseen-0' });
  assert.equal(kit.ranks(), 14, 'oldest distinct query was evicted');
  for (const sort of ['time', 'deadline', 'recommended']) assert.equal(kit.store.list({ sort }).total, 2);
  kit.store.feedback({ action: 'dislike', id: 'a' });
  for (const sort of ['time', 'deadline', 'recommended']) assert.deepEqual(ids(kit.store.list({ sort })), ['b']);
  kit.store.feedback({ action: 'mute_source', source: 'Other-School' });
  for (const sort of ['time', 'deadline', 'recommended']) assert.equal(kit.store.list({ sort }).total, 0);
  kit.store.feedback({ action: 'unmute_source', source: 'NOTIFAI:OTHER-SCHOOL' });
  assert.deepEqual(ids(kit.store.list({ sort: 'deadline' })), ['b']);
});

test('closing the store aborts in-flight sync and leaves the WAL database reopenable', async t => {
  let block = false;
  const waiting = Promise.withResolvers();
  const kit = setup(t, (path, _params, init) => {
    if (path === '/stats' && block) return new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      waiting.resolve();
    });
    if (path === '/notices') return page([notice('snapshot')]);
  });
  await kit.store.sync();
  block = true;
  const stopped = assert.rejects(kit.store.sync({ force: true }), { name: 'AbortError' });
  await waiting.promise;
  kit.store.close();
  await stopped;
  kit.reopen();
  assert.deepEqual(ids(kit.store.list({ sort: 'time' })), ['snapshot']);
  assert.equal(kit.store.status().lastSyncAt, NOW);
});

test('old SQLite schemas migrate in place without losing a bookmark or previously loaded body', async t => {
  const old = notice('old-schema', { publishDate: null, firstSeen: '2026-12-07T17:00:00Z', cleanContent: '保留旧正文' });
  const kit = setup(t, path => path === '/notices' ? page([old]) : path === '/notices/old-schema' ? old : undefined);
  await kit.store.sync();
  await kit.store.detail({ id: old.id });
  kit.store.bookmark({ id: old.id, action: 'save' });
  kit.store.close();
  const legacy = new DatabaseSync(kit.dbPath);
  try {
    legacy.exec(`PRAGMA user_version = 0;
      ALTER TABLE sources RENAME TO testing_sources;
      CREATE TABLE sources (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, grp TEXT NOT NULL,
        notice_count INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
      INSERT INTO sources SELECT * FROM testing_sources;
      DROP TABLE testing_sources;
      DROP INDEX idx_notices_effective_date;
      ALTER TABLE notices DROP COLUMN effective_date;`);
  } finally { legacy.close(); }
  kit.reopen();
  assert.deepEqual(ids(kit.store.list({ view: 'saved' })), [old.id]);
  const detail = await kit.store.detail({ id: old.id });
  assert.equal(detail.fromCache, true);
  assert.equal(detail.item.cleanContent, '保留旧正文');
  assert.equal(detail.item.publishDate, null);
  const migrated = new DatabaseSync(kit.dbPath);
  try {
    assert.equal(migrated.prepare('SELECT effective_date FROM notices WHERE id = ?').get(old.id).effective_date, '2026-12-08');
    assert.equal(migrated.prepare('PRAGMA index_list(sources)').all().some(index => index.origin === 'u'), false);
  } finally { migrated.close(); }
});
