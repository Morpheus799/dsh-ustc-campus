import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { createFeed, FEED_SOURCES } from '../src/feed.mjs';
import { createMaterials } from '../src/materials.mjs';
import { fetchText, safeHttpUrl } from '../src/public-fetch.mjs';

const NEWS_URL = 'https://news.ustc.edu.cn/xwbl.htm';
const LUG_URL = 'https://lug.ustc.edu.cn/wiki/lug/events/';
const MATERIALS_BASE = 'https://twinjades.github.io/USTC_Study_Materials_Navigation';
const MATERIALS_INDEX = `${MATERIALS_BASE}/data/agent/index.json`;
const MATERIALS_001046 = `${MATERIALS_BASE}/data/agent/courses/001046.json`;
const MATERIALS_PHYS = `${MATERIALS_BASE}/data/agent/courses/PHYS1008B%252B.json`;

const NOW = Date.UTC(2026, 11, 2, 4, 0, 0); // 2026-12-02 12:00 Asia/Shanghai
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function fixture(name) {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
}

function createStore() {
  const map = new Map();
  return {
    map,
    read: (key) => map.get(key),
    write: (key, value) => {
      map.set(key, value);
    }
  };
}

function response(body, contentType = 'text/html; charset=utf-8', status = 200, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        const key = String(name).toLowerCase();
        if (key === 'content-type') return contentType;
        return headers[key] ?? null;
      }
    },
    text: async () => String(body)
  };
}

function makeFetch(routes, { delay = 0 } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    const href = String(url);
    calls.push(href);
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));

    let entry = routes[href];
    if (entry === undefined) {
      try {
        entry = routes[new URL(href).pathname];
      } catch {
        entry = undefined;
      }
    }
    if (entry === undefined) return response('not found', 'text/plain; charset=utf-8', 404);
    if (entry instanceof Error) throw entry;
    if (typeof entry === 'function') entry = await entry();

    if (typeof entry === 'string') return response(entry);
    return response(
      entry.body,
      entry.contentType ?? 'text/html; charset=utf-8',
      entry.status ?? 200,
      entry.headers ?? {}
    );
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function feedRoutes() {
  return {
    [NEWS_URL]: { body: fixture('news.html') },
    [LUG_URL]: { body: fixture('lug.html') }
  };
}

function allFeedRoutes() {
  const routes = feedRoutes();
  const extra = {
    teach: 'teach.html',
    'teach-exam': 'teach-exam.html',
    ustc: 'ustc-notice.html',
    youth: 'youth.html',
    stuhome: 'stuhome.html',
    library: 'library.html'
  };
  for (const [id, file] of Object.entries(extra)) {
    routes[FEED_SOURCES[id].url] = { body: fixture(file) };
  }
  const extraHtml = {
    'news-research': '<ul class="info-list"><li><a href="info/1055/88001.htm" title="合成科研突破成果">合成科研突破成果</a><span class="date">2026-12-01</span></li></ul>',
    'teach-exchange': '<ul class="article-list"><li><span class="post"><a href="/notice/notice-exchange/101.html">合成交流项目通知</a></span><span class="date">2026-11-28</span></li></ul>',
    'teach-info': '<ul class="article-list"><li><span class="post"><a href="/notice/notice-info/102.html">合成教务信息通知</a></span><span class="date">2026-11-29</span></li></ul>',
    'stuhome-notice': '<ul class="news_list"><li><span class="news_title"><a href="/2026/1201/page.htm" title="合成学工通知">合成学工通知</a></span><span class="news_meta">2026-12-01</span></li></ul>',
    'youth-news': '<ul class="text-ul"><li><a href="/2026/1201/c15062a1/page.htm" title="合成团委要闻">合成团委要闻</a><i>2026-12-01</i></li></ul>',
    ustcnet: '<ul class="news_list"><li><span class="news_title"><a href="/2026/1201/c33415a1/page.htm" title="网络信息中心智算培训">网络信息中心智算培训</a></span><span class="news_meta">2026-12-01</span></li></ul>',
    bwc: '<div class="jzlb"><a href="/2026/1130/c5668a1/page.htm">合成保卫通知</a><div class="sj">2026-11-30</div></div>',
    hospital: '<ul class="list"><li><a href="/2026/1130/c35105a1/page.htm">合成校医院门诊排班</a><span>2026-11-30</span></li></ul>',
    finance: '<ul class="news_list"><li><span class="news_title"><a href="/2026/1119/c1a1/page.htm" title="合成财务预算通知">合成财务预算通知</a></span><span class="news_meta">2026-11-19</span></li></ul>',
    oic: '<article><h2><a href="/news/2026-oic-1/">合成国际合作通知</a></h2><time>2026年11月27日</time></article>',
    'lug-news': '<article class="archive__item"><h2><a href="/news/2026/09/SFD/">合成 LUG 新闻预告</a></h2><time>2026 年 9 月 21 日</time></article>',
    sgy: '<ul class="notice_list"><li><a href="/2026/1201/c37821a1/page.htm"><div class="notice_list_date"><p>01</p><p>2026/12</p></div><div class="notice_list_font"><h2 class="ellipsis3">合成少院初评公示</h2></div></a></li></ul>',
    saids: '<ul class="wp_article_list"><li><a href="/2026/1130/c15435a1/page.htm" title="合成人工智能学院通知">合成人工智能学院通知</a><span class="Article_PublishDate">2026-11-30</span></li></ul>',
    cybersec: '<ul><li class="cle"><a href="/2026/1202/c23826a1/page.htm"><div class="text">合成网安学院通知</div><div class="time">[2026-12-02]</div></a></li></ul>',
    'cs-dynamic': '<ul class="news_list"><li><span class="news_title"><a href="/2026/1129/c20159a1/page.htm" title="合成计算机学院动态">合成计算机学院动态</a></span><span class="news_meta">2026-11-29</span></li></ul>',
    sist: '<div class="card"><div class="card-body"><h5><a href="/2026/1126/c5142a1/page.htm">合成信院通知公告</a></h5></div><div class="card-footer">2026-11-26</div></div>'
  };
  for (const [id, body] of Object.entries(extraHtml)) {
    routes[FEED_SOURCES[id].url] = { body };
  }
  routes[FEED_SOURCES['library-lecture'].url] = { body: fixture('library-lecture.html') };
  routes['https://lib.ustc.edu.cn/lecture/badge/'] = { body: fixture('library-detail-badge.html') };
  routes['https://lib.ustc.edu.cn/lecture/plain/'] = { body: fixture('library-detail-plain.html') };
  routes['https://lib.ustc.edu.cn/lecture/missing/'] = { body: fixture('library-detail-plain2.html') };
  return routes;
}

function materialsRoutes() {
  return {
    [MATERIALS_INDEX]: {
      body: fixture('materials-index.json'),
      contentType: 'application/json'
    },
    [MATERIALS_001046]: {
      body: fixture('materials-course-001046.json'),
      contentType: 'application/json'
    },
    [MATERIALS_PHYS]: {
      body: fixture('materials-course-PHYS1008B+.json'),
      contentType: 'application/json'
    }
  };
}

function makeFeed(overrides = {}) {
  const store = overrides.store ?? createStore();
  const routes = overrides.routes ?? feedRoutes();
  const fetchImpl = overrides.fetch ?? makeFetch(routes);
  const now = overrides.now ?? (() => NOW);
  const feed = createFeed({
    read: store.read,
    write: store.write,
    fetch: fetchImpl,
    now
  });
  return { feed, store, routes, fetchImpl };
}

async function readyFeed(overrides = {}) {
  const made = makeFeed(overrides);
  await made.feed.refresh({ force: true });
  return made;
}

test('feed parses the real news and LUG page structures', async () => {
  const { feed } = await readyFeed();

  const all = feed.query();
  assert.deepEqual(Object.keys(all.sources[0]).sort(), ['category', 'error', 'fetchedAt', 'id', 'label']);
  assert.deepEqual(Object.keys(all.items[0]).sort(), [
    'category',
    'date',
    'end',
    'id',
    'intent',
    'location',
    'past',
    'reason',
    'requiresRegistration',
    'secondClassroom',
    'source',
    'start',
    'time',
    'title',
    'url'
  ]);
  assert.equal(all.items.length, 9);
  assert.equal(all.sources.length, 25);

  const news = all.items.find((item) => item.title.includes('固态钍核光钟'));
  assert.ok(news);
  assert.equal(news.source, 'news');
  assert.equal(news.date, '2026-12-01');
  assert.equal(news.url, 'https://news.ustc.edu.cn/info/1055/97115.htm');
  assert.equal(news.start, null);
  assert.equal(news.end, null);
  assert.equal(news.past, false);

  const coding = all.items.find((item) => item.title.includes('Coding Agent'));
  assert.ok(coding);
  assert.equal(coding.source, 'lug');
  assert.equal(coding.date, '2026-12-04');
  assert.equal(coding.time, '14:00-15:30');
  assert.equal(coding.location, '西区 3C101');
  assert.equal(coding.start, Date.UTC(2026, 11, 4, 6, 0));
  assert.equal(coding.end, Date.UTC(2026, 11, 4, 7, 30));
  assert.equal(coding.url, 'https://lug.ustc.edu.cn/news/2026/12/CodingAgent/');
  assert.match(coding.reason, /未开始/);
  assert.doesNotMatch(coding.reason, /报名/);
  assert.equal(coding.past, false);

  const past = all.items.find((item) => item.title === '小聚：无主题分享');
  assert.ok(past);
  assert.equal(past.start, Date.UTC(2025, 10, 9, 11, 0));
  assert.equal(past.past, true);
  assert.match(past.reason, /已结束/);
  assert.doesNotMatch(past.reason, /报名/);

  const unknownTime = all.items.find((item) => item.title === '时间未定的分享');
  assert.ok(unknownTime);
  assert.equal(unknownTime.time, '待定');
  assert.equal(unknownTime.start, null);
  assert.equal(unknownTime.end, null);
  assert.equal(unknownTime.past, false);
  assert.match(unknownTime.reason, /时间待公布/);
  assert.doesNotMatch(unknownTime.reason, /不冲突|时间冲突|报名/);

  const overnight = all.items.find((item) => item.title === '跨夜危险链接活动');
  assert.ok(overnight);
  assert.equal(overnight.end - overnight.start, 6 * HOUR);

  feed.close();
});
test('feed treats instants and range boundaries as half-open', async () => {
  const routes = {
    [NEWS_URL]: { body: fixture('news.html') },
    [LUG_URL]: { body: fixture('lug-boundaries.html') }
  };
  const { feed } = await readyFeed({ routes });

  const start = Date.UTC(2026, 11, 4, 6, 0); // 2026-12-04 14:00 Asia/Shanghai
  const end = Date.UTC(2026, 11, 4, 7, 30); // 15:30
  const agenda = [{ start, end }];
  const coverage = {
    start: Date.UTC(2026, 11, 4, 5, 0),
    end: Date.UTC(2026, 11, 4, 9, 0),
    complete: true
  };
  const byTitle = (result, title) => result.items.find((item) => item.title === title);
  const covered = feed.query({ source: 'lug', agenda, agendaCoverage: coverage });

  assert.match(byTitle(covered, '边界瞬时开始').reason, /与已导入日程冲突/);
  assert.match(byTitle(covered, '边界瞬时中间').reason, /与已导入日程冲突/);
  assert.match(byTitle(covered, '边界重叠').reason, /与已导入日程冲突/);
  for (const title of ['边界瞬时结束', '边界前一结束', '边界后一开始']) {
    assert.match(byTitle(covered, title).reason, /与已导入日程不冲突/, title);
  }

  const unknown = byTitle(covered, '边界时间待定');
  assert.match(unknown.reason, /时间待公布/);
  assert.doesNotMatch(unknown.reason, /不冲突|时间冲突|报名/);

  // Overlap evidence stands even when the caller cannot vouch for coverage,
  // but a missing overlap must never become "no conflict".
  const unconfirmed = feed.query({
    source: 'lug',
    agenda,
    agendaCoverage: { ...coverage, complete: false }
  });
  assert.match(byTitle(unconfirmed, '边界瞬时结束').reason, /是否冲突待核对/);
  assert.doesNotMatch(byTitle(unconfirmed, '边界瞬时结束').reason, /不冲突/);
  assert.match(byTitle(unconfirmed, '边界重叠').reason, /与已导入日程冲突/);

  const uncovered = feed.query({
    source: 'lug',
    agenda,
    agendaCoverage: { start, end: Date.UTC(2026, 11, 4, 7, 0), complete: true }
  });
  assert.doesNotMatch(byTitle(uncovered, '边界后一开始').reason, /不冲突/);
  assert.match(byTitle(uncovered, '边界后一开始').reason, /是否冲突待核对/);

  // An agenda instant conflicts at the same instant, not at an adjacent
  // range's exclusive end.
  const instantAgenda = feed.query({
    source: 'lug',
    agenda: [{ start }],
    agendaCoverage: coverage
  });
  assert.match(byTitle(instantAgenda, '边界瞬时开始').reason, /与已导入日程冲突/);
  assert.match(byTitle(instantAgenda, '边界瞬时中间').reason, /与已导入日程不冲突/);
  assert.match(byTitle(instantAgenda, '边界前一结束').reason, /与已导入日程不冲突/);

  feed.close();
});

test('feed filters by source and keyword without losing the full candidate set', async () => {
  const { feed } = await readyFeed();

  const all = feed.query();
  const newsOnly = feed.query({ source: 'news' });
  assert.equal(newsOnly.items.length, 4);
  assert.ok(newsOnly.items.every((item) => item.source === 'news'));
  assert.deepEqual(
    newsOnly.sources.map((source) => source.id),
    ['news']
  );

  const lugOnly = feed.query({ source: ['lug'] });
  assert.equal(lugOnly.items.length, 5);
  assert.ok(lugOnly.items.every((item) => item.source === 'lug'));

  const keyword = feed.query({ keyword: '核跃迁' });
  assert.equal(keyword.items.length, 1);
  assert.match(keyword.items[0].title, /核跃迁/);

  const timeSorted = feed.query({ sort: 'time' });
  const recommended = feed.query({ sort: 'recommended', interests: ['Coding Agent'] });
  assert.equal(recommended.items.length, timeSorted.items.length);
  assert.deepEqual(
    new Set(recommended.items.map((item) => item.id)),
    new Set(timeSorted.items.map((item) => item.id))
  );
  assert.match(recommended.items[0].title, /Coding Agent/);
  assert.match(recommended.items[0].reason, /兴趣匹配：Coding Agent/);

  const conflicted = feed.query({
    sort: 'recommend',
    interests: ['Coding Agent'],
    agenda: [
      {
        start: Date.UTC(2026, 11, 4, 6, 0),
        end: Date.UTC(2026, 11, 4, 7, 30)
      }
    ]
  });
  const conflictedCoding = conflicted.items.find((item) => item.title.includes('Coding Agent'));
  assert.match(conflictedCoding.reason, /与本机日程冲突/);
  assert.equal(conflicted.items.length, all.items.length);

  feed.close();
});

test('feed rejects hostile URLs and tags in titles', async () => {
  const { feed } = await readyFeed();

  const news = feed.query({ source: 'news' }).items;
  const hostile = news.find((item) => item.title === '危险标题');
  assert.ok(hostile);
  assert.equal(hostile.url, null);
  assert.doesNotMatch(hostile.title, /[<>]/);

  const lug = feed.query({ source: 'lug' }).items;
  const hostileLug = lug.find((item) => item.title === '跨夜危险链接活动');
  assert.ok(hostileLug);
  assert.equal(hostileLug.url, null);

  assert.equal(safeHttpUrl('javascript:alert(1)'), null);
  assert.equal(safeHttpUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(safeHttpUrl('https://user:pass@example.com/'), null);
  assert.equal(safeHttpUrl('/news/2026/09/SFD/', 'https://lug.ustc.edu.cn/'), 'https://lug.ustc.edu.cn/news/2026/09/SFD/');

  feed.close();
});

test('feed keeps the last good items when a source fails or its HTML changes', async () => {
  let now = NOW;
  const store = createStore();
  const routes = feedRoutes();
  const fetchImpl = makeFetch(routes);
  const { feed } = makeFeed({ store, routes, fetch: fetchImpl, now: () => now });

  await feed.refresh({ force: true });
  const before = feed.query();
  const beforeNews = before.sources.find((source) => source.id === 'news');
  assert.ok(before.items.length > 0);
  assert.equal(beforeNews.error, null);

  now += 7 * HOUR;
  routes[NEWS_URL] = new TypeError('fetch failed');
  const failed = await feed.refresh({ force: true });
  const failedNews = failed.sources.find((source) => source.id === 'news');
  assert.ok(failedNews.error);
  assert.equal(failedNews.fetchedAt, beforeNews.fetchedAt);
  assert.equal(feed.query().items.length, before.items.length);

  const callsAfterFailure = fetchImpl.calls.length;
  await feed.refresh();
  assert.equal(fetchImpl.calls.length, callsAfterFailure);
  now += 11 * 60 * 1000;
  await feed.refresh();
  assert.ok(fetchImpl.calls.length > callsAfterFailure);

  now += 1 * HOUR;
  routes[NEWS_URL] = { body: '<html><body><p>页面结构已变化</p></body></html>' };
  routes[LUG_URL] = { body: '<html><body><p>页面结构已变化</p></body></html>' };
  const changed = await feed.refresh({ force: true });
  assert.ok(changed.sources.every((source) => source.error));
  assert.equal(feed.query().items.length, before.items.length);
  assert.ok(feed.query().items.some((item) => item.title.includes('Coding Agent')));

  // The last good data is durable, not just in this process.
  const second = createFeed({
    read: store.read,
    write: store.write,
    fetch: async () => {
      throw new TypeError('fetch failed');
    },
    now: () => now
  });
  assert.equal(second.query().items.length, before.items.length);
  second.close();

  feed.close();
});

test('feed coalesces concurrent refreshes and respects the six-hour stale window', async () => {
  let now = NOW;
  let newsCalls = 0;
  let lugCalls = 0;
  const routes = feedRoutes();
  const fetchImpl = async (url) => {
    const href = String(url);
    if (href === NEWS_URL) newsCalls += 1;
    if (href === LUG_URL) lugCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return response(routes[href].body);
  };

  const { feed } = makeFeed({ fetch: fetchImpl, now: () => now });
  const [first, second] = await Promise.all([
    feed.refresh({ force: true }),
    feed.refresh({ force: true })
  ]);
  assert.equal(newsCalls, 1);
  assert.equal(lugCalls, 1);
  assert.equal(first.sources.length, second.sources.length);

  await feed.refresh();
  assert.equal(newsCalls, 1);
  assert.equal(lugCalls, 1);

  now += 6 * HOUR;
  await feed.refresh();
  assert.equal(newsCalls, 2);
  assert.equal(lugCalls, 2);

  feed.close();
});

test('feed is safe offline for the first launch', async () => {
  const store = createStore();
  const feed = createFeed({
    read: store.read,
    write: store.write,
    fetch: async () => {
      throw new TypeError('fetch failed');
    },
    now: () => NOW
  });

  const result = await feed.refresh({ force: true });
  assert.equal(result.sources.length, 25);
  assert.ok(result.sources.every((source) => source.error));
  assert.equal(result.sources.every((source) => source.fetchedAt === null), true);

  const queried = feed.query();
  assert.deepEqual(queried.items, []);
  assert.ok(queried.sources.every((source) => source.error));

  feed.close();
});

test('materials returns metadata from the index and course documents', async () => {
  const store = createStore();
  const fetchImpl = makeFetch(materialsRoutes());
  const materials = createMaterials({
    read: store.read,
    write: store.write,
    fetch: fetchImpl,
    now: () => NOW
  });

  const result = await materials.lookup('数值');
  assert.deepEqual(Object.keys(result).sort(), [
    'cached',
    'courses',
    'message',
    'resources',
    'source',
    'status'
  ]);
  assert.equal(result.status, 'ok');
  assert.deepEqual(
    result.courses.map((course) => course.code).sort(),
    ['001046', 'MATH3014']
  );
  assert.equal(result.cached, false);
  assert.equal(result.resources.length, 2);

  const first = result.resources[0];
  assert.equal('notes' in first, false);
  assert.equal(first.title, '数值分析 2026 期末');
  assert.equal(first.type, 'exams');
  assert.equal(first.source, 'ustc-math-exam');
  assert.equal(first.access, 'public');
  assert.equal(first.url, 'https://ustcmathexam.github.io/USTC/2026NumAnalfinal.pdf');
  assert.equal(first.pageUrl, 'https://ustcmathexam.github.io/AMCM/');
  assert.ok(first.licenseNote);
  assert.ok(first.attribution);

  const unsafeDownload = result.resources[1];
  assert.equal(unsafeDownload.url, null);
  assert.equal(unsafeDownload.pageUrl, 'https://ustcmathexam.github.io/AMCM/');
  assert.ok(result.resources.every((resource) => resource.url === null || resource.url.startsWith('https://')));
  assert.doesNotMatch(JSON.stringify(result), /javascript:/);
  assert.doesNotMatch(JSON.stringify(result), /data:text\/html/);

  assert.equal(result.source.id, 'ustc-study-materials');
  assert.equal(result.source.fetchedAt, NOW);
  assert.equal(result.source.error, null);
  assert.ok(store.map.has('materials'));

  const noResources = await materials.lookup('MATH3014');
  assert.equal(noResources.status, 'no-resources');
  assert.deepEqual(noResources.resources, []);

  const missing = await materials.lookup('完全不存在的课程');
  assert.equal(missing.status, 'not-found');
  assert.deepEqual(missing.resources, []);

  const invalid = await materials.lookup('   ');
  assert.equal(invalid.status, 'invalid');

  materials.close();
});

test('materials double-encodes course codes and never fetches arbitrary URLs', async () => {
  const store = createStore();
  const fetchImpl = makeFetch(materialsRoutes());
  const materials = createMaterials({
    read: store.read,
    write: store.write,
    fetch: fetchImpl,
    now: () => NOW
  });

  const encoded = await materials.lookup('PHYS1008B+');
  assert.equal(encoded.status, 'ok');
  assert.equal(encoded.resources.length, 1);
  assert.ok(fetchImpl.calls.includes(MATERIALS_PHYS));
  assert.ok(fetchImpl.calls.every((url) => url.startsWith(`${MATERIALS_BASE}/data/agent/`)));

  const before = fetchImpl.calls.length;
  const evil = await materials.lookup('https://evil.example/steal');
  assert.equal(evil.status, 'not-found');
  assert.equal(fetchImpl.calls.length, before);
  assert.ok(fetchImpl.calls.every((url) => !url.includes('evil.example')));

  materials.close();
});

test('materials uses cached data offline and never pretends an uncached search happened', async () => {
  const store = createStore();
  const online = createMaterials({
    read: store.read,
    write: store.write,
    fetch: makeFetch(materialsRoutes()),
    now: () => NOW
  });
  await online.lookup('001046');
  online.close();

  const offlineNow = NOW + 2 * DAY;
  const offline = createMaterials({
    read: store.read,
    write: store.write,
    fetch: async () => {
      throw new TypeError('fetch failed');
    },
    now: () => offlineNow
  });

  const cached = await offline.lookup('001046');
  assert.equal(cached.status, 'ok');
  assert.equal(cached.cached, true);
  assert.equal(cached.resources.length, 2);
  assert.ok(cached.source.error);
  assert.match(cached.message, /缓存/);

  const uncached = await offline.lookup('PHYS1008B+');
  assert.equal(uncached.status, 'offline');
  assert.deepEqual(uncached.resources, []);
  assert.match(uncached.message, /尚未缓存/);
  offline.close();

  const emptyStore = createStore();
  const cold = createMaterials({
    read: emptyStore.read,
    write: emptyStore.write,
    fetch: async () => {
      throw new TypeError('fetch failed');
    },
    now: () => NOW
  });
  const coldResult = await cold.lookup('001046');
  assert.equal(coldResult.status, 'offline');
  assert.equal(coldResult.cached, false);
  assert.deepEqual(coldResult.courses, []);
  assert.deepEqual(coldResult.resources, []);
  cold.close();
});

test('materials coalesces concurrent index and course fetches', async () => {
  const store = createStore();
  const fetchImpl = makeFetch(materialsRoutes(), { delay: 10 });
  const materials = createMaterials({
    read: store.read,
    write: store.write,
    fetch: fetchImpl,
    now: () => NOW
  });

  const [one, two] = await Promise.all([materials.lookup('001046'), materials.lookup('001046')]);
  assert.equal(one.status, 'ok');
  assert.equal(two.status, 'ok');
  assert.equal(fetchImpl.calls.filter((url) => url === MATERIALS_INDEX).length, 1);
  assert.equal(fetchImpl.calls.filter((url) => url === MATERIALS_001046).length, 1);

  materials.close();
});

test('cached feed bounds epochs, ids and link hosts', () => {
  const store = createStore();
  const longUrl = `https://news.ustc.edu.cn/info/1055/${'a'.repeat(260)}.htm`;
  store.map.set('feed', {
    version: 1,
    sources: {
      news: {
        fetchedAt: NOW,
        error: null,
        items: [
          {
            id: 'news:external',
            source: 'news',
            title: 'External link',
            url: 'https://evil.example/story',
            date: '2026-12-01',
            time: null,
            location: null,
            start: Number.MAX_SAFE_INTEGER,
            end: -1
          },
          {
            id: `news:${'x'.repeat(260)}`,
            source: 'news',
            title: 'Long id',
            url: longUrl,
            date: '2026-12-01',
            time: null,
            location: null,
            start: Date.UTC(2026, 11, 4, 6, 0),
            end: Date.UTC(2026, 11, 3, 6, 0)
          }
        ]
      },
      lug: { fetchedAt: Number.MAX_SAFE_INTEGER, error: null, items: [] }
    }
  });

  const feed = createFeed({
    read: store.read,
    write: store.write,
    fetch: async () => {
      throw new TypeError('should not fetch');
    },
    now: () => NOW
  });
  const firstQuery = feed.query();
  assert.equal(firstQuery.sources.find((source) => source.id === 'lug').fetchedAt, null);
  const items = firstQuery.items;
  assert.equal(items.length, 2);

  const external = items.find((item) => item.title === 'External link');
  assert.equal(external.url, null);
  assert.equal(external.start, null);
  assert.equal(external.end, null);

  const long = items.find((item) => item.title === 'Long id');
  assert.ok(long.id.length <= 200);
  assert.equal(long.start, Date.UTC(2026, 11, 4, 6, 0));
  assert.equal(long.end, null);
  assert.ok(items.every((item) => item.id.length <= 200));

  feed.close();
});

test('long parsed links still produce stable bounded ids', async () => {
  const longHref = `info/1055/${'b'.repeat(260)}.htm`;
  const routes = {
    [NEWS_URL]: {
      body: `<html><body><ul class="info-list"><li class="row">
        <a href="${longHref}" title="Long article">Long article</a>
        <div class="date">2026-12-01</div>
      </li></ul></body></html>`
    },
    [LUG_URL]: { body: fixture('lug.html') }
  };
  const { feed } = makeFeed({ routes, fetch: makeFetch(routes) });

  await feed.refresh({ force: true });
  const first = feed.query({ source: 'news' }).items;
  assert.equal(first.length, 1);
  assert.ok(first[0].id.length <= 200);
  assert.ok(first[0].id.startsWith('news:h:'));
  const id = first[0].id;

  await feed.refresh({ force: true });
  assert.equal(feed.query({ source: 'news' }).items[0].id, id);
  feed.close();
});

test('fetchText follows manual redirects only within the allow-list and caps streams', async () => {
  const seen = [];
  const fetchImpl = async (url, options) => {
    seen.push({ url: String(url), redirect: options.redirect });
    if (seen.length === 1) return response('', 'text/html', 302, { location: '/next' });
    return response('done');
  };
  const text = await fetchText('https://news.ustc.edu.cn/a', {
    fetch: fetchImpl,
    allowHosts: ['news.ustc.edu.cn']
  });
  assert.equal(text, 'done');
  assert.equal(seen[0].redirect, 'manual');
  assert.deepEqual(
    seen.map((entry) => entry.url),
    ['https://news.ustc.edu.cn/a', 'https://news.ustc.edu.cn/next']
  );

  const evilCalls = [];
  await assert.rejects(
    fetchText('https://news.ustc.edu.cn/a', {
      fetch: async (url) => {
        evilCalls.push(String(url));
        return response('', 'text/html', 302, { location: 'https://evil.example/x' });
      },
      allowHosts: ['news.ustc.edu.cn']
    }),
    (error) => error.code === 'BAD_REDIRECT'
  );
  assert.deepEqual(evilCalls, ['https://news.ustc.edu.cn/a']);

  let cancelled = false;
  let reads = 0;
  const body = {
    getReader() {
      return {
        async read() {
          reads += 1;
          if (reads <= 2) return { done: false, value: new Uint8Array(8) };
          return { done: true };
        },
        async cancel() {
          cancelled = true;
        }
      };
    }
  };
  const streamingResponse = {
    ok: true,
    status: 200,
    headers: { get: () => null },
    body
  };
  await assert.rejects(
    fetchText('https://news.ustc.edu.cn/stream', {
      fetch: async () => streamingResponse,
      allowHosts: ['news.ustc.edu.cn'],
      maxBytes: 10
    }),
    (error) => error.code === 'TOO_LARGE'
  );
  assert.equal(cancelled, true);
  assert.equal(reads, 2);
});

test('cache write failures do not look like offline source failures', async () => {
  const store = createStore();
  const feed = createFeed({
    read: store.read,
    write: () => {
      throw new Error('disk full');
    },
    fetch: makeFetch(allFeedRoutes()),
    now: () => NOW
  });
  const refreshed = await feed.refresh({ force: true });
  assert.ok(refreshed.sources.every((source) => source.error === null));
  assert.ok(feed.query().items.length > 0);
  feed.close();

  const materials = createMaterials({
    read: store.read,
    write: () => {
      throw new Error('disk full');
    },
    fetch: makeFetch(materialsRoutes()),
    now: () => NOW
  });
  const result = await materials.lookup('001046');
  assert.equal(result.status, 'ok');
  assert.equal(result.cached, false);
  assert.equal(result.source.error, null);
  assert.notEqual(result.status, 'offline');
  materials.close();
});

test('materials backs off failed upstreams while keeping cached results distinct', async () => {
  const store = createStore();
  const online = createMaterials({
    read: store.read,
    write: store.write,
    fetch: makeFetch(materialsRoutes()),
    now: () => NOW
  });
  const fresh = await online.lookup('001046');
  assert.equal(fresh.status, 'ok');
  assert.equal(fresh.cached, false);
  assert.equal(fresh.source.error, null);
  online.close();

  let nowMs = NOW + 2 * DAY;
  let calls = 0;
  const failing = async () => {
    calls += 1;
    throw new TypeError('fetch failed');
  };
  const offline = createMaterials({
    read: store.read,
    write: store.write,
    fetch: failing,
    now: () => nowMs
  });

  const first = await offline.lookup('001046');
  assert.equal(first.status, 'ok');
  assert.equal(first.cached, true);
  assert.ok(first.source.error);
  const afterFirst = calls;
  assert.ok(afterFirst >= 1);

  const second = await offline.lookup('001046');
  assert.equal(calls, afterFirst);
  assert.equal(second.cached, true);
  assert.ok(second.source.error);

  nowMs += 11 * 60 * 1000;
  await offline.lookup('001046');
  assert.ok(calls > afterFirst);
  offline.close();

  const coldStore = createStore();
  let coldCalls = 0;
  const cold = createMaterials({
    read: coldStore.read,
    write: coldStore.write,
    fetch: async () => {
      coldCalls += 1;
      throw new TypeError('fetch failed');
    },
    now: () => NOW
  });
  const coldFirst = await cold.lookup('001046');
  const coldSecond = await cold.lookup('001046');
  assert.equal(coldFirst.status, 'offline');
  assert.equal(coldSecond.status, 'offline');
  assert.equal(coldSecond.cached, false);
  assert.equal(coldCalls, 1);
  cold.close();
});

test('materials bounds returned resources, locations and course candidates', async () => {
  const locations = Array.from({ length: 30 }, (_, index) => ({
    source_id: `loc-${index}`,
    download_url: `https://example.com/loc-${index}.pdf`,
    access: 'public'
  }));
  const resources = [{ id: 'loc-heavy', title: 'Locations', type: 'study', locations }];
  for (let index = 0; index < 130; index += 1) {
    resources.push({
      id: `res-${index}`,
      title: `Resource ${index}`,
      type: 'study',
      locations: [
        {
          source_id: 'example',
          download_url: `https://example.com/r-${index}.pdf`,
          access: 'public'
        }
      ]
    });
  }
  const index = {
    schema_version: 1,
    courses: [{ code: 'CAP1', name: '容量测试', has_resources: true }]
  };
  const course = {
    schema_version: 1,
    code: 'CAP1',
    name: '容量测试',
    has_resources: true,
    resources
  };
  const routes = {
    [MATERIALS_INDEX]: {
      body: JSON.stringify(index),
      contentType: 'application/json'
    },
    [`${MATERIALS_BASE}/data/agent/courses/CAP1.json`]: {
      body: JSON.stringify(course),
      contentType: 'application/json'
    }
  };
  const store = createStore();
  const materials = createMaterials({
    read: store.read,
    write: store.write,
    fetch: makeFetch(routes),
    now: () => NOW
  });

  const result = await materials.lookup('CAP1');
  assert.equal(result.status, 'ok');
  assert.equal(result.resources.length, 100);
  assert.match(result.message, /仅显示前 100 条/);
  assert.match(result.message, /最多显示 20 个来源链接/);
  materials.close();

  const manyCourses = Array.from({ length: 35 }, (_, index) => ({
    code: `M${index}`,
    name: '超多课',
    has_resources: false
  }));
  const manyRoutes = {
    [MATERIALS_INDEX]: {
      body: JSON.stringify({ schema_version: 1, courses: manyCourses }),
      contentType: 'application/json'
    }
  };
  const manyStore = createStore();
  const manyMaterials = createMaterials({
    read: manyStore.read,
    write: manyStore.write,
    fetch: makeFetch(manyRoutes),
    now: () => NOW
  });
  const many = await manyMaterials.lookup('超多课');
  assert.equal(many.status, 'no-resources');
  assert.equal(many.courses.length, 30);
  assert.match(many.message, /共匹配到 35 门课程，仅返回前 30 门/);
  manyMaterials.close();
});

test('deadlines, completed rows and notes never make a recommended activity look conflicting', async () => {
  const { feed } = await readyFeed();
  const start = Date.UTC(2026, 11, 4, 6, 0);
  const end = Date.UTC(2026, 11, 4, 7, 30);
  const coverage = { start: Date.UTC(2026, 11, 4, 5, 0), end: Date.UTC(2026, 11, 4, 9, 0), complete: true };
  const reason = (result) => {
    const item = result.items.find((entry) => entry.title.includes('Coding Agent'));
    assert.ok(item);
    return item.reason;
  };

  const nonBlocking = feed.query({
    source: 'lug',
    sort: 'recommended',
    agenda: [
      { id: 'due', kind: 'assignment', title: '作业截止', start, end: start },
      { id: 'point', kind: 'task', title: '截止点', start, end: start },
      { id: 'all-day', kind: 'task', title: '全天待办', start: Date.UTC(2026, 11, 4, 0, 0),
        end: Date.UTC(2026, 11, 4, 0, 0), allDay: true },
      { id: 'done', kind: 'task', title: '已完成', start, end, done: true },
      { id: 'memo', kind: 'note', title: '备注', start, end }
    ],
    agendaCoverage: coverage
  });
  assert.match(reason(nonBlocking), /不冲突/);
  assert.doesNotMatch(reason(nonBlocking), /与本机日程冲突/);

  const blocking = feed.query({
    source: 'lug',
    sort: 'recommended',
    agenda: [{ id: 'course', kind: 'course', title: '课程', start, end }],
    agendaCoverage: coverage
  });
  assert.match(reason(blocking), /与本机日程冲突/);

  feed.close();
});
