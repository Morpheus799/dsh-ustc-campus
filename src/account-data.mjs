import { join } from 'node:path';
import { createSnapshotCache } from './snapshot-cache.mjs';
import { BbTodoError, createBbTodos } from './bb-todos.mjs';
import { sanitizeFault } from './faults.mjs';
import { normalizePlanSummary } from './campus-identity.mjs';
import {
  AGENDA_KEYS, AGES, ASSIGNMENT_AGE, ASSIGNMENT_CACHE, EMPTY, examFailure, FEED_AGE, inRange, PROFILE_AGES,
  RESERVATION_AGE, shouldBackoff, supplementAccept, supplementFailure, usable, usableEnrollment, westWeeks,
  withLibraryFault
} from './account-sources.mjs';
import { assignmentBoard, assignmentState, assignmentTerm, knownAssignmentIds, resolveAssignmentMutation } from './bb-assignments.mjs';
import { enrollingFeed, normalizedFeed } from './youth-feed.mjs';
import { createAccountSnapshot } from './account-snapshot.mjs';

const RECOVERY_RETRY_MS = 60_000;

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

  const refreshExams = force => exams.snapshot({ force }).catch(examFailure);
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
      catch (error) { snapshot = supplementFailure(error); }
      snapshot = withLibraryFault(key, snapshot, school.status().state);
      if (owner === epoch) {
        supplementStatus.delete(key);
        if (supplementStatus.size >= 64) supplementStatus.delete(supplementStatus.keys().next().value);
        supplementStatus.set(key, { state: snapshot.state, complete: snapshot.complete, fault: snapshot.fault });
      }
      return snapshot;
    }, { maxAge, force, accept: supplementAccept(key, cache) });
  }

  function assignmentScope(snapshot = cache.get('timetable')?.value) {
    return assignmentTerm(snapshot);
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
    const knownIds = knownAssignmentIds(cache.get(ASSIGNMENT_CACHE)?.value, term);
    return bb.agenda({term,courseCodes,courseNames,knownIds,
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

  const recommendation = createAccountSnapshot({ now, school, cache, ownerKey, liveEpoch, todos, profileValue, hsLibrary, libraryBooking });
  const recommendationSnapshot = () => recommendation.read();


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
    return normalizedFeed(school.ownsCachedData() && cache.get('enrolling')?.value);
  }

  function refreshFeed(force) {
    if (closed || school.status().state !== 'connected') return;
    // Opening the feed first must still refresh the recommendation source.
    if (onYouthRegistrations) void refreshYouth(force).catch(() => {});
    return cache.refresh('enrolling', async () => {
      const res = await youth.enrollingFeed();
      if (!usable(res)) return undefined;
      return enrollingFeed(res, cache.get('enrolling')?.value, now());
    }, { maxAge: FEED_AGE, force, accept: Boolean });
  }

  function mutateAssignment(data) {
    if (!school.ownsCachedData()) throw new BbTodoError('请先连接学校账号再管理 Blackboard 作业。');
    const mutation = resolveAssignmentMutation(data, cache.get(ASSIGNMENT_CACHE)?.value);
    return mutation.action === 'uncomplete' ? todos.uncomplete(mutation.id) : todos.complete(mutation.item);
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
      recommendation.reset();
    },
    close() {
      closed = true;
      epoch++;
      cache.cancelPending();
    }
  };
}
