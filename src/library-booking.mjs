/**
 * Authorized West Campus library study-space reservation transaction.
 *
 * This module mirrors the pinned contract of CPZIOO4/ustc-school-mcp
 * 6c4268da5b2da6d15e1ee3b8c1f71d8cdca886ee
 * (`src/school_mcp/spaces/reservations.py`): a reservation is prepared from
 * live availability, frozen into a digest, explicitly authorized, submitted
 * once, and then read back from the account's own reservation list.
 *
 * The platform entry is https://ic.lib.ustc.edu.cn/ (Information Commons).
 * Only West Campus study spaces use this reservation system; sports venues and
 * other campuses use different systems and must not reuse these kind IDs.
 * The host's installed-school BrowserContext is supplied through
 * `withSchoolContext`; this module never launches its own browser, never fills
 * a password or verification code, and never copies another holder's data.
 *
 * Transaction rules:
 * - `prepare` only reads (session check, room availability, participant
 *   lookup, own reservation baseline). It never writes.
 * - `confirm` requires the exact plan id, the exact digest and
 *   `authorized: true`. After the plan is claimed it sends at most one POST.
 * - If the platform asks for a reservation verification code (`resvCode`),
 *   the plan stops in `manual_verification_required`, distinct from an
 *   authorization failure; nothing is submitted and the user completes the
 *   official page themselves.
 * - If the POST outcome is unknown, the plan becomes `uncertain` and is never
 *   re-posted. `status` may only read the official personal reservation list
 *   again. A visible matching record upgrades the result to `verified`; the
 *   platform's own review/active state is still reported only as `resvStatus`.
 * - A plan is bound to the signed-in account (`accNo`) that prepared it.
 *   Confirmation and status readback refuse to continue under another account.
 * - Before the POST is dispatched, an `executing` marker is written atomically
 *   under the plugin data directory. On restart it is restored as `uncertain`
 *   (never re-sent), so a crash cannot duplicate a booking. Ambiguous plans
 *   are never removed automatically; only the explicit transition to a
 *   terminal state removes the durable marker. Only the fields needed for
 *   identity binding, duplicate detection and record readback are persisted.
 * - The captcha configuration fails closed: if `resvCode` is absent or
 *   unreadable, the plan stops in `manual_verification_required` and nothing
 *   is submitted.
 *
 * Result contract (all methods):
 * {
 *   state,                 // see LIBRARY_BOOKING_STATES
 *   campus: '西区图书馆',
 *   operation: 'reserve',
 *   timeZone: 'Asia/Shanghai',
 *   planId: string|null,
 *   digest: string|null,   // sha256 of the exact plan content
 *   requestSent: boolean,  // POST was dispatched (never true after a read)
 *   accepted: true|false|null, // platform code 0 / non-zero / unknown
 *   requiresUserAction: boolean,
 *   untrustedContent: true,
 *   reason?: string,
 *   message?: string,
 *   plan?: {
 *     resource: {kindId,devId,devName,labName,minUser,maxUser},
 *     begin,end,date,timeZone,purpose,participants,people,
 *     preparedAt,expiresAt,requiresConfirmation:true
 *   },
 *   reservation?: {        // only after official personal-record readback
 *     id,title,begin,end,status,
 *     resources:[{devId,devName,roomName,labName}]
 *   }
 * }
 *
 * `unresolved()` is a recovery read, not a transaction result:
 * {
 *   state: 'ok'|'not_connected'|'failure',
 *   campus, timeZone, complete, untrustedContent,
 *   items: [{
 *     planId, state: 'uncertain',
 *     resource: {devName,labName},
 *     begin, end, date, purpose,
 *     receiptCheck: 'available'
 *   }]
 * }
 * It checks the authorized context's current accNo and returns only that
 * account's unresolved plans. It never returns a digest, account names/IDs,
 * baseline ids, or another profile's plan data.
 *
 * The owner-only HTTP handler can request a native confirmation for the
 * frozen plan. Only the host calls confirm() after that window approves;
 * no renderer field grants authorization. An uncertain send is read-only.
 *
 * Transport helpers come from `library-spaces.mjs` (origin/session/parser
 * policy is shared). `readUserInfo` stays private here because the public
 * reader deliberately does not expose the signed-in account.
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  cleanText,
  getEnvelope,
  isNotConnected,
  nonNegativeInteger,
  officialUrl,
  openSession,
  positiveInteger,
  scalar,
  statusOf
} from './library-spaces.mjs';
import { LIBRARY_RESULT_LINK } from './result-links.mjs';
import { shDate } from './calendar.mjs';
import { makeFault, timedOut } from './faults.mjs';

const CAMPUS = '西区图书馆';
const TIME_ZONE = 'Asia/Shanghai';
const ORIGIN = 'https://ic.lib.ustc.edu.cn';
const USER_INFO_PATH = '/ic-web/auth/userInfo';
const AVAILABILITY_PATH = '/ic-web/reserve';
const RESERVATION_PATH = '/ic-web/reserve';
const MINE_PATH = '/ic-web/reserve/resvInfo';
const MEMBERS_PATH = '/ic-web/account/getMembers';
const SYS_CONFIG_PATH = '/ic-web/sysConfig/public';

const ALLOWED_POST_PATHS = new Set([RESERVATION_PATH]);

const POST_TIMEOUT_MS = 30_000;
const MAX_POST_BODY_BYTES = 100_000;
const MAX_ROOM_PAGES = 5;
const ROOM_PAGE_SIZE = 50;
const MAX_MINE_PAGES = 5;
const MINE_PAGE_SIZE = 50;
const MAX_PARTICIPANTS = 20;
const MAX_TITLE_CHARS = 100;
const MAX_PLANS = 16;
const PLAN_TTL_MS = 30 * 60_000;
const MAX_TABLE_ROWS = 500;
const DURABLE_DIR = 'library-booking';
const DURABLE_FILE = 'plans.json';
const DURABLE_VERSION = 1;
const MAX_DURABLE_BYTES = 512 * 1024;
const MAX_DURABLE_PLANS = 256;

const DATETIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const HHMM_PATTERN = /^(\d{2}):(\d{2})(?::(\d{2}))?$/;
const ACCOUNT_PATTERN = /^[A-Za-z0-9_.-]{1,50}$/;
const TITLE_CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;

const MESSAGES = Object.freeze({
  notConnected: '该功能需要登录学校账号，请在左侧「校园」页右上角登录后再试。',
  failure: '西区图书馆预约服务暂时不可用，请稍后重试。',
  invalidArguments: '请提供有效的 kindId、devId、北京时间 YYYY-MM-DD HH:MM 起止时间、用途和参与者。',
  participants: '参与者须为明确的学校账号，最多 20 人，且需唯一核对。',
  notFound: '所选空间不在该日期和分类中，请重新查询可用空间。',
  notBookableResource: '该空间当前不可预约。',
  capacity: '预约人数不符合该空间的最小或最大人数限制。',
  openHours: '所选时间不在该空间的开放时段内。',
  rulesUnreadable: '暂时无法读取该空间的预约规则或占用情况，请稍后重试。',
  durationRule: '预约时长不符合平台规则。',
  advanceRule: '所选时间不在允许的提前预约窗口内（需在最晚提前时间之前、且不超过最大提前天数/小时数）。',
  futureOnly: '仅支持未来同一天的预约，结束时间须晚于开始时间。',
  intervalRule: '开始或结束时间不符合平台的时间粒度要求。',
  occupied: '该时段已被占用。',
  notConnectedAtConfirm: '学校账号登录状态已失效，本次尚未提交；请重新登录后再试。',
  identityMismatch: '学校账号已切换，请重新准备预约草稿。',
  alreadyExists: '本人预约记录中已有该空间同时段的预约。',
  ambiguousExisting: '本人预约记录中存在多条相同预约，请前往官网核对。',
  resourceChanged: '空间的可预约状态已变化，请重新准备。',
  rulesChanged: '空间的预约规则或占用状态已变化，请重新准备。',
  expired: '预约草稿已过期，请重新准备。',
  planNotFound: '找不到此预约草稿，或草稿已过期，请重新准备。',
  authorizationRequired: '需要在对话中确认具体空间、时段、用途和同伴后再提交。',
  digestMismatch: '预约内容已变化，请重新查看并确认草稿。',
  manualVerification: '学校当前需要输入预约验证码，请前往西区图书馆官网完成预约。',
  captchaUnknown: '当前无法确认是否需要验证码，请前往西区图书馆官网完成预约。',
  rejected: '西区图书馆未接受该预约。',
  uncertain: '提交结果暂未核实，请先查询本人预约记录，避免重复预约。',
  verified: '已在本人官方预约记录中查到该预约，审核与生效状态以官网为准。',
  busy: '此预约请求正在提交中，请稍候。',
  tooManyPlans: '待处理的预约草稿过多，请先完成或等待过期后再试。',
  recordsUnreadable: '暂时无法读取本人预约记录，请稍后重试或前往官网查看。',
  noPost: '当前会话不支持提交预约，请在桌面端登录后重试。',
  persistence: '无法保存本次预约状态，已取消提交。',
  durableUnreadable: '本地预约记录文件无法读取，已暂停自动提交，请前往官网核对。',
  session: '学校账号登录状态不可用。'
});

export const LIBRARY_BOOKING_STATES = Object.freeze([
  'ready',
  'invalid',
  'not_found',
  'not_bookable',
  'not_connected',
  'failure',
  'authorization_required',
  'state_changed',
  'expired',
  'manual_verification_required',
  'rejected',
  'verified',
  'uncertain',
  'busy'
]);


function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function digestOf(value) {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

function identityScalar(value) {
  if (typeof value === 'string') {
    const text = value.trim();
    return text && text.length <= 64 ? text : null;
  }
  if (Number.isSafeInteger(value) && value > 0) return value;
  return null;
}

function durablePath(dataDir) {
  return join(dataDir, DURABLE_DIR, DURABLE_FILE);
}

function durablePeople(content) {
  return Number.isSafeInteger(content.people) ? content.people : content.members.length;
}

// Persist only the fields needed after a restart: account binding, digest,
// time/resource/title duplicate detection, baseline ids for readback, and the
// minimum display summary.  Participant account lists and member numbers are
// deliberately not written to disk.
function serializeDurablePlan(row) {
  return {
    id: row.id,
    createdAt: row.createdAt,
    preparedAt: row.preparedAt,
    expiresAt: row.expiresAt,
    digest: row.digest,
    state: row.state,
    requestSent: row.requestSent === true,
    accepted: row.accepted === true ? true : (row.accepted === false ? false : null),
    content: {
      kindId: row.content.kindId,
      devId: row.content.devId,
      date: row.content.date,
      begin: row.content.begin,
      end: row.content.end,
      title: row.content.title,
      appAccNo: row.content.appAccNo,
      people: durablePeople(row.content)
    },
    summary: {
      kindId: row.summary.kindId,
      devId: row.summary.devId,
      devName: row.summary.devName,
      labName: row.summary.labName,
      minUser: row.summary.minUser,
      maxUser: row.summary.maxUser
    },
    baselineIds: [...row.baselineIds].slice(0, MAX_TABLE_ROWS)
  };
}

function restoreDurablePlan(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' && /^[0-9a-f-]{36}$/i.test(raw.id) ? raw.id : null;
  if (!id) return null;
  if (raw.state !== 'executing' && raw.state !== 'uncertain') return null;
  if (raw.requestSent !== true) return null;
  if (typeof raw.digest !== 'string' || !/^[0-9a-f]{64}$/.test(raw.digest)) return null;
  const content = raw.content;
  if (!content || typeof content !== 'object' || Array.isArray(content)) return null;
  const kindId = positiveInteger(content.kindId, Number.MAX_SAFE_INTEGER);
  const devId = positiveInteger(content.devId, Number.MAX_SAFE_INTEGER);
  const date = parseDate(content.date);
  const begin = parseCstDateTime(content.begin);
  const end = parseCstDateTime(content.end);
  const title = typeof content.title === 'string' ? content.title.trim() : '';
  const appAccNo = identityScalar(content.appAccNo);
  const people = positiveInteger(content.people, 1000);
  if (kindId === null
    || devId === null
    || !date
    || !begin
    || !end
    || begin.date !== date
    || end.date !== date
    || begin.epoch >= end.epoch
    || title.length < 1
    || title.length > MAX_TITLE_CHARS
    || TITLE_CONTROL_PATTERN.test(title)
    || appAccNo === null
    || people === null) {
    return null;
  }
  const summary = raw.summary;
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return null;
  const devName = cleanText(summary.devName, 160);
  if (!devName) return null;
  const labName = cleanText(summary.labName, 120) || null;
  const minUser = summary.minUser === null || summary.minUser === undefined ? null : summary.minUser;
  const maxUser = summary.maxUser === null || summary.maxUser === undefined ? null : summary.maxUser;
  if ((minUser !== null && (typeof minUser !== 'number' || !Number.isFinite(minUser) || minUser < 0))
    || (maxUser !== null && (typeof maxUser !== 'number' || !Number.isFinite(maxUser) || maxUser < 0))) {
    return null;
  }
  if (!Array.isArray(raw.baselineIds) || raw.baselineIds.length > MAX_TABLE_ROWS) return null;
  const baselineIds = new Set();
  for (const entry of raw.baselineIds) {
    if (typeof entry !== 'string' || !entry || entry.length > 64) return null;
    baselineIds.add(entry);
  }
  const createdAt = Number(raw.createdAt);
  const preparedAt = Date.parse(raw.preparedAt);
  const expiresAt = Date.parse(raw.expiresAt);
  if (!Number.isFinite(createdAt) || !Number.isFinite(preparedAt) || !Number.isFinite(expiresAt)) {
    return null;
  }
  return {
    id,
    createdAt,
    preparedAt: new Date(preparedAt).toISOString(),
    expiresAt: new Date(expiresAt).toISOString(),
    content: {
      version: DURABLE_VERSION,
      campus: CAMPUS,
      operation: 'reserve',
      kindId,
      devId,
      date,
      begin: begin.text,
      end: end.text,
      title,
      members: [],
      accounts: [],
      people,
      appAccNo
    },
    digest: raw.digest,
    summary: { kindId, devId, devName, labName, minUser, maxUser },
    baselineIds,
    state: 'uncertain',
    busy: false,
    requestSent: true,
    accepted: null,
    requiresUserAction: false,
    reason: raw.state === 'executing' ? 'interrupted' : 'restored',
    message: MESSAGES.uncertain,
    reservation: null
  };
}

function loadDurable(dataDir) {
  if (!dataDir) return { rows: [], unreadable: false };
  const file = durablePath(dataDir);
  let text;
  try {
    const info = statSync(file);
    if (!info.isFile() || info.size > MAX_DURABLE_BYTES) return { rows: [], unreadable: true };
    text = readFileSync(file, 'utf8');
  } catch (error) {
    // A missing file is the normal first-run state; any other read failure is
    // uncertainty that must not be overwritten or followed by a send.
    if (error?.code === 'ENOENT') return { rows: [], unreadable: false };
    return { rows: [], unreadable: true };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { rows: [], unreadable: true };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { rows: [], unreadable: true };
  }
  if (parsed.version !== DURABLE_VERSION) return { rows: [], unreadable: true };
  if (!Array.isArray(parsed.plans) || parsed.plans.length > MAX_DURABLE_PLANS) {
    return { rows: [], unreadable: true };
  }
  const rows = [];
  for (const raw of parsed.plans) {
    const row = restoreDurablePlan(raw);
    // Any unreadable entry may hide a prior send; fail closed instead of
    // guessing that it was safe to drop.
    if (!row) return { rows: [], unreadable: true };
    rows.push(row);
  }
  return { rows, unreadable: false };
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function parseCstDateTime(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const match = DATETIME_PATTERN.exec(text);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  if (year < 1900 || year > 2200 || month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month) || hour > 23 || minute > 59) return null;
  return {
    text,
    date: `${match[1]}-${match[2]}-${match[3]}`,
    compact: `${match[1]}${match[2]}${match[3]}`,
    epoch: Date.UTC(year, month - 1, day, hour - 8, minute)
  };
}

function parseDate(value) {
  if (typeof value !== 'string') return null;
  const match = DATE_PATTERN.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 2200 || month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  return `${match[1]}-${match[2]}-${match[3]}`;
}

function cstEpochOf(dateText, hour, minute, second = 0) {
  const date = parseDate(dateText);
  if (date === null) return null;
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const day = Number(date.slice(8, 10));
  if (hour > 23 || minute > 59 || second > 59) return null;
  return Date.UTC(year, month - 1, day, hour - 8, minute, second);
}

// Upstream timestamps can be epoch milliseconds/seconds, "YYYY-MM-DD HH:MM[:SS]"
// or ISO strings.  A bare clock time is only meaningful with the plan's date.
function parseTimestamp(value, dateForShort) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.trunc(value > 1e11 ? value : value * 1000);
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  const normal = text.replace(/\//g, '-');
  const full = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(normal);
  if (full) {
    return cstEpochOf(
      `${full[1]}-${full[2]}-${full[3]}`,
      Number(full[4]),
      Number(full[5]),
      full[6] ? Number(full[6]) : 0
    );
  }
  const short = HHMM_PATTERN.exec(normal);
  if (short && dateForShort) {
    return cstEpochOf(dateForShort, Number(short[1]), Number(short[2]), short[3] ? Number(short[3]) : 0);
  }
  const parsed = Date.parse(normal);
  return Number.isFinite(parsed) ? parsed : null;
}

function clockMs(clock) {
  const value = clock();
  const number = value instanceof Date ? value.getTime() : Number(value);
  return Number.isFinite(number) ? number : Date.now();
}


async function dispose(response) {
  if (!response || typeof response.dispose !== 'function') return;
  try {
    await response.dispose();
  } catch {
    /* already disposed or unsupported */
  }
}


async function postJson(context, path, payload) {
  const request = context?.request;
  if (!request || typeof request.post !== 'function') return { kind: 'failure', reason: 'no_post' };
  if (!ALLOWED_POST_PATHS.has(path)) return { kind: 'failure', reason: 'path' };
  let response;
  try {
    response = await request.post(officialUrl(path), {
      data: payload,
      timeout: POST_TIMEOUT_MS,
      maxRedirects: 0,
      failOnStatusCode: false,
      headers: { accept: 'application/json', 'content-type': 'application/json' }
    });
  } catch {
    return { kind: 'uncertain', reason: 'network' };
  }
  try {
    const status = statusOf(response);
    if (status !== 200) return { kind: 'uncertain', reason: 'status' };
    let text;
    try {
      text = await response.text();
    } catch {
      return { kind: 'uncertain', reason: 'body' };
    }
    if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_POST_BODY_BYTES) {
      return { kind: 'uncertain', reason: 'body' };
    }
    let body;
    try {
      body = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    } catch {
      return { kind: 'uncertain', reason: 'unreadable' };
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return { kind: 'uncertain', reason: 'unreadable' };
    }
    const value = body.code;
    const code = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
    // A response without a usable code did not confirm either acceptance or rejection.
    if (!Number.isSafeInteger(code)) return { kind: 'uncertain', reason: 'non_code' };
    return { kind: 'ok', code, body };
  } finally {
    await dispose(response);
  }
}


function identityUser(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const accNo = identityScalar(data.accNo);
  if (accNo === null) return null;
  const logonName = typeof data.logonName === 'string' && ACCOUNT_PATTERN.test(data.logonName)
    ? data.logonName
    : null;
  return { accNo, logonName };
}

async function readUserInfo(context) {
  const info = await getEnvelope(context, officialUrl(USER_INFO_PATH));
  if (info.kind !== 'ok') return info;
  const data = info.envelope.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { kind: 'failure' };
  return { kind: 'ok', data };
}


// The shared session opener verifies the session through the platform's own
// API and hands back the account it just read.  Binding the plan to that same
// read avoids a second round trip that could fail on its own; the account is
// never put on a public result.
async function openBookingSession(context) {
  const session = await openSession(context);
  if (session.kind !== 'ok') return session;
  if (session.user) return session;
  let data = session.data;
  if (!data) {
    const info = await readUserInfo(context);
    if (info.kind !== 'ok') return info;
    data = info.data;
  }
  const user = identityUser(data);
  if (!user) return { kind: 'failure' };
  return { kind: 'ok', user };
}

function availabilityUrl(kindId, compactDate, page) {
  const url = new URL(AVAILABILITY_PATH, ORIGIN);
  url.searchParams.set('sysKind', '1');
  url.searchParams.set('resvDates', compactDate);
  url.searchParams.set('page', String(page));
  url.searchParams.set('pageSize', String(ROOM_PAGE_SIZE));
  url.searchParams.set('kindIds', String(kindId));
  url.searchParams.set('labId', '');
  return officialUrl(url.pathname + url.search);
}

async function locateRoom(context, kindId, devId, date) {
  const parsed = parseDate(date);
  if (!parsed) return { kind: 'failure' };
  const compact = parsed.replace(/-/g, '');
  for (let page = 1; page <= MAX_ROOM_PAGES; page += 1) {
    const result = await getEnvelope(context, availabilityUrl(kindId, compact, page));
    if (result.kind !== 'ok') return result;
    const rows = result.envelope.data;
    if (!Array.isArray(rows)) return { kind: 'failure' };
    const found = rows.slice(0, MAX_TABLE_ROWS).find((row) => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
      const rowId = positiveInteger(row.devId, Number.MAX_SAFE_INTEGER);
      if (rowId !== devId) return false;
      const rowKind = positiveInteger(row.kindId, Number.MAX_SAFE_INTEGER);
      return rowKind === null || rowKind === kindId;
    });
    if (found) return { kind: 'ok', resource: found };
    const total = nonNegativeInteger(result.envelope.count, Number.MAX_SAFE_INTEGER);
    if (rows.length === 0) {
      // A page that claims more rows while returning none is not a valid
      // "not found" answer; stop rather than infer absence.
      if (total !== null && total > (page - 1) * ROOM_PAGE_SIZE) return { kind: 'failure' };
      break;
    }
    if (total !== null && page * ROOM_PAGE_SIZE >= total) break;
  }
  return { kind: 'not_found' };
}

function mineUrl(from, through, page) {
  const url = new URL(MINE_PATH, ORIGIN);
  url.searchParams.set('beginDate', from);
  url.searchParams.set('endDate', through);
  url.searchParams.set('needStatus', '0');
  url.searchParams.set('page', String(page));
  url.searchParams.set('pageNum', String(MINE_PAGE_SIZE));
  url.searchParams.set('orderKey', 'gmt_create');
  url.searchParams.set('orderModel', 'desc');
  return officialUrl(url.pathname + url.search);
}

async function readMineAll(context, from, through = from) {
  const rows = [];
  const seen = new Set();
  let total = null;
  for (let page = 1; page <= MAX_MINE_PAGES; page += 1) {
    const result = await getEnvelope(context, mineUrl(from, through, page));
    if (result.kind !== 'ok') return result;
    const data = result.envelope.data;
    if (!Array.isArray(data)) return { kind: 'failure' };
    const count = nonNegativeInteger(result.envelope.count, Number.MAX_SAFE_INTEGER);
    if (count === null || (total !== null && count !== total) || data.length > MINE_PAGE_SIZE) return {kind:'incomplete'};
    total = count;
    for (const row of data) {
      const id=uuidOf(row);
      if (!id) return {kind:'failure'};
      if (seen.has(id)) return {kind:'incomplete'};
      seen.add(id);
      rows.push(row);
    }
    if (rows.length === total) return {kind:'ok',rows};
    if (rows.length > total || data.length < MINE_PAGE_SIZE) break;
  }
  return {kind:'incomplete'};
}

async function resolveMembers(context, user, participants) {
  const members = [user.accNo];
  const accounts = [];
  for (const account of participants) {
    if (user.logonName && account.toLowerCase() === user.logonName.toLowerCase()) continue;
    const url = new URL(MEMBERS_PATH, ORIGIN);
    url.searchParams.set('key', account);
    url.searchParams.set('page', '1');
    url.searchParams.set('pageNum', '10');
    const result = await getEnvelope(context, officialUrl(url.pathname + url.search));
    if (result.kind !== 'ok') return result;
    const data = result.envelope.data;
    if (!Array.isArray(data)) return { kind: 'failure' };
    const matches = data.slice(0, 10).filter((row) => row
      && typeof row === 'object'
      && !Array.isArray(row)
      && typeof row.logonName === 'string'
      && row.logonName.toLowerCase() === account.toLowerCase());
    if (matches.length !== 1) {
      return { kind: 'invalid', reason: 'participants', message: `${MESSAGES.participants}（${account}）` };
    }
    const match = matches[0];
    if (match.status === 2 || match.localstatus === 2) {
      return { kind: 'invalid', reason: 'participants', message: `${MESSAGES.participants}（${account}）` };
    }
    const accNo = identityScalar(match.accNo);
    if (accNo === null) return { kind: 'failure' };
    if (members.some((member) => String(member) === String(accNo))) continue;
    members.push(accNo);
    accounts.push(account);
  }
  return { kind: 'ok', members, accounts };
}

async function readCaptchaConfig(context) {
  const result = await getEnvelope(context, officialUrl(SYS_CONFIG_PATH));
  if (result.kind !== 'ok') return result;
  const data = result.envelope.data;
  if (!Array.isArray(data)) return { kind: 'failure' };
  const entry = data.find((row) => row && typeof row === 'object' && row.sysKey === 'resvCode');
  // Fail closed: an absent or unreadable resvCode cannot prove that the
  // platform is captcha-free, so the user must confirm on the official page.
  if (!entry) return { kind: 'ok', captchaRequired: true, captchaKnown: false };
  const raw = entry.sysValue;
  if (raw === undefined || raw === null || raw === '') {
    return { kind: 'ok', captchaRequired: true, captchaKnown: false };
  }
  return { kind: 'ok', captchaRequired: String(raw) !== '0', captchaKnown: true };
}

function ruleNumber(rules, key) {
  const value = rules[key];
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value === 'number' && Number.isFinite(value)) return { ok: true, value };
  return { ok: false };
}

function roomCapacity(resource) {
  const min = resource.minUser === undefined || resource.minUser === null ? 1 : resource.minUser;
  const max = resource.maxUser === undefined || resource.maxUser === null ? 1 : resource.maxUser;
  if (typeof min !== 'number' || !Number.isFinite(min) || min < 0) return null;
  if (typeof max !== 'number' || !Number.isFinite(max) || max < 0) return null;
  return { min, max };
}

function openWindows(resource) {
  if (resource.openTimes === undefined || resource.openTimes === null) return { ok: true, windows: [] };
  if (!Array.isArray(resource.openTimes)) return { ok: false };
  const windows = [];
  for (const window of resource.openTimes) {
    if (!window || typeof window !== 'object' || Array.isArray(window)) return { ok: false };
    if (typeof window.openStartTime !== 'string' || typeof window.openEndTime !== 'string') return { ok: false };
    if (!HHMM_PATTERN.test(window.openStartTime.trim()) || !HHMM_PATTERN.test(window.openEndTime.trim())) {
      return { ok: false };
    }
    windows.push({
      start: window.openStartTime.trim().slice(0, 5),
      end: window.openEndTime.trim().slice(0, 5)
    });
  }
  return { ok: true, windows };
}

function validateRoom(resource, content, people, nowEpoch) {
  if (resource.onlyView) {
    return { ok: false, reason: 'not_bookable', message: MESSAGES.notBookableResource };
  }
  if (resource.devStatus !== 0) {
    return { ok: false, reason: 'not_bookable', message: MESSAGES.notBookableResource };
  }
  const capacity = roomCapacity(resource);
  if (!capacity) return { ok: false, reason: 'rules_unreadable', message: MESSAGES.rulesUnreadable };
  if (people < capacity.min || people > capacity.max) {
    return { ok: false, reason: 'capacity', message: MESSAGES.capacity };
  }
  const rules = resource.resvRule;
  if (rules !== undefined && rules !== null && (typeof rules !== 'object' || Array.isArray(rules))) {
    return { ok: false, reason: 'rules_unreadable', message: MESSAGES.rulesUnreadable };
  }
  const rule = rules || {};
  const beginEpoch = parseCstDateTime(content.begin)?.epoch;
  const endEpoch = parseCstDateTime(content.end)?.epoch;
  if (beginEpoch === undefined || endEpoch === undefined) {
    return { ok: false, reason: 'rules_unreadable', message: MESSAGES.rulesUnreadable };
  }
  if (!(nowEpoch < beginEpoch && beginEpoch < endEpoch)) {
    return { ok: false, reason: 'advance_rule', message: MESSAGES.futureOnly };
  }
  const duration = (endEpoch - beginEpoch) / 60_000;
  const advance = (beginEpoch - nowEpoch) / 60_000;
  const durationRule = ruleNumber(rule, 'minResvTime');
  const maximumRule = ruleNumber(rule, 'maxResvTime');
  const earliestRule = ruleNumber(rule, 'earliestResvTime');
  const latestRule = ruleNumber(rule, 'latestResvTime');
  if (!durationRule.ok || !maximumRule.ok || !earliestRule.ok || !latestRule.ok) {
    return { ok: false, reason: 'rules_unreadable', message: MESSAGES.rulesUnreadable };
  }
  if (maximumRule.value && duration > maximumRule.value) {
    return { ok: false, reason: 'duration_rule', message: MESSAGES.durationRule };
  }
  if (durationRule.value && duration < durationRule.value) {
    return { ok: false, reason: 'duration_rule', message: MESSAGES.durationRule };
  }
  if (earliestRule.value && advance > earliestRule.value) {
    return { ok: false, reason: 'advance_rule', message: MESSAGES.advanceRule };
  }
  if (latestRule.value && advance < latestRule.value) {
    return { ok: false, reason: 'advance_rule', message: MESSAGES.advanceRule };
  }
  let interval = 1;
  if (rule.timeInterval !== undefined && rule.timeInterval !== null) {
    if (!Number.isSafeInteger(rule.timeInterval) || rule.timeInterval < 1) {
      return { ok: false, reason: 'rules_unreadable', message: MESSAGES.rulesUnreadable };
    }
    interval = rule.timeInterval;
  }
  const beginMinute = Number(content.begin.slice(14, 16));
  const endMinute = Number(content.end.slice(14, 16));
  if (beginMinute % interval !== 0 || endMinute % interval !== 0) {
    return { ok: false, reason: 'interval_rule', message: MESSAGES.intervalRule };
  }
  const windows = openWindows(resource);
  if (!windows.ok) return { ok: false, reason: 'rules_unreadable', message: MESSAGES.rulesUnreadable };
  const beginClock = content.begin.slice(11, 16);
  const endClock = content.end.slice(11, 16);
  if (!windows.windows.some((window) => window.start <= beginClock && endClock <= window.end)) {
    return { ok: false, reason: 'outside_open_hours', message: MESSAGES.openHours };
  }
  const occupied = resource.resvInfo;
  if (occupied !== undefined && occupied !== null && !Array.isArray(occupied)) {
    return { ok: false, reason: 'rules_unreadable', message: MESSAGES.rulesUnreadable };
  }
  for (const intervalEntry of occupied || []) {
    if (!intervalEntry || typeof intervalEntry !== 'object' || Array.isArray(intervalEntry)) {
      return { ok: false, reason: 'occupancy_unreadable', message: MESSAGES.rulesUnreadable };
    }
    const start = parseTimestamp(intervalEntry.startTime ?? intervalEntry.resvBeginTime, content.date);
    const end = parseTimestamp(intervalEntry.endTime ?? intervalEntry.resvEndTime, content.date);
    if (start === null || end === null) {
      return { ok: false, reason: 'occupancy_unreadable', message: MESSAGES.rulesUnreadable };
    }
    if (beginEpoch < end && endEpoch > start) {
      return { ok: false, reason: 'occupied', message: MESSAGES.occupied };
    }
  }
  return { ok: true };
}

function reservationMatches(row, content, baselineIds) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
  const uuid = typeof row.uuid === 'string' ? row.uuid.trim() : '';
  if (!uuid || baselineIds.has(uuid)) return false;
  if (String(row.appAccNo ?? '') !== String(content.appAccNo)) return false;
  if (typeof row.testName !== 'string' || row.testName !== content.title) return false;
  const begin = parseCstDateTime(content.begin)?.epoch;
  const end = parseCstDateTime(content.end)?.epoch;
  if (begin === undefined || end === undefined) return false;
  if (parseTimestamp(row.resvBeginTime, content.date) !== begin) return false;
  if (parseTimestamp(row.resvEndTime, content.date) !== end) return false;
  const devices = Array.isArray(row.resvDevInfoList) ? row.resvDevInfoList : [];
  return devices.some((device) => device
    && typeof device === 'object'
    && String(device.devId ?? '') === String(content.devId));
}

function matchingReservations(rows, content, baselineIds) {
  const found = [];
  for (const row of rows) {
    if (reservationMatches(row, content, baselineIds)) found.push(row);
  }
  return found;
}

function uuidOf(row) {
  const uuid = typeof row?.uuid === 'string' ? row.uuid.trim() : '';
  return uuid && uuid.length <= 64 ? uuid : null;
}

function publicReservation(row) {
  const devices = Array.isArray(row?.resvDevInfoList)
    ? row.resvDevInfoList.slice(0, 20).map((device) => ({
      devId: positiveInteger(device?.devId, Number.MAX_SAFE_INTEGER),
      devName: cleanText(device?.devName, 160) || null,
      roomName: cleanText(device?.roomName, 120) || null,
      labName: cleanText(device?.labName, 120) || null
    }))
    : [];
  return {
    id: uuidOf(row),
    title: cleanText(row?.testName, MAX_TITLE_CHARS) || null,
    begin: scalar(row?.resvBeginTime, 40),
    end: scalar(row?.resvEndTime, 40),
    status: scalar(row?.resvStatus, 20),
    resources: devices
  };
}

function normalizeParticipants(value) {
  if (value === undefined || value === null) return { ok: true, participants: [] };
  if (!Array.isArray(value) || value.length > MAX_PARTICIPANTS) return { ok: false };
  const seen = new Set();
  const participants = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !ACCOUNT_PATTERN.test(entry)) return { ok: false };
    const key = entry.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    participants.push(entry);
  }
  return { ok: true, participants };
}

function normalizePrepare(value) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const kindId = positiveInteger(input.kindId, Number.MAX_SAFE_INTEGER);
  const devId = positiveInteger(input.devId, Number.MAX_SAFE_INTEGER);
  const begin = parseCstDateTime(input.begin);
  const end = parseCstDateTime(input.end);
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  const participants = normalizeParticipants(input.participants);
  if (kindId === null
    || devId === null
    || !begin
    || !end
    || begin.date !== end.date
    || begin.epoch >= end.epoch
    || title.length < 1
    || title.length > MAX_TITLE_CHARS
    || TITLE_CONTROL_PATTERN.test(title)
    || !participants.ok) {
    return { ok: false };
  }
  return {
    ok: true,
    kindId,
    devId,
    begin,
    end,
    title,
    participants: participants.participants
  };
}

function baseResult(state, fields = {}) {
  const result = {
    state,
    campus: CAMPUS,
    operation: 'reserve',
    timeZone: TIME_ZONE,
    planId: fields.planId ?? null,
    digest: fields.digest ?? null,
    requestSent: fields.requestSent === true,
    accepted: fields.accepted === true ? true : (fields.accepted === false ? false : null),
    requiresUserAction: fields.requiresUserAction === true,
    untrustedContent: true
  };
  if (fields.reason) result.reason = fields.reason;
  if (fields.message) result.message = fields.message;
  if (fields.plan) result.plan = fields.plan;
  if (fields.reservation) result.reservation = fields.reservation;
  if (fields.fault) result.fault = fields.fault;
  if (fields.reservation || result.requestSent || state === 'manual_verification_required') result.review = LIBRARY_RESULT_LINK;
  return result;
}

function planSummary(row) {
  return {
    resource: {
      kindId: row.summary.kindId,
      devId: row.summary.devId,
      devName: row.summary.devName,
      labName: row.summary.labName,
      minUser: row.summary.minUser,
      maxUser: row.summary.maxUser
    },
    begin: row.content.begin,
    end: row.content.end,
    date: row.content.date,
    timeZone: TIME_ZONE,
    purpose: row.content.title,
    participants: Array.isArray(row.content.accounts) ? row.content.accounts.slice() : [],
    people: Number.isSafeInteger(row.content.people) ? row.content.people : row.content.members.length,
    preparedAt: row.preparedAt,
    expiresAt: row.expiresAt,
    requiresConfirmation: true
  };
}

function bookingFaultFor(state, reason) {
  if (state === 'uncertain') return makeFault('uncertain', 'library_receipt_uncertain');
  if (state !== 'failure') return null;
  if (reason === 'persistence' || reason === 'durable_unreadable') return makeFault('storage', reason);
  if (reason === 'records_unreadable') return makeFault('parse', reason);
  return makeFault('upstream', reason || 'library_booking_failed');
}

function view(row, overrides = {}) {
  const state = overrides.state ?? row.state;
  const reason = overrides.reason !== undefined ? overrides.reason : row.reason;
  const fault = overrides.fault ?? bookingFaultFor(state, reason);
  return baseResult(state, {
    planId: row.id,
    digest: row.digest,
    plan: planSummary(row),
    requestSent: overrides.requestSent ?? row.requestSent,
    accepted: overrides.accepted !== undefined ? overrides.accepted : row.accepted,
    requiresUserAction: overrides.requiresUserAction ?? row.requiresUserAction,
    reason,
    message: overrides.message !== undefined ? overrides.message : row.message,
    reservation: overrides.reservation !== undefined ? overrides.reservation : row.reservation,
    fault
  });
}

// Status responses that have not verified the plan's account must not expose
// the digest, room/time summary or receipt fields.
function minimalStatus(row, state, reason, message) {
  return baseResult(state, {
    planId: row.id,
    requestSent: row.requestSent,
    accepted: row.accepted,
    reason,
    message
  });
}

function finish(row, state, fields = {}) {
  row.state = state;
  if (fields.requestSent !== undefined) row.requestSent = fields.requestSent === true;
  if (fields.accepted !== undefined) row.accepted = fields.accepted;
  if (fields.requiresUserAction !== undefined) row.requiresUserAction = fields.requiresUserAction === true;
  row.reason = fields.reason ?? null;
  row.message = fields.message ?? null;
  row.reservation = fields.reservation ?? row.reservation ?? null;
}

function failureResult(state, fields = {}) {
  return baseResult(state, {
    planId: fields.planId ?? null,
    digest: fields.digest ?? null,
    plan: fields.plan ?? null,
    reason: fields.reason ?? (state === 'not_connected' ? 'not_connected' : 'failure'),
    message: fields.message ?? (state === 'not_connected' ? MESSAGES.notConnected : MESSAGES.failure)
  });
}

function isBookingResult(value) {
  return Boolean(value)
    && typeof value === 'object'
    && typeof value.state === 'string'
    && value.campus === CAMPUS
    && value.operation === 'reserve';
}

function unresolvedResult(state, items = [], fields = {}) {
  const result = {
    state,
    campus: CAMPUS,
    timeZone: TIME_ZONE,
    items,
    complete: fields.complete === true,
    untrustedContent: true
  };
  if (fields.reason) result.reason = fields.reason;
  if (fields.message) result.message = fields.message;
  return result;
}

function isUnresolvedResult(value) {
  return Boolean(value)
    && typeof value === 'object'
    && typeof value.state === 'string'
    && value.campus === CAMPUS
    && value.timeZone === TIME_ZONE
    && Array.isArray(value.items)
    && value.operation === undefined;
}

function upstreamState(kind) {
  return kind === 'not_connected' ? 'not_connected' : 'failure';
}

export function createLibraryBooking({ withSchoolContext, now = () => Date.now(), dataDir = null } = {}) {
  if (typeof withSchoolContext !== 'function') {
    throw new TypeError('withSchoolContext must be a function');
  }
  if (typeof now !== 'function') throw new TypeError('now must be a function');

  const plans = new Map();
  const loaded = loadDurable(dataDir);
  let durableUnreadable = loaded.unreadable;
  if (!durableUnreadable) {
    for (const row of loaded.rows) plans.set(row.id, row);
  }

  function durableReadable() {
    if (!dataDir) return true;
    if (durableUnreadable) return false;
    if (loadDurable(dataDir).unreadable) {
      durableUnreadable = true;
      return false;
    }
    return true;
  }

  function prune() {
    const current = clockMs(now);
    for (const [id, row] of plans) {
      if (row.busy) continue;
      // Only an unclaimed ready plan may expire here.  Sending/ambiguous plans
      // are never removed automatically; a terminal plan keeps its in-memory
      // result until capacity policy explicitly evicts it.
      if (row.state === 'ready' && current - row.createdAt > PLAN_TTL_MS) plans.delete(id);
    }
  }

  function ensureCapacity() {
    if (plans.size < MAX_PLANS) return true;
    const evictable = [...plans.entries()]
      .filter(([, row]) => !row.busy && row.state !== 'uncertain' && row.state !== 'executing')
      .sort((a, b) => a[1].createdAt - b[1].createdAt);
    for (const [id] of evictable) {
      if (plans.size < MAX_PLANS) break;
      plans.delete(id);
    }
    return plans.size < MAX_PLANS;
  }

  // Atomic durable marker for a plan that is about to be sent or whose outcome
  // is unknown.  It contains only identity/duplicate/readback fields.
  function syncDurable() {
    if (!dataDir) return true;
    if (!durableReadable()) return false;
    try {
      const rows = [...plans.values()]
        .filter((row) => row.state === 'executing' || row.state === 'uncertain')
        .map(serializeDurablePlan);
      if (rows.length > MAX_DURABLE_PLANS) return false;
      const file = durablePath(dataDir);
      mkdirSync(dirname(file), { recursive: true });
      const temporary = `${file}.tmp-${process.pid}-${Date.now()}`;
      writeFileSync(temporary, JSON.stringify({ version: DURABLE_VERSION, plans: rows }), {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
        flush: true
      });
      renameSync(temporary, file);
      return true;
    } catch {
      return false;
    }
  }

  async function scoped(operation, fallback, accepts = isBookingResult) {
    let captured = null;
    try {
      const returned = await withSchoolContext(async (context) => {
        if (!context) {
          captured = fallback('not_connected');
          return captured;
        }
        captured = await operation(context);
        return captured;
      });
      if (accepts(captured)) return captured;
      if (accepts(returned)) return returned;
      return fallback('failure');
    } catch (error) {
      return fallback(isNotConnected(error) ? 'not_connected' : 'failure', timedOut(error) ? 'timeout' : undefined);
    }
  }

  async function prepareInContext(input, context) {
    const session = await openBookingSession(context);
    if (session.kind !== 'ok') {
      return failureResult(upstreamState(session.kind), { plan: null });
    }
    const user = session.user;
    const resolved = await resolveMembers(context, user, input.participants);
    if (resolved.kind === 'invalid') {
      return baseResult('invalid', { reason: resolved.reason, message: resolved.message });
    }
    if (resolved.kind !== 'ok') return failureResult(upstreamState(resolved.kind));
    const room = await locateRoom(context, input.kindId, input.devId, input.begin.date);
    if (room.kind === 'not_found') {
      return baseResult('not_found', { reason: 'resource_not_found', message: MESSAGES.notFound });
    }
    if (room.kind !== 'ok') return failureResult(upstreamState(room.kind));
    const devName = cleanText(room.resource.devName, 160);
    if (!devName) return failureResult('failure', { reason: 'rules_unreadable' });
    const content = {
      version: 1,
      campus: CAMPUS,
      operation: 'reserve',
      kindId: input.kindId,
      devId: input.devId,
      date: input.begin.date,
      begin: input.begin.text,
      end: input.end.text,
      title: input.title,
      members: resolved.members,
      accounts: resolved.accounts,
      people: resolved.members.length,
      appAccNo: user.accNo
    };
    const checked = validateRoom(room.resource, content, resolved.members.length, clockMs(now));
    if (!checked.ok) {
      return baseResult('not_bookable', { reason: checked.reason, message: checked.message });
    }
    const mine = await readMineAll(context, content.date);
    if (mine.kind !== 'ok') {
      return failureResult(upstreamState(mine.kind), {
        reason: mine.kind === 'incomplete' ? 'records_incomplete' : undefined
      });
    }
    const baselineIds = [];
    for (const row of mine.rows) {
      const uuid = uuidOf(row);
      if (!uuid) return failureResult('failure', { reason: 'records_unreadable', message: MESSAGES.recordsUnreadable });
      baselineIds.push(uuid);
    }
    prune();
    if (!ensureCapacity()) {
      return baseResult('invalid', { reason: 'too_many_plans', message: MESSAGES.tooManyPlans });
    }
    const current = clockMs(now);
    const row = {
      id: randomUUID(),
      createdAt: current,
      preparedAt: new Date(current).toISOString(),
      expiresAt: new Date(current + PLAN_TTL_MS).toISOString(),
      content,
      digest: digestOf(content),
      summary: {
        kindId: input.kindId,
        devId: input.devId,
        devName,
        labName: cleanText(room.resource.labName, 120) || null,
        minUser: roomCapacity(room.resource)?.min ?? null,
        maxUser: roomCapacity(room.resource)?.max ?? null
      },
      baselineIds: new Set(baselineIds),
      state: 'ready',
      busy: false,
      requestSent: false,
      accepted: null,
      requiresUserAction: false,
      reason: null,
      message: null,
      reservation: null
    };
    plans.set(row.id, row);
    return view(row);
  }

  async function verifyReservation(context, row) {
    const mine = await readMineAll(context, row.content.date);
    if (mine.kind !== 'ok') return { kind: 'uncertain', reason: 'readback' };
    const matches = matchingReservations(mine.rows, row.content, row.baselineIds);
    if (matches.length === 1) return { kind: 'verified', reservation: publicReservation(matches[0]) };
    if (matches.length > 1) return { kind: 'uncertain', reason: 'ambiguous_readback' };
    return { kind: 'uncertain', reason: 'not_visible' };
  }

  async function confirmInContext(row, context, signal) {
    const session = await openBookingSession(context);
    if (session.kind !== 'ok') {
      return view(row, { state: upstreamState(session.kind), reason: session.kind, message: MESSAGES.notConnectedAtConfirm });
    }
    if (String(session.user.accNo) !== String(row.content.appAccNo)) {
      finish(row, 'state_changed', { reason: 'identity_mismatch', message: MESSAGES.identityMismatch });
      return view(row);
    }
    const room = await locateRoom(context, row.content.kindId, row.content.devId, row.content.date);
    if (room.kind === 'not_found') {
      finish(row, 'state_changed', { reason: 'resource_unavailable', message: MESSAGES.resourceChanged });
      return view(row);
    }
    if (room.kind !== 'ok') {
      return view(row, {
        state: upstreamState(room.kind),
        reason: room.kind,
        message: room.kind === 'not_connected' ? MESSAGES.notConnectedAtConfirm : MESSAGES.failure
      });
    }
    const checked = validateRoom(room.resource, row.content, row.content.members.length, clockMs(now));
    if (!checked.ok) {
      finish(row, 'state_changed', { reason: checked.reason, message: checked.message || MESSAGES.rulesChanged });
      return view(row);
    }
    const mine = await readMineAll(context, row.content.date);
    if (mine.kind !== 'ok') {
      return view(row, {
        state: upstreamState(mine.kind),
        reason: mine.kind === 'incomplete' ? 'records_incomplete' : mine.kind,
        message: mine.kind === 'incomplete'
          ? MESSAGES.recordsUnreadable
          : (mine.kind === 'not_connected' ? MESSAGES.notConnectedAtConfirm : MESSAGES.failure)
      });
    }
    const preWriteIds = new Set();
    for (const entry of mine.rows) {
      const uuid = uuidOf(entry);
      if (!uuid) {
        return view(row, { state: 'failure', reason: 'records_unreadable', message: MESSAGES.recordsUnreadable });
      }
      preWriteIds.add(uuid);
    }
    const existing = matchingReservations(mine.rows, row.content, new Set());
    if (existing.length === 1) {
      finish(row, 'state_changed', { reason: 'already_exists', message: MESSAGES.alreadyExists });
      return view(row);
    }
    if (existing.length > 1) {
      finish(row, 'state_changed', { reason: 'ambiguous_existing', message: MESSAGES.ambiguousExisting });
      return view(row);
    }
    const config = await readCaptchaConfig(context);
    if (config.kind !== 'ok') {
      return view(row, {
        state: upstreamState(config.kind),
        reason: config.kind,
        message: config.kind === 'not_connected' ? MESSAGES.notConnectedAtConfirm : MESSAGES.failure
      });
    }
    if (config.captchaRequired) {
      const known = config.captchaKnown !== false;
      finish(row, 'manual_verification_required', {
        reason: known ? 'captcha_required' : 'captcha_unknown',
        message: known ? MESSAGES.manualVerification : MESSAGES.captchaUnknown,
        requiresUserAction: true
      });
      return view(row);
    }
    if (!context?.request || typeof context.request.post !== 'function') {
      return view(row, { state: 'failure', reason: 'no_post', message: MESSAGES.noPost });
    }
    const pending = [...plans.values()].find(other => other !== row && ['executing','uncertain','verified'].includes(other.state)
      && String(other.content.appAccNo)===String(row.content.appAccNo)
      && other.content.devId===row.content.devId && other.content.date===row.content.date
      && other.content.begin<row.content.end && other.content.end>row.content.begin);
    if (pending) {
      finish(row,'state_changed',{reason:'slot_already_requested',message:'同一场地的重叠时间已有已核实或待核实记录，请先检查原预约；未提交本计划。'});
      return view(row);
    }
    if(signal?.aborted) return view(row,{state:'authorization_required',reason:'confirmation_expired',message:'确认已失效，没有提交。'});
    row.baselineIds = preWriteIds;
    row.state = 'executing';
    row.requestSent = true;
    if (!syncDurable()) {
      row.state = 'ready';
      row.requestSent = false;
      return view(row, { state: 'failure', reason: 'persistence', message: MESSAGES.persistence });
    }
    let response;
    try {
      response = await postJson(context, RESERVATION_PATH, {
        sysKind: 1,
        appAccNo: session.user.accNo,
        memberKind: row.content.members.length > 1 ? 2 : 1,
        resvBeginTime: `${row.content.begin}:00`,
        resvEndTime: `${row.content.end}:00`,
        testName: row.content.title,
        resvKind: 2,
        resvProperty: 0,
        appUrl: '',
        resvMember: row.content.members,
        resvDev: [row.content.devId],
        memo: '',
        captcha: '',
        addServices: []
      });
    } catch {
      finish(row, 'uncertain', { accepted: null, message: MESSAGES.uncertain });
      syncDurable();
      return view(row);
    }
    if (response.kind !== 'ok') {
      finish(row, 'uncertain', { accepted: null, reason: response.reason, message: MESSAGES.uncertain });
      syncDurable();
      return view(row);
    }
    if (response.code !== 0) {
      finish(row, 'rejected', {
        accepted: false,
        reason: 'platform_rejected',
        message: cleanText(response.body.message, 200) || MESSAGES.rejected
      });
      syncDurable();
      return view(row);
    }
    const readback = await verifyReservation(context, row);
    if (readback.kind === 'verified') {
      finish(row, 'verified', {
        accepted: true,
        reason: null,
        message: MESSAGES.verified,
        reservation: readback.reservation
      });
      syncDurable();
      return view(row);
    }
    finish(row, 'uncertain', {
      accepted: null,
      reason: readback.reason || 'readback',
      message: MESSAGES.uncertain
    });
    syncDurable();
    return view(row);
  }

  async function confirmPlan(row, signal) {
    let captured = null;
    try {
      const returned = await withSchoolContext(async (context) => {
        if (!context) {
          captured = view(row, { state: 'not_connected', reason: 'not_connected', message: MESSAGES.notConnectedAtConfirm });
          return captured;
        }
        captured = await confirmInContext(row, context, signal);
        return captured;
      });
      if (isBookingResult(captured)) return captured;
      if (isBookingResult(returned)) return returned;
      return view(row, { state: 'failure', reason: 'failure', message: MESSAGES.failure });
    } catch (error) {
      if (row.state === 'executing') {
        finish(row, 'uncertain', { accepted: null, reason: 'exception', message: MESSAGES.uncertain });
        syncDurable();
        return view(row);
      }
      return view(row, {
        state: isNotConnected(error) ? 'not_connected' : 'failure',
        reason: isNotConnected(error) ? 'not_connected' : 'failure',
        message: isNotConnected(error) ? MESSAGES.notConnectedAtConfirm : MESSAGES.failure
      });
    }
  }

  return Object.freeze({
    async prepare(data) {
      if (!durableReadable()) {
        return failureResult('failure', { reason: 'durable_unreadable', message: MESSAGES.durableUnreadable });
      }
      const input = normalizePrepare(data);
      if (!input.ok) {
        return baseResult('invalid', { reason: 'arguments', message: MESSAGES.invalidArguments });
      }
      return scoped(
        (context) => prepareInContext(input, context),
        (state) => failureResult(state)
      );
    },

    agenda({ from, through }) {
      const failed = (state,reason) => ({state,complete:false,entries:[],...(reason && {reason})});
      return scoped(async context => {
        const session = await openBookingSession(context);
        if (session.kind !== 'ok') return failed(upstreamState(session.kind),session.reason);
        const mine = await readMineAll(context, from, through);
        if (mine.kind !== 'ok') return failed(upstreamState(mine.kind),mine.reason ?? mine.kind);
        const entries = [];
        let complete = true;
        for (const raw of mine.rows) {
          const item = publicReservation(raw);
          const status = Number(item.status);
          // The official history distinguishes approval, payment and participant confirmation from booking success.
          if (!(status & (1 | 2 | 4 | 32 | 64 | 1024 | 2048)) || status & (8 | 16 | 128 | 256 | 512 | 8192)) continue;
          const start = parseTimestamp(item.begin);
          const end = parseTimestamp(item.end);
          if (start === null || end === null || end <= start) { complete = false; continue; }
          const date = shDate(start);
          if (date < from || date > through) continue;
          const room = item.resources.map(device => device.devName || device.roomName).filter(Boolean).join(' / ');
          entries.push({ id: `library_west_${item.id}`, kind: 'reservation', title: room || '西区图书馆预约',
            date, start, end, source: CAMPUS, location: item.resources[0]?.labName ?? '', url: LIBRARY_RESULT_LINK.url });
        }
        return { state: entries.length ? 'ok' : 'empty', complete, entries };
      }, failed,
      result => Array.isArray(result?.entries));
    },

    async reservations({date}={}) {
      if(!parseDate(date)) return unresolvedResult('invalid',[],{reason:'date',message:'请选择有效日期。'});
      return scoped(async context=>{
        const session=await openBookingSession(context);
        if(session.kind!=='ok') return unresolvedResult(upstreamState(session.kind),[],{message:MESSAGES.session});
        const mine=await readMineAll(context,date);
        if(mine.kind!=='ok') return unresolvedResult(upstreamState(mine.kind),[],{reason:mine.kind,message:MESSAGES.recordsUnreadable});
        const items=mine.rows.map(publicReservation);
        return {...unresolvedResult(items.length?'ok':'empty',items,{complete:true}),date,review:LIBRARY_RESULT_LINK};
      },state=>unresolvedResult(state,[],{message:state==='not_connected'?MESSAGES.notConnected:MESSAGES.failure}),isUnresolvedResult);
    },

    async unresolved() {
      if (!durableReadable()) {
        return unresolvedResult('failure', [], {
          reason: 'durable_unreadable',
          message: MESSAGES.durableUnreadable
        });
      }
      return scoped(
        async (context) => {
          const session = await openBookingSession(context);
          if (session.kind !== 'ok') {
            return unresolvedResult(upstreamState(session.kind), [], {
              reason: session.kind,
              message: session.kind === 'not_connected' ? MESSAGES.notConnected : MESSAGES.failure
            });
          }
          const items = [...plans.values()]
            .filter((row) => (row.state === 'uncertain' || row.state === 'executing')
              && String(row.content.appAccNo) === String(session.user.accNo))
            .sort((a, b) => a.content.begin.localeCompare(b.content.begin) || a.createdAt - b.createdAt)
            .map((row) => ({
              planId: row.id,
              state: 'uncertain',
              resource: { devName: row.summary.devName, labName: row.summary.labName },
              begin: row.content.begin,
              end: row.content.end,
              date: row.content.date,
              purpose: row.content.title,
              receiptCheck: 'available'
            }));
          return unresolvedResult('ok', items, { complete: true });
        },
        (state) => unresolvedResult(state, [], {
          reason: state,
          message: state === 'not_connected' ? MESSAGES.notConnected : MESSAGES.failure,
          ...(state === 'failure' ? { fault: makeFault('upstream', 'library_unresolved_failed') } : {})
        }),
        isUnresolvedResult
      );
    },

    async confirm(data, signal) {
      const value = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
      const planId = typeof value.planId === 'string' ? value.planId.trim() : '';
      const digest = typeof value.digest === 'string' ? value.digest.trim() : '';
      if (!durableReadable()) {
        return baseResult('failure', {
          planId: planId || null,
          reason: 'durable_unreadable',
          message: MESSAGES.durableUnreadable,
          fault: makeFault('storage', 'durable_unreadable')
        });
      }
      const row = plans.get(planId);
      if (!row) {
        return baseResult('invalid', {
          planId: planId || null,
          reason: 'plan_not_found',
          message: MESSAGES.planNotFound
        });
      }
      if (value.authorized !== true) {
        return view(row, { state: 'authorization_required', reason: 'authorization_required', message: MESSAGES.authorizationRequired });
      }
      if (digest !== row.digest) {
        return view(row, { state: 'authorization_required', reason: 'digest_mismatch', message: MESSAGES.digestMismatch });
      }
      if (row.busy) return view(row, { state: 'busy', reason: 'busy', message: MESSAGES.busy });
      if (row.state !== 'ready') return view(row);
      if (!durableReadable()) {
        return view(row, { state: 'failure', reason: 'durable_unreadable', message: MESSAGES.durableUnreadable });
      }
      if (clockMs(now) >= Date.parse(row.expiresAt)) {
        finish(row, 'expired', { reason: 'expired', message: MESSAGES.expired });
        return view(row);
      }
      row.busy = true;
      try {
        return await confirmPlan(row, signal);
      } finally {
        row.busy = false;
      }
    },

    async status(data) {
      const value = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
      const planId = typeof value.planId === 'string' ? value.planId.trim() : '';
      const row = plans.get(planId);
      if (!row) {
        return baseResult('invalid', {
          planId: planId || null,
          reason: 'plan_not_found',
          message: MESSAGES.planNotFound
        });
      }
      if (row.busy) return minimalStatus(row, 'busy', 'busy', MESSAGES.busy);
      if(row.state==='ready') return view(row);
      if(row.state!=='uncertain') {
        const unavailable=state=>minimalStatus(row,state,state,MESSAGES.session);
        return scoped(async context=>{
          const session=await openBookingSession(context);
          return session.kind==='ok' && String(session.user.accNo)===String(row.content.appAccNo)
            ? view(row) : unavailable(session.kind==='failure'?'failure':'not_connected');
        },unavailable);
      }
      row.busy = true;
      try {
        return await scoped(
          async (context) => {
            const session = await openBookingSession(context);
            if (session.kind !== 'ok') {
              return minimalStatus(row, 'uncertain', session.kind, MESSAGES.session);
            }
            if (String(session.user.accNo) !== String(row.content.appAccNo)) {
              return minimalStatus(row, 'uncertain', 'identity_mismatch', MESSAGES.identityMismatch);
            }
            const readback = await verifyReservation(context, row);
            if (readback.kind === 'verified') {
              finish(row, 'verified', {
                accepted: true,
                reason: null,
                message: MESSAGES.verified,
                reservation: readback.reservation
              });
              syncDurable();
            } else {
              row.reason = readback.reason || 'readback';
              row.message = MESSAGES.uncertain;
            }
            return view(row);
          },
          (state) => minimalStatus(
            row,
            'uncertain',
            state,
            state === 'not_connected' ? MESSAGES.session : MESSAGES.failure
          )
        );
      } finally {
        row.busy = false;
      }
    }
  });
}
