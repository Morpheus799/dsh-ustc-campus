/**
 * Client and confirmed transaction handler for the USTC High-Tech Campus Library
 * reservation system (`https://hs.lib.ustc.edu.cn/`).
 *
 * Uses the host's authenticated `withSchoolContext` BrowserContext to obtain
 * an HttpOnly session via CAS SSO without storing credentials or handling MFA.
 * Reads space categories, availability/rules, and personal reservation history;
 * write actions (book / cancel) require prepare -> in-chat approval -> single
 * form-urlencoded POST -> official history readback.
 */

import { createHash, randomUUID } from 'node:crypto';
import { approvalFailure, approvalText } from './approval.mjs';
import { makeFault, timedOut } from './faults.mjs';
const readFailure = error => timedOut(error) ? {kind:'failure',reason:'timeout'} : {kind:'failure'};
import { cleanText, isNotConnected } from './library-spaces.mjs';
import { HS_LIBRARY_RESULT_LINK } from './result-links.mjs';

export const HS_LIBRARY_ORIGIN = 'https://hs.lib.ustc.edu.cn';
const HS_LIBRARY_HOST = 'hs.lib.ustc.edu.cn';
const HS_LOGIN_SERVICE = 'http://hs.lib.ustc.edu.cn/account/Login';
const CAS_ENTRY_URL = 'https://passport.ustc.edu.cn/login';
const CAS_HOSTS = new Set(['passport.ustc.edu.cn', 'id.ustc.edu.cn']);

const CAMPUS = '高新园区图书馆';
const TIME_ZONE = 'Asia/Shanghai';
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_REDIRECT_HOPS = 8;
const MAX_BODY_CHARS = 2_000_000;
const PLAN_TTL_MS = 15 * 60_000;
const MAX_PLANS = 32;
const DEFAULT_VERIFY_ATTEMPTS = 2;
const DEFAULT_VERIFY_DELAY_MS = 600;

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const ACCOUNT_PATTERN = /^[A-Za-z0-9_.-]{1,50}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIVE_BOOKING_STATES = new Set([1, 2, 3, 4, 10, 12]);
const CANCELLABLE_STATES = new Set([3, 4]);

export const HS_STATE_TEXT = Object.freeze({
  1: '进行中',
  2: '未签到',
  3: '预约成功',
  4: '代预约成功',
  5: '取消预约',
  6: '管理员取消',
  7: '已结束',
  8: '已违约',
  9: '暂离中',
  10: '进行中',
  11: '审核未通过',
  12: '未审核'
});

function boundedInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isSafeInteger(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function positiveInt(value) {
  const num = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function nonNegativeInt(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  const num = Number(value);
  return Number.isSafeInteger(num) && num >= 0 ? num : fallback;
}

function isValidDate(value) {
  if (typeof value !== 'string') return false;
  const match = DATE_PATTERN.exec(value.trim());
  if (!match) return false;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function hhmmMinutes(value) {
  if (typeof value !== 'string') return null;
  const match = TIME_PATTERN.exec(value.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function formatMinutes(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function stripHtmlTags(value, max = 120) {
  if (typeof value !== 'string') return '';
  const spaced = value.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, ' ');
  return cleanText(spaced, max);
}

function normalizeTimeShort(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  const match = /^(\d{2}):(\d{2})(?::\d{2})?$/.exec(trimmed);
  if (match) return `${match[1]}:${match[2]}`;
  const dtMatch = /^\d{4}-\d{2}-\d{2}[ T](\d{2}):(\d{2})/.exec(trimmed);
  if (dtMatch) return `${dtMatch[1]}:${dtMatch[2]}`;
  return cleanText(trimmed, 32);
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function digestOf(value) {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function responseStatus(response) {
  try {
    return Number(typeof response.status === 'function' ? response.status() : response.status);
  } catch {
    return 0;
  }
}

function responseUrl(response, fallback) {
  try {
    const raw = typeof response.url === 'function' ? response.url() : response.url;
    return raw ? new URL(raw, fallback) : new URL(fallback);
  } catch {
    return null;
  }
}

function responseHeaders(response) {
  try {
    const headers = typeof response.headers === 'function' ? response.headers() : response.headers;
    return headers && typeof headers === 'object' ? headers : {};
  } catch {
    return {};
  }
}

function redirectLocation(response) {
  const headers = responseHeaders(response);
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'location' && typeof value === 'string' && value) return value;
  }
  return null;
}

async function disposeResponse(response) {
  if (typeof response?.dispose !== 'function') return;
  try {
    await response.dispose();
  } catch {
    /* ignore */
  }
}

async function responseText(response) {
  try {
    const value = await response.text();
    if (typeof value !== 'string' || value.length > MAX_BODY_CHARS) return null;
    return value;
  } catch {
    return null;
  }
}

function looksLikeLoginHtml(text) {
  return typeof text === 'string'
    && /^\s*</.test(text)
    && /统一身份认证|登录|login|CAS/i.test(text);
}

function allowedNavUrl(raw, base) {
  let url;
  try {
    url = new URL(raw, base);
  } catch {
    return null;
  }
  if (url.port || url.username || url.password) return null;
  if (url.hostname === HS_LIBRARY_HOST) {
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url;
  }
  if (CAS_HOSTS.has(url.hostname) && url.protocol === 'https:') {
    return url;
  }
  return null;
}

async function hsGet(context, path, query = {}, opts = {}) {
  const url = new URL(`${HS_LIBRARY_ORIGIN}${path}`);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) {
      url.searchParams.set(key, String(value));
    }
  }

  let response;
  try {
    response = await context.request.get(url.href, {
      timeout: opts.timeout ?? DEFAULT_TIMEOUT_MS,
      maxRedirects: 0,
      failOnStatusCode: false,
      headers: { accept: 'application/json' }
    });
  } catch (error) {
    return readFailure(error);
  }

  const status = responseStatus(response);
  if (status === 401 || status === 403 || (status >= 300 && status < 400)) {
    await disposeResponse(response);
    return { kind: 'not_connected' };
  }
  if (status !== 200) {
    await disposeResponse(response);
    return { kind: 'failure' };
  }

  const text = await responseText(response);
  await disposeResponse(response);
  if (text === null) return { kind: 'failure' };

  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return looksLikeLoginHtml(text) ? { kind: 'not_connected' } : { kind: 'failure' };
  }
  if (!body || typeof body !== 'object') return { kind: 'failure' };

  if (body.message === false) {
    const contentText = cleanText(typeof body.content === 'string' ? body.content : '', 240);
    if (/没有登[陆录]|未登[陆录]|login/i.test(contentText)) {
      return { kind: 'not_connected' };
    }
    return { kind: 'rejected', message: contentText || '高新园区图书馆平台返回失败。' };
  }
  if (body.message !== true) return { kind: 'failure' };
  return { kind: 'ok', content: body.content, body };
}

async function hsPostForm(context, path, formObject, opts = {}) {
  if (!context || !context.request || typeof context.request.post !== 'function') {
    return { kind: 'failure', reason: 'no_post' };
  }
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(formObject)) {
    params.set(key, value === undefined || value === null ? '' : String(value));
  }

  let response;
  try {
    response = await context.request.post(`${HS_LIBRARY_ORIGIN}${path}`, {
      data: params.toString(),
      timeout: opts.timeout ?? DEFAULT_TIMEOUT_MS,
      maxRedirects: 0,
      failOnStatusCode: false,
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded; charset=UTF-8'
      }
    });
  } catch {
    return { kind: 'uncertain' };
  }

  const status = responseStatus(response);
  if (status === 401 || status === 403 || (status >= 300 && status < 400)) {
    await disposeResponse(response);
    return { kind: 'not_connected' };
  }
  if (status !== 200) {
    await disposeResponse(response);
    return { kind: 'uncertain' };
  }

  const text = await responseText(response);
  await disposeResponse(response);
  if (text === null) return { kind: 'uncertain' };

  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return looksLikeLoginHtml(text) ? { kind: 'not_connected' } : { kind: 'uncertain' };
  }
  if (!body || typeof body !== 'object') return { kind: 'uncertain' };

  if (body.message === false) {
    const contentText = cleanText(typeof body.content === 'string' ? body.content : '', 240);
    if (/没有登[陆录]|未登[陆录]|login/i.test(contentText)) {
      return { kind: 'not_connected' };
    }
    return { kind: 'rejected', message: contentText || '高新园区图书馆平台未接受本次请求。' };
  }
  if (body.message === true) {
    return { kind: 'ok', content: body.content };
  }
  return { kind: 'uncertain' };
}

async function ensureHsSession(context, opts) {
  if (!context || !context.request || typeof context.request.get !== 'function') {
    return { kind: 'not_connected' };
  }

  const first = await hsGet(context, '/desktopAppointment/getUserAccount', {}, opts);
  if (first.kind === 'ok') {
    const userAccount = typeof first.content?.userAccount === 'string' ? first.content.userAccount.trim() : '';
    if (ACCOUNT_PATTERN.test(userAccount)) {
      return { kind: 'ok', userAccount };
    }
    return { kind: 'failure' };
  }
  if (first.kind !== 'not_connected') {
    return first;
  }

  // Initiate silent CAS SSO without renew=true so an already authenticated
  // school session signs into hs.lib.ustc.edu.cn directly.
  let current = new URL(CAS_ENTRY_URL);
  current.searchParams.set('service', HS_LOGIN_SERVICE);
  let landedOnHs = false;

  for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop += 1) {
    let response;
    try {
      response = await context.request.get(current.href, {
        timeout: opts.timeout ?? DEFAULT_TIMEOUT_MS,
        maxRedirects: 0,
        failOnStatusCode: false
      });
    } catch (error) {
      return readFailure(error);
    }

    const status = responseStatus(response);
    if (status === 401 || status === 403) {
      await disposeResponse(response);
      return { kind: 'not_connected' };
    }

    if (status >= 300 && status < 400) {
      const location = redirectLocation(response);
      await disposeResponse(response);
      if (!location) return { kind: 'failure' };
      const next = allowedNavUrl(location, current);
      if (!next) return { kind: 'failure' };
      current = next;
      if (current.hostname === HS_LIBRARY_HOST) {
        landedOnHs = true;
      }
      continue;
    }

    const finalUrl = responseUrl(response, current.href);
    const bodyText = await responseText(response);
    await disposeResponse(response);
    if (!finalUrl) return { kind: 'failure' };
    if (CAS_HOSTS.has(finalUrl.hostname)) {
      return { kind: 'not_connected' };
    }
    if (finalUrl.hostname === HS_LIBRARY_HOST) {
      if (looksLikeLoginHtml(bodyText)) return { kind: 'not_connected' };
      landedOnHs = true;
      break;
    }
    return { kind: 'failure' };
  }

  if (!landedOnHs) return { kind: 'failure' };

  const after = await hsGet(context, '/desktopAppointment/getUserAccount', {}, opts);
  if (after.kind !== 'ok') {
    return after.kind === 'not_connected' ? { kind: 'not_connected' } : { kind: 'failure', reason:after.reason };
  }
  const userAccount = typeof after.content?.userAccount === 'string' ? after.content.userAccount.trim() : '';
  if (!ACCOUNT_PATTERN.test(userAccount)) return { kind: 'failure' };
  return { kind: 'ok', userAccount };
}

function buildRuleSummary(raw, leastOrders) {
  const openStart = normalizeTimeShort(raw.startTime) || '未知';
  const openEnd = normalizeTimeShort(raw.endTime) || '未知';
  const maxHours = nonNegativeInt(raw.BookingPeriod);
  const days = nonNegativeInt(raw.AppointDaysCount);
  const earlySign = nonNegativeInt(raw.earlySign);
  const lateSign = nonNegativeInt(raw.lateSign);
  const needAudit = Number(raw.needAudit) === 1;
  const parts = [`开放时段 ${openStart}–${openEnd}`];
  if (maxHours !== null && maxHours > 0) parts.push(`单次最长 ${maxHours} 小时`);
  if (days !== null) parts.push(`提前最多 ${days} 天可约`);
  parts.push(leastOrders > 0 ? `至少需邀请 ${leastOrders} 位同伴` : '可单人预约');
  if (earlySign !== null || lateSign !== null) {
    parts.push(`可提前 ${earlySign ?? 0} 分钟签到、迟到不超过 ${lateSign ?? 0} 分钟`);
  }
  if (needAudit) parts.push('需审核');
  return parts.join('，');
}

function mapDateRules(raw, spaceLeastOrders = null) {
  const leastFromDate = nonNegativeInt(raw.leastOrders, 0);
  const leastOtherParticipants = spaceLeastOrders !== null ? nonNegativeInt(spaceLeastOrders, leastFromDate) : leastFromDate;
  const bookableDates = Array.isArray(raw.AppointmentDateList)
    ? raw.AppointmentDateList.map((d) => cleanText(d?.dateName, 16)).filter((d) => isValidDate(d))
    : [];
  const openStart = normalizeTimeShort(raw.startTime) || null;
  const openEnd = normalizeTimeShort(raw.endTime) || null;
  const maxHours = nonNegativeInt(raw.BookingPeriod);
  const maxAdvanceDays = nonNegativeInt(raw.AppointDaysCount);
  const stepMinutes = nonNegativeInt(raw.orderTime);
  const earlySignMinutes = nonNegativeInt(raw.earlySign);
  const lateSignMinutes = nonNegativeInt(raw.lateSign);
  const needAudit = Number(raw.needAudit) === 1;
  const maxConcurrentAppointments = nonNegativeInt(raw.canAppointNum);
  const introduction = cleanText(raw.SpaceIntroduction ?? raw.Explain ?? '', 240) || null;

  return {
    bookableDates,
    openStart,
    openEnd,
    maxHours,
    maxAdvanceDays,
    stepMinutes,
    leastOtherParticipants,
    earlySignMinutes,
    lateSignMinutes,
    needAudit,
    maxConcurrentAppointments,
    introduction,
    ruleSummary: buildRuleSummary(raw, leastOtherParticipants)
  };
}

function defaultSlotWithin(openStart, openEnd) {
  const sMin = hhmmMinutes(openStart ?? '07:00');
  const eMin = hhmmMinutes(openEnd ?? '23:00');
  if (sMin === null || eMin === null || sMin >= eMin) {
    return { startTime: '08:00', endTime: '09:00' };
  }
  const slotEnd = Math.min(eMin, sMin + 60);
  return { startTime: formatMinutes(sMin), endTime: formatMinutes(slotEnd) };
}

function mapRoom(raw, { slotChecked = false, leastOtherParticipants = 0 } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const resId = positiveInt(raw.resID ?? raw.resId);
  const name = cleanText(raw.resNameShow ?? raw.resName, 120);
  const roomCode = cleanText(raw.resName ?? raw.resNameShow, 80);
  if (!resId || !name) return null;

  // Never copy raw.administratorsID (staff names/IDs) out of this mapper.
  const canUse = Number(raw.CanUse) === 1;
  const appointmentPower = Number(raw.appointmentPower) === 1;
  const usedCode = nonNegativeInt(raw.used, null);
  const isSeatMap = raw.mapID !== null && raw.mapID !== undefined && Number(raw.mapID) > 0;
  const isTeamOnly = Number(raw.isteam) === 2;
  const rawAvailable = usedCode === 2 && canUse && appointmentPower;
  const occupiedSlots = Array.isArray(raw.reservationDateModel)
    ? raw.reservationDateModel
      .map((slot) => {
        const start = cleanText(slot?.startTime, 32);
        const end = cleanText(slot?.endTime, 32);
        return start && end ? { start, end } : null;
      })
      .filter(Boolean)
    : [];

  return {
    resId,
    name,
    roomCode,
    building: cleanText(raw.buildName, 80) || null,
    partitionId: positiveInt(raw.partitionID ?? raw.partitionId),
    specifications: cleanText(raw.specifications, 40) || null,
    minRequiredPeople: Math.max(nonNegativeInt(raw.peopleNumber, 1), 1 + leastOtherParticipants),
    availableForSlot: slotChecked ? rawAvailable : null,
    statusText: slotChecked
      ? (rawAvailable ? '可约' : (canUse && appointmentPower ? '该时段已被占用' : '当前不可约'))
      : '未指定时段，请查看全天占用',
    canUse,
    appointmentPower,
    isTeamOnly,
    isSeatMap,
    occupiedSlots
  };
}

function mapHistoryItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const appointmentId = positiveInt(raw.appointmentId);
  if (!appointmentId) return null;
  const stateCode = nonNegativeInt(raw.appointmentState, null);
  return {
    appointmentId,
    date: cleanText(raw.dateName, 16) || null,
    startTime: normalizeTimeShort(raw.startTime) || null,
    endTime: normalizeTimeShort(raw.endTime) || null,
    partitionName: cleanText(raw.partionName ?? raw.partitionName, 80) || null,
    resourceName: cleanText(raw.resourceName, 120) || null,
    stateCode,
    stateText: stateCode !== null ? (HS_STATE_TEXT[stateCode] ?? '已结束') : '未知',
    cancellable: stateCode !== null && CANCELLABLE_STATES.has(stateCode)
  };
}

function partitionNeedsPortalForm(partitionId, rules, room) {
  return partitionId === 56 || partitionId === 57 || rules.needAudit || room?.isTeamOnly === true;
}

export function createHsLibrary({
  withSchoolContext,
  now = Date.now,
  requestTimeoutMs = DEFAULT_TIMEOUT_MS,
  verifyAttempts = DEFAULT_VERIFY_ATTEMPTS,
  verifyDelayMs = DEFAULT_VERIFY_DELAY_MS
} = {}) {
  if (typeof withSchoolContext !== 'function') {
    throw new TypeError('withSchoolContext must be a function');
  }

  const plans = new Map();
  const clockMs = () => (typeof now === 'function' ? Number(now()) : Date.now());
  const timeout = boundedInt(requestTimeoutMs, DEFAULT_TIMEOUT_MS, 1_000, 120_000);

  function pruneExpired() {
    const t = clockMs();
    for (const [id, plan] of plans) {
      if (plan.state === 'ready' && plan.expiresAt <= t) {
        plan.state = 'expired';
      }
      if (plans.size > MAX_PLANS && plan.state !== 'executing' && plan.state !== 'uncertain') {
        plans.delete(id);
      }
    }
  }

  async function runWithContext(fn) {
    try {
      return await withSchoolContext(async (context) => {
        if (!context) return { kind: 'not_connected' };
        return fn(context);
      });
    } catch (error) {
      return isNotConnected(error) ? { kind: 'not_connected' } : readFailure(error);
    }
  }

  function view(plan, extra = {}) {
    const resolvedState = extra.state ?? plan.state;
    const fault = extra.fault ?? (resolvedState === 'uncertain'
      ? makeFault('uncertain', 'hs_library_receipt_uncertain')
      : resolvedState === 'failure'
        ? makeFault('upstream', 'hs_library_action_failed')
        : null);
    return {
      state: plan.state,
      campus: CAMPUS,
      planId: plan.planId,
      action: plan.content.action,
      requestSent: plan.requestSent,
      accepted: plan.accepted,
      plan: {
        ...plan.content,
        preparedAt: plan.preparedAt,
        expiresAt: new Date(plan.expiresAt).toISOString(),
        validMinutes: Math.round(PLAN_TTL_MS / 60_000)
      },
      review: HS_LIBRARY_RESULT_LINK,
      ...(plan.reservation ? { reservation: plan.reservation } : {}),
      ...(plan.reason ? { reason: plan.reason } : {}),
      ...(plan.message ? { message: plan.message } : {}),
      ...(fault ? { fault } : {}),
      untrustedContent: true,
      ...extra
    };
  }

  async function readSpaceState(context, { groupId, partitionId, date, startTime, endTime }, opts) {
    const isTeam = (partitionId === 56 || partitionId === 57) ? 2 : 0;
    const dateRes = await hsGet(context, '/desktopAppointment/getAppointmentDateNew', {
      id: groupId,
      PartionID: partitionId,
      type: 1,
      isTeam,
      isEntire: false
    }, opts);
    if (dateRes.kind !== 'ok') return dateRes;
    if (!dateRes.content || typeof dateRes.content !== 'object') return { kind: 'failure' };

    const baseRules = mapDateRules(dateRes.content);
    const hasExplicitSlot = Boolean(startTime && endTime);
    const slot = hasExplicitSlot ? { startTime, endTime } : defaultSlotWithin(baseRules.openStart, baseRules.openEnd);

    const spacesRes = await hsGet(context, '/desktopAppointment/getAppointmentSpaces', {
      PartionID: partitionId,
      dateName: date,
      startTime: slot.startTime,
      endTime: slot.endTime,
      resgroupId: groupId,
      isTeam
    }, opts);
    if (spacesRes.kind !== 'ok') return spacesRes;
    if (!spacesRes.content || !Array.isArray(spacesRes.content.ResInfoModelLis)) {
      return { kind: 'failure' };
    }

    const rules = mapDateRules(dateRes.content, spacesRes.content.leastOrders);
    const rooms = spacesRes.content.ResInfoModelLis
      .map((r) => mapRoom(r, { slotChecked: hasExplicitSlot, leastOtherParticipants: rules.leastOtherParticipants }))
      .filter(Boolean);
    return { kind: 'ok', rules, slot, explicitSlot: hasExplicitSlot, rooms, isTeam };
  }

  async function fetchGroupsAndPartitions(context, opts) {
    const groupRes = await hsGet(context, '/basemanage/selAppointPartiresGroup', {}, opts);
    if (groupRes.kind !== 'ok') return groupRes;
    if (!Array.isArray(groupRes.content)) return { kind: 'failure' };

    const groups = [];
    for (const rawGroup of groupRes.content) {
      const groupId = positiveInt(rawGroup?.id);
      const name = stripHtmlTags(rawGroup?.resgroupName ?? '', 120);
      if (!groupId || !name) continue;
      const partRes = await hsGet(context, '/desktopAppointment/getAppointmentPartion', { resgroupId: groupId }, opts);
      if (partRes.kind !== 'ok') return partRes;
      const rawParts = Array.isArray(partRes.content) ? partRes.content : [];
      const partitions = rawParts.map((p) => {
        const partitionId = positiveInt(p?.PartionID ?? p?.partitionId);
        const partName = cleanText(p?.PartionName ?? p?.partitionName, 120);
        if (!partitionId || !partName) return null;
        return {
          partitionId,
          name: partName,
          introduction: cleanText(p?.SpaceIntroduction, 200) || null,
          isSeatMap: p?.MapID !== null && p?.MapID !== undefined && Number(p.MapID) > 0,
          isTeamDefault: partitionId === 56 || partitionId === 57
        };
      }).filter(Boolean);
      groups.push({ groupId, name, partitions });
    }
    return { kind: 'ok', groups };
  }

  async function resolveRoomByCode(context, { roomCode, date, startTime, endTime }, opts) {
    const groupsRes = await fetchGroupsAndPartitions(context, opts);
    if (groupsRes.kind !== 'ok') return groupsRes;
    const targetKey = roomCode.trim().toLowerCase();
    const matches = [];
    for (const grp of groupsRes.groups) {
      for (const part of grp.partitions) {
        const stateRes = await readSpaceState(context, {
          groupId: grp.groupId,
          partitionId: part.partitionId,
          date,
          startTime,
          endTime
        }, opts);
        if (stateRes.kind !== 'ok') continue;
        for (const room of stateRes.rooms) {
          if (room.roomCode.toLowerCase() === targetKey || room.name.toLowerCase() === targetKey) {
            matches.push({ groupId: grp.groupId, partitionId: part.partitionId, partitionName: part.name, stateRes, room });
          }
        }
      }
    }
    if (matches.length === 0) {
      return { kind: 'blocked', state: 'not_found', message: `未找到房间号为「${roomCode}」的高新园区图书馆空间，请核对房间号。` };
    }
    if (matches.length > 1) {
      const choices = matches.map((m) => `${m.partitionName}(groupId=${m.groupId}, partitionId=${m.partitionId}, resId=${m.room.resId})`).join('、');
      return { kind: 'blocked', state: 'invalid', message: `找到多个同名房间，请指明具体编号：${choices}。` };
    }
    return { kind: 'ok', ...matches[0] };
  }

  async function scanHistory(context, { maxPages = 5, pageSize = 20 } = {}, opts) {
    const allItems = [];
    let total = 0;
    for (let pageNum = 1; pageNum <= maxPages; pageNum += 1) {
      const res = await hsGet(context, '/desktopAppointment/getAppointmentHistory', { pageSize, pageNum }, opts);
      if (res.kind !== 'ok') return res;
      const list = Array.isArray(res.content?.userRecordsList) ? res.content.userRecordsList : null;
      if (!list) return { kind: 'failure' };
      total = nonNegativeInt(res.content?.total, list.length);
      for (const row of list) {
        const mapped = mapHistoryItem(row);
        if (mapped) allItems.push(mapped);
      }
      if (pageNum * pageSize >= total || list.length === 0) break;
    }
    return { kind: 'ok', items: allItems, total };
  }

  async function categories() {
    const res = await runWithContext(async (context) => {
      const opts = { timeout };
      const session = await ensureHsSession(context, opts);
      if (session.kind !== 'ok') return session;
      return fetchGroupsAndPartitions(context, opts);
    });

    if (res.kind === 'not_connected') {
      return { state: 'not_connected', campus: CAMPUS, groups: [], message: '该功能需要登录学校账号，请在左侧「校园」页右上角登录后再试。', untrustedContent: true };
    }
    if (res.kind !== 'ok') {
      return {
        state: 'failure',
        campus: CAMPUS,
        groups: [],
        message: '暂时无法读取高新园区图书馆空间分类。',
        fault: makeFault('upstream', 'hs_library_categories_failed'),
        untrustedContent: true
      };
    }
    return {
      state: res.groups.length > 0 ? 'ok' : 'empty',
      campus: CAMPUS,
      groups: res.groups,
      complete: true,
      untrustedContent: true
    };
  }

  async function availability({ groupId, partitionId, date, startTime, endTime } = {}) {
    const gId = positiveInt(groupId);
    const pId = positiveInt(partitionId);
    if (!gId || !pId || !isValidDate(date)) {
      return { state: 'invalid', campus: CAMPUS, message: '请提供有效的 groupId、partitionId 和 YYYY-MM-DD 日期。', untrustedContent: true };
    }
    const hasStart = startTime !== undefined && startTime !== null && String(startTime).trim() !== '';
    const hasEnd = endTime !== undefined && endTime !== null && String(endTime).trim() !== '';
    if (hasStart !== hasEnd) {
      return { state: 'invalid', campus: CAMPUS, message: 'startTime 和 endTime 需同时提供，或同时省略。', untrustedContent: true };
    }
    let cleanStart = null;
    let cleanEnd = null;
    if (hasStart) {
      const sMin = hhmmMinutes(startTime);
      const eMin = hhmmMinutes(endTime);
      if (sMin === null || eMin === null || sMin >= eMin) {
        return { state: 'invalid', campus: CAMPUS, message: '请提供有效的 HH:MM 起止时间，且结束时间须晚于开始时间。', untrustedContent: true };
      }
      cleanStart = formatMinutes(sMin);
      cleanEnd = formatMinutes(eMin);
    }

    const res = await runWithContext(async (context) => {
      const opts = { timeout };
      const session = await ensureHsSession(context, opts);
      if (session.kind !== 'ok') return session;
      return readSpaceState(context, { groupId: gId, partitionId: pId, date, startTime: cleanStart, endTime: cleanEnd }, opts);
    });

    if (res.kind === 'not_connected') {
      return { state: 'not_connected', campus: CAMPUS, rooms: [], message: '该功能需要登录学校账号，请在左侧「校园」页右上角登录后再试。', untrustedContent: true };
    }
    if (res.kind === 'rejected') {
      return { state: 'failure', campus: CAMPUS, rooms: [], message: res.message, untrustedContent: true };
    }
    if (res.kind !== 'ok') {
      return {
        state: 'failure',
        campus: CAMPUS,
        rooms: [],
        message: '暂时无法读取高新园区图书馆可用空间。',
        fault: makeFault('upstream', 'hs_library_availability_failed'),
        untrustedContent: true
      };
    }
    return {
      state: res.rooms.length > 0 ? 'ok' : 'empty',
      campus: CAMPUS,
      timeZone: TIME_ZONE,
      groupId: gId,
      partitionId: pId,
      date,
      slotChecked: res.explicitSlot,
      queriedSlot: res.explicitSlot ? res.slot : null,
      ...(res.explicitSlot ? {} : { note: '未指定具体时段，以下展示各房间全天已被占用的时段；传入 startTime 和 endTime 可直接核对具体时段能否预约。' }),
      rules: res.rules,
      rooms: res.rooms,
      complete: true,
      untrustedContent: true
    };
  }

  async function reservations({ page = 1, pageSize = 10 } = {}) {
    const pageNum = boundedInt(page, 1, 1, 50);
    const size = boundedInt(pageSize, 10, 1, 50);

    const res = await runWithContext(async (context) => {
      const opts = { timeout };
      const session = await ensureHsSession(context, opts);
      if (session.kind !== 'ok') return session;
      const hist = await hsGet(context, '/desktopAppointment/getAppointmentHistory', { pageSize: size, pageNum }, opts);
      if (hist.kind !== 'ok') return hist;
      const list = Array.isArray(hist.content?.userRecordsList) ? hist.content.userRecordsList : null;
      if (!list) return { kind: 'failure' };
      const items = list.map(mapHistoryItem).filter(Boolean);
      const total = nonNegativeInt(hist.content?.total, items.length);
      return { kind: 'ok', items, total };
    });

    if (res.kind === 'not_connected') {
      return { state: 'not_connected', campus: CAMPUS, items: [], message: '该功能需要登录学校账号，请在左侧「校园」页右上角登录后再试。', untrustedContent: true };
    }
    if (res.kind !== 'ok') {
      return {
        state: 'failure',
        campus: CAMPUS,
        items: [],
        message: '暂时无法读取高新园区图书馆预约记录。',
        fault: makeFault('upstream', 'hs_library_reservations_failed'),
        untrustedContent: true
      };
    }
    return {
      state: res.items.length > 0 ? 'ok' : 'empty',
      campus: CAMPUS,
      page: pageNum,
      pageSize: size,
      total: res.total,
      items: res.items,
      complete: true,
      untrustedContent: true
    };
  }

  async function agenda({ from, through }) {
    const res = await runWithContext(async context => {
      const opts = { timeout };
      const session = await ensureHsSession(context, opts);
      if (session.kind !== 'ok') return session;
      const pageSize = 50;
      const entries = new Map();
      let complete = true;
      for (let pageNum = 1; pageNum <= 5; pageNum++) {
        const hist = await hsGet(context, '/desktopAppointment/getAppointmentHistory', { pageSize, pageNum }, opts);
        if (hist.kind !== 'ok' || !Array.isArray(hist.content?.userRecordsList)) {
          return {kind:hist.kind === 'not_connected' ? hist.kind : 'failure', reason:hist.reason, entries:[...entries.values()]};
        }
        const rows = hist.content.userRecordsList;
        for (const raw of rows) {
          const item = mapHistoryItem(raw);
          if (!item || !ACTIVE_BOOKING_STATES.has(item.stateCode) || item.stateCode === 12) continue;
          if (!isValidDate(item.date)) { complete = false; continue; }
          if ((from && item.date < from) || (through && item.date > through)) continue;
          if (hhmmMinutes(item.startTime) === null || hhmmMinutes(item.endTime) === null || item.endTime <= item.startTime) {
            complete = false;
            continue;
          }
          const id = `library_hs_${item.appointmentId}`;
          entries.set(id, { id, kind: 'reservation', title: item.resourceName || '高新园区图书馆预约', date: item.date,
            startTime: item.startTime, endTime: item.endTime, source: CAMPUS, location: item.partitionName,
            url: HS_LIBRARY_RESULT_LINK.url });
        }
        const total = nonNegativeInt(hist.content.total);
        if (total === null ? rows.length < pageSize : pageNum * pageSize >= total) break;
        if (rows.length < pageSize || pageNum === 5) { complete = false; break; }
      }
      return { kind: 'ok', complete, entries: [...entries.values()] };
    });
    if (res.kind !== 'ok') return { state: res.kind, complete: false, entries: res.entries ?? [], ...(res.reason && {reason:res.reason}) };
    return { state: res.entries.length ? 'ok' : 'empty', complete: res.complete, entries: res.entries };
  }

  function validateSlotAgainstRules(rules, date, startTime, endTime) {
    if (rules.bookableDates.length > 0 && !rules.bookableDates.includes(date)) {
      return { ok: false, state: 'not_bookable', message: '所选日期不在当前可预约日期范围内。' };
    }
    const sMin = hhmmMinutes(startTime);
    const eMin = hhmmMinutes(endTime);
    const openS = hhmmMinutes(rules.openStart ?? '00:00');
    const openE = hhmmMinutes(rules.openEnd ?? '23:59');
    if (sMin === null || eMin === null || sMin >= eMin) {
      return { ok: false, state: 'invalid', message: '请提供有效的起止时间，且结束时间须晚于开始时间。' };
    }
    if (openS !== null && openE !== null && (sMin < openS || eMin > openE)) {
      return { ok: false, state: 'not_bookable', message: `所选时间不在开放时段（${rules.openStart}–${rules.openEnd}）内。` };
    }
    if (rules.maxHours !== null && rules.maxHours > 0 && (eMin - sMin) > rules.maxHours * 60) {
      return { ok: false, state: 'not_bookable', message: `所选时长超过单次最大预约时长（${rules.maxHours} 小时）。` };
    }
    return { ok: true };
  }

  async function verifyParticipants(context, selfAccount, rawParticipants, leastOrders, opts) {
    if (!Array.isArray(rawParticipants)) {
      return { ok: false, state: 'invalid', message: 'participants 须为同伴学号列表。' };
    }
    const deduped = [];
    const seen = new Set();
    for (const entry of rawParticipants) {
      if (typeof entry !== 'string') {
        return { ok: false, state: 'invalid', message: '同伴学号格式无效。' };
      }
      const id = entry.trim();
      if (!ACCOUNT_PATTERN.test(id)) {
        return { ok: false, state: 'invalid', message: `同伴学号格式无效：${id}` };
      }
      if (id === selfAccount || seen.has(id)) continue;
      seen.add(id);
      deduped.push(id);
    }
    if (deduped.length > 20) {
      return { ok: false, state: 'invalid', message: '同伴数量超出限制（最多 20 人）。' };
    }
    if (deduped.length < leastOrders) {
      return {
        ok: false,
        state: 'invalid',
        message: `该空间至少需要邀请 ${leastOrders} 位同伴（请传入同伴学号）。`
      };
    }

    const verified = [];
    for (const pid of deduped) {
      const searchRes = await hsGet(context, '/basemanage/searchUserFromAllUserLists', {
        searchType: /^[a-zA-Z]{0,2}\d+$/.test(pid) ? 1 : 0,
        searchKey: pid,
        pageNum: 1
      }, opts);
      if (searchRes.kind === 'not_connected') return { ok: false, state: 'not_connected' };
      if (searchRes.kind !== 'ok' || !Array.isArray(searchRes.content?.content)) {
        return { ok: false, state: 'failure', message: '未能核对邀请同伴学号，请稍后重试。' };
      }
      const exact = searchRes.content.content.find((u) => String(u?.userId ?? '').trim() === pid);
      if (!exact) {
        return { ok: false, state: 'invalid', message: `未在学校预约用户库中找到学号 ${pid}。` };
      }
      verified.push(pid);
    }
    return { ok: true, participants: verified };
  }

  async function prepareBooking({
    groupId,
    partitionId,
    resId,
    roomCode,
    date,
    startTime,
    endTime,
    theme = '',
    participants = []
  } = {}) {
    pruneExpired();
    const gId = positiveInt(groupId);
    const pId = positiveInt(partitionId);
    const rId = positiveInt(resId);
    const cleanCode = cleanText(typeof roomCode === 'string' ? roomCode : '', 60);
    const hasNumericIds = Boolean(gId && pId && rId);
    const sMin = hhmmMinutes(startTime);
    const eMin = hhmmMinutes(endTime);
    if ((!hasNumericIds && !cleanCode) || !isValidDate(date) || sMin === null || eMin === null || sMin >= eMin) {
      return { state: 'invalid', campus: CAMPUS, message: '请提供房间号（roomCode）或完整编号（groupId、partitionId、resId），以及日期和 HH:MM 起止时间。', untrustedContent: true };
    }
    const cleanStart = formatMinutes(sMin);
    const cleanEnd = formatMinutes(eMin);
    const cleanTheme = cleanText(typeof theme === 'string' ? theme : '', 100);

    const res = await runWithContext(async (context) => {
      const opts = { timeout };
      const session = await ensureHsSession(context, opts);
      if (session.kind !== 'ok') return session;

      let resolvedGroupId = gId;
      let resolvedPartitionId = pId;
      let resolvedResId = rId;
      let stateRes;
      let room;

      if (hasNumericIds) {
        stateRes = await readSpaceState(context, {
          groupId: gId,
          partitionId: pId,
          date,
          startTime: cleanStart,
          endTime: cleanEnd
        }, opts);
        if (stateRes.kind !== 'ok') return stateRes;
        room = stateRes.rooms.find((item) => item.resId === rId) ?? null;
      } else {
        const located = await resolveRoomByCode(context, {
          roomCode: cleanCode,
          date,
          startTime: cleanStart,
          endTime: cleanEnd
        }, opts);
        if (located.kind !== 'ok') return located;
        resolvedGroupId = located.groupId;
        resolvedPartitionId = located.partitionId;
        resolvedResId = located.room.resId;
        stateRes = located.stateRes;
        room = located.room;
      }

      if (partitionNeedsPortalForm(resolvedPartitionId, stateRes.rules, room)) {
        return {
          kind: 'blocked',
          state: 'requires_portal_form',
          message: '该空间需要团队审核资料或观影信息，请前往高新园区图书馆官网完成预约。'
        };
      }
      if (room?.isSeatMap) {
        return {
          kind: 'blocked',
          state: 'requires_portal_form',
          message: '该区域需要在平面图上选座，请前往高新园区图书馆官网完成预约。'
        };
      }
      if (!room) {
        return { kind: 'blocked', state: 'not_found', message: '所选空间不在该分区列表中，请重新查询。' };
      }

      const ruleCheck = validateSlotAgainstRules(stateRes.rules, date, cleanStart, cleanEnd);
      if (!ruleCheck.ok) {
        return { kind: 'blocked', state: ruleCheck.state, message: ruleCheck.message };
      }
      if (!room.availableForSlot) {
        return { kind: 'blocked', state: 'not_bookable', message: '该空间在所选时段已被占用或不可预约。' };
      }

      const partnerCheck = await verifyParticipants(
        context,
        session.userAccount,
        participants,
        stateRes.rules.leastOtherParticipants,
        opts
      );
      if (!partnerCheck.ok) {
        if (partnerCheck.state === 'not_connected') return { kind: 'not_connected' };
        if (partnerCheck.state === 'failure') return { kind: 'failure', message: partnerCheck.message };
        return { kind: 'blocked', state: partnerCheck.state, message: partnerCheck.message };
      }

      const histRes = await scanHistory(context, { maxPages: 2, pageSize: 20 }, opts);
      if (histRes.kind !== 'ok') return histRes;
      const duplicate = histRes.items.find((item) => (
        item.stateCode !== null
        && ACTIVE_BOOKING_STATES.has(item.stateCode)
        && item.date === date
        && item.startTime === cleanStart
        && item.endTime === cleanEnd
        && item.resourceName === room.roomCode
      ));
      if (duplicate) {
        return {
          kind: 'blocked',
          state: 'already_exists',
          message: '本人预约记录中已存在该空间同时段的预约。'
        };
      }

      return {
        kind: 'ok',
        owner: session.userAccount,
        groupId: resolvedGroupId,
        partitionId: resolvedPartitionId,
        resId: resolvedResId,
        room,
        verifiedParticipants: partnerCheck.participants
      };
    });

    if (res.kind === 'not_connected') {
      return { state: 'not_connected', campus: CAMPUS, message: '该功能需要登录学校账号，请在左侧「校园」页右上角登录后再试。', untrustedContent: true };
    }
    if (res.kind === 'rejected') {
      return { state: 'failure', campus: CAMPUS, message: res.message, untrustedContent: true };
    }
    if (res.kind === 'failure') {
      return {
        state: 'failure',
        campus: CAMPUS,
        message: res.message || '未能核实高新园区图书馆空间信息，请稍后重试。',
        fault: makeFault('upstream', 'hs_library_prepare_failed'),
        untrustedContent: true
      };
    }
    if (res.kind === 'blocked') {
      return {
        state: res.state,
        campus: CAMPUS,
        requestSent: false,
        message: res.message,
        review: HS_LIBRARY_RESULT_LINK,
        untrustedContent: true
      };
    }

    const content = {
      version: 1,
      action: 'book',
      groupId: res.groupId,
      partitionId: res.partitionId,
      resId: res.resId,
      roomName: res.room.name,
      roomCode: res.room.roomCode,
      building: res.room.building,
      date,
      startTime: cleanStart,
      endTime: cleanEnd,
      theme: cleanTheme,
      otherParticipantCount: res.verifiedParticipants.length
    };
    const t = clockMs();
    const plan = {
      planId: randomUUID(),
      state: 'ready',
      content,
      digest: digestOf(content),
      owner: res.owner,
      participants: res.verifiedParticipants,
      requestSent: false,
      accepted: null,
      reservation: null,
      preparedAt: new Date(t).toISOString(),
      expiresAt: t + PLAN_TTL_MS,
      busy: false,
      reason: null,
      message: '高新园区图书馆预约草稿已准备，尚未提交。请在本对话确认后提交。'
    };
    plans.set(plan.planId, plan);
    return view(plan);
  }

  async function prepareCancel({ appointmentId, date, roomCode } = {}) {
    pruneExpired();
    const apptId = positiveInt(appointmentId);
    const cleanCode = cleanText(typeof roomCode === 'string' ? roomCode : '', 60);
    const hasDateRoom = Boolean(!apptId && isValidDate(date) && cleanCode);
    if (!apptId && !hasDateRoom) {
      return { state: 'invalid', campus: CAMPUS, message: '请提供 appointmentId，或同时提供预约日期（YYYY-MM-DD）和房间号。', untrustedContent: true };
    }

    const res = await runWithContext(async (context) => {
      const opts = { timeout };
      const session = await ensureHsSession(context, opts);
      if (session.kind !== 'ok') return session;

      const histRes = await scanHistory(context, { maxPages: 5, pageSize: 20 }, opts);
      if (histRes.kind !== 'ok') return histRes;
      let target = null;
      if (apptId) {
        target = histRes.items.find((item) => item.appointmentId === apptId) ?? null;
      } else {
        const key = cleanCode.toLowerCase();
        const matches = histRes.items.filter((item) => item.date === date && item.resourceName?.trim().toLowerCase() === key);
        const cancellableMatches = matches.filter((item) => item.cancellable);
        if (cancellableMatches.length > 1) {
          return { kind: 'blocked', state: 'invalid', message: '当天该房间有多条可取消预约，请传入具体的 appointmentId。' };
        }
        target = cancellableMatches[0] ?? matches[0] ?? null;
      }
      if (!target) {
        return { kind: 'blocked', state: 'not_found', message: '未在本人近期预约记录中找到匹配的预约。' };
      }
      if (!target.cancellable) {
        return { kind: 'blocked', state: 'not_cancellable', message: `该预约当前状态为「${target.stateText}」，无法取消。` };
      }
      return { kind: 'ok', owner: session.userAccount, target };
    });

    if (res.kind === 'not_connected') {
      return { state: 'not_connected', campus: CAMPUS, message: '该功能需要登录学校账号，请在左侧「校园」页右上角登录后再试。', untrustedContent: true };
    }
    if (res.kind === 'failure' || res.kind === 'rejected') {
      return {
        state: 'failure',
        campus: CAMPUS,
        message: '未能核实预约记录状态，请稍后重试。',
        ...(res.kind === 'failure' ? { fault: makeFault('upstream', 'hs_library_cancel_prepare_failed') } : {}),
        untrustedContent: true
      };
    }
    if (res.kind === 'blocked') {
      return {
        state: res.state,
        campus: CAMPUS,
        requestSent: false,
        message: res.message,
        review: HS_LIBRARY_RESULT_LINK,
        untrustedContent: true
      };
    }

    const content = {
      version: 1,
      action: 'cancel',
      appointmentId: res.target.appointmentId,
      partitionName: res.target.partitionName,
      resourceName: res.target.resourceName,
      date: res.target.date,
      startTime: res.target.startTime,
      endTime: res.target.endTime,
      stateText: res.target.stateText
    };
    const t = clockMs();
    const plan = {
      planId: randomUUID(),
      state: 'ready',
      content,
      digest: digestOf(content),
      owner: res.owner,
      participants: [],
      requestSent: false,
      accepted: null,
      reservation: null,
      preparedAt: new Date(t).toISOString(),
      expiresAt: t + PLAN_TTL_MS,
      busy: false,
      reason: null,
      message: '高新园区图书馆取消预约草稿已准备，尚未提交。请在本对话确认后执行取消。'
    };
    plans.set(plan.planId, plan);
    return view(plan);
  }

  function formatApprovalDetails(plan) {
    const c = plan.content;
    if (c.action === 'cancel') {
      return [
        '操作：取消高新园区图书馆预约',
        `预约单号：${c.appointmentId}`,
        `区域/房间：${approvalText(c.partitionName || '未知')} · ${approvalText(c.resourceName || '未知')}`,
        `日期与时段：${c.date || '未知'} ${c.startTime || ''}–${c.endTime || ''}`
      ].join('\n');
    }
    const lines = [
      `场地：高新园区图书馆 · ${approvalText(c.roomName)}`,
      `区域：${approvalText(c.building || `分区 ${c.partitionId}`)}`,
      `日期与时段：${c.date} ${c.startTime}–${c.endTime}（北京时间）`,
      `人数：${1 + c.otherParticipantCount}（含本人，同伴 ${c.otherParticipantCount} 人）`
    ];
    if (c.theme) lines.push(`主题：${approvalText(c.theme)}`);
    return lines.join('\n');
  }

  async function verifyHistoryReadback(context, plan, hintItem, opts, signal) {
    const attempts = Math.max(1, verifyAttempts);
    const c = plan.content;
    for (let i = 0; i < attempts; i += 1) {
      if (i > 0) await sleep(verifyDelayMs, signal);
      if (signal?.aborted) break;
      const histRes = await scanHistory(context, { maxPages: 3, pageSize: 20 }, opts);
      if (histRes.kind !== 'ok') continue;
      if (c.action === 'book') {
        const hit = histRes.items.find((item) => (
          item.stateCode !== null
          && ACTIVE_BOOKING_STATES.has(item.stateCode)
          && item.date === c.date
          && item.startTime === c.startTime
          && item.endTime === c.endTime
          && item.resourceName === c.roomCode
        ));
        if (hit) {
          return {
            kind: 'verified',
            reservation: {
              ...hit,
              ...(hintItem?.earlySignTime ? { earlySignTime: cleanText(String(hintItem.earlySignTime), 32) } : {}),
              ...(hintItem?.lateSignTime ? { lateSignTime: cleanText(String(hintItem.lateSignTime), 32) } : {})
            }
          };
        }
      } else {
        const hit = histRes.items.find((item) => item.appointmentId === c.appointmentId);
        if (!hit || hit.stateCode === 5 || !ACTIVE_BOOKING_STATES.has(hit.stateCode)) {
          return { kind: 'verified', reservation: hit ?? null };
        }
      }
    }
    return { kind: 'uncertain' };
  }

  async function confirm({ planId } = {}, approve, signal) {
    pruneExpired();
    if (typeof planId !== 'string' || !UUID_PATTERN.test(planId)) {
      return { state: 'invalid', campus: CAMPUS, message: '请提供有效的预约计划编号。', untrustedContent: true };
    }
    const plan = plans.get(planId);
    if (!plan) {
      return { state: 'not_found', campus: CAMPUS, planId, message: '找不到此预约计划，或计划已过期，请重新准备。', untrustedContent: true };
    }
    if (plan.busy) {
      return { state: 'busy', campus: CAMPUS, planId, message: '此预约请求正在处理中，请等待当前操作结束。', untrustedContent: true };
    }
    if (plan.state !== 'ready') {
      return view(plan);
    }
    if (plan.expiresAt <= clockMs()) {
      plan.state = 'expired';
      plan.message = '预约计划已过期，请重新准备。';
      return view(plan);
    }
    if (typeof approve !== 'function') {
      return { state: 'authorization_required', campus: CAMPUS, planId, message: '需要在对话中明确确认后才能提交。', untrustedContent: true };
    }

    plan.busy = true;
    try {
      const opKey = plan.content.action === 'book' ? 'hs_library_book' : 'hs_library_cancel';
      const decision = await approve(opKey, formatApprovalDetails(plan), signal);
      if (signal?.aborted) {
        return { state: 'expired', campus: CAMPUS, planId, requestSent: false, message: '确认已失效，没有提交。', untrustedContent: true };
      }
      if (decision !== 'approved') {
        return { state: decision, campus: CAMPUS, planId, requestSent: false, message: approvalFailure(decision), untrustedContent: true };
      }
      if (plan.expiresAt <= clockMs()) {
        plan.state = 'expired';
        plan.message = '预约计划已过期，没有提交。';
        return view(plan);
      }

      const execRes = await runWithContext(async (context) => {
        const opts = { timeout };
        const session = await ensureHsSession(context, opts);
        if (session.kind !== 'ok') return session;
        if (session.userAccount !== plan.owner) {
          return { kind: 'state_changed', reason: 'identity_mismatch', message: '学校账号已变化，请重新准备。' };
        }

        const c = plan.content;
        if (c.action === 'book') {
          const preflight = await readSpaceState(context, {
            groupId: c.groupId,
            partitionId: c.partitionId,
            date: c.date,
            startTime: c.startTime,
            endTime: c.endTime
          }, opts);
          if (preflight.kind !== 'ok') return preflight;
          const room = preflight.rooms.find((r) => r.resId === c.resId);
          if (!room || !room.availableForSlot || preflight.rules.leastOtherParticipants > plan.participants.length) {
            return { kind: 'state_changed', reason: 'availability_changed', message: '该空间可预约状态或同伴要求已变化，请重新准备。' };
          }
          const ruleCheck = validateSlotAgainstRules(preflight.rules, c.date, c.startTime, c.endTime);
          if (!ruleCheck.ok) {
            return { kind: 'state_changed', reason: ruleCheck.state, message: ruleCheck.message };
          }
        } else {
          const histRes = await scanHistory(context, { maxPages: 5, pageSize: 20 }, opts);
          if (histRes.kind !== 'ok') return histRes;
          const target = histRes.items.find((item) => item.appointmentId === c.appointmentId);
          if (!target || !target.cancellable) {
            return { kind: 'state_changed', reason: 'not_cancellable', message: '该预约记录已不在可取消状态，未重复提交。' };
          }
        }

        plan.state = 'executing';
        plan.requestSent = true;
        let post;
        if (c.action === 'book') {
          post = await hsPostForm(context, '/desktopAppointment/affirmAppointment', {
            id: String(c.groupId),
            PartionID: String(c.partitionId),
            dateName: c.date,
            startTime: c.startTime,
            endTime: c.endTime,
            userId: session.userAccount,
            theme: c.theme,
            auditFilePath: '',
            isTeam: '0',
            resTypeID: String(c.groupId),
            wantWatch: '',
            otherAppointees: plan.participants.join('&'),
            resourceId: String(c.resId),
            isChair: 'false'
          }, opts);
          if (post.kind === 'ok' && Array.isArray(post.content) && post.content.length > 0 && post.content[0]?.appointmentState === false) {
            return { kind: 'rejected', message: cleanText(post.content[0].appointmentHint ?? '预约未通过。', 240) };
          }
        } else {
          post = await hsPostForm(context, '/desktopAppointment/appointmentCancelAppointment', {
            appointmentId: String(c.appointmentId)
          }, opts);
        }

        if (post.kind === 'rejected') {
          return { kind: 'rejected', message: post.message };
        }
        if (post.kind !== 'ok') {
          return { kind: 'uncertain', accepted: null, message: '提交状态待核实，请用 hs_library_booking_status 查询最新状态。' };
        }

        const hintItem = Array.isArray(post.content) ? post.content[0] : null;
        const verified = await verifyHistoryReadback(context, plan, hintItem, opts, signal);
        if (verified.kind === 'verified') {
          return { kind: 'verified', reservation: verified.reservation };
        }
        return { kind: 'uncertain', accepted: true, message: '请求已发送，记录尚未刷新，请稍后用 hs_library_booking_status 查询。' };
      });

      if (execRes.kind === 'not_connected') {
        if (!plan.requestSent) {
          return { state: 'not_connected', campus: CAMPUS, planId, requestSent: false, message: '学校会话不可用，没有提交。', untrustedContent: true };
        }
        plan.state = 'uncertain';
        plan.message = '提交后会话不可用，请稍后用 hs_library_booking_status 查询。';
        return view(plan);
      }
      if (execRes.kind === 'failure') {
        plan.state = 'failure';
        plan.message = '确认前未能连上高新园区图书馆平台，没有提交。';
        return view(plan);
      }
      if (execRes.kind === 'state_changed') {
        plan.state = 'state_changed';
        plan.reason = execRes.reason ?? 'state_changed';
        plan.message = execRes.message;
        return view(plan);
      }
      if (execRes.kind === 'rejected') {
        plan.state = 'rejected';
        plan.accepted = false;
        plan.message = execRes.message;
        return view(plan);
      }
      if (execRes.kind === 'verified') {
        plan.state = 'verified';
        plan.accepted = true;
        plan.reservation = execRes.reservation ?? null;
        plan.message = plan.content.action === 'book'
          ? '已在高新园区图书馆官方预约记录中核实预约成功。'
          : '已在高新园区图书馆官方预约记录中核实取消成功。';
        return view(plan);
      }

      plan.state = 'uncertain';
      plan.accepted = execRes.accepted ?? null;
      plan.message = execRes.message;
      return view(plan);
    } finally {
      plan.busy = false;
    }
  }

  async function status({ planId } = {}) {
    pruneExpired();
    if (typeof planId !== 'string' || !UUID_PATTERN.test(planId)) {
      return { state: 'invalid', campus: CAMPUS, message: '请提供有效的预约计划编号。', untrustedContent: true };
    }
    const plan = plans.get(planId);
    if (!plan) {
      return { state: 'not_found', campus: CAMPUS, planId, message: '找不到此预约计划，或计划已过期。', untrustedContent: true };
    }
    if (plan.state !== 'uncertain') {
      return view(plan);
    }

    const res = await runWithContext(async (context) => {
      const opts = { timeout };
      const session = await ensureHsSession(context, opts);
      if (session.kind !== 'ok') return session;
      if (session.userAccount !== plan.owner) return { kind: 'still_uncertain' };
      return verifyHistoryReadback(context, plan, null, opts, null);
    });

    if (res.kind === 'verified') {
      plan.state = 'verified';
      plan.accepted = true;
      plan.reservation = res.reservation ?? null;
      plan.message = plan.content.action === 'book'
        ? '已在预约记录中确认预约成功。'
        : '已在预约记录中确认取消成功。';
    }
    return view(plan);
  }

  function clear() {
    plans.clear();
  }

  return Object.freeze({
    categories,
    availability,
    reservations,
    agenda,
    prepareBooking,
    prepareCancel,
    confirm,
    status,
    clear
  });
}
