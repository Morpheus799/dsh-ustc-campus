import { mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DAY, shDate, localMidnight, parseCalendar, calendarEntries } from './calendar.mjs';
import { DEMO_SOURCE, demoEntries } from './demo-agenda.mjs';
import { createFeed, FEED_SOURCES } from './feed.mjs';
import { createCustomFeeds, CustomFeedError } from './custom-feeds.mjs';
import { createRecommender, matchQueryTopics } from './recommender.mjs';
import { createMaterials } from './materials.mjs';
import { createLocalItems, LocalItemError } from './local-items.mjs';
import { sanitizeText } from './public-fetch.mjs';
import { normalizeCampusZone } from './campus-identity.mjs';

export const MAX_ICS = 1024 * 1024;
const MAX_SCHOOL_ENTRIES = 2000;
const FEED_SNAPSHOT_LIMIT = 12;
const NO_EXTRA_ITEMS = [];
const localKinds = new Set(['course', 'exam']);
const schoolKinds = new Set(['exam', 'event', 'reservation']);
const readLabels = { schedule: '课表', saved: '收藏', items: '日程', 'demo-agenda': '示例日程', recommender: '推荐偏好', 'custom-feeds': '自定义订阅' };
export class CampusInputError extends Error {}
function clockMinutes(value) {
  if (typeof value !== 'string') return null;
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

export function openCampus(dir, { now = Date.now, fetch = globalThis.fetch } = {}) {
  const storageIssues = new Map();
  try { mkdirSync(dir, { recursive: true }); }
  catch { storageIssues.set('directory', '本地数据目录不可写'); }
  const read = key => {
    try { return JSON.parse(readFileSync(join(dir, `${key}.json`), 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') storageIssues.set(key, `无法读取本地${readLabels[key] ?? '缓存'}，原文件未修改`);
    }
  };
  const write = (key, value) => {
    if (storageIssues.has('directory') || storageIssues.has(key)) throw new Error('本地存储不可用');
    const file = join(dir, `${key}.json`);
    const temp = `${file}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    try { renameSync(temp, file); }
    catch (error) { try { unlinkSync(temp); } catch { /* retain primary error */ } throw error; }
  };
  const feed = createFeed({ read, write, now, fetch });
  const customFeeds = createCustomFeeds({ read, write, now, fetch });
  let feedbackVersion = 0;
  const recommender = createRecommender({ read, now, write(key, value) {
    feedbackVersion++;
    write(key, value);
  } });
  const lastExtraItemsById = new Map();
  const materials = createMaterials({ read, write, now, fetch });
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
  let saved = read('saved') ?? {};
  let recommendationAgenda;
  const feedSnapshots = new Map();
  let localRevision = 0;
  let snapshotsVersion;
  let indexedExtras;

  function invalidateRecommendations() {
    feedbackVersion++;
    recommendationAgenda = undefined;
    feedSnapshots.clear();
  }

  function clearExtraFeedData() {
    lastExtraItemsById.clear();
    indexedExtras = undefined;
    feedSnapshots.clear();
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
    for (const item of Object.values(saved)) {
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
    recommendationAgenda = undefined;
    localRevision++;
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
    recommendationAgenda = undefined;
    localRevision++;
    return { label: removed.label };
  }
  function findAnyFeedItem(lookupId) {
    return feed.getItemById(lookupId) ?? customFeeds.getItemById(lookupId) ?? lastExtraItemsById.get(lookupId) ?? null;
  }
  function findAnySourceMeta(srcId) {
    if (FEED_SOURCES[srcId]) return FEED_SOURCES[srcId];
    if (srcId === 'youth-enrolling') {
      return { id: 'youth-enrolling', label: '青春科大 · 报名中二课', category: 'activity', kind: 'event' };
    }
    return customFeeds.getSourceMeta(srcId) ?? null;
  }
  function getRecommendationAgenda(trusted, current) {
    const from = shDate(current);
    const useAuto = recommender.identityAutoEnabled();
    if (recommendationAgenda?.from !== from || recommendationAgenda.trusted !== trusted || recommendationAgenda.useAuto !== useAuto) {
      const start = localMidnight(from);
      const through = shDate(start + 30 * DAY);
      const intentThrough = shDate(start + 14 * DAY);
      const ahead = agenda({ from, through }, { schoolEntries: useAuto ? trusted?.schoolEntries : undefined });
      const recent = useAuto ? agenda({ from: shDate(start - 14 * DAY), through: shDate(start - DAY) }) : null;
      const intentTopics = new Set();
      const campusZones = new Set();
      if (recent) for (const rows of [recent.entries, ahead.entries, ahead.unscheduled]) for (const row of rows) {
        if (row.date && row.date > intentThrough) continue;
        if (row.kind === 'task' && row.done) continue;
        const text = `${row.title} ${row.kind === 'task' ? row.notes ?? '' : ''}`;
        if (row.kind === 'task' || rows === recent.entries) for (const topic of matchQueryTopics(text)) intentTopics.add(topic);
        const zone = normalizeCampusZone(`${row.location ?? ''} ${text}`);
        if (zone) campusZones.add(zone);
      }
      const complete = (useAuto && trusted?.fingerprint ? trusted.complete === true : ahead.imported.length > 0) && !ahead.truncated && !ahead.warnings.length;
      recommendationAgenda = { ...ahead, trusted, complete, useAuto, intentTopics: [...intentTopics], campusZones: [...campusZones] };
    }
    return recommendationAgenda;
  }

  function queryFeed(options = {}, trusted) {
    const nowMs = now();
    const recommended = options.sort === 'recommended' || options.sort === 'recommend';
    const coverage = recommended ? getRecommendationAgenda(trusted, nowMs) : null;
    const hostExtraItems = Array.isArray(options.extraItems) ? options.extraItems : NO_EXTRA_ITEMS;
    if (hostExtraItems !== indexedExtras) {
      clearExtraFeedData();
      indexedExtras = hostExtraItems;
      for (const item of hostExtraItems) if (item?.id) lastExtraItemsById.set(item.id, item);
    }
    if (options.recordSearch === true && typeof options.keyword === 'string' && options.keyword.trim()) {
      recommender.recordSearch({
        keyword: options.keyword,
        channel: options.searchChannel === 'chat' ? 'chat' : 'feed'
      });
    }
    const version = `${feed.revision()}/${customFeeds.revision()}/${feedbackVersion}/${Math.floor(nowMs / 60_000)}`;
    if (snapshotsVersion !== version) {
      snapshotsVersion = version;
      feedSnapshots.clear();
    }
    const key = JSON.stringify([options.source, options.category, options.intent, options.keyword, recommended,
      options.interests, options.courseTitles]);
    let snapshot = feedSnapshots.get(key);
    if (!snapshot || snapshot.coverage !== coverage || snapshot.extraSources !== options.extraSources || snapshot.saved !== saved) {
      snapshot = { coverage, extraSources: options.extraSources, saved, result: computeFeed(options, coverage, hostExtraItems) };
      feedSnapshots.delete(key);
      if (feedSnapshots.size >= FEED_SNAPSHOT_LIMIT) feedSnapshots.delete(feedSnapshots.keys().next().value);
      feedSnapshots.set(key, snapshot);
    }
    const { items, sources, availableSources, fault } = snapshot.result;
    const total = items.length;
    const paginated = options.page != null || options.pageSize != null;
    const rawSize = options.pageSize == null ? 20 : Number(options.pageSize);
    const pageSize = paginated ? Math.min(100, Math.max(1, Number.isNaN(rawSize) ? 20 : Math.trunc(rawSize))) : Math.max(1, total);
    const totalPages = Math.ceil(total / pageSize);
    const page = paginated ? Math.max(1, Math.min(totalPages, Math.trunc(Number(options.page) || 1))) : 1;
    const visible = paginated ? items.slice((page - 1) * pageSize, page * pageSize) : items;
    return { sources, ...(fault && {fault}), availableSources: Array.isArray(availableSources) ? availableSources : sources,
      total, page, pageSize, totalPages, hasMore: page < totalPages,
      items: visible.map(item => ({ ...item, saved: Object.hasOwn(saved, item.id) })) };
  }

  function recommendationContext(schoolTitles, coverage = recommendationAgenda) {
    const importedTitles = (coverage?.entries ?? [])
      .filter(entry => entry.kind === 'course' || entry.kind === 'exam')
      .map(entry => entry.title)
      .filter(Boolean);
    const hostCourseTitles = coverage?.useAuto && Array.isArray(schoolTitles)
      ? schoolTitles.slice(0, 40).map(x => sanitizeText(String(x ?? ''), 120)).filter(Boolean)
      : [];
    const courseTitles = [...new Set([...hostCourseTitles, ...importedTitles])].slice(0, 40);
    const savedTitles = Object.values(saved).map(item => item.title).filter(Boolean).slice(0, 20);
    return { courseTitles, savedTitles, intentTopics: coverage?.intentTopics,
      academicPressure: coverage?.useAuto ? coverage.trusted?.academicPressure : undefined };
  }
  function computeFeed(options, coverage, hostExtraItems) {
    const extraItems = [...customFeeds.getItems(), ...hostExtraItems];
    const extraSources = [
      ...customFeeds.getSourceStatuses(),
      ...(Array.isArray(options.extraSources) ? options.extraSources : [])
    ];
    return feed.query({
      source: options.source,
      category: options.category,
      intent: options.intent,
      keyword: options.keyword,
      sort: options.sort,
      interests: Array.isArray(options.interests) ? options.interests.slice(0, 12).map(x => String(x).slice(0, 64)) : [],
      extraItems,
      extraSources,
      recommender,
      userContext: recommendationContext(options.courseTitles, coverage),
      agenda: coverage?.entries,
      agendaCoverage: coverage ? {
        ...range(coverage.from, coverage.through), complete: coverage.complete,
      } : undefined
    });
  }
  function saveEvent({ id, action = 'save' } = {}) {
    if (typeof id !== 'string' || !id || id.length > 200 || !['save', 'remove'].includes(action)) throw new CampusInputError('无效的活动 ID 或操作');
    if (action === 'remove') {
      if (!Object.hasOwn(saved, id)) return { status: 'not_saved', id };
      const { [id]: event, ...next } = saved;
      write('saved', next); saved = next;
      recommendationAgenda = undefined;
      localRevision++;
      return { status: 'removed', event };
    }
    if (Object.hasOwn(saved, id)) return { status: 'already_saved', event: saved[id] };
    const extraItems = [...customFeeds.getItems(), ...lastExtraItemsById.values()];
    const item = feed.query({ extraItems }).items.find(entry => entry.id === id);
    if (!item) throw new CampusInputError('找不到该活动；请先查询资讯');
    // Only an official activity with a proven clock time can become an agenda
    // event. News publications and date-only rows are never auto-saved.
    const itemKind = FEED_SOURCES[item.source]?.kind;
    if (itemKind && itemKind !== 'event') {
      throw new CampusInputError(itemKind === 'notice' ? '通知不是活动，不能保存为日程' : '新闻不是活动，不能保存为日程');
    }
    if (!itemKind && item.intent !== 'activity') {
      throw new CampusInputError('通知或资讯不是活动，不能保存为日程');
    }
    if (!Number.isFinite(item.start) || typeof item.date !== 'string') {
      throw new CampusInputError('只有官方活动列表中时间明确的场次可保存；仅有日期或时间未注明的信息不会保存');
    }
    localMidnight(item.date);
    const event = { id, kind: 'event', source: item.source === 'lug' ? '科大 LUG' : item.source === 'youth-enrolling' ? '青春科大 · 第二课堂' : '官方活动', activitySource: item.source,
      title: item.title, date: item.date, time: item.time ?? null, start: item.start, end: item.end ?? item.start,
      location: item.location ?? '', url: item.url ?? null };
    const next = { ...saved, [id]: event };
    write('saved', next); saved = next;
    recommendationAgenda = undefined;
    localRevision++;
    recommender.recordFeedback(
      { action: 'save', itemId: id, item },
      { getItem: findAnyFeedItem, getSourceMeta: findAnySourceMeta }
    );
    return { status: 'saved', event, note: '仅保存到本地日程，未报名' };
  }
  function recordFeedFeedback(data = {}) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new CampusInputError('反馈参数无效');
    }
    return recommender.recordFeedback(data, {
      getItem: findAnyFeedItem,
      getSourceMeta: findAnySourceMeta
    });
  }
  function feedProfile() {
    return recommender.getProfile();
  }
  function setFeedAccount(accountKey) {
    localItems.setOwner(accountKey ? createHash('sha256').update(accountKey).digest('hex') : 'signed-out');
    const result = recommender.setAccountKey(accountKey);
    if (result.status !== 'unchanged') invalidateRecommendations();
    return result;
  }
  function syncYouthRegistrationSnapshot(data = {}) {
    const result = recommender.syncRegistrationSnapshot(data);
    invalidateRecommendations();
    return result;
  }
  function cancelYouthRegistration(data = {}) {
    const result = recommender.cancelRegistration(data);
    invalidateRecommendations();
    return result;
  }
  function tuneFeedTopic(data = {}, options = {}) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new CampusInputError('推荐微调参数无效');
    }
    // The source is never taken from caller data. Only an explicit desktop
    // user interaction may use the direct/manual path and heavy strength.
    const directUserAction = options?.directUserAction === true;
    const result = recommender.tuneTopic(
      { topic: data.topic, direction: data.direction, strength: data.strength,
        source: directUserAction ? 'desktop' : 'chat' },
      { verifiedInstruction: options?.verifiedInstruction === true }
    );
    invalidateRecommendations();
    return result;
  }
  function undoFeedTopicAdjustment(data = {}) {
    const result = recommender.undoTopicAdjustment(data);
    invalidateRecommendations();
    return result;
  }
  function listCustomFeeds() {
    return customFeeds.list();
  }
  function addCustomFeed(data) {
    try {
      return customFeeds.add(data);
    } catch (error) {
      if (error instanceof CustomFeedError) throw new CampusInputError(error.message);
      throw error;
    }
  }
  function removeCustomFeed(data) {
    try {
      return customFeeds.remove(data);
    } catch (error) {
      if (error instanceof CustomFeedError) throw new CampusInputError(error.message);
      throw error;
    }
  }
  function mutateItem(data, trusted = {}) {
    try {
      const trustedEntries = trusted && typeof trusted === 'object' ? trusted.schoolEntries : undefined;
      const result = localItems.mutate(data, {
        findImported: (id, date) => findImported(id, date, trustedEntries),
        includeSchool: trusted?.includeSchool === true,
        createId: trusted?.createId,
      });
      recommendationAgenda = undefined;
      localRevision++;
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
  return { agenda, importCalendar, forgetCalendar, setDemoAgenda, queryFeed, saveEvent, mutateItem, findItems,
    localTaskBoard: localItems.taskBoard,
    recommender, localRevision: () => localRevision, invalidateRecommendations,
    recommendationCampusZones: trusted => getRecommendationAgenda(trusted, now()).campusZones,
    recommendationContext(schoolTitles, trusted) {
      const coverage = getRecommendationAgenda(trusted, now());
      return { userContext: recommendationContext(schoolTitles, coverage), fingerprint: `${localRevision}/${trusted?.fingerprint ?? ''}` };
    },
    sourceLabels() {
      return { ...Object.fromEntries(Object.entries(FEED_SOURCES).map(([id, entry]) => [id, entry.label])),
        ...Object.fromEntries(customFeeds.getSourceStatuses().map(entry => [entry.id, entry.label])),
        'youth-enrolling': '青春科大 · 报名中二课' };
    },
    recordFeedFeedback, feedProfile, setFeedAccount, syncYouthRegistrationSnapshot, cancelYouthRegistration,
    tuneFeedTopic, undoFeedTopicAdjustment, listCustomFeeds, addCustomFeed, removeCustomFeed,
    validateAgendaRange: range, clearExtraFeedData,
    refresh: async options => {
      const [feedResult] = await Promise.all([feed.refresh(options), customFeeds.refresh(options)]);
      return feedResult;
    },
    lookup: query => materials.lookup(query),
    close() { feed.close(); customFeeds.close(); materials.close(); } };
}
