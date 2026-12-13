import { randomUUID } from 'node:crypto';

import { sanitizeText } from './public-fetch.mjs';
import {
  DAY_MS, beijingDayStart, emptyIdentityFields, isIdentityEmpty, mergeIdentity, normalizeIdentityFields,
  parseBeijingDate, sameYouthModule
} from './ranking-profile.mjs';
import {
  audienceScore, campusZoneScore, contentTypeScore, deadlineProfile, implicitExpiryPenalty, selectMmr,
  sourceTier, tierAdjustment, WIDE_SOURCE_PREFIX
} from './ranking-v2.mjs';

const STORE_KEY = 'recommender';
const STORE_VERSION = 2;
const MAX_LONG_TERMS = 600;
const MAX_SHORT_TERMS = 250;
const MAX_ITEM_RECORDS = 2000;
const MAX_SOURCE_STATS = 300;
const MAX_TOPIC_STATS = 64;
const MAX_SOURCE_ID_LEN = 80;
const MAX_TOKENS_PER_ITEM = 64;
const MAX_MUTED = 50;
const MAX_MUTED_SOURCES = 200;
const LONG_HALF_LIFE_MS = 45 * DAY_MS;
const SHORT_HALF_LIFE_MS = 5 * DAY_MS;
const MAX_SEARCH_TOPICS = 60;
const SEARCH_HALF_LIFE_MS = 7 * DAY_MS;
const SEARCH_TOPIC_WEIGHT = 0.09;
const SEARCH_DEDUP_MS = 30 * 60_000;
const MAX_REGISTRATIONS = 100;
const REGISTRATION_BASE_WEIGHT = 0.5;
const REGISTRATION_RECENCY_HALF_LIFE_MS = 30 * DAY_MS;
const REGISTRATION_CONFIRM_HALF_LIFE_MS = 120 * DAY_MS;
const TUNE_HALF_LIFE_MS = 30 * DAY_MS;
const DESKTOP_TUNE_HALF_LIFE_MS = 180 * DAY_MS;
const TUNE_DEDUP_MS = 30 * DAY_MS;
const MAX_TUNES = 60;
const MAX_TUNES_PER_TOPIC = 6;
const TUNE_TOPIC_CAP = 0.3;
const TUNE_WEIGHTS = Object.freeze({ light: 0.06, medium: 0.12, heavy: 0.22 });
const TUNE_STRENGTH_LABELS = Object.freeze({ light: '轻', medium: '中', heavy: '重' });
const TUNE_DIRECTION_LABELS = Object.freeze({ more: '多推', less: '少推' });
const SIGNAL_SOURCE_LABELS = Object.freeze({
  feed_feedback: '资讯反馈',
  registered: '已报名二课',
  chat: '对话反馈',
  desktop: '桌面手动'
});
const MAX_PINNED_INTERESTS = 24;

const DEFAULT_WEIGHTS = Object.freeze({
  shortTerm: 0.24,
  longTerm: 0.20,
  courseContext: 0.18,
  topicAffinity: 0.14,
  sourceCtr: 0.10,
  freshness: 0.14,
  urgency: 0.12,
  eventAction: 0.18
});

const WEIGHT_KEYS = Object.freeze(Object.keys(DEFAULT_WEIGHTS));
const WEIGHT_MIN = 0.03;
const WEIGHT_MAX = 0.45;
const LEARNING_RATE = 0.04;

export const TOPIC_TAXONOMY = Object.freeze({
  academic_course: Object.freeze({
    id: 'academic_course',
    label: '选课教务与培养',
    keywords: [
      '选课', '退课', '补选', '补考', '缓考', '重修', '期末', '期中', '课表', '教学',
      '学分', '培养方案', '转专业', '推免', '保研', '教务', '四六级', '六级', '四级',
      '考试', '考场', '成绩', '绩点', 'gpa', '课程', '实验课', '毕业设计', '毕业论文', '免修'
    ]
  }),
  research_lab: Object.freeze({
    id: 'research_lab',
    label: '科研与学术报告',
    keywords: [
      '科研', '论文', 'nature', 'science', 'cell', '实验', '量子', '大研', '大学生研究计划',
      '学术报告', '学术论坛', '学术交流', '讲座', '报告会', '诺贝尔', '超算', '智算',
      '瀚海学堂', '前沿', '院士', '研讨会', '课题组', '突破', '揭示', '团队', '实验室', '光钟'
    ]
  }),
  ai_cs: Object.freeze({
    id: 'ai_cs',
    label: '人工智能与计算机',
    keywords: [
      '人工智能', '大模型', 'llm', 'agent', '机器学习', '深度学习', '计算机', '算法',
      '系统', '网络安全', '网络空间安全', '密码', '开源', '开源技术', 'linux', 'lug', '软件自由日',
      '编程', 'ctf', 'hackergame', '数据科学', '数据结构', '操作系统', '编译', '代码',
      'ai', 'cs', '软件', '信息安全', '芯片', '算力', '计算系统'
    ]
  }),
  competition: Object.freeze({
    id: 'competition',
    label: '学科竞赛与双创',
    keywords: [
      '大赛', '竞赛', '挑战杯', '互联网+', '数学建模', 'robogame', '创新创业', '大创',
      '编程竞赛', '节能减排', '创新应用', '技能大赛', '获奖', '佳绩', '参赛', '初赛', '决赛', '创新'
    ]
  }),
  scholarship: Object.freeze({
    id: 'scholarship',
    label: '奖学金与荣誉评优',
    keywords: [
      '奖学金', '郭沫若', '国家奖学金', '宝钢', '评优', '荣誉', '助学金', '资助',
      '六有大学生', '自强之星', '奋进奖学金', '优秀学生', '拟推荐', '初评', '答辩', '表彰'
    ]
  }),
  exchange: Object.freeze({
    id: 'exchange',
    label: '国际交流与访学',
    keywords: [
      '国际交流', '海外', '交换', '暑期学校', '寒期学校', 'c9', '访学', '出国',
      '港澳台', 'csc', '全球合作', '国际会议', '联合培养', '留学', '外事', '全球化'
    ]
  }),
  career: Object.freeze({
    id: 'career',
    label: '就业实习与宣讲',
    keywords: [
      '招聘', '宣讲会', '实习', '就业', '校招', '内推', '求职', '双选会', '面试', 'offer', '简历'
    ]
  }),
  campus_life: Object.freeze({
    id: 'campus_life',
    label: '校园生活与服务',
    keywords: [
      '校医院', '门诊', '医保', '体检', '专家', '坐诊', '排班', '停水', '停电', '断网',
      '网络维护', '校园网', '交通', '非机动车', '保卫', '安全', '财务', '报销', '劳务费',
      '预算', '图书馆', '研讨室', '班车', '食堂', '宿舍', '一网通办', '高频业务', '服务指南', '就医'
    ]
  }),
  activity_club: Object.freeze({
    id: 'activity_club',
    label: '社团文化与二课活动',
    keywords: [
      '二课', '第二课堂', '社团', '志愿', '宣介会', '文艺', '演出', '体育', '武术',
      '运动会', '团委', '学生会', '文化节', '团校', '骨干培训', '文化驿站', '小聚', '打卡', '放映会',
      '音乐', '音乐会', '晚会', '合唱', '交响', '乐队', '古琴', '戏曲', '话剧'
    ]
  }),
  college_sgy: Object.freeze({
    id: 'college_sgy',
    label: '少年班学院',
    keywords: ['少年班', '少院', 'sgy']
  }),
  college_cs_ai: Object.freeze({
    id: 'college_cs_ai',
    label: '信息与智能学部院系',
    keywords: [
      '计算机学院', '计算机科学与技术', '人工智能与数据科学', '网络空间安全',
      '信息科学技术', '信智', '电子工程', '自动化', '微电子', '通信', '信号处理', '电路'
    ]
  }),
  college_sci_eng: Object.freeze({
    id: 'college_sci_eng',
    label: '数理化生工院系',
    keywords: [
      '物理', '力学', '电磁', '热学', '光学', '天文', '数学', '微积分', '线性代数',
      '概率论', '分析', '化学', '材料', '生命科学', '生物', '医学', '工程科学', '地球', '空间科学'
    ]
  })
});

export const TOPIC_IDS = Object.freeze(Object.keys(TOPIC_TAXONOMY));

const CATEGORY_DEFAULT_TOPICS = Object.freeze({
  academic: ['academic_course'],
  research: ['research_lab'],
  exchange: ['exchange'],
  student: ['scholarship', 'campus_life'],
  activity: ['activity_club'],
  lecture: ['research_lab', 'activity_club'],
  tech: ['ai_cs', 'activity_club'],
  service: ['campus_life'],
  campus: []
});

const SOURCE_DEFAULT_TOPICS = Object.freeze({
  sgy: ['college_sgy'],
  saids: ['ai_cs', 'college_cs_ai'],
  cybersec: ['ai_cs', 'college_cs_ai'],
  'cs-dynamic': ['ai_cs', 'college_cs_ai'],
  sist: ['college_cs_ai'],
  lug: ['ai_cs', 'activity_club'],
  'lug-news': ['ai_cs', 'activity_club'],
  ustcnet: ['campus_life', 'ai_cs'],
  hospital: ['campus_life'],
  bwc: ['campus_life'],
  finance: ['campus_life'],
  oic: ['exchange'],
  'teach-exchange': ['exchange', 'academic_course'],
  'teach-exam': ['academic_course'],
  teach: ['academic_course'],
  'teach-info': ['academic_course'],
  'news-research': ['research_lab'],
  'library-lecture': ['research_lab', 'activity_club']
});

const URGENCY_TERMS = Object.freeze([
  { term: '紧急', score: 1.0 },
  { term: '停水', score: 0.95 },
  { term: '停电', score: 0.95 },
  { term: '断网', score: 0.95 },
  { term: '网络维护', score: 0.85 },
  { term: '维护', score: 0.65 },
  { term: '最后提交', score: 0.9 },
  { term: '截止', score: 0.85 },
  { term: '补选', score: 0.8 },
  { term: '选课', score: 0.75 },
  { term: '考试', score: 0.7 },
  { term: '考场', score: 0.75 },
  { term: '排班', score: 0.65 },
  { term: '报名', score: 0.6 },
  { term: '申报', score: 0.6 },
  { term: '答辩', score: 0.65 },
  { term: '公示', score: 0.5 },
  { term: '预约', score: 0.55 },
  { term: '通知', score: 0.25 }
]);

const STOP_WORDS = new Set([
  '关于', '通知', '公告', '中国', '科学', '技术', '大学', '中国科大', '中国科学技术大学',
  '我校', '学校', '举办', '开展', '有关', '工作', '事项', '名单', '公示', '相关',
  '年度', '学年', '学期', '学院', '中心', '部门', '进行', '组织', '公布', '发布',
  '进一步', '加强', '做好', '召开', '安排', '计划', '活动', '信息', '服务', '最新',
  '第一', '第二', '第三', '第四', '第五', '一批', '二批', '首批', '汇总', '常见'
]);

// Procurement, tender, disposal and staffing notices carry no student value
// unless the user's own history says otherwise.
const DRY_ADMIN_RE = /(?:预算|询价|采购|中标|招标|废标|资产处置|增值税|资金存放|竞争性选择|招投标|废旧|废弃非机动车)/;

const NOTIFAI_PREFIX = WIDE_SOURCE_PREFIX;

/** Curated campus terms, lower-cased once and compiled into one scan. */
const URGENCY_RE = new RegExp(URGENCY_TERMS.map(({ term }) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
const URGENCY_BY_TERM = new Map(URGENCY_TERMS.map(({ term, score }) => [term, score]));

const DICT_TERMS_LOWER = Object.freeze(
  [...new Set(Object.values(TOPIC_TAXONOMY).flatMap((topic) => topic.keywords.map((kw) => kw.toLowerCase())))]
);
// Longest first so an overlapping term (`开源技术` over `开源`) is found as itself.
const DICT_RE = new RegExp(DICT_TERMS_LOWER.slice().sort((a, b) => b.length - a.length).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function sigmoid(x) {
  if (x >= 20) return 1;
  if (x <= -20) return 0;
  return 1 / (1 + Math.exp(-x));
}

function decayFactor(ageMs, halfLifeMs) {
  if (!Number.isFinite(ageMs) || ageMs <= 0) return 1;
  return Math.pow(0.5, ageMs / halfLifeMs);
}

/** Human-readable label for a topic id; never a tokenizer fragment. */
export function topicLabel(topic) {
  return TOPIC_TAXONOMY[topic]?.label ?? '相关话题';
}

/** Map one explicit query to at most two readable topics without storing the query. */
export function matchQueryTopics(rawQuery) {
  const query = sanitizeText(String(rawQuery ?? ''), 120).toLowerCase().trim();
  if (!query) return [];
  const scored = [];
  for (const topic of Object.values(TOPIC_TAXONOMY)) {
    let hits = 0;
    for (const keyword of topic.keywords) {
      const kw = keyword.toLowerCase();
      if (query.includes(kw)) hits += kw.length;
    }
    if (hits > 0) scored.push([topic.id, hits]);
  }
  return scored
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 2)
    .map(([id]) => id);
}

function registrationStrength(record, nowMs) {
  const confirmed = Number.isFinite(record.registeredAt) ? record.registeredAt : nowMs;
  const confirmedFactor = 0.4 + 0.6 * decayFactor(nowMs - confirmed, REGISTRATION_CONFIRM_HALF_LIFE_MS);
  if (!Number.isFinite(record.start)) return REGISTRATION_BASE_WEIGHT * 0.6 * confirmedFactor;
  const daysUntil = (record.start - nowMs) / DAY_MS;
  const near = daysUntil >= -1
    ? (daysUntil <= 21 ? 1 : Math.max(0.35, decayFactor((daysUntil - 21) * DAY_MS, 45 * DAY_MS)))
    : decayFactor(-daysUntil * DAY_MS, REGISTRATION_RECENCY_HALF_LIFE_MS);
  return REGISTRATION_BASE_WEIGHT * near * confirmedFactor;
}

const TOKEN_NEEDS_CLEANUP = /[<>\s\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\u0000-\u001f]/;
const LATIN_TOKEN = /[a-z0-9][a-z0-9+.#-]{1,23}/g;
const HAS_LATIN = /[a-z0-9]/;
const LATIN_YEAR = /^\d{4}$/;
const LATIN_SHORT = /^\d{1,2}$/;
const LATIN_EDGE = /^[.-]+|[.-]+$/g;
const TITLE_COLLATOR = new Intl.Collator('zh-CN');
const rankingDates = new Map();

function rankingDate(text) {
  if (typeof text !== 'string' || text.length !== 10) return parseBeijingDate(text);
  let date = rankingDates.get(text);
  if (date !== undefined) return date;
  date = parseBeijingDate(text);
  if (rankingDates.size >= 512) rankingDates.delete(rankingDates.keys().next().value);
  rankingDates.set(text, date);
  return date;
}

function tokenizeInto(rawText, tokens, limit, dictionary) {
  const raw = String(rawText ?? '');
  const text = (raw.length > 600 || TOKEN_NEEDS_CLEANUP.test(raw) ? sanitizeText(raw, 600) : raw).toLowerCase();
  if (!text) return;

  if (HAS_LATIN.test(text)) {
    LATIN_TOKEN.lastIndex = 0;
    let m;
    while ((m = LATIN_TOKEN.exec(text)) !== null) {
      const word = m[0].replace(LATIN_EDGE, '');
      if (word.length >= 2 && !LATIN_YEAR.test(word) && !LATIN_SHORT.test(word)) {
        tokens.add(word);
        if (tokens.size >= limit) return;
      }
    }
  }

  if (dictionary) {
    DICT_RE.lastIndex = 0;
    let m;
    while ((m = DICT_RE.exec(text)) !== null) {
      tokens.add(m[0]);
      if (tokens.size >= limit) return;
    }
  }

  const len = text.length;
  for (let i = 0; i < len; ) {
    const code = text.charCodeAt(i);
    if (code < 0x4e00 || code > 0x9fff) {
      i += 1;
      continue;
    }
    const start = i;
    i += 1;
    while (i < len) {
      const next = text.charCodeAt(i);
      if (next < 0x4e00 || next > 0x9fff) break;
      i += 1;
    }
    const segLen = i - start;
    if (segLen < 2) continue;
    if (segLen <= 4) {
      const seg = text.slice(start, i);
      if (!STOP_WORDS.has(seg)) {
        tokens.add(seg);
        if (tokens.size >= limit) return;
      }
    }
    const end = i - 1;
    for (let k = start; k < end; k += 1) {
      const bg = text.slice(k, k + 2);
      if (!STOP_WORDS.has(bg)) {
        tokens.add(bg);
        if (tokens.size >= limit) return;
      }
    }
  }
}

/**
 * Hybrid tokenizer: ASCII/alphanumeric words, curated USTC campus terms,
 * and filtered Chinese bigrams for open-vocabulary matching.
 */
export function tokenize(rawText, maxTokens = 0, { dictionary = true } = {}) {
  const tokens = new Set();
  tokenizeInto(rawText, tokens, maxTokens > 0 ? maxTokens : Infinity, dictionary);
  return [...tokens];
}



/**
 * Title words first (including curated dictionary terms), then body words,
 * so a long AI summary cannot drown the title. One pass, hard capped.
 */
function itemTokens(title, haystack) {
  const tokens = new Set();
  tokenizeInto(title, tokens, MAX_TOKENS_PER_ITEM, true);
  if (tokens.size < MAX_TOKENS_PER_ITEM) {
    tokenizeInto(haystack.slice(0, 160), tokens, MAX_TOKENS_PER_ITEM, false);
  }
  return tokens;
}

/** Normalize a title for cross-source near-duplicate clustering. */
export function normalizeForDedup(title) {
  let text = sanitizeText(String(title ?? ''), 300).toLowerCase();
  text = text
    .replace(/中国科学技术大学|中国科大|我校/g, '')
    .replace(/20\d{2}\s*[—–\-至]\s*20\d{2}\s*学?年?/g, '')
    .replace(/20\d{2}\s*年?/g, '')
    .replace(/^关于/, '')
    .replace(/(?:的)?(?:通知|公告|公示|预告|报名通知|评选通知|申报通知)$/, '')
    .replace(/[\s\-_—–·•:：,，.。!！?？()（）【】\[\]「」『』《》“”"'‘’/\\|]/g, '');
  return text;
}

function charBigrams(str) {
  const set = new Set();
  if (!str) return set;
  if (str.length <= 2) {
    set.add(str);
    return set;
  }
  for (let i = 0; i < str.length - 1; i += 1) {
    set.add(str.slice(i, i + 2));
  }
  return set;
}

function jaccardSet(a, b) {
  if (!a || !b || a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  const small = a.size <= b.size ? a : b;
  const large = small === a ? b : a;
  for (const key of small) {
    if (large.has(key)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 0;
}

// Index the first two UTF-16 code units of each keyword. At each offset we
// only check terms that can actually start there, including overlapping terms.
const TOPIC_PREFIXES = new Map();
const TOPIC_SINGLES = new Map();
for (const { id, keywords } of Object.values(TOPIC_TAXONOMY)) {
  for (const keyword of keywords) {
    const word = keyword.toLowerCase();
    const index = word.length === 1 ? TOPIC_SINGLES : TOPIC_PREFIXES;
    const prefix = word.length === 1 ? word.charCodeAt(0) : word.charCodeAt(0) * 65536 + word.charCodeAt(1);
    let bucket = index.get(prefix);
    if (!bucket) index.set(prefix, bucket = []);
    bucket.push({ id, word });
  }
}

function scoreTopicMatches(text) {
  const scores = new Map();
  const seen = new Set();
  for (let i = 0; i < text.length; i++) {
    const base = text.charCodeAt(i) * 65536;
    const buckets = TOPIC_PREFIXES.get(base + (text.charCodeAt(i + 1) || 0));
    if (buckets) for (const { id, word } of buckets) {
      if (!seen.has(word) && text.startsWith(word, i)) {
        seen.add(word);
        scores.set(id, (scores.get(id) ?? 0) + 1);
      }
    }
    // Keep one-code-unit keywords independent of the character after them.
    if (TOPIC_SINGLES.size) {
      const singles = TOPIC_SINGLES.get(text.charCodeAt(i));
      if (singles) for (const { id, word } of singles) {
        if (!seen.has(word)) {
          seen.add(word);
          scores.set(id, (scores.get(id) ?? 0) + 1);
        }
      }
    }
  }
  return scores;
}

/**
 * Extract topics, capped tokens, dedup signature and the time-independent
 * part of the score. Deadline / age urgency is applied in `rank()` because it
 * depends on `nowMs` only through day arithmetic kept cheap and cacheable.
 */
export function extractItemFeatures(item, sourceMeta = null, { wantDedup = true } = {}) {
  const sourceId = typeof item?.source === 'string' ? item.source.toLowerCase() : '';
  const category = item?.category ?? sourceMeta?.category ?? 'campus';
  const kind = sourceMeta?.kind ?? item?.kind ?? (item?.start != null ? 'event' : 'news');
  const collegeTags = Array.isArray(sourceMeta?.collegeTags) ? sourceMeta.collegeTags : [];
  // `targetAudience` is matched by its own rule and never becomes a token.
  const baseText = `${item?.title ?? ''} ${item?.location ?? ''} ${collegeTags.join(' ')}`;
  const mappedTopics = Array.isArray(item?.topicIds) ? item.topicIds : null;
  // The summary is only a source of extra tokens (capped); topics, urgency
  // and explicit-interest matching read the title and source label, which is
  // what keeps a 1,500-character AI summary from steering the topic.
  const indexText = `${baseText} ${mappedTopics ? item.sourceLabel ?? '' : ''}`.toLowerCase();
  // With no upstream category a bounded summary excerpt also names the topic;
  // a known category keeps full say so a long summary cannot re-label it.
  const topicText = mappedTopics && mappedTopics.length === 0
    ? `${indexText} ${String(item.summary ?? '').slice(0, 120).toLowerCase()}`
    : indexText;
  const rawHaystack = mappedTopics && item?.summary
    ? `${indexText} ${String(item.summary).slice(0, 400).toLowerCase()}`
    : indexText;

  // Title words first, then body words, so a long AI summary cannot drown the title.
  // Dictionary terms are matched on the title only; the body contributes
  // plain words and bigrams, which is what the cap is for.
  const tokenSet = itemTokens(String(item?.title ?? ''), rawHaystack);
  const tokens = [...tokenSet];

  const topicScores = scoreTopicMatches(topicText);

  if (mappedTopics) for (const id of mappedTopics) {
    if (Object.hasOwn(TOPIC_TAXONOMY, id)) topicScores.set(id, (topicScores.get(id) ?? 0) + 4);
  }
  for (const tid of SOURCE_DEFAULT_TOPICS[sourceId] ?? []) {
    topicScores.set(tid, (topicScores.get(tid) ?? 0) + 0.75);
  }
  if (topicScores.size === 0) {
    for (const tid of CATEGORY_DEFAULT_TOPICS[category] ?? []) {
      topicScores.set(tid, 0.5);
    }
  }

  const topics = [];
  for (let i = 0; i < 3 && topicScores.size > 0; i++) {
    let best, highest = -Infinity;
    for (const [id, value] of topicScores) {
      if (value > highest || (value === highest && id < best)) { best = id; highest = value; }
    }
    topics.push(best);
    topicScores.delete(best);
  }

  let urgency = 0;
  URGENCY_RE.lastIndex = 0;
  let urgencyMatch;
  while ((urgencyMatch = URGENCY_RE.exec(indexText)) !== null) {
    const score = URGENCY_BY_TERM.get(urgencyMatch[0]);
    if (score > urgency) urgency = score;
  }
  if (kind === 'notice' && urgency < 0.25) urgency = 0.25;

  const dedupKey = wantDedup ? normalizeForDedup(item?.title ?? '') : '';
  const dedupBigrams = wantDedup ? charBigrams(dedupKey) : null;

  return {
    sourceId,
    category,
    kind,
    tokens,
    tokenSet,
    topics,
    urgency,
    dedupKey,
    dedupBigrams,
    rawHaystack,
    deadlineMs: rankingDate(item?.deadline),
    publishMs: item?.publishDate ? rankingDate(item.publishDate) : null,
    dateMs: rankingDate(item?.date ?? item?.publishDate)
  };
}

/** Say only what the feed knows: list counts are cached, never live. */
function enrollmentLabel(item) {
  const enrollment = item?.enrollment;
  if (!enrollment || typeof enrollment !== 'object') return null;
  if (enrollment.series === true) return '名额看子场次';
  const unlimited = enrollment.unlimited === true || enrollment.capacity === 0;
  const capacity = Number.isSafeInteger(enrollment.capacity) && enrollment.capacity > 0
    ? enrollment.capacity
    : null;
  const enrolled = Number.isSafeInteger(enrollment.enrolledCount) && enrollment.enrolledCount >= 0
    ? enrollment.enrolledCount
    : null;
  const remaining = Number.isSafeInteger(enrollment.remainingSlots) && enrollment.remainingSlots >= 0
    ? enrollment.remainingSlots
    : null;
  const unit = enrollment.unit === 'team' ? ' 队' : '';
  if (unlimited) return enrolled === null ? '名额不限' : `名额不限，已报名 ${enrolled}${unit}`;
  if (capacity === null && enrolled === null && remaining === null) return null;
  const parts = [];
  if (enrolled !== null && capacity !== null) parts.push(`已报名 ${enrolled}/${capacity}${unit}`);
  else if (enrolled !== null) parts.push(`已报名 ${enrolled}${unit}`);
  else if (capacity !== null) parts.push(`限额 ${capacity}${unit}`);
  if (remaining !== null) parts.push(remaining === 0 ? '已满' : `余 ${remaining}${unit}`);
  return parts.join('，');
}

/**
 * Build a zero-click cold-start user context profile from courses, saved
 * events, short-term intent topics and explicit query interests.
 * `academicPressure` is `{ exams7d, openAssignments }` and only nudges the
 * balance between study and leisure topics; it is never stored.
 */
export function buildUserContextProfile(context = {}) {
  const courseTitles = Array.isArray(context?.courseTitles) ? context.courseTitles : [];
  const savedTitles = Array.isArray(context?.savedTitles) ? context.savedTitles : [];
  const queryInterests = Array.isArray(context?.queryInterests) ? context.queryInterests : [];
  const pinnedInterests = Array.isArray(context?.pinnedInterests) ? context.pinnedInterests : [];
  const intentTopics = Array.isArray(context?.intentTopics) ? context.intentTopics : [];

  const termWeights = new Map();
  const topicWeights = new Map();

  const ingest = (texts, baseWeight) => {
    for (const raw of texts) {
      const text = sanitizeText(String(raw ?? ''), 200).toLowerCase();
      if (!text) continue;
      for (const tok of tokenize(text)) {
        termWeights.set(tok, Math.min(3, (termWeights.get(tok) ?? 0) + baseWeight));
      }
      for (const topic of Object.values(TOPIC_TAXONOMY)) {
        for (const kw of topic.keywords) {
          if (text.includes(kw.toLowerCase())) {
            topicWeights.set(topic.id, Math.min(3, (topicWeights.get(topic.id) ?? 0) + baseWeight));
            break;
          }
        }
      }
    }
  };

  ingest(courseTitles, 1.0);
  ingest(savedTitles, 0.9);
  ingest(pinnedInterests, 1.4);
  ingest(queryInterests, 1.8);
  // Short-term intent from unfinished todos and the coming two weeks.
  for (const topic of new Set(intentTopics)) {
    if (!Object.hasOwn(TOPIC_TAXONOMY, topic)) continue;
    topicWeights.set(topic, Math.min(3, (topicWeights.get(topic) ?? 0) + 0.6));
  }

  const exams7d = Math.max(0, Number(context?.academicPressure?.exams7d) || 0);
  const openAssignments = Math.max(0, Number(context?.academicPressure?.openAssignments) || 0);
  const academicPressure = clamp((Math.min(4, exams7d) * 0.2) + (Math.min(6, openAssignments) * 0.05), 0, 1);

  return {
    termWeights,
    topicWeights,
    queryInterests: queryInterests
      .map((t) => sanitizeText(String(t ?? ''), 60))
      .filter(Boolean),
    pinnedInterests: pinnedInterests
      .map((t) => sanitizeText(String(t ?? ''), 60))
      .filter(Boolean),
    hasCourseContext: courseTitles.length > 0 || savedTitles.length > 0,
    intentTopics: [...new Set(intentTopics.filter((t) => Object.hasOwn(TOPIC_TAXONOMY, t)))].slice(0, 12),
    academicPressure,
    // Pre-joined and lower-cased once so the per-item loop allocates nothing.
    explicitTerms: [...queryInterests, ...pinnedInterests].map((t) => sanitizeText(String(t ?? ''), 60)).filter(Boolean)
      .map((t) => ({ raw: t, lower: t.toLowerCase() }))
  };
}

function emptyState() {
  return {
    version: STORE_VERSION,
    longTermTerms: {},
    shortTermTerms: {},
    sources: {},
    topics: {},
    searchTopics: {},
    registrations: {},
    registrationCancellations: {},
    registrationAccountKey: null,
    topicAdjustments: [],
    items: {},
    mutedSources: [],
    mutedTopics: [],
    pinnedInterests: [],
    manualProfile: emptyIdentityFields(),
    accountScopedProfile: { accountKey: null, fields: emptyIdentityFields(), sources: [] },
    autoEnabled: true,
    youthGapBoostEnabled: true,
    weights: { ...DEFAULT_WEIGHTS },
    stats: {
      totalImpressions: 0,
      totalPositive: 0,
      totalNegative: 0,
      updates: 0
    }
  };
}

/** Keep the strongest entries: interaction first, then weight, then freshness. */
function pruneStatMap(record, maxEntries) {
  const entries = Object.entries(record);
  if (entries.length <= maxEntries) return record;
  const rank = ([, rec]) => {
    const interacted = rec.positive > 0 || rec.negative > 0 ? 1 : 0;
    const volume = rec.impressions + rec.positive + rec.negative;
    return interacted * 1e15 + Math.min(volume, 1e6) * 1e6 + (rec.updatedAt ?? 0);
  };
  entries.sort((a, b) => rank(b) - rank(a) || (a[0] < b[0] ? -1 : 1));
  return Object.fromEntries(entries.slice(0, maxEntries));
}

function pruneMapByScore(record, maxEntries, nowMs, halfLifeMs) {
  const entries = Object.entries(record);
  if (entries.length <= maxEntries) return record;
  entries.sort((a, b) => {
    const scoreA = Math.abs(a[1].weight) * decayFactor(nowMs - (a[1].updatedAt ?? nowMs), halfLifeMs);
    const scoreB = Math.abs(b[1].weight) * decayFactor(nowMs - (b[1].updatedAt ?? nowMs), halfLifeMs);
    return scoreB - scoreA;
  });
  return Object.fromEntries(entries.slice(0, maxEntries));
}

/** Feedback-bearing records outlive plain impression counters. */
function pruneItems(itemsRecord, maxEntries) {
  const entries = Object.entries(itemsRecord);
  if (entries.length <= maxEntries) return itemsRecord;
  const priority = (rec) => (rec.disliked || rec.saved || rec.liked ? 2e13 : rec.opened > 0 ? 1e13 : 0)
    + (rec.lastUpdatedAt ?? rec.lastShownAt ?? 0);
  entries.sort((a, b) => priority(b[1]) - priority(a[1]));
  return Object.fromEntries(entries.slice(0, maxEntries));
}

function normalizeLoadedState(raw) {
  const state = emptyState();
  if (!raw || typeof raw !== 'object') return state;

  const copyTermMap = (src, max) => {
    if (!src || typeof src !== 'object') return {};
    const out = {};
    for (const [k, v] of Object.entries(src).slice(0, max)) {
      const key = sanitizeText(k, 60).toLowerCase();
      if (!key || !v || typeof v !== 'object' || !Number.isFinite(v.weight)) continue;
      out[key] = {
        weight: clamp(v.weight, -10, 10),
        updatedAt: Number.isFinite(v.updatedAt) ? v.updatedAt : 0
      };
    }
    return out;
  };

  const copyStatMap = (src, max) => {
    if (!src || typeof src !== 'object') return {};
    const out = {};
    for (const [k, v] of Object.entries(src)) {
      const key = sanitizeText(k, MAX_SOURCE_ID_LEN).toLowerCase();
      if (!key || !v || typeof v !== 'object' || !Number.isFinite(v.impressions)) continue;
      out[key] = {
        impressions: Math.max(0, Number(v.impressions) || 0),
        positive: Math.max(0, Number(v.positive) || 0),
        negative: Math.max(0, Number(v.negative) || 0),
        updatedAt: Number.isFinite(v.updatedAt) ? v.updatedAt : 0
      };
    }
    return pruneStatMap(out, max);
  };

  state.longTermTerms = copyTermMap(raw.longTermTerms, MAX_LONG_TERMS);
  state.shortTermTerms = copyTermMap(raw.shortTermTerms, MAX_SHORT_TERMS);
  state.sources = copyStatMap(raw.sources, MAX_SOURCE_STATS);
  state.topics = copyStatMap(raw.topics, MAX_TOPIC_STATS);

  if (raw.searchTopics && typeof raw.searchTopics === 'object') {
    for (const [id, rec] of Object.entries(raw.searchTopics).slice(0, MAX_SEARCH_TOPICS)) {
      if (!Object.hasOwn(TOPIC_TAXONOMY, id) || !rec || typeof rec !== 'object') continue;
      if (!Number.isFinite(rec.weight)) continue;
      state.searchTopics[id] = {
        weight: clamp(rec.weight, 0, SEARCH_TOPIC_WEIGHT * 2),
        updatedAt: Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0,
        lastAt: Number.isFinite(rec.lastAt) ? rec.lastAt : 0,
        source: rec.source === 'chat' ? 'chat' : 'feed'
      };
    }
  }

  if (typeof raw.registrationAccountKey === 'string') {
    const key = sanitizeText(raw.registrationAccountKey, 120);
    state.registrationAccountKey = key || null;
  }
  if (raw.registrations && typeof raw.registrations === 'object' && state.registrationAccountKey) {
    for (const [id, rec] of Object.entries(raw.registrations).slice(0, MAX_REGISTRATIONS)) {
      if (!rec || typeof rec !== 'object') continue;
      const itemId = sanitizeText(rec.itemId ?? id.replace(/^youth:/, ''), 128);
      if (!itemId) continue;
      const topics = Array.isArray(rec.topics)
        ? [...new Set(rec.topics.filter((t) => typeof t === 'string' && Object.hasOwn(TOPIC_TAXONOMY, t)))].slice(0, 3)
        : [];
      if (!topics.length) continue;
      state.registrations[`youth:${itemId}`] = {
        itemId,
        seriesKey: sanitizeText(rec.seriesKey, 128) || itemId,
        topics,
        start: Number.isFinite(rec.start) ? rec.start : null,
        end: Number.isFinite(rec.end) ? rec.end : null,
        registeredAt: Number.isFinite(rec.registeredAt) ? rec.registeredAt : 0,
        updatedAt: Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0
      };
    }
  }

  if (raw.registrationCancellations && typeof raw.registrationCancellations === 'object' && state.registrationAccountKey) {
    for (const [id, rec] of Object.entries(raw.registrationCancellations).slice(0, MAX_REGISTRATIONS)) {
      const itemId = sanitizeText(id, 128).replace(/^youth:/, '');
      if (!itemId || !rec || !Number.isFinite(rec.canceledAt)) continue;
      state.registrationCancellations[itemId] = { canceledAt: rec.canceledAt };
    }
  }

  if (Array.isArray(raw.topicAdjustments)) {
    const seen = new Set();
    for (const rec of raw.topicAdjustments.slice(0, MAX_TUNES)) {
      if (!rec || typeof rec !== 'object' || !Object.hasOwn(TOPIC_TAXONOMY, rec.topic)) continue;
      if (!Object.hasOwn(TUNE_WEIGHTS, rec.strength) || (rec.direction !== 'more' && rec.direction !== 'less')) continue;
      const id = sanitizeText(rec.id, 64);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      state.topicAdjustments.push({
        id,
        topic: rec.topic,
        direction: rec.direction,
        strength: rec.strength,
        source: rec.source === 'desktop' ? 'desktop' : 'chat',
        createdAt: Number.isFinite(rec.createdAt) ? rec.createdAt : 0
      });
    }
  }

  if (raw.items && typeof raw.items === 'object') {
    const seen = new Set();
    // Load protected records first so trimming never drops a dislike or a save.
    const rows = Object.entries(raw.items).sort((a, b) => itemPriority(b[1]) - itemPriority(a[1]));
    for (const [id, rec] of rows) {
      const cleanId = sanitizeText(id, 200);
      if (!cleanId || !rec || typeof rec !== 'object' || seen.has(cleanId)) continue;
      seen.add(cleanId);
      if (Object.keys(state.items).length >= MAX_ITEM_RECORDS && itemPriority(rec) === 0) continue;
      state.items[cleanId] = {
        impressions: Math.max(0, Number(rec.impressions) || 0),
        lastShownAt: Number.isFinite(rec.lastShownAt) ? rec.lastShownAt : 0,
        opened: Math.max(0, Number(rec.opened) || 0),
        saved: rec.saved === true,
        liked: rec.liked === true,
        disliked: rec.disliked === true,
        dwellMs: Math.max(0, Number(rec.dwellMs) || 0),
        fatigueApplied: rec.fatigueApplied === true,
        lastUpdatedAt: Number.isFinite(rec.lastUpdatedAt) ? rec.lastUpdatedAt : 0
      };
    }
  }

  const copyStringList = (arr, max) => {
    if (!Array.isArray(arr)) return [];
    const seen = new Set();
    const out = [];
    for (const val of arr) {
      const clean = sanitizeText(String(val ?? ''), 60);
      if (!clean || seen.has(clean.toLowerCase())) continue;
      seen.add(clean.toLowerCase());
      out.push(clean);
      if (out.length >= max) break;
    }
    return out;
  };

  const copyMutedSources = (arr, max) => copyStringList(arr, max).map((source) => source.toLowerCase());
  state.mutedSources = copyMutedSources(raw.mutedSources, MAX_MUTED_SOURCES);
  state.mutedTopics = copyStringList(raw.mutedTopics, MAX_MUTED);
  state.pinnedInterests = copyStringList(raw.pinnedInterests, MAX_PINNED_INTERESTS);
  if (raw.manualProfile && typeof raw.manualProfile === 'object') {
    const parsed = normalizeIdentityFields(raw.manualProfile);
    state.manualProfile = { ...emptyIdentityFields(), focusStages: [...parsed.focusStages] };
  }
  if (raw.accountScopedProfile && typeof raw.accountScopedProfile === 'object') {
    const scoped = raw.accountScopedProfile;
    const key = typeof scoped.accountKey === 'string' ? sanitizeText(scoped.accountKey, 120) || null : null;
    state.accountScopedProfile = {
      accountKey: key,
      fields: normalizeIdentityFields(scoped.fields),
      sources: copyStringList(scoped.sources, 12)
    };
  }
  state.autoEnabled = raw.autoEnabled !== false;
  state.youthGapBoostEnabled = raw.youthGapBoostEnabled !== false;

  if (raw.weights && typeof raw.weights === 'object') {
    for (const key of WEIGHT_KEYS) {
      if (Number.isFinite(raw.weights[key])) {
        state.weights[key] = clamp(raw.weights[key], WEIGHT_MIN, WEIGHT_MAX);
      }
    }
  }

  if (raw.stats && typeof raw.stats === 'object') {
    state.stats = {
      totalImpressions: Math.max(0, Number(raw.stats.totalImpressions) || 0),
      totalPositive: Math.max(0, Number(raw.stats.totalPositive) || 0),
      totalNegative: Math.max(0, Number(raw.stats.totalNegative) || 0),
      updates: Math.max(0, Number(raw.stats.updates) || 0)
    };
  }

  return state;
}

function itemPriority(rec) {
  if (!rec || typeof rec !== 'object') return -1;
  if (rec.disliked || rec.saved || rec.liked) return 3;
  return rec.opened > 0 ? 2 : rec.impressions > 0 ? 1 : 0;
}

function cloneIdentity(fields) {
  return { ...fields, colleges: [...fields.colleges], campusZones: [...fields.campusZones],
    focusStages: [...fields.focusStages], youthGapModules: [...fields.youthGapModules] };
}

function memoryStore() {
  const map = new Map();
  return {
    read: (k) => map.get(k),
    write: (k, v) => map.set(k, v)
  };
}

/**
 * Create a persistent local multi-stage recommender.
 */
export function createRecommender(options = {}) {
  const fallback = memoryStore();
  const read = typeof options.read === 'function' ? options.read : fallback.read;
  const write = typeof options.write === 'function' ? options.write : fallback.write;
  const now = typeof options.now === 'function' ? options.now : Date.now;

  let state;
  try {
    state = normalizeLoadedState(read(STORE_KEY));
  } catch {
    state = emptyState();
  }

  // Cheap invalidation handle for outer snapshot caches: bumps on every
  // mutation that can change a ranking.
  let stateVersion = 1;
  let behaviorZones = [];
  let effectiveIdentityCache = null;
  let recentRank;

  function persist() {
    stateVersion += 1;
    effectiveIdentityCache = null;
    recentRank = undefined;
    try {
      write(STORE_KEY, state);
    } catch {
      /* keep in-memory state working even if disk storage fails */
    }
  }

  /** Monotonic; any two snapshots taken at different versions saw different state. */
  function version() {
    return stateVersion;
  }

  /** Use the last verified coarse identity while signed out, never across accounts. */
  function currentAutoIdentity() {
    const scoped = state.accountScopedProfile;
    const key = state.registrationAccountKey;
    if (!state.autoEnabled || !scoped.accountKey || (key && scoped.accountKey !== key)) return null;
    return isIdentityEmpty(scoped.fields) ? null : scoped.fields;
  }

  /**
   * manual > auto > behaviour. Behaviour only contributes campus zones seen
   * around the desktop (transit lookups, local items) for signed-out users.
   */
  function effectiveIdentity() {
    if (effectiveIdentityCache) return effectiveIdentityCache;
    const auto = currentAutoIdentity();
    const merged = mergeIdentity(auto, state.manualProfile);
    if (merged.campusZones.length === 0 && state.autoEnabled && behaviorZones.length > 0) {
      merged.campusZones = [...behaviorZones];
    }
    effectiveIdentityCache = merged;
    return merged;
  }

  function identityView() {
    const scoped = state.accountScopedProfile;
    const auto = currentAutoIdentity();
    return {
      autoEnabled: state.autoEnabled,
      youthGapBoostEnabled: state.youthGapBoostEnabled,
      auto: auto ? cloneIdentity(auto) : null,
      manual: cloneIdentity(state.manualProfile),
      effective: cloneIdentity(effectiveIdentity()),
      autoSources: auto ? [...scoped.sources] : []
    };
  }

  function identityAutoEnabled() {
    return state.autoEnabled;
  }

  /** One mutation for flags and the manual override; invalidates outer caches once. */
  function setIdentityPreferences(data = {}) {
    let changed = false;
    if (typeof data.autoEnabled === 'boolean' && data.autoEnabled !== state.autoEnabled) {
      state.autoEnabled = data.autoEnabled;
      changed = true;
    }
    if (typeof data.youthGapBoostEnabled === 'boolean' && data.youthGapBoostEnabled !== state.youthGapBoostEnabled) {
      state.youthGapBoostEnabled = data.youthGapBoostEnabled;
      changed = true;
    }
    if (data.resetManual === true) {
      if (!isIdentityEmpty(state.manualProfile)) {
        state.manualProfile = emptyIdentityFields();
        changed = true;
      }
    } else if (data.manual && typeof data.manual === 'object' && Object.hasOwn(data.manual, 'focusStages')) {
      const patch = normalizeIdentityFields({ focusStages: data.manual.focusStages });
      const next = { ...emptyIdentityFields(), focusStages: [...patch.focusStages] };
      if (JSON.stringify(next) !== JSON.stringify(state.manualProfile)) {
        state.manualProfile = next;
        changed = true;
      }
    }
    if (changed) persist();
    return { status: changed ? 'updated' : 'unchanged', identity: identityView() };
  }

  /**
   * Update the last verified coarse identity. An empty snapshot cannot replace
   * it after logout, a same-account sign-in, or a failed refresh.
   */
  function setAccountProfile(data = {}) {
    const key = typeof data.accountKey === 'string' ? sanitizeText(data.accountKey, 120) || null : null;
    const previous = state.accountScopedProfile;
    const empty = emptyIdentityFields();
    const fields = key && data.fields && typeof data.fields === 'object' ? normalizeIdentityFields(data.fields) : empty;
    const sources = key && Array.isArray(data.sources)
      ? [...new Set(data.sources.map((s) => sanitizeText(String(s ?? ''), 60)).filter(Boolean))].slice(0, 12)
      : [];
    if (!key || key !== state.registrationAccountKey || !state.autoEnabled || isIdentityEmpty(fields)) {
      return { status: 'unchanged', accountScoped: true };
    }
    const next = { accountKey: key, fields, sources };
    if (previous.accountKey === next.accountKey && JSON.stringify(previous.fields) === JSON.stringify(fields)
      && JSON.stringify(previous.sources) === JSON.stringify(sources)) {
      return { status: 'unchanged', accountScoped: true };
    }
    state.accountScopedProfile = next;
    persist();
    return { status: key ? 'bound' : 'cleared', accountScoped: true };
  }

  /** In-memory only: never persisted, never an account field. */
  function setBehaviorCampusZones(zones) {
    const next = Array.isArray(zones)
      ? [...new Set(zones.map((z) => String(z ?? '').trim().toLowerCase()).filter((z) => z === 'main' || z === 'gaoxin'))]
      : [];
    if (next.length === behaviorZones.length && next.every((z, i) => z === behaviorZones[i])) {
      return { status: 'unchanged' };
    }
    behaviorZones = next;
    if (state.autoEnabled) {
      stateVersion += 1;
      effectiveIdentityCache = null;
    }
    return { status: 'updated' };
  }

  function decayedTermWeight(map, term, nowMs, halfLifeMs) {
    const entry = map[term];
    if (!entry) return 0;
    return entry.weight * decayFactor(nowMs - (entry.updatedAt ?? nowMs), halfLifeMs);
  }

  function addTermSignal(map, term, delta, nowMs, halfLifeMs) {
    const existing = decayedTermWeight(map, term, nowMs, halfLifeMs);
    const next = clamp(existing + delta, -8, 10);
    if (Math.abs(next) < 0.02) {
      delete map[term];
    } else {
      map[term] = { weight: Number(next.toFixed(4)), updatedAt: nowMs };
    }
  }

  function ensureStat(map, key) {
    if (!map[key]) {
      map[key] = { impressions: 0, positive: 0, negative: 0, updatedAt: now() };
    }
    return map[key];
  }

  function ensureItem(itemId) {
    if (!state.items[itemId]) {
      state.items[itemId] = {
        impressions: 0,
        lastShownAt: 0,
        opened: 0,
        saved: false,
        liked: false,
        disliked: false,
        dwellMs: 0,
        fatigueApplied: false,
        lastUpdatedAt: now()
      };
    }
    return state.items[itemId];
  }

  function pruneSearchTopics(nowMs) {
    state.searchTopics = pruneMapByScore(state.searchTopics, MAX_SEARCH_TOPICS, nowMs, SEARCH_HALF_LIFE_MS);
  }

  function currentSearchWeights(nowMs) {
    const weights = new Map();
    for (const [topic, rec] of Object.entries(state.searchTopics)) {
      const weight = rec.weight * decayFactor(nowMs - (rec.updatedAt ?? nowMs), SEARCH_HALF_LIFE_MS);
      if (weight > 0.005) weights.set(topic, weight);
    }
    return weights;
  }

  function currentRegistrationWeights(nowMs) {
    const strongest = new Map();
    for (const rec of Object.values(state.registrations)) {
      const seriesKey = rec.seriesKey || rec.itemId;
      const strength = registrationStrength(rec, nowMs);
      const previous = strongest.get(seriesKey);
      if (!previous || strength > previous.strength) strongest.set(seriesKey, { rec, strength });
    }
    const weights = new Map();
    for (const { rec, strength } of strongest.values()) {
      for (const topic of rec.topics) weights.set(topic, (weights.get(topic) ?? 0) + strength);
    }
    return weights;
  }

  function adjustmentWeight(rec, nowMs) {
    const halfLife = rec.source === 'desktop' ? DESKTOP_TUNE_HALF_LIFE_MS : TUNE_HALF_LIFE_MS;
    const weight = TUNE_WEIGHTS[rec.strength] * decayFactor(nowMs - (rec.createdAt ?? nowMs), halfLife);
    return rec.direction === 'more' ? weight : -weight;
  }

  function currentTuneWeights(nowMs) {
    const raw = new Map();
    for (const rec of state.topicAdjustments) {
      raw.set(rec.topic, (raw.get(rec.topic) ?? 0) + adjustmentWeight(rec, nowMs));
    }
    const weights = new Map();
    for (const [topic, value] of raw) {
      const clamped = clamp(value, -TUNE_TOPIC_CAP, TUNE_TOPIC_CAP);
      if (Math.abs(clamped) >= 0.005) weights.set(topic, clamped);
    }
    return weights;
  }

  function describeAdjustment(rec, nowMs) {
    return {
      id: rec.id,
      topic: rec.topic,
      label: topicLabel(rec.topic),
      direction: rec.direction,
      directionLabel: TUNE_DIRECTION_LABELS[rec.direction],
      strength: rec.strength,
      strengthLabel: TUNE_STRENGTH_LABELS[rec.strength],
      source: rec.source,
      sourceLabel: SIGNAL_SOURCE_LABELS[rec.source],
      weight: Number(adjustmentWeight(rec, nowMs).toFixed(3)),
      createdAt: rec.createdAt
    };
  }

  /**
   * Weak positive evidence from one explicit search. The query itself is never
   * stored: only the readable topic, and one topic can gain points at most once
   * per cooldown no matter how often or through which tool it is searched.
   */
  function recordSearchSignal(event = {}) {
    const nowMs = now();
    const channel = event.channel === 'chat' ? 'chat' : 'feed';
    const matched = matchQueryTopics(event.keyword);
    if (!matched.length) return { status: 'no-topic', topics: [] };

    const topics = [];
    let changed = false;
    for (const topic of matched) {
      const existing = state.searchTopics[topic];
      if (existing && nowMs - (existing.lastAt ?? 0) < SEARCH_DEDUP_MS) {
        topics.push({ topic, label: topicLabel(topic), deduped: true });
        continue;
      }
      const decayed = existing
        ? existing.weight * decayFactor(nowMs - (existing.updatedAt ?? nowMs), SEARCH_HALF_LIFE_MS)
        : 0;
      state.searchTopics[topic] = {
        weight: clamp(decayed + SEARCH_TOPIC_WEIGHT * 0.5, 0, SEARCH_TOPIC_WEIGHT * 2),
        updatedAt: nowMs,
        lastAt: nowMs,
        source: channel
      };
      topics.push({ topic, label: topicLabel(topic), deduped: false });
      changed = true;
    }
    if (changed) {
      pruneSearchTopics(nowMs);
      persist();
    }
    return { status: changed ? 'recorded' : 'deduped', topics };
  }

  /**
   * Bind all registration-derived signals to one account. A different key
   * drops the previous account's registrations before anything new is applied.
   */
  function setAccountKey(accountKey) {
    const next = typeof accountKey === 'string' ? (sanitizeText(accountKey, 120) || null) : null;
    if (next === state.registrationAccountKey) return { status: 'unchanged', accountScoped: true };
    const cleared = Object.keys(state.registrations).length;
    state.registrationAccountKey = next;
    state.registrations = {};
    state.registrationCancellations = {};
    // Signing out retains coarse labels. Signing in elsewhere must not inherit them.
    if (next && state.accountScopedProfile.accountKey !== next) {
      state.accountScopedProfile = { accountKey: null, fields: emptyIdentityFields(), sources: [] };
    }
    persist();
    return { status: cleared > 0 ? 'switched' : 'bound', cleared, accountScoped: true };
  }

  /**
   * Apply one authoritative, already-confirmed enrolled-activity snapshot.
   * Drafts, failed actions and unverified requests never reach this method.
   */
  function syncRegistrationSnapshot(event = {}) {
    const accountKey = typeof event.accountKey === 'string' ? (sanitizeText(event.accountKey, 120) || null) : null;
    if (!accountKey) return { status: 'invalid', message: '缺少已登录账号的本地标识。' };
    // The host binds the new account before applying its data. A stale key
    // must never bind itself or overwrite the current owner's signals.
    if (accountKey !== state.registrationAccountKey) {
      return { status: 'stale', message: '账号已切换，未应用旧账号的报名快照。' };
    }

    const readAt = Number.isFinite(event.readAt) ? event.readAt : now();
    const items = Array.isArray(event.items) ? event.items.slice(0, MAX_REGISTRATIONS) : [];
    const seen = new Set();
    let changed = false;
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const rawId = sanitizeText(item.itemId ?? item.id, 128).replace(/^youth_/, '');
      if (!rawId) continue;
      const key = `youth:${rawId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const existing = state.registrations[key];
      const canceledAt = state.registrationCancellations[rawId]?.canceledAt;
      // A fetch that started before a verified cancellation can still contain
      // the canceled row. Never let it re-add the signal.
      if (Number.isFinite(canceledAt) && canceledAt >= readAt) continue;
      // A fetch that started before a newer enrollment cannot clear or
      // downgrade that enrollment.
      if (existing && existing.registeredAt > readAt) continue;
      const topics = Array.isArray(item.topics)
        ? [...new Set(item.topics.filter((t) => typeof t === 'string' && Object.hasOwn(TOPIC_TAXONOMY, t)))].slice(0, 3)
        : extractItemFeatures(
            { title: item.title, source: 'youth-enrolling', start: Number.isFinite(item.start) ? item.start : null },
            { category: 'activity', kind: 'event' },
            readAt
          ).topics;
      if (!topics.length) continue;
      const next = {
        itemId: rawId,
        seriesKey: sanitizeText(item.seriesKey, 128) || rawId,
        topics,
        start: Number.isFinite(item.start) ? item.start : (existing?.start ?? null),
        end: Number.isFinite(item.end) ? item.end : (existing?.end ?? null),
        registeredAt: existing?.registeredAt ?? readAt,
        updatedAt: readAt
      };
      if (!existing || JSON.stringify(existing) !== JSON.stringify(next)) {
        state.registrations[key] = next;
        changed = true;
      }
    }

    if (event.complete === true) {
      for (const key of Object.keys(state.registrations)) {
        if (seen.has(key)) continue;
        const existing = state.registrations[key];
        // Only a read that started after the enrollment was confirmed may
        // treat absence as a cancellation.
        if (existing && existing.registeredAt > readAt) continue;
        delete state.registrations[key];
        changed = true;
      }
    }

    const keys = Object.keys(state.registrations);
    if (keys.length > MAX_REGISTRATIONS) {
      keys
        .sort((a, b) => (state.registrations[a].registeredAt ?? 0) - (state.registrations[b].registeredAt ?? 0))
        .slice(0, keys.length - MAX_REGISTRATIONS)
        .forEach((key) => { delete state.registrations[key]; });
      changed = true;
    }

    if (changed) persist();
    return { status: 'synced', count: Object.keys(state.registrations).length, complete: event.complete === true, accountScoped: true };
  }

  /** Remove exactly one official, verified cancellation; never other registrations. */
  function cancelRegistration(event = {}) {
    const accountKey = typeof event.accountKey === 'string' ? (sanitizeText(event.accountKey, 120) || null) : null;
    const rawId = sanitizeText(event.itemId ?? event.id, 128).replace(/^youth_/, '');
    if (!accountKey || !rawId) return { status: 'invalid', message: '缺少账号标识或活动 ID。' };
    if (accountKey !== state.registrationAccountKey) return { status: 'stale', message: '账号已切换，未改动报名信号。' };
    const verifiedAt = Number.isFinite(event.verifiedAt)
      ? event.verifiedAt
      : Number.isFinite(event.canceledAt) ? event.canceledAt : now();
    const key = `youth:${rawId}`;
    const existing = state.registrations[key];
    // A repeated status read for an old cancellation must not remove a newer
    // enrollment of the same activity.
    if (existing && existing.registeredAt > verifiedAt) {
      return { status: 'newer-enrollment', itemId: rawId, message: '该活动已在取消之后重新报名，未改动。' };
    }
    const previous = state.registrationCancellations[rawId]?.canceledAt;
    if (!Number.isFinite(previous) || verifiedAt > previous) {
      state.registrationCancellations[rawId] = { canceledAt: verifiedAt };
    }
    if (existing) delete state.registrations[key];
    const keys = Object.keys(state.registrationCancellations);
    if (keys.length > MAX_REGISTRATIONS) {
      keys.sort((a, b) => state.registrationCancellations[a].canceledAt - state.registrationCancellations[b].canceledAt)
        .slice(0, keys.length - MAX_REGISTRATIONS)
        .forEach((itemId) => { delete state.registrationCancellations[itemId]; });
    }
    persist();
    return existing
      ? { status: 'canceled', itemId: rawId, verifiedAt }
      : { status: 'already-canceled', itemId: rawId, verifiedAt };
  }

  /**
   * One readable topic at a time. Arbitrary weights and whole-table replacement
   * are impossible. `verifiedInstruction` is supplied only by the host after it
   * verifies the owner's explicit request; it is never derived from tool args.
   */
  function tuneTopic(event = {}, { verifiedInstruction = false } = {}) {
    const nowMs = now();
    const topic = typeof event.topic === 'string' ? event.topic : '';
    const direction = event.direction;
    const strength = event.strength;
    const source = event.source === 'desktop' ? 'desktop' : 'chat';
    const verified = source === 'desktop' || verifiedInstruction === true;
    if (!Object.hasOwn(TOPIC_TAXONOMY, topic)) {
      return { status: 'invalid', message: '请选择可读的话题分类。', validTopics: TOPIC_IDS };
    }
    if (direction !== 'more' && direction !== 'less') {
      return { status: 'invalid', message: '方向只能是多推或不多推。' };
    }
    if (!Object.hasOwn(TUNE_WEIGHTS, strength)) {
      return { status: 'invalid', message: '强度只能是轻、中或重。' };
    }
    if (strength === 'heavy' && !verified) {
      return {
        status: 'forbidden',
        topic,
        label: topicLabel(topic),
        message: '重档需要宿主核实你本人明确说过「以后多推／少推」；本次没有改动。'
      };
    }

    const duplicate = state.topicAdjustments.find((rec) => (
      rec.topic === topic && rec.direction === direction && rec.source === source
      && nowMs - (rec.createdAt ?? 0) < TUNE_DEDUP_MS
    ));
    if (duplicate) {
      if (TUNE_WEIGHTS[strength] > TUNE_WEIGHTS[duplicate.strength]) {
        duplicate.strength = strength;
        duplicate.createdAt = nowMs;
        persist();
        const upgraded = describeAdjustment(duplicate, nowMs);
        return {
          status: 'adjusted',
          upgraded: true,
          adjustment: upgraded,
          undoId: duplicate.id,
          message: `已调整：${upgraded.directionLabel}「${upgraded.label}」（${upgraded.strengthLabel}，${upgraded.sourceLabel}）；可撤销。`
        };
      }
      return {
        status: 'deduped',
        deduped: true,
        adjustment: describeAdjustment(duplicate, nowMs),
        undoId: duplicate.id,
        message: `「${topicLabel(topic)}」已有同类微调，未重复累计。`
      };
    }

    const adjustment = {
      id: randomUUID(),
      topic,
      direction,
      strength,
      source,
      createdAt: nowMs
    };
    state.topicAdjustments.push(adjustment);
    const sameTopic = state.topicAdjustments.filter((rec) => rec.topic === topic);
    if (sameTopic.length > MAX_TUNES_PER_TOPIC) {
      const drop = new Set(sameTopic
        .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
        .slice(0, sameTopic.length - MAX_TUNES_PER_TOPIC)
        .map((rec) => rec.id));
      state.topicAdjustments = state.topicAdjustments.filter((rec) => !drop.has(rec.id));
    }
    if (state.topicAdjustments.length > MAX_TUNES) {
      state.topicAdjustments = state.topicAdjustments
        .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
        .slice(-MAX_TUNES);
    }
    persist();
    const view = describeAdjustment(adjustment, nowMs);
    return {
      status: 'adjusted',
      adjustment: view,
      undoId: adjustment.id,
      message: `已调整：${view.directionLabel}「${view.label}」（${view.strengthLabel}，${view.sourceLabel}）；可撤销。`
    };
  }

  function undoTopicAdjustment(event = {}) {
    const id = sanitizeText(event.adjustmentId ?? event.undoId, 64);
    if (!id) return { status: 'invalid', message: '请提供要撤销的调整编号。' };
    const index = state.topicAdjustments.findIndex((rec) => rec.id === id);
    if (index < 0) return { status: 'not-found', message: '找不到该调整，可能已被撤销。' };
    const [removed] = state.topicAdjustments.splice(index, 1);
    persist();
    return {
      status: 'undone',
      adjustment: describeAdjustment(removed, now()),
      message: `已撤销：${TUNE_DIRECTION_LABELS[removed.direction]}「${topicLabel(removed.topic)}」。`
    };
  }

  function bayesianCtr(stat) {
    if (!stat) return 0.25;
    const effectivePos = stat.positive;
    const effectiveTotal = Math.max(stat.impressions, stat.positive + stat.negative) + stat.negative * 0.5;
    return clamp((effectivePos + 1.0) / (effectiveTotal + 4.0), 0.02, 0.95);
  }

  function ucbBonus(impressions, totalImpressions) {
    if (totalImpressions < 2) return impressions === 0 ? 0.08 : 0.02;
    return Math.min(0.22, 0.11 * Math.sqrt(Math.log(totalImpressions + 2) / (impressions + 1)));
  }

  /**
   * Per-rank lookup tables: every decayed term weight and click rate is
   * computed once per `rank()` call instead of once per item token.
   */
  function buildRankTables(nowMs) {
    const terms = new Map();
    const fill = (map, slot, halfLife) => {
      for (const [term, rec] of Object.entries(map)) {
        let entry = terms.get(term);
        if (!entry) terms.set(term, entry = { short: 0, long: 0 });
        entry[slot] = rec.weight * decayFactor(nowMs - (rec.updatedAt ?? nowMs), halfLife);
      }
    };
    fill(state.shortTermTerms, 'short', SHORT_HALF_LIFE_MS);
    fill(state.longTermTerms, 'long', LONG_HALF_LIFE_MS);
    const sourceCtr = new Map();
    for (const [source, stat] of Object.entries(state.sources)) sourceCtr.set(source, bayesianCtr(stat));
    const topicCtr = new Map();
    for (const [topic, stat] of Object.entries(state.topics)) topicCtr.set(topic, bayesianCtr(stat));
    return { terms, sourceCtr, topicCtr };
  }

  function computeFeatureVector(item, feat, userCtx, agendaInfo, nowMs, tables = null) {
    let shortSum = 0;
    let longSum = 0;
    let shortHits = 0;
    let longHits = 0;
    // With nothing learned yet the whole token loop is skipped: a cold
    // profile pays nothing for 4,000 × 64 lookups that all return zero.
    const hasTerms = tables ? tables.terms.size > 0
      : Object.keys(state.shortTermTerms).length > 0 || Object.keys(state.longTermTerms).length > 0;
    if (hasTerms) {
      for (const tok of feat.tokens) {
        let sw;
        let lw;
        if (tables) {
          const entry = tables.terms.get(tok);
          sw = entry ? entry.short : 0;
          lw = entry ? entry.long : 0;
        } else {
          sw = decayedTermWeight(state.shortTermTerms, tok, nowMs, SHORT_HALF_LIFE_MS);
          lw = decayedTermWeight(state.longTermTerms, tok, nowMs, LONG_HALF_LIFE_MS);
        }
        if (sw !== 0) {
          shortSum += sw;
          if (sw > 0.25) shortHits += 1;
        }
        if (lw !== 0) {
          longSum += lw;
          if (lw > 0.25) longHits += 1;
        }
      }
    }

    const normDenom = Math.sqrt(Math.max(1, feat.tokens.length));
    const shortTerm = clamp(0.5 + Math.tanh(shortSum / (normDenom * 1.4)) * 0.5, 0, 1);
    const longTerm = clamp(0.5 + Math.tanh(longSum / (normDenom * 1.6)) * 0.5, 0, 1);

    let ctxSum = 0;
    const explicitHits = [];
    for (const q of userCtx.explicitTerms) {
      if (feat.rawHaystack.includes(q.lower)) {
        explicitHits.push(q.raw);
        ctxSum += 1.5;
      }
    }
    if (userCtx.termWeights.size > 0) {
      for (const tok of feat.tokens) {
        const w = userCtx.termWeights.get(tok);
        if (w) ctxSum += w * 0.55;
      }
    }
    for (const tid of feat.topics) {
      const tw = userCtx.topicWeights.get(tid);
      if (tw) ctxSum += tw * 0.7;
    }
    const courseContext = clamp(Math.tanh(ctxSum / 2.2), 0, 1);

    let topicAffinity = 0.25;
    if (feat.topics.length > 0) {
      let sum = 0;
      for (const tid of feat.topics) sum += tables ? (tables.topicCtr.get(tid) ?? 0.25) : bayesianCtr(state.topics[tid]);
      topicAffinity = sum / feat.topics.length;
    }

    const sourceStat = state.sources[feat.sourceId];
    const sourceCtr = tables ? (tables.sourceCtr.get(feat.sourceId) ?? 0.25) : bayesianCtr(sourceStat);

    let eventAction = 0.25;
    let conflicts = false;
    if (feat.kind === 'event') {
      if (item.past) {
        eventAction = 0;
      } else if (item.start != null) {
        conflicts = agendaInfo?.overlaps?.(item) === true;
        if (conflicts) {
          eventAction = 0.05;
        } else {
          eventAction = item.secondClassroom ? 1.0 : 0.85;
          if (item.start - nowMs <= 7 * DAY_MS) eventAction = Math.min(1.0, eventAction + 0.12);
        }
      } else {
        eventAction = 0.3;
      }
    }

    const srcImp = sourceStat?.impressions ?? 0;
    const topicImp = feat.topics.length > 0
      ? Math.min(...feat.topics.map((tid) => state.topics[tid]?.impressions ?? 0))
      : 0;
    const itemRec = state.items[item.id];
    let fatiguePenalty = 0;
    if (itemRec && itemRec.impressions >= 2 && itemRec.opened === 0 && !itemRec.liked && !itemRec.saved) {
      fatiguePenalty = Math.min(0.35, 0.09 * (itemRec.impressions - 1));
    }

    return {
      features: { shortTerm, longTerm, courseContext, topicAffinity, sourceCtr },
      meta: {
        shortHits,
        longHits,
        explicitHits: [...new Set(explicitHits)].slice(0, 3),
        conflicts,
        fatiguePenalty,
        sourceImpressions: srcImp,
        topicImpressions: topicImp,
        sourcePositive: sourceStat?.positive ?? 0
      }
    };
  }

  function updateOnlineWeights(features, targetY) {
    let z = -0.35;
    for (const k of WEIGHT_KEYS) {
      z += (state.weights[k] ?? DEFAULT_WEIGHTS[k]) * (features[k] ?? 0);
    }
    const pred = sigmoid(z);
    const err = targetY - pred;
    for (const k of WEIGHT_KEYS) {
      const prev = state.weights[k] ?? DEFAULT_WEIGHTS[k];
      const next = clamp(prev + LEARNING_RATE * err * (features[k] ?? 0), WEIGHT_MIN, WEIGHT_MAX);
      state.weights[k] = Number(next.toFixed(4));
    }
    state.stats.updates += 1;
  }

  function applySignalToFeatures(item, sourceMeta, delta, targetY, nowMs) {
    const feat = extractItemFeatures(item, sourceMeta, nowMs);
    const termDeltaShort = delta * 0.65;
    const termDeltaLong = delta * 0.35;

    for (const tok of feat.tokens.slice(0, 24)) {
      addTermSignal(state.shortTermTerms, tok, termDeltaShort, nowMs, SHORT_HALF_LIFE_MS);
      addTermSignal(state.longTermTerms, tok, termDeltaLong, nowMs, LONG_HALF_LIFE_MS);
    }

    const srcStat = ensureStat(state.sources, feat.sourceId);
    if (delta > 0) srcStat.positive += delta;
    else srcStat.negative += Math.abs(delta);
    srcStat.updatedAt = nowMs;

    for (const tid of feat.topics) {
      const tStat = ensureStat(state.topics, tid);
      if (delta > 0) tStat.positive += delta;
      else tStat.negative += Math.abs(delta);
      tStat.updatedAt = nowMs;
    }

    if (targetY === 0 || targetY === 1) {
      const { features } = computeFeatureVector(
        item,
        feat,
        buildUserContextProfile({ pinnedInterests: state.pinnedInterests }),
        null,
        nowMs
      );
      updateOnlineWeights(features, targetY);
    }

    state.shortTermTerms = pruneMapByScore(state.shortTermTerms, MAX_SHORT_TERMS, nowMs, SHORT_HALF_LIFE_MS);
    state.longTermTerms = pruneMapByScore(state.longTermTerms, MAX_LONG_TERMS, nowMs, LONG_HALF_LIFE_MS);
  }

  function recordFeedback(event = {}, lookup = {}) {
    const nowMs = now();
    const action = sanitizeText(String(event?.action ?? ''), 32).toLowerCase();
    const getItem = typeof lookup.getItem === 'function' ? lookup.getItem : () => null;
    const getSourceMeta = typeof lookup.getSourceMeta === 'function' ? lookup.getSourceMeta : () => null;

    if (action === 'reset') {
      if (event.confirm !== true) return { status: 'confirmation_required' };
      const accountKey = state.registrationAccountKey;
      state = emptyState();
      state.registrationAccountKey = accountKey;
      state.autoEnabled = false;
      behaviorZones = [];
      persist();
      return { status: 'reset', profile: getProfile() };
    }

    if (action === 'mute_source' || action === 'unmute_source') {
      const source = sanitizeText(String(event.source ?? ''), MAX_SOURCE_ID_LEN).toLowerCase();
      if (!source) return { status: 'invalid', message: '请提供有效的来源 ID' };
      const set = new Set(state.mutedSources);
      if (action === 'mute_source') set.add(source);
      else set.delete(source);
      state.mutedSources = [...set].slice(0, MAX_MUTED_SOURCES);
      persist();
      return { status: action === 'mute_source' ? 'muted' : 'unmuted', source, mutedSources: [...state.mutedSources] };
    }

    if (action === 'mute_topic' || action === 'unmute_topic') {
      const topic = sanitizeText(String(event.topic ?? ''), 60).toLowerCase();
      if (!topic || !Object.hasOwn(TOPIC_TAXONOMY, topic)) {
        return { status: 'invalid', message: '无效的话题分类', validTopics: TOPIC_IDS };
      }
      const set = new Set(state.mutedTopics);
      if (action === 'mute_topic') set.add(topic);
      else set.delete(topic);
      state.mutedTopics = [...set].slice(0, MAX_MUTED);
      persist();
      return { status: action === 'mute_topic' ? 'muted' : 'unmuted', topic, mutedTopics: [...state.mutedTopics] };
    }

    if (action === 'set_interests') {
      const raw = Array.isArray(event.interests)
        ? event.interests
        : String(event.interests ?? '').split(/[,，、;；\n]/);
      const seen = new Set();
      const next = [];
      for (const value of raw) {
        const clean = sanitizeText(String(value ?? ''), 60);
        if (!clean || seen.has(clean.toLowerCase())) continue;
        seen.add(clean.toLowerCase());
        next.push(clean);
        if (next.length >= MAX_PINNED_INTERESTS) break;
      }
      state.pinnedInterests = next;
      persist();
      return { status: 'updated', pinnedInterests: [...state.pinnedInterests] };
    }

    if (action === 'impression') {
      const ids = Array.isArray(event.itemIds)
        ? event.itemIds
        : (event.itemId ? [event.itemId] : []);
      let recorded = 0;
      for (const rawId of ids.slice(0, 30)) {
        const id = sanitizeText(String(rawId ?? ''), 200);
        if (!id) continue;
        const rec = ensureItem(id);
        rec.impressions += 1;
        rec.lastShownAt = nowMs;
        rec.lastUpdatedAt = nowMs;
        state.stats.totalImpressions += 1;
        recorded += 1;

        const item = getItem(id);
        if (item) {
          const sourceMeta = getSourceMeta(item.source);
          const feat = extractItemFeatures(item, sourceMeta, nowMs);
          const srcStat = ensureStat(state.sources, feat.sourceId);
          srcStat.impressions += 1;
          srcStat.updatedAt = nowMs;
          for (const tid of feat.topics) {
            const tStat = ensureStat(state.topics, tid);
            tStat.impressions += 1;
            tStat.updatedAt = nowMs;
          }
          if (rec.impressions >= 3 && !rec.fatigueApplied && rec.opened === 0 && !rec.liked && !rec.saved) {
            rec.fatigueApplied = true;
            applySignalToFeatures(item, sourceMeta, -0.45, 0, nowMs);
          }
        }
      }
      state.items = pruneItems(state.items, MAX_ITEM_RECORDS);
      persist();
      return { status: 'recorded', action, count: recorded };
    }

    const itemId = sanitizeText(String(event.itemId ?? ''), 200);
    if (!itemId) return { status: 'invalid', message: '请提供有效的资讯 ID（itemId）' };
    const item = event.item && typeof event.item === 'object' ? event.item : getItem(itemId);
    const sourceMeta = item ? getSourceMeta(item.source) : null;
    const rec = ensureItem(itemId);
    rec.lastUpdatedAt = nowMs;

    if (action === 'open' || action === 'click') {
      const dwellMs = clamp(Number(event.dwellMs) || 0, 0, 3_600_000);
      rec.opened += 1;
      rec.dwellMs = Math.max(rec.dwellMs, dwellMs);
      rec.disliked = false;
      const strength = dwellMs >= 15_000 ? 1.5 : dwellMs > 0 && dwellMs < 2_000 ? 0.25 : 1.0;
      state.stats.totalPositive += 1;
      if (item) applySignalToFeatures(item, sourceMeta, strength, dwellMs >= 8_000 || dwellMs === 0 ? 1 : null, nowMs);
    } else if (action === 'dwell') {
      const dwellMs = clamp(Number(event.dwellMs) || 0, 0, 3_600_000);
      rec.dwellMs = Math.max(rec.dwellMs, dwellMs);
      if (dwellMs >= 8_000 && item) {
        const bonus = dwellMs >= 30_000 ? 1.0 : 0.55;
        state.stats.totalPositive += 1;
        applySignalToFeatures(item, sourceMeta, bonus, 1, nowMs);
      }
    } else if (action === 'save') {
      rec.saved = true;
      rec.disliked = false;
      state.stats.totalPositive += 1;
      if (item) applySignalToFeatures(item, sourceMeta, 2.2, 1, nowMs);
    } else if (action === 'like') {
      rec.liked = true;
      rec.disliked = false;
      state.stats.totalPositive += 1;
      if (item) applySignalToFeatures(item, sourceMeta, 2.0, 1, nowMs);
    } else if (action === 'ask') {
      rec.opened += 1;
      state.stats.totalPositive += 1;
      if (item) applySignalToFeatures(item, sourceMeta, 1.2, 1, nowMs);
    } else if (action === 'dislike') {
      rec.disliked = true;
      rec.liked = false;
      state.stats.totalNegative += 1;
      if (item) applySignalToFeatures(item, sourceMeta, -2.5, 0, nowMs);
    } else {
      return { status: 'invalid', message: `不支持的反馈动作：${action}` };
    }

    state.items = pruneItems(state.items, MAX_ITEM_RECORDS);
    persist();
    return { status: 'recorded', action, itemId };
  }

  const FEATURE_CACHE_LIMIT = 5000;
  const featureCache = new Map();
  const EVERGREEN_RE = /办事指南|服务指南|指南|手册|流程|常见问题|faq|使用说明/i;

  /**
   * Text-derived features of an item, memoised per item signature. Only the
   * time-independent part is cached; deadline / age scoring stays in `rank()`.
   */
  function cachedFeatures(item, sourceMeta, wantDedup) {
    const fields = [item.source, item.title, item.location, item.summary, item.sourceLabel, item.date, item.publishDate, item.deadline,
      item.kind, item.category, item.start != null, sourceMeta?.kind, sourceMeta?.category, wantDedup];
    const topics = item.topicIds;
    const tags = sourceMeta?.collegeTags;
    const key = item.id;
    let hit = featureCache.get(key);
    if (hit && (!sameFeatureValues(fields, hit.fields) || !sameFeatureValues(topics, hit.topics) || !sameFeatureValues(tags, hit.tags))) hit = undefined;
    if (hit) {
      featureCache.delete(key);
      featureCache.set(key, hit);
      return hit.value;
    }
    const value = extractItemFeatures(item, sourceMeta, { wantDedup });
    if (featureCache.has(key)) featureCache.delete(key);
    else if (featureCache.size >= FEATURE_CACHE_LIMIT) featureCache.delete(featureCache.keys().next().value);
    featureCache.set(key, { fields, topics: Array.isArray(topics) ? [...topics] : topics,
      tags: Array.isArray(tags) ? [...tags] : tags, value });
    return value;
  }

  function sameFeatureValues(a, b) {
    if (!Array.isArray(a)) return a === b;
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  function topicTotal(map, topics) {
    if (map.size === 0) return 0;
    let total = 0;
    for (const topic of topics) total += map.get(topic) ?? 0;
    return total;
  }

  function scoreCandidate({ item, feat, userCtx, agendaInfo, ctx, nowMs, tables }) {
    const wide = ctx.wide;
    const explicit = ctx.explicit;
    const { features, meta } = computeFeatureVector(item, feat, userCtx, agendaInfo, nowMs, tables);
    const weights = state.weights;
    const effective = ctx.identity;

    // ---- time: deadline, age, expiry -------------------------------------------------
    const publishMs = feat.publishMs ?? feat.dateMs;
    let urgency = feat.urgency;
    let freshness = 0.35;
    let timePenalty = 0;
    let isExpired = false;
    let daysToDeadline = null;
    const interestHit = meta.shortHits > 0 || meta.longHits > 0 || meta.explicitHits.length > 0
      || features.courseContext >= 0.3;
    if (feat.kind === 'event') {
      if (item.past) {
        freshness = 0;
      } else if (item.start != null) {
        const daysUntil = (item.start - nowMs) / DAY_MS;
        if (daysUntil <= 0) freshness = 1.0;
        else if (daysUntil <= 3) freshness = 0.98;
        else if (daysUntil <= 7) freshness = 0.88;
        else if (daysUntil <= 14) freshness = 0.72;
        else freshness = Math.max(0.35, 0.72 * decayFactor((daysUntil - 14) * DAY_MS, 21 * DAY_MS));
      } else {
        freshness = 0.45;
      }
    } else if (wide) {
      const baseFreshness = publishMs != null
        ? decayFactor(Math.max(0, ctx.today - beijingDayStart(publishMs)), (feat.urgency >= 0.65 ? 4 : 10) * DAY_MS)
        : 0.35;
      const time = deadlineProfile({
        nowMs,
        deadlineMs: feat.deadlineMs,
        publishMs,
        baseUrgency: feat.urgency,
        baseFreshness,
        evergreen: EVERGREEN_RE.test(String(item.title ?? ''))
      });
      urgency = time.urgency;
      freshness = time.freshness;
      timePenalty = time.penalty;
      isExpired = time.isExpired;
      daysToDeadline = time.daysToDeadline;
      if (!isExpired && feat.deadlineMs == null && feat.kind !== 'event' && item.contentType !== 'news') {
        // Being old is a penalty; only a dated, already-passed event is "expired".
        const implicit = implicitExpiryPenalty({ title: item.title, publishMs, nowMs });
        if (implicit < 0) {
          timePenalty += implicit;
          urgency = 0;
          isExpired = true;
        }
      }
    } else if (publishMs != null || feat.dateMs != null) {
      const epoch = feat.dateMs ?? publishMs;
      const ageMs = Math.max(0, nowMs - epoch);
      freshness = decayFactor(ageMs, (feat.urgency >= 0.65 ? 4 : 10) * DAY_MS);
    }

    // ---- base score ------------------------------------------------------------------
    // Everything except interest evidence, which is scaled separately for
    // expired and very old notices.
    const eventAction = eventActionOf(item, feat, agendaInfo, nowMs);
    let baseScore = weights.topicAffinity * features.topicAffinity + weights.sourceCtr * features.sourceCtr;
    baseScore += weights.freshness * freshness + weights.urgency * urgency + weights.eventAction * eventAction;

    let interest = weights.shortTerm * features.shortTerm + weights.longTerm * features.longTerm
      + weights.courseContext * features.courseContext;

    const searchBoost = Math.min(0.12, topicTotal(ctx.searchWeights, feat.topics));
    const registrationBoost = Math.min(0.28, topicTotal(ctx.registrationWeights, feat.topics));
    const tuneBoost = clamp(topicTotal(ctx.tuneWeights, feat.topics), -TUNE_TOPIC_CAP, TUNE_TOPIC_CAP);
    if (meta.explicitHits.length > 0) interest += 0.35 + Math.min(0.25, (meta.explicitHits.length - 1) * 0.12);
    interest += searchBoost + registrationBoost + Math.max(0, tuneBoost);
    baseScore += Math.min(0, tuneBoost);
    if (userCtx.academicPressure > 0) {
      const primary = feat.topics[0];
      if (primary === 'academic_course' || feat.topics.includes('academic_course')) baseScore += 0.12 * userCtx.academicPressure;
      else if (feat.kind === 'event' || primary === 'activity_club') baseScore -= 0.1 * userCtx.academicPressure;
    }

    // ---- v2 catalogue: tiers, audience, campus, content type -------------------------
    let tier = 0;
    let tierPrior = 0;
    let tierExplore = 1;
    let profileBonus = 0;
    let audienceHit = false;
    let campusHit = false;
    const publishDay = publishMs == null ? null : beijingDayStart(publishMs);
    if (wide && (feat.sourceId.startsWith(NOTIFAI_PREFIX) || item.sourceGroup)) {
      tier = sourceTier(item, effective.colleges);
      const adjust = tierAdjustment({
        tier, item, explicit, sourcePositive: meta.sourcePositive, interestHit,
        courseContext: features.courseContext, effectiveColleges: effective.colleges
      });
      tierPrior = adjust.prior;
      tierExplore = adjust.explore;
      const audience = audienceScore({
        audience: item.targetAudience, identity: effective, sourceLabel: item.sourceLabel, sourceGroup: item.sourceGroup
      });
      const campus = effective.campusZones.length > 0
        ? campusZoneScore(`${item.title ?? ''} ${item.location ?? ''}`, effective.campusZones)
        : 0;
      // Only separately earned evidence becomes a visible reason; a content-type bonus never does.
      audienceHit = audience >= 0.1;
      campusHit = campus > 0;
      profileBonus += audience + campus;
      profileBonus += contentTypeScore(item.contentType, {
        ageDays: publishDay == null ? null : Math.round((ctx.today - publishDay) / DAY_MS), interestHit
      });
      if (tierPrior > 0) interest += tierPrior;
      else baseScore += tierPrior;
      if (profileBonus > 0) interest += profileBonus;
      else baseScore += profileBonus;
    }
    // A second-classroom activity that fills the user's weakest module is a
    // direct, explainable win.
    let youthGapReason = null;
    if (state.youthGapBoostEnabled && effective.youthGapModules.length > 0 && typeof item.module === 'string') {
      const gap = effective.youthGapModules.find((m) => sameYouthModule(m, item.module));
      if (gap) {
        interest += 0.25;
        youthGapReason = `可补齐${gap[0]}育学时`;
      }
    }

    // ---- activity / dry admin / conflicts ---------------------------------------------
    const isActivity = item.intent === 'activity' || feat.kind === 'event' || item.source === 'youth-enrolling';
    if (isActivity && !(feat.kind === 'event' && item.past)) {
      baseScore += 0.12;
      if (item.requiresRegistration && item.registered !== true && item.enrollment?.full !== true) baseScore += 0.06;
      if (item.source === 'youth-enrolling' && item.registered === true) baseScore -= 0.08;
    } else if (
      DRY_ADMIN_RE.test(item.title) &&
      !interestHit &&
      meta.sourcePositive < 1.5
    ) {
      baseScore -= wide ? 0.24 : 0.14;
    }
    if (feat.kind === 'event' && item.past) baseScore -= 1.2;
    else if (meta.conflicts) baseScore -= 0.45;
    baseScore -= meta.fatiguePenalty;

    // ---- exploration -----------------------------------------------------------------
    let exploration;
    if (isExpired || (feat.kind === 'event' && item.past)) {
      exploration = 0;
    } else {
      const imp = wide ? meta.sourceImpressions : Math.min(meta.sourceImpressions, meta.topicImpressions);
      exploration = ucbBonus(imp, state.stats.totalImpressions) * (wide ? tierExplore * ctx.catalogDamp * (freshness >= 0.45 ? 1 : 0.5) : 1);
    }

    // ---- expired: sink ----------------------------------------------------------------
    const interestFactor = isExpired ? (explicit ? 0.7 : 0.25) : 1;
    let rawScore = baseScore + interest * interestFactor + exploration + timePenalty;
    if (!isExpired && wide && publishDay != null) {
      // Old notices lose their interest premium smoothly after 30 days (floor 0.45).
      const ageDays = Math.round((ctx.today - publishDay) / DAY_MS);
      if (ageDays > 30 && feat.deadlineMs == null) rawScore = baseScore + exploration + timePenalty
        + interest * Math.max(0.45, 1 - (ageDays - 30) / 300);
    }

    const channels = [];
    if (interestHit) channels.push('interest');
    if (registrationBoost >= 0.05) channels.push('registered_event');
    if (searchBoost >= 0.02) channels.push('search_interest');
    if (tuneBoost >= 0.02) channels.push('topic_boost');
    else if (tuneBoost <= -0.02) channels.push('topic_reduce');
    if (userCtx.hasCourseContext && features.courseContext >= 0.32) channels.push('course_context');
    if (urgency >= 0.65 && freshness >= 0.35 && !isExpired) channels.push('urgent');
    if (feat.kind === 'event' && !item.past && !meta.conflicts && item.start != null) channels.push('upcoming_event');
    if (meta.sourcePositive >= 1.5 && features.sourceCtr >= 0.35) channels.push('favorite_source');
    if (meta.sourceImpressions === 0 && exploration >= 0.08 && !(feat.kind === 'event' && item.past) && !isExpired) {
      channels.push('exploration');
    }

    return {
      features: { freshness, urgency },
      meta,
      rawScore,
      tier,
      tierPrior,
      profileBonus,
      audienceHit,
      campusHit,
      isExpired,
      daysToDeadline,
      exploration,
      youthGapReason,
      signalBoosts: { search: searchBoost, registration: registrationBoost, tune: tuneBoost },
      channels: channels.slice(0, 4),
      alsoIn: []
    };
  }

  function eventActionOf(item, feat, agendaInfo, nowMs) {
    if (feat.kind !== 'event') return 0.25;
    if (item.past) return 0;
    if (item.start == null) return 0.3;
    if (agendaInfo?.overlaps?.(item) === true) return 0.05;
    const action = item.secondClassroom ? 1.0 : 0.85;
    return item.start - nowMs <= 7 * DAY_MS ? Math.min(1.0, action + 0.12) : action;
  }

  function rankContext(options) {
    return JSON.stringify([options.nowMs, options.dedupe !== false, options.explicitSourceFilter === true,
      options.explicitKeywordFilter === true, options.protectSaved === true, options.interests, options.userContext]);
  }

  function sameRankItems(items, previous) {
    if (items.length !== previous.length) return false;
    for (let i = 0; i < items.length; i++) {
      const item = items[i], before = previous[i];
      if (!item || Object.keys(item).length !== before.count) return false;
      for (const key of before.keys) {
        if (!Object.hasOwn(item, key)) return false;
        if (key === 'topicIds' && before.topics) {
          const topics = item.topicIds;
          if (!Array.isArray(topics) || topics.length !== before.topics.length) return false;
          for (let j = 0; j < topics.length; j++) if (!Object.is(topics[j], before.topics[j])) return false;
        } else if (!Object.is(item[key], before.values[key])) return false;
      }
    }
    return true;
  }

  function rememberRankItems(items) {
    const observed = [];
    for (const item of items) {
      if (!item || Object.getOwnPropertySymbols(item).length) return null;
      const keys = Object.keys(item);
      const topics = Array.isArray(item.topicIds) ? item.topicIds.slice() : null;
      if (keys.some(key => item[key] !== null && typeof item[key] === 'object' && key !== 'topicIds')
        || (topics && topics.some(value => value !== null && typeof value === 'object'))) return null;
      observed.push({ keys, count: keys.length, topics, values: { ...item } });
    }
    return observed;
  }

  const copyRankResult = row => ({ ...row, ...(Array.isArray(row.topicIds) && { topicIds: row.topicIds.slice() }),
    topics: row.topics.slice(), channels: row.channels.slice(), alsoIn: row.alsoIn.slice() });

  function rank(items, options = {}) {
    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : now();
    // Callbacks may change out of band. Cache only bounded, completely observable input.
    const memoKey = Number.isFinite(options.nowMs) && !options.getSourceMeta && !options.agendaInfo && items.length <= FEATURE_CACHE_LIMIT
      ? rankContext(options) : null;
    if (memoKey != null && recentRank?.key === memoKey && recentRank.version === stateVersion && recentRank.input === items
      && sameRankItems(items, recentRank.observed)) return recentRank.results.map(copyRankResult);
    const getSourceMeta = typeof options.getSourceMeta === 'function' ? options.getSourceMeta : () => null;
    const explicitSourceFilter = options.explicitSourceFilter === true;
    const explicitKeywordFilter = options.explicitKeywordFilter === true;
    const agendaInfo = options.agendaInfo ?? null;
    const dedupe = options.dedupe !== false;

    const sourceIds = new Set();
    for (const item of items) if (typeof item?.source === 'string') sourceIds.add(item.source.toLowerCase());
    let wide = sourceIds.size > 25;
    for (const id of sourceIds) if (id.startsWith(NOTIFAI_PREFIX)) wide = true;
    if (!wide) for (const item of items) if (item?.sourceGroup) { wide = true; break; }

    const userCtx = buildUserContextProfile({
      courseTitles: options.userContext?.courseTitles,
      savedTitles: options.userContext?.savedTitles,
      intentTopics: options.userContext?.intentTopics,
      academicPressure: options.userContext?.academicPressure,
      queryInterests: options.interests,
      pinnedInterests: state.pinnedInterests
    });

    const visibility = {
      state,
      mutedSources: new Set(state.mutedSources),
      mutedTopics: new Set(state.mutedTopics),
      explicitSourceFilter,
      explicitKeywordFilter,
      protectSaved: options.protectSaved === true
    };
    const tables = buildRankTables(nowMs);
    const ctx = {
      wide,
      explicit: explicitSourceFilter || explicitKeywordFilter,
      identity: effectiveIdentity(),
      today: beijingDayStart(nowMs),
      catalogDamp: 1 / Math.sqrt(Math.max(1, sourceIds.size / 25)),
      searchWeights: currentSearchWeights(nowMs),
      registrationWeights: currentRegistrationWeights(nowMs),
      tuneWeights: currentTuneWeights(nowMs)
    };

    // Stage 1: Hard filter & feature extraction
    const candidates = [];
    for (const item of items) {
      if (!passesVisibility(item, visibility)) continue;
      const sourceMeta = getSourceMeta(item.source);
      const feat = cachedFeatures(item, sourceMeta, dedupe);
      if (!(visibility.protectSaved && item.bookmarked === true)
        && !visibility.explicitSourceFilter && !visibility.explicitKeywordFilter && visibility.mutedTopics.size > 0
        && feat.topics.some((tid) => visibility.mutedTopics.has(tid))) continue;

      const scored = scoreCandidate({ item, feat, userCtx, agendaInfo, ctx, nowMs, tables });
      candidates.push({ item, sourceMeta, feat, ...scored });
    }
    candidates.sort((a, b) => {
      if (b.rawScore !== a.rawScore) return b.rawScore - a.rawScore;
      const epochOf = (c) => c.item.start ?? c.feat.dateMs ?? c.feat.publishMs ?? 0;
      const timeA = epochOf(a);
      const timeB = epochOf(b);
      if (timeA !== timeB) return timeB - timeA;
      return TITLE_COLLATOR.compare(a.item.title, b.item.title);
    });

    // Stage 2: Cross-source near-duplicate clustering
    let deduped = candidates;
    if (dedupe && candidates.length > 1) {
      deduped = [];
      const buckets = new Map();
      const undated = new Map();
      const allDates = new Map();
      const span = 7 * DAY_MS;
      const counts = new Map();
      for (const { feat } of candidates) for (const gram of feat.dedupBigrams) counts.set(gram, (counts.get(gram) ?? 0) + 1);
      const index = (lookup, grams, id) => {
        for (const gram of grams) {
          let posting = lookup.get(gram);
          if (!posting) lookup.set(gram, posting = []);
          posting.push(id);
        }
      };
      for (const cand of candidates) {
        const { dedupKey, dedupBigrams: grams, sourceId } = cand.feat;
        const itemEpoch = cand.item.start ?? cand.feat.dateMs ?? cand.feat.publishMs ?? null;
        const week = itemEpoch == null ? null : Math.floor(itemEpoch / span);
        const prefix = [...grams].sort((a, b) => counts.get(a) - counts.get(b) || (a < b ? -1 : a > b ? 1 : 0))
          .slice(0, grams.size - Math.ceil(0.75 * grams.size) + 1);
        let match = Infinity;
        if (dedupKey.length >= 6) {
          const checked = new Set();
          const tablesForWeek = week === null ? [allDates] : [undated, buckets.get(week - 1), buckets.get(week), buckets.get(week + 1)];
          for (const table of tablesForWeek) if (table) {
            for (const gram of prefix) for (const id of table.get(gram) ?? []) {
              if (id >= match || checked.has(id)) continue;
              checked.add(id);
              const feat = deduped[id].feat;
              if (feat.sourceId === sourceId) continue;
              const otherEpoch = feat.dateMs ?? feat.publishMs;
              if (itemEpoch != null && otherEpoch != null && Math.abs(itemEpoch - otherEpoch) > span) continue;
              if (jaccardSet(grams, feat.dedupBigrams) >= 0.75) match = id;
            }
          }
        }
        if (match !== Infinity) {
          const kept = deduped[match];
          const label = cand.sourceMeta?.label ?? sourceId;
          if (label && !kept.alsoIn.includes(label)) kept.alsoIn.push(label);
        } else {
          const id = deduped.length;
          deduped.push(cand);
          index(allDates, prefix, id);
          if (week === null) index(undated, prefix, id);
          else {
            let bucket = buckets.get(week);
            if (!bucket) buckets.set(week, bucket = new Map());
            index(bucket, prefix, id);
          }
        }
      }
    }

    // Stage 3: MMR with exact branch-and-bound pruning (identical result to the
    // full scan because `remaining` is sorted by raw score descending).
    // Diversity must never lift a non-student source into the top of an
    // unfiltered feed: Tier 4 keeps its raw-score position and only joins
    // the diversity window when nothing student-facing is left.
    let windowPool = deduped;
    let deferred = [];
    if (wide && !ctx.explicit) {
      windowPool = deduped.filter((c) => c.tier !== 4);
      deferred = deduped.filter((c) => c.tier === 4);
      if (windowPool.length < 8) windowPool = deduped;
    }
    const { selected: order } = selectMmr(windowPool, {
      lambda: 0.78,
      window: Math.min(deduped.length, 60),
      recurPenalty: wide
    });
    const selected = order.map((index) => windowPool[index]);
    if (deferred.length > 0 && windowPool !== deduped) {
      // Deferred items re-enter in raw-score order after the window, merged by
      // score so a strongly relevant Tier 4 notice is still reachable.
      const window = Math.min(selected.length, 60);
      const head = selected.slice(0, window);
      const tail = [...selected.slice(window), ...deferred].sort((a, b) => b.rawScore - a.rawScore);
      selected.length = 0;
      selected.push(...head, ...tail);
    }

    // Guarantee at least 1 exploration item inside top-8 when available and non-past.
    // In the wide catalogue the slot is reserved for fresh, live, student-facing sources.
    if (selected.length >= 6 && state.stats.totalImpressions >= 4) {
      const hasExplorationInTop = selected.slice(0, 8).some((c) => c.channels.includes('exploration'));
      if (!hasExplorationInTop) {
        const eighth = selected[7]?.rawScore ?? 0;
        const expIdx = selected.findIndex((c, idx) => idx >= 8 && c.channels.includes('exploration')
          && !(c.feat.kind === 'event' && c.item.past)
          && (!wide || (!c.isExpired && c.features.freshness >= 0.45 && (c.tier === 1 || c.tier === 2)
            && eighth - c.rawScore <= 0.35)));
        if (expIdx !== -1) {
          const [expItem] = selected.splice(expIdx, 1);
          selected.splice(Math.min(5, selected.length), 0, expItem);
        }
      }
    }

    // Stage 4: Explainable reasons and normalized scores (0..100). The floor
    // keeps a few very negative notices from squeezing everything else together.
    const maxRaw = selected.reduce((m, c) => Math.max(m, c.rawScore), 0.1);
    const minRaw = selected.reduce((m, c) => Math.min(m, c.rawScore), 0);
    const effectiveMin = Math.max(minRaw, -0.45);
    const span = Math.max(0.25, maxRaw - effectiveMin);
    const score = entry => Math.round(clamp(((entry.rawScore - effectiveMin) / span) * 100, 0, 100));

    const results = selected.map((entry) => {
      const normalizedScore = score(entry);
      const reason = buildExplainableReason(entry, agendaInfo, nowMs);
      return {
        ...entry.item,
        reason,
        score: normalizedScore,
        topics: entry.feat.topics.slice(),
        channels: entry.channels,
        alsoIn: entry.alsoIn,
        ...(entry.daysToDeadline != null && entry.daysToDeadline < 0 && { expired: true })
      };
    });
    if (memoKey != null) {
      const observed = rememberRankItems(items);
      if (observed) recentRank = { key: memoKey, input: items, observed, version: stateVersion, results: results.map(copyRankResult) };
    }
    return results;
  }

  /**
   * Visibility shared by recommendations and time / deadline sorting.
   * Only the live `bookmarked` flag of a saved view protects an item, so a
   * dislike or mute after un-bookmarking takes effect immediately.
   */
  function passesVisibility(item, view) {
    if (view.protectSaved && item.bookmarked === true) return true;
    if (view.state.items[item.id]?.disliked && !view.explicitKeywordFilter) return false;
    if (!view.explicitSourceFilter && !view.explicitKeywordFilter && view.mutedSources.has(item.source)) return false;
    return true;
  }

  function filterVisible(items, options = {}) {
    const view = {
      state,
      mutedSources: new Set(state.mutedSources),
      mutedTopics: new Set(state.mutedTopics),
      explicitSourceFilter: options.explicitSourceFilter === true,
      explicitKeywordFilter: options.explicitKeywordFilter === true,
      protectSaved: options.protectSaved === true
    };
    const getSourceMeta = typeof options.getSourceMeta === 'function' ? options.getSourceMeta : () => null;
    const out = [];
    for (const item of items) {
      if (!passesVisibility(item, view)) continue;
      if (!(view.protectSaved && item.bookmarked === true) && !view.explicitSourceFilter && !view.explicitKeywordFilter && view.mutedTopics.size > 0) {
        const feat = cachedFeatures(item, getSourceMeta(item.source), false);
        if (feat.topics.some((tid) => view.mutedTopics.has(tid))) continue;
      }
      out.push(item);
    }
    return out;
  }

  function isVisible(item, options = {}) {
    return filterVisible([item], options).length === 1;
  }

  function buildExplainableReason(entry, agendaInfo, nowMs) {
    const { item, feat, meta, sourceMeta, channels, signalBoosts, isExpired, daysToDeadline, audienceHit, campusHit } = entry;
    const reasons = [];
    const topicNames = feat.topics.length ? feat.topics.slice(0, 2).map(topicLabel) : [];
    if (isExpired) reasons.push('已过截止');
    const matched = audienceHit ? (campusHit ? ['院系/年级', '常驻校区'] : ['院系/年级']) : campusHit ? ['常驻校区'] : [];
    if (matched.length > 0) reasons.push(`匹配${matched.join(' · ')}`);
    if (entry.youthGapReason) reasons.push(entry.youthGapReason);

    if (meta.explicitHits.length > 0) {
      reasons.push(`兴趣匹配：${meta.explicitHits.join('、')}`);
    } else if (meta.shortHits > 0 || meta.longHits > 0) {
      if (topicNames.length) reasons.push(`常看相关：${topicNames.join('、')}`);
    } else if (channels.includes('course_context')) {
      reasons.push('与你的课表方向相关');
    } else if (channels.includes('favorite_source') && sourceMeta?.label) {
      reasons.push(`你常看「${sourceMeta.label}」`);
    } else if (channels.includes('exploration') && sourceMeta?.label && state.stats.totalImpressions >= 4) {
      reasons.push(`为你探索「${sourceMeta.label}」`);
    }

    if (signalBoosts?.registration >= 0.05 && topicNames.length) {
      reasons.push(`已报名相关二课：${topicNames.join('、')}`);
    } else if (signalBoosts?.search >= 0.02 && topicNames.length) {
      reasons.push(`你最近搜索过：${topicNames.join('、')}`);
    }
    if (signalBoosts?.tune >= 0.02 && topicNames.length) {
      reasons.push(`你希望多推：${topicNames.join('、')}`);
    }

    // A notice past its deadline is never presented as urgent.
    // An explicit date always wins: a notice due today is never described only as "important".
    if (!isExpired && daysToDeadline != null && daysToDeadline <= 14) {
      reasons.push(daysToDeadline === 0 ? '今日截止' : daysToDeadline <= 3 ? '近期截止' : '即将截止');
    } else if (!isExpired && entry.features.urgency >= 0.7 && feat.kind !== 'event') {
      reasons.push('近期重要通知');
    }
    if (item.source === 'youth-enrolling') {
      const quota = enrollmentLabel(item);
      reasons.push(quota ? `二课报名中（${quota}）` : '二课报名中');
    } else if (item.requiresRegistration && item.intent === 'activity') {
      reasons.push('需报名');
    }

    if (feat.kind === 'notice') {
      reasons.push('学校通知');
    } else if (feat.kind === 'news') {
      reasons.push('校园新闻');
    } else if (item.past) {
      reasons.push('已结束');
    } else if (item.start != null) {
      reasons.push(item.start > nowMs ? '未开始' : '进行中');
      if (item.secondClassroom) reasons.push('计入二课');
      if (agendaInfo?.overlaps?.(item)) {
        reasons.push('与本机日程冲突');
      } else if (agendaInfo?.covered?.(item)) {
        reasons.push('与本机日程不冲突');
      } else {
        reasons.push('本机日程未完整覆盖该时段，是否冲突待核对');
      }
    } else {
      reasons.push(item.date ? '具体时间待公布' : '时间待公布');
      if (agendaInfo?.hasAgenda) reasons.push('是否冲突待核对');
    }

    if (entry.alsoIn.length > 0) {
      reasons.push(`同步见于：${entry.alsoIn.slice(0, 2).join('、')}`);
    }

    return reasons.join('；');
  }

  function getProfile() {
    const nowMs = now();
    const topTerms = (map, halfLifeMs, limit) => Object.entries(map)
      .map(([term, rec]) => ({
        term,
        weight: Number((rec.weight * decayFactor(nowMs - (rec.updatedAt ?? nowMs), halfLifeMs)).toFixed(3))
      }))
      .filter((x) => x.weight > 0.15)
      .sort((a, b) => b.weight - a.weight)
      .slice(0, limit);

    const topSources = Object.entries(state.sources)
      .map(([source, stat]) => ({
        source,
        ctr: Number(bayesianCtr(stat).toFixed(3)),
        impressions: stat.impressions,
        positive: Number(stat.positive.toFixed(2))
      }))
      .sort((a, b) => b.ctr - a.ctr || b.positive - a.positive)
      .slice(0, 10);

    const topTopics = Object.entries(state.topics)
      .map(([topic, stat]) => ({
        topic,
        label: TOPIC_TAXONOMY[topic]?.label ?? topic,
        affinity: Number(bayesianCtr(stat).toFixed(3)),
        impressions: stat.impressions,
        positive: Number(stat.positive.toFixed(2))
      }))
      .sort((a, b) => b.affinity - a.affinity || b.positive - a.positive)
      .slice(0, 8);

    const dislikedCount = Object.values(state.items).filter((r) => r.disliked).length;
    const searchWeights = currentSearchWeights(nowMs);
    const registrationWeights = currentRegistrationWeights(nowMs);
    const tuneWeights = currentTuneWeights(nowMs);
    const topicEvidence = new Map();
    const touchTopic = (topic, source, extra = {}) => {
      if (!Object.hasOwn(TOPIC_TAXONOMY, topic)) return;
      let entry = topicEvidence.get(topic);
      if (!entry) {
        entry = {
          id: topic,
          label: topicLabel(topic),
          sources: new Set(),
          positive: 0,
          negative: 0,
          impressions: 0,
          searchWeight: 0,
          registered: false,
          tuneWeight: 0
        };
        topicEvidence.set(topic, entry);
      }
      entry.sources.add(source);
      Object.assign(entry, extra);
    };

    for (const [topic, stat] of Object.entries(state.topics)) {
      if (!stat.positive && !stat.negative) continue;
      touchTopic(topic, 'feed_feedback', {
        positive: stat.positive,
        negative: stat.negative,
        impressions: stat.impressions
      });
    }
    for (const [topic, weight] of searchWeights) {
      touchTopic(topic, state.searchTopics[topic]?.source === 'chat' ? 'chat' : 'feed_feedback', { searchWeight: weight });
    }
    for (const [topic] of registrationWeights) {
      touchTopic(topic, 'registered', { registered: true });
    }
    for (const [topic, weight] of tuneWeights) {
      const sources = new Set(state.topicAdjustments
        .filter((rec) => rec.topic === topic)
        .map((rec) => (rec.source === 'desktop' ? 'desktop' : 'chat')));
      for (const source of sources) touchTopic(topic, source, { tuneWeight: weight });
    }

    const topics = [...topicEvidence.values()]
      .map((entry) => ({
        ...entry,
        sources: [...entry.sources],
        sourceLabels: [...entry.sources].map((source) => SIGNAL_SOURCE_LABELS[source] ?? source),
        affinity: Number(bayesianCtr(state.topics[entry.id]).toFixed(3)),
        searchWeight: Number(entry.searchWeight.toFixed(3)),
        tuneWeight: Number(entry.tuneWeight.toFixed(3))
      }))
      .map((entry) => ({
        ...entry,
        score: entry.affinity + entry.searchWeight * 2 + (entry.registered ? 0.5 : 0) + Math.abs(entry.tuneWeight) * 1.5
      }))
      .sort((a, b) => b.score - a.score || a.label.localeCompare(b.label, 'zh-CN'))
      .slice(0, 18);

    return {
      shortTermInterests: topTerms(state.shortTermTerms, SHORT_HALF_LIFE_MS, 12),
      longTermInterests: topTerms(state.longTermTerms, LONG_HALF_LIFE_MS, 15),
      pinnedInterests: [...state.pinnedInterests],
      topics,
      topSources,
      topTopics,
      topicAdjustments: state.topicAdjustments
        .map((rec) => describeAdjustment(rec, nowMs))
        .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)),
      registeredActivities: Object.keys(state.registrations).length,
      mutedSources: [...state.mutedSources],
      mutedTopics: [...state.mutedTopics],
      dislikedCount,
      weights: { ...state.weights },
      stats: { ...state.stats },
      identity: identityView()
    };
  }

  return {
    rank,
    recordFeedback,
    getProfile,
    recordSearch: recordSearchSignal,
    setAccountKey,
    syncRegistrationSnapshot,
    cancelRegistration,
    tuneTopic,
    undoTopicAdjustment,
    version,
    filterVisible,
    isVisible,
    identityAutoEnabled,
    setIdentityPreferences,
    setAccountProfile,
    setBehaviorCampusZones
  };
}
