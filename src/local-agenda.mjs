import { createHash } from 'node:crypto';
import { DAY, shDate, localMidnight, parseCalendar, calendarEntries } from './calendar.mjs';
import { DEMO_SOURCE, demoEntries } from './demo-agenda.mjs';
import { createLocalItems, LocalItemError } from './local-items.mjs';
import { sanitizeText } from './public-fetch.mjs';
import { CampusInputError } from './faults.mjs';

export const MAX_ICS = 1024 * 1024;
const MAX_SCHOOL_ENTRIES = 2000;
const localKinds = new Set(['course', 'exam']);
const schoolKinds = new Set(['exam', 'event', 'reservation']);
function clockMinutes(value) {
  if (typeof value !== 'string') return null;
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

export function createLocalAgenda({ read, write, storageIssues, now, savedEvents, onChange }) {
  const localItems = createLocalItems({ read, write, now });
  let schedule = read('schedule') ?? {};
  let demoAt = read('demo-agenda')?.importedAt;
  const legacyDemo = Object.values(schedule).find(item => item.demo);
  if (legacyDemo) {
    schedule = Object.fromEntries(Object.entries(schedule).filter(([, item]) => !item.demo));
    if (!storageIssues.has('demo-agenda')) {
      try {
        // Save the preference before removing its old source. An explicit null
        // already means disabled and must win over any legacy entry on disk.
        if (demoAt === undefined && Number.isFinite(legacyDemo.importedAt)) {
          demoAt = legacyDemo.importedAt;
          write('demo-agenda', { importedAt: demoAt });
        }
        write('schedule', schedule);
      } catch { /* Original data or the migrated preference remains; retry on next open. */ }
    }
  }
  const range = (from, through) => {
    let start, last;
    try { start = localMidnight(from); last = localMidnight(through); }
    catch { throw new CampusInputError('日期须使用有效的 YYYY-MM-DD'); }
    if (last < start || last - start >= 31 * DAY) throw new CampusInputError('请选择 1–31 天的日期区间');
    return { start, end: last + DAY };
  };
  function findImported(id, date, trustedEntries) {
    let start;
    try { start = localMidnight(date); }
    catch { return null; }
    const end = start + DAY;
    for (const item of Object.values(schedule)) {
      try {
        const report = { warnings: [], truncated: false };
        const entries = calendarEntries(item.calendar, {
          start, end, kind: item.kind, source: item.label, report, maxMs: 75,
        });
        const found = entries.find(entry => entry.id === id);
        if (found) return { ...found, date };
      } catch { /* a broken source cannot prove the id is visible */ }
    }
    // School rows are never accepted from the client RPC body. Only a trusted
    // host argument can prove that the id was actually shown for this date.
    const trusted = schoolEntryList(trustedEntries, { from: date, through: date, hidden: new Set(), warnings: [] });
    return trusted.find(entry => entry.id === id) ?? null;
  }
  function schoolEntryList(raw, { from, through, hidden, warnings }) {
    if (raw == null) return [];
    if (!Array.isArray(raw)) {
      warnings.push('学校教务条目格式无效，已忽略');
      return [];
    }
    if (raw.length > MAX_SCHOOL_ENTRIES) warnings.push(`学校教务条目过多，仅显示前 ${MAX_SCHOOL_ENTRIES} 条`);
    const entries = [];
    let skipped = 0;
    const occurrences = new Set();
    for (const item of raw.slice(0, MAX_SCHOOL_ENTRIES)) {
      if (!item || typeof item !== 'object') { skipped += 1; continue; }
      const title = sanitizeText(item.title, 500);
      if (!title) { skipped += 1; continue; }
      const dateText = typeof item.date === 'string' ? item.date.trim() : '';
      let midnight = null;
      try { midnight = localMidnight(dateText); } catch { /* fall back to epoch */ }
      const startClock = clockMinutes(item.startTime ?? (typeof item.start === 'string' ? item.start : null));
      let start = Number.isFinite(item.start) ? item.start : null;
      let date;
      if (start != null) date = shDate(start);
      else if (midnight != null) {
        start = midnight + (startClock ?? 0) * 60_000;
        date = dateText;
      } else { skipped += 1; continue; }
      if (date < from || date > through) continue;
      const base = localMidnight(date);
      const endClock = clockMinutes(item.endTime ?? (typeof item.end === 'string' ? item.end : null));
      let end = start;
      if (Number.isFinite(item.end)) end = Math.max(start, item.end);
      else if (endClock != null) end = Math.max(start, base + endClock * 60_000);
      const location = sanitizeText(item.location, 300)
        || sanitizeText([item.campus, item.building, item.room].filter(value => typeof value === 'string' && value.trim()).join(' '), 300);
      let id = sanitizeText(item.id, 200);
      const courseKey = typeof item.courseKey === 'string' && /^[0-9a-f]{24}$/.test(item.courseKey) ? item.courseKey : null;
      if (!id) {
        // School rows have no upstream id; derive a stable one from the row so
        // the same refetched occurrence keeps the same local tombstone.
        id = `school_${createHash('sha1').update(JSON.stringify([date, start, end, title, location])).digest('hex').slice(0, 16)}`;
        if (occurrences.has(id)) {
          const baseId = id;
          let suffix = 2;
          while (occurrences.has(`${baseId}_${suffix}`)) suffix++;
          id = `${baseId}_${suffix}`;
        }
      }
      occurrences.add(id);
      if (hidden.has(id)) continue;
      let source = sanitizeText(item.source, 160);
      if (!source || /^https?:\/\//i.test(source)) source = '学校教务';
      entries.push({
        id,
        kind: schoolKinds.has(item.kind) ? item.kind : 'course',
        title,
        date,
        start,
        end,
        allDay: item.allDay === true || (startClock == null && !Number.isFinite(item.start)),
        location,
        source,
        ...(item.url && { url: item.url }),
        ...(courseKey && { courseKey }),
        school: true,
        external: true,
      });
    }
    if (skipped) warnings.push(`学校教务条目有 ${skipped} 条缺少标题或日期，已忽略`);
    return entries;
  }
  // `trusted` is supplied by the host, never by client RPC data or a model
  // tool. Only a trusted school row may appear in the frontend calendar.
  function agenda({ from, through, includeDemo = false } = {}, trusted = {}) {
    const { start, end } = range(from, through);
    const entries = [], imported = [], warnings = [...storageIssues.values(), ...localItems.warnings()];
    let truncated = false;
    const hidden = localItems.hiddenIds();
    for (const [id, item] of Object.entries(schedule)) {
      const report = { warnings: [], truncated: false };
      entries.push(...calendarEntries(item.calendar, { start, end, kind: item.kind, source: item.label, report, maxMs: 75 })
        .filter(entry => !hidden.has(entry.id)));
      truncated ||= report.truncated;
      const issues = [...new Set([...(item.calendar.warnings ?? []), ...report.warnings])];
      imported.push({ id, label: item.label, kind: item.kind, importedAt: item.importedAt,
        truncated: report.truncated, warnings: issues });
      if (issues.length || report.truncated) warnings.push(`${item.label}：${report.truncated ? '未完整展开' : '有日历警告'}${issues.length ? `（${issues[0]}）` : ''}`);
    }
    const demoActive = includeDemo && Number.isFinite(demoAt);
    if (demoActive) entries.push(...demoEntries(start, end));
    const trustedEntries = trusted && typeof trusted === 'object' ? trusted.schoolEntries : undefined;
    const enrolledIds = new Set();
    if (Array.isArray(trustedEntries)) for (const entry of trustedEntries) {
      if (typeof entry?.id === 'string' && entry.id.startsWith('youth_')) enrolledIds.add(entry.id);
    }
    for (const item of Object.values(savedEvents())) {
      if (item.activitySource === 'youth-enrolling' && enrolledIds.has(`youth_${item.id.slice('youth-enrolling:'.length)}`)) continue;
      if (item.start != null ? item.start < end && Math.max(item.end ?? item.start, item.start + 1) > start : item.date >= from && item.date <= through) entries.push({ ...item, saved: true });
    }
    entries.push(...schoolEntryList(trustedEntries, { from, through, hidden, warnings }));
    const personal = localItems.entriesIn(from, through);
    entries.push(...personal.entries);
    entries.sort((a, b) => (a.start ?? localMidnight(a.date)) - (b.start ?? localMidnight(b.date)));
    return { from, through, timezone: 'Asia/Shanghai', imported, entries, unscheduled: personal.unscheduled, truncated, warnings, demoActive };
  }
  function importCalendar({ kind, source, text }) {
    if (!localKinds.has(kind)) throw new CampusInputError('请选择课程或考试');
    if (typeof source !== 'string' || !source.trim() || source.length > 160) throw new CampusInputError('来源名称须为 1–160 字');
    if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_ICS) throw new CampusInputError('ICS 文件最大 1 MiB');
    const label = source.trim();
    let calendar;
    try { calendar = parseCalendar(text); }
    catch (error) { throw new CampusInputError(error.message); }
    const id = `personal:${kind}:${label}`;
    if (!Object.hasOwn(schedule, id) && Object.keys(schedule).length >= 20) throw new CampusInputError('最多可保留 20 个导入来源，请先移除不再使用的来源');
    const next = { ...schedule, [id]: { label, kind, calendar, importedAt: now() } };
    write('schedule', next);
    schedule = next;
    onChange();
    return { id, label, kind, demo: false, seriesCount: calendar.series.length, warnings: calendar.warnings ?? [] };
  }
  function setDemoAgenda(enabled) {
    const importedAt = enabled ? now() : null;
    if (enabled === Number.isFinite(demoAt)) return { demoActive: enabled, source: DEMO_SOURCE };
    write('demo-agenda', { importedAt });
    demoAt = importedAt;
    return { demoActive: enabled, source: DEMO_SOURCE };
  }
  function forgetCalendar({ id }) {
    if (typeof id !== 'string' || !Object.hasOwn(schedule, id)) throw new CampusInputError('找不到该导入来源');
    const { [id]: removed, ...next } = schedule;
    write('schedule', next); schedule = next;
    onChange();
    return { label: removed.label };
  }
  function mutateItem(data, trusted = {}) {
    try {
      const trustedEntries = trusted && typeof trusted === 'object' ? trusted.schoolEntries : undefined;
      const result = localItems.mutate(data, {
        findImported: (id, date) => findImported(id, date, trustedEntries),
        includeSchool: trusted?.includeSchool === true,
        createId: trusted?.createId,
      });
      onChange();
      return result;
    } catch (error) {
      if (error instanceof LocalItemError) throw new CampusInputError(error.message);
      throw error;
    }
  }
  function findItems(data = {}, trusted = {}) {
    try {
      const result = localItems.findItems(data ?? {}, { includeSchool: trusted?.includeSchool === true });
      return { ...result, warnings: [...new Set([...storageIssues.values(), ...result.warnings])] };
    } catch (error) {
      if (error instanceof LocalItemError) throw new CampusInputError(error.message);
      throw error;
    }
  }
  return { agenda, importCalendar, forgetCalendar, setDemoAgenda, mutateItem, findItems,
    validateAgendaRange: range, localTaskBoard: localItems.taskBoard,
    setOwner(accountKey) {
      localItems.setOwner(accountKey ? createHash('sha256').update(accountKey).digest('hex') : 'signed-out');
    }
  };
}
