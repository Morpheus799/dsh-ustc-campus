import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { createSnapshotCache } from './snapshot-cache.mjs';
import { enrollmentFromSummary, localTime, YOUTH_SERVICE } from './youth.mjs';
import { DAY } from './calendar.mjs';
import { BbTodoError, createBbTodos } from './bb-todos.mjs';
import { termCodeFromLabel } from './bb.mjs';
import { classifyError, makeFault, sanitizeFault } from './faults.mjs';
import {
  aggregateCampusZones, CAMPUS_ZONES, normalizeCampusZone, normalizeIdentityFields, normalizePlanSummary, youthGapModules
} from './campus-identity.mjs';

const HOUR = 60 * 60_000;
const RECOVERY_RETRY_MS = 60_000;
const AGES = { timetable: 6 * HOUR, exams: 2 * HOUR, enrolled: HOUR / 2 };
const AGENDA_KEYS = Object.keys(AGES);
const ASSIGNMENT_CACHE = 'assignments-by-term';
const ASSIGNMENT_AGE = HOUR / 2;
const RESERVATION_AGE = 5 * 60_000;
const EMPTY = { state: 'not_connected', complete: false, entries: [] };
const NO_FEED = { extraItems: [], extraSources: [] };
const usable = result => result?.state === 'ok' || result?.state === 'empty';
const usableEnrollment = (value, previous) => usable(value) && (value.complete || !previous?.complete);
const TRANSIENT_STATES = new Set(['pending', 'not_connected', 'expired', 'signed_out']);
const shouldBackoff = value => !TRANSIENT_STATES.has(value?.state);
const inRange = (entry, from, through) => entry.date >= from && entry.date <= through;
// Account-bound recommendation profile. Every value is `{ accountKey, value, readAt }`
// and is used only while its accountKey is the live school owner.
const PROFILE_AGES = Object.freeze({ identity: 24 * HOUR, 'training-summary': 12 * HOUR, 'youth-credits': 6 * HOUR });
const PROFILE_SOURCES = Object.freeze({ identity: '教务学籍信息', 'training-summary': '培养方案修读进度', 'youth-credits': '二课五育学时' });
const PRESSURE_WINDOW = 7 * DAY;
const SNAPSHOT_WINDOW = 30 * DAY;


function* westWeeks(from, through) {
  const day = Date.parse(`${from}T00:00:00Z`);
  const first = day - ((new Date(day).getUTCDay() + 6) % 7) * DAY;
  const last = Date.parse(`${through}T00:00:00Z`);
  for (let week = first; week <= last; week += 7 * DAY) {
    const monday = new Date(week).toISOString().slice(0, 10);
    yield { key: `library-west:${monday}`, from: monday, through: new Date(week + 6 * DAY).toISOString().slice(0, 10) };
  }
}

function toFeed(act) {
  const start = localTime(act.holdStart);
  const end = localTime(act.holdEnd);
  const clock = (value, stamp) => stamp ? value.trim().slice(11, 16) : null;
  const startClock = clock(act.holdStart, start);
  const endClock = clock(act.holdEnd, end);
  return {
    id: `youth-enrolling:${act.id}`, youthItemId: act.id, source: 'youth-enrolling',
    category: 'activity', intent: 'activity', requiresRegistration: true,
    title: act.title, url: YOUTH_SERVICE, date: start?.date ?? null,
    time: startClock && endClock ? `${startClock}-${endClock}` : startClock,
    location: act.location, start: start?.epoch ?? null, end: end?.epoch ?? null,
    secondClassroom: true, organizer: act.organizer, module: act.module ?? null, enrollment: enrollmentFromSummary(act),
    hours: act.hours, registered: act.registered
  };
}

function withoutUnverifiedZero(enrollment) {
  if (!enrollment || enrollment.series === true || enrollment.enrolledCount !== 0
    || Number.isFinite(enrollment.verifiedAt)) return enrollment;
  const { enrolledCount, remainingSlots, ratio, full, ...rest } = enrollment;
  return { ...rest, state: 'cached', note: '旧缓存中的报名人数 0 未证实；请刷新后再看报名人数与余量。' };
}

function normalizeItemEnrollment(item, enrollment) {
  const scrubbed = withoutUnverifiedZero(enrollment);
  if (scrubbed === enrollment) return { ...item, enrollment: scrubbed };
  const { enrolledCount, enrollmentRatio, remainingSlots, full, ...rest } = item;
  return { ...rest, enrollment: scrubbed };
}

function normalizeCachedEnrollment(item) {
  if (!item || typeof item !== 'object') return item;
  const existing = item.enrollment;
  if (existing && typeof existing === 'object') {
    return existing.state === 'cached'
      ? normalizeItemEnrollment(item, existing)
      : normalizeItemEnrollment(item, enrollmentFromSummary(existing));
  }
  let enrolledCount = null;
  let capacity = null;
  let unlimited = false;
  let series = false;
  const ratio = typeof item.enrollmentRatio === 'string' ? item.enrollmentRatio.trim() : '';
  if (ratio.includes('系列')) series = true;
  else {
    const match = /^(\d+)\/(\d+|不限|未知)$/.exec(ratio);
    if (match) {
      enrolledCount = Number(match[1]);
      if (match[2] === '不限') unlimited = true;
      else if (match[2] !== '未知') capacity = Number(match[2]);
    }
  }
  const remainingSlots = Number.isSafeInteger(item.remainingSlots) && item.remainingSlots >= 0
    ? item.remainingSlots
    : null;
  if (!series && !unlimited && capacity === null && enrolledCount === null && remainingSlots === null) return item;
  return normalizeItemEnrollment(item,
    enrollmentFromSummary({ enrolledCount, capacity, unlimited, isSeries: series, remainingSlots }));
}

const normalizedFeeds = new WeakMap();
function normalizedFeed(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.extraItems)) return NO_FEED;
  let normalized = normalizedFeeds.get(value);
  if (!normalized) {
    normalized = { ...value, extraItems: value.extraItems.map(normalizeCachedEnrollment) };
    normalizedFeeds.set(value, normalized);
  }
  return normalized;
}

const BB_ID = /^bb_[A-Za-z0-9_]+:[A-Za-z0-9_]+$/;
const BB_DUE = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}):00\+08:00$/;
const BB_URL = /^https:\/\/(?:www\.)?bb\.ustc\.edu\.cn\//;

function assignmentView(item, extra = {}) {
  if (!item || typeof item !== 'object' || !BB_ID.test(item.id)) return null;
  const title = typeof item.title === 'string' ? item.title.trim().slice(0, 300) : '';
  const due = typeof item.dueAt === 'string' ? BB_DUE.exec(item.dueAt) : null;
  if (!title || !due) return null;
  const url = typeof item.url === 'string' && BB_URL.test(item.url) ? item.url : null;
  const submittedAt = typeof item.submittedAt === 'string' ? item.submittedAt.trim().slice(0, 200) : '';
  const submittedAtMs = Number.isFinite(item.submittedAtMs) ? item.submittedAtMs : undefined;
  return {
    id: item.id,
    kind: 'assignment',
    status: ['draft_present','not_submitted','historical_attempt_present'].includes(item.status) ? item.status : 'unknown',
    title,
    courseTitle: typeof item.courseTitle === 'string' ? item.courseTitle.trim().slice(0, 300) : '',
    source: 'Blackboard',
    dueAt: item.dueAt,
    date: due[1],
    time: due[2],
    ...(url ? { url } : {}),
    ...(submittedAt ? { submittedAt } : {}),
    ...(submittedAtMs === undefined ? {} : { submittedAtMs }),
    ...extra
  };
}

/**
 * Split one synced Blackboard snapshot into the right-hand todo lists.
 * Open rows come from the sync; archived records stay visible while a read
 * omits them, but only in their recorded term. Older untagged records are
 * visible only when the current snapshot proves the same assignment exists.
 */
function assignmentBoard(snapshotItems, completedRecords, term) {
  const current = new Map();
  for (const item of Array.isArray(snapshotItems) ? snapshotItems : []) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string') continue;
    const view = assignmentView(item);
    if (view) current.set(item.id, { view, submitted: item.submitted === true });
  }
  const done = new Map();
  for (const record of Array.isArray(completedRecords) ? completedRecords : []) {
    if (record && typeof record.id === 'string') done.set(record.id, record);
  }
  const open = [];
  const completed = [];
  for (const { view, submitted } of current.values()) {
    const record = done.get(view.id);
    if (submitted || record?.verified) {
      const submittedAt = view.submittedAt || record?.submittedAt;
      const submittedAtMs = view.submittedAtMs ?? record?.submittedAtMs;
      completed.push({ ...view, done: true, doneReason: 'submitted',
        ...(submittedAt ? { submittedAt } : {}),
        ...(Number.isFinite(submittedAtMs) ? { submittedAtMs } : {}) });
    } else if (record) {
      completed.push({ ...view, done: true, doneReason: 'local', completedAt: record.completedAt });
    } else open.push(view);
  }
  for (const record of done.values()) {
    if (!term || record.term !== term || current.has(record.id)) continue;
    const view = assignmentView(record);
    if (view) completed.push({ ...view, done: true, doneReason: record.verified ? 'submitted' : 'local',
      ...(!record.verified ? { completedAt: record.completedAt } : {}) });
  }
  open.sort((a, b) => a.dueAt.localeCompare(b.dueAt) || a.id.localeCompare(b.id));
  const archiveAt = entry => (entry.doneReason === 'submitted' ? entry.submittedAtMs : entry.completedAt) ?? -Infinity;
  completed.sort((a, b) => archiveAt(b) - archiveAt(a) || b.dueAt.localeCompare(a.dueAt) || a.id.localeCompare(b.id));
  return { open, completed };
}

function assignmentState(snapshot, items) {
  if (!usable(snapshot)) return items.length ? 'partial' : (snapshot?.state ?? 'not_connected');
  if (snapshot.complete !== true) return 'partial';
  return items.length ? 'ok' : 'empty';
}

export function createAccountData({ dir, school, youth, bb, libraryBooking, hsLibrary, createExams, onYouthRegistrations, now = Date.now,
  readTrainingPlan: trainingPlanReader = null, currentEpoch = null }) {
  const cache = createSnapshotCache(join(dir, 'school-cache.json'), { now });
  if (!school.ownsCachedData()) cache.clear();
  const exams = createExams(cache);
  const todos = createBbTodos(dir ? join(dir, 'bb-todos.json') : null, { now });
  let epoch = 0;
  let closed = false;
  let restoring;
  let recoveryFailedAt = -Infinity;
  let titledSnapshot;
  let titles = [];
  const supplementStatus = new Map();
  let lastSchoolState = school.status().state;

  function timetable(force) {
    return cache.refresh('timetable', school.semesterAgenda, {
      maxAge: AGES.timetable, force, accept: usable, backoff: shouldBackoff
    });
  }

  const refreshExams = force => exams.snapshot({ force }).catch(error => {
    const fault = classifyError(error);
    const pending = ['SCHOOL_LOGIN_PENDING', 'SCHOOL_MFA_REQUIRED'].includes(error?.code);
    return { ...EMPTY, state: pending ? 'pending' : fault ? 'unavailable' : 'not_connected', ...(fault ? { fault } : {}) };
  });
  const refreshYouth = force => cache.refresh('enrolled', async () => {
    const owner = epoch;
    const previousKey = school.feedAccountKey?.();
    const readAt = now();
    const snapshot = await youth.read({ includeRegistrations: Boolean(onYouthRegistrations) });
    if (!snapshot?.registrations) return snapshot;
    const { registrations, registrationComplete, ...agenda } = snapshot;
    const accountKey = school.feedAccountKey?.();
    if (owner === epoch && !closed && accountKey && (!previousKey || previousKey === accountKey) && usable(snapshot)) {
      onYouthRegistrations?.({ accountKey, items: registrations, complete: registrationComplete === true, readAt });
    }
    return agenda;
  }, { maxAge: AGES.enrolled, force, accept: value => usableEnrollment(value, cache.get('enrolled')?.value), backoff: shouldBackoff });
  function refreshSupplement(source, force) {
    const { key, load, maxAge } = source;
    return cache.refresh(key, async () => {
      const owner = epoch;
      let snapshot;
      try { snapshot = await load(force); }
      catch (error) {
        const code = error?.code;
        const pending = ['SCHOOL_LOGIN_PENDING', 'SCHOOL_MFA_REQUIRED', 'BB_LOGIN_PENDING', 'BB_MFA_REQUIRED'].includes(code);
        const disconnected = ['SCHOOL_NOT_CONNECTED', 'authentication_required', 'BB_SESSION_EXPIRED'].includes(code);
        const fault = pending || disconnected ? null : classifyError(error);
        snapshot = { ...EMPTY, state: pending ? 'pending' : disconnected ? 'not_connected' : 'unavailable', ...(fault ? { fault } : {}) };
      }
      if (source !== assignmentsSource && snapshot?.complete !== true && school.status().state === 'connected' && snapshot?.state !== 'pending') {
        const timeout = snapshot?.reason === 'timeout' || snapshot?.state === 'timeout' || snapshot?.fault?.category === 'timeout';
        const fault = timeout ? makeFault('timeout','library_timeout')
          : snapshot?.state === 'not_connected' ? makeFault('degraded','library_not_connected')
          : snapshot?.reason === 'incomplete' || usable(snapshot) ? makeFault('degraded','library_incomplete')
          : makeFault('upstream','library_upstream');
        snapshot = {...snapshot, fault};
      }
      if (owner === epoch) {
        supplementStatus.delete(key);
        if (supplementStatus.size >= 64) supplementStatus.delete(supplementStatus.keys().next().value);
        supplementStatus.set(key, { state: snapshot.state, complete: snapshot.complete, fault: snapshot.fault });
      }
      return snapshot;
    }, { maxAge, force, accept: value => value?.complete || ((usable(value) || value?.state === 'partial')
      && (key !== ASSIGNMENT_CACHE || !cache.get(key)?.value.complete || cache.get(key)?.value.term !== value.term)) });
  }

  function assignmentScope(snapshot = cache.get('timetable')?.value) {
    return termCodeFromLabel(snapshot?.semesterName);
  }

  const assignmentsSource = bb && { key: ASSIGNMENT_CACHE, maxAge: ASSIGNMENT_AGE, async load(force) {
    const owner = epoch;
    const current = cache.get('timetable');
    const useCache = !force && current && assignmentScope(current.value) && now() - current.at < AGES.timetable;
    const updated = useCache ? current.value : await timetable(force || !assignmentScope()).catch(() => undefined);
    if (owner !== epoch || closed) return EMPTY;
    const snapshot = usable(updated) ? updated : current?.value;
    const term = assignmentScope(snapshot);
    const selection = snapshot?.selectedCourses;
    const courseCodes = selection?.codes ?? [];
    const courseNames = selection?.names?.length ? selection.names : [...new Set((snapshot?.entries ?? []).map(e=>e.title).filter(Boolean))];
    const previous = cache.get(ASSIGNMENT_CACHE)?.value;
    const knownIds = new Set();
    if (term && previous?.term === term) {
      for (const group of [previous.items,previous.undated]) for (const row of group ?? []) {
        const id = /^bb_([^:]+):/.exec(row.id)?.[1];
        if (id) knownIds.add(id);
      }
    }
    return bb.agenda({term,courseCodes,courseNames,knownIds:[...knownIds],
      rosterComplete:usable(updated) && selection?.complete === true});
  } };
  const hsSource = hsLibrary && { key: 'library-hs', load: () => hsLibrary.agenda({}), maxAge: RESERVATION_AGE };
  const westSource = window => ({ key: window.key, load: () => libraryBooking.agenda(window), maxAge: RESERVATION_AGE });

  function refreshAfterWrite(key, load) {
    const owner = epoch;
    const pending = cache.syncing(key) && load(false);
    const refresh = () => owner === epoch && !closed && load(true);
    void Promise.resolve(pending ? pending.then(refresh, refresh) : refresh()).catch(() => {});
  }


  function refreshReservations(campus, date) {
    const source = campus === 'hs' ? hsSource : westSource(westWeeks(date, date).next().value);
    refreshAfterWrite(source.key, force => refreshSupplement(source, force));
  }

  // ---- Account-bound recommendation profile -------------------------------
  // Every profile entry is stored as { accountKey, value, readAt } and is read
  // back only while accountKey is the live school owner, so data fetched for
  // one account can never be shown to the next one after a switch or logout.
  const PROFILE_KEYS = Object.keys(PROFILE_AGES);
  const liveEpoch = () => (typeof currentEpoch === 'function' ? currentEpoch() : epoch);
  const ownerKey = () => (school.ownsCachedData() ? school.feedAccountKey?.() ?? null : null);
  const shDate = ms => new Date(ms + 8 * HOUR).toISOString().slice(0, 10);
  const EMPTY_SNAPSHOT = Object.freeze({ fields: normalizeIdentityFields({}), sources: [], schoolEntries: Object.freeze([]),
    academicPressure: Object.freeze({ exams7d: 0, openAssignments: 0 }), complete: false, fingerprint: null });
  let snapshotCache;

  function profileValue(key) {
    const owner = ownerKey();
    const entry = cache.get(key)?.value;
    return owner && entry?.accountKey === owner ? entry.value ?? null : null;
  }

  function profileStatus() {
    const owner = ownerKey();
    const state = key => {
      if (!owner) return 'not_connected';
      const entry = cache.get(key)?.value;
      return entry?.accountKey === owner ? (entry.value ? 'ok' : 'empty') : 'unavailable';
    };
    return Object.fromEntries(PROFILE_KEYS.map(key => [key, state(key)]));
  }

  function profileLoader(key, readTrainingPlan) {
    if (key === 'identity') {
      return async () => {
        const result = await school.readIdentity();
        return result?.kind === 'connected' ? result.identity : null;
      };
    }
    if (key === 'training-summary') {
      return async () => (typeof readTrainingPlan === 'function' ? normalizePlanSummary(await readTrainingPlan()) : null);
    }
    return async () => {
      const credits = await youth.readCredits({ page: 1, pageSize: 1 });
      if (credits?.state !== 'ok' || !credits.moduleHours) return null;
      // Only the per-module totals are kept; the activity rows are personal records.
      return { moduleHours: { ...credits.moduleHours }, moduleScores: { ...credits.moduleScores } };
    };
  }

  async function refreshRecommendationProfile({ readTrainingPlan = null, force = false } = {}) {
    if (closed || !ownerKey()) return recommendationSnapshot();
    const started = liveEpoch();
    const account = ownerKey();
    const stale = () => closed || liveEpoch() !== started || ownerKey() !== account;
    const readPlan = readTrainingPlan ?? trainingPlanReader;
    // A failing source keeps its previous value, because a loader that throws
    // writes nothing, and never blocks the others. A read that outlives its
    // account or epoch is rejected instead of being stored for whoever signs in next.
    await Promise.all(PROFILE_KEYS.map(key => {
      const existing = cache.get(key)?.value;
      return cache.refresh(key, async () => {
        if (stale()) return undefined;
        const value = await profileLoader(key, readPlan)();
        if (value === null && existing?.accountKey === account && existing.value !== null) return undefined;
        return { accountKey: account, value, readAt: now() };
      }, { maxAge: PROFILE_AGES[key], force: force || (existing?.accountKey != null && existing.accountKey !== account),
        accept: entry => entry?.accountKey === account && !stale() }).catch(() => null);
    }));
    return recommendationSnapshot();
  }

  function freshValue(key, maxAge) {
    const entry = ownerKey() ? cache.get(key) : null;
    return entry && now() - entry.at < maxAge ? entry.value : undefined;
  }
  const RESERVATION_KEYS = (from, through) => ['library-hs', ...Array.from(westWeeks(from, through), week => week.key)];
  const shClock = (date, value) => (typeof value === 'string' ? Date.parse(`${date}T${value.slice(0, 5)}:00+08:00`) : NaN);
  const placeOf = entry => [entry.location, entry.campus, entry.building].filter(Boolean).join(' ');

  // Trusted upcoming rows for time-conflict detection, from a snapshot read for
  // the live owner and still fresh. Rows keep their date and place; a row with a
  // start is timed, and a row with only a date is an all-day block.
  function schoolEntries(from, through) {
    if (!ownerKey()) return [];
    const rows = [];
    const windowStart = Date.parse(`${from}T00:00:00+08:00`);
    const windowEnd = Date.parse(`${through}T23:59:59+08:00`);
    const push = (kind, entries) => {
      for (const entry of Array.isArray(entries) ? entries : []) {
        const date = typeof entry?.date === 'string' ? entry.date : null;
        let start = Number.isFinite(entry?.start) ? entry.start : null;
        let end = Number.isFinite(entry?.end) ? entry.end : null;
        // Official rows that only carry a date and clock times are still timed rows.
        if (start == null && date && entry.startTime && entry.endTime) {
          start = shClock(date, entry.startTime);
          end = shClock(date, entry.endTime);
        }
        if (start == null) {
          if (!date || date < from || date > through) continue;
          rows.push({ kind, title: String(entry.title ?? '').slice(0, 200), date, start: null, end: null });
          continue;
        }
        if (start < windowStart || start > windowEnd) continue;
        const location = placeOf(entry).slice(0, 120);
        rows.push({ kind, ...(kind === 'event' && entry.id && { id: entry.id }), title: String(entry.title ?? '').slice(0, 200), start,
          ...(Number.isFinite(end) && end > start ? { end } : {}), ...(date ? { date } : {}),
          ...(location ? { location } : {}) });
      }
    };
    const timetable = freshValue('timetable', AGES.timetable);
    push('course', timetable && school.sliceAgenda?.(timetable, { from, through })?.entries);
    push('exam', freshValue('exams', AGES.exams)?.entries);
    push('event', freshValue('enrolled', AGES.enrolled)?.entries);
    for (const key of RESERVATION_KEYS(from, through)) push('reservation', freshValue(key, RESERVATION_AGE)?.entries);
    const seen = new Set();
    return rows.filter(row => {
      const id = `${row.kind}|${row.date ?? ''}|${row.start}|${row.end}|${row.title}`;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    }).sort((a, b) => (a.start ?? Date.parse(`${a.date}T00:00:00+08:00`)) - (b.start ?? Date.parse(`${b.date}T00:00:00+08:00`)));
  }

  // Plan §3.1(2): the EAMS record and the timetable weigh the most, then
  // library bookings, exams and enrolled second-classroom activities. Each
  // source's weight is shared by its rows, so one busy week cannot dominate.
  function campusZoneParts() {
    const parts = [];
    const spread = (rows, zoneOf, weight) => {
      const zones = rows.map(zoneOf).filter(Boolean);
      for (const zone of zones) parts.push({ zone, weight: weight / zones.length });
    };
    const timetableZones = (freshValue('timetable', AGES.timetable)?.entries ?? [])
      .map(entry => normalizeCampusZone(placeOf(entry)))
      .filter(Boolean);
    for (const zone of timetableZones) parts.push({ zone, weight: 0.65 / timetableZones.length });
    // Fall back to EAMS campus only when no timetable campus zone could be identified.
    const eamsZone = CAMPUS_ZONES.includes(profileValue('identity')?.eamsCampus) ? profileValue('identity').eamsCampus : null;
    if (eamsZone && !timetableZones.length) parts.push({ zone: eamsZone, weight: 0.55 });
    spread(freshValue('exams', AGES.exams)?.entries ?? [], entry => normalizeCampusZone(placeOf(entry)), 0.15);
    const time = now();
    const bookings = RESERVATION_KEYS(shDate(time), shDate(time + 7 * DAY)).flatMap(key => freshValue(key, RESERVATION_AGE)?.entries ?? []);
    spread(bookings, entry => normalizeCampusZone(placeOf(entry) || entry.source || ''), 0.20);
    spread(freshValue('enrolled', AGES.enrolled)?.entries ?? [], entry => normalizeCampusZone(placeOf(entry)), 0.10);
    return parts;
  }

  // Upcoming exams in the next seven days and assignments still to do. An
  // assignment is open only when it is unsubmitted and not crossed off locally.
  function academicPressure(entries, time) {
    const done = new Set(todos.list().map(item => item.id));
    const snapshot = ownerKey() ? cache.get(ASSIGNMENT_CACHE)?.value : null;
    const term = assignmentScope();
    const open = usable(snapshot) && (!term || snapshot.term === term)
      ? (Array.isArray(snapshot.items) ? snapshot.items : []).filter(item => item?.submitted !== true && !done.has(item.id)).length
      : 0;
    return { exams7d: entries.filter(row => row.kind === 'exam' && row.start >= time && row.start < time + PRESSURE_WINDOW).length, openAssignments: open };
  }

  // Stable cached view for the recommender. It never fetches: the host refreshes
  // the profile after login and on profile access, and reads this in between.
  // The view is rebuilt only when a watched cache entry, the live epoch, the
  // owner, the local todo list or the minute changed, so listing the feed does
  // not rebuild rows.
  function recommendationSnapshot() {
    const owner = ownerKey();
    if (!owner) return EMPTY_SNAPSHOT;
    const time = now();
    const from = shDate(time), through = shDate(time + SNAPSHOT_WINDOW);
    const watched = [...AGENDA_KEYS, ...PROFILE_KEYS, ASSIGNMENT_CACHE, ...RESERVATION_KEYS(from, through)];
    const stamp = [owner, liveEpoch(), Math.floor(time / 60_000), todos.list().length,
      ...watched.map(key => { const entry = cache.get(key); return entry ? `${entry.at}:${entry.value?.accountKey ?? ''}` : ''; })].join('|');
    if (snapshotCache?.stamp === stamp) return snapshotCache.value;
    const identity = profileValue('identity');
    const plan = profileValue('training-summary');
    const credits = profileValue('youth-credits');
    const gaps = youthGapModules(credits?.moduleHours, credits?.moduleScores);
    const fields = normalizeIdentityFields({
      degreeLevel: identity?.degreeLevel, gradeYear: identity?.gradeYear ?? plan?.year ?? null,
      colleges: identity?.college ? [identity.college] : [],
      major: identity?.major, hasMinor: identity?.hasMinor, youthGapModules: gaps
    });
    fields.campusZones = aggregateCampusZones(campusZoneParts());
    if (plan?.freeElectiveGap > 0 || plan?.peOpen === true || plan?.fourHistoryOpen === true || plan?.hasFailedCourse === true) fields.focusStages.push('course_credits');
    if (gaps.length) fields.focusStages.push('youth_credits');
    const schoolRows = schoolEntries(from, through);
    const pressure = academicPressure(schoolRows, time);
    const sources = PROFILE_KEYS.filter(key => profileValue(key) != null).map(key => PROFILE_SOURCES[key]);
    if (fields.campusZones.length) sources.push('本学期课表');
    // Complete only when every real calendar source was read in full for this owner and is still fresh.
    const complete = AGENDA_KEYS.every(key => { const value = freshValue(key, AGES[key]); return usable(value) && value.complete === true; })
      && (!hsLibrary || freshValue('library-hs', RESERVATION_AGE)?.complete === true)
      && (!libraryBooking || Array.from(westWeeks(from, through)).every(({key}) => freshValue(key, RESERVATION_AGE)?.complete === true));
    const fingerprint = createHash('sha256').update(stamp).digest('hex').slice(0, 32);
    snapshotCache = { stamp, value: Object.freeze({ fields, sources, schoolEntries: schoolRows, academicPressure: pressure, complete, fingerprint }) };
    return snapshotCache.value;
  }


  function restoreSession() {
    if (restoring) return restoring;
    const owner = epoch;
    // A timetable promise can settle before sign-in does. Check the live
    // session independently and leave the timetable timestamp alone.
    const task = Promise.resolve().then(async () => {
      if (owner !== epoch || closed) return false;
      const status = school.status().state;
      const live = typeof school.isLive === 'function' ? school.isLive() : status === 'connected';
      if (status !== 'pending' && (status !== 'connected' || !live)) await school.summary();
      return school.status().state === 'connected';
    }).catch(() => false).then(connected => {
      if (owner !== epoch || closed) return false;
      recoveryFailedAt = connected ? -Infinity : now();
      return connected;
    }).finally(() => { if (restoring === task) restoring = undefined; });
    restoring = task;
    return task;
  }

  function refreshDue() {
    if (cache.due('timetable', AGES.timetable)) timetable(false).catch(() => {});
    if (cache.due('exams', AGES.exams)) void refreshExams(false);
    if (cache.due('enrolled', AGES.enrolled)) refreshYouth(false).catch(() => {});
  }

  async function timetableFor(data) {
    const owner = epoch;
    const cached = school.ownsCachedData() && cache.get('timetable')?.value;
    if (cached && school.status().state === 'connected' && cache.due('timetable', AGES.timetable)) timetable(false).catch(() => {});
    const snapshot = cached || await timetable(false);
    return school.sliceAgenda(owner === epoch && snapshot ? snapshot : EMPTY, data);
  }

  async function agenda(data, {waitForSources = false} = {}) {
    const from = data.from, through = data.through;
    const owner = epoch;
    const owned = school.ownsCachedData();
    let rows = AGENDA_KEYS.map(key => owned ? cache.get(key)?.value : undefined);
    const hit = rows.some(Boolean);
    const status = school.status().state;
    if (status === 'connected' && lastSchoolState !== 'connected') cache.clearFailures();
    lastSchoolState = status;
    const force = data.refresh === true;
    let syncing = false;
    const failed = new Map();
    const reservationSources = [...(hsSource ? [hsSource] : []),
      ...(libraryBooking ? Array.from(westWeeks(from, through), westSource) : [])];
    const supplements = assignmentsSource ? [assignmentsSource, ...reservationSources] : reservationSources;
    const reads = [];
    function syncSupplements() {
      for (const source of supplements) {
        const term = source === assignmentsSource && assignmentScope();
        const oldTerm = term && cache.get(source.key)?.value?.term;
        const reload = force || Boolean(oldTerm && oldTerm !== term);
        if (waitForSources || force) reads.push(refreshSupplement(source, reload));
        else if (reload || cache.due(source.key, source.maxAge)) void refreshSupplement(source, reload);
      }
    }
    if (!closed && status !== 'pending' && (force || !hit || waitForSources)) {
      if (status === 'connected' || ((force || waitForSources) && owned) || (await school.credentialStatus()).enabled) {
        if (owner === epoch) {
          const liveReady = typeof school.isLive === 'function' ? school.isLive() : status === 'connected';
          if (status !== 'connected' || (!hit && !liveReady)) {
            const schoolData = await timetable(force);
            if (owner === epoch && (schoolData?.state === 'ok' || school.status().state === 'connected')) {
              syncSupplements();
              rows = [schoolData, ...await Promise.all([refreshExams(force), refreshYouth(force)])];
            } else rows = [schoolData];
          } else {
            syncSupplements();
            rows = await Promise.all([timetable(force), refreshExams(force), refreshYouth(force)]);
          }
          if (owner === epoch && owned) rows = AGENDA_KEYS.map((key, i) => {
            const previous = cache.get(key)?.value;
            const accept = key === 'enrolled' ? usableEnrollment(rows[i], previous) : usable(rows[i]);
            if (!accept) failed.set(key,rows[i]);
            return accept ? rows[i] : previous ?? rows[i];
          });
        }
      }
    } else if (!closed && hit) {
      const refreshAll = () => {
        refreshDue();
        syncSupplements();
      };
      const dueSome = AGENDA_KEYS.some(key => cache.due(key, AGES[key]))
        || supplements.some(({ key, maxAge }) => cache.due(key, maxAge));
      const liveReady = typeof school.isLive === 'function' ? school.isLive() : status === 'connected';
      const resumeOwned = status === 'connected' && owned && !liveReady && dueSome;
      if (status === 'connected' && !resumeOwned) refreshAll();
      else if (status !== 'pending' && (resumeOwned || restoring
        || (now() - recoveryFailedAt >= RECOVERY_RETRY_MS && dueSome))) {
        void restoreSession().then(connected => {
          if (connected && owner === epoch && !closed && school.status().state === 'connected') {
            if (lastSchoolState !== 'connected') cache.clearFailures();
            lastSchoolState = 'connected';
            refreshAll();
          }
        });
      }
      syncing = Boolean(restoring) || AGENDA_KEYS.some(key => cache.syncing(key));
    }

    if (force || waitForSources) await Promise.all(reads);
    const current = owner === epoch && !closed;
    if (!current) rows = [];
    syncing ||= current && (Boolean(restoring) || supplements.some(source => cache.syncing(source.key)));
    const visible = current && school.ownsCachedData();
    function supplemental(source) {
      if (!visible || !source) return EMPTY;
      const cached = cache.get(source.key)?.value ?? EMPTY;
      const last = supplementStatus.get(source.key);
      return last ? { ...cached, ...last } : cached;
    }
    const [schoolData, exam = EMPTY, enrolled = EMPTY] = rows;
    const course = schoolData && school.sliceAgenda(schoolData, { from, through });
    const examRows = exam.entries.filter(entry => inRange(entry, from, through));
    const youthRows = enrolled.entries.filter(entry => inRange(entry, from, through));
    const cachedAssignments = supplemental(assignmentsSource);
    const currentTerm = assignmentScope(schoolData);
    const assignments = currentTerm && cachedAssignments.term !== currentTerm
      ? {...EMPTY, state:cachedAssignments.fault ? 'unavailable' : 'not_connected'} : cachedAssignments;
    const assignmentItems = Array.isArray(assignments.items) ? assignments.items : [];
    const assignmentRows = assignmentBoard(assignmentItems, visible ? todos.list() : [],
      currentTerm ?? assignments.term);
    const bookings = reservationSources.map(supplemental);
    const reservationRows = bookings.flatMap(snapshot => snapshot.entries.filter(entry => inRange(entry, from, through)));
    // A cached success and the most recent sync failure can coexist. Never
    // let one broken service hide a second failure or expose cache keys/dates.
    const faults = [];
    function collect(source, result) {
      const f = sanitizeFault(result?.fault);
      if (!f || faults.some(item => item.source === source && item.code === f.code)) return;
      faults.push({source,...f});
    }
    collect('school',failed.get('timetable') ?? course);
    collect('exams',failed.get('exams') ?? exam);
    collect('youth',failed.get('enrolled') ?? enrolled);
    collect('assignments',cachedAssignments);
    bookings.forEach((booking,i) => collect(reservationSources[i] === hsSource ? 'hs' : 'west',booking));
    const fault = sanitizeFault(faults[0]);
    const age = (key,maxAge) => {
      const at = visible ? cache.get(key)?.at ?? null : null;
      return {at, stale:!at || failed.has(key) || !!supplementStatus.get(key)?.fault || now()-at >= maxAge};
    };
    const reservationTimes = reservationSources.map(s=>age(s.key,s.maxAge));
    const libraryAge = times => ({
      at:times.length && Math.min(...times.map(s=>s.at ?? 0)) || null,
      stale:times.some(s=>s.stale)
    });
    const freshness = {
      school:age('timetable',AGES.timetable), exams:age('exams',AGES.exams), youth:age('enrolled',AGES.enrolled),
      assignments:age(ASSIGNMENT_CACHE,ASSIGNMENT_AGE),
      reservations:libraryAge(reservationTimes),
      west:libraryAge(reservationTimes.filter((_,i)=>reservationSources[i] !== hsSource)),
      hs:hsSource ? age(hsSource.key,hsSource.maxAge) : null
    };
    return {
      ...(fault ? { fault, faults } : {}),
      freshness,
      school: { state: course?.state ?? school.status().state, complete: Boolean(course?.complete) && (!waitForSources || !schoolData?.mappedDates?.length ||
        (schoolData.mappedDates[0] <= from && schoolData.mappedDates.at(-1) >= through)) },
      exams: { state: usable(exam) ? examRows.length ? 'ok' : 'empty' : exam.state, complete: exam.complete },
      youth: { state: enrolled.state, complete: enrolled.complete, verifiedCount: youthRows.length },
      assignments: {
        state: assignmentState(assignments, assignmentItems),
        complete: assignments.complete === true,
        ...(cachedAssignments.state === 'not_connected' && {connection:'not_connected'}),
        term: assignments.term ?? null,
        open: assignmentRows.open,
        completed: assignmentRows.completed
      },
      reservations: { count: reservationRows.length, complete: bookings.every(snapshot => snapshot.complete) },
      schoolEntries: [...(course?.entries ?? []), ...examRows, ...youthRows, ...reservationRows],
      stale: current && !force && (hit || syncing),
      syncing: current && syncing,
      cachedAt: school.ownsCachedData() ? cache.get('timetable')?.at ?? null : null
    };
  }

  async function selectedCourses() {
    if (closed || !school.ownsCachedData()) return null;
    const owner = epoch;
    const cached = cache.get('timetable');
    const result = cached?.value.selectedCourses && now() - cached.at < AGES.timetable
      ? cached.value : await timetable(true);
    return owner === epoch && !closed
      ? result?.selectedCourses ?? cached?.value?.selectedCourses ?? null
      : null;
  }

  function courseTitles() {
    const snapshot = school.ownsCachedData() ? cache.get('timetable')?.value : undefined;
    if (snapshot !== titledSnapshot) {
      titledSnapshot = snapshot;
      titles = snapshot ? [...new Set(snapshot.entries.map(row => row.title).filter(Boolean))].slice(0, 40) : [];
    }
    return titles;
  }

  function feed() {
    const cached = school.ownsCachedData() && cache.get('enrolling')?.value;
    return cached ? normalizedFeed(cached) : NO_FEED;
  }

  function refreshFeed(force) {
    if (closed || school.status().state !== 'connected') return;
    // Opening the feed first must still refresh the recommendation source.
    if (onYouthRegistrations) void refreshYouth(force).catch(() => {});
    return cache.refresh('enrolling', async () => {
      const res = await youth.enrollingFeed();
      if (!usable(res)) return undefined;
      const previous = cache.get('enrolling')?.value;
      const previousItems = new Map((previous?.extraItems ?? []).map(item => [item.youthItemId, item]));
      const items = new Map();
      for (const act of res.items) {
        const item = toFeed(act);
        if (act.countUnverified) {
          const prior = previousItems.get(act.id)?.enrollment;
          if (prior && Number.isSafeInteger(prior.enrolledCount)
            && (prior.enrolledCount > 0 || Number.isFinite(prior.verifiedAt))
            && (prior.unit ? prior.unit === item.enrollment.unit : item.enrollment.unit === 'person')) {
            item.enrollment = {
              ...prior,
              carried: true,
              note: '本次刷新未取得该活动的新计数，沿用上次成功读取的数字。'
            };
          }
        }
        items.set(act.id, item);
      }
      return { complete: !(res.total > items.size), extraItems: [...items.values()], extraSources: [{
        id: 'youth-enrolling', label: '青春科大 · 报名中二课', category: 'activity', fetchedAt: now(), error: null
      }] };
    }, { maxAge: 5 * 60_000, force, accept: Boolean });
  }

  function mutateAssignment(data) {
    if (!school.ownsCachedData()) throw new BbTodoError('请先连接学校账号再管理 Blackboard 作业。');
    if (!data || typeof data !== 'object' || typeof data.id !== 'string' || !BB_ID.test(data.id)) {
      throw new BbTodoError('Blackboard 作业 ID 无效');
    }
    if (data.action !== 'complete' && data.action !== 'uncomplete') throw new BbTodoError('操作须为 complete 或 uncomplete');
    const snapshot = cache.get(ASSIGNMENT_CACHE)?.value;
    const item = (Array.isArray(snapshot?.items) ? snapshot.items : []).find((row) => row?.id === data.id);
    if (item?.submitted === true) {
      throw new BbTodoError('该作业已确认在 Blackboard 提交，不能撤销提交记录');
    }
    if (data.action === 'uncomplete') return todos.uncomplete(data.id);
    if (!item) throw new BbTodoError('该 Blackboard 作业不在当前同步结果中，请刷新后再试');
    return todos.complete({ ...item, term: snapshot.term });
  }

  return { cache, exams, agenda, timetableFor, selectedCourses, courseTitles, feed, refreshFeed, refreshReservations,
    mutateAssignment,
    refreshAssignments: () => refreshAfterWrite(ASSIGNMENT_CACHE,force => refreshSupplement(assignmentsSource,force)),
    refreshEnrollment: () => refreshAfterWrite('enrolled', refreshYouth),
    recommendationSnapshot, refreshRecommendationProfile, profileStatus, profileValue,
    invalidate() {
      epoch++;
      restoring = undefined;
      recoveryFailedAt = -Infinity;
      lastSchoolState = 'signed_out';
      titledSnapshot = undefined;
      supplementStatus.clear();
      titles = [];
      todos.clear();
      cache.clear();
      snapshotCache = undefined;
    },
    close() {
      closed = true;
      epoch++;
      cache.cancelPending();
    }
  };
}
