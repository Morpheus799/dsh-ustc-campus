/**
 * Read-only personal exam-arrangement reader for the USTC EAMS (jw.ustc.edu.cn).
 *
 * Network access happens only through the dedicated school BrowserContext the
 * owner supplies via `withSchoolContext(operation)`.  This module never creates
 * a browser, never reads cookies or credentials, and never returns a cookie,
 * URL containing the student's internal number, or other private identifier.
 *
 * Upstream contract (cross-checked against USTC-XeF2/pyustc@62c02d8, 2026-11-22,
 * and Life-USTC/client-core@00b699f):
 *   GET /for-std/course-table
 *       -> redirects to a course-table URL whose final path segment is the
 *          authenticated student's numeric EAMS id.  The id is used locally for
 *          the next fixed request and is never exported.
 *   GET /for-std/exam-arrange/info/<student id>
 *       -> HTML fragment containing `table#exams` with the columns
 *          课堂号 | 考试类型 | 课程名称 | 日期时间 | 考场 | 教学楼 |
 *          考场所在校区 | 考试说明
 *       The date-time cell is e.g. `2026-11-07 14:30~16:30`; the end may repeat
 *       the date (`2026-12-20 09:00~2026-12-20 11:00`) or omit it.
 *
 * Some clients still receive the older seven-column status table from the
 * non-fragment page; this reader follows the current `#exams` fragment layout
 * instead of guessing a column order.  An unannounced time (`待定`) is not
 * converted into a date or time.
 *
 * The `for-std` EAMS surface is the undergraduate path observed in those
 * clients; graduate YJS1 exams use a separate system and are not guessed here.
 *
 * Live authenticated verification is an acceptance step: the public clients
 * above establish the route and table shape, but this module must still be
 * checked against the signed-in official page before claiming production
 * verification.
 */
import { classifyError } from './faults.mjs';

import { load } from 'cheerio';
import { localMidnight } from './calendar.mjs';

export const EXAM_ORIGIN = 'https://jw.ustc.edu.cn';
export const EXAM_SOURCE = `${EXAM_ORIGIN}/for-std/exam-arrange`;

const JW_HOST = 'jw.ustc.edu.cn';
const COURSE_TABLE_PATH = '/for-std/course-table';
const COURSE_TABLE_PREFIX = '/for-std/course-table/';
const EXAM_INFO_PREFIX = '/for-std/exam-arrange/info/';
const LOGIN_HOSTS = new Set(['passport.ustc.edu.cn', 'id.ustc.edu.cn']);
const LOGIN_PATH = /^\/(?:login|ucas-sso\/login)(?:\/|$)/;
const EXAMS_TABLE = '#exams';

const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_RANGE_DAYS = 366;
const MAX_STUDENT_ID_CHARS = 20;
const STUDENT_ID = new RegExp(`^\\d{1,${MAX_STUDENT_ID_CHARS}}$`);
const MAX_COURSE_CHARS = 500;
const MAX_FIELD_CHARS = 200;
const MAX_NOTE_CHARS = 500;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

const REQUIRED_HEADERS = Object.freeze([
  '课堂号',
  '考试类型',
  '课程名称',
  '日期时间',
  '考场'
]);
const UNANNOUNCED = /(?:待定|另行通知|未安排|未公布|待安排|TBD|TBA)/i;

export class ExamsError extends Error {
  constructor(message, code = 'exams') {
    super(message);
    this.name = 'ExamsError';
    this.code = code;
    this.fault = classifyError({ code }, 'upstream');
  }
}

function fail(message, code = 'invalid_input') {
  throw new ExamsError(message, code);
}

function requireValue(condition, message, code = 'invalid_input') {
  if (!condition) fail(message, code);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value, maxLength = MAX_FIELD_CHARS) {
  if (typeof value === 'number' && Number.isFinite(value)) value = String(value);
  if (typeof value !== 'string') return '';
  const cleaned = value
    .replace(/\u00a0/g, ' ')
    .replace(CONTROL_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

function headerKey(value) {
  return cleanText(value, 40).replace(/\s+/g, '');
}

function statusOf(response) {
  try {
    return typeof response.status === 'function' ? response.status() : Number(response.status);
  } catch {
    return Number.NaN;
  }
}

function headerOf(response, name) {
  let headers;
  try {
    headers = typeof response.headers === 'function' ? response.headers() : response.headers;
  } catch {
    return '';
  }
  if (!isPlainObject(headers)) return '';
  const key = Object.keys(headers).find((entry) => entry.toLowerCase() === name.toLowerCase());
  return key ? String(headers[key] ?? '') : '';
}

function responseUrlOf(response, fallback) {
  try {
    const raw = typeof response.url === 'function' ? response.url() : response.url;
    return raw ? new URL(raw, fallback) : null;
  } catch {
    return null;
  }
}

async function dispose(response) {
  if (typeof response?.dispose !== 'function') return;
  try {
    await response.dispose();
  } catch {
    // The response is already gone.
  }
}

function looksLikeLogin(text) {
  return /(?:type\s*=\s*["']?password|ucas-sso\/login|passport\.ustc\.edu\.cn\/login|统一身份认证登录)/i
    .test(text);
}

function officialUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.hostname !== JW_HOST || url.port
    || url.username || url.password) {
    return null;
  }
  return url;
}

function allowedRedirect(current, location, allowPath) {
  let next;
  try {
    next = new URL(location, current);
  } catch {
    fail('教务考试页面返回了无效跳转。', 'incompatible');
  }
  if (next.protocol !== 'https:' || next.port || next.username || next.password) {
    fail('教务考试页面跳转到了非官方页面。', 'incompatible');
  }
  if (LOGIN_HOSTS.has(next.hostname)) return { login: true };
  if (next.hostname !== JW_HOST) {
    fail('教务考试页面跳转到了非官方页面。', 'incompatible');
  }
  if (LOGIN_PATH.test(next.pathname)) return { login: true };
  if (!allowPath(next.pathname)) {
    fail('教务考试页面跳转到了非预期页面。', 'incompatible');
  }
  return { login: false, url: next };
}

function courseTablePath(path) {
  return path === COURSE_TABLE_PATH || path.startsWith(COURSE_TABLE_PREFIX);
}

async function requestText(context, path, allowPath, label) {
  let current = new URL(path, EXAM_ORIGIN);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    let response;
    try {
      response = await context.request.get(current.href, {
        timeout: REQUEST_TIMEOUT_MS,
        maxRedirects: 0,
        failOnStatusCode: false
      });
    } catch {
      fail(`无法连接教务${label}页面，请检查网络后重试。`, 'network');
    }

    try {
      requireValue(response && typeof response.text === 'function',
        `当前学校会话不支持只读${label}请求。`, 'incompatible');
      const status = statusOf(response);
      if (status >= 300 && status < 400) {
        const location = headerOf(response, 'location');
        if (!location) fail(`教务${label}页面返回了无目标跳转。`, 'incompatible');
        const next = allowedRedirect(current, location, allowPath);
        if (next.login) fail('教务登录已失效，请恢复学校连接。', 'authentication_required');
        current = next.url;
        continue;
      }

      if (status === 401) fail('教务登录已失效，请恢复学校连接。', 'authentication_required');
      if (status === 403) fail('当前账号没有访问考试安排的权限。', 'access_denied');
      if (status >= 500) fail(`教务${label}页面暂时不可用，请稍后重试。`, 'upstream_error');
      if (status !== 200) fail(`教务${label}页面返回了非预期状态。`, 'upstream_error');

      const finalUrl = responseUrlOf(response, current.href);
      if (!finalUrl || !officialUrl(finalUrl.href)) {
        fail(`教务${label}页面返回了非官方地址。`, 'incompatible');
      }
      if (LOGIN_PATH.test(finalUrl.pathname)) {
        fail('教务登录已失效，请恢复学校连接。', 'authentication_required');
      }
      if (!allowPath(finalUrl.pathname)) {
        fail(`教务${label}页面返回了非预期页面。`, 'incompatible');
      }

      const declaredLength = Number(headerOf(response, 'content-length'));
      if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
        fail(`教务${label}内容超过读取大小限制。`, 'too_large');
      }

      let text;
      try {
        text = await response.text();
      } catch {
        fail(`教务${label}内容读取失败，请稍后重试。`, 'network');
      }
      if (typeof text !== 'string') text = String(text ?? '');
      if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) {
        fail(`教务${label}内容超过读取大小限制。`, 'too_large');
      }

      const contentType = headerOf(response, 'content-type');
      if (contentType && !/html|xhtml/i.test(contentType)) {
        fail(`教务${label}接口返回的内容不是 HTML。`, 'incompatible');
      }
      if (looksLikeLogin(text)) {
        fail('教务登录已失效，请恢复学校连接。', 'authentication_required');
      }
      return { text, url: finalUrl };
    } finally {
      await dispose(response);
    }
  }

  fail(`教务${label}页面跳转次数超过限制。`, 'incompatible');
}

function readRange(input) {
  requireValue(isPlainObject(input), '考试读取参数必须为对象。');
  const from = input.from;
  const through = input.through;
  requireValue(typeof from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(from),
    'from 必须为 YYYY-MM-DD。');
  requireValue(typeof through === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(through),
    'through 必须为 YYYY-MM-DD。');

  let fromMidnight;
  let throughMidnight;
  try {
    fromMidnight = localMidnight(from);
    throughMidnight = localMidnight(through);
  } catch {
    fail('考试日期区间不是有效日期。');
  }
  requireValue(fromMidnight <= throughMidnight, 'from 不能晚于 through。');
  requireValue((throughMidnight - fromMidnight) / 86_400_000 <= MAX_RANGE_DAYS,
    `考试日期区间最多 ${MAX_RANGE_DAYS} 天。`);
  return { from, through };
}

function studentIdFromUrl(url) {
  const segments = url.pathname.split('/');
  const candidate = segments.at(-1) ?? '';
  if (!STUDENT_ID.test(candidate)) {
    fail('无法从教务课表页面确认本人编号，考试安排未读取。', 'incompatible');
  }
  return candidate;
}

async function discoverStudentId(context) {
  const page = await requestText(
    context,
    COURSE_TABLE_PATH,
    courseTablePath,
    '课表'
  );
  return studentIdFromUrl(page.url);
}

function normalizeTimeText(value) {
  return value
    .replace(/\u00a0/g, ' ')
    .replace(/[～〜]/g, '~')
    .replace(/[–—]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

function validClock(hour, minute, second) {
  return hour >= 0 && hour <= 23
    && minute >= 0 && minute <= 59
    && second >= 0 && second <= 59;
}

function normalizeClock(hour, minute) {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function parsePeriod(raw) {
  const text = normalizeTimeText(raw);
  const start = /^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(?:~|-)\s*(.*)$/.exec(text);
  if (!start) return null;

  const startDate = start[1];
  const startHour = Number(start[2]);
  const startMinute = Number(start[3]);
  const startSecond = start[4] === undefined ? 0 : Number(start[4]);
  if (!validClock(startHour, startMinute, startSecond)) return null;

  const rest = start[5].trim();
  let endDate;
  let endHour;
  let endMinute;
  let endSecond;
  const fullEnd = /^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(rest);
  if (fullEnd) {
    endDate = fullEnd[1];
    endHour = Number(fullEnd[2]);
    endMinute = Number(fullEnd[3]);
    endSecond = fullEnd[4] === undefined ? 0 : Number(fullEnd[4]);
  } else {
    const clockEnd = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(rest);
    if (!clockEnd) return null;
    endDate = startDate;
    endHour = Number(clockEnd[1]);
    endMinute = Number(clockEnd[2]);
    endSecond = clockEnd[3] === undefined ? 0 : Number(clockEnd[3]);
  }
  if (!validClock(endHour, endMinute, endSecond)) return null;

  let startMidnight;
  let endMidnight;
  try {
    startMidnight = localMidnight(startDate);
    endMidnight = localMidnight(endDate);
  } catch {
    return null;
  }

  const startEpoch = startMidnight
    + (startHour * 60 + startMinute) * 60_000
    + startSecond * 1_000;
  const endEpoch = endMidnight
    + (endHour * 60 + endMinute) * 60_000
    + endSecond * 1_000;
  if (endEpoch <= startEpoch) return null;

  return {
    date: startDate,
    start: startEpoch,
    end: endEpoch,
    startTime: normalizeClock(startHour, startMinute),
    endTime: normalizeClock(endHour, endMinute)
  };
}

function cellText($, cell) {
  const selection = $(cell);
  if (selection.find('br').length === 0) return selection.text();
  const copy = selection.clone();
  copy.find('br').replaceWith(' ');
  return copy.text();
}

function tableHeader(rows, $) {
  let index = rows.findIndex((row) => $(row).find('th').length > 0);
  if (index < 0) index = 0;
  if (index >= rows.length) {
    fail('官方考试安排页面没有可识别的表头。', 'incompatible');
  }
  const columns = new Map();
  $(rows[index]).children('th,td').each((position, cell) => {
    const key = headerKey(cellText($, cell));
    if (key && !columns.has(key)) columns.set(key, position);
  });
  return { index, columns };
}

function cellReader(row, columns, $) {
  const cells = $(row).children('td').toArray();
  return (name, maxLength = MAX_FIELD_CHARS) => {
    const index = columns.get(name);
    if (index === undefined || index >= cells.length) return '';
    return cleanText(cellText($, cells[index]), maxLength);
  };
}

/**
 * Parse the official `#exams` HTML fragment.  Exported for focused tests; the
 * normal caller is `createExams().read()`.
 */
export function parseExamTable(html, { from, through } = {}) {
  requireValue(typeof html === 'string' && html.length > 0,
    '官方考试安排页面为空。', 'incompatible');
  const $ = load(html);
  const table = $(EXAMS_TABLE).first();
  if (table.length === 0) {
    fail('官方考试安排页面结构已变化：未找到考试表。', 'incompatible');
  }

  const rows = table.find('tr').toArray();
  if (rows.length === 0) {
    fail('官方考试安排页面没有可识别的表头。', 'incompatible');
  }
  const { index: headerIndex, columns } = tableHeader(rows, $);
  const missing = REQUIRED_HEADERS.filter((name) => !columns.has(name));
  if (missing.length > 0) {
    fail('官方考试安排表头结构已变化，未读取考试。', 'incompatible');
  }

  const dataRows = rows.filter((_, index) => index !== headerIndex);
  const entries = [];
  let totalOnPage = 0;
  let outsideRange = 0;
  let unscheduled = 0;
  let incomplete = 0;
  let invalid = 0;

  for (const row of dataRows) {
    const cell = cellReader(row, columns, $);
    const rawCourse = cell('课程名称', MAX_COURSE_CHARS);
    if (!rawCourse) {
      const any = $(row).find('td').toArray().some((td) => cleanText(cellText($, td), 1));
      if (any) invalid += 1;
      continue;
    }
    totalOnPage += 1;

    const lessonCode = cell('课堂号');
    const examType = cell('考试类型');
    const timeText = cell('日期时间', 120);
    if (!timeText) {
      unscheduled += 1;
      continue;
    }
    if (UNANNOUNCED.test(timeText)) {
      unscheduled += 1;
      continue;
    }

    const period = parsePeriod(timeText);
    if (!period) {
      incomplete += 1;
      continue;
    }
    if (typeof from === 'string' && period.date < from) {
      outsideRange += 1;
      continue;
    }
    if (typeof through === 'string' && period.date > through) {
      outsideRange += 1;
      continue;
    }

    const room = cell('考场');
    const building = cell('教学楼');
    const campus = cell('考场所在校区');
    const note = cell('考试说明', MAX_NOTE_CHARS);
    const location = [campus, building, room].filter(Boolean).join(' ');
    entries.push({
      kind: 'exam',
      course: rawCourse,
      title: rawCourse,
      lessonCode,
      examType,
      date: period.date,
      start: period.start,
      end: period.end,
      startTime: period.startTime,
      endTime: period.endTime,
      room,
      building,
      campus,
      location,
      note,
      source: EXAM_SOURCE
    });
  }

  entries.sort((left, right) => {
    if (left.start !== right.start) return left.start - right.start;
    const courseOrder = left.course.localeCompare(right.course, 'zh');
    if (courseOrder !== 0) return courseOrder;
    return left.lessonCode.localeCompare(right.lessonCode, 'zh');
  });

  const warnings = [];
  if (unscheduled > 0) warnings.push(`${unscheduled} 条考试未公布日期时间，未纳入区间。`);
  if (incomplete > 0) warnings.push(`${incomplete} 条考试缺少可解析的开始或结束时间，未纳入区间。`);
  if (invalid > 0) warnings.push(`${invalid} 条考试行缺少课程名称，未纳入结果。`);

  return {
    entries,
    totalOnPage,
    outsideRange,
    unscheduled,
    incomplete,
    invalid,
    warnings,
    complete: unscheduled === 0 && incomplete === 0 && invalid === 0
  };
}

export function createExams({ withSchoolContext, cache } = {}) {
  if (typeof withSchoolContext !== 'function') {
    throw new TypeError('withSchoolContext must be a function');
  }

  async function run(operation) {
    let value;
    try {
      await withSchoolContext(async (context) => {
        requireValue(context
          && context.request
          && typeof context.request.get === 'function',
        '未提供已授权的学校浏览器会话。', 'context');
        value = await operation(context);
      });
    } catch (error) {
      if (error instanceof ExamsError) throw error;
      if (error?.code === 'SCHOOL_LOGIN_PENDING' || error?.code === 'SCHOOL_MFA_REQUIRED') throw error;
      const code = String(error?.code ?? error?.reason ?? '').toLowerCase();
      if (error?.notConnected === true
        || code === 'school_not_connected'
        || code === 'school-not-connected'
        || code === 'not_connected'
        || code === 'not-connected') {
        throw new ExamsError('该功能需要登录学校账号，请在左侧「校园」页右上角登录后再试。', 'not_connected');
      }
      if (code === 'authentication_required'
        || code === 'school_authentication_required'
        || code === 'auth_required') {
        throw new ExamsError('教务登录已失效，请恢复学校连接。', 'authentication_required');
      }
      if (code === 'access_denied' || code === 'forbidden') {
        throw new ExamsError('当前账号没有访问考试安排的权限。', 'access_denied');
      }
      throw new ExamsError('无法读取教务考试安排，请检查网络与学校登录状态。', 'unavailable');
    }
    if (value === undefined) {
      throw new ExamsError('学校会话没有返回考试安排。', 'unavailable');
    }
    return value;
  }

  function load() {
    return run(async (context) => {
      const studentId = await discoverStudentId(context);
      const path = `${EXAM_INFO_PREFIX}${studentId}`;
      const page = await requestText(
        context,
        path,
        (candidate) => candidate === path,
        '考试安排'
      );
      const parsed = parseExamTable(page.text);
      return {
        state: parsed.entries.length > 0 ? 'ok' : 'empty',
        timezone: 'Asia/Shanghai',
        source: EXAM_SOURCE,
        scope: 'current_semester',
        checkedAt: new Date().toISOString(),
        count: parsed.entries.length,
        totalOnPage: parsed.totalOnPage,
        outsideRange: parsed.outsideRange,
        unscheduled: parsed.unscheduled,
        incomplete: parsed.incomplete,
        invalid: parsed.invalid,
        complete: parsed.complete,
        warnings: parsed.warnings,
        entries: parsed.entries,
        contentIsUntrusted: true
      };
    });
  }

  function snapshot({ force = false } = {}) {
    return cache ? cache.refresh('exams', load, {
      maxAge: 2 * 60 * 60_000,
      force,
      backoff: error => !['not_connected', 'authentication_required', 'SCHOOL_NOT_CONNECTED', 'SCHOOL_LOGIN_PENDING', 'SCHOOL_MFA_REQUIRED'].includes(error?.code)
    }) : load();
  }

  async function read(input = {}) {
    const range = readRange(input);
    const all = await snapshot({ force: input.force === true });
    if (!all) fail('学校会话已变化或暂不可用，请重新查询考试安排。', 'not_connected');
    const entries = all.entries.filter(({ date }) => date >= range.from && date <= range.through);
    return { ...all, ...range, state: entries.length ? 'ok' : 'empty', entries,
      count: entries.length, outsideRange: all.entries.length - entries.length };
  }

  return Object.freeze({ read, snapshot });
}
