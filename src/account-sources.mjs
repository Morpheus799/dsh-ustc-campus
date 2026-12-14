import { DAY } from './calendar.mjs';
import { classifyError, makeFault } from './faults.mjs';

// Freshness, acceptance and failure rules for every synced source. When a
// source is read, and for which owner, stays in account-data.
export const HOUR = 60 * 60_000;
export const AGES = { timetable: 6 * HOUR, exams: 2 * HOUR, enrolled: HOUR / 2 };
export const AGENDA_KEYS = Object.keys(AGES);
export const ASSIGNMENT_CACHE = 'assignments-by-term';
export const ASSIGNMENT_AGE = HOUR / 2;
export const RESERVATION_AGE = 5 * 60_000;
export const FEED_AGE = 5 * 60_000;
export const EMPTY = { state: 'not_connected', complete: false, entries: [] };
export const usable = result => result?.state === 'ok' || result?.state === 'empty';
export const usableEnrollment = (value, previous) => usable(value) && (value.complete || !previous?.complete);
const TRANSIENT_STATES = new Set(['pending', 'not_connected', 'expired', 'signed_out']);
export const shouldBackoff = value => !TRANSIENT_STATES.has(value?.state);
export const inRange = (entry, from, through) => entry.date >= from && entry.date <= through;
// Account-bound recommendation profile. Every value is `{ accountKey, value, readAt }`
// and is used only while its accountKey is the live school owner.
export const PROFILE_AGES = Object.freeze({ identity: 24 * HOUR, 'training-summary': 12 * HOUR, 'youth-credits': 6 * HOUR });
export const PROFILE_SOURCES = Object.freeze({ identity: '教务学籍信息', 'training-summary': '培养方案修读进度', 'youth-credits': '二课五育学时' });

export function* westWeeks(from, through) {
  const day = Date.parse(`${from}T00:00:00Z`);
  const first = day - ((new Date(day).getUTCDay() + 6) % 7) * DAY;
  const last = Date.parse(`${through}T00:00:00Z`);
  for (let week = first; week <= last; week += 7 * DAY) {
    const monday = new Date(week).toISOString().slice(0, 10);
    yield { key: `library-west:${monday}`, from: monday, through: new Date(week + 6 * DAY).toISOString().slice(0, 10) };
  }
}

export const reservationKeys = (from, through) => ['library-hs', ...Array.from(westWeeks(from, through), week => week.key)];

// A failed exam read is a snapshot, not a throw: a pending login and an
// unreadable upstream must stay distinguishable from a disconnected account.
export function examFailure(error) {
  const fault = classifyError(error);
  const pending = ['SCHOOL_LOGIN_PENDING', 'SCHOOL_MFA_REQUIRED'].includes(error?.code);
  return { ...EMPTY, state: pending ? 'pending' : fault ? 'unavailable' : 'not_connected', ...(fault ? { fault } : {}) };
}

export function supplementFailure(error) {
  const code = error?.code;
  const pending = ['SCHOOL_LOGIN_PENDING', 'SCHOOL_MFA_REQUIRED', 'BB_LOGIN_PENDING', 'BB_MFA_REQUIRED'].includes(code);
  const disconnected = ['SCHOOL_NOT_CONNECTED', 'authentication_required', 'BB_SESSION_EXPIRED'].includes(code);
  const fault = pending || disconnected ? null : classifyError(error);
  return { ...EMPTY, state: pending ? 'pending' : disconnected ? 'not_connected' : 'unavailable', ...(fault ? { fault } : {}) };
}

// A reservation read that is not complete while the school session is live
// carries a fault, so a partial page never looks like a quiet success.
export function withLibraryFault(key, snapshot, schoolState) {
  if (key === ASSIGNMENT_CACHE || snapshot?.complete === true || schoolState !== 'connected' || snapshot?.state === 'pending') return snapshot;
  const timeout = snapshot?.reason === 'timeout' || snapshot?.state === 'timeout' || snapshot?.fault?.category === 'timeout';
  const fault = timeout ? makeFault('timeout','library_timeout')
    : snapshot?.state === 'not_connected' ? makeFault('degraded','library_not_connected')
    : snapshot?.reason === 'incomplete' || usable(snapshot) ? makeFault('degraded','library_incomplete')
    : makeFault('upstream','library_upstream');
  return { ...snapshot, fault };
}

// A complete read always replaces the cache. A partial one replaces it too,
// except for a Blackboard snapshot that would drop a complete list of the same term.
export function supplementAccept(key, cache) {
  return value => value?.complete || ((usable(value) || value?.state === 'partial')
    && (key !== ASSIGNMENT_CACHE || !cache.get(key)?.value.complete || cache.get(key)?.value.term !== value.term));
}
