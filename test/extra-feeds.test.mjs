import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { createFeed, FEED_SOURCES } from '../src/feed.mjs';

const NOW = Date.UTC(2026, 11, 2, 4, 0, 0); // 2026-12-02 12:00 Asia/Shanghai
const HOUR = 60 * 60 * 1000;

const LECTURE_BADGE = 'https://lib.ustc.edu.cn/lecture/badge/';
const LECTURE_PLAIN = 'https://lib.ustc.edu.cn/lecture/plain/';
const LECTURE_MISSING = 'https://lib.ustc.edu.cn/lecture/missing/';
function fixture(name) {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
}

function createStore(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    read: (key) => map.get(key),
    write: (key, value) => {
      map.set(key, value);
    }
  };
}

function response(body, contentType = 'text/html; charset=utf-8', status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return String(name).toLowerCase() === 'content-type' ? contentType : null;
      }
    },
    text: async () => String(body)
  };
}

function makeFetch(routes) {
  const calls = [];
  const fetchImpl = async (url) => {
    const href = String(url);
    calls.push(href);
    const entry = routes[href];
    if (entry === undefined) return response('not found', 'text/plain; charset=utf-8', 404);
    if (entry instanceof Error) throw entry;
    return response(entry.body ?? entry, entry.contentType ?? 'text/html; charset=utf-8', entry.status ?? 200);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

const NEW_SOURCE_FIXTURES = {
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

function feedRoutes() {
  const routes = {
    [FEED_SOURCES.news.url]: { body: fixture('news.html') },
    [FEED_SOURCES.teach.url]: { body: fixture('teach.html') },
    [FEED_SOURCES['teach-exam'].url]: { body: fixture('teach-exam.html') },
    [FEED_SOURCES.ustc.url]: { body: fixture('ustc-notice.html') },
    [FEED_SOURCES.youth.url]: { body: fixture('youth.html') },
    [FEED_SOURCES.stuhome.url]: { body: fixture('stuhome.html') },
    [FEED_SOURCES.library.url]: { body: fixture('library.html') },
    [FEED_SOURCES['library-lecture'].url]: { body: fixture('library-lecture.html') },
    [LECTURE_BADGE]: { body: fixture('library-detail-badge.html') },
    [LECTURE_PLAIN]: { body: fixture('library-detail-plain.html') },
    [LECTURE_MISSING]: { body: fixture('library-detail-plain2.html') },
    [FEED_SOURCES.lug.url]: { body: fixture('lug.html') }
  };
  for (const [id, body] of Object.entries(NEW_SOURCE_FIXTURES)) {
    routes[FEED_SOURCES[id].url] = { body };
  }
  return routes;
}

function makeFeed(overrides = {}) {
  const store = overrides.store ?? createStore();
  const routes = overrides.routes ?? feedRoutes();
  const fetchImpl = overrides.fetch ?? makeFetch(routes);
  const feed = createFeed({
    read: store.read,
    write: store.write,
    fetch: fetchImpl,
    now: overrides.now ?? (() => NOW)
  });
  return { feed, store, routes, fetchImpl };
}

async function readyFeed(overrides = {}) {
  const made = makeFeed(overrides);
  await made.feed.refresh({ force: true });
  return made;
}

const ITEM_KEYS = [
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
];

test('official notice feeds parse their real list markup without becoming events', async () => {
  const { feed } = await readyFeed();
  const result = feed.query();

  assert.equal(result.sources.length, 25);
  assert.deepEqual(
    result.sources.map((source) => source.id),
    Object.keys(FEED_SOURCES)
  );
  assert.ok(result.sources.every((source) => source.error === null));
  assert.ok(result.sources.every((source) => source.fetchedAt === NOW));
  assert.deepEqual(Object.keys(result.sources[0]).sort(), ['category', 'error', 'fetchedAt', 'id', 'label']);
  assert.deepEqual(Object.keys(result.items[0]).sort(), ITEM_KEYS);

  const byTitle = (needle) => {
    const item = result.items.find((entry) => entry.title.includes(needle));
    assert.ok(item, needle);
    return item;
  };

  const teaching = byTitle('大学生研究计划申报');
  assert.equal(teaching.source, 'teach');
  assert.equal(teaching.date, '2026-11-25');
  assert.equal(teaching.url, 'https://www.teach.ustc.edu.cn/notice/notice-teaching/20717.html');
  assert.equal(teaching.start, null);
  assert.equal(teaching.end, null);
  assert.equal(teaching.time, null);
  assert.equal(teaching.past, false);
  assert.match(teaching.reason, /学校通知/);
  assert.doesNotMatch(teaching.reason, /未来可参加|报名/);

  const exam = byTitle('六级考试报名');
  assert.equal(exam.source, 'teach-exam');
  assert.equal(exam.date, '2026-09-10');
  assert.equal(exam.url, 'https://www.teach.ustc.edu.cn/notice/notice-exam/20548.html');

  const ustc = byTitle('节能减排创新大赛颁奖典礼');
  assert.equal(ustc.source, 'ustc');
  assert.equal(ustc.date, null);
  assert.equal(ustc.publishDate, '2026-11-30');
  assert.equal(
    ustc.url,
    'https://www.ustc.edu.cn/tzggcontent.jsp?urltype=news.NewsContentUrl&wbtreeid=1359&wbnewsid=26162'
  );

  const oldNotice = byTitle('RoboGame');
  assert.equal(oldNotice.date, null);
  assert.equal(oldNotice.publishDate, '2026-09-30');

  const youth = byTitle('自强之星');
  assert.equal(youth.source, 'youth');
  assert.equal(youth.date, '2026-12-01');
  assert.equal(youth.url, 'https://young.ustc.edu.cn/2026/1201/c15063a761412/page.htm');
  assert.equal(youth.start, null);
  assert.match(youth.reason, /学校通知/);

  const youthWeChat = byTitle('蜗壳文化驿站');
  assert.equal(youthWeChat.source, 'youth');
  assert.equal(youthWeChat.url, null);

  const stuhome = byTitle('第十次学工例会');
  assert.equal(stuhome.source, 'stuhome');
  assert.equal(stuhome.date, '2026-12-02');
  assert.equal(stuhome.url, 'https://stuhome.ustc.edu.cn/2026/1202/c2315a761468/page.htm');
  assert.match(stuhome.reason, /校园新闻/);

  const library = byTitle('VOSviewer');
  assert.equal(library.source, 'library');
  assert.equal(library.date, null);
  assert.equal(library.publishDate, '2026-11-27');
  assert.match(library.reason, /校园新闻/);

  const lecture = byTitle('AI 时代的学术道德');
  assert.equal(lecture.source, 'library-lecture');
  assert.equal(lecture.date, '2026-12-02');
  assert.equal(lecture.time, '16:00-17:00');
  assert.equal(lecture.location, '东区图书馆四楼报告厅');
  assert.equal(lecture.start, Date.UTC(2026, 11, 2, 8, 0));
  assert.equal(lecture.end, Date.UTC(2026, 11, 2, 9, 0));
  assert.equal(lecture.secondClassroom, true);
  assert.match(lecture.reason, /未开始.*计入二课/);

  const plainLecture = byTitle('高新校区普通讲座');
  assert.equal(plainLecture.source, 'library-lecture');
  assert.equal(plainLecture.secondClassroom, false);
  assert.equal(plainLecture.start, Date.UTC(2026, 10, 27, 2, 30));
  assert.equal(plainLecture.location, '高新校区 GT-B111');

  assert.equal(result.items.some((item) => item.title.includes('没有公开时间')), false);

  const event = byTitle('Coding Agent');
  assert.equal(event.source, 'lug');
  assert.equal(event.start, Date.UTC(2026, 11, 4, 6, 0));
  assert.match(event.reason, /未开始/);
  assert.doesNotMatch(event.reason, /报名/);

  assert.equal(FEED_SOURCES.news.kind, 'news');
  assert.equal(FEED_SOURCES.teach.kind, 'notice');
  assert.equal(FEED_SOURCES['teach-exam'].kind, 'notice');
  assert.equal(FEED_SOURCES.ustc.kind, 'notice');
  assert.equal(FEED_SOURCES.stuhome.kind, 'news');
  assert.equal(FEED_SOURCES.youth.kind, 'notice');
  assert.equal(FEED_SOURCES.library.kind, 'news');
  assert.equal(FEED_SOURCES.lug.kind, 'event');
  assert.equal(FEED_SOURCES['library-lecture'].kind, 'event');

  // Verify new parser types cleanly extract title without sibling date text
  assert.equal(byTitle('合成少院初评公示').date, '2026-12-01');
  const cyber = byTitle('合成网安学院通知');
  assert.equal(cyber.date, '2026-12-02');
  assert.equal(cyber.title, '合成网安学院通知');
  assert.equal(byTitle('合成科研突破成果').source, 'news-research');
  assert.equal(byTitle('合成信院通知公告').source, 'sist');
});

test('a lecture-shaped notice keeps only its publish date, while real events keep their event date', async () => {
  const { feed } = await readyFeed();
  const result = feed.query();

  const lectureNotice = result.items.find((item) => item.title.includes('刘红运'));
  assert.ok(lectureNotice);
  assert.equal(lectureNotice.source, 'ustc');
  assert.equal(lectureNotice.intent, 'activity');
  assert.equal(lectureNotice.start, null);
  assert.equal(lectureNotice.date, null);
  assert.equal(lectureNotice.publishDate, '2026-11-27');
  assert.deepEqual(Object.keys(lectureNotice).sort(), [...ITEM_KEYS, 'publishDate'].sort());

  // A plain notice is not an activity, so its publication date stays the date.
  const plainNotice = result.items.find((item) => item.title.includes('学工例会'));
  assert.ok(plainNotice);
  assert.equal(plainNotice.date, '2026-12-02');
  assert.equal('publishDate' in plainNotice, false);

  // An event source with a real start time keeps the date it parsed.
  const event = result.items.find((item) => item.title.includes('Coding Agent'));
  assert.ok(event);
  assert.equal(event.date, '2026-12-04');
  assert.equal('publishDate' in event, false);

  feed.close();
});

test('an explicit force refresh re-reads the sources inside the failure back-off', async () => {
  let now = NOW;
  const made = await readyFeed({ now: () => now });
  const { feed, routes, fetchImpl } = made;

  const afterFirst = fetchImpl.calls.length;
  await feed.refresh();
  assert.equal(fetchImpl.calls.length, afterFirst, 'a fresh feed is not re-read without force');

  routes[FEED_SOURCES.ustc.url] = new TypeError('fetch failed');
  const failed = await feed.refresh({ force: true });
  assert.ok(failed.sources.find((source) => source.id === 'ustc').error);

  const afterFailure = fetchImpl.calls.length;
  await feed.refresh();
  assert.equal(fetchImpl.calls.length, afterFailure, 'a failed source backs off without force');

  routes[FEED_SOURCES.ustc.url] = { body: fixture('ustc-notice.html') };
  const forced = await feed.refresh({ force: true });
  assert.ok(fetchImpl.calls.length > afterFailure, 'force must go back to the source');
  const ustc = forced.sources.find((source) => source.id === 'ustc');
  assert.equal(ustc.error, null);
  assert.ok(feed.query({ source: 'ustc' }).items.length > 0);

  feed.close();
});

test('library lecture details are fetched sequentially with a hard limit', async () => {
  const routes = feedRoutes();
  const detailUrls = [];
  const rows = [];
  for (let index = 0; index < 8; index += 1) {
    const url = `https://lib.ustc.edu.cn/lecture/l${index}/`;
    detailUrls.push(url);
    routes[url] = { body: fixture('library-detail-badge.html') };
    const day = String(10 + index).padStart(2, '0');
    rows.push(
      `<li><a href="${url}" class="item"><p>测试讲座 ${index}</p><span class="date">2026-11-${day}</span></a></li>`
    );
  }
  routes[FEED_SOURCES['library-lecture'].url] = {
    body: `<div class="container dynamic-list"><ul class="lists">${rows.join('')}</ul></div>`
  };

  const made = makeFeed({ routes });
  await made.feed.refresh({ force: true });

  const detailCalls = made.fetchImpl.calls.filter((url) => detailUrls.includes(String(url)));
  assert.equal(detailCalls.length, 6);
  assert.equal(made.feed.query({ source: 'library-lecture' }).items.length, 6);
  made.feed.close();
});

test('notice sources reject cross-host links and infer yearless dates', async () => {
  const { feed } = await readyFeed();
  const result = feed.query();

  const unsafe = result.items.filter((item) => item.title.includes('跨站危险'));
  assert.equal(unsafe.length, 3);
  for (const item of unsafe) {
    assert.equal(item.url, null);
    assert.ok(['teach', 'ustc', 'library'].includes(item.source));
  }
  assert.equal(result.items.some((item) => String(item.url).includes('evil.example')), false);

  const rolled = result.items.find((item) => item.title === '跨年日期推断通知');
  assert.ok(rolled);
  assert.equal(rolled.date, '2025-12-31');

  const repeated = result.items.filter((item) => item.title.includes('刘红运'));
  assert.equal(repeated.length, 1);
});

test('source filters and keyword search include the new official feeds', async () => {
  const { feed } = await readyFeed();

  const teaching = feed.query({ source: 'teach' });
  assert.equal(teaching.sources.length, 1);
  assert.equal(teaching.sources[0].id, 'teach');
  assert.ok(teaching.items.length > 0);
  assert.ok(teaching.items.every((item) => item.source === 'teach'));

  const pair = feed.query({ source: 'teach,teach-exam' });
  assert.deepEqual(pair.sources.map((source) => source.id), ['teach', 'teach-exam']);
  assert.ok(pair.items.every((item) => item.source === 'teach' || item.source === 'teach-exam'));

  const keyword = feed.query({ source: 'all', keyword: '四、六级' });
  assert.ok(keyword.items.length > 0);
  assert.ok(keyword.items.every((item) => item.source === 'teach-exam'));

  const unknown = feed.query({ source: 'not-a-source' });
  assert.deepEqual(unknown.items, []);
  assert.deepEqual(unknown.sources, []);
});

test('availableSources keeps every selectable feed while sources tracks the filter', async () => {
  const { feed } = await readyFeed();

  const all = feed.query();
  assert.deepEqual(all.availableSources.map((source) => source.id), Object.keys(FEED_SOURCES));

  const teaching = feed.query({ source: 'teach' });
  assert.deepEqual(teaching.sources.map((source) => source.id), ['teach']);
  assert.deepEqual(teaching.availableSources.map((source) => source.id), Object.keys(FEED_SOURCES));
  assert.ok(teaching.availableSources.every((source) => source.fetchedAt === NOW));

  const unknown = feed.query({ source: 'not-a-source' });
  assert.deepEqual(unknown.sources, []);
  assert.deepEqual(unknown.availableSources.map((source) => source.id), Object.keys(FEED_SOURCES));

  const academicIds = Object.values(FEED_SOURCES)
    .filter((source) => source.category === 'academic')
    .map((source) => source.id);
  const academic = feed.query({ category: 'academic' });
  assert.deepEqual(academic.sources.map((source) => source.id), academicIds);
  assert.deepEqual(academic.availableSources.map((source) => source.id), Object.keys(FEED_SOURCES));

  const extraSources = [
    { id: 'custom:demo', label: '合成订阅', category: 'activity', fetchedAt: NOW, error: null },
    { id: 'youth-enrolling', label: '青春科大 · 报名中二课', category: 'activity', fetchedAt: NOW, error: null }
  ];
  const withExtras = feed.query({ source: 'news', extraSources });
  assert.deepEqual(withExtras.sources.map((source) => source.id), ['news']);
  assert.deepEqual(
    withExtras.availableSources
      .filter((source) => source.id === 'custom:demo' || source.id === 'youth-enrolling')
      .map((source) => source.id),
    ['custom:demo', 'youth-enrolling']
  );
});

test('youth-enrolling items keep their real activity id for in-plugin detail', () => {
  const store = createStore();
  const feed = createFeed({
    read: store.read,
    write: store.write,
    fetch: async () => {
      throw new Error('offline');
    },
    now: () => NOW
  });
  const extraSources = [
    { id: 'youth-enrolling', label: '青春科大 · 报名中二课', category: 'activity', fetchedAt: NOW, error: null }
  ];
  const result = feed.query({
    extraSources,
    extraItems: [{
      id: 'youth-enrolling:abc123',
      youthItemId: 'abc123',
      source: 'youth-enrolling',
      title: '合成二课活动',
      url: 'https://young.ustc.edu.cn/login/sc-wisdom-group-learning/',
      date: '2026-12-06',
      secondClassroom: true
    }]
  });

  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].id, 'youth-enrolling:abc123');
  assert.equal(result.items[0].youthItemId, 'abc123');
  assert.equal(result.items[0].secondClassroom, true);
  assert.ok(result.availableSources.some((source) => source.id === 'youth-enrolling'));
  feed.close();
});

test('time and recommended sorts retain the whole candidate set', async () => {
  const { feed } = await readyFeed();
  const time = feed.query({ sort: 'time' });
  const recommended = feed.query({ sort: 'recommended' });

  assert.equal(recommended.items.length, time.items.length);
  assert.ok(['lug', 'library-lecture'].includes(time.items[0].source));
  assert.ok(recommended.items.slice(0, 5).some((item) => ['lug', 'library-lecture'].includes(item.source)));
  assert.ok(Number.isFinite(recommended.items[0].score));
  assert.ok(Array.isArray(recommended.items[0].topics));

  const pastIndex = time.items.findIndex((item) => item.title === '小聚：无主题分享');
  assert.ok(pastIndex > 0);
  for (const item of time.items) {
    if (item.source === 'teach' || item.source === 'ustc' || item.source === 'stuhome') {
      assert.ok(time.items.indexOf(item) < pastIndex, item.title);
    }
  }
});

test('one failed official feed keeps its cache and the other sources stay usable', async () => {
  let now = NOW;
  const made = await readyFeed({ now: () => now });
  const { feed, routes } = made;
  const before = feed.query({ source: 'library' });
  assert.equal(before.items.length, 3);
  const fetchedAt = before.sources[0].fetchedAt;

  now += 7 * HOUR;
  routes[FEED_SOURCES.library.url] = new TypeError('fetch failed');
  const refreshed = await feed.refresh({ force: true });
  const library = refreshed.sources.find((source) => source.id === 'library');
  assert.ok(library.error);
  assert.equal(library.fetchedAt, fetchedAt);

  const after = feed.query({ source: 'library' });
  assert.equal(after.items.length, 3);
  assert.ok(after.items.some((item) => item.title.includes('VOSviewer')));

  assert.ok(
    refreshed.sources
      .filter((source) => source.id !== 'library')
      .every((source) => source.error === null)
  );

  feed.close();
});

test('a changed notice page does not overwrite the last good notice cache', async () => {
  let now = NOW;
  const made = await readyFeed({ now: () => now });
  const { feed, routes } = made;
  assert.ok(feed.query({ source: 'ustc' }).items.length > 0);

  now += 7 * HOUR;
  routes[FEED_SOURCES.ustc.url] = { body: '<html><body><p>页面结构已变化</p></body></html>' };
  const refreshed = await feed.refresh({ force: true });
  const ustc = refreshed.sources.find((source) => source.id === 'ustc');
  assert.match(ustc.error, /没有解析到条目/);
  assert.ok(feed.query({ source: 'ustc' }).items.length > 0);

  feed.close();
});

test('an older cache with only news and LUG still loads and extends safely', () => {
  const cachedNews = {
    id: 'news:info/1055/97115.htm',
    source: 'news',
    title: '旧缓存新闻',
    url: 'https://news.ustc.edu.cn/info/1055/97115.htm',
    date: '2026-12-01',
    time: null,
    location: null,
    start: null,
    end: null,
    reason: '',
    past: false
  };
  const store = createStore({
    feed: {
      version: 1,
      sources: {
        news: { items: [cachedNews], fetchedAt: NOW - HOUR, error: null },
        lug: { items: [], fetchedAt: null, error: null }
      }
    }
  });
  const feed = createFeed({
    read: store.read,
    write: store.write,
    fetch: async () => {
      throw new TypeError('fetch failed');
    },
    now: () => NOW
  });

  const result = feed.query();
  assert.equal(result.sources.length, 25);
  assert.ok(result.sources.find((source) => source.id === 'teach'));
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].title, '旧缓存新闻');
  assert.equal(result.sources.find((source) => source.id === 'news').fetchedAt, NOW - HOUR);

  feed.close();
});
