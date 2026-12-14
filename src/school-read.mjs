import { createHmac } from 'node:crypto';
import { load } from 'cheerio';
import { parseStudentInfoPage } from './campus-identity.mjs';
import { makeFault } from './faults.mjs';
import { JW_HOST, SCHOOL_ORIGIN, SCHOOL_SOURCE, isLoginPath, officialHost, parseUrl } from './school-url.mjs';

/**
 * Reading the academic system (EAMS) without owning a session.
 *
 * The school session hands in an authenticated browser context; this module
 * fetches only the fixed course-table and student-record paths, classifies
 * each response, and parses, keys and slices the result.  No caller-supplied
 * URL is ever fetched, the raw pages never leave these functions, and only
 * derived rows and aggregates are returned.
 */

const READ_CONTEXT_PATH = '/for-std/course-table';
const READ_DATA_PATH = '/for-std/course-table/get-data';
const INFO_PATH = /^\/for-std\/course-table\/info\/(\d+)$/;
// Student record page: only the six whitelisted fields in parseStudentInfoPage are read from it.
const STUDENT_INFO_PATH = '/for-std/student-info';
const STUDENT_INFO_DETAIL_PATH = /^\/for-std\/student-info\/info\/\d+$/;
const PRINT_PREFIX = /^\/for-std\/course-table\/semester\/(\d+)\/print-data\/(\d+)$/;
const MAX_HTML_CHARS = 2_000_000;

const MAX_AGENDA_DAYS = 31;
const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const CLOCK_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export function iso(value) {
  return Number.isFinite(value) ? new Date(value).toISOString() : null;
}

function dayStart(raw) {
  const match = DATE_PATTERN.exec(typeof raw === 'string' ? raw : '');
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const value = Date.UTC(year, month - 1, day);
  const date = new Date(value);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null;
  }
  return value;
}

function clockTime(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  return CLOCK_PATTERN.test(value) ? value : null;
}

function periodNumber(raw) {
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 && value <= 24 ? value : null;
}

function boundedText(raw, max = 200) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

function looksLikeLoginHtml(html) {
  return /<input[^>]+type\s*=\s*["']?password/i.test(html)
    || /<title[^>]*>[^<]*登录/i.test(html)
    || /统一身份认证|统一认证|用户登录|账号登录/i.test(html);
}

function notConnected(priorConnected) {
  return { kind: priorConnected ? 'expired' : 'signed_out' };
}

/** Sanitized fault for an unavailable school result; null for every other state. */
export function faultForStatus(state, reason) {
  if (state !== 'unavailable') return null;
  if (reason === 'closed' || reason === 'browser_missing') return null;
  if (['browser_module_failed', 'browser_profile_locked', 'browser_launch_failed', 'browser_page_unavailable'].includes(reason)) {
    return makeFault('browser', reason);
  }
  if (reason === 'browser') return makeFault('browser', 'browser_launch_failed');
  if (reason === 'network') return makeFault('network', 'school_network');
  if (reason === 'timeout') return makeFault('timeout', 'school_timeout');
  if (['incompatible', 'origin', 'date_mapping', 'incomplete'].includes(reason)) return makeFault('upstream', reason);
  return makeFault('internal', 'school_unavailable');
}

export function responseStatus(response) {
  try {
    return typeof response.status === 'function' ? response.status() : response.status;
  } catch {
    return Number.NaN;
  }
}

export function responseLocation(response) {
  let headers;
  try {
    headers = typeof response.headers === 'function' ? response.headers() : response.headers;
  } catch {
    return null;
  }
  if (!headers || typeof headers !== 'object') return null;
  return headers.location ?? headers.Location ?? null;
}

export async function disposeResponse(response) {
  if (typeof response?.dispose !== 'function') return;
  try { await response.dispose(); } catch { /* already disposed */ }
}

function readFailure(result, priorConnected) {
  switch (result.kind) {
    case 'login':
      return notConnected(priorConnected);
    case 'origin':
      return { kind: 'unavailable', reason: 'origin' };
    case 'network':
      return { kind: 'unavailable', reason: 'network' };
    default:
      return { kind: 'unavailable', reason: 'incompatible' };
  }
}

/** A local agenda window: explicit dates, `from` ≤ `through`, at most 31 days. */
export function isAgendaRange(from, through) {
  const fromDay = dayStart(from);
  const throughDay = dayStart(through);
  return fromDay !== null && throughDay !== null
    && throughDay >= fromDay && throughDay - fromDay < MAX_AGENDA_DAYS * DAY_MS;
}

/**
 * @param {object} options
 * @param {number} options.requestTimeoutMs per-request timeout of the context's API request
 * @param {Function} options.courseColorSeed 32-byte per-installation key backing owner and course keys
 * @param {Function} [options.now]
 */
export function createSchoolReader({ requestTimeoutMs, courseColorSeed, now = Date.now }) {
  const requestMs = Math.max(1, Math.trunc(requestTimeoutMs));

  async function requestRead(context, url, allowedPath) {
    const start = parseUrl(url);
    if (!start || start.hostname !== JW_HOST || !allowedPath(start.pathname)) {
      return { kind: 'incompatible' };
    }
    let current = start;
    for (let hop = 0; hop < 5; hop += 1) {
      let response;
      try {
        response = await context.request.get(current.href, {
          timeout: requestMs,
          maxRedirects: 0,
          failOnStatusCode: false
        });
      } catch {
        return { kind: 'network' };
      }
      if (!response || typeof response.url !== 'function' || typeof response.text !== 'function') {
        return { kind: 'incompatible' };
      }
      const status = responseStatus(response);
      if (status >= 300 && status < 400) {
        const location = responseLocation(response);
        await disposeResponse(response);
        if (!location) return { kind: 'incompatible' };
        let next;
        try {
          next = new URL(location, current);
        } catch {
          return { kind: 'origin' };
        }
        if (next.protocol !== 'https:' || next.port || next.username || next.password) return { kind: 'origin' };
        if (!officialHost(next.hostname)) return { kind: 'origin' };
        if (next.hostname !== JW_HOST) return { kind: 'login' };
        if (!allowedPath(next.pathname)) return isLoginPath(next.pathname) ? { kind: 'login' } : { kind: 'incompatible' };
        current = next;
        continue;
      }
      let responseUrl;
      try {
        responseUrl = response.url();
      } catch {
        await disposeResponse(response);
        return { kind: 'network' };
      }
      const finalUrl = parseUrl(responseUrl);
      if (!finalUrl) {
        await disposeResponse(response);
        return { kind: 'origin' };
      }
      if (!officialHost(finalUrl.hostname)) {
        await disposeResponse(response);
        return { kind: 'origin' };
      }
      if (finalUrl.hostname !== JW_HOST) {
        await disposeResponse(response);
        return { kind: 'login' };
      }
      if (!allowedPath(finalUrl.pathname)) {
        await disposeResponse(response);
        return isLoginPath(finalUrl.pathname) ? { kind: 'login' } : { kind: 'incompatible' };
      }
      if (status !== 200) await disposeResponse(response);
      return { kind: 'response', response, status, url: finalUrl };
    }
    return { kind: 'incompatible' };
  }

  /**
   * Read the fixed course-table context and current semester's selected
   * lessons.  The result stays inside this module; only derived aggregates
   * leave through `inspect`, and only the local agenda API returns rows.
   */
  async function readCourseData(context, priorConnected) {
    const source = await requestRead(
      context,
      SCHOOL_SOURCE,
      (path) => path === READ_CONTEXT_PATH || INFO_PATH.test(path)
    );
    if (source.kind !== 'response') return readFailure(source, priorConnected);
    if (source.status === 401 || source.status === 403) return notConnected(priorConnected);
    if (source.status >= 500) return { kind: 'unavailable', reason: 'network' };
    if (source.status !== 200) return { kind: 'unavailable', reason: 'incompatible' };

    let html;
    try {
      html = await source.response.text();
    } catch {
      return { kind: 'unavailable', reason: 'network' };
    }
    if (typeof html !== 'string' || html.length > MAX_HTML_CHARS) {
      return { kind: 'unavailable', reason: 'incompatible' };
    }

    const info = INFO_PATH.exec(source.url.pathname);
    if (!info) {
      return looksLikeLoginHtml(html)
        ? notConnected(priorConnected)
        : { kind: 'unavailable', reason: 'incompatible' };
    }
    const studentId = Number(info[1]);
    if (!Number.isSafeInteger(studentId) || studentId <= 0) {
      return { kind: 'unavailable', reason: 'incompatible' };
    }

    const $ = load(html);
    const select = $('#allSemesters');
    if (!select.length) {
      return looksLikeLoginHtml(html)
        ? notConnected(priorConnected)
        : { kind: 'unavailable', reason: 'incompatible' };
    }
    let currentSemesterId = null;
    let semesterName;
    select.find('option[value]').each((_, element) => {
      if (currentSemesterId !== null) return;
      const value = $(element).attr('value');
      if (!/^\d+$/.test(String(value ?? ''))) return;
      if ($(element).is('[selected]')) {
        currentSemesterId = Number(value);
        semesterName = boundedText($(element).text(), 100);
      }
    });
    const bizType = /bizTypeId\s*:\s*(\d+)/.exec(html);
    if (currentSemesterId === null || !bizType) {
      return { kind: 'unavailable', reason: 'incompatible' };
    }
    const bizTypeId = Number(bizType[1]);
    if (!Number.isSafeInteger(bizTypeId) || bizTypeId <= 0) {
      return { kind: 'unavailable', reason: 'incompatible' };
    }

    const dataUrl = new URL(READ_DATA_PATH, SCHOOL_ORIGIN);
    dataUrl.searchParams.set('bizTypeId', String(bizTypeId));
    dataUrl.searchParams.set('semesterId', String(currentSemesterId));
    dataUrl.searchParams.set('dataId', String(studentId));

    const dataRead = await requestRead(context, dataUrl.href, (path) => path === READ_DATA_PATH);
    if (dataRead.kind !== 'response') return readFailure(dataRead, priorConnected);
    if (dataRead.status === 401 || dataRead.status === 403) return notConnected(priorConnected);
    if (dataRead.status >= 500) return { kind: 'unavailable', reason: 'network' };
    if (dataRead.status !== 200) return { kind: 'unavailable', reason: 'incompatible' };

    let dataText;
    try {
      dataText = await dataRead.response.text();
    } catch {
      return { kind: 'unavailable', reason: 'network' };
    }
    let data;
    try {
      data = JSON.parse(dataText);
    } catch {
      return { kind: 'unavailable', reason: 'incompatible' };
    }
    if (!data || !Array.isArray(data.lessons)) return { kind: 'unavailable', reason: 'incompatible' };
    return { kind: 'connected', studentId, semesterId: currentSemesterId, semesterName, data };
  }

  function countLessons(lessons) {
    const selectedIds = new Set();
    for (const lesson of lessons) {
      if (!lesson || typeof lesson !== 'object') return null;
      const numericId = typeof lesson.id === 'string' && /^\d+$/.test(lesson.id) ? Number(lesson.id) : lesson.id;
      const key = Number.isInteger(numericId) && numericId > 0
        ? `id:${numericId}`
        : typeof lesson.code === 'string' && lesson.code
          ? `code:${lesson.code}`
          : null;
      if (key === null) return null;
      selectedIds.add(key);
    }
    return selectedIds.size;
  }

  function feedOwnerKey(studentId) {
    return createHmac('sha256', courseColorSeed()).update(`feed-owner\0${studentId}`).digest('hex');
  }

  /** Derived summary of the current semester: course count, availability and owner key. */
  async function inspect(context, { priorConnected = false } = {}) {
    const course = await readCourseData(context, priorConnected);
    if (course.kind !== 'connected') return course;
    const { data, studentId, semesterId } = course;
    const count = countLessons(data.lessons);
    if (count === null) return { kind: 'unavailable', reason: 'incompatible' };

    let scheduleAvailable = false;
    const printUrl = new URL(`${READ_CONTEXT_PATH}/semester/${semesterId}/print-data/${studentId}`, SCHOOL_ORIGIN);
    printUrl.searchParams.set('weekIndex', '');
    const printRead = await requestRead(context, printUrl.href, (path) => PRINT_PREFIX.test(path));
    if (printRead.kind === 'login') return notConnected(priorConnected);
    if (printRead.kind === 'response') {
      if (printRead.status === 401 || printRead.status === 403) return notConnected(priorConnected);
      if (printRead.status === 200) {
        const printPath = PRINT_PREFIX.exec(printRead.url.pathname);
        if (printPath && Number(printPath[1]) === semesterId && Number(printPath[2]) === studentId) {
          try {
            const printed = JSON.parse(await printRead.response.text());
            scheduleAvailable = Array.isArray(printed?.studentTableVm?.activities);
          } catch {
            scheduleAvailable = false;
          }
        }
      }
    }

    return { kind: 'connected', count, scheduleAvailable, accountKey: feedOwnerKey(studentId) };
  }

  // Read the whitelisted identity fields from the student's own EAMS record.
  // The raw page never leaves this call and nothing is persisted here; the
  // owner-bound cache and TTL live in account-data.
  async function readIdentity(context, priorConnected) {
    const read = await requestRead(
      context,
      new URL(STUDENT_INFO_PATH, SCHOOL_ORIGIN).href,
      path => path === STUDENT_INFO_PATH || STUDENT_INFO_DETAIL_PATH.test(path)
    );
    if (read.kind !== 'response') return readFailure(read, priorConnected);
    if (read.status === 401 || read.status === 403) return notConnected(priorConnected);
    if (read.status !== 200) return { kind: 'unavailable', reason: read.status >= 500 ? 'network' : 'incompatible' };
    let html;
    try { html = await read.response.text(); } finally { await disposeResponse(read.response); }
    if (typeof html !== 'string' || html.length > MAX_HTML_CHARS) return { kind: 'unavailable', reason: 'incompatible' };
    const identity = parseStudentInfoPage(html);
    return identity ? { kind: 'connected', identity } : { kind: 'unavailable', reason: 'incompatible' };
  }

  // Dates come solely from the upstream week/weekday mapping. Keep the whole
  // semester so changing the requested window never requires another fetch.
  async function readAgenda(context, priorConnected) {
    const course = await readCourseData(context, priorConnected);
    if (course.kind !== 'connected') return course;
    const { data, studentId, semesterId, semesterName } = course;

    const printUrl = new URL(`${READ_CONTEXT_PATH}/semester/${semesterId}/print-data/${studentId}`, SCHOOL_ORIGIN);
    printUrl.searchParams.set('weekIndex', '');
    const printRead = await requestRead(context, printUrl.href, (path) => PRINT_PREFIX.test(path));
    if (printRead.kind !== 'response') return readFailure(printRead, priorConnected);
    if (printRead.status === 401 || printRead.status === 403) return notConnected(priorConnected);
    if (printRead.status >= 500) return { kind: 'unavailable', reason: 'network' };
    if (printRead.status !== 200) return { kind: 'unavailable', reason: 'incompatible' };
    const printPath = PRINT_PREFIX.exec(printRead.url.pathname);
    if (!printPath || Number(printPath[1]) !== semesterId || Number(printPath[2]) !== studentId) {
      return { kind: 'unavailable', reason: 'incompatible' };
    }

    let printed;
    try {
      printed = JSON.parse(await printRead.response.text());
    } catch {
      return { kind: 'unavailable', reason: 'network' };
    }
    const activities = printed?.studentTableVm?.activities;
    if (!Array.isArray(activities)) return { kind: 'unavailable', reason: 'incompatible' };

    const mapping = data.oddWeekIndex2dayOfWeek2Date;
    if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) {
      return { kind: 'unavailable', reason: 'date_mapping' };
    }
    const allowedWeeks = Array.isArray(data.weekIndices)
      ? new Set(data.weekIndices.filter((week) => Number.isSafeInteger(week) && week > 0))
      : null;

    const allDates = new Map();
    const mappingWeeks = new Set();
    for (const [weekKey, days] of Object.entries(mapping)) {
      const week = Number(weekKey);
      if (!Number.isSafeInteger(week) || week <= 0) continue;
      if (allowedWeeks && allowedWeeks.size && !allowedWeeks.has(week)) continue;
      if (!days || typeof days !== 'object' || Array.isArray(days)) continue;
      for (let weekday = 1; weekday <= 7; weekday += 1) {
        const raw = days[String(weekday)];
        if (dayStart(raw) === null) continue;
        allDates.set(`${week}:${weekday}`, raw);
        mappingWeeks.add(week);
      }
    }
    if (allDates.size === 0) {
      return { kind: 'unavailable', reason: 'date_mapping' };
    }
    const weeks = [...mappingWeeks];
    const firstWeek = Math.min(...weeks);
    const lastWeek = Math.max(...weeks);

    const events = [];
    const seen = new Set();
    const courseKeys = new Map();
    let missing = 0;
    let custom = 0;
    let invalid = 0;
    for (const activity of activities) {
      if (!activity || typeof activity !== 'object') {
        invalid += 1;
        continue;
      }
      if (activity.selfDefineDate) {
        custom += 1;
        continue;
      }
      const weekday = Number(activity.weekday);
      const weeksArray = Array.isArray(activity.weeksArray) ? activity.weeksArray : null;
      if (!Number.isSafeInteger(weekday) || weekday < 1 || weekday > 7 || !weeksArray
        || weeksArray.some((week) => !Number.isSafeInteger(week) || week <= 0)) {
        invalid += 1;
        continue;
      }

      const title = boundedText(activity.courseName);
      const code = boundedText(activity.courseCode, 64);
      let courseKey = courseKeys.get(code);
      if (code && !courseKey) {
        // Keep the school code and account identifier out of every projected agenda row.
        courseKey = createHmac('sha256', courseColorSeed()).update(`${studentId}\0${code}`).digest('hex').slice(0, 24);
        courseKeys.set(code, courseKey);
      }
      const room = boundedText(activity.room, 120);
      const building = boundedText(activity.building, 120);
      const campus = boundedText(activity.campus, 120);
      const start = clockTime(activity.startDate);
      const end = clockTime(activity.endDate);
      const startUnit = periodNumber(activity.startUnit);
      const endUnit = periodNumber(activity.endUnit);
      for (const week of weeksArray) {
        if (week < firstWeek || week > lastWeek) continue;
        const date = allDates.get(`${week}:${weekday}`);
        if (date === undefined) {
          missing += 1;
          continue;
        }
        const key = [date, start, end, startUnit, endUnit, title, campus, building, room, courseKey, activity.lessonId].join('|');
        if (seen.has(key)) continue;
        seen.add(key);
        events.push({
          date,
          week,
          start,
          end,
          startUnit,
          endUnit,
          title,
          ...(courseKey && { courseKey }),
          room,
          building,
          campus,
          source: SCHOOL_SOURCE
        });
      }
    }

    events.sort((a, b) => {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1;
      const left = a.start ?? '';
      const right = b.start ?? '';
      if (left !== right) return left < right ? -1 : 1;
      return (a.startUnit ?? 0) - (b.startUnit ?? 0);
    });

    const unmappedWeeks = allowedWeeks && allowedWeeks.size
      ? [...allowedWeeks].filter((week) => !mappingWeeks.has(week)).length
      : 0;
    const warnings = [];
    if (missing) warnings.push(`date_mapping_missing:${missing}`);
    if (unmappedWeeks) warnings.push(`week_date_mapping_missing:${unmappedWeeks}`);
    if (custom) warnings.push(`custom_dates_not_expanded:${custom}`);
    if (invalid) warnings.push(`activity_shape_unverified:${invalid}`);
    const codes = new Set(), names = new Set();
    let courseCodesComplete = true;
    for (const lesson of data.lessons) {
      const name = boundedText(lesson?.course?.nameZh ?? lesson?.course?.name);
      if (name) names.add(name);
      const code = boundedText(lesson?.course?.code, 64);
      if (code) codes.add(code);
      else courseCodesComplete = false;
    }
    return {
      kind: 'ok',
      complete: missing === 0 && unmappedWeeks === 0 && custom === 0 && invalid === 0,
      count: countLessons(data.lessons),
      accountKey: feedOwnerKey(studentId),
      semesterName,
      selectedCourses: { codes: [...codes], names: [...names], complete: courseCodesComplete },
      entries: events,
      mappedDates: [...new Set(allDates.values())].sort(),
      warnings,
      checkedAt: now()
    };
  }

  function agendaView(state, {
    from = null,
    through = null,
    entries = [],
    complete = false,
    warnings = [],
    checkedAt = null,
    reason = null
  } = {}) {
    const ok = state === 'ok';
    const fault = state === 'unavailable' && reason !== 'invalid_range' ? faultForStatus(state, reason) : null;
    return {
      state,
      from,
      through,
      timezone: 'Asia/Shanghai',
      source: SCHOOL_SOURCE,
      complete: ok && complete === true,
      entries: ok ? entries : [],
      warnings: ok && Array.isArray(warnings) ? warnings : [],
      checkedAt: iso(checkedAt ?? now()),
      reason,
      ...(fault ? { fault } : {})
    };
  }

  /** Project one semester snapshot onto a requested window without refetching. */
  function sliceAgenda(snapshot, { from, through }) {
    if (snapshot.state !== 'ok') return agendaView(snapshot.state, { from, through, reason: snapshot.reason });
    const mapped = snapshot.mappedDates.some(date => date >= from && date <= through);
    return agendaView('ok', {
      from, through, checkedAt: snapshot.checkedAt,
      entries: mapped ? snapshot.entries.filter(row => row.date >= from && row.date <= through) : [],
      complete: mapped && snapshot.complete,
      warnings: mapped ? snapshot.warnings : ['no_mapped_dates_in_range']
    });
  }

  return { inspect, readAgenda, readIdentity, agendaView, sliceAgenda };
}
