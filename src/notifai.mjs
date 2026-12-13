import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { DAY, shDate } from './calendar.mjs';
import { sanitizeText } from './public-fetch.mjs';
import { CampusInputError } from './state.mjs';
import { classifyError, makeFault } from './faults.mjs';
import {
  createNotifAiUpstream, normalizeNotice, noticeContent, NOTIFAI_CONTENT_TYPES, sourceGroup, sourceKey, upstreamTime,
  UpstreamError, validNoticeId
} from './notifai-upstream.mjs';

const RETENTION_DAYS = 180;
const RECHECK_DAYS = 14;
const GRACE_DAYS = 7;
const SYNC_TTL = 15 * 60_000;
const RECHECK_TTL = 12 * 60 * 60_000;
const MAX_PAGES = 10;
const BATCH_SIZE = 500;
const SNAPSHOT_LIMIT = 12;
const SCHEMA = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS sync_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS sources (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, grp TEXT NOT NULL,
    notice_count INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS categories (
    key TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
    notice_count INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS notices (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, source_id TEXT NOT NULL, source TEXT NOT NULL,
    source_group TEXT NOT NULL, categories_json TEXT NOT NULL, content_type TEXT,
    publish_date TEXT, deadline TEXT, ai_summary TEXT NOT NULL, target_audience TEXT NOT NULL,
    origin_url TEXT, attachments_json TEXT NOT NULL, first_seen TEXT, last_crawl TEXT,
    clean_content TEXT NOT NULL DEFAULT '', content_loaded INTEGER NOT NULL DEFAULT 0,
    content_fetched_at INTEGER, upstream_missing INTEGER NOT NULL DEFAULT 0, synced_at INTEGER NOT NULL,
    cached_since TEXT NOT NULL, effective_date TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_notices_deadline ON notices(deadline) WHERE deadline IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_notices_source ON notices(source_id);
  CREATE INDEX IF NOT EXISTS idx_notices_content_type ON notices(content_type);
  CREATE TABLE IF NOT EXISTS bookmarks (
    notice_id TEXT PRIMARY KEY, bookmarked INTEGER NOT NULL DEFAULT 0, bookmarked_at INTEGER,
    todo_item_id TEXT, todo_created_at INTEGER
  );`;

function migrate(connection) {
  if (connection.prepare('PRAGMA user_version').get().user_version >= 1) return;
  connection.exec('BEGIN IMMEDIATE');
  try {
    if (connection.prepare('PRAGMA index_list(sources)').all().some(index => index.origin === 'u')) {
      connection.exec(`ALTER TABLE sources RENAME TO legacy_sources;
        CREATE TABLE sources (id TEXT PRIMARY KEY, name TEXT NOT NULL, grp TEXT NOT NULL,
          notice_count INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
        INSERT INTO sources SELECT * FROM legacy_sources;
        DROP TABLE legacy_sources;
        UPDATE sources SET id = lower(id) WHERE id != lower(id) AND NOT EXISTS
          (SELECT 1 FROM sources other WHERE other.id = lower(sources.id));`);
    }
    if (!connection.prepare('PRAGMA table_info(notices)').all().some(column => column.name === 'effective_date')) {
      connection.exec(`ALTER TABLE notices ADD COLUMN effective_date TEXT NOT NULL DEFAULT '';
        UPDATE notices SET source_id = lower(source_id), effective_date = COALESCE(publish_date, date(first_seen, '+8 hours'), cached_since);
        DROP INDEX IF EXISTS idx_notices_publish_date;`);
    }
    connection.exec(`CREATE INDEX IF NOT EXISTS idx_notices_effective_date ON notices(effective_date DESC, first_seen DESC, id);
      PRAGMA user_version = 1; COMMIT;`);
  } catch (error) { connection.exec('ROLLBACK'); throw error; }
}
const TOPICS = new Map(Object.entries({
  course_selection: ['academic_course'], exam: ['academic_course'], course_info: ['academic_course'], graduation: ['academic_course'],
  academic_lecture: ['research_lab'], research: ['research_lab'], scholarship: ['scholarship'], campus_event: ['activity_club'],
  internship_job: ['career'], competition: ['competition'], abroad: ['exchange'], library: ['campus_life'], logistics: ['campus_life'],
  admin: ['campus_life'], party: ['activity_club', 'campus_life']
}));
const NOTICE_COLUMNS = `n.id, n.title, n.source_id, n.source, n.source_group, n.categories_json, n.content_type,
  n.publish_date, n.deadline, n.ai_summary, n.target_audience, n.origin_url, n.attachments_json,
  n.first_seen, n.last_crawl, n.effective_date, n.content_loaded, n.upstream_missing, b.bookmarked, b.todo_item_id, b.todo_created_at`;
const ROWS = 'FROM notices n LEFT JOIN bookmarks b ON b.notice_id = n.id';
const RANK_COLUMNS = `n.id, n.title, n.source_id, n.source, n.source_group, n.categories_json, n.content_type,
  n.publish_date, n.deadline, n.ai_summary, n.target_audience, n.effective_date, n.upstream_missing, b.bookmarked, b.todo_item_id`;
const BY_TIME = 'n.effective_date DESC, n.first_seen DESC, n.id';
const BY_DEADLINE = `n.deadline IS NULL, n.deadline, ${BY_TIME}`;
const FILTER_TEXT = ['title', 'ai_summary', 'source', 'target_audience', 'clean_content'];
const optionalText = length => z.string().max(length).optional();
const listInput = z.object({
  view: z.enum(['all', 'deadlines', 'saved']).optional(), sort: z.enum(['recommended', 'time', 'deadline']).optional(),
  source: optionalText(150), category: optionalText(80), contentType: z.union([z.literal(''), z.enum([...NOTIFAI_CONTENT_TYPES])]).optional(),
  keyword: optionalText(200), deadlineDays: z.number().int().min(1).max(90).optional(),
  interests: z.array(z.string().max(64)).max(24).optional(), page: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  pageSize: z.number().int().min(1).max(50).optional(), recordSearch: z.boolean().optional()
});
const syncInput = z.object({ force: z.boolean().optional(), query: listInput.optional() });
const idInput = z.string().refine(validNoticeId);
const detailInput = z.object({ id: idInput, refresh: z.boolean().optional() });
const bookmarkInput = z.object({ id: idInput, action: z.enum(['save', 'remove']) });
const feedbackInput = z.discriminatedUnion('action', [
  z.object({ id: idInput, action: z.enum(['like', 'dislike', 'open']) }),
  z.object({ source: z.string().regex(/^(?:notifai:)?[a-z0-9_-]{1,72}$/i), action: z.enum(['mute_source', 'unmute_source']) })
]);
const todoInput = z.object({ id: idInput, title: optionalText(200), date: z.string().nullable().optional(),
  startTime: z.string().nullable().optional(), endTime: z.string().nullable().optional(), notes: optionalText(2000) });

function parse(schema, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new CampusInputError('NotifAI 请求格式无效。');
  const result = schema.safeParse(data);
  if (!result.success) {
    const key = result.error.issues[0].path.join('.');
    throw new CampusInputError(key ? `NotifAI 参数无效：${key}` : 'NotifAI 请求格式无效。');
  }
  return result.data;
}

function itemFromRow(row, today, activeTodo, detail = false) {
  if (!row) return null;
  return {
    id: row.id, title: row.title, sourceId: row.source_id, source: row.source, sourceGroup: row.source_group,
    categories: JSON.parse(row.categories_json), contentType: row.content_type,
    publishDate: row.publish_date, deadline: row.deadline, aiSummary: row.ai_summary, targetAudience: row.target_audience,
    originUrl: row.origin_url, attachments: JSON.parse(row.attachments_json), firstSeen: row.first_seen, lastCrawl: row.last_crawl,
    contentLoaded: Boolean(row.content_loaded), bookmarked: Boolean(row.bookmarked),
    todoItemId: activeTodo ? row.todo_item_id : null,
    upstreamMissing: Boolean(row.upstream_missing),
    ...(row.deadline && { expired: row.deadline < today }),
    ...(detail && row.content_loaded && { cleanContent: row.clean_content })
  };
}

function recommendable(row) {
  const categories = JSON.parse(row.categories_json);
  const topicIds = [...new Set(categories.flatMap(key => TOPICS.get(key) ?? []))];
  return {
    id: `notifai:${row.id}`, source: `notifai:${row.source_id}`, title: row.title,
    date: row.effective_date, publishDate: row.publish_date, deadline: row.deadline,
    intent: row.content_type === 'news' ? 'news' : 'notice',
    kind: row.content_type === 'news' ? 'news' : 'notice', summary: row.ai_summary, sourceLabel: row.source,
    topicIds, sourceGroup: row.source_group, targetAudience: row.target_audience, contentType: row.content_type,
    bookmarked: Boolean(row.bookmarked)
  };
}

function countedList(data, type, now) {
  if (!Array.isArray(data)) throw new UpstreamError('NotifAI 返回的筛选目录格式无效。');
  return data.map(entry => {
    const id = type === 'source' ? sourceKey(entry?.id) : sanitizeText(entry?.key, 80);
    const name = sanitizeText(entry?.name, 150);
    if (!id || !name) throw new UpstreamError('NotifAI 返回的筛选目录格式无效。');
    const count = Number.isSafeInteger(entry.noticeCount) && entry.noticeCount > 0 ? entry.noticeCount : 0;
    return type === 'source' ? { id, name, group: sourceGroup(entry.group), count, now }
      : { key: id, name, description: sanitizeText(entry.description, 250), count, now };
  });
}

function sourceIndex(entries) {
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const byName = new Map();
  for (const entry of byId.values()) {
    if (!byName.has(entry.name) || entry.id < byName.get(entry.name).id) byName.set(entry.name, entry);
  }
  return { byId, byName };
}

function effectiveDate(item, fallback) {
  return item.publishDate ?? (item.firstSeen ? shDate(Date.parse(item.firstSeen)) : fallback);
}

function upstreamItems(data) {
  if (!Array.isArray(data?.items)) throw new UpstreamError('NotifAI 返回的通知列表格式无效。');
  return data.items;
}

export function createNotifAi({
  dir, recommender, recommendationContext = () => ({}), mutateItem, findTodo, localRevision = () => 0, now = Date.now, ...network
}) {
  const lifecycle = new AbortController();
  const request = createNotifAiUpstream({ ...network, signal: lifecycle.signal });
  let db, stmts;
  let tail = Promise.resolve();
  let inFlight;
  let dbRevision = 0;
  let cachedCounts;
  const facetsByView = new Map();
  const snapshots = new Map();
  const details = new Map();
  const likePredicate = `(${FILTER_TEXT.map(field => `lower(n.${field}) LIKE ? ESCAPE '\\'`).join(' OR ')})`;

  function queue(work) {
    const pending = tail.then(() => {
      lifecycle.signal.throwIfAborted();
      return work();
    });
    tail = pending.catch(() => {});
    return pending;
  }

  function store() {
    lifecycle.signal.throwIfAborted();
    if (db) return db;
    mkdirSync(dir, { recursive: true });
    const opened = new DatabaseSync(join(dir, 'notifai.sqlite'));
    try { opened.exec(SCHEMA); migrate(opened); }
    catch (error) { opened.close(); throw error; }
    db = opened;
    stmts = new Map();
    try {
      // A crash between the JSON task write and the SQLite commit can be
      // reconciled by the reserved task ID without reissuing a user action.
      for (const entry of statement('SELECT notice_id, todo_item_id FROM bookmarks WHERE todo_item_id IS NOT NULL AND todo_created_at IS NULL').all()) {
        if (activeTodo(entry)) finishTodo(entry.notice_id);
        else clearReservation(entry.notice_id);
      }
    } catch (error) { closeDb(); throw error; }
    return db;
  }

  function statement(sql) {
    const connection = store();
    let prepared = stmts.get(sql);
    if (!prepared) {
      prepared = connection.prepare(sql);
      if (stmts.size >= 64) stmts.delete(stmts.keys().next().value);
      stmts.set(sql, prepared);
    }
    return prepared;
  }

  function closeDb() {
    db?.close();
    db = stmts = undefined;
  }

  function transaction(work) {
    const connection = store();
    connection.exec('BEGIN IMMEDIATE');
    try { const result = work(); connection.exec('COMMIT'); return result; }
    catch (error) { connection.exec('ROLLBACK'); throw error; }
  }

  const meta = key => statement('SELECT value FROM sync_meta WHERE key = ?').get(key)?.value;
  const setMeta = (key, value) => statement(`INSERT INTO sync_meta VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, String(value));
  const sourceMap = () => sourceIndex(statement('SELECT id, name, grp AS "group" FROM sources').all());
  const rowById = (id, detail = false) => statement(`SELECT ${NOTICE_COLUMNS}${detail ? ', n.clean_content' : ''} ${ROWS} WHERE n.id = ?`).get(id);
  const activeTodo = row => Boolean(row?.todo_item_id && findTodo(row.todo_item_id));
  const project = (row, detail = false, today = shDate(now())) => itemFromRow(row, today, activeTodo(row), detail);
  const changed = () => { dbRevision++; snapshots.clear(); facetsByView.clear(); };
  const publicItem = id => {
    const row = rowById(id);
    if (!row) throw new CampusInputError('本机缓存中没有这条 NotifAI 通知。');
    return row;
  };

  function status() {
    const current = now();
    const today = shDate(current);
    if (cachedCounts?.revision !== dbRevision || cachedCounts.today !== today) {
      cachedCounts = { revision: dbRevision, today, value: statement(`SELECT
        (SELECT count(*) FROM notices) AS cachedCount,
        (SELECT count(*) FROM bookmarks WHERE bookmarked = 1) AS bookmarkedCount,
        (SELECT count(*) FROM notices WHERE upstream_missing = 0 AND deadline BETWEEN ? AND ?) AS upcomingDeadlines7d`)
        .get(today, shDate(current + 7 * DAY)) };
    }
    const lastSyncAt = meta('lastSyncAt');
    const upstreamError = meta('upstreamError') || null;
    return { state: inFlight ? 'syncing' : upstreamError ? 'degraded' : lastSyncAt !== undefined ? 'ok' : 'idle',
      lastSyncAt: lastSyncAt === undefined ? null : Number(lastSyncAt), lastUpstreamCrawlAt: meta('lastUpstreamCrawlAt') || null,
      ...cachedCounts.value, retentionDays: RETENTION_DAYS, upstreamError };
  }

  function facets(saved, publicOnly, selectedSource, tasksRevision) {
    const key = saved ? 'saved' : publicOnly ? 'public' : 'all';
    let data = facetsByView.get(key);
    if (!data || data.tasksRevision !== tasksRevision) {
      data = { ...countFacets(saved, publicOnly), tasksRevision };
      facetsByView.set(key, data);
    }
    if (!selectedSource || data.sources.some(row => row.id === selectedSource || row.name === selectedSource)) {
      return { sources: data.sources, categories: data.categories };
    }
    const known = statement('SELECT id, name, grp AS "group", 0 AS count FROM sources WHERE id = ? OR name = ? ORDER BY id LIMIT 1')
      .get(selectedSource, selectedSource);
    return { sources: known ? [...data.sources, known] : data.sources, categories: data.categories };
  }

  function countFacets(saved, publicOnly) {
    const rows = statement(`SELECT n.source_id, n.source, n.source_group, n.categories_json, n.upstream_missing, b.bookmarked, b.todo_item_id
      ${ROWS} WHERE ${saved ? 'b.bookmarked = 1' : publicOnly ? 'n.upstream_missing = 0' : 'n.upstream_missing = 0 OR b.bookmarked = 1 OR b.todo_item_id IS NOT NULL'}`).all();
    const sources = new Map(), categories = new Map();
    for (const row of rows) {
      if (row.upstream_missing && !row.bookmarked && !activeTodo(row)) continue;
      let source = sources.get(row.source_id);
      if (!source) sources.set(row.source_id, source = { id: row.source_id, name: row.source, group: row.source_group, count: 0 });
      source.count++;
      for (const tag of JSON.parse(row.categories_json)) categories.set(tag, (categories.get(tag) ?? 0) + 1);
    }
    return {
      sources: [...sources.values()].sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
      categories: statement('SELECT key, name, description FROM categories ORDER BY rowid').all()
        .map(row => ({ ...row, count: categories.get(row.key) ?? 0 }))
    };
  }

  function list(data = {}, trusted = {}) {
    const { view = 'all', sort = view === 'deadlines' ? 'deadline' : view === 'saved' ? 'time' : 'recommended',
      keyword, source: rawSource, category, contentType, deadlineDays = 30, interests, page: requestedPage = 1,
      pageSize = 20, recordSearch } = parse(listInput, data);
    const source = sourceKey(rawSource) ?? rawSource;
    const current = now();
    const today = shDate(current);
    const saved = view === 'saved';
    const conditions = [saved ? 'b.bookmarked = 1' : view === 'deadlines' || trusted.publicOnly ? 'n.upstream_missing = 0'
      : '(n.upstream_missing = 0 OR b.bookmarked = 1 OR b.todo_item_id IS NOT NULL)'];
    const args = [];
    if (view === 'deadlines') {
      conditions.push('n.deadline BETWEEN ? AND ?');
      args.push(today, shDate(current + (trusted.deadlineDays ?? deadlineDays) * DAY));
    }
    if (source) {
      conditions.push(`(n.source_id = ? OR (n.source = ? AND NOT EXISTS (SELECT 1 FROM sources WHERE id = ?)))`);
      args.push(source, rawSource, source);
    }
    if (category) {
      conditions.push('EXISTS (SELECT 1 FROM json_each(n.categories_json) WHERE value = ?)'); args.push(category);
    }
    if (contentType) { conditions.push('n.content_type = ?'); args.push(contentType); }
    const terms = keyword?.trim().toLowerCase().split(/\s+/u).filter(Boolean) ?? [];
    for (const term of new Set(terms)) {
      const pattern = `%${term.replace(/[\\%_]/g, '\\$&')}%`;
      conditions.push(likePredicate);
      for (const _field of FILTER_TEXT) args.push(pattern);
    }
    if (recordSearch && terms.length) recommender.recordSearch({ keyword, channel: trusted.searchChannel ?? 'feed' });
    const context = sort === 'recommended' ? recommendationContext() : {};
    const tasksRevision = localRevision();
    const key = JSON.stringify([dbRevision, recommender.version(), tasksRevision, Math.floor(current / 60_000),
      view, sort, source, category, contentType || undefined, terms, trusted.deadlineDays ?? deadlineDays, interests,
      trusted.publicOnly === true, context.fingerprint]);
    let snapshot = snapshots.get(key);
    if (snapshot) snapshots.delete(key);
    else {
      const where = `${ROWS} WHERE ${conditions.join(' AND ')}`;
      const rows = statement(`SELECT ${RANK_COLUMNS} ${where} ORDER BY ${sort === 'deadline' ? BY_DEADLINE : BY_TIME}`).all(...args);
      const candidates = [];
      for (const row of rows) {
        if (row.upstream_missing && !row.bookmarked && !activeTodo(row)) continue;
        candidates.push(recommendable(row));
      }
      const options = { userContext: context.userContext ?? context, agendaInfo: context.agendaInfo, interests, nowMs: current, dedupe: false,
        explicitSourceFilter: Boolean(source), explicitKeywordFilter: Boolean(terms.length), protectSaved: saved };
      const ranked = sort === 'recommended' ? recommender.rank(candidates, options) : recommender.filterVisible(candidates, options);
      snapshot = { ranked: ranked.map(({ id, score, reason, topics }) => ({ id: id.slice('notifai:'.length), score, reason, topics })),
        facets: facets(saved, trusted.publicOnly, source, tasksRevision) };
      if (snapshots.size >= SNAPSHOT_LIMIT) snapshots.delete(snapshots.keys().next().value);
    }
    snapshots.set(key, snapshot);
    const total = snapshot.ranked.length;
    const totalPages = Math.ceil(total / pageSize);
    const page = Math.min(requestedPage, Math.max(1, totalPages));
    const offset = trusted.offset ?? (page - 1) * pageSize;
    const selected = snapshot.ranked.slice(offset, offset + pageSize);
    const byId = selected.length ? new Map(statement(`SELECT ${NOTICE_COLUMNS} ${ROWS} WHERE n.id IN (${selected.map(() => '?').join(',')})`)
      .all(...selected.map(entry => entry.id)).map(row => [row.id, row])) : null;
    const items = selected.map(({ id, score, reason, topics }) => ({
      ...project(byId.get(id), false, today), ...(score !== undefined && { score, reason, topics })
    }));
    return { items, total, page, pageSize, totalPages, hasMore: offset + items.length < total, ...snapshot.facets, sync: status() };
  }

  function sourceLabels() {
    return Object.fromEntries(statement(`SELECT source_id AS id, min(source) AS name FROM notices GROUP BY source_id
      UNION ALL SELECT id, name FROM sources`).all().map(row => [`notifai:${row.id}`, `NotifAI · ${row.name}`]));
  }

  function upsert(item, timestamp, today, partial = false) {
    // The deadlines projection omits fields present in the complete light row.
    // It must not replace either those fields or an already-fetched body.
    if (partial && statement(`UPDATE notices SET deadline = ?, synced_at = ?, upstream_missing = 0 WHERE id = ?`)
      .run(item.deadline, timestamp, item.id).changes) return 0;
    const date = effectiveDate(item, today);
    const inserted = statement(`INSERT INTO notices (
      id, title, source_id, source, source_group, categories_json, content_type, publish_date, deadline,
      ai_summary, target_audience, origin_url, attachments_json, first_seen, last_crawl, synced_at, cached_since, effective_date
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
      .run(item.id, item.title, item.sourceId, item.source, item.sourceGroup, JSON.stringify(item.categories), item.contentType,
        item.publishDate, item.deadline, item.aiSummary, item.targetAudience, item.originUrl, JSON.stringify(item.attachments),
        item.firstSeen, item.lastCrawl, timestamp, today, date);
    if (inserted.changes) return inserted.changes;
    statement(`UPDATE notices SET title = ?, source_id = ?, source = ?, source_group = ?, categories_json = ?, content_type = ?,
        publish_date = ?, deadline = ?, ai_summary = ?, target_audience = ?, origin_url = ?, attachments_json = ?,
        first_seen = COALESCE(?, first_seen), last_crawl = ?, synced_at = ?, upstream_missing = 0,
        effective_date = COALESCE(?, date(first_seen, '+8 hours'), cached_since) WHERE id = ?`)
      .run(item.title, item.sourceId, item.source, item.sourceGroup, JSON.stringify(item.categories), item.contentType,
        item.publishDate, item.deadline, item.aiSummary, item.targetAudience, item.originUrl, JSON.stringify(item.attachments),
        item.firstSeen, item.lastCrawl, timestamp, item.publishDate || item.firstSeen ? date : null, item.id);
    return 0;
  }

  async function scanWindow(params, consume, startCursor) {
    const cursors = new Set(startCursor ? [startCursor] : []);
    let cursor = startCursor;
    for (let page = 0; page < MAX_PAGES; page++) {
      const data = await request('/notices', { ...params, light: 'true', pageSize: '1000', ...(cursor && { cursor }) });
      const items = upstreamItems(data);
      for (const item of items) consume(item);
      if (!items.length || data.nextCursor == null || data.nextCursor === '') return '';
      cursor = data.nextCursor;
      if (typeof cursor !== 'string' || cursor.length > 1024 || cursors.has(cursor)) {
        throw new UpstreamError('NotifAI 通知分页未完整返回，已保留本机缓存。');
      }
      cursors.add(cursor);
    }
    return cursor;
  }

  async function deadlineRows() {
    const rows = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const data = await request('/notices/deadlines', { days: '90', page, pageSize: BATCH_SIZE });
      const items = upstreamItems(data);
      for (const item of items) rows.push(item);
      if (!items.length || page * BATCH_SIZE >= data.total) return rows;
    }
    throw new UpstreamError('NotifAI 截止日期分页未完整返回，已保留本机缓存。');
  }

  async function syncRemote() {
    const timestamp = now();
    const stats = await request('/stats');
    if (!stats || typeof stats !== 'object' || Array.isArray(stats)) throw new UpstreamError('NotifAI 返回的统计格式无效。');
    const sources = countedList(await request('/sources'), 'source', timestamp);
    const categories = countedList(await request('/categories'), 'category', timestamp);
    const index = sourceIndex(sources);
    const lastSync = meta('lastSyncAt');
    const first = lastSync === undefined;
    const lastSeen = meta('lastFirstSeen');
    const retentionStart = shDate(timestamp - RETENTION_DAYS * DAY);
    const graceStart = shDate(timestamp - GRACE_DAYS * DAY);
    const recheckStart = shDate(timestamp - RECHECK_DAYS * DAY);
    const today = shDate(timestamp);
    let recheck = first || timestamp - Number(meta('lastRecheckAt') ?? -Infinity) >= RECHECK_TTL;
    let fullWindow = first;
    const full = new Map();
    const currentIds = new Set();
    const knownStart = statement('SELECT effective_date FROM notices WHERE id = ?');
    const protectedRow = statement('SELECT todo_item_id, bookmarked FROM bookmarks WHERE notice_id = ?');
    const keep = item => {
      const day = item.publishDate ?? (item.firstSeen ? shDate(Date.parse(item.firstSeen)) : knownStart.get(item.id)?.effective_date ?? today);
      if (day >= retentionStart || (item.deadline && item.deadline >= graceStart)) return true;
      const own = protectedRow.get(item.id);
      return Boolean(own?.bookmarked || activeTodo(own));
    };
    let newest = meta('backfillNewest') || lastSeen || '';
    const consume = raw => {
      const item = normalizeNotice(raw, index);
      currentIds.add(item.id);
      if (item.firstSeen && item.firstSeen > newest) newest = item.firstSeen;
      if (keep(item)) full.set(item.id, item);
    };
    let since, cursor;
    if (!first) {
      const resume = meta('backfillCursor') || undefined;
      since = (resume && meta('backfillSince')) || new Date((lastSeen ? Date.parse(lastSeen) : Number(lastSync)) - 5 * 60_000).toISOString();
      try { cursor = await scanWindow({ since }, consume, resume); }
      catch (error) {
        if (!resume || ![400, 404, 422].includes(error?.status)) throw error;
        // The server invalidated an opaque cursor; recover within our whole date window instead.
        fullWindow = recheck = true;
      }
    }
    if (recheck) {
      const incomplete = await scanWindow({ dateFrom: fullWindow ? retentionStart : recheckStart }, consume);
      if (incomplete) throw new UpstreamError('NotifAI 日期窗口过大，已保留本机缓存。');
    }
    const partial = [];
    for (const raw of await deadlineRows()) {
      const item = normalizeNotice(raw, index);
      currentIds.add(item.id);
      if (keep(item)) partial.push(item);
    }
    const missing = [];
    if (recheck && !first) {
      // Only a public date window determines which IDs are rechecked. Never
      // send a list selected by bookmarks, to-dos, opens or search history.
      const candidates = statement(`SELECT id FROM notices
        WHERE publish_date >= ? OR (publish_date IS NULL AND date(first_seen, '+8 hours') >= ?) ORDER BY id`)
        .all(recheckStart, recheckStart).map(row => row.id).filter(id => !currentIds.has(id));
      for (let offset = 0; offset < candidates.length; offset += BATCH_SIZE) {
        const ids = candidates.slice(offset, offset + BATCH_SIZE);
        const result = await request('/notices/batch', undefined, { ids, light: true });
        if (!Array.isArray(result?.missing)) throw new UpstreamError('NotifAI 未能核实原通知是否下线。');
        const requested = new Set(ids);
        for (const id of result.missing) if (requested.has(id)) missing.push(id);
        for (const raw of upstreamItems(result)) if (requested.has(raw?.id)) consume(raw);
      }
    }
    const result = transaction(() => {
      // Historical source labels remain available from cached notice rows.
      statement('DELETE FROM sources').run();
      const sourcePut = statement('INSERT INTO sources VALUES (?, ?, ?, ?, ?)');
      const categoryPut = statement(`INSERT INTO categories VALUES (?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET
        name = excluded.name, description = excluded.description, notice_count = excluded.notice_count, updated_at = excluded.updated_at`);
      for (const item of index.byId.values()) sourcePut.run(item.id, item.name, item.group, item.count, timestamp);
      for (const item of categories) categoryPut.run(item.key, item.name, item.description, item.count, timestamp);
      let syncedNew = 0;
      for (const item of full.values()) syncedNew += upsert(item, timestamp, today);
      for (const item of partial) if (!full.has(item.id)) syncedNew += upsert(item, timestamp, today, true);
      const markMissing = statement('UPDATE notices SET upstream_missing = 1 WHERE id = ?');
      for (const id of missing) if (!full.has(id)) markMissing.run(id);
      statement(`UPDATE notices SET source_group = (SELECT grp FROM sources WHERE id = notices.source_id)
        WHERE EXISTS (SELECT 1 FROM sources WHERE id = notices.source_id AND grp != notices.source_group)`).run();
      const retention = `effective_date < ? AND (deadline IS NULL OR deadline < ?)`;
      const removable = [];
      for (const row of statement(`SELECT n.id, b.todo_item_id ${ROWS} WHERE ${retention} AND COALESCE(b.bookmarked, 0) = 0`)
        .all(retentionStart, graceStart)) if (!activeTodo(row)) removable.push(row.id);
      const removeNotice = statement('DELETE FROM notices WHERE id = ?');
      const removeLink = statement('DELETE FROM bookmarks WHERE notice_id = ?');
      for (const id of removable) { removeNotice.run(id); removeLink.run(id); }
      const pruned = removable.length;
      if (!cursor) {
        setMeta('lastSyncAt', timestamp);
        if (newest) setMeta('lastFirstSeen', newest);
      }
      setMeta('backfillCursor', cursor || '');
      setMeta('backfillSince', cursor ? since : '');
      setMeta('backfillNewest', cursor ? newest : '');
      if (recheck) setMeta('lastRecheckAt', timestamp);
      setMeta('lastUpstreamCrawlAt', upstreamTime(stats.lastCrawlAt) ?? '');
      setMeta('upstreamError', cursor ? 'NotifAI 正在分批补齐通知，已保存本次进度。' : '');
      return { syncedNew, pruned };
    });
    changed();
    return result;
  }

  async function sync(data = {}) {
    const { force, query } = parse(syncInput, data);
    let task = inFlight;
    let result = { syncedNew: 0, pruned: 0 };
    const last = meta('lastSyncAt');
    if (!task && (force || last === undefined || meta('upstreamError') || now() - Number(last) >= SYNC_TTL)) {
      task = inFlight = queue(syncRemote).catch(error => {
        if (!(error instanceof UpstreamError)) throw error;
        setMeta('upstreamError', error.message);
        return result;
      }).finally(() => { inFlight = undefined; });
    }
    if (task) result = await task;
    const sync = status();
    const fault = sync.state === 'degraded' && sync.cachedCount === 0
      ? makeFault('degraded', 'notifai_cold_sync_failed')
      : null;
    return { sync, ...result, ...(fault ? { fault } : {}), ...((query || sync.state === 'degraded') && { list: list({ ...query, recordSearch: false }) }) };
  }

  function cachedDetail(data) {
    const { id } = parse(detailInput, data);
    return project(rowById(id, true), true);
  }

  async function detail(data) {
    const { id, refresh } = parse(detailInput, data);
    let item = project(rowById(id, true), true);
    if (!item) throw new CampusInputError('本机缓存中没有这条 NotifAI 通知。');
    if ((item.contentLoaded || item.upstreamMissing) && !refresh) return { item, fromCache: true, upstreamError: null };
    let task = details.get(id);
    if (!task) {
      task = queue(async () => {
        item = project(rowById(id, true), true) ?? item;
        try {
          const raw = await request(`/notices/${encodeURIComponent(id)}`);
          if (raw?.id !== id) throw new UpstreamError('NotifAI 返回了其他通知，已保留本机快照。');
          const normalized = normalizeNotice(raw, sourceMap());
          const content = noticeContent(raw.cleanContent);
          transaction(() => {
            const timestamp = now();
            upsert(normalized, timestamp, shDate(timestamp));
            statement('UPDATE notices SET clean_content = ?, content_loaded = 1, content_fetched_at = ? WHERE id = ?').run(content, timestamp, id);
          });
          changed();
          return { item: project(rowById(id, true), true), fromCache: false, upstreamError: null };
        } catch (error) {
          if (!(error instanceof UpstreamError)) throw error;
          if (error.status === 404) {
            statement('UPDATE notices SET upstream_missing = 1 WHERE id = ?').run(id);
            changed();
            item = { ...item, upstreamMissing: true };
          }
          const upstreamError = error.status === 404 ? null : error.message;
          const fault = upstreamError && !item.contentLoaded ? classifyError(error, 'upstream') : null;
          return { item, fromCache: true, upstreamError, ...(fault ? { fault } : {}) };
        }
      }).finally(() => details.delete(id));
      details.set(id, task);
    }
    return task;
  }

  function record(action, row) {
    const entry = recommendable(row);
    recommender.recordFeedback({ action, itemId: entry.id, item: entry });
  }

  function bookmark(data) {
    const { id, action } = parse(bookmarkInput, data);
    const row = publicItem(id);
    const bookmarked = action === 'save';
    if (bookmarked !== Boolean(row.bookmarked)) {
      statement(`INSERT INTO bookmarks (notice_id, bookmarked, bookmarked_at) VALUES (?, ?, ?)
        ON CONFLICT(notice_id) DO UPDATE SET bookmarked = excluded.bookmarked, bookmarked_at = excluded.bookmarked_at`)
        .run(id, Number(bookmarked), bookmarked ? now() : null);
      if (bookmarked) record('save', row);
      else if (!row.todo_item_id) statement('DELETE FROM bookmarks WHERE notice_id = ?').run(id);
      row.bookmarked = Number(bookmarked);
      changed();
    }
    const bookmarkedCount = statement('SELECT count(*) AS count FROM bookmarks WHERE bookmarked = 1').get().count;
    return { id, bookmarked, bookmarkedCount, item: project(row) };
  }

  function feedback(data) {
    const { id, source, action } = parse(feedbackInput, data);
    if (source) {
      const key = `notifai:${source.toLowerCase().replace(/^notifai:/, '')}`;
      recommender.recordFeedback({ action, source: key });
      return { ok: true, source: key, action };
    }
    record(action, publicItem(id));
    return { ok: true, id, action };
  }

  const finishTodo = id => statement('UPDATE bookmarks SET todo_created_at = ? WHERE notice_id = ?').run(now(), id);
  function clearReservation(id) {
    statement('UPDATE bookmarks SET todo_item_id = NULL WHERE notice_id = ? AND todo_created_at IS NULL').run(id);
    statement('DELETE FROM bookmarks WHERE notice_id = ? AND bookmarked = 0 AND todo_item_id IS NULL').run(id);
  }

  function toTodo(data) {
    const { id, title, date, startTime, endTime, notes } = parse(todoInput, data);
    const row = publicItem(id);
    const notice = project(row);
    const taskId = row.todo_item_id ?? `per_notifai_${createHash('sha256').update(id).digest('hex')}`;
    const existing = row.todo_item_id && findTodo(taskId);
    if (existing) {
      if (row.todo_created_at == null) finishTodo(id);
      return { status: 'exists', todoItem: existing, noticeId: id };
    }
    statement(`INSERT INTO bookmarks (notice_id, todo_item_id) VALUES (?, ?)
      ON CONFLICT(notice_id) DO UPDATE SET todo_item_id = excluded.todo_item_id`).run(id, taskId);
    let result;
    try {
      result = mutateItem({ action: 'create', kind: 'task', title: title ?? sanitizeText(notice.title, 200),
        date: date === undefined ? notice.deadline : date, startTime, endTime,
        notes: notes ?? [
          `来源：${notice.source}（NotifAI）`, notice.aiSummary && `摘要：${sanitizeText(notice.aiSummary, 800)}`,
          notice.originUrl && `官网原文：${notice.originUrl}`
        ].filter(Boolean).join('\n') }, { createId: taskId });
    } catch (error) {
      if (row.todo_created_at == null) clearReservation(id);
      throw error;
    }
    finishTodo(id);
    changed();
    if (result.status === 'created') record('save', row);
    return { status: result.status, todoItem: result.item, noticeId: id };
  }

  return { list, sync, detail, cachedDetail, status, bookmark, feedback, toTodo, sourceLabels,
    close() { lifecycle.abort(); snapshots.clear(); closeDb(); } };
}
