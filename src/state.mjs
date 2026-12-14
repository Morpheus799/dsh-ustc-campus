import { DAY, shDate, localMidnight } from './calendar.mjs';
import { CampusInputError } from './faults.mjs';
import { createLocalAgenda } from './local-agenda.mjs';
import { openLocalStore } from './local-store.mjs';
import { createFeed, FEED_SOURCES } from './feed.mjs';
import { createCustomFeeds, CustomFeedError } from './custom-feeds.mjs';
import { createRecommender, matchQueryTopics } from './recommender.mjs';
import { createMaterials } from './materials.mjs';
import { sanitizeText } from './public-fetch.mjs';
import { normalizeCampusZone } from './campus-identity.mjs';

const FEED_SNAPSHOT_LIMIT = 12;
const NO_EXTRA_ITEMS = [];

export function openCampus(dir, { now = Date.now, fetch = globalThis.fetch } = {}) {
  const storage = openLocalStore(dir);
  const { read, write } = storage;
  const feed = createFeed({ read, write, now, fetch });
  const customFeeds = createCustomFeeds({ read, write, now, fetch });
  let feedbackVersion = 0;
  const recommender = createRecommender({ read, now, write(key, value) {
    feedbackVersion++;
    write(key, value);
  } });
  const lastExtraItemsById = new Map();
  const materials = createMaterials({ read, write, now, fetch });
  let saved = read('saved') ?? {};
  let recommendationAgenda;
  const feedSnapshots = new Map();
  let localRevision = 0;
  const { setOwner, ...local } = createLocalAgenda({ ...storage, now, savedEvents: () => saved, onChange: agendaChanged });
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
  function agendaChanged() {
    localRevision++;
    recommendationAgenda = undefined;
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
      const ahead = local.agenda({ from, through }, { schoolEntries: useAuto ? trusted?.schoolEntries : undefined });
      const recent = useAuto ? local.agenda({ from: shDate(start - 14 * DAY), through: shDate(start - DAY) }) : null;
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
        ...local.validateAgendaRange(coverage.from, coverage.through), complete: coverage.complete,
      } : undefined
    });
  }
  function saveEvent({ id, action = 'save' } = {}) {
    if (typeof id !== 'string' || !id || id.length > 200 || !['save', 'remove'].includes(action)) throw new CampusInputError('无效的活动 ID 或操作');
    if (action === 'remove') {
      if (!Object.hasOwn(saved, id)) return { status: 'not_saved', id };
      const { [id]: event, ...next } = saved;
      write('saved', next); saved = next;
      agendaChanged();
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
    agendaChanged();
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
  function setAccountOwner(accountKey) {
    setOwner(accountKey);
    const result = recommender.setAccountKey(accountKey);
    if (!accountKey || result.status !== 'unchanged') {
      clearExtraFeedData();
      recommendationAgenda = undefined;
    }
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
  return { ...local, queryFeed, saveEvent,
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
    recordFeedFeedback, feedProfile, setAccountOwner, syncYouthRegistrationSnapshot, cancelYouthRegistration,
    tuneFeedTopic, undoFeedTopicAdjustment, listCustomFeeds, addCustomFeed, removeCustomFeed,
    refresh: async options => {
      const [feedResult] = await Promise.all([feed.refresh(options), customFeeds.refresh(options)]);
      return feedResult;
    },
    lookup: query => materials.lookup(query),
    close() { feed.close(); customFeeds.close(); materials.close(); } };
}
