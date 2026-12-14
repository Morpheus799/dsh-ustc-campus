import { createHash } from 'node:crypto';
import { DAY } from './calendar.mjs';
import {
  aggregateCampusZones, CAMPUS_ZONES, normalizeCampusZone, normalizeIdentityFields, youthGapModules
} from './campus-identity.mjs';
import {
  AGENDA_KEYS, AGES, ASSIGNMENT_CACHE, HOUR, PROFILE_AGES, PROFILE_SOURCES, RESERVATION_AGE, reservationKeys, usable,
  westWeeks
} from './account-sources.mjs';
import { assignmentTerm } from './bb-assignments.mjs';

// Recommendation snapshot rules: what each already-synced source contributes
// to the recommender's view of the live owner. Nothing here fetches.
const PRESSURE_WINDOW = 7 * DAY;
const SNAPSHOT_WINDOW = 30 * DAY;
const PROFILE_KEYS = Object.keys(PROFILE_AGES);
const shDate = ms => new Date(ms + 8 * HOUR).toISOString().slice(0, 10);
const shClock = (date, value) => (typeof value === 'string' ? Date.parse(`${date}T${value.slice(0, 5)}:00+08:00`) : NaN);
const placeOf = entry => [entry.location, entry.campus, entry.building].filter(Boolean).join(' ');
const EMPTY_SNAPSHOT = Object.freeze({ fields: normalizeIdentityFields({}), sources: [], schoolEntries: Object.freeze([]),
  academicPressure: Object.freeze({ exams7d: 0, openAssignments: 0 }), complete: false, fingerprint: null });

export function createAccountSnapshot({ now, school, cache, ownerKey, liveEpoch, todos, profileValue, hsLibrary, libraryBooking }) {
  function freshValue(key, maxAge) {
    const entry = ownerKey() ? cache.get(key) : null;
    return entry && now() - entry.at < maxAge ? entry.value : undefined;
  }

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
    for (const key of reservationKeys(from, through)) push('reservation', freshValue(key, RESERVATION_AGE)?.entries);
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
    const bookings = reservationKeys(shDate(time), shDate(time + 7 * DAY)).flatMap(key => freshValue(key, RESERVATION_AGE)?.entries ?? []);
    spread(bookings, entry => normalizeCampusZone(placeOf(entry) || entry.source || ''), 0.20);
    spread(freshValue('enrolled', AGES.enrolled)?.entries ?? [], entry => normalizeCampusZone(placeOf(entry)), 0.10);
    return parts;
  }

  // Upcoming exams in the next seven days and assignments still to do. An
  // assignment is open only when it is unsubmitted and not crossed off locally.
  function academicPressure(entries, time) {
    const done = new Set(todos.list().map(item => item.id));
    const snapshot = ownerKey() ? cache.get(ASSIGNMENT_CACHE)?.value : null;
    const term = assignmentTerm(cache.get('timetable')?.value);
    const open = usable(snapshot) && (!term || snapshot.term === term)
      ? (Array.isArray(snapshot.items) ? snapshot.items : []).filter(item => item?.submitted !== true && !done.has(item.id)).length
      : 0;
    return { exams7d: entries.filter(row => row.kind === 'exam' && row.start >= time && row.start < time + PRESSURE_WINDOW).length, openAssignments: open };
  }

  let memo;
  // Stable cached view for the recommender. It never fetches: the host refreshes
  // the profile after login and on profile access, and reads this in between.
  // The view is rebuilt only when a watched cache entry, the live epoch, the
  // owner, the local todo list or the minute changed, so listing the feed does
  // not rebuild rows.
  function read() {
    const owner = ownerKey();
    if (!owner) return EMPTY_SNAPSHOT;
    const time = now();
    const from = shDate(time), through = shDate(time + SNAPSHOT_WINDOW);
    const watched = [...AGENDA_KEYS, ...PROFILE_KEYS, ASSIGNMENT_CACHE, ...reservationKeys(from, through)];
    const stamp = [owner, liveEpoch(), Math.floor(time / 60_000), todos.list().length,
      ...watched.map(key => { const entry = cache.get(key); return entry ? `${entry.at}:${entry.value?.accountKey ?? ''}` : ''; })].join('|');
    if (memo?.stamp === stamp) return memo.value;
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
    memo = { stamp, value: Object.freeze({ fields, sources, schoolEntries: schoolRows, academicPressure: pressure, complete, fingerprint }) };
    return memo.value;
  }

  return { read, reset() { memo = undefined; } };
}
