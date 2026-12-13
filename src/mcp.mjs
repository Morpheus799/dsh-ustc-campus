/**
 * MCP server for the USTC campus workbench.
 *
 * The Desktop host starts this file as a stdio child and talks to it with the
 * Model Context Protocol.  This process owns only a separate public-data
 * directory (news / LUG / study-material caches).  Personal data is reached
 * exclusively through the parent's private operation pipe, which returns
 * bounded, normalized results for the operations declared by `registerTools` and
 * implemented by the host's explicit IPC handlers.
 *
 * The child never receives credentials, student ids, internal school ids or
 * raw upstream errors, and it never writes into the host's calendar store.
 */

import { connect } from 'node:net';
import { mkdirSync, readFileSync } from 'node:fs';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { DAY, localMidnight } from './calendar.mjs';
import { openCampus } from './state.mjs';
import { queries } from './planning.mjs';
import { FEED_SOURCES } from './feed.mjs';
import { TOPIC_IDS } from './recommender.mjs';
import {
  CAMPUSES,
  DATE_RE,
  FEED_CATEGORIES,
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
  TIME_RE,
  TIMETABLE_WARNING_RE
} from './campus-contract.mjs';
import { clockText, epochValue, exactDate, warningList } from './mcp-normalize.mjs';
import { sanitizeText } from './public-fetch.mjs';
import { classifyError, classifyResultFault, makeFault, reportOffer as buildReportOffer, sanitizeFault } from './faults.mjs';
import { createICourse } from './icourse.mjs';
import { bbMaterialsLink, bbResultLink, BLACKBOARD_LOGIN_LINK, calendarReceiptLink, HS_LIBRARY_RESULT_LINK, localResultLink, LIBRARY_RESULT_LINK, YOUTH_ENROLLED_LINK, YOUTH_PORTAL_LINK } from './result-links.mjs';
import { IDENTITY_DEGREE_LEVELS, IDENTITY_FOCUS_STAGES, IDENTITY_ZONES } from './ranking-profile.mjs';

const SERVER_VERSION = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8')
).version;
const IPC_MAX_BYTES = 3 * 1024 * 1024;

const FEED_CATEGORY_SET = new Set(FEED_CATEGORIES);
/**
 * NotifAI category keys as of 2026-12, listed for the model's guidance.  The
 * store is the authority: upstream may add keys, so any well-formed key is
 * accepted and a key outside the legacy feed set routes the query to NotifAI.
 */
const NOTIFAI_CATEGORIES = Object.freeze([
  'course_selection', 'exam', 'scholarship', 'academic_lecture', 'campus_event', 'enrollment',
  'course_info', 'graduation', 'internship_job', 'library', 'admin', 'research', 'competition',
  'abroad', 'party', 'logistics', 'other'
]);
const NOTIFAI_CONTENT_TYPES = new Set(['news', 'notice', 'public_notice', 'other']);
const NOTIFAI_SOURCE_GROUPS = new Set(['校级部门', '二级学院', '其他']);
/** Same shape the store accepts for an upstream category key. */
const NOTIFAI_CATEGORY_KEY = /^[a-z0-9_]{1,80}$/;
/** Longest body excerpt (code points) for one notice, re-applied on this side of the pipe. */
const NOTIFAI_DETAIL_LIMIT = 4_000;
const STATUS_MESSAGES = Object.freeze({
  ok: '教务课表已连接。查看具体课次请调用 school_timetable。',
  pending: '请在打开的独立浏览器窗口完成统一身份认证。',
  'not-configured': '尚未配置教务课表连接。',
  'signed-out': '教务登录已失效，请重新授权。',
  unavailable: '暂时无法读取教务课表状态。',
  error: '教务课表状态读取失败。'
});

const TIMETABLE_MESSAGES = Object.freeze({
  ok: '已读取本人官方教务课表。',
  pending: '需先在独立浏览器窗口完成统一身份认证。',
  'signed-out': '尚未登录教务系统，请在校园页面完成登录。',
  'not-configured': '尚未配置教务课表连接。',
  unavailable: '暂时无法读取本人教务课表。',
  error: '教务课表读取失败。'
});

const CALENDAR_MESSAGES = Object.freeze({
  ok: '已读取本地日历与已导入课表。',
  unavailable: '本地日历暂时无法查询。'
});

let campus;
let icourse;

function getCampus() {
  if (campus) return campus;
  const dir = process.env.CAMPUS_MCP_DATA_DIR;
  if (typeof dir !== 'string' || !dir.trim()) {
    throw new Error('未配置公共数据目录');
  }
  mkdirSync(dir, { recursive: true });
  campus = openCampus(dir);
  return campus;
}

function getICourse() {
  if (!icourse) icourse = createICourse();
  return icourse;
}

function closeCampus() {
  try {
    campus?.close();
  } catch {
    /* closing is best effort */
  }
  campus = undefined;
}

/** A URL that a chat client can render as a link, or null. */
function clickableUrl(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

function safeStatus(raw) {
  const status = raw && typeof raw === 'object' && Object.hasOwn(STATUS_MESSAGES, raw.status)
    ? raw.status
    : 'unavailable';
  const count = status === 'ok' && Number.isSafeInteger(raw.count) && raw.count >= 0 && raw.count <= MAX_COUNT
    ? raw.count
    : null;
  const fault = raw && typeof raw === 'object' ? sanitizeFault(raw.fault) : null;
  const rawMsg = raw && typeof raw === 'object' && typeof raw.message === 'string'
    ? sanitizeText(raw.message, 200)
    : '';
  const message = (status === 'unavailable' || status === 'error') && rawMsg
    ? rawMsg
    : STATUS_MESSAGES[status];
  return Object.freeze({ status, count, source: SOURCE_URL, message, ...(fault ? { fault } : {}) });
}

/** Validate an exact, bounded date range before any IPC request. */
function checkedRange(from, through) {
  const start = exactDate(from);
  const end = exactDate(through);
  if (!start || !end) return { error: '日期须为有效的 YYYY-MM-DD' };
  const startMs = localMidnight(start);
  const endMs = localMidnight(end);
  if (endMs < startMs) return { error: '结束日期不能早于开始日期' };
  if (endMs - startMs >= RANGE_LIMIT_DAYS * DAY) return { error: '请选择不超过 31 天的日期区间' };
  return { from: start, through: end };
}

function safePublicMessage(raw) {
  const text = sanitizeText(raw, 300);
  return text || null;
}

/**
 * Send exactly one operation request over the parent's private pipe.  A
 * missing pipe, a malformed frame, a wrong capability or a timeout all degrade
 * to a fixed `unavailable` result; raw upstream details never reach the model.
 */
function requestHost(op, args = {}) {
  const address = process.env.CAMPUS_MCP_PIPE;
  const token = process.env.CAMPUS_MCP_IPC_TOKEN;
  if (typeof address !== 'string' || !address || typeof token !== 'string' || !token) {
    return Promise.resolve({ ok: false, code: 'unavailable' });
  }

  const payload = JSON.stringify({
    v: 1,
    op,
    token,
    args: args && typeof args === 'object' && !Array.isArray(args) ? args : {}
  });

  return new Promise((resolve) => {
    let settled = false;
    let buffer = '';
    let socket;
    let timer;
    let sent = false;

    const finish = (value) => {
      if (settled) return;
      if (op === 'bb-submit' && sent && (value.code === 'unavailable' || value.code === 'timeout' || value.code === 'failed' || value.code === 'too-large')) {
        value.outcomeUnknown = true;
      }
      settled = true;
      clearTimeout(timer);
      try {
        socket?.destroy();
      } catch {
        /* ignore */
      }
      resolve(value);
    };

    try {
      socket = connect(address);
    } catch {
      resolve({ ok: false, code: 'unavailable', fault: makeFault('internal', 'ipc_unavailable') });
      return;
    }

    socket.setEncoding('utf8');
    const timeoutMs = campusOperationTimeout(op, args) + 1_000;
    timer = setTimeout(() => finish({ ok: false, code: 'unavailable', message: '请求超时，请稍后重试。', fault: makeFault('timeout', 'ipc_timeout') }), timeoutMs);
    timer.unref?.();

    socket.on('connect', () => {
      sent = true;
      socket.write(`${payload}\n`);
    });
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > IPC_MAX_BYTES) {
        finish({ ok: false, code: 'too-large', fault: makeFault('parse', 'ipc_too_large') });
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      let reply;
      try {
        reply = JSON.parse(buffer.slice(0, newline));
      } catch {
        reply = null;
      }
      if (!reply || reply.v !== 1) {
        finish({ ok: false, code: 'failed', fault: makeFault('parse', 'ipc_invalid_reply') });
        return;
      }
      if (reply.ok === true) {
        finish({ ok: true, value: reply.result });
        return;
      }
      const code = ['invalid', 'failed', 'forbidden', 'bad-request', 'too-large', 'timeout'].includes(reply.error)
        ? reply.error
        : 'failed';
      const fault = sanitizeFault(reply.fault)
        ?? (code === 'timeout' ? makeFault('timeout', 'ipc_timeout')
          : code === 'too-large' ? makeFault('parse', 'ipc_too_large')
            : code === 'failed' ? makeFault('internal', 'ipc_failed')
              : null);
      finish({
        ok: false,
        code,
        message: code === 'invalid' ? safePublicMessage(reply.message) : code === 'timeout' ? '请求超时，请稍后重试。' : null,
        ...(fault ? { fault } : {})
      });
    });
    socket.on('error', () => finish({ ok: false, code: 'unavailable', fault: makeFault('internal', 'ipc_unavailable') }));
    socket.on('close', () => {
      if (!settled) finish({ ok: false, code: 'unavailable', fault: makeFault('internal', 'ipc_unavailable') });
    });
  });
}

function stripInternalFlags(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const { untrustedContent: _untrusted, ...rest } = value;
  return rest;
}

function textResult(value, review) {
  const cleaned = stripInternalFlags(value);
  return { content: [{ type: 'text', text: JSON.stringify(review ? { ...cleaned, review } : cleaned, null, 2) }] };
}

function errorResult(message) {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

// Only explicit operational failures are reportable. Tool validation, auth,
// an empty result and an offline fallback with usable data stay ordinary results.
function reportOffer(tool, code, fault = null) {
  const resolved = sanitizeFault(fault)
    ?? (code === 'timeout'
      ? makeFault('timeout', 'ipc_timeout')
      : code === 'too-large'
        ? makeFault('parse', 'ipc_too_large')
        : ['failed', 'unavailable'].includes(code)
          ? makeFault('internal', 'ipc_failed')
          : null);
  return buildReportOffer(tool, resolved);
}

function operationalError(message, tool, code, fault = null) {
  const offer = reportOffer(tool, code, fault);
  return offer ? { ...errorResult(message), content: [{ type: 'text', text: message }, { type: 'text', text: JSON.stringify({ report: offer }) }] }
    : errorResult(message);
}

function withReport(result, tool, code = null) {
  const fault = classifyResultFault(result);
  const offer = fault ? buildReportOffer(tool, fault) : (fault === null && result?.fault ? null : reportOffer(tool, code));
  if (result && typeof result === 'object' && 'fault' in result) {
    const clean = { ...result };
    delete clean.fault;
    return offer ? { ...clean, report: offer } : clean;
  }
  return offer ? { ...result, report: offer } : result;
}


/**
 * Re-project one NotifAI notice after it crosses the pipe.  Only the public
 * fields below are copied, so a host that returned favorites, todo links or
 * any other local state would still not leak it to the model.
 */
function notifaiItem(raw, detail) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = sanitizeText(raw.id, 120);
  const title = sanitizeText(raw.title, 300);
  if (!id || !title) return null;
  const dateOrNull = (value) => (typeof value === 'string' && DATE_RE.test(value) ? value : null);
  const categories = Array.isArray(raw.categories)
    ? raw.categories.filter((key) => typeof key === 'string' && NOTIFAI_CATEGORY_KEY.test(key)).slice(0, 8)
    : [];
  const item = {
    id,
    title,
    sourceId: sanitizeText(raw.sourceId, 80),
    source: sanitizeText(raw.source, 80),
    sourceGroup: NOTIFAI_SOURCE_GROUPS.has(raw.sourceGroup) ? raw.sourceGroup : '其他',
    categories,
    contentType: NOTIFAI_CONTENT_TYPES.has(raw.contentType) ? raw.contentType : null,
    publishDate: dateOrNull(raw.publishDate),
    deadline: dateOrNull(raw.deadline),
    aiSummary: sanitizeText(raw.aiSummary, 600),
    targetAudience: sanitizeText(raw.targetAudience, 300),
    originUrl: officialOrigin(raw.originUrl),
    attachments: Array.isArray(raw.attachments)
      ? raw.attachments.slice(0, 20).map((entry) => {
        const url = clickableUrl(entry?.url);
        const name = sanitizeText(entry?.name, 200);
        return url && name ? { name, url } : null;
      }).filter(Boolean)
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
    const body = clipCodePoints(typeof raw.cleanContent === 'string' ? raw.cleanContent : '', NOTIFAI_DETAIL_LIMIT);
    item.cleanContent = body;
    item.contentTruncated = raw.contentTruncated === true || body.length < (raw.cleanContent?.length ?? 0);
  }
  return item;
}

/** The school's own page for a notice, or null for anything that is not a school https address. */
function officialOrigin(raw) {
  const href = clickableUrl(raw);
  if (!href) return null;
  try {
    const { protocol, hostname, port } = new URL(href);
    return protocol === 'https:' && !port && /(?:^|\.)(ustc\.edu\.cn|ustclug\.org)$/.test(hostname) ? href : null;
  } catch {
    return null;
  }
}

function clipCodePoints(raw, max) {
  if (raw.length <= max) return raw;
  const chars = [...raw];
  return chars.length <= max ? raw : chars.slice(0, max).join('');
}

function notifaiSync(raw) {
  if (!raw || typeof raw !== 'object') return { state: 'idle', lastSyncAt: null, cachedCount: 0, upstreamError: null };
  const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
  const failed = raw.state === 'degraded' || raw.state === 'error';
  return {
    state: ['idle', 'syncing', 'ok', 'degraded', 'error'].includes(raw.state) ? raw.state : 'idle',
    lastSyncAt: Number.isSafeInteger(raw.lastSyncAt) && raw.lastSyncAt > 0 ? raw.lastSyncAt : null,
    lastUpstreamCrawlAt: sanitizeText(raw.lastUpstreamCrawlAt, 40) || null,
    cachedCount: count(raw.cachedCount),
    upcomingDeadlines7d: count(raw.upcomingDeadlines7d),
    retentionDays: count(raw.retentionDays),
    upstreamError: failed ? 'NotifAI 暂时无法同步，以下内容来自本机缓存。' : null
  };
}

/** The review link for one notice: only its verified official school page. */
function officialReview(originUrl, label) {
  const url = officialOrigin(originUrl);
  return url ? { kind: 'official_source', label, url } : null;
}

/**
 * Legacy keys of the recommender profile; this fails closed, so a key added
 * later reaches the model only after it is listed here.
 */
const PROFILE_KEYS = Object.freeze([
  'shortTermInterests', 'longTermInterests', 'pinnedInterests', 'topics', 'topSources', 'topTopics',
  'topicAdjustments', 'registeredActivities', 'mutedSources', 'mutedTopics', 'dislikedCount', 'weights', 'stats'
]);
const PROFILE_IDENTITY_FLAGS = Object.freeze(['autoEnabled', 'youthGapBoostEnabled']);
const IDENTITY_ENUMS = Object.freeze({
  degreeLevel: IDENTITY_DEGREE_LEVELS,
  campusZones: IDENTITY_ZONES,
  focusStages: IDENTITY_FOCUS_STAGES,
});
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

/** Mirrors the recommender's own label guard so both sides of the pipe agree. */
const IDENTITY_PII_LABEL = /@|\d{6,}|身份证|证件号|手机|电话|邮箱|学号|姓名|^P[AB]\d+/i;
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
 * Reduce a feed profile to what the model may see.  Only the legacy keys and
 * `identity.effective` survive; `auto` and `manual`, student ids, names, raw
 * grades or note text never reach the model.  `sourceLabels` is narrowed to
 * the sources this profile names.  Applied again here so that neither an
 * unexpected host reply nor the local fallback store can widen the result.
 */
function mcpProfile(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const output = {};
  for (const key of PROFILE_KEYS) if (raw[key] !== undefined) output[key] = raw[key];
  const identity = raw.identity;
  const effective = identity?.effective;
  if (effective && typeof effective === 'object') {
    const projected = {};
    for (const key of PROFILE_IDENTITY_FLAGS) projected[key] = identity[key] === true;
    projected.effective = {
      degreeLevel: IDENTITY_ENUMS.degreeLevel.includes(effective.degreeLevel) ? effective.degreeLevel : null,
      gradeYear: Number.isSafeInteger(effective.gradeYear) && effective.gradeYear >= 1900 && effective.gradeYear <= 2200 ? effective.gradeYear : null,
      colleges: identityLabels(effective.colleges, 6),
      major: identityLabel(effective.major) || null,
      hasMinor: effective.hasMinor === true,
      campusZones: identityEnums(effective.campusZones, IDENTITY_ENUMS.campusZones, 2),
      focusStages: identityEnums(effective.focusStages, IDENTITY_ENUMS.focusStages, 6),
      youthGapModules: youthGapLabels(effective.youthGapModules)
    };
    output.identity = projected;
  }
  const labels = raw.sourceLabels;
  if (labels && typeof labels === 'object' && !Array.isArray(labels)) {
    const sourceLabels = {};
    for (const entry of Array.isArray(output.topSources) ? output.topSources.slice(0, 10) : []) {
      const key = entry?.source;
      const name = typeof key === 'string' && typeof labels[key] === 'string' ? sanitizeText(labels[key], 80) : '';
      if (name) sourceLabels[key] = name;
    }
    if (Object.keys(sourceLabels).length) output.sourceLabels = sourceLabels;
  }
  return output;
}
const officialLink = (label, url, kind='official_portal') => ({label,url,kind});
const timetableLink = officialLink('打开教务课表核对',SOURCE_URL);
const gradeLink = officialLink('打开教务成绩单核对','https://jw.ustc.edu.cn/for-std/grade/sheet');
const examLink = officialLink('打开教务考试安排核对','https://jw.ustc.edu.cn/for-std/exam-arrange');
const bbPortal = bbResultLink();
const shuttleLink = officialLink('打开学校班车时刻表','https://weixine.ustc.edu.cn/ustcqy/mobile/busTimetable');

function feedEnrollment(value) {
  if (!value || typeof value !== 'object' || typeof value.state !== 'string') return null;
  return {
    state: value.state,
    ...(value.unit === 'team' || value.unit === 'person' ? { unit: value.unit } : {}),
    ...(value.series === true ? { series: true } : {}),
    ...(value.unlimited === true ? { unlimited: true } : {}),
    ...(Number.isSafeInteger(value.capacity) ? { capacity: value.capacity } : {}),
    ...(Number.isSafeInteger(value.enrolledCount) ? { enrolledCount: value.enrolledCount } : {}),
    ...(Number.isSafeInteger(value.remainingSlots) ? { remainingSlots: value.remainingSlots } : {}),
    ...(typeof value.ratio === 'string' ? { ratio: value.ratio } : {}),
    ...(value.full === true ? { full: true } : {}),
    ...(Number.isFinite(value.verifiedAt) ? { verifiedAt: value.verifiedAt } : {}),
    ...(typeof value.note === 'string' ? { note: value.note } : {})
  };
}

function feedItem(item) {
  const enrollment = feedEnrollment(item.enrollment);
  return {
    id: item.id,
    source: item.source,
    ...(item.category ? { category: item.category } : {}),
    ...(item.intent ? { intent: item.intent } : {}),
    ...(item.requiresRegistration !== undefined ? { requiresRegistration: item.requiresRegistration === true } : {}),
    title: item.title,
    url: clickableUrl(item.url),
    date: item.date ?? null,
    ...(item.publishDate && { publishDate:item.publishDate }),
    time: item.time ?? null,
    location: item.location ?? null,
    start: item.start ?? null,
    end: item.end ?? null,
    reason: item.reason ?? '',
    past: item.past === true,
    ...(item.organizer ? { organizer: item.organizer } : {}),
    ...(enrollment ? { enrollment } : {}),
    ...(item.hours !== undefined && item.hours !== null ? { hours: item.hours } : {}),
    ...(item.youthItemId ? { youthItemId: item.youthItemId } : {}),
    ...(item.registered !== undefined && item.registered !== null ? { registered: item.registered } : {}),
    ...(Number.isFinite(item.score) ? { score: item.score } : {}),
    ...(Array.isArray(item.topics) && item.topics.length ? { topics: item.topics } : {}),
    ...(Array.isArray(item.channels) && item.channels.length ? { channels: item.channels } : {}),
    ...(Array.isArray(item.alsoIn) && item.alsoIn.length ? { alsoIn: item.alsoIn } : {})
  };
}

function materialResource(resource) {
  const directUrl = clickableUrl(resource.url);
  const pageUrl = clickableUrl(resource.pageUrl);
  const url = directUrl ?? pageUrl;
  if (!url) return null;
  return {
    title: resource.title,
    type: resource.type,
    source: resource.source,
    access: resource.access,
    url,
    pageUrl,
    verifiedAt: resource.verifiedAt ?? null
  };
}

function cleanShuttleBranch(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  const cleanDep = (d) => ({
    time: d.time,
    ...(d.stopTimes ? { stopTimes: d.stopTimes } : {}),
    ...(d.note ? { note: d.note } : {})
  });
  const warnings = Array.isArray(raw.warnings) ? [...raw.warnings] : [];
  if (raw.source?.scheduleDate && raw.date) {
    const sEpoch = Date.parse(`${raw.source.scheduleDate}T00:00:00Z`);
    const qEpoch = Date.parse(`${raw.date}T00:00:00Z`);
    if (Number.isFinite(sEpoch) && Number.isFinite(qEpoch) && (qEpoch - sEpoch) > 60 * 86_400_000) {
      if (!warnings.some((w) => w?.code === 'schedule_date_old')) {
        warnings.push({ code: 'schedule_date_old', message: `官网当前挂出的时刻表运行日期为 ${raw.source.scheduleDate}` });
      }
    }
  }
  const hasRoutes = Array.isArray(raw.routes) && raw.routes.length > 0;
  return {
    state: raw.state,
    ...(raw.date ? { date: raw.date } : {}),
    ...(raw.weekdayLabel ? { weekdayLabel: raw.weekdayLabel } : {}),
    ...(raw.dayType ? { dayType: raw.dayType } : {}),
    ...(raw.fromCampus ? { fromCampus: raw.fromCampus } : {}),
    ...(raw.toCampus ? { toCampus: raw.toCampus } : {}),
    ...(raw.reason ? { reason: raw.reason } : {}),
    ...(raw.message ? { message: raw.message } : {}),
    ...(raw.transferNotice ? { transferNotice: raw.transferNotice } : {}),
    ...(warnings.length ? { warnings } : {}),
    ...(raw.source ? {
      source: {
        label: raw.source.label,
        url: raw.source.url,
        fetchedAt: raw.source.fetchedAt,
        ...(raw.source.scheduleDate ? { scheduleDate: raw.source.scheduleDate } : {}),
        ...(raw.source.verifiedOn ? { verifiedOn: raw.source.verifiedOn } : {})
      }
    } : {}),
    ...(hasRoutes
      ? {
        routes: raw.routes.map((r) => ({
          route: r.route ?? r.id ?? r.stops?.join(' → '),
          stops: r.stops,
          departures: Array.isArray(r.departures) ? r.departures.map(cleanDep) : []
        }))
      }
      : (Array.isArray(raw.departures) ? { departures: raw.departures.map(cleanDep) } : {}))
  };
}

function shuttleDay(raw) {
  return {autoScheduleType: raw.autoScheduleType, dayBasis: raw.dayBasis, dayBadge: raw.dayBadge};
}

function formatShuttleForMcp(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  if (raw.schedules && typeof raw.schedules === 'object') {
    return {
      state: raw.state,
      ...(raw.date ? { date: raw.date } : {}),
      ...(raw.weekdayLabel ? { weekdayLabel: raw.weekdayLabel } : {}),
      ...(raw.fromCampus ? { fromCampus: raw.fromCampus } : {}),
      ...(raw.toCampus ? { toCampus: raw.toCampus } : {}),
      ...(raw.reason ? { reason: raw.reason } : {}),
      ...(raw.message ? { message: raw.message } : {}),
      ...(raw.transferNotice ? { transferNotice: raw.transferNotice } : {}),
      ...(Array.isArray(raw.warnings) && raw.warnings.length ? { warnings: raw.warnings } : {}),
      ...(raw.fault ? { fault: raw.fault } : {}),
      ...shuttleDay(raw),
      schedules: {
        workday: cleanShuttleBranch(raw.schedules.workday),
        holiday: cleanShuttleBranch(raw.schedules.holiday)
      }
    };
  }
  const cleaned = cleanShuttleBranch(raw);
  return { ...cleaned, ...shuttleDay(raw), ...(raw.fault && {fault:raw.fault}) };
}

function materialsResult(result) {
  if (!result || typeof result !== 'object') return null;
  return {
    status: result.status,
    message: typeof result.message === 'string' ? result.message : '',
    cached: result.cached === true,
    courses: Array.isArray(result.courses)
      ? result.courses.map((course) => ({
        code: course.code,
        name: course.name,
        hasResources: course.hasResources === true
      }))
      : [],
    resources: Array.isArray(result.resources)
      ? result.resources.map(materialResource).filter(Boolean)
      : []
  };
}

/* ------------------------------------------------------------------ */
/* Normalized personal data (re-validated after crossing the pipe)     */
/* ------------------------------------------------------------------ */

function timetableEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = sanitizeText(raw.title, 200);
  const date = exactDate(raw.date);
  if (!title || !date) return null;
  const startTime = clockText(raw.startTime);
  const endTime = clockText(raw.endTime);
  const start = epochValue(raw.start);
  const end = epochValue(raw.end) ?? start;
  const time = sanitizeText(raw.time, 24) || (startTime ? (endTime ? `${startTime}–${endTime}` : startTime) : null);
  return {
    title,
    date,
    startTime,
    endTime,
    time,
    start,
    end,
    allDay: raw.allDay === true || startTime == null,
    location: sanitizeText(raw.location, 200),
    kind: raw.kind === 'exam' ? 'exam' : 'course',
    source: '学校教务'
  };
}

function normalizeTimetable(raw, from, through) {
  const states = new Set(['ok', 'pending', 'signed-out', 'not-configured', 'unavailable', 'error']);
  const state = states.has(raw?.state) ? raw.state : 'unavailable';
  const fault = sanitizeFault(raw?.fault);
  const base = {
    from,
    through,
    timezone: 'Asia/Shanghai',
    source: SOURCE_URL,
    state,
    complete: false,
    entries: [],
    total: 0,
    truncated: false,
    warnings: [],
    message: TIMETABLE_MESSAGES[state],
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
    total: entries.length,
    truncated: raw.truncated === true || source.length > entries.length,
    warnings: warningList(raw.warnings, (text) => TIMETABLE_WARNING_RE.test(text))
  };
}

function calendarEntry(raw) {
  if (!raw || typeof raw !== 'object' || raw.school === true) return null;
  const id = sanitizeText(raw.id, 200);
  const title = sanitizeText(raw.title, 200);
  const date = exactDate(raw.date);
  if (!id || !date) return null;
  const entry = {
    id,
    kind: ITEM_KINDS.has(raw.kind) ? raw.kind : 'event',
    title,
    date,
    start: epochValue(raw.start),
    end: epochValue(raw.end),
    time: sanitizeText(raw.time, 24) || null,
    allDay: raw.allDay === true,
    location: sanitizeText(raw.location, 200),
    notes: sanitizeText(raw.notes, MAX_LIST_NOTES),
    source: sanitizeText(raw.source, 160) || '本地日程'
  };
  if (typeof raw.done === 'boolean') entry.done = raw.done;
  if (raw.personal === true) entry.personal = true;
  if (raw.saved === true) entry.saved = true;
  return entry;
}

function itemSummary(raw, notesLimit = 2_000) {
  if (!raw || typeof raw !== 'object' || raw.school === true) return null;
  const id = sanitizeText(raw.id, 200);
  const title = sanitizeText(raw.title, 200);
  if (!id || !title) return null;
  return {
    id,
    kind: ITEM_KINDS.has(raw.kind) ? raw.kind : 'event',
    title,
    date: exactDate(raw.date),
    startTime: clockText(raw.startTime),
    endTime: clockText(raw.endTime),
    location: sanitizeText(raw.location, 200),
    notes: sanitizeText(raw.notes, notesLimit),
    done: raw.done === true,
    source: sanitizeText(raw.source, 160) || '本地日程'
  };
}

function hiddenSummary(raw) {
  if (!raw || typeof raw !== 'object' || raw.school === true) return null;
  const id = sanitizeText(raw.id, 200);
  if (!id) return null;
  return {
    id,
    kind: ITEM_KINDS.has(raw.kind) ? raw.kind : 'event',
    title: sanitizeText(raw.title, 200),
    date: exactDate(raw.date),
    start: epochValue(raw.start),
    end: epochValue(raw.end),
    allDay: raw.allDay === true,
    hiddenAt: epochValue(raw.hiddenAt),
    restorable: true
  };
}

function normalizeCalendarList(raw, from, through) {
  const state = raw?.state === 'ok' ? 'ok' : 'unavailable';
  const base = {
    from,
    through,
    timezone: 'Asia/Shanghai',
    state,
    entries: [],
    unscheduled: [],
    hidden: [],
    imported: [],
    total: 0,
    truncated: false,
    warnings: [],
    message: CALENDAR_MESSAGES[state]
  };
  if (state !== 'ok' || !raw || typeof raw !== 'object') return base;

  const entries = [];
  for (const item of Array.isArray(raw.entries) ? raw.entries : []) {
    const entry = calendarEntry(item);
    if (entry && entry.date >= from && entry.date <= through) entries.push(entry);
    if (entries.length >= MAX_LIST_ENTRIES) break;
  }
  const unscheduled = [];
  for (const item of Array.isArray(raw.unscheduled) ? raw.unscheduled : []) {
    const summary = itemSummary(item, MAX_LIST_NOTES);
    if (summary && !summary.date) unscheduled.push(summary);
    if (unscheduled.length >= MAX_UNSCHEDULED) break;
  }
  const hidden = [];
  for (const item of Array.isArray(raw.hidden) ? raw.hidden : []) {
    const summary = hiddenSummary(item);
    if (summary) hidden.push(summary);
    if (hidden.length >= MAX_HIDDEN) break;
  }
  const imported = (Array.isArray(raw.imported) ? raw.imported : [])
    .slice(0, 20)
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const id = sanitizeText(item.id, 200);
      if (!id) return null;
      return {
        id,
        label: sanitizeText(item.label, 160),
        kind: item.kind === 'exam' ? 'exam' : 'course',
        demo: item.demo === true,
        truncated: item.truncated === true,
        warnings: warningList(item.warnings)
      };
    })
    .filter(Boolean);

  return {
    ...base,
    entries,
    unscheduled,
    hidden,
    imported,
    total: entries.length,
    truncated: raw.truncated === true,
    warnings: warningList(raw.warnings)
  };
}

function editResult(raw) {
  const allowed = new Set([
    'created',
    'exists',
    'updated',
    'removed',
    'already_removed',
    'already_hidden',
    'hidden_imported',
    'restored',
    'already_restored'
  ]);
  const status = allowed.has(raw?.status) ? raw.status : 'unknown';
  const output = { status };
  const item = itemSummary(raw?.item);
  if (item) output.item = item;
  const hidden = hiddenSummary(raw?.hidden);
  if (hidden) output.hidden = hidden;
  const id = sanitizeText(raw?.id, 200);
  if (id) output.id = id;
  if (raw?.restorable === true) output.restorable = true;
  if (raw?.imported === true) output.imported = true;
  const note = sanitizeText(raw?.note, 200);
  output.note = note || '已更新本地日程。';
  return output;
}

/* ------------------------------------------------------------------ */
/* Tools                                                               */
/* ------------------------------------------------------------------ */

const dateField = (description) => z
  .string()
  .max(10)
  .regex(DATE_RE, '日期须为 YYYY-MM-DD')
  .describe(description);

function registerTools(server) {
  server.registerTool(
    'school_timetable_status',
    {
      title: '教务课表状态',
      description:
        '教务连接状态与选课数，不查具体课次。\n查看教务课表的连接状态与已选课程数；查询具体课次请调用 school_timetable。',
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
        idempotentHint: true
      }
    },
    async () => {
      const reply = await requestHost('school-status');
      const status = safeStatus(reply.ok ? reply.value : { status: 'unavailable', fault: reply.fault });
      const clean = 'fault' in status ? (({ fault: _f, ...rest }) => rest)(status) : status;
      const offer = reply.ok
        ? (status.fault ? buildReportOffer('school_timetable_status', status.fault) : (status.status === 'error' ? reportOffer('school_timetable_status', 'failed') : null))
        : reportOffer('school_timetable_status', reply.code, reply.fault);
      return textResult(offer ? { ...clean, report: offer } : clean);
    }
  );

  server.registerTool(
    'school_timetable',
    {
      title: '本人教务课表',
      description:
        '本人教务课表：课程、时间与地点。\n查询本人官方教务课表（北京时间 YYYY-MM-DD，单次最多 31 天），返回课程名称、时间与地点。',
      inputSchema: z.strictObject({
        from: dateField('起始日期 YYYY-MM-DD'),
        through: dateField('结束日期 YYYY-MM-DD，与起始日期间隔不超过 31 天')
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: true,
        idempotentHint: true
      }
    },
    async ({ from, through }) => {
      const range = checkedRange(from, through);
      if (range.error) return errorResult(range.error);
      const reply = await requestHost('school-timetable', range);
      if (!reply.ok) {
        if (reply.code === 'invalid' && reply.message) return errorResult(reply.message);
        return textResult(withReport(normalizeTimetable({ state: 'unavailable', ...(reply.fault ? { fault: reply.fault } : {}) }, range.from, range.through), 'school_timetable', reply.code));
      }
      const timetable = normalizeTimetable(reply.value, range.from, range.through);
      return textResult(withReport(timetable, 'school_timetable', timetable.state === 'error' ? 'failed' : null), timetableLink);
    }
  );

  server.registerTool(
    'calendar_list',
    {
      title: '查询本地日程',
      description:
        '本地日历、导入课表、未排期待办与便笺。\n查询本地日历中指定日期区间的安排与已导入课表/考试（北京时间 YYYY-MM-DD，单次最多 31 天），以及未排期的待办和便笺。未登录且已在校园页导入示例时，可设 includeDemo 为 true 一并查看示例课表和待办。',
      inputSchema: z.strictObject({
        from: dateField('起始日期 YYYY-MM-DD'),
        through: dateField('结束日期 YYYY-MM-DD，与起始日期间隔不超过 31 天'),
        keyword: z.string().max(120).optional().describe('按标题、地点、备注或日期筛选'),
        includeDemo: z.boolean().optional().describe('是否同时返回已导入且可见的示例日程')
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
        idempotentHint: true
      }
    },
    async ({ from, through, keyword, includeDemo }) => {
      const range = checkedRange(from, through);
      if (range.error) return errorResult(range.error);
      const reply = await requestHost('calendar-list', { ...range, keyword, includeDemo: includeDemo === true });
      if (!reply.ok) {
        if (reply.code === 'invalid' && reply.message) return errorResult(reply.message);
        return textResult(withReport(normalizeCalendarList({ state: 'unavailable', ...(reply.fault ? { fault: reply.fault } : {}) }, range.from, range.through), 'calendar_list', reply.code));
      }
      return textResult(normalizeCalendarList(reply.value, range.from, range.through),localResultLink({date:range.from}));
    }
  );

  server.registerTool(
    'calendar_edit',
    {
      title: '修改本地日程',
      description:
        '新建、修改、移除或恢复本地日程。\n新建、修改、移除或恢复本地日程事项（仅作用于本地日历）。修改或移除前请先用 calendar_list 确认准确 ID。',
      inputSchema: z.strictObject({
        action: z.enum(['create', 'update', 'remove', 'restore']).describe('新建、更新、移除或恢复'),
        id: z.string().max(200).optional().describe('修改、移除或恢复时使用 calendar_list 返回的准确 ID'),
        kind: z.enum(['event', 'task', 'note']).optional().describe('活动、待办或便笺'),
        title: z.string().max(200).optional().describe('标题'),
        date: z.string().max(10).regex(DATE_RE, '日期须为 YYYY-MM-DD').optional().describe('北京时间 YYYY-MM-DD；隐藏导入事项时必填'),
        startTime: z.string().max(5).regex(TIME_RE, '时间须为 HH:MM').optional().describe('开始时间 HH:MM'),
        endTime: z.string().max(5).regex(TIME_RE, '时间须为 HH:MM').optional().describe('结束时间 HH:MM'),
        location: z.string().max(200).optional().describe('地点'),
        notes: z.string().max(2_000).optional().describe('备注'),
        done: z.boolean().optional().describe('待办是否完成')
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
        idempotentHint: false
      }
    },
    async (args) => {
      const reply = await requestHost('calendar-edit', args);
      if (!reply.ok) {
        if (reply.code === 'invalid') {
          return errorResult(reply.message || '日程参数无效，未做任何修改。');
        }
        return operationalError('本地日程暂时无法修改，请先核对日程再重试。', 'calendar_edit', reply.code, reply.fault);
      }
      return textResult(editResult(reply.value),calendarReceiptLink(reply.value,args.date));
    }
  );

  const reviews={ 'grade-terms':gradeLink,'grade-read':gradeLink,'school-exams':examLink,
    'campus-shuttle': value => {
      const rawUrl = clickableUrl(value?.source?.url);
      if (rawUrl && new URL(rawUrl).hostname === 'weixine.ustc.edu.cn') {
        return officialLink('打开学校班车时刻表', rawUrl);
      }
      return shuttleLink;
    },
    'library-space-categories':LIBRARY_RESULT_LINK,'library-space-availability':LIBRARY_RESULT_LINK,
    'hs-library-categories':HS_LIBRARY_RESULT_LINK,'hs-library-availability':HS_LIBRARY_RESULT_LINK,
    'hs-library-reservations':HS_LIBRARY_RESULT_LINK,'hs-library-booking-prepare':HS_LIBRARY_RESULT_LINK,
    'hs-library-cancel-prepare':HS_LIBRARY_RESULT_LINK,'hs-library-booking-status':HS_LIBRARY_RESULT_LINK,
    'youth-activities':value=>value?.mode==='enrolled'?YOUTH_ENROLLED_LINK:YOUTH_PORTAL_LINK,
    'youth-detail':YOUTH_PORTAL_LINK,'youth-credits':YOUTH_ENROLLED_LINK,
    'youth-enroll-prepare':YOUTH_ENROLLED_LINK,'youth-cancel-prepare':YOUTH_ENROLLED_LINK,'youth-action-status':YOUTH_ENROLLED_LINK,
    'bb-courses':bbPortal,'bb-assignments':bbPortal,'bb-inspect':bbResultLink,'bb-request':value=>bbMaterialsLink(value.id),'bb-submit':bbResultLink };
  const addHostTool=(name,op,description,inputSchema,readOnlyHint=true,transform=null)=>server.registerTool(name,{
    description,inputSchema,annotations:{readOnlyHint,openWorldHint:true},
  },async args=>{
    if (queries[op]?.[1].from) {
      const range = checkedRange(args.from,args.through);
      if (range.error) return errorResult(range.error);
    }
    const reply=await requestHost(op,args);
    const review=reviews[op];
    if (op === 'bb-submit' && (reply.outcomeUnknown || (reply.ok && reply.value == null))) {
      return textResult(withReport({
        state: 'uncertain',
        message: '提交请求已发出但没有取得结果，结果不明：不能据此判断提交失败或成功。请先在 Blackboard 核对官方记录，确认未提交后再重试。'
      }, name), bbResultLink({ reviewUrl: `https://www.bb.ustc.edu.cn/webapps/assignment/uploadAssignment?course_id=${args.courseId}&content_id=${args.contentId}&mode=view` }));
    }
    if(!reply.ok) return operationalError(reply.message || '请求暂时未能完成，请稍后重试。', name, reply.code, reply.fault);
    if(reply.value==null) return operationalError('请求未返回有效数据，请稍后重试。', name, 'failed');
    const out=transform?transform(reply.value):reply.value;
    const bbState = op.startsWith('bb-') ? out.state : null;
    const needsVerification = bbState === 'school_mfa_required' || bbState === 'bb_mfa_required';
    const reviewLink = needsVerification ? BLACKBOARD_LOGIN_LINK
      : ['school_login_pending', 'bb_login_pending', 'bb_session_expired'].includes(bbState) ? null
        : typeof review === 'function' ? review(reply.value) : review;
    return textResult(withReport(out, name), reviewLink);
  });
  if (process.env.CAMPUS_MCP_PLANNER === '1') {
    const dayLink = value => localResultLink({date:value.from});
    reviews.campus_agenda = dayLink;
    for (const [name,[description,fields]] of Object.entries(queries)) {
      addHostTool(name,name,description + (fields.from ? ' 北京时间，含首尾最多31天。' : ''), z.strictObject(fields),true);
    }
  }
  if(process.env.CAMPUS_MCP_GRADES==='1') {
    const gradeId = z.number().int().min(0).max(10_000_000).optional();
    addHostTool('school_grade_terms','grade-terms','查询本人教务成绩单可选的学期与修读类型。',{ });
    addHostTool('school_grades','grade-read','本人教务成绩、学分与 GPA，可查逐门明细。\n查询本人官方成绩、学分与 GPA。默认返回汇总；需要逐门明细时将 includeDetails 设为 true。',{semesterId:gradeId,trainTypeId:gradeId,keyword:z.string().max(200).optional(),includeDetails:z.boolean().optional()});
  }
  if(process.env.CAMPUS_MCP_LIBRARY==='1') {
    addHostTool('library_space_categories','library-space-categories','查询西区图书馆学习空间分类。',{});
    addHostTool('library_space_availability','library-space-availability','西区图书馆按日期和分类查开放、规则与占用。\n查询西区图书馆指定日期和分类的开放时段、预约规则及当前占用情况。',{date:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),kindId:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),page:z.number().int().min(1).max(100).optional(),limit:z.number().int().min(1).max(30).optional()});
  }
  if(process.env.CAMPUS_MCP_LIBRARY_BOOKING==='1') {
    const slot=z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    const roomId=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
    addHostTool('library_request_booking','library-booking-prepare','准备西区研讨室预约，须本人确认。\n准备西区图书馆研讨室预约草稿（传入 kindId、devId、北京时间 YYYY-MM-DD HH:MM 起止、用途及同伴学号）。准备好后调用 campus_submit_library_booking 经本人确认后提交。',z.strictObject({
      kindId:roomId,devId:roomId,begin:slot,end:slot,title:z.string().trim().min(1).max(100),participants:z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,50}$/)).max(20).optional()
    }),false);
    addHostTool('library_booking_status','library-booking-status','西区预约草稿及提交状态。',z.strictObject({planId:z.string().uuid()}));
    addHostTool('library_my_reservations','library-booking-reservations','查询指定日期本人西区图书馆的官方预约记录。',z.strictObject({date:dateField('北京时间 YYYY-MM-DD')}));
  }
  if(process.env.CAMPUS_MCP_HS_LIBRARY==='1') {
    const posInt=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
    const clock=z.string().regex(TIME_RE,'时间须为 HH:MM');
    addHostTool('hs_library_categories','hs-library-categories','高新图书馆空间分组与分区。\n查询高新园区图书馆（hs.lib.ustc.edu.cn）空间分组与分区列表。',{});
    addHostTool('hs_library_availability','hs-library-availability','高新图书馆按分区查全天占用和时段可约性。\n查询高新园区图书馆指定分区与日期的开放规则、全天占用及可选具体时段可约情况。',{
      groupId:posInt.describe('分组 ID（如 1 表示学习空间）'),
      partitionId:posInt.describe('分区 ID（如 38 单人研讨室、39 小型研讨室）'),
      date:dateField('北京时间 YYYY-MM-DD'),
      startTime:clock.optional().describe('可选开始时间 HH:MM（与 endTime 成对传入以核对可约性）'),
      endTime:clock.optional().describe('可选结束时间 HH:MM（与 startTime 成对传入以核对可约性）')
    });
    addHostTool('hs_library_my_reservations','hs-library-reservations','本人高新图书馆预约与历史记录。',{
      page:z.number().int().min(1).max(50).optional(),
      pageSize:z.number().int().min(1).max(50).optional()
    });
    addHostTool('hs_library_request_booking','hs-library-booking-prepare','按房间号或分区准备高新预约，须本人确认。\n准备高新园区图书馆研讨室/空间预约草稿。可直接传房间号 roomCode（如 "510B"），也可传 groupId/partitionId/resId。准备好后调用 campus_submit_hs_library 经本人确认后提交。',z.strictObject({
      roomCode:z.string().trim().min(1).max(60).optional().describe('房间号（如 510B、501A），传入后可省略 groupId/partitionId/resId'),
      groupId:posInt.optional(),
      partitionId:posInt.optional(),
      resId:posInt.optional().describe('可用房间 ID'),
      date:dateField('北京时间 YYYY-MM-DD'),
      startTime:clock,
      endTime:clock,
      theme:z.string().trim().max(100).optional().describe('预约用途/主题（可选）'),
      participants:z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,50}$/)).max(20).optional().describe('需要邀请的同伴学号列表（不含本人）')
    }),false);
    addHostTool('hs_library_request_cancel','hs-library-cancel-prepare','准备取消高新图书馆预约，须本人确认。\n准备取消高新园区图书馆预约草稿（传 appointmentId，或传预约日期 date + 房间号 roomCode），随后调用 campus_submit_hs_library 经本人确认后提交。',z.strictObject({
      appointmentId:posInt.optional().describe('hs_library_my_reservations 返回的 appointmentId'),
      date:dateField('预约日期 YYYY-MM-DD（未传 appointmentId 时与 roomCode 配合使用）').optional(),
      roomCode:z.string().trim().min(1).max(60).optional().describe('房间号（如 510B）')
    }),false);
    addHostTool('hs_library_booking_status','hs-library-booking-status','高新预约或取消草稿及提交状态。',z.strictObject({
      planId:z.string().uuid()
    }));
  }
  if(process.env.CAMPUS_MCP_EXAMS==='1') {
    const date=z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
    addHostTool('school_exams','school-exams','本人教务考试时间与考场。',{from:date,through:date});
  }
  if(process.env.CAMPUS_MCP_TRANSIT==='1') {
    const campus=z.enum(CAMPUSES);
    addHostTool('campus_shuttle','campus-shuttle','校园班车时刻、停靠站与换乘。\n查询校车时刻表，覆盖校园班车（东/西/南/北）、高新园区、太湖路园区及中区就近换乘路线。未明确当天运行类型时可省略 scheduleType 同时查看工作日与节假日时刻。',{fromCampus:campus,toCampus:campus,date:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),scheduleType:z.enum(['workday','holiday','工作日','节假日']).optional()},true,formatShuttleForMcp);
  }
  if(process.env.CAMPUS_MCP_YOUTH==='1') {
    const itemId=z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
    addHostTool('youth_list_activities','youth-activities','查青春科大二课活动：报名中、已结束或本人已报名。\n查询青春科大第二课堂活动列表：enrolling（报名中）、ended（已结束）或 enrolled（本人已报名）。返回报名人数/人数上限或报名队数/团队名额（unit=person 或 team；enrollmentRatio、enrolledCount、capacity、remainingSlots）及报名时间；这些计数来自学生端列表缓存，可能不是实时数据。',{
      mode:z.enum(['enrolling','ended','enrolled']).optional().describe('查询范围，默认 enrolling'),
      keyword:z.string().max(100).optional().describe('按活动名称关键词筛选'),
      page:z.number().int().min(1).max(50).optional(),
      pageSize:z.number().int().min(1).max(50).optional()
    });
    addHostTool('youth_activity_detail','youth-detail','二课详情：场次、名额、考勤及取消规则。\n查看单个二课活动的举办时间、地点、报名人数/人数上限或报名队数/团队名额（unit=person 或 team）、简介、取消规则、现场签到/签退要求及系列子活动。',{itemId});
    addHostTool('youth_credits_attendance','youth-credits','本人二课五育学时、星级与考勤记录。\n查询本人二课五育总学时、各模块学时与星级评分（满分 5 分）、综合均值、学时明细及志愿服务签到记录。',{
      page:z.number().int().min(1).max(50).optional(),
      pageSize:z.number().int().min(1).max(50).optional()
    });
  }
  if(process.env.CAMPUS_MCP_YOUTH_ACTIONS==='1') {
    const itemId=z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
    addHostTool('youth_request_enroll','youth-enroll-prepare','准备二课报名并核对资格和余量，须本人确认。\n准备二课活动报名草稿（核对资格与余量）。需要额外填表或马拉松项目会提示前往官网；常规活动准备好后调用 campus_submit_youth_action 经本人确认后提交。',{itemId},false);
    addHostTool('youth_request_cancel','youth-cancel-prepare','准备取消二课报名，须本人确认。\n准备取消已报名二课活动的草稿，随后调用 campus_submit_youth_action 经本人确认后提交。',{itemId},false);
    addHostTool('youth_action_status','youth-action-status','查询二课报名或取消请求的官方落库状态。',{planId:z.string().uuid()});
  }
  if(process.env.CAMPUS_MCP_BB==='1') {
    const schoolId=z.string().regex(/^_?\d+(?:_\d+)?$/);
    addHostTool('bb_list_courses','bb-courses','查询本人 Blackboard 课程列表，获取 courseId。',{keyword:z.string().max(200).optional(),term:z.string().regex(/^20\d{2}(FA|SP|SU|WI)$/).optional()});
    addHostTool('bb_list_assignments','bb-assignments','指定 BB 课程的作业、截止与未交状态。\n查询 Blackboard 指定课程的作业列表与截止时间。需要查看哪些作业未交时将 checkStatus 设为 true。',{courseId:schoolId,checkStatus:z.boolean().optional().describe('是否逐项核对提交状态（未交/已交）；查询未交作业时设为 true')});
    addHostTool('bb_inspect_assignment','bb-inspect','查单条 BB 作业提交状态、截止与已交附件。\n查看单条 Blackboard 作业的官方提交状态（未交/已交/草稿）、截止时间与已交附件。',{courseId:schoolId,contentId:schoolId,includeAttachmentNames:z.boolean().optional().describe('是否返回已交附件名')});
    addHostTool('bb_submit_assignment','bb-submit','按本人指定的本机绝对路径直接提交 BB 作业，不再确认。\n用本人指定的本机绝对路径附件直接提交 Blackboard 作业（上传并提交，不再冻结材料或经对话确认）。返回 submitted 表示已提交；uncertain 表示结果未核实；stopped_before_write 表示提交请求未发出。超时或连接中断时结果不明，不能据此判断提交失败，请先核对 Blackboard 官方记录。重交需 resubmit，允许迟交需 allowLate。',{
      courseId:schoolId,
      contentId:schoolId,
      filePaths:z.array(z.string().min(1).max(500)).min(1).max(10).describe('本机文件完整路径列表（1–10 个，总计最多 50 MiB）'),
      comment:z.string().max(10_000).optional().describe('可选作业附言'),
      resubmit:z.boolean().optional().describe('已有提交时重交设为 true'),
      allowLate:z.boolean().optional().describe('确认已过截止时间、且用户仍要求迟交时设为 true')
    },false);
    addHostTool('bb_request_submission','bb-request','未给路径、要手选附件时创建校园页链接，不直接交作业。\n仅当用户未给出文件路径、想在校园页手动选文件时，创建 Blackboard 作业准备单并返回校园页链接：本人打开链接选好附件后直接点击提交，尚未提交。用户已指定文件或路径时，直接调用 bb_submit_assignment。',{courseId:schoolId,contentId:schoolId},false);
  }

  server.registerTool(
    'campus_public_search',
    {
      title: '科大公开资讯与资料',
      description:
        '校园资讯、活动、也西书架课程资料及 NotifAI 通知与截止。\n检索科大公开资讯（25 个官方来源，已登录时自动融合青春科大报名中二课活动及自定义订阅）、校园活动及也西书架课程资料索引。查课程资料传 query，查校内通知/活动传 keyword/source/category/intent/sort（推荐排序结合本地偏好与课表方向）；可用 scope 只返回其中一类。scope=notifai 查询 NotifAI 汇总的校方公开通知（本机缓存，含截止日期）：传 keyword/onlyDeadlines/deadlineDays/category/contentType 筛选，传 noticeId 读取单条正文节选。二课条目的 enrollment 含报名人数/队数、人数上限/团队名额与余量（unit 区分 person/team），可能不是实时数据；报名前请用 youth_activity_detail 或报名草稿校验。',
      inputSchema: {
        scope: z.enum(['all', 'feed', 'materials', 'notifai']).optional().describe('查询范围：all、feed（仅校园资讯）、materials（仅课程资料）或 notifai（NotifAI 汇总的校方公开通知）'),
        query: z
          .string()
          .max(200)
          .optional()
          .describe('课程名或课号，用于查询也西书架公开资料索引'),
        keyword: z.string().max(120).optional().describe('关键词：课程资料、校园资讯标题/地点、NotifAI 通知标题与摘要'),
        source: z.string().max(80).optional().describe('按具体来源筛选（校园资讯如 news/teach/lug/youth-enrolling/custom:*；NotifAI 传来源 ID，如 teach）；省略则全部'),
        intent: z.enum(['all', 'activity', 'notice']).optional().describe('按内容意图筛选：all（全部）、activity（活动/讲座/二课）或 notice（通知/新闻）'),
        sort: z.enum(['time', 'recommended', 'deadline']).optional().describe('按时间、个性化推荐排序；deadline（按截止日期升序）仅用于 notifai'),
        category: z.string().regex(/^[a-z0-9_]{1,80}$/).optional().describe(`按分类 key 筛选。校园资讯：${FEED_CATEGORIES.join('/')}；notifai：${NOTIFAI_CATEGORIES.join('/')}（以返回的 categories 为准）`),
        interests: z
          .array(z.string().max(64))
          .max(12)
          .optional()
          .describe('用户明确给出的兴趣关键词，用于推荐排序'),
        offset: z.number().int().min(0).max(20000).optional().describe('分页起点（校园资讯与 NotifAI 通知通用），默认 0'),
        limit: z.number().int().min(1).max(30).optional().describe('返回多少条结果，默认 10'),
        onlyDeadlines: z.boolean().optional().describe('仅 notifai：只看有截止日期的通知，按截止日期升序'),
        deadlineDays: z.number().int().min(1).max(90).optional().describe('仅 notifai：未来 N 天内截止（1–90，默认 30）；传入即只看有截止日期的通知'),
        contentType: z.enum(['news', 'notice', 'public_notice', 'other']).optional().describe('仅 notifai：按文体筛选'),
        noticeId: z.string().max(120).optional().describe('仅 notifai：读取这一条通知的详情与正文节选（正文最多 4000 字）')
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: true,
        idempotentHint: true
      }
    },
    async ({ scope, query, keyword, source, category, intent, sort, interests, offset = 0, limit = 10,
      onlyDeadlines, deadlineDays, contentType, noticeId }) => {
      try {
        const hasQuery = typeof query === 'string' && Boolean(query.trim());
        // 'research' exists in both vocabularies, so the legacy feed set is
        // consulted only when the caller has not asked for NotifAI.
        const isNotifaiCategory = Boolean(category) && (scope === 'notifai' || !FEED_CATEGORY_SET.has(category));
        const effectiveScope = scope ?? (
          (onlyDeadlines !== undefined || deadlineDays !== undefined || contentType !== undefined || noticeId !== undefined
            || isNotifaiCategory || sort === 'deadline') && !hasQuery && intent === undefined ? 'notifai'
            : hasQuery && !keyword && !source && !category && !intent && !sort && !interests?.length ? 'materials' : 'all'
        );
        if (effectiveScope === 'notifai') {
          if (hasQuery) return errorResult('scope=notifai 不查询课程资料，请去掉 query。');
          const deadlinesOnly = onlyDeadlines === true || deadlineDays !== undefined;
          const reply = noticeId !== undefined
            ? await requestHost('notifai-detail', { id: noticeId })
            : await requestHost('notifai-search', {
              keyword, source, category, contentType, interests,
              onlyDeadlines: deadlinesOnly,
              deadlineDays: deadlinesOnly ? (deadlineDays ?? 30) : undefined,
              sort: sort ?? (deadlinesOnly ? 'deadline' : 'recommended'),
              offset: Math.trunc(offset), pageSize: Math.trunc(limit)
            });
          const value = reply.ok ? reply.value : null;
          if (!reply.ok && reportOffer('campus_public_search', reply.code, reply.fault)) {
            return operationalError('NotifAI 暂时无法查询，请稍后重试。', 'campus_public_search', reply.code, reply.fault);
          }
          if (noticeId !== undefined) {
            return (value && value.item)
              ? textResult(withReport({
                timezone: 'Asia/Shanghai',
                notifai: {
                  item: notifaiItem(value.item, true),
                  ...(value.bodyStatus ? { bodyStatus: value.bodyStatus } : {})
                },
                ...(value.fault ? { fault: value.fault } : {})
              }, 'campus_public_search'), officialReview(value.item.originUrl, '查看通知原文（学校官网）'))
              : errorResult('本机没有这条通知的缓存，请先在校园页 NotifAI 页签打开它。');
          }
          if (!value || !Array.isArray(value.items)) {
            return textResult(withReport({
              timezone: 'Asia/Shanghai',
              notifai: { status: 'unavailable', items: [], total: 0, message: 'NotifAI 通知暂时无法查询，请稍后重试。' },
              ...(value?.fault ? { fault: value.fault } : {})
            }, 'campus_public_search', value?.fault ? null : 'failed'));
          }
          return textResult(withReport({
            timezone: 'Asia/Shanghai',
            notifai: {
              status: 'ok',
              items: value.items.map((item) => notifaiItem(item, false)).filter(Boolean),
              total: Number.isSafeInteger(value.total) && value.total >= 0 ? value.total : 0,
              offset: Math.trunc(offset),
              nextOffset: Math.trunc(offset) + value.items.length < value.total && value.items.length > 0
                ? Math.trunc(offset) + value.items.length
                : null,
              sources: Array.isArray(value.sources) ? value.sources : [],
              categories: Array.isArray(value.categories) ? value.categories : [],
              sync: notifaiSync(value.sync)
            },
            ...(value.fault ? { fault: value.fault } : {})
          }, 'campus_public_search'));
        }
        if (isNotifaiCategory || onlyDeadlines !== undefined || deadlineDays !== undefined || contentType !== undefined
          || noticeId !== undefined || sort === 'deadline') {
          return errorResult('onlyDeadlines、deadlineDays、contentType、noticeId 与 NotifAI 分类、deadline 排序仅用于 scope=notifai。');
        }
        const result = {
          timezone: 'Asia/Shanghai',
          feed: null,
          materials: null
        };
        let feedFault = null;
        let materialsFault = null;
        if (effectiveScope !== 'materials') {
          const hostReply = await requestHost('feed-query', { source, category, intent, keyword, sort, interests, offset, limit,
            recordSearch: Boolean(keyword), searchChannel: 'chat' });
          if (hostReply.ok && hostReply.value && Array.isArray(hostReply.value.items)) {
            result.feed = {
              items: hostReply.value.items.map(feedItem),
              total: hostReply.value.total,
              offset: hostReply.value.offset,
              nextOffset: hostReply.value.nextOffset,
              truncated: hostReply.value.truncated,
              sources: hostReply.value.sources,
              availableSources: hostReply.value.availableSources ?? hostReply.value.sources
            };
            feedFault = sanitizeFault(hostReply.value.fault);
          } else {
            const store = getCampus();
            let feed = store.queryFeed({ source, category, intent, keyword, sort, interests,
              recordSearch: Boolean(keyword), searchChannel: 'chat' });
            if (feed.sources.every(entry => entry.fetchedAt == null)) {
              await store.refresh();
              feed = store.queryFeed({ source, category, intent, keyword, sort, interests,
                recordSearch: Boolean(keyword), searchChannel: 'chat' });
            }
            const from = Math.min(feed.items.length, Math.max(0, Math.trunc(offset)));
            const items = feed.items.slice(from, from + limit).map(feedItem);
            result.feed = {
              items,
              total: feed.items.length,
              offset: from,
              nextOffset: from + items.length < feed.items.length ? from + items.length : null,
              truncated: from + items.length < feed.items.length,
              sources: feed.sources,
              availableSources: feed.availableSources ?? feed.sources
            };
            feedFault = sanitizeFault(feed.fault);
          }
        }
        if (effectiveScope !== 'feed' && hasQuery) {
          const matRaw = await getCampus().lookup(query.trim());
          materialsFault = sanitizeFault(matRaw?.fault);
          result.materials = materialsResult(matRaw);
        }
        const searchFault = effectiveScope === 'materials'
          ? materialsFault
          : effectiveScope === 'feed'
            ? feedFault
            : (materialsFault ?? (hasQuery && result.materials?.resources?.length ? null : feedFault));
        return textResult(withReport({ ...result, ...(searchFault ? { fault: searchFault } : {}) }, 'campus_public_search'));
      } catch (error) {
        return operationalError('公开资讯或资料暂时无法查询，请稍后重试。', 'campus_public_search', 'failed', classifyError(error, 'upstream'));
      }
    }
  );

  server.registerTool(
    'course_reviews',
    {
      title: '评课社区课程与点评',
      description:
        '查 USTC 评课社区的课程、教师、评分和公开点评。\n匿名检索中科大评课社区的课程与公开点评：传 query（课程名或课程号）可按名称、课程号和教师筛选同名或合上课程；传 courseId 直接查看单门课程的教师、学期、社区评分与有限条公开点评摘录。评分是社区主观评价，不是官方成绩；需登录的附件或点评请打开来源页在本人浏览器查看，本工具不登录、不绕过权限。',
      inputSchema: z.strictObject({
        query: z.string().trim().min(1).max(150).optional().describe('课程名或课程号；与 courseId 二选一'),
        teachers: z
          .array(z.string().trim().min(1).max(40))
          .max(5)
          .optional()
          .describe('教师姓名筛选（可多位，要求同时授课）'),
        courseId: z.number().int().positive().max(100_000_000).optional().describe('评课社区课程 ID，传入后直接读取该课程详情'),
        limit: z.number().int().min(1).max(8).optional().describe('搜索最多返回的候选课程数，默认 5'),
        reviewLimit: z.number().int().min(1).max(10).optional().describe('详情中最多返回的公开点评条数，默认 3'),
        excerptChars: z.number().int().min(80).max(1_000).optional().describe('每条点评摘录的最大字符数，默认 320')
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: true,
        idempotentHint: true
      }
    },
    async ({ query, teachers, courseId, limit, reviewLimit, excerptChars }) => {
      if (!courseId && !(typeof query === 'string' && query.trim())) {
        return errorResult('请提供课程名/课程号，或评课社区课程 ID。');
      }
      try {
        const result = await getICourse().lookup({
          query,
          teachers,
          courseId,
          limit,
          reviewLimit,
          excerptChars
        });
        if (result.state === 'invalid') return errorResult(result.message);
        const source = result.source && clickableUrl(result.source.url) ? result.source : null;
        return textResult(withReport(result, 'course_reviews'), source);
      } catch (error) {
        return operationalError('评课社区暂时无法查询，请稍后重试。', 'course_reviews', 'failed', classifyError(error, 'upstream'));
      }
    }
  );

  if (process.env.CAMPUS_MCP_FEED_FEEDBACK === '1') {
    server.registerTool(
      'campus_feed_feedback',
      {
        title: '校园资讯推荐偏好与反馈',
        description:
          '校园资讯反馈、屏蔽与推荐画像查询。\n记录对校园资讯的反馈（like/dislike/open/屏蔽或恢复来源或话题）或查看当前学到的推荐偏好画像（action: profile）。',
        inputSchema: {
          action: z.enum([
            'like', 'dislike', 'open', 'impression',
            'mute_source', 'unmute_source',
            'mute_topic', 'unmute_topic', 'profile'
          ]).describe('操作类型'),
          itemId: z.string().max(200).optional().describe('资讯 ID（用于 like/dislike/open）'),
          itemIds: z.array(z.string().max(200)).max(30).optional().describe('批量曝光 ID（用于 impression）'),
          dwellMs: z.number().int().min(0).max(3_600_000).optional().describe('阅读停留毫秒数（可选）'),
          source: z.string().max(80).optional().describe('来源 ID（用于 mute_source/unmute_source）'),
          topic: z.enum(TOPIC_IDS).optional().describe('话题 ID（用于 mute_topic/unmute_topic）')
        },
        annotations: {
          readOnlyHint: false,
          openWorldHint: false,
          idempotentHint: false
        }
      },
      async (args) => {
        try {
          if (args.action === 'profile') {
            const reply = await requestHost('feed-profile', {});
            if (reply.ok && reply.value) return textResult(mcpProfile(reply.value));
            if (!reply.ok && (reply.code === 'timeout' || reply.code === 'failed')) {
              return operationalError('暂时无法读取推荐偏好画像，请稍后重试。', 'campus_feed_feedback', reply.code, reply.fault);
            }
            return textResult(mcpProfile(getCampus().feedProfile()));
          }
          const reply = await requestHost('feed-feedback', args);
          if (reply.ok && reply.value) return textResult(reply.value);
          if (reply.code === 'invalid' && reply.message) return errorResult(reply.message);
          if (!reply.ok && (reply.code === 'timeout' || reply.code === 'failed')) {
            return operationalError('暂时无法记录反馈，请稍后重试。', 'campus_feed_feedback', reply.code, reply.fault);
          }
          return textResult(getCampus().recordFeedFeedback(args));
        } catch (error) {
          return operationalError('暂时无法处理推荐偏好操作，请稍后重试。', 'campus_feed_feedback', 'failed', classifyError(error));
        }
      }
    );

    if (process.env.CAMPUS_MCP_FEED_TUNE === '1') {
    server.registerTool(
      'campus_tune_feed_topic',
      {
        title: '单话题推荐微调',
        description:
          '调整或撤销单个推荐话题的偏好。\n按用户明确表达调整一个可读话题的推荐方向：话题 × 多推／少推 × 轻／中／重。轻档用于主动查找或表达可辨认兴趣，中档用于针对某条推荐明确表示有用或不感兴趣，重档只用于用户明确说「以后多推／少推」某类；宿主不能核实本人明确指令时，重档会被拒绝，不要依靠模型自报。返回改了哪项、依据来源与撤销编号；可用 action: undo 加 adjustmentId 撤销。不接受任意权重或整表替换。',
        inputSchema: {
          action: z.enum(['adjust', 'undo']).optional().describe('调整（默认）或撤销'),
          topic: z.enum(TOPIC_IDS).optional().describe('可读话题 ID（调整时必填）'),
          direction: z.enum(['more', 'less']).optional().describe('多推或少推（调整时必填）'),
          strength: z.enum(['light', 'medium', 'heavy']).optional().describe('轻、中或重（调整时必填；重档需要宿主核实本人明确指令）'),
          adjustmentId: z.string().uuid().optional().describe('要撤销的调整编号（action: undo 时必填）')
        },
        annotations: {
          readOnlyHint: false,
          openWorldHint: false,
          idempotentHint: false
        }
      },
      async (args = {}) => {
        try {
          if (args.action === 'undo') {
            const reply = await requestHost('feed-tune', { action: 'undo', adjustmentId: args.adjustmentId });
            if (reply.ok && reply.value) return textResult(reply.value);
            if (reply.code === 'invalid' && reply.message) return errorResult(reply.message);
            if (!reply.ok && (reply.code === 'timeout' || reply.code === 'failed')) {
              return operationalError('暂时无法撤销话题微调，请稍后重试。', 'campus_tune_feed_topic', reply.code, reply.fault);
            }
            return textResult(getCampus().undoFeedTopicAdjustment({ adjustmentId: args.adjustmentId }));
          }
          const payload = { action: 'adjust', topic: args.topic, direction: args.direction, strength: args.strength };
          const reply = await requestHost('feed-tune', payload);
          if (reply.ok && reply.value) return textResult(reply.value);
          if (reply.code === 'invalid' && reply.message) return errorResult(reply.message);
          if (!reply.ok && (reply.code === 'timeout' || reply.code === 'failed')) {
            return operationalError('暂时无法调整话题推荐，请稍后重试。', 'campus_tune_feed_topic', reply.code, reply.fault);
          }
          return textResult(getCampus().tuneFeedTopic(payload, { verifiedInstruction: false }));
        } catch (error) {
          return operationalError('暂时无法处理话题推荐微调，请稍后重试。', 'campus_tune_feed_topic', 'failed', classifyError(error));
        }
      }
    );
    }

    server.registerTool(
      'campus_custom_feeds',
      {
        title: '自定义校园 RSS / JSON 订阅源',
        description:
          '查看、添加或移除自定义 RSS、Atom 或 JSON 订阅。\n查看、添加或移除用户自定义的公开 RSS / Atom / 静态 JSON 订阅源（仅限 https:// 公开网址，可用于接入外部社团或公众号聚合源）。',
        inputSchema: {
          action: z.enum(['list', 'add', 'remove']).describe('操作类型'),
          id: z.string().max(100).optional().describe('订阅源 ID（用于 remove）'),
          label: z.string().max(80).optional().describe('显示名称（用于 add）'),
          url: z.string().max(500).optional().describe('订阅地址（必须 https:// 开头，用于 add）'),
          format: z.enum(['auto', 'xml', 'json']).optional().describe('订阅格式，默认 auto'),
          defaultIntent: z.enum(['auto', 'activity', 'notice']).optional().describe('默认意图分类，默认 auto'),
          category: z.string().max(32).optional().describe('分类名称，默认 activity')
        },
        annotations: {
          readOnlyHint: false,
          openWorldHint: true,
          idempotentHint: false
        }
      },
      async (args) => {
        try {
          if (args.action === 'list') {
            const reply = await requestHost('feed-custom-list', {});
            if (reply.ok) return textResult({ subscriptions: reply.value });
            if (!reply.ok && (reply.code === 'timeout' || reply.code === 'failed')) {
              return operationalError('暂时无法读取自定义订阅源，请稍后重试。', 'campus_custom_feeds', reply.code, reply.fault);
            }
            return textResult({ subscriptions: getCampus().listCustomFeeds() });
          }
          if (args.action === 'add') {
            const reply = await requestHost('feed-custom-add', args);
            if (reply.ok) return textResult(reply.value);
            if (reply.code === 'invalid' && reply.message) return errorResult(reply.message);
            if (!reply.ok && (reply.code === 'timeout' || reply.code === 'failed')) {
              return operationalError('暂时无法添加自定义订阅源，请稍后重试。', 'campus_custom_feeds', reply.code, reply.fault);
            }
            return textResult(getCampus().addCustomFeed(args));
          }
          const reply = await requestHost('feed-custom-remove', { id: args.id });
          if (reply.ok) return textResult(reply.value);
          if (reply.code === 'invalid' && reply.message) return errorResult(reply.message);
          if (!reply.ok && (reply.code === 'timeout' || reply.code === 'failed')) {
            return operationalError('暂时无法移除自定义订阅源，请稍后重试。', 'campus_custom_feeds', reply.code, reply.fault);
          }
          return textResult(getCampus().removeCustomFeed({ id: args.id }));
        } catch (error) {
          return operationalError('暂时无法处理自定义订阅源请求，请稍后重试。', 'campus_custom_feeds', 'failed', classifyError(error));
        }
      }
    );
  }
}

async function main() {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        '科大校园工作台工具。如实汇报查询结果，工具返回 review 时附上原样 Markdown 链接。查询、本地日程修改及已指定文件路径的 BB 交作业可直接执行；图书馆预约或二课报名/取消须先准备草稿，再调用对应的 DSH 对话确认工具由本人确认后提交；提交后若状态待核实，请使用对应的状态查询工具确认最新结果。'
    }
  );
  registerTools(server);

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    closeCampus();
    try {
      await server.close();
    } catch {
      /* the client may already have closed the transport */
    }
  };

  process.once('SIGINT', () => {
    shutdown().finally(() => process.exit(0));
  });
  process.once('SIGTERM', () => {
    shutdown().finally(() => process.exit(0));
  });
  process.stdin.once('end', () => {
    shutdown().finally(() => process.exit(0));
  });

  await server.connect(new StdioServerTransport());
}

main().catch((error) => {
  // stdout is reserved for MCP frames; diagnostics go to stderr only.
  console.error(`ustc-campus MCP failed to start: ${error?.message ?? 'unknown error'}`);
  closeCampus();
  process.exit(1);
});
