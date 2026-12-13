import { load } from 'cheerio';

import {
  errorText,
  fetchText,
  safeHttpUrl,
  sanitizeText,
  shanghaiEpoch
} from './public-fetch.mjs';
import { createRecommender } from './recommender.mjs';
import { mapLimited } from './concurrency.mjs';
import { blocksTime } from './planning.mjs';
import { makeFault } from './faults.mjs';

/**
 * Fixed public sources.  No caller-supplied URL is ever fetched.
 *
 * `kind` separates event listings from notice/news listings so a published
 * date is never mistaken for an activity time: only `event` sources carry a
 * start/end and can be saved to the local agenda.
 */
export const FEED_SOURCES = Object.freeze({
  news: Object.freeze({
    id: 'news',
    label: '中国科大新闻网',
    kind: 'news',
    category: 'campus',
    parser: 'news',
    url: 'https://news.ustc.edu.cn/xwbl.htm',
    origin: 'https://news.ustc.edu.cn/',
    hosts: Object.freeze(['news.ustc.edu.cn'])
  }),
  teach: Object.freeze({
    id: 'teach',
    label: '教务处教学通知',
    kind: 'notice',
    category: 'academic',
    parser: 'list',
    url: 'https://www.teach.ustc.edu.cn/category/notice/notice-teaching',
    origin: 'https://www.teach.ustc.edu.cn/',
    hosts: Object.freeze(['www.teach.ustc.edu.cn', 'teach.ustc.edu.cn'])
  }),
  'teach-exam': Object.freeze({
    id: 'teach-exam',
    label: '教务处考试通知',
    kind: 'notice',
    category: 'academic',
    parser: 'list',
    url: 'https://www.teach.ustc.edu.cn/category/notice/notice-exam',
    origin: 'https://www.teach.ustc.edu.cn/',
    hosts: Object.freeze(['www.teach.ustc.edu.cn', 'teach.ustc.edu.cn'])
  }),
  ustc: Object.freeze({
    id: 'ustc',
    label: '科大通知公告',
    kind: 'notice',
    category: 'campus',
    parser: 'ustc-notice',
    url: 'https://www.ustc.edu.cn/tzgg.htm',
    origin: 'https://www.ustc.edu.cn/',
    hosts: Object.freeze(['www.ustc.edu.cn', 'ustc.edu.cn'])
  }),
  youth: Object.freeze({
    id: 'youth',
    label: '校团委通知公告',
    kind: 'notice',
    category: 'activity',
    parser: 'list',
    url: 'https://young.ustc.edu.cn/15063/list.htm',
    origin: 'https://young.ustc.edu.cn/',
    hosts: Object.freeze(['young.ustc.edu.cn'])
  }),
  stuhome: Object.freeze({
    id: 'stuhome',
    label: '学工动态',
    kind: 'news',
    category: 'student',
    parser: 'list',
    url: 'https://stuhome.ustc.edu.cn/2315/list.htm',
    origin: 'https://stuhome.ustc.edu.cn/',
    hosts: Object.freeze(['stuhome.ustc.edu.cn'])
  }),
  library: Object.freeze({
    id: 'library',
    label: '图书馆服务公告',
    kind: 'news',
    category: 'service',
    parser: 'list',
    url: 'https://lib.ustc.edu.cn/category/%E6%9C%8D%E5%8A%A1%E5%85%AC%E5%91%8A/',
    origin: 'https://lib.ustc.edu.cn/',
    hosts: Object.freeze(['lib.ustc.edu.cn'])
  }),
  'library-lecture': Object.freeze({
    id: 'library-lecture',
    label: '图书馆讲座培训',
    kind: 'event',
    category: 'lecture',
    parser: 'library-lecture',
    url: 'https://lib.ustc.edu.cn/category/%E8%AE%B2%E5%BA%A7%E5%9F%B9%E8%AE%AD/',
    origin: 'https://lib.ustc.edu.cn/',
    hosts: Object.freeze(['lib.ustc.edu.cn'])
  }),
  lug: Object.freeze({
    id: 'lug',
    label: 'USTC LUG 活动',
    kind: 'event',
    category: 'tech',
    parser: 'lug',
    url: 'https://lug.ustc.edu.cn/wiki/lug/events/',
    origin: 'https://lug.ustc.edu.cn/',
    hosts: Object.freeze(['lug.ustc.edu.cn'])
  }),
  'news-research': Object.freeze({
    id: 'news-research',
    label: '中国科大科研进展',
    kind: 'news',
    category: 'research',
    parser: 'news',
    url: 'https://news.ustc.edu.cn/kyjz.htm',
    origin: 'https://news.ustc.edu.cn/',
    hosts: Object.freeze(['news.ustc.edu.cn'])
  }),
  'teach-exchange': Object.freeze({
    id: 'teach-exchange',
    label: '教务处交流交换',
    kind: 'notice',
    category: 'exchange',
    parser: 'list',
    url: 'https://www.teach.ustc.edu.cn/category/notice/notice-exchange',
    origin: 'https://www.teach.ustc.edu.cn/',
    hosts: Object.freeze(['www.teach.ustc.edu.cn', 'teach.ustc.edu.cn'])
  }),
  'teach-info': Object.freeze({
    id: 'teach-info',
    label: '教务处信息通知',
    kind: 'notice',
    category: 'academic',
    parser: 'list',
    url: 'https://www.teach.ustc.edu.cn/category/notice/notice-info',
    origin: 'https://www.teach.ustc.edu.cn/',
    hosts: Object.freeze(['www.teach.ustc.edu.cn', 'teach.ustc.edu.cn'])
  }),
  'stuhome-notice': Object.freeze({
    id: 'stuhome-notice',
    label: '学工部最新通知',
    kind: 'notice',
    category: 'student',
    parser: 'list',
    url: 'https://stuhome.ustc.edu.cn/2316/list.htm',
    origin: 'https://stuhome.ustc.edu.cn/',
    hosts: Object.freeze(['stuhome.ustc.edu.cn'])
  }),
  'youth-news': Object.freeze({
    id: 'youth-news',
    label: '校团委校园要闻',
    kind: 'news',
    category: 'activity',
    parser: 'list',
    url: 'https://young.ustc.edu.cn/15062/list.htm',
    origin: 'https://young.ustc.edu.cn/',
    hosts: Object.freeze(['young.ustc.edu.cn'])
  }),
  ustcnet: Object.freeze({
    id: 'ustcnet',
    label: '网络信息中心公告',
    kind: 'notice',
    category: 'service',
    parser: 'list',
    url: 'https://ustcnet.ustc.edu.cn/33415/list.htm',
    origin: 'https://ustcnet.ustc.edu.cn/',
    hosts: Object.freeze(['ustcnet.ustc.edu.cn'])
  }),
  bwc: Object.freeze({
    id: 'bwc',
    label: '保卫与校园管理处公告',
    kind: 'notice',
    category: 'service',
    parser: 'list',
    url: 'https://bwc.ustc.edu.cn/5668/list.htm',
    origin: 'https://bwc.ustc.edu.cn/',
    hosts: Object.freeze(['bwc.ustc.edu.cn'])
  }),
  hospital: Object.freeze({
    id: 'hospital',
    label: '校医院信息公告',
    kind: 'notice',
    category: 'service',
    parser: 'list',
    url: 'https://hospital.ustc.edu.cn/xxgg/list.htm',
    origin: 'https://hospital.ustc.edu.cn/',
    hosts: Object.freeze(['hospital.ustc.edu.cn'])
  }),
  finance: Object.freeze({
    id: 'finance',
    label: '财务处通知公告',
    kind: 'notice',
    category: 'service',
    parser: 'list',
    url: 'https://finance.ustc.edu.cn/tzgg/list.htm',
    origin: 'https://finance.ustc.edu.cn/',
    hosts: Object.freeze(['finance.ustc.edu.cn'])
  }),
  oic: Object.freeze({
    id: 'oic',
    label: '国际合作与交流部通知',
    kind: 'notice',
    category: 'exchange',
    parser: 'list',
    url: 'https://oic.ustc.edu.cn/news-category/information/',
    origin: 'https://oic.ustc.edu.cn/',
    hosts: Object.freeze(['oic.ustc.edu.cn'])
  }),
  'lug-news': Object.freeze({
    id: 'lug-news',
    label: 'USTC LUG 新闻与预告',
    kind: 'news',
    category: 'tech',
    parser: 'list',
    url: 'https://lug.ustc.edu.cn/news/',
    origin: 'https://lug.ustc.edu.cn/',
    hosts: Object.freeze(['lug.ustc.edu.cn'])
  }),
  sgy: Object.freeze({
    id: 'sgy',
    label: '少年班学院通知公告',
    kind: 'notice',
    category: 'college',
    collegeTags: Object.freeze(['少院', '少年班']),
    parser: 'sgy',
    url: 'https://sgy.ustc.edu.cn/37821/list.htm',
    origin: 'https://sgy.ustc.edu.cn/',
    hosts: Object.freeze(['sgy.ustc.edu.cn'])
  }),
  saids: Object.freeze({
    id: 'saids',
    label: '人工智能与数据科学学院公告',
    kind: 'notice',
    category: 'college',
    collegeTags: Object.freeze(['人工智能', '数据科学', 'AI', '机器学习', '深度学习']),
    parser: 'list',
    url: 'https://saids.ustc.edu.cn/15435/list.htm',
    origin: 'https://saids.ustc.edu.cn/',
    hosts: Object.freeze(['saids.ustc.edu.cn'])
  }),
  cybersec: Object.freeze({
    id: 'cybersec',
    label: '网络空间安全学院公告',
    kind: 'notice',
    category: 'college',
    collegeTags: Object.freeze(['网安', '网络安全', '信息安全', '密码']),
    parser: 'list',
    url: 'https://cybersec.ustc.edu.cn/tzgg_23826/list.htm',
    origin: 'https://cybersec.ustc.edu.cn/',
    hosts: Object.freeze(['cybersec.ustc.edu.cn'])
  }),
  'cs-dynamic': Object.freeze({
    id: 'cs-dynamic',
    label: '计算机学院动态公告',
    kind: 'notice',
    category: 'college',
    collegeTags: Object.freeze(['计算机', '软件', '系统', '算法', '编译', '操作系统']),
    parser: 'list',
    url: 'https://cs.ustc.edu.cn/20159/list.htm',
    origin: 'https://cs.ustc.edu.cn/',
    hosts: Object.freeze(['cs.ustc.edu.cn'])
  }),
  sist: Object.freeze({
    id: 'sist',
    label: '信息科学技术学院通知公告',
    kind: 'notice',
    category: 'college',
    collegeTags: Object.freeze(['信息', '电子', '通信', '信号', '自动化', '电路', '微电子']),
    parser: 'list',
    url: 'https://sist.ustc.edu.cn/5142/list.htm',
    origin: 'https://sist.ustc.edu.cn/',
    hosts: Object.freeze(['sist.ustc.edu.cn'])
  })
});

const TEACH_SELECTORS = Object.freeze({
  rows: 'ul.article-list > li',
  link: 'span.post a[href]',
  title: 'span.post a',
  date: 'span.date'
});

const STUHOME_SELECTORS = Object.freeze({
  rows: 'ul.news_list > li',
  link: 'span.news_title a[href]',
  title: 'span.news_title a',
  date: 'span.news_meta'
});

const YOUTH_SELECTORS = Object.freeze({
  rows: 'ul.text-ul > li',
  link: 'a[href][title]',
  title: 'a[href][title]',
  date: 'i'
});

/** Explicit DOM selectors for the shared list parser. */
const SOURCE_SELECTORS = Object.freeze({
  teach: TEACH_SELECTORS,
  'teach-exam': TEACH_SELECTORS,
  'teach-exchange': TEACH_SELECTORS,
  'teach-info': TEACH_SELECTORS,
  stuhome: STUHOME_SELECTORS,
  'stuhome-notice': STUHOME_SELECTORS,
  ustcnet: STUHOME_SELECTORS,
  finance: STUHOME_SELECTORS,
  'cs-dynamic': STUHOME_SELECTORS,
  youth: YOUTH_SELECTORS,
  'youth-news': YOUTH_SELECTORS,
  library: Object.freeze({
    rows: 'ul.lists > li',
    link: 'a.item[href]',
    title: 'p',
    date: 'span.date'
  }),
  'library-lecture': Object.freeze({
    rows: 'ul.lists > li',
    link: 'a.item[href]',
    title: 'p',
    date: 'span.date'
  }),
  bwc: Object.freeze({
    rows: 'div.jzlb',
    link: 'a[href]',
    title: 'a[href]',
    date: 'div.sj, span, .time'
  }),
  hospital: Object.freeze({
    rows: 'ul.list > li',
    link: 'a[href]',
    title: 'a[href]',
    date: 'span, .time, .date'
  }),
  oic: Object.freeze({
    rows: 'article',
    link: 'a[href]',
    title: 'h2, h3, a[href]',
    date: 'time, .date, .meta',
    preferTitleNode: true
  }),
  'lug-news': Object.freeze({
    rows: 'article.archive__item',
    link: 'h2 a[href]',
    title: 'h2 a',
    date: 'time, p.page__meta'
  }),
  saids: Object.freeze({
    rows: 'ul.wp_article_list > li',
    link: 'a[href]',
    title: 'a[href]',
    date: 'span.Article_PublishDate, span.news_meta'
  }),
  cybersec: Object.freeze({
    rows: 'li.cle',
    link: 'a[href]',
    title: 'div.text',
    date: 'div.time',
    preferTitleNode: true
  }),
  sist: Object.freeze({
    rows: 'div.card',
    link: 'h5 a[href]',
    title: 'h5 a[href]',
    date: '.card-footer, .text-muted, small, span'
  })
});

const SOURCE_IDS = Object.freeze(Object.keys(FEED_SOURCES));
const CACHE_KEY = 'feed';
const CACHE_VERSION = 1;
const STALE_MS = 6 * 60 * 60 * 1000;
const RETRY_AFTER_FAILURE_MS = 10 * 60 * 1000;
const MAX_ITEMS_PER_SOURCE = 400;
const DETAIL_FETCH_LIMIT = 6;
const DETAIL_TIMEOUT_MS = 10_000;

const MAX_ID_LENGTH = 200;
const EPOCH_MIN = Date.UTC(1970, 0, 1);
const EPOCH_MAX = Date.UTC(2100, 11, 31, 23, 59, 59, 999);

function createEmptyCache() {
  const sources = {};
  for (const id of SOURCE_IDS) {
    sources[id] = { items: [], fetchedAt: null, error: null };
  }
  return { version: CACHE_VERSION, sources };
}

function parseStoredValue(raw) {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function hashKey(value) {
  let hash = 0x811c9dc5;
  const text = String(value);
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/** Only links on the source's own host are shown; no cross-site redirects. */
function sourceItemUrl(raw, source) {
  const url = safeHttpUrl(raw, source.origin);
  if (!url) return null;
  const host = new URL(url).hostname.toLowerCase();
  const allowed = source.hosts.some((allowedHost) => {
    const value = allowedHost.toLowerCase();
    return host === value || host.endsWith(`.${value}`);
  });
  return allowed ? url : null;
}

function boundedEpoch(value) {
  if (!Number.isSafeInteger(value)) return null;
  return value >= EPOCH_MIN && value <= EPOCH_MAX ? value : null;
}

function makeItemId(sourceId, url, fallback) {
  let key;
  if (url) {
    try {
      const parsed = new URL(url);
      key = `${parsed.pathname}${parsed.search}`;
    } catch {
      key = hashKey(fallback);
    }
  } else {
    key = hashKey(fallback);
  }
  const base = `${sourceId}:${key}`;
  return base.length <= MAX_ID_LENGTH
    ? base
    : `${sourceId}:h:${hashKey(key)}`;
}

function datePartsFromText(raw) {
  const text = sanitizeText(String(raw ?? ''), 80);
  if (!text) return null;
  const dates = [
    ...text.matchAll(/(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?/g)
  ];
  if (dates.length === 0) return null;

  const first = dates[0];
  const last = dates[dates.length - 1];
  const start = {
    year: Number(first[1]),
    month: Number(first[2]),
    day: Number(first[3])
  };
  if (shanghaiEpoch(start.year, start.month, start.day) == null) return null;

  let end = null;
  if (dates.length > 1) {
    end = {
      year: Number(last[1]),
      month: Number(last[2]),
      day: Number(last[3])
    };
    if (shanghaiEpoch(end.year, end.month, end.day) == null) end = null;
  }

  return { start, end, date: formatDate(start) };
}

function formatDate(parts) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
}

function parseClockRange(raw) {
  const text = sanitizeText(String(raw ?? ''), 80);
  if (!text) return null;
  const match = text.match(
    /(\d{1,2})\s*[:：]\s*(\d{2})(?:\s*[:：]\s*(\d{2}))?\s*(?:[-–—－~～至到]\s*(\d{1,2})\s*[:：]\s*(\d{2})(?:\s*[:：]\s*(\d{2}))?)?/
  );
  if (!match) return null;

  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  const hasEnd = match[4] != null && match[5] != null;
  const endHour = hasEnd ? Number(match[4]) : null;
  const endMinute = hasEnd ? Number(match[5]) : null;
  if (hasEnd && (endHour > 23 || endMinute > 59)) return null;

  return {
    startHour: hour,
    startMinute: minute,
    endHour,
    endMinute
  };
}

function eventEpochs(dateInfo, clockInfo) {
  if (!dateInfo || !clockInfo) return { start: null, end: null };
  let start = shanghaiEpoch(
    dateInfo.start.year,
    dateInfo.start.month,
    dateInfo.start.day,
    clockInfo.startHour,
    clockInfo.startMinute
  );
  if (start == null) return { start: null, end: null };

  let end = null;
  if (clockInfo.endHour != null) {
    const endDate = dateInfo.end ?? dateInfo.start;
    end = shanghaiEpoch(
      endDate.year,
      endDate.month,
      endDate.day,
      clockInfo.endHour,
      clockInfo.endMinute
    );
    if (end != null && end < start) end += 24 * 60 * 60 * 1000;
  }
  return { start, end };
}

function dayEpoch(dateText) {
  const info = datePartsFromText(dateText);
  if (!info) return null;
  return shanghaiEpoch(info.start.year, info.start.month, info.start.day);
}

/**
 * Some official notice lists print only MM-DD.  Infer the year from the
 * current Asia/Shanghai date and never place a posted notice in the future
 * (a 12-30 row seen in January belongs to the previous year).
 */
function monthDayDate(raw, nowMs) {
  const text = sanitizeText(String(raw ?? ''), 40);
  if (!text) return null;
  const match = text.match(/(?:^|\D)(\d{1,2})\s*[-/.月]\s*(\d{1,2})(?:\s*日)?(?:\D|$)/);
  if (!match) return null;

  const month = Number(match[1]);
  const day = Number(match[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const currentYear = new Date(nowMs + 8 * 60 * 60 * 1000).getUTCFullYear();
  let year = currentYear;
  let epoch = shanghaiEpoch(year, month, day);
  if (epoch == null) return null;
  if (epoch > nowMs + 36 * 60 * 60 * 1000) {
    year -= 1;
    epoch = shanghaiEpoch(year, month, day);
    if (epoch == null) return null;
  }

  const start = { year, month, day };
  return { start, end: null, date: formatDate(start) };
}

function normalizeCachedItem(raw, sourceId) {
  if (!raw || typeof raw !== 'object') return null;
  const title = sanitizeText(raw.title, 500);
  if (!title) return null;

  let start = boundedEpoch(raw.start);
  let end = boundedEpoch(raw.end);
  if (start == null) end = null;
  else if (end != null && end < start) end = null;
  const date = raw.date == null ? null : sanitizeText(String(raw.date), 40) || null;
  const time = raw.time == null ? null : sanitizeText(String(raw.time), 40) || null;
  const location = raw.location == null ? null : sanitizeText(String(raw.location), 300) || null;
  const url = sourceItemUrl(raw.url, FEED_SOURCES[sourceId]);
  const rawId = sanitizeText(String(raw.id ?? ''), 400);
  const fallback = `${date ?? ''}|${time ?? ''}|${title}`;
  const id =
    rawId && rawId.length <= MAX_ID_LENGTH
      ? rawId
      : makeItemId(sourceId, url, fallback);

  return {
    id,
    source: sourceId,
    title,
    url,
    date,
    time,
    location,
    start,
    end,
    secondClassroom: raw.secondClassroom === true,
    reason: '',
    past: false
  };
}

/** Normalise a cached feed without ever throwing on corrupt storage. */
function loadCache(read) {
  let raw = null;
  try {
    raw = parseStoredValue(read(CACHE_KEY));
  } catch {
    raw = null;
  }

  const cache = createEmptyCache();
  if (!raw || typeof raw !== 'object' || !raw.sources) return cache;

  for (const id of SOURCE_IDS) {
    const source = raw.sources[id];
    if (!source || typeof source !== 'object') continue;
    if (Array.isArray(source.items)) {
      const seen = new Set();
      const items = [];
      for (const entry of source.items) {
        const item = normalizeCachedItem(entry, id);
        if (!item || seen.has(item.id)) continue;
        seen.add(item.id);
        items.push(item);
        if (items.length >= MAX_ITEMS_PER_SOURCE) break;
      }
      cache.sources[id].items = items;
    }
    const fetchedAt = boundedEpoch(source.fetchedAt);
    if (fetchedAt != null) cache.sources[id].fetchedAt = fetchedAt;
    if (typeof source.error === 'string' && source.error) {
      cache.sources[id].error = sanitizeText(source.error, 240);
    }
  }
  return cache;
}

function parseNewsHtml(html, source = FEED_SOURCES.news) {
  const $ = load(String(html ?? ''));
  let rows = $('ul.info-list').first().children('li').toArray();
  if (rows.length === 0) rows = $('ul.info-list li').toArray();

  const items = [];
  const seen = new Set();

  for (const row of rows) {
    const element = $(row);
    const link = element.find('a[href]').first();
    if (link.length === 0) continue;

    const title = sanitizeText(link.attr('title') || link.text(), 500);
    if (!title) continue;

    const href = String(link.attr('href') ?? '').trim();
    const url = href.startsWith('#') ? null : sourceItemUrl(href, source);
    const rawDate = element.find('.date').first().text();
    const dateInfo = datePartsFromText(rawDate);
    const date = dateInfo?.date ?? (sanitizeText(rawDate, 40) || null);

    const id = makeItemId(source.id, url, `${date ?? ''}|${title}`);
    if (seen.has(id)) continue;
    seen.add(id);

    items.push({
      id,
      source: source.id,
      title,
      url,
      date,
      time: null,
      location: null,
      start: null,
      end: null,
      secondClassroom: false,
      reason: '',
      past: false
    });
    if (items.length >= MAX_ITEMS_PER_SOURCE) break;
  }
  return items;
}

function findLugTable($) {
  const tables = $('table').toArray();
  for (const table of tables) {
    const headers = $(table)
      .find('thead th')
      .toArray()
      .map((cell) => sanitizeText($(cell).text(), 40));
    if (headers.length === 0) continue;
    const hasDate = headers.some((text) => text.includes('日期'));
    const hasTime = headers.some((text) => text.includes('时间'));
    const hasContent = headers.some((text) => text.includes('内容'));
    if (hasDate && hasTime && hasContent) {
      return {
        table,
        index: {
          date: headers.findIndex((text) => text.includes('日期')),
          time: headers.findIndex((text) => text.includes('时间')),
          location: headers.findIndex((text) => text.includes('地点')),
          content: headers.findIndex((text) => text.includes('内容'))
        }
      };
    }
  }
  return null;
}

function parseLugHtml(html) {
  const $ = load(String(html ?? ''));
  const found = findLugTable($);
  if (!found) return [];

  const rows = $(found.table).find('tbody tr').toArray();
  const sourceRows = rows.length > 0 ? rows : $(found.table).find('tr').toArray();
  const items = [];
  const seen = new Set();

  for (const row of sourceRows) {
    const cells = $(row).find('td').toArray();
    if (cells.length < 3) continue;

    const readCell = (index) => (index >= 0 && index < cells.length ? $(cells[index]) : $([]));
    const contentCell = readCell(found.index.content);
    const link = contentCell.find('a[href]').first();
    const title = sanitizeText(link.attr('title') || link.text() || contentCell.text(), 500);
    if (!title) continue;

    const href = link.length > 0 ? String(link.attr('href') ?? '').trim() : '';
    const url = href && !href.startsWith('#') ? sourceItemUrl(href, FEED_SOURCES.lug) : null;

    const dateRaw = sanitizeText(readCell(found.index.date).text(), 80);
    const dateInfo = datePartsFromText(dateRaw);
    const timeRaw = sanitizeText(readCell(found.index.time).text(), 80) || null;
    const clockInfo = parseClockRange(timeRaw);
    const { start, end } = eventEpochs(dateInfo, clockInfo);
    const location = sanitizeText(readCell(found.index.location).text(), 300) || null;

    const id = makeItemId('lug', url, `${dateRaw}|${timeRaw ?? ''}|${title}`);
    if (seen.has(id)) continue;
    seen.add(id);

    items.push({
      id,
      source: 'lug',
      title,
      url,
      date: dateInfo?.date ?? (dateRaw || null),
      time: timeRaw,
      location,
      start,
      end,
      secondClassroom: false,
      reason: '',
      past: false
    });
    if (items.length >= MAX_ITEMS_PER_SOURCE) break;
  }
  return items;
}

function parseNoticeList(html, source, nowMs) {
  const selectors = SOURCE_SELECTORS[source.id];
  if (!selectors) throw new Error(`来源 ${source.id} 缺少列表选择器`);

  const $ = load(String(html ?? ''));
  const rows = $(selectors.rows).toArray();
  const items = [];
  const seen = new Set();

  for (const row of rows) {
    const element = $(row);
    const link = element.find(selectors.link).first();
    if (link.length === 0) continue;

    const titleNode = selectors.title ? element.find(selectors.title).first() : link;
    const primaryTitle = selectors.preferTitleNode
      ? (titleNode.attr('title') || titleNode.text() || link.attr('title') || link.text())
      : (link.attr('title') || titleNode.text() || link.text());
    const title = sanitizeText(primaryTitle, 500);
    if (!title) continue;

    let dateInfo = null;
    for (const dateEl of element.find(selectors.date).toArray()) {
      const dateRaw = sanitizeText($(dateEl).text(), 80);
      dateInfo = datePartsFromText(dateRaw) ?? monthDayDate(dateRaw, nowMs);
      if (dateInfo) break;
    }
    if (!dateInfo) {
      const fallbackRaw = sanitizeText(element.text(), 240);
      dateInfo = datePartsFromText(fallbackRaw);
    }
    if (!dateInfo) continue;

    const href = String(link.attr('href') ?? '').trim();
    const url = href && !href.startsWith('#') ? sourceItemUrl(href, source) : null;

    const id = makeItemId(source.id, url, `${dateInfo.date}|${title}`);
    if (seen.has(id)) continue;
    seen.add(id);

    items.push({
      id,
      source: source.id,
      title,
      url,
      date: dateInfo.date,
      time: null,
      location: null,
      start: null,
      end: null,
      secondClassroom: false,
      reason: '',
      past: false
    });
    if (items.length >= MAX_ITEMS_PER_SOURCE) break;
  }
  return items;
}

function parseSgyNoticeHtml(html, source) {
  const $ = load(String(html ?? ''));
  const rows = $('ul.notice_list > li').toArray();
  const items = [];
  const seen = new Set();

  for (const row of rows) {
    const element = $(row);
    const link = element.find('a[href]').first();
    if (link.length === 0) continue;

    const titleNode = element.find('h2.ellipsis3, h2, .notice_list_font').first();
    const title = sanitizeText(link.attr('title') || titleNode.text() || link.text(), 500);
    if (!title) continue;

    const dateParts = element
      .find('div.notice_list_date p')
      .toArray()
      .map((node) => sanitizeText($(node).text(), 30))
      .filter(Boolean);
    let dateInfo = null;
    if (dateParts.length >= 2) {
      const combined = `${dateParts[1]}/${dateParts[0]}`;
      dateInfo = datePartsFromText(combined);
    }
    if (!dateInfo) {
      dateInfo = datePartsFromText(sanitizeText(element.text(), 120));
    }
    if (!dateInfo) continue;

    const href = String(link.attr('href') ?? '').trim();
    const url = href && !href.startsWith('#') ? sourceItemUrl(href, source) : null;

    const id = makeItemId(source.id, url, `${dateInfo.date}|${title}`);
    if (seen.has(id)) continue;
    seen.add(id);

    items.push({
      id,
      source: source.id,
      title,
      url,
      date: dateInfo.date,
      time: null,
      location: null,
      start: null,
      end: null,
      secondClassroom: false,
      reason: '',
      past: false
    });
    if (items.length >= MAX_ITEMS_PER_SOURCE) break;
  }
  return items;
}

/**
 * The main 通知公告 page prints one table per notice category with MM-DD
 * dates.  Rows without both a title link and a valid date are ignored, which
 * also skips navigation and layout tables.
 */
function parseUstcNotices(html, source, nowMs) {
  const $ = load(String(html ?? ''));
  let rows = $('table[frag] tr').toArray();
  if (rows.length === 0) rows = $('table tr').toArray();
  const items = [];
  const seen = new Set();

  for (const row of rows) {
    const element = $(row);
    if (element.find('td').length > 8) continue;
    const link = element.find('td a[href]').first();
    if (link.length === 0) continue;

    const title = sanitizeText(link.attr('title') || link.text(), 500);
    if (!title) continue;

    const dateRaw = sanitizeText(element.find('td').last().text(), 80);
    const dateInfo = datePartsFromText(dateRaw) ?? monthDayDate(dateRaw, nowMs);
    if (!dateInfo) continue;

    const href = String(link.attr('href') ?? '').trim();
    const url = href && !href.startsWith('#') ? sourceItemUrl(href, source) : null;

    const id = makeItemId(source.id, url, `${dateInfo.date}|${title}`);
    if (seen.has(id)) continue;
    seen.add(id);

    items.push({
      id,
      source: source.id,
      title,
      url,
      date: dateInfo.date,
      time: null,
      location: null,
      start: null,
      end: null,
      secondClassroom: false,
      reason: '',
      past: false
    });
    if (items.length >= MAX_ITEMS_PER_SOURCE) break;
  }
  return items;
}

function extractClockText(raw) {
  const text = sanitizeText(String(raw ?? ''), 120);
  const match = text.match(
    /\d{1,2}\s*[:：]\s*\d{2}(?:\s*[:：]\s*\d{2})?(?:\s*[-–—－~～至到]\s*\d{1,2}\s*[:：]\s*\d{2}(?:\s*[:：]\s*\d{2})?)?/
  );
  return match ? sanitizeText(match[0], 40) : null;
}

/**
 * A library lecture detail page labels the activity with 时间/地点.  The list
 * date is only the publication date, so it is never used as the event date.
 */
function parseLectureDetail(html, nowMs) {
  const $ = load(String(html ?? ''));
  const body = $('.post-body').first();
  if (body.length === 0) return null;

  const lines = body
    .find('p')
    .toArray()
    .map((node) => sanitizeText($(node).text(), 300))
    .filter(Boolean);

  const timeLine = lines.find((line) => /^(?:活动|讲座|培训|报告)?时间\s*[：:]/.test(line));
  if (!timeLine) return null;
  const timeValue = timeLine.replace(/^(?:活动|讲座|培训|报告)?时间\s*[：:]\s*/, '');
  const dateInfo = datePartsFromText(timeValue) ?? monthDayDate(timeValue, nowMs);
  const clockInfo = parseClockRange(timeValue);
  if (!dateInfo || !clockInfo) return null;
  const { start, end } = eventEpochs(dateInfo, clockInfo);
  if (start == null) return null;

  const locationLine = lines.find((line) => /^地点\s*[：:]/.test(line));
  const location = locationLine
    ? sanitizeText(locationLine.replace(/^地点\s*[：:]\s*/, ''), 300) || null
    : null;

  // Only an explicit statement or badge counts as 二课; otherwise leave false.
  const secondClassroom = /(?:已纳入|纳入)\s*第二课堂|二课(?:报名|学时|二维码)/.test(
    body.text()
  );

  return {
    date: dateInfo.date,
    time: extractClockText(timeValue),
    location,
    start,
    end,
    secondClassroom
  };
}

async function parseLibraryLectures(html, source, nowMs, context) {
  const seeds = parseNoticeList(html, source, nowMs);
  const items = [];
  const seen = new Set();
  let attempts = 0;

  for (const seed of seeds) {
    if (attempts >= DETAIL_FETCH_LIMIT) break;
    if (!seed.url) continue;
    attempts += 1;

    let detailHtml;
    try {
      detailHtml = await fetchText(seed.url, {
        fetch: context.fetch,
        allowHosts: source.hosts,
        signal: context.signal,
        timeoutMs: DETAIL_TIMEOUT_MS
      });
    } catch {
      continue;
    }

    const detail = parseLectureDetail(detailHtml, nowMs);
    if (!detail) continue;

    const id = makeItemId(source.id, seed.url, `${detail.date}|${seed.title}`);
    if (seen.has(id)) continue;
    seen.add(id);

    items.push({
      id,
      source: source.id,
      title: seed.title,
      url: seed.url,
      date: detail.date,
      time: detail.time,
      location: detail.location,
      start: detail.start,
      end: detail.end,
      secondClassroom: detail.secondClassroom,
      reason: '',
      past: false
    });
    if (items.length >= MAX_ITEMS_PER_SOURCE) break;
  }
  return items;
}

async function parseSourceHtml(html, source, nowMs, context) {
  switch (source.parser) {
    case 'news':
      return parseNewsHtml(html, source);
    case 'lug':
      return parseLugHtml(html);
    case 'ustc-notice':
      return parseUstcNotices(html, source, nowMs);
    case 'sgy':
      return parseSgyNoticeHtml(html, source);
    case 'list':
      return parseNoticeList(html, source, nowMs);
    case 'library-lecture':
      return parseLibraryLectures(html, source, nowMs, context);
    default:
      throw new Error(`来源 ${source.id} 没有可用的解析器`);
  }
}

function normalizeSourceFilter(source, category) {
  let ids;
  if (source == null || source === '' || source === 'all') {
    ids = [...SOURCE_IDS];
  } else {
    const values = (Array.isArray(source) ? source : [source])
      .flatMap((value) => String(value).split(','))
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean);
    ids = SOURCE_IDS.filter((id) => values.includes(id));
  }
  if (category != null && category !== '' && category !== 'all') {
    const cats = (Array.isArray(category) ? category : [category])
      .flatMap((v) => String(v).split(','))
      .map((v) => v.trim().toLowerCase())
      .filter(Boolean);
    ids = ids.filter((id) => cats.includes(FEED_SOURCES[id].category));
  }
  return ids;
}

function normalizeInterests(interests) {
  if (interests == null) return [];
  const values = Array.isArray(interests)
    ? interests
    : String(interests).split(/[,，、;；\n]/);
  const result = [];
  const seen = new Set();
  for (const value of values) {
    const display = sanitizeText(String(value), 60);
    const key = display.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(display);
    if (result.length >= 20) break;
  }
  return result;
}

function toEpoch(value) {
  if (Number.isFinite(value)) return value;
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime();
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function normalizeAgenda(agenda) {
  if (!Array.isArray(agenda)) return [];
  const result = [];
  for (const entry of agenda) {
    if (!entry || typeof entry !== 'object') continue;
    const start = toEpoch(entry.start);
    if (start == null) continue;
    const end = toEpoch(entry.end);
    if (!blocksTime(entry)) continue;
    result.push({ id:entry.id, start, end: end == null || end < start ? start : end });
  }
  return result;
}

/**
 * The caller says which stretch of time the imported agenda actually covers.
 * Without a complete range a missing overlap proves nothing, so the feed must
 * not report "no conflict".
 */
function normalizeAgendaCoverage(coverage) {
  if (!coverage || typeof coverage !== 'object') return null;
  const start = toEpoch(coverage.start);
  const end = toEpoch(coverage.end);
  if (start == null || end == null || end <= start) return null;
  return { start, end, complete: coverage.complete === true };
}

/** An entry with no end (or end === start) occupies a single instant. */
function occupiedInterval(start, end) {
  if (start == null) return null;
  if (end == null || end <= start) return { start, end: start, instant: true };
  return { start, end, instant: false };
}

/**
 * Half-open intervals [start, end): adjacent ranges do not conflict, while an
 * instant conflicts with a range it touches at the range's start and not at
 * its end.  Two instants conflict only when they are the same instant.
 */
function intervalsConflict(a, b) {
  if (!a || !b) return false;
  if (a.instant && b.instant) return a.start === b.start;
  if (a.instant) return b.start <= a.start && a.start < b.end;
  if (b.instant) return a.start <= b.start && b.start < a.end;
  return a.start < b.end && b.start < a.end;
}

function coverageCovers(interval, coverage) {
  if (!interval || !coverage || coverage.complete !== true) return false;
  if (interval.instant) {
    return interval.start >= coverage.start && interval.start < coverage.end;
  }
  return interval.start >= coverage.start && interval.end <= coverage.end;
}

function overlapsAgenda(item, agenda) {
  const interval = occupiedInterval(item.start, item.end);
  if (!interval || agenda.length === 0) return false;
  return agenda.some(entry => (!entry.id || (entry.id !== item.id && (!item.youthItemId || entry.id !== 'youth_' + item.youthItemId)))
    && intervalsConflict(interval, occupiedInterval(entry.start, entry.end)));
}

function itemDateEpoch(item) {
  return item.start ?? dayEpoch(item.date ?? item.publishDate);
}

const ACTIVITY_CUE_RE = /(?:讲座|学术报告|报告会|论坛|沙龙|宣讲|宣介会|培训|工作坊|研讨会|大赛|竞赛|挑战杯|比武|比赛|运动会|音乐会|晚会|演出|放映会|观影|桌游|小聚|招新|招募|夏令营|寒期学校|暑期学校|打卡|马拉松|体验课|开放日|征集)/;
const POST_SUMMARY_RE = /(?:圆满举办|顺利召开|取得佳绩|获奖名单|总结|回顾|初评结果|拟推荐|名单公示|公示$)/;
const REG_CUE_RE = /(?:报名|申报|预约|招募|征集|参赛|抢票)/;

/**
 * Separate actionable activities (events, second-classroom activities, lectures,
 * competitions, club meetups) from general notices and campus news.
 */
export function classifyItemIntent(item, sourceMeta = null) {
  const title = typeof item?.title === 'string' ? item.title : '';
  let intent;
  if (item?.intent === 'activity' || item?.intent === 'notice') {
    intent = item.intent;
  } else if (sourceMeta?.kind === 'event' || item?.source === 'youth-enrolling') {
    intent = 'activity';
  } else if (ACTIVITY_CUE_RE.test(title) && !POST_SUMMARY_RE.test(title)) {
    intent = 'activity';
  } else {
    intent = 'notice';
  }

  const requiresRegistration = item?.requiresRegistration === true
    || item?.source === 'youth-enrolling'
    || (intent === 'activity' && REG_CUE_RE.test(title));

  return { intent, requiresRegistration };
}

function itemKindOf(item) {
  if (item?.source && FEED_SOURCES[item.source]) return FEED_SOURCES[item.source].kind;
  if (item?.intent === 'activity' || item?.start != null) return 'event';
  return 'news';
}

function computePast(item, nowMs) {
  if (itemKindOf(item) !== 'event') return false;
  if (item.end != null) return item.end < nowMs;
  if (item.start != null) return item.start < nowMs;
  const day = dayEpoch(item.date);
  if (day != null) return day + 24 * 60 * 60 * 1000 < nowMs;
  return false;
}

function chronologicalRank(item) {
  if (itemKindOf(item) !== 'event') {
    return dayEpoch(item.date ?? item.publishDate) != null ? 2 : 4;
  }
  if (item.start != null) return item.past ? 3 : 0;
  if (item.date && dayEpoch(item.date) != null) return item.past ? 3 : 1;
  return item.past ? 3 : 4;
}

/** Time ordering: actionable upcoming events, then recent news, then history. */
function compareChronological(a, b) {
  const rankA = chronologicalRank(a);
  const rankB = chronologicalRank(b);
  if (rankA !== rankB) return rankA - rankB;

  const timeA = itemDateEpoch(a);
  const timeB = itemDateEpoch(b);
  if (timeA != null && timeB != null && timeA !== timeB) {
    // Upcoming events (including date-only ones) soonest first; news and
    // history newest first.
    if (rankA <= 1) return timeA - timeB;
    return timeB - timeA;
  }
  if (timeA == null && timeB != null) return 1;
  if (timeA != null && timeB == null) return -1;
  return a.title.localeCompare(b.title, 'zh-CN');
}

function buildReason(item, interests, agenda, coverage, nowMs) {
  const haystack = `${item.title} ${item.location ?? ''}`.toLowerCase();
  const hits = interests.filter((term) => haystack.includes(term.toLowerCase()));
  const reasons = [];
  if (hits.length > 0) reasons.push(`兴趣匹配：${hits.slice(0, 3).join('、')}`);

  const kind = itemKindOf(item);
  if (kind === 'notice') {
    reasons.push('学校通知');
  } else if (kind === 'news') {
    reasons.push('校园新闻');
  } else if (item.past) {
    reasons.push('已结束');
  } else if (item.start != null) {
    reasons.push(item.start > nowMs ? '未开始' : '进行中');
    if (item.secondClassroom) reasons.push('计入二课');
    const interval = occupiedInterval(item.start, item.end);
    if (overlapsAgenda(item, agenda)) {
      reasons.push('与已导入日程冲突');
    } else if (coverageCovers(interval, coverage)) {
      reasons.push('与已导入日程不冲突');
    } else {
      reasons.push('本地日程未完整覆盖该时段，是否冲突待核对');
    }
  } else {
    reasons.push(item.date ? '具体时间待公布' : '时间待公布');
    if (agenda.length > 0) reasons.push('是否冲突待核对');
  }
  return reasons.join('；');
}


function publicItem(item, interests, agenda, nowMs, coverage, sourceMeta = null) {
  const past = computePast(item, nowMs);
  const meta = sourceMeta ?? FEED_SOURCES[item.source] ?? null;
  const { intent, requiresRegistration } = classifyItemIntent(item, meta);
  const projected = {
    id: item.id,
    source: item.source,
    category: item.category ?? meta?.category ?? 'campus',
    intent,
    requiresRegistration,
    title: item.title,
    url: item.url,
    ...(intent === 'activity' && meta?.kind !== 'event' && item.start == null && item.source !== 'youth-enrolling'
      ? { date: null, publishDate: item.date ?? null } : { date: item.date ?? null }),
    time: item.time ?? null,
    location: item.location ?? null,
    start: item.start ?? null,
    end: item.end ?? null,
    secondClassroom: item.secondClassroom === true,
    reason: buildReason({ ...item, past }, interests, agenda, coverage, nowMs),
    past
  };
  if (item.organizer) projected.organizer = item.organizer;
  if (item.enrollment && typeof item.enrollment === 'object') projected.enrollment = item.enrollment;
  if (item.hours !== undefined && item.hours !== null) projected.hours = item.hours;
  if (item.module) projected.module = item.module;
  if (item.youthItemId) projected.youthItemId = item.youthItemId;
  if (item.registered !== undefined && item.registered !== null) projected.registered = item.registered;
  return projected;
}

function memoryStore() {
  const map = new Map();
  return {
    read: (key) => map.get(key),
    write: (key, value) => map.set(key, value)
  };
}

const REFRESH_CONCURRENCY = 6;


/**
 * createFeed({read, write, fetch, now})
 *
 * `read`/`write` are synchronous key/value storage supplied by the host,
 * `fetch` and `now` are injectable for tests. `query` is strictly local;
 * callers use `refresh` when they want to check the network.
 */
export function createFeed(options = {}) {
  const fallback = memoryStore();
  const read = typeof options.read === 'function' ? options.read : fallback.read;
  const write = typeof options.write === 'function' ? options.write : fallback.write;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = typeof options.now === 'function' ? options.now : Date.now;

  const cache = loadCache(read);
  let revision = 0;
  let fallbackRecommender = null;
  let refreshing = null;
  let lastAttempt = 0;
  let closed = false;
  let controller = null;

  function writeCache() {
    revision++;
    try {
      write(CACHE_KEY, cache);
    } catch {
      // A broken host store must not take the feed down; the in-memory copy
      // still serves this process.
    }
  }

  function statuses(ids, extraSources = []) {
    return [
      ...ids.map((id) => ({
        id,
        label: FEED_SOURCES[id].label,
        category: FEED_SOURCES[id].category,
        fetchedAt: cache.sources[id].fetchedAt ?? null,
        error: cache.sources[id].error ?? null
      })),
      ...extraSources
    ];
  }

  function isStale(id) {
    const fetchedAt = cache.sources[id].fetchedAt;
    if (!Number.isFinite(fetchedAt)) return true;
    if (cache.sources[id].error) return true;
    return now() - fetchedAt >= STALE_MS;
  }

  function latestFetchedAt(ids) {
    let latest = null;
    for (const id of ids) {
      const value = cache.sources[id].fetchedAt;
      if (Number.isFinite(value) && (latest == null || value > latest)) latest = value;
    }
    return latest;
  }

  async function runRefresh() {
    controller = new AbortController();
    const refreshNow = now();
    lastAttempt = refreshNow;
    const signal = controller.signal;

    const results = await mapLimited(SOURCE_IDS, REFRESH_CONCURRENCY, async (id) => {
      const source = FEED_SOURCES[id];
      const html = await fetchText(source.url, {
        fetch: fetchImpl,
        allowHosts: source.hosts,
        signal
      });
      const items = await parseSourceHtml(html, source, refreshNow, {
        fetch: fetchImpl,
        signal
      });
      if (items.length === 0) {
        throw new Error('页面中没有解析到条目');
      }
      return { id, items };
    });

    if (closed) {
      return { sources: statuses(SOURCE_IDS), fetchedAt: latestFetchedAt(SOURCE_IDS) };
    }

    const fetchedAt = now();
    results.forEach((result, index) => {
      const id = SOURCE_IDS[index];
      if (result.status === 'fulfilled') {
        cache.sources[id] = {
          items: result.value.items.slice(0, MAX_ITEMS_PER_SOURCE),
          fetchedAt,
          error: null
        };
      } else {
        // Keep the last successful items and timestamp; expose the fault.
        cache.sources[id] = {
          ...cache.sources[id],
          error: errorText(result.reason, '来源暂时不可用')
        };
      }
    });
    writeCache();

    return { sources: statuses(SOURCE_IDS), fetchedAt: latestFetchedAt(SOURCE_IDS) };
  }

  function refresh(refreshOptions = {}) {
    if (closed) {
      return Promise.resolve({
        sources: statuses(SOURCE_IDS),
        fetchedAt: latestFetchedAt(SOURCE_IDS)
      });
    }
    if (refreshing) return refreshing;

    const force = refreshOptions?.force === true;
    const stale = SOURCE_IDS.some((id) => isStale(id));
    if (!force && !stale) {
      return Promise.resolve({
        sources: statuses(SOURCE_IDS),
        fetchedAt: latestFetchedAt(SOURCE_IDS)
      });
    }

    if (!force && lastAttempt > 0 && now() - lastAttempt < RETRY_AFTER_FAILURE_MS) {
      // A non-force refresh (including the tool path) must not hammer a source
      // that just failed.  An explicit {force:true} still bypasses this.
      return Promise.resolve({
        sources: statuses(SOURCE_IDS),
        fetchedAt: latestFetchedAt(SOURCE_IDS)
      });
    }

    refreshing = runRefresh()
      .catch((error) => {
        // runRefresh catches per-source failures, so this is unexpected.
        for (const id of SOURCE_IDS) {
          cache.sources[id] = {
            ...cache.sources[id],
            error: errorText(error, '刷新失败')
          };
        }
        writeCache();
        return { sources: statuses(SOURCE_IDS), fetchedAt: latestFetchedAt(SOURCE_IDS) };
      })
      .finally(() => {
        refreshing = null;
        controller = null;
      });

    return refreshing;
  }


  function getItemById(id) {
    for (const srcId of SOURCE_IDS) {
      const found = cache.sources[srcId].items.find((entry) => entry.id === id);
      if (found) return found;
    }
    return null;
  }

  function filterTokens(raw) {
    if (raw == null || raw === '' || raw === 'all') return null;
    return (Array.isArray(raw) ? raw : [raw])
      .flatMap((v) => String(v).split(','))
      .map((v) => v.trim().toLowerCase())
      .filter(Boolean);
  }

  function query(queryOptions = {}) {
    const selectedIds = normalizeSourceFilter(queryOptions?.source, queryOptions?.category);

    const sourceTokens = filterTokens(queryOptions?.source);
    const categoryTokens = filterTokens(queryOptions?.category);
    const intentFilter = queryOptions?.intent === 'activity' || queryOptions?.intent === 'notice'
      ? queryOptions.intent
      : null;
    const keyword = sanitizeText(String(queryOptions?.keyword ?? ''), 120).toLowerCase();
    const interests = normalizeInterests(queryOptions?.interests);
    const agenda = normalizeAgenda(queryOptions?.agenda);
    const coverage = normalizeAgendaCoverage(queryOptions?.agendaCoverage);
    const sort =
      queryOptions?.sort === 'recommended' || queryOptions?.sort === 'recommend'
        ? 'recommend'
        : 'time';
    const nowMs = now();

    const extraSourceMap = new Map();
    const availableExtraSources = [];
    const matchedExtraSources = [];
    for (const src of Array.isArray(queryOptions?.extraSources) ? queryOptions.extraSources : []) {
      if (!src || typeof src !== 'object' || !src.id) continue;
      if (!extraSourceMap.has(src.id)) availableExtraSources.push(src);
      extraSourceMap.set(src.id, src);
      const srcOk = !sourceTokens || sourceTokens.includes(String(src.id).toLowerCase());
      const catOk = !categoryTokens || categoryTokens.includes(String(src.category ?? 'campus').toLowerCase());
      if (srcOk && catOk) matchedExtraSources.push(src);
    }
    // The source picker offers every feed that exists; the active filters only
    // narrow `sources`, which stays the result statistic.
    const availableIds = [...SOURCE_IDS];

    let items = [];
    for (const id of selectedIds) {
      items.push(...cache.sources[id].items);
    }
    for (const extra of Array.isArray(queryOptions?.extraItems) ? queryOptions.extraItems : []) {
      if (!extra || typeof extra !== 'object' || !extra.id || !extra.title) continue;
      const sid = String(extra.source ?? '').toLowerCase();
      const cat = String(extra.category ?? extraSourceMap.get(extra.source)?.category ?? 'activity').toLowerCase();
      if (sourceTokens && !sourceTokens.includes(sid)) continue;
      if (categoryTokens && !categoryTokens.includes(cat)) continue;
      items.push(extra);
    }
    const seenIds = new Set();
    items = items.filter(item => !seenIds.has(item.id) && seenIds.add(item.id));

    if (keyword) {
      items = items.filter((item) => {
        const haystack = `${item.title} ${item.location ?? ''} ${item.organizer ?? ''} ${item.date ?? ''}`.toLowerCase();
        return haystack.includes(keyword);
      });
    }

    let projected = items.map((item) => publicItem(item, interests, agenda, nowMs, coverage, extraSourceMap.get(item.source) ?? null));
    if (intentFilter) {
      projected = projected.filter((item) => item.intent === intentFilter);
    }

    let sorted;
    if (sort === 'recommend') {
      if (!queryOptions?.recommender && !fallbackRecommender) {
        fallbackRecommender = createRecommender({ now });
      }
      const recommender = queryOptions?.recommender ?? fallbackRecommender;
      const explicitSourceFilter = Boolean(queryOptions?.source && queryOptions.source !== 'all');
      const explicitKeywordFilter = Boolean(keyword);
      sorted = recommender.rank(projected, {
        nowMs,
        interests,
        userContext: queryOptions?.userContext,
        explicitSourceFilter,
        explicitKeywordFilter,
        dedupe: queryOptions?.dedupe !== false,
        getSourceMeta: (id) => FEED_SOURCES[id] ?? extraSourceMap.get(id) ?? null,
        agendaInfo: {
          hasAgenda: agenda.length > 0,
          overlaps: (item) => overlapsAgenda(item, agenda),
          covered: (item) => coverageCovers(occupiedInterval(item.start, item.end), coverage)
        }
      });
    } else {
      sorted = projected.sort(compareChronological);
    }

    const selectedStatuses = statuses(selectedIds, matchedExtraSources);
    const allBuiltInFailed = SOURCE_IDS.length > 0 && SOURCE_IDS.every((id) => {
      const s = cache.sources[id];
      return Boolean(s?.error) && (!Array.isArray(s?.items) || s.items.length === 0);
    });
    const fault = allBuiltInFailed && sorted.length === 0
      ? makeFault('upstream', 'feed_sources_unavailable')
      : null;

    return {
      items: sorted,
      sources: selectedStatuses,
      availableSources: statuses(availableIds, availableExtraSources),
      ...(fault ? { fault } : {})
    };
  }

  function close() {
    closed = true;
    try {
      controller?.abort();
    } catch {
      /* ignore */
    }
    controller = null;
    refreshing = null;
  }

  return { query, refresh, close, getItemById, revision: () => revision };
}
