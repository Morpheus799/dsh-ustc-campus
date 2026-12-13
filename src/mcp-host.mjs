/**
 * Host-side bridge between the Desktop host and the stdio MCP server.
 *
 * It registers one MCP child with the host's MCP manager and exposes a random
 * local named pipe to that child.  The pipe is an explicit operation registry:
 * every request names one known operation and carries a random capability
 * token. There is no generic proxy. Register each supported operation in
 * `createHostHandlers` with its own validation and output boundary.
 *
 * No TCP port is opened.  No student id, session token, credential or raw
 * upstream error text is ever sent over the pipe or to the model.
 */

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DAY, localMidnight, shDate } from './calendar.mjs';
import { safeHttpUrl, sanitizeText } from './public-fetch.mjs';
import { CampusInputError } from './state.mjs';
import { queries } from './planning.mjs';
import { BbError } from './bb.mjs';
import { GradesError } from './grades.mjs';
import { ExamsError } from './exams.mjs';
import { classifyError, classifyResultFault, makeFault, sanitizeFault } from './faults.mjs';
import { libraryPlanLink } from './result-links.mjs';
import {
  ITEM_KINDS,
  MAX_COUNT,
  MAX_HIDDEN,
  MAX_LIST_ENTRIES,
  MAX_LIST_NOTES,
  MAX_TIMETABLE_ENTRIES,
  MAX_UNSCHEDULED,
  RANGE_LIMIT_DAYS,
  campusOperationTimeout,
  SERVER_NAME,
  SOURCE_URL,
  TIMETABLE_WARNING_RE
} from './campus-contract.mjs';
import { clockText, epochValue, exactDate, warningList } from './mcp-normalize.mjs';
import { NOTIFAI_CONTENT_TYPES, officialNoticeUrl, validNoticeId } from './notifai-upstream.mjs';
import { IDENTITY_DEGREE_LEVELS, IDENTITY_FOCUS_STAGES, IDENTITY_ZONES } from './ranking-profile.mjs';

const IPC_MAX_REQUEST_BYTES = 16 * 1024;
const IPC_CONNECTION_TIMEOUT_MS = 5_000;
const EDIT_ACTIONS = new Set(['create', 'update', 'remove', 'restore']);
const FEED_FEEDBACK_ACTIONS = new Set([
  'like', 'dislike', 'open', 'impression',
  'mute_source', 'unmute_source', 'mute_topic', 'unmute_topic', 'profile'
]);
const EDIT_KEYS = [
  'action',
  'id',
  'kind',
  'title',
  'date',
  'startTime',
  'endTime',
  'location',
  'notes',
  'done'
];

const STATUS_MESSAGES = Object.freeze({
  ok: '教务课表状态可用；本工具只报告状态，不返回课表内容。',
  pending: '请在打开的独立浏览器窗口完成统一身份认证。',
  'not-configured': '尚未配置教务课表连接。',
  'signed-out': '教务登录已失效，需要本人重新授权。',
  unavailable: '暂时无法读取教务课表状态。',
  error: '教务课表状态读取失败。'
});

const STATUS_ALIASES = new Map([
  ['ok', 'ok'],
  ['ready', 'ok'],
  ['connected', 'ok'],
  ['signed-in', 'ok'],
  ['signed_in', 'ok'],
  ['logged-in', 'ok'],
  ['logged_in', 'ok'],
  ['active', 'ok'],
  ['pending', 'pending'],
  ['verifying', 'pending'],
  ['not-configured', 'not-configured'],
  ['not_configured', 'not-configured'],
  ['unconfigured', 'not-configured'],
  ['missing', 'not-configured'],
  ['signed-out', 'signed-out'],
  ['signed_out', 'signed-out'],
  ['logged-out', 'signed-out'],
  ['logged_out', 'signed-out'],
  ['unauthenticated', 'signed-out'],
  ['expired', 'signed-out'],
  ['unauthorized', 'signed-out'],
  ['unavailable', 'unavailable'],
  ['unknown', 'unavailable'],
  ['offline', 'unavailable'],
  ['network-error', 'unavailable'],
  ['network_error', 'unavailable'],
  ['error', 'error'],
  ['failed', 'error'],
  ['invalid', 'error']
]);

const TIMETABLE_STATES = new Map([
  ['ok', 'ok'],
  ['connected', 'ok'],
  ['pending', 'pending'],
  ['signed-out', 'signed-out'],
  ['signed_out', 'signed-out'],
  ['expired', 'signed-out'],
  ['not-configured', 'not-configured'],
  ['not_configured', 'not-configured'],
  ['unavailable', 'unavailable'],
  ['unknown', 'unavailable'],
  ['closed', 'unavailable'],
  ['error', 'error'],
  ['failed', 'error']
]);
/** The body of one cached notice is fetched on demand within a bounded wait. */
const NOTIFAI_DETAIL_TIMEOUT_MS = 8_000;
/** Most matched sources described in one response. */
const NOTIFAI_MAX_MATCHED_SOURCES = 15;
/** NotifAI's public category keys, shared by the pipe boundary and the MCP schema. */
export const NOTIFAI_CATEGORIES = Object.freeze([
  'course_selection', 'exam', 'scholarship', 'academic_lecture', 'campus_event', 'enrollment',
  'course_info', 'graduation', 'internship_job', 'library', 'admin', 'research', 'competition',
  'abroad', 'party', 'logistics', 'other'
]);
/** Any well-formed upstream key is valid: upstream may add categories the store already accepts. */
const NOTIFAI_CATEGORY_KEY = /^[a-z0-9_]{1,80}$/;
/** Longest body excerpt (code points) the model may receive for one notice. */
const NOTIFAI_DETAIL_LIMIT = 4_000;
/** Bounded wait on a shared cold-start sync so one tool call cannot hang. */
const NOTIFAI_COLD_START_TIMEOUT_MS = 20_000;
const NOTIFAI_MAX_ATTACHMENTS = 20;

/** Cut text to at most `max` Unicode code points without splitting a pair. */
function clipCodePoints(raw, max) {
  if (typeof raw !== 'string' || raw.length <= max) return typeof raw === 'string' ? raw : '';
  const chars = [...raw];
  return chars.length <= max ? raw : chars.slice(0, max).join('');
}

/**
 * Project a stored notice onto the public fields the model may see.  Favorites,
 * todo links and crawl bookkeeping stay in the host; nothing here can throw
 * on a malformed record, which is simply dropped.
 */
export function notifaiPublicItem(raw, { detail = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !validNoticeId(raw.id)) return null;
  const title = sanitizeText(raw.title, 300);
  if (!title) return null;
  const item = {
    id: raw.id,
    title,
    sourceId: sanitizeText(raw.sourceId, 80),
    source: sanitizeText(raw.source, 80),
    sourceGroup: ['校级部门', '二级学院', '其他'].includes(raw.sourceGroup) ? raw.sourceGroup : '其他',
    categories: Array.isArray(raw.categories)
      ? [...new Set(raw.categories.filter((key) => typeof key === 'string' && NOTIFAI_CATEGORY_KEY.test(key)))].slice(0, 8)
      : [],
    contentType: NOTIFAI_CONTENT_TYPES.has(raw.contentType) ? raw.contentType : null,
    publishDate: exactDate(raw.publishDate),
    deadline: exactDate(raw.deadline),
    aiSummary: sanitizeText(raw.aiSummary, 600),
    targetAudience: sanitizeText(raw.targetAudience, 300),
    originUrl: officialNoticeUrl(raw.originUrl),
    attachments: Array.isArray(raw.attachments)
      ? raw.attachments.slice(0, NOTIFAI_MAX_ATTACHMENTS)
        .map((entry) => {
          const url = officialNoticeUrl(entry?.url) ?? safeHttpUrl(entry?.url);
          const name = sanitizeText(entry?.name, 200);
          return url && name && !isLocalUrl(url) ? { name, url } : null;
        })
        .filter(Boolean)
      : [],
    contentLoaded: raw.contentLoaded === true,
    upstreamMissing: raw.upstreamMissing === true,
    ...(Number.isFinite(raw.score) ? { score: raw.score } : {}),
    ...(typeof raw.reason === 'string' && raw.reason ? { reason: sanitizeText(raw.reason, 200) } : {}),
    ...(Array.isArray(raw.topics) && raw.topics.length
      ? { topics: raw.topics.slice(0, 16).map((topic) => sanitizeText(topic, 64)).filter(Boolean) }
      : {})
  };
  if (detail) {
    item.cleanContent = clipCodePoints(raw.cleanContent, NOTIFAI_DETAIL_LIMIT);
    item.contentTruncated = typeof raw.cleanContent === 'string' && [...raw.cleanContent].length > NOTIFAI_DETAIL_LIMIT;
  }
  return item;
}

/** Attachment hosts are re-checked here: the pipe never carries a private-network link. */
function isLocalUrl(href) {
  const host = new URL(href).hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return !host.includes('.') || host === 'localhost' || /\.(?:localhost|local|internal|lan|home|arpa)$/.test(host)
    || host.split('.').every((part) => /^\d{1,3}$/.test(part))
    || /^[0-9a-f:]+$/i.test(host) && host.includes(':');
}

function notifaiSyncStatus(raw) {
  const status = raw && typeof raw === 'object' ? raw : {};
  const state = ['idle', 'syncing', 'ok', 'degraded', 'error'].includes(status.state) ? status.state : 'idle';
  const count = (value) => (Number.isSafeInteger(value) && value >= 0 && value <= MAX_COUNT ? value : 0);
  const failed = state === 'degraded' || state === 'error';
  return {
    state,
    lastSyncAt: Number.isSafeInteger(status.lastSyncAt) && status.lastSyncAt > 0 ? status.lastSyncAt : null,
    lastUpstreamCrawlAt: typeof status.lastUpstreamCrawlAt === 'string' && status.lastUpstreamCrawlAt.length <= 40
      ? sanitizeText(status.lastUpstreamCrawlAt, 40) || null
      : null,
    cachedCount: count(status.cachedCount),
    upcomingDeadlines7d: count(status.upcomingDeadlines7d),
    retentionDays: count(status.retentionDays),
    // A fixed sentence: the upstream's own error text never crosses the pipe.
    upstreamError: failed ? 'NotifAI 暂时无法同步，以下内容来自本机缓存。' : null
  };
}
const PLUGIN_ROOT = dirname(fileURLToPath(import.meta.url));
const SERVER_SCRIPT = join(PLUGIN_ROOT, 'mcp.mjs');

/** A validation failure whose short Chinese message is safe to relay. */
function publicError(message) {
  const error = new Error(message);
  error.publicMessage = message;
  return error;
}
/**
 * `notifai-search` / `notifai-detail` read the host's single local cache.
 * They never crawl upstream on the model's behalf: a cold cache waits once
 * (bounded, shared across concurrent calls) on the store's own sync and then
 * reports whatever is cached, so an unreachable upstream still leaves the
 * tool usable.  Only the body of a notice already in the local cache is
 * fetched on demand, again within a bounded wait.
 */
function notifaiHandlers(service) {
  let coldStart = null;
  const wake = () => {
    if (!coldStart) {
      coldStart = Promise.resolve()
        .then(() => withTimeout(Promise.resolve(service.sync({})), NOTIFAI_COLD_START_TIMEOUT_MS))
        .then(
          () => undefined,
          () => undefined
        )
        .finally(() => {
          coldStart = null;
        });
    }
    return coldStart;
  };
  // A store that still reports idle after a sync (for example one whose sync
  // failed before recording progress) must not be restarted on every call.
  let coldStartAttempted = false;
  const warmUp = () => {
    if (coldStart) return coldStart;
    if (coldStartAttempted) return;
    const status = service.status();
    if (status?.state !== 'idle' || (status.lastSyncAt ?? 0) > 0 || status.cachedCount > 0) return;
    coldStartAttempted = true;
    return wake();
  };

  return {
    'notifai-search': async (args = {}) => {
      await warmUp();
      const offset = Number.isSafeInteger(args.offset) && args.offset >= 0 && args.offset <= 20_000 ? args.offset : 0;
      const text = (value, max) => (typeof value === 'string' && value.length <= max ? value : undefined);
      const deadlineDays = Number.isSafeInteger(args.deadlineDays) && args.deadlineDays >= 1 && args.deadlineDays <= 90
        ? args.deadlineDays
        : 30;
      // An explicit sort wins; only a deadlines-only query without one falls back to deadline order.
      const sort = args.sort === 'deadline' || args.sort === 'time' ? args.sort
        : args.onlyDeadlines === true ? 'deadline' : 'recommended';
      // Search words stay on this machine: the store records them only in the local profile.
      const result = await service.list({
        ...(args.onlyDeadlines === true ? { view: 'deadlines' } : {}),
        sort,
        keyword: text(args.keyword, 200),
        source: text(args.source, 150),
        category: text(args.category, 80),
        contentType: NOTIFAI_CONTENT_TYPES.has(args.contentType) ? args.contentType : undefined,
        interests: Array.isArray(args.interests) ? args.interests.filter((entry) => typeof entry === 'string' && entry.length <= 64).slice(0, 12) : undefined,
        pageSize: Number.isSafeInteger(args.pageSize) && args.pageSize >= 1 && args.pageSize <= 50 ? args.pageSize : 20,
        recordSearch: typeof args.keyword === 'string' && args.keyword.trim() !== ''
      }, { offset, deadlineDays, searchChannel: 'chat', publicOnly: true });
      if (!result || !Array.isArray(result.items)) {
        return {
          items: [],
          total: 0,
          sync: notifaiSyncStatus(result?.sync),
          ...(result?.fault ? { fault: sanitizeFault(result.fault) } : {})
        };
      }
      return {
        items: result.items.map((item) => notifaiPublicItem(item)).filter(Boolean),
        total: Number.isSafeInteger(result.total) && result.total >= 0 ? result.total : 0,
        sync: notifaiSyncStatus(result.sync),
        sources: matchedSources(result.sources, result.items),
        categories: Array.isArray(result.categories)
          ? result.categories.filter((entry) => typeof entry?.key === 'string' && NOTIFAI_CATEGORY_KEY.test(entry.key)).map((entry) => ({
            key: entry.key,
            name: sanitizeText(entry.name, 80),
            description: sanitizeText(entry.description, 200),
            count: Number.isSafeInteger(entry?.count) && entry.count >= 0 ? entry.count : 0
          }))
          : [],
        ...(result.fault ? { fault: sanitizeFault(result.fault) } : {})
      };
    },
    'notifai-detail': async (args = {}) => {
      // Only a notice already in the local cache is read; an absent one is
      // reported, never looked up upstream.
      let cached;
      try {
        cached = service.cachedDetail({ id: args.id });
      } catch {
        return { item: null };
      }
      const item = notifaiPublicItem(cached, { detail: true });
      if (!item) return { item: null };
      if (item.contentLoaded) return { item };
      if (item.upstreamMissing) return { item, bodyStatus: 'not_downloaded' };
      if (typeof service.detail !== 'function') return { item, bodyStatus: 'not_downloaded' };
      try {
        const fetched = await withTimeout(
          Promise.resolve().then(() => service.detail({ id: args.id })),
          NOTIFAI_DETAIL_TIMEOUT_MS
        );
        const fresh = notifaiPublicItem(fetched?.item ?? fetched, { detail: true });
        if (fresh?.contentLoaded) return { item: fresh };
        if (fetched?.fault) {
          return {
            item: fresh ?? item,
            bodyStatus: 'not_downloaded',
            fault: sanitizeFault(fetched.fault)
          };
        }
        if (fresh?.upstreamMissing) return { item: fresh, bodyStatus: 'not_downloaded' };
      } catch (error) {
        return {
          item,
          bodyStatus: 'not_downloaded',
          fault: classifyError(error, 'upstream')
        };
      }
      return { item, bodyStatus: 'not_downloaded' };
    }
  };
}

/** Describe only the sources the returned page came from, at most 15. */
function matchedSources(sources, items) {
  const sourceId = (item) => sanitizeText(item?.sourceId, 80);
  const known = new Map((Array.isArray(sources) ? sources : []).map((entry) => [sanitizeText(entry?.id, 80), entry]));
  const matched = new Map();
  for (const item of items) {
    const id = sourceId(item);
    if (id) matched.set(id, (matched.get(id) ?? 0) + 1);
  }
  return [...matched].map(([id, hits]) => {
    const entry = known.get(id);
    return {
      id,
      name: sanitizeText(entry?.name, 80) || sanitizeText(items.find((item) => sourceId(item) === id)?.source, 80) || id,
      group: ['校级部门', '二级学院', '其他'].includes(entry?.group) ? entry.group : '其他',
      count: Number.isSafeInteger(entry?.count) && entry.count >= 0 ? entry.count : hits
    };
  }).slice(0, NOTIFAI_MAX_MATCHED_SOURCES);
}

/**
 * Legacy keys of the recommender profile; the projection fails closed, so a
 * key added later reaches the model only after it is listed here.
 */
const PROFILE_KEYS = Object.freeze([
  'shortTermInterests', 'longTermInterests', 'pinnedInterests', 'topics', 'topSources', 'topTopics',
  'topicAdjustments', 'registeredActivities', 'mutedSources', 'mutedTopics', 'dislikedCount', 'weights', 'stats'
]);
const PROFILE_IDENTITY_FLAGS = Object.freeze(['autoEnabled', 'youthGapBoostEnabled']);
/**
 * Mirrors the recommender's own label guard (`PII_LABEL_RE` in
 * `ranking-profile.mjs`) so the pipe agrees with what the store accepts.
 */
const IDENTITY_PII_LABEL = /@|\d{6,}|身份证|证件号|手机|电话|邮箱|学号|姓名|^P[AB]\d+/i;
/** Coarse labels must read as names: letters (any script) and separators only. */
const IDENTITY_NAME = /^[\p{Script=Han}\p{L}\s'’·&（）()\-、/]+$/u;

/** A coarse college or major label, or '' when it carries an id-like token or is not a name. */
function identityLabel(value) {
  const text = typeof value === 'string' ? sanitizeText(value, 60) : '';
  return text && IDENTITY_NAME.test(text) && !IDENTITY_PII_LABEL.test(text) ? text : '';
}

/** Deduplicated, bounded labels from a list. */
function identityLabels(values, cap) {
  const out = [];
  for (const value of Array.isArray(values) ? values : []) {
    const label = identityLabel(value);
    if (label && !out.includes(label)) out.push(label);
    if (out.length >= cap) break;
  }
  return out;
}

/** The five youth-education modules under their full display labels. */
const YOUTH_MODULE_LABELS = Object.freeze({ 德: '德育', 智: '智育', 体: '体育', 美: '美育', 劳: '劳育',
  德育: '德育', 智育: '智育', 体育: '体育', 美育: '美育', 劳育: '劳育' });

/** Accept either the short or the full spelling and always expose the full display label. */
function youthGapLabels(values) {
  const out = [];
  for (const value of Array.isArray(values) ? values : []) {
    const label = typeof value === 'string' && Object.hasOwn(YOUTH_MODULE_LABELS, value) ? YOUTH_MODULE_LABELS[value] : null;
    if (label && !out.includes(label)) out.push(label);
  }
  return out;
}

/** Keep only the listed enumerations, deduplicated and bounded. */
function identityEnums(values, allowed, cap) {
  const out = [];
  for (const value of Array.isArray(values) ? values : []) {
    if (allowed.includes(value) && !out.includes(value)) out.push(value);
    if (out.length >= cap) break;
  }
  return out;
}

/**
 * Project the recommender profile for the pipe.  Only the legacy keys pass,
 * and only `identity.effective` plus its two enable flags survive the
 * identity: `auto` and `manual` stay in the host.  `sourceLabels` is narrowed
 * to the sources this profile names, so the full source map is never sent.
 */
function mcpFeedProfile(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const output = {};
  for (const key of PROFILE_KEYS) if (raw[key] !== undefined) output[key] = raw[key];
  const identity = raw.identity;
  const effective = identity?.effective;
  if (effective && typeof effective === 'object') {
    const projected = {};
    for (const key of PROFILE_IDENTITY_FLAGS) projected[key] = identity[key] === true;
    projected.effective = {
      degreeLevel: IDENTITY_DEGREE_LEVELS.includes(effective.degreeLevel) ? effective.degreeLevel : null,
      gradeYear: Number.isSafeInteger(effective.gradeYear) && effective.gradeYear >= 1900 && effective.gradeYear <= 2200 ? effective.gradeYear : null,
      colleges: identityLabels(effective.colleges, 6),
      major: identityLabel(effective.major) || null,
      hasMinor: effective.hasMinor === true,
      campusZones: identityEnums(effective.campusZones, IDENTITY_ZONES, 2),
      focusStages: identityEnums(effective.focusStages, IDENTITY_FOCUS_STAGES, 6),
      youthGapModules: youthGapLabels(effective.youthGapModules)
    };
    output.identity = projected;
  }
  const labels = raw.sourceLabels;
  if (labels && typeof labels === 'object' && !Array.isArray(labels)) {
    const used = new Set();
    for (const entry of Array.isArray(raw.topSources) ? raw.topSources : []) {
      if (typeof entry?.source === 'string') used.add(entry.source);
    }
    for (const source of Array.isArray(raw.mutedSources) ? raw.mutedSources : []) {
      if (typeof source === 'string') used.add(source);
    }
    const sourceLabels = {};
    for (const key of used) {
      const name = typeof labels[key] === 'string' ? sanitizeText(labels[key], 80) : '';
      if (name) sourceLabels[key] = name;
    }
    // Never emit an empty map: it would only cost the model tokens.
    if (Object.keys(sourceLabels).length) output.sourceLabels = sourceLabels;
  }
  return output;
}

/**
 * Reduce any school summary to the four safe keys the model may see.  Course
 * titles, teachers, rooms, credentials and upstream error text are discarded.
 */
export function normalizeSchoolStatus(raw) {
  let status = null;
  if (raw && typeof raw === 'object') {
    const named = typeof raw.state === 'string'
      ? raw.state.trim().toLowerCase()
      : typeof raw.status === 'string'
        ? raw.status.trim().toLowerCase()
        : '';
    status = STATUS_ALIASES.get(named) ?? null;
    if (!status) {
      if (raw.configured === false || raw.hasAccount === false) status = 'not-configured';
      else if (raw.authenticated === false || raw.signedIn === false || raw.loggedIn === false) status = 'signed-out';
      else if (raw.connected === false || raw.available === false) status = 'unavailable';
      else status = 'unavailable';
    }
  } else {
    status = 'unavailable';
  }

  const candidate = raw && typeof raw === 'object'
    ? raw.count ?? raw.courseCount ?? raw.coursesCount ?? raw.classCount
    : null;
  const count = status === 'ok' && Number.isSafeInteger(candidate) && candidate >= 0 && candidate <= MAX_COUNT
    ? candidate
    : null;
  const rawFault = raw && typeof raw === 'object' ? sanitizeFault(raw.fault) : null;
  const fault = rawFault ?? (status === 'error' ? makeFault('internal', 'school_status_error') : null);
  const rawMsg = raw && typeof raw === 'object' && typeof raw.message === 'string'
    ? sanitizeText(raw.message, 200)
    : '';
  const message = (status === 'unavailable' || status === 'error') && rawMsg
    ? rawMsg
    : STATUS_MESSAGES[status];

  return { status, count, source: SOURCE_URL, message, ...(fault ? { fault } : {}) };
}

function tokenMatches(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string' || !expected) return false;
  const left = Buffer.from(expected, 'utf8');
  const right = Buffer.from(actual, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = publicError('请求超时，请稍后重试。');
      error.code = 'IPC_TIMEOUT';
      reject(error);
    }, ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function boundedRange(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw publicError('日期区间格式无效');
  }
  const from = exactDate(raw.from);
  const through = exactDate(raw.through);
  if (!from || !through) throw publicError('日期须为有效的 YYYY-MM-DD');
  const start = localMidnight(from);
  const end = localMidnight(through);
  if (end < start) throw publicError('结束日期不能早于开始日期');
  if (end - start >= RANGE_LIMIT_DAYS * DAY) throw publicError('请选择不超过 31 天的日期区间');
  return { from, through };
}

function minutesOf(clock) {
  const [hour, minute] = clock.split(':').map(Number);
  return hour * 60 + minute;
}

function knownKind(raw) {
  return typeof raw === 'string' && ITEM_KINDS.has(raw) ? raw : 'event';
}

function sourceText(raw, fallback = '本地') {
  const text = sanitizeText(raw, 160);
  if (text && !/^https?:\/\//i.test(text)) return text;
  return fallback;
}

/** Whitelist one official timetable row. Internal ids and units are dropped. */
function timetableEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = sanitizeText(raw.title, 200);
  const date = exactDate(raw.date);
  if (!title || !date) return null;

  const startTime = clockText(raw.startTime ?? (typeof raw.start === 'string' ? raw.start : null));
  const endTime = clockText(raw.endTime ?? (typeof raw.end === 'string' ? raw.end : null));
  let start = Number.isFinite(raw.start) ? epochValue(raw.start) : null;
  let end = Number.isFinite(raw.end) ? epochValue(raw.end) : null;
  const midnight = localMidnight(date);
  if (start == null && startTime) start = midnight + minutesOf(startTime) * 60_000;
  if (end == null && endTime) end = midnight + minutesOf(endTime) * 60_000;
  if (start != null && end != null && end < start) end = start;

  const composite = [raw.campus, raw.building, raw.room]
    .map((value) => sanitizeText(value, 120))
    .filter(Boolean)
    .join(' ');
  const location = sanitizeText(raw.location, 200) || sanitizeText(composite, 200);
  const allDay = raw.allDay === true || startTime == null;
  const time = startTime ? (endTime ? `${startTime}–${endTime}` : startTime) : null;

  return {
    title,
    date,
    startTime,
    endTime,
    time,
    start,
    end,
    allDay,
    location,
    kind: raw.kind === 'exam' ? 'exam' : 'course',
    source: '学校教务'
  };
}

/** Normalize the official agenda view before it crosses the pipe. */
export function normalizeSchoolTimetable(raw, from, through) {
  const range = { from, through };
  const state = TIMETABLE_STATES.get(
    raw && typeof raw === 'object' ? String(raw.state ?? '').trim().toLowerCase() : ''
  ) ?? 'unavailable';
  const rawFault = raw && typeof raw === 'object' ? sanitizeFault(raw.fault) : null;
  const fault = rawFault ?? (state === 'error' ? makeFault('upstream', 'timetable_error') : null);
  const base = {
    state,
    ...range,
    timezone: 'Asia/Shanghai',
    source: SOURCE_URL,
    complete: false,
    entries: [],
    truncated: false,
    warnings: [],
    ...(fault ? { fault } : {})
  };
  if (state !== 'ok' || !raw || typeof raw !== 'object') return base;

  const source = Array.isArray(raw.entries) ? raw.entries : [];
  const entries = [];
  for (const item of source.slice(0, MAX_TIMETABLE_ENTRIES)) {
    const entry = timetableEntry(item);
    if (entry) entries.push(entry);
  }
  entries.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    return (a.start ?? 0) - (b.start ?? 0);
  });
  return {
    ...base,
    complete: raw.complete === true,
    entries,
    truncated: raw.truncated === true || source.length > entries.length,
    warnings: warningList(raw.warnings, (text) => TIMETABLE_WARNING_RE.test(text))
  };
}

function emptyTimetable(from, through, state, fault = null) {
  return normalizeSchoolTimetable({ state, ...(fault ? { fault } : {}) }, from, through);
}

function calendarEntry(raw, from, through) {
  if (!raw || typeof raw !== 'object' || raw.school === true) return null;
  const id = sanitizeText(raw.id, 200);
  if (!id) return null;
  const start = epochValue(raw.start);
  const end = epochValue(raw.end) ?? start;
  const date = exactDate(raw.date) ?? (start != null ? shDate(start) : null);
  if (!date || date < from || date > through) return null;
  const time = sanitizeText(raw.time, 24) || null;
  const entry = {
    id,
    kind: knownKind(raw.kind),
    title: sanitizeText(raw.title, 200),
    date,
    start,
    end,
    time,
    allDay: raw.allDay === true,
    location: sanitizeText(raw.location, 200),
    notes: sanitizeText(raw.notes, MAX_LIST_NOTES),
    source: sourceText(raw.source, '本地日程')
  };
  if (typeof raw.done === 'boolean') entry.done = raw.done;
  if (raw.personal === true) entry.personal = true;
  if (raw.saved === true) entry.saved = true;
  return entry;
}

function itemSummary(raw, notesLimit = 2_000) {
  if (!raw || typeof raw !== 'object') return null;
  const id = sanitizeText(raw.id, 200);
  const title = sanitizeText(raw.title, 200);
  if (!id || !title) return null;
  const item = {
    id,
    kind: knownKind(raw.kind),
    title,
    date: exactDate(raw.date),
    startTime: clockText(raw.startTime),
    endTime: clockText(raw.endTime),
    location: sanitizeText(raw.location, 200),
    notes: sanitizeText(raw.notes, notesLimit),
    done: raw.done === true,
    source: sourceText(raw.source, '本地日程')
  };
  return item;
}

function hiddenSummary(raw) {
  if (!raw || typeof raw !== 'object' || raw.school === true) return null;
  const id = sanitizeText(raw.id, 200);
  if (!id) return null;
  const start = epochValue(raw.start);
  return {
    id,
    kind: knownKind(raw.kind),
    title: sanitizeText(raw.title, 200),
    date: exactDate(raw.date),
    start,
    end: epochValue(raw.end) ?? start,
    allDay: raw.allDay === true,
    hiddenAt: epochValue(raw.hiddenAt),
    restorable: true
  };
}

function importedSummary(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = sanitizeText(raw.id, 200);
  if (!id) return null;
  return {
    id,
    label: sanitizeText(raw.label, 160),
    kind: raw.kind === 'exam' ? 'exam' : 'course',
    demo: raw.demo === true,
    truncated: raw.truncated === true,
    warnings: warningList(raw.warnings)
  };
}

function unavailableCalendar(raw) {
  const range = {
    from: exactDate(raw?.from) ?? null,
    through: exactDate(raw?.through) ?? null
  };
  return {
    state: 'unavailable',
    ...range,
    timezone: 'Asia/Shanghai',
    entries: [],
    unscheduled: [],
    hidden: [],
    imported: [],
    truncated: false,
    warnings: []
  };
}

function calendarList(campus, raw) {
  const { from, through } = boundedRange(raw);
  const keyword = typeof raw.keyword === 'string' ? raw.keyword.trim().slice(0, 120) : '';
  const agenda = campus.agenda({ from, through, includeDemo: raw.includeDemo === true });
  const found = campus.findItems({ keyword });
  const needle = keyword.toLowerCase();
  const matches = (item) => {
    if (!needle) return true;
    return `${item.title ?? ''} ${item.location ?? ''} ${item.notes ?? ''} ${item.date ?? ''} ${item.source ?? ''}`
      .toLowerCase()
      .includes(needle);
  };

  const sourceEntries = Array.isArray(agenda.entries) ? agenda.entries : [];
  const entries = [];
  for (const item of sourceEntries) {
    if (item?.school === true || !matches(item)) continue;
    const entry = calendarEntry(item, from, through);
    if (entry) entries.push(entry);
    if (entries.length >= MAX_LIST_ENTRIES) break;
  }

  const unscheduled = [];
  for (const item of Array.isArray(found.items) ? found.items : []) {
    if (item?.date || item?.kind === 'event') continue;
    const summary = itemSummary(item, MAX_LIST_NOTES);
    if (summary) unscheduled.push(summary);
    if (unscheduled.length >= MAX_UNSCHEDULED) break;
  }

  const hidden = [];
  for (const item of Array.isArray(found.hidden) ? found.hidden : []) {
    if (item?.school === true) continue;
    const summary = hiddenSummary(item);
    if (summary) hidden.push(summary);
    if (hidden.length >= MAX_HIDDEN) break;
  }

  const imported = (Array.isArray(agenda.imported) ? agenda.imported : [])
    .slice(0, 20)
    .map(importedSummary)
    .filter(Boolean);

  const warnings = warningList([...(agenda.warnings ?? []), ...(found.warnings ?? [])]);
  return {
    state: 'ok',
    from,
    through,
    timezone: 'Asia/Shanghai',
    entries,
    unscheduled,
    hidden,
    imported,
    truncated:
      agenda.truncated === true ||
      sourceEntries.filter((item) => item?.school !== true && matches(item)).length > entries.length,
    warnings
  };
}

function calendarEdit(campus, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw publicError('日程操作格式无效');
  }
  if (!EDIT_ACTIONS.has(raw.action)) {
    throw publicError('操作须为 create、update、remove 或 restore');
  }
  // Copy only the known local item fields. School rows are never passed in:
  // `mutateItem` is called without a trusted school-row source, so this tool
  // cannot hide or restore owner-only school timetable rows.
  const data = {};
  for (const key of EDIT_KEYS) {
    if (raw[key] !== undefined) data[key] = raw[key];
  }

  let result;
  try {
    result = campus.mutateItem(data);
  } catch (error) {
    if (error instanceof CampusInputError || error?.name === 'CampusInputError') {
      throw publicError(error.message);
    }
    throw publicError('本地日程操作失败，未做任何修改');
  }
  if (!result || typeof result !== 'object') throw publicError('本地日程操作未返回结果');

  const output = { status: sanitizeText(result.status, 40) || 'ok' };
  if (result.id !== undefined) output.id = sanitizeText(result.id, 200);
  const date = exactDate(result.date);
  if (date) output.date = date;
  const item = itemSummary(result.item);
  if (item) output.item = item;
  const hidden = hiddenSummary(result.hidden);
  if (hidden) output.hidden = hidden;
  if (result.restorable === true) output.restorable = true;
  if (result.imported === true) output.imported = true;
  const note = sanitizeText(result.note, 200);
  if (note) output.note = note;
  return output;
}

async function schoolTimetable(ctx, raw) {
  const { from, through } = boundedRange(raw);
  const school = ctx?.ustcSchool;
  if (!school || typeof school.agenda !== 'function') {
    return emptyTimetable(from, through, 'not-configured');
  }

  let status;
  try {
    status = school.status?.();
  } catch {
    return emptyTimetable(from, through, 'error', classifyError(error));
  }
  const state = status?.state;
  if (state === 'pending') return emptyTimetable(from, through, 'pending');
  if (state && state !== 'connected') {
    let enabled = false;
    try {
      enabled = (await school.credentialStatus?.())?.enabled === true;
    } catch {
      enabled = false;
    }
    if (!enabled) {
      const mapped = ['expired', 'signed_out', 'signed-out'].includes(state) ? 'signed-out' : 'unavailable';
      return emptyTimetable(from, through, mapped, status.fault);
    }
  }

  try {
    return normalizeSchoolTimetable(await school.agenda({ from, through }), from, through);
  } catch (error) {
    return emptyTimetable(from, through, 'error', classifyError(error, 'upstream'));
  }
}

function unavailableEdit() {
  throw publicError('本地日历暂时不可用');
}

/**
 * The explicit operation registry exposed to the MCP child.  Add future
 * authorized operations here only, each with bounded input and a known-field
 * output. There is deliberately no catch-all operation.
 */
/** Only Blackboard's own pages may be named as an assignment's review link. */
const BB_REVIEW_URL = /^https:\/\/(?:www\.)?bb\.ustc\.edu\.cn\//;
/** The only outcomes a direct submission may report; anything else is an unknown outcome. */
const BB_SUBMIT_STATES = new Set(['submitted', 'uncertain', 'stopped_before_write']);

/**
 * The assignment a Blackboard result may name.  Attachment paths, file details,
 * comments and receipts stay in the host whatever the service returned.
 */
function bbAssignment(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const courseId = sanitizeText(raw.courseId, 64);
  const contentId = sanitizeText(raw.contentId, 64);
  if (!courseId || !contentId) return null;
  const reviewUrl = sanitizeText(raw.reviewUrl, 300);
  return {
    courseId,
    contentId,
    title: sanitizeText(raw.title, 300),
    reviewUrl: BB_REVIEW_URL.test(reviewUrl) ? reviewUrl : null
  };
}
export function libraryFeedback(result) {
  const { plan, digest: _digest, ...output } = result;
  if(plan) {
    const {participants: _participants, ...summary}=plan;
    output.plan=summary;
  }
  if(result.state==='ready') output.review=libraryPlanLink(result.planId);
  if(result.state==='uncertain') output.message='预约状态暂未核实，请先查询本人预约记录。';
  return output;
}

const LOGIN_REQUIRED_MSG = '该功能需要登录学校账号，请在左侧「校园」页右上角登录后再试。';
const BB_ACCESS_STATES = Object.freeze({
  SCHOOL_LOGIN_PENDING: 'school_login_pending', SCHOOL_MFA_REQUIRED: 'school_mfa_required',
  BB_LOGIN_PENDING: 'bb_login_pending', BB_MFA_REQUIRED: 'bb_mfa_required', BB_SESSION_EXPIRED: 'bb_session_expired'
});
function isBbAuthError(error) {
  if (!error) return false;
  const code = String(error.code ?? '').toLowerCase();
  return code === 'context' || code === 'authentication_required' || code === 'not_connected' || code === 'school_not_connected'
    || /未提供.*会话|尚未连接.*会话|未连接.*会话|请先登录|登录已失效/.test(String(error.message ?? ''));
}
async function wrapBbCall(fn) {
  try {
    return await fn();
  } catch (error) {
    if (Object.hasOwn(BB_ACCESS_STATES, error?.code)) {
      return { state: BB_ACCESS_STATES[error.code], message: sanitizeText(error.message, 300) };
    }
    if (isBbAuthError(error)) {
      return { state: 'not_connected', message: LOGIN_REQUIRED_MSG };
    }
    throw error;
  }
}

export function createHostHandlers(ctx) {
  const handlers = {
    'school-status': () => (
      typeof ctx?.ustcSchool?.summary === 'function' ? ctx.ustcSchool.summary() : null
    ),
    'school-timetable': (args) => schoolTimetable(ctx, args)
  };
  handlers['calendar-list'] = (args) => (
    ctx?.ustcCampus ? calendarList(ctx.ustcCampus, args) : unavailableCalendar(args)
  );
  handlers['calendar-edit'] = (args) => (
    ctx?.ustcCampus ? calendarEdit(ctx.ustcCampus, args) : unavailableEdit()
  );
  if (typeof ctx?.ustcCampus?.plan === 'function') {
    for (const name of Object.keys(queries)) handlers[name] = args => {
      if (queries[name][1].from) boundedRange(args);
      return ctx.ustcCampus.plan(name,args);
    };
  }
  if (ctx?.ustcBb) {
    const bb=ctx.ustcBb;
    handlers['bb-courses']=({keyword='',term=''})=>wrapBbCall(()=>bb.listCourses({keyword,term}));
    handlers['bb-assignments']=({courseId,checkStatus=false})=>wrapBbCall(()=>bb.listAssignments({courseId,checkStatus:checkStatus===true}));
    if(typeof bb.inspectAssignment==='function') {
      handlers['bb-inspect']=({courseId,contentId,includeAttachmentNames=false})=>wrapBbCall(()=>bb.inspectAssignment({courseId,contentId,includeAttachmentNames:includeAttachmentNames===true}));
    }
    handlers['bb-request']=({courseId,contentId})=>wrapBbCall(async()=>{
      const result=await bb.request({courseId,contentId});
      const id=sanitizeText(result?.id,64);
      const assignment=bbAssignment(result?.assignment);
      return id && assignment
        ? {id,assignment,state:'awaiting_materials',message:sanitizeText(result.message,300)}
        : null;
    });
    handlers['bb-submit']=({courseId,contentId,filePaths,comment='',resubmit=false,allowLate=false})=>
      wrapBbCall(async()=>{
        const result=await bb.submitDirect({courseId,contentId,filePaths,comment,resubmit,allowLate});
        const assignment=bbAssignment(result?.assignment);
        return assignment && BB_SUBMIT_STATES.has(result.state)
          ? {state:result.state,message:sanitizeText(result.message,300),assignment}
          : null;
      });
  }
  if (ctx?.ustcGrades) {
    handlers['grade-terms'] = () => ctx.ustcGrades.terms();
    handlers['grade-read'] = async ({semesterId,trainTypeId,keyword,includeDetails}) => {
      const result = await ctx.ustcGrades.read({semesterId,trainTypeId,keyword,includeDetails});
      if (result.grades.length <= 100) return result;
      return { ...result, grades:result.grades.slice(0,100), complete:false };
    };
  }
  if (ctx?.ustcLibrarySpaces) {
    handlers['library-space-categories'] = () => ctx.ustcLibrarySpaces.categories();
    handlers['library-space-availability'] = ({date,kindId,page,limit}) => ctx.ustcLibrarySpaces.availability({date,kindId,page,limit});
  }
  if(ctx?.ustcLibraryBooking) {
    const booking=ctx.ustcLibraryBooking;
    handlers['library-booking-prepare']=async data=>libraryFeedback(await booking.prepare(data));
    handlers['library-booking-status']=async ({planId})=>libraryFeedback(await booking.status({planId}));
    handlers['library-booking-reservations']=({date})=>booking.reservations({date});
  }
  if(ctx?.ustcHsLibrary) {
    const hl=ctx.ustcHsLibrary;
    handlers['hs-library-categories']=()=>hl.categories();
    handlers['hs-library-availability']=({groupId,partitionId,date,startTime,endTime})=>hl.availability({groupId,partitionId,date,startTime,endTime});
    handlers['hs-library-reservations']=({page=1,pageSize=10})=>hl.reservations({page,pageSize});
    handlers['hs-library-booking-prepare']=(data)=>hl.prepareBooking(data);
    handlers['hs-library-cancel-prepare']=({appointmentId,date,roomCode})=>hl.prepareCancel({appointmentId,date,roomCode});
    handlers['hs-library-booking-status']=({planId})=>hl.status({planId});
  }
  if(ctx?.ustcYouth) {
    const y=ctx.ustcYouth;
    handlers['youth-activities']=({mode='enrolling',keyword='',page=1,pageSize=20})=>y.listActivities({mode,keyword,page,pageSize});
    handlers['youth-detail']=({itemId})=>y.getActivityDetail({itemId});
    handlers['youth-credits']=({page=1,pageSize=20})=>y.readCredits({page,pageSize});
  }
  if(ctx?.ustcYouthActions) {
    const ya=ctx.ustcYouthActions;
    handlers['youth-enroll-prepare']=({itemId})=>ya.prepareEnroll({itemId});
    handlers['youth-cancel-prepare']=({itemId})=>ya.prepareCancel({itemId});
    handlers['youth-action-status']=({planId})=>ya.status({planId});
  }
  if (ctx?.ustcExams) {
    handlers['school-exams'] = async args => {
      const {from,through} = boundedRange(args);
      const result = await ctx.ustcExams.read({from,through});
      const entries=result.entries.slice(0,100).map(({title,date,startTime,endTime,location,examType})=>({title,date,startTime,endTime,location,examType}));
      return {...result,entries,complete:result.complete&&entries.length===result.entries.length};
    };
  }
  if (ctx?.ustcTransit) handlers['campus-shuttle'] = ({fromCampus,toCampus,date,scheduleType}) => ctx.ustcTransit.read({fromCampus,toCampus,date,scheduleType});
  if (ctx?.ustcNotifAi && typeof ctx.ustcNotifAi.list === 'function' && typeof ctx.ustcNotifAi.cachedDetail === 'function') {
    Object.assign(handlers, notifaiHandlers(ctx.ustcNotifAi));
  }
  if (ctx?.ustcCampus && typeof ctx.ustcCampus.queryFeed === 'function') {
    handlers['feed-query'] = async (args = {}) => {
      const recordSearch = args.recordSearch === true && typeof args.keyword === 'string' && args.keyword.trim() !== '';
      const queryArgs = { source: args.source, category: args.category, intent: args.intent,
        keyword: args.keyword, sort: args.sort, interests: args.interests,
        recordSearch, searchChannel: args.searchChannel === 'chat' ? 'chat' : 'feed' };
      let feed = ctx.ustcCampus.queryFeed(queryArgs);
      if (feed.sources.length > 0 && feed.sources.every((entry) => entry.fetchedAt == null)) {
        await ctx.ustcCampus.refresh();
        feed = ctx.ustcCampus.queryFeed(queryArgs);
      }
      const limit = Math.min(30, Math.max(1, Math.trunc(Number(args.limit) || 10)));
      const offset = Math.min(feed.items.length, Math.max(0, Math.trunc(Number(args.offset) || 0)));
      const items = feed.items.slice(offset, offset + limit);
      return {
        items,
        ...(feed.fault && {fault:feed.fault}),
        total: feed.items.length,
        offset,
        nextOffset: offset + items.length < feed.items.length ? offset + items.length : null,
        truncated: offset + items.length < feed.items.length,
        sources: feed.sources,
        availableSources: feed.availableSources ?? feed.sources
      };
    };
  }
  if (ctx?.ustcCampus && typeof ctx.ustcCampus.recordFeedFeedback === 'function') {
    handlers['feed-feedback'] = (args = {}) => {
      if (!FEED_FEEDBACK_ACTIONS.has(args.action)) {
        throw publicError('该推荐设置只能在校园页手动修改。');
      }
      return ctx.ustcCampus.recordFeedFeedback(args);
    };
  }
  if (ctx?.ustcCampus && typeof ctx.ustcCampus.feedProfile === 'function') {
    handlers['feed-profile'] = () => mcpFeedProfile(ctx.ustcCampus.feedProfile());
  }
  if (ctx?.ustcCampus && typeof ctx.ustcCampus.tuneFeedTopic === 'function') {
    handlers['feed-tune'] = (args = {}) => {
      if (args.action === 'undo') {
        if (typeof args.adjustmentId !== 'string' || !args.adjustmentId.trim()) {
          throw publicError('请提供要撤销的调整编号。');
        }
        return ctx.ustcCampus.undoFeedTopicAdjustment({ adjustmentId: args.adjustmentId });
      }
      if (args.action !== undefined && args.action !== 'adjust') {
        throw publicError('未知的推荐微调操作。');
      }
      // A stale MCP child process cannot claim an owner instruction or a
      // desktop origin: only light/medium inferential tuning reaches state.
      if (args.strength === 'heavy') {
        return {
          status: 'forbidden',
          message: '重档需要宿主核实本人明确指令；AI 代理不能自行使用。'
        };
      }
      return ctx.ustcCampus.tuneFeedTopic(
        { topic: args.topic, direction: args.direction, strength: args.strength },
        { verifiedInstruction: false }
      );
    };
  }
  if (ctx?.ustcCampus && typeof ctx.ustcCampus.listCustomFeeds === 'function') {
    handlers['feed-custom-list'] = () => ctx.ustcCampus.listCustomFeeds();
    handlers['feed-custom-add'] = async (args = {}) => {
      const added = ctx.ustcCampus.addCustomFeed(args);
      await ctx.ustcCampus.refresh?.({ force: false }).catch(() => {});
      return { ...added, subscriptions: ctx.ustcCampus.listCustomFeeds() };
    };
    handlers['feed-custom-remove'] = (args = {}) => ({
      ...ctx.ustcCampus.removeCustomFeed(args),
      subscriptions: ctx.ustcCampus.listCustomFeeds()
    });
  }
  return handlers;
}

/**
 * Start the private operation pipe.  Windows uses a random named pipe; other
 * platforms use a socket in a freshly created 0700 temporary directory.
 * The address itself is the capability; a random token adds a second check.
 * Each connection carries exactly one request and one reply.
 */
export async function createCampusPipe({ handlers } = {}) {
  if (!handlers || typeof handlers !== 'object' || Array.isArray(handlers)) {
    throw new TypeError('handlers must be an object');
  }
  const table = new Map();
  for (const [op, handler] of Object.entries(handlers)) {
    if (typeof handler !== 'function') throw new TypeError(`handler for ${op} must be a function`);
    table.set(op, handler);
  }
  if (table.size === 0) throw new TypeError('at least one handler is required');

  const token = randomBytes(32).toString('hex');
  let socketDir = null;
  let address;
  if (process.platform === 'win32') {
    address = `\\\\.\\pipe\\dsh-ustc-campus-${process.pid}-${randomUUID()}`;
  } else {
    socketDir = mkdtempSync(join(tmpdir(), 'dsh-ustc-campus-'));
    chmodSync(socketDir, 0o700);
    address = join(socketDir, 'status.sock');
  }

  const sockets = new Set();
  let closed = false;

  const server = createServer({ allowHalfOpen: false }, (socket) => {
    sockets.add(socket);
    socket.setEncoding('utf8');
    let buffer = '';
    let handled = false;
    let processing = false;

    const drop = () => {
      sockets.delete(socket);
      socket.destroy();
    };
    let timer = setTimeout(drop, IPC_CONNECTION_TIMEOUT_MS);
    timer.unref?.();

    const reply = (payload) => {
      if (handled || socket.destroyed) return;
      handled = true;
      clearTimeout(timer);
      let frame;
      try {
        frame = `${JSON.stringify(payload)}\n`;
      } catch {
        frame = `${JSON.stringify({ v: 1, ok: false, error: 'failed' })}\n`;
      }
      try {
        socket.end(frame);
      } catch {
        drop();
      }
    };

    socket.on('error', drop);
    socket.on('close', () => {
      clearTimeout(timer);
      sockets.delete(socket);
    });
    socket.on('data', async (chunk) => {
      if (handled || processing) return;
      buffer += chunk;
      if (Buffer.byteLength(buffer) > IPC_MAX_REQUEST_BYTES) {
        reply({ v: 1, ok: false, error: 'too-large' });
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;

      let request;
      try {
        request = JSON.parse(buffer.slice(0, newline));
      } catch {
        request = null;
      }
      if (!request || request.v !== 1 || typeof request.op !== 'string' || !table.has(request.op)) {
        reply({ v: 1, ok: false, error: 'bad-request' });
        return;
      }
      if (!tokenMatches(token, request.token)) {
        reply({ v: 1, ok: false, error: 'forbidden' });
        return;
      }
      const args = request.args ?? {};
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        reply({ v: 1, ok: false, error: 'bad-request' });
        return;
      }
      processing = true;
      clearTimeout(timer);

      let value;
      try {
        const opTimeout = campusOperationTimeout(request.op, args);
        timer = setTimeout(drop, opTimeout + 1_000);
        timer.unref?.();
        value = await withTimeout(
          Promise.resolve().then(() => table.get(request.op)({ ...args })),
          opTimeout
        );
      } catch (error) {
        if (error?.code === 'IPC_TIMEOUT' && request.op !== 'school-status') {
          reply({ v: 1, ok: false, error: 'timeout', fault: classifyError(error, 'timeout') });
          return;
        }
        if (request.op === 'school-status') {
          const isTimeout = error?.code === 'IPC_TIMEOUT';
          reply({
            v: 1,
            ok: true,
            result: normalizeSchoolStatus({
              status: isTimeout ? 'unavailable' : 'error',
              fault: classifyError(error, isTimeout ? 'timeout' : 'internal')
            })
          });
          return;
        }
        const academic = error instanceof GradesError || error instanceof ExamsError;
        if (error?.code === 'upstream_error' || (academic && error.fault)) {
          reply({ v: 1, ok: false, error: 'failed', fault: classifyError(error, 'upstream') });
          return;
        }
        const message = error instanceof BbError || academic ? error.message
          : error?.code === 'SCHOOL_NOT_CONNECTED' ? '请先登录学校账号。'
            : Object.hasOwn(BB_ACCESS_STATES, error?.code) ? error.message : error?.publicMessage;
        if (typeof message === 'string' && message.trim() && message.length <= 300) {
          reply({ v: 1, ok: false, error: 'invalid', message: sanitizeText(message, 300) });
        } else {
          reply({ v: 1, ok: false, error: 'failed', fault: classifyError(error, 'internal') });
        }
        return;
      }
      if (closed) return;
      const result = request.op === 'school-status'
        ? normalizeSchoolStatus(value === undefined ? { status: 'unavailable' } : value)
        : value ?? null;
      reply({ v: 1, ok: true, result });
    });
  });

  try {
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(address);
    });
  } catch (error) {
    if (socketDir) {
      try {
        rmSync(socketDir, { recursive: true, force: true });
      } catch {
        /* ignore cleanup failure */
      }
    }
    throw error;
  }

  return {
    address,
    token,
    async close() {
      if (closed) return;
      closed = true;
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
      }
      sockets.clear();
      await new Promise((resolve) => server.close(() => resolve()));
      if (socketDir) {
        try {
          rmSync(socketDir, { recursive: true, force: true });
        } catch {
          /* the OS may already have removed it */
        }
      }
    }
  };
}

/**
 * Pick a plain Node executable for the child.  Desktop may run the Host in
 * Electron: if its bundled Node is present, use that and avoid depending on
 * the ELECTRON_RUN_AS_NODE fuse; otherwise fall back to Electron-as-Node.
 */
function nodeRuntime() {
  if (process.versions.electron) {
    const resources = process.resourcesPath;
    if (typeof resources === 'string' && resources) {
      const bundled = join(
        resources,
        'runtime',
        'primary-runtime',
        'dependencies',
        'node',
        'bin',
        process.platform === 'win32' ? 'node.exe' : 'node'
      );
      if (existsSync(bundled)) return { command: bundled, env: {} };
    }
    return { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } };
  }
  return { command: process.execPath, env: {} };
}

/** Build the MCP manager entry that starts this package's stdio server. */
export function buildMcpRegistration(pipe, dataDir) {
  const runtime = nodeRuntime();
  const env = {
    ...runtime.env,
    CAMPUS_MCP_PIPE: pipe.address,
    CAMPUS_MCP_IPC_TOKEN: pipe.token,
    CAMPUS_MCP_DATA_DIR: dataDir
  };

  return {
    transport: 'stdio',
    toolLoading: 'on-demand',
    command: runtime.command,
    args: [SERVER_SCRIPT],
    env,
    cwd: PLUGIN_ROOT
  };
}

export const name = SERVER_NAME;
export const inject = ['mcpManager', 'ustcSchool', 'ustcCampus', 'ustcBb', 'ustcGrades', 'ustcLibrarySpaces', 'ustcLibraryBooking', 'ustcHsLibrary', 'ustcYouth', 'ustcYouthActions', 'ustcExams', 'ustcTransit', 'ustcNotifAi', 'profileContext'];

export async function apply(ctx) {
  const dataDir = join(ctx.profileContext.dir, 'ustc-campus-mcp');
  mkdirSync(dataDir, { recursive: true });

  const handlers=createHostHandlers(ctx);
  const pipe = await createCampusPipe({ handlers });
  ctx.effect(() => () => pipe.close());

  try {
    const registration=buildMcpRegistration(pipe,dataDir);
    if (handlers.campus_agenda) registration.env.CAMPUS_MCP_PLANNER='1';
    if(handlers['bb-courses']) registration.env.CAMPUS_MCP_BB='1';
    if(handlers['grade-read']) registration.env.CAMPUS_MCP_GRADES='1';
    if(handlers['library-space-availability']) registration.env.CAMPUS_MCP_LIBRARY='1';
    if(handlers['library-booking-prepare']) registration.env.CAMPUS_MCP_LIBRARY_BOOKING='1';
    if(handlers['hs-library-categories']) registration.env.CAMPUS_MCP_HS_LIBRARY='1';
    if(handlers['youth-activities']) registration.env.CAMPUS_MCP_YOUTH='1';
    if(handlers['youth-enroll-prepare']) registration.env.CAMPUS_MCP_YOUTH_ACTIONS='1';
    if(handlers['school-exams']) registration.env.CAMPUS_MCP_EXAMS='1';
    if(handlers['campus-shuttle']) registration.env.CAMPUS_MCP_TRANSIT='1';
    if(handlers['feed-feedback']) registration.env.CAMPUS_MCP_FEED_FEEDBACK='1';
    if(handlers['feed-tune']) registration.env.CAMPUS_MCP_FEED_TUNE='1';
    ctx.mcpManager.register('ustc_campus', registration);
  } catch (error) {
    await pipe.close();
    throw error;
  }
}
