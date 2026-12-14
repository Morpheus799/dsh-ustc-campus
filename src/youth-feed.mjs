import { enrollmentFromSummary, localTime, YOUTH_SERVICE } from './youth.mjs';

// Second-classroom news rules: how an enrolling activity becomes a feed row
// and which cached enrollment numbers may still be shown.
const NO_FEED = { extraItems: [], extraSources: [] };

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
export function normalizedFeed(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.extraItems)) return NO_FEED;
  let normalized = normalizedFeeds.get(value);
  if (!normalized) {
    normalized = { ...value, extraItems: value.extraItems.map(normalizeCachedEnrollment) };
    normalizedFeeds.set(value, normalized);
  }
  return normalized;
}

// The cached feed value for one successful enrolling read. An activity whose
// count could not be read this time keeps the last verified number, and only
// when the unit matches, so a carried count is never shown as a fresh one.
export function enrollingFeed(res, previous, fetchedAt) {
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
    id: 'youth-enrolling', label: '青春科大 · 报名中二课', category: 'activity', fetchedAt, error: null
  }] };
}
