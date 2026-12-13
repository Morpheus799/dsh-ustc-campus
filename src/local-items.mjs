import { randomUUID } from 'node:crypto';
import { localMidnight, shDate } from './calendar.mjs';

const STORE_KEY = 'items';
const STORE_VERSION = 1;
const MAX_ID = 200;
const MAX_TITLE = 200;
const MAX_LOCATION = 200;
const MAX_NOTES = 2000;
const KINDS = new Set(['event', 'task', 'note']);
const ACTIONS = new Set(['create', 'update', 'remove', 'restore']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const NOTE_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export class LocalItemError extends Error {}

const isObject = value => value != null && typeof value === 'object' && !Array.isArray(value);

function textValue(value, label, max, { required = false, multiline = false } = {}) {
  if (value == null) {
    if (required) throw new LocalItemError(`${label}不能为空`);
    return undefined;
  }
  if (typeof value !== 'string') throw new LocalItemError(`${label}须为文本`);
  const text = value.replace(/\r\n?/g, '\n').trim();
  if (!text) {
    if (required) throw new LocalItemError(`${label}不能为空`);
    return undefined;
  }
  if ((multiline ? NOTE_CONTROL_RE : CONTROL_RE).test(text)) {
    throw new LocalItemError(`${label}包含无效控制字符`);
  }
  if (text.length > max) throw new LocalItemError(`${label}最多 ${max} 个字符`);
  return text;
}

function dateValue(value, label = '日期') {
  if (value == null || value === '') return undefined;
  if (typeof value !== 'string') throw new LocalItemError(`${label}须为 YYYY-MM-DD`);
  const date = value.trim();
  if (!DATE_RE.test(date)) throw new LocalItemError(`${label}须为有效的 YYYY-MM-DD`);
  try { localMidnight(date); }
  catch { throw new LocalItemError(`${label}不存在`); }
  if (date < '1970-01-01' || date > '2100-12-31') throw new LocalItemError(`${label}超出可保存范围`);
  return date;
}

function timeValue(value, label) {
  if (value == null || value === '') return undefined;
  if (typeof value !== 'string' || !TIME_RE.test(value.trim())) {
    throw new LocalItemError(`${label}须为 24 小时制 HH:MM`);
  }
  return value.trim();
}

function identifier(value) {
  if (typeof value !== 'string' || !value.trim()) throw new LocalItemError('缺少日程 ID');
  const id = value.trim();
  if (id.length > MAX_ID) throw new LocalItemError('日程 ID 过长');
  return id;
}

function normalizeDraft(draft) {
  const kind = draft.kind;
  if (!KINDS.has(kind)) throw new LocalItemError('类型须为 event、task 或 note');
  const title = textValue(draft.title, '标题', MAX_TITLE, { required: true });
  const date = dateValue(draft.date);
  if (kind === 'event' && !date) throw new LocalItemError('日程须选择日期；没有日期的内容请用任务或笔记');
  const startTime = timeValue(draft.startTime, '开始时间');
  const endTime = timeValue(draft.endTime, '结束时间');
  if (startTime && !date) throw new LocalItemError('填写时间前请先选择日期');
  if (endTime && !startTime) throw new LocalItemError('填写结束时间前请先填写开始时间');
  if (startTime && endTime && endTime <= startTime) throw new LocalItemError('结束时间须晚于开始时间');
  const location = textValue(draft.location, '地点', MAX_LOCATION);
  const notes = textValue(draft.notes, '备注', MAX_NOTES, { multiline: true });
  let done;
  if (draft.done !== undefined && draft.done !== null) {
    if (typeof draft.done !== 'boolean') throw new LocalItemError('完成状态须为布尔值');
    done = draft.done;
  }
  done = kind === 'task' ? Boolean(done) : undefined;
  return { kind, title, date, startTime, endTime, location, notes, done };
}

function signature(item) {
  return JSON.stringify([
    item.kind,
    item.title,
    item.date ?? null,
    item.startTime ?? null,
    item.endTime ?? null,
    item.location ?? null,
    item.notes ?? null,
    item.done ?? null
  ]);
}

function minutesOf(time) {
  const [hour, minute] = time.split(':').map(Number);
  return hour * 60 + minute;
}

function entryOf(item) {
  const entry = {
    id: item.id,
    kind: item.kind,
    title: item.title,
    date: item.date,
    location: item.location ?? '',
    notes: item.notes ?? '',
    personal: true,
    source: '本地日程'
  };
  if (item.done !== undefined) entry.done = item.done;
  if (Number.isFinite(item.completedAt)) entry.completedAt = item.completedAt;
  if (!item.date) return entry;
  const midnight = localMidnight(item.date);
  if (!item.startTime) {
    return { ...entry, start: midnight, end: midnight, time: null, allDay: true };
  }
  const start = midnight + minutesOf(item.startTime) * 60_000;
  const end = item.endTime ? midnight + minutesOf(item.endTime) * 60_000 : start;
  return {
    ...entry,
    start,
    end,
    time: item.endTime ? `${item.startTime}–${item.endTime}` : item.startTime,
    allDay: false
  };
}

function comparePersonal(a, b) {
  if (a.date && b.date) {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    const timeA = a.startTime ?? '00:00';
    const timeB = b.startTime ?? '00:00';
    if (timeA !== timeB) return timeA < timeB ? -1 : 1;
  } else if (a.date !== b.date) {
    return a.date ? -1 : 1;
  }
  const createdA = a.createdAt ?? 0;
  const createdB = b.createdAt ?? 0;
  if (createdA !== createdB) return createdA - createdB;
  return a.title.localeCompare(b.title, 'zh-CN');
}

function copy(item) {
  return { ...item };
}

/**
 * Local personal agenda items plus tombstones for hidden imported occurrences.
 * `read`/`write` are the host's synchronous JSON key/value store.
 */
export function createLocalItems({ read, write, now = Date.now } = {}) {
  let issue = null;
  const load = () => {
    let raw;
    try { raw = read(STORE_KEY); }
    catch { raw = undefined; }
    if (raw == null) return { version: STORE_VERSION, items: {}, hidden: {} };
    if (!isObject(raw) || raw.version !== STORE_VERSION || !isObject(raw.items) || !isObject(raw.hidden)) {
      issue = '本地日程数据格式无法读取，原文件未修改';
      return { version: STORE_VERSION, items: {}, hidden: {} };
    }
    return { version: STORE_VERSION, items: { ...raw.items }, hidden: { ...raw.hidden } };
  };
  let store = load();

  const guard = () => {
    if (issue) throw new LocalItemError(issue);
  };
  const persist = next => {
    guard();
    write(STORE_KEY, next);
    store = next;
  };
  const warning = () => (issue ? [issue] : []);

  function entriesIn(from, through) {
    const entries = [];
    const unscheduled = [];
    for (const item of Object.values(store.items)) {
      if (!isObject(item) || typeof item.title !== 'string') continue;
      if (!item.date) {
        if (item.kind === 'event') continue;
        unscheduled.push(copy(item));
        continue;
      }
      if (item.date >= from && item.date <= through) entries.push(entryOf(item));
    }
    unscheduled.sort(comparePersonal);
    return { entries, unscheduled };
  }

  function taskBoard() {
    const tasks = [];
    for (const item of Object.values(store.items)) {
      if (item?.kind === 'task' && typeof item.title === 'string') tasks.push(entryOf(item));
    }
    return tasks;
  }

  let owner = '';
  function hiddenKey(id, school = false) {
    if (!owner) return id;
    const scoped = owner + ':' + id;
    if (store.hidden[id]?.school && store.hidden[id].id !== id) throw new LocalItemError('找不到对应的日程');
    if (school || store.hidden[id]?.school || store.hidden[scoped]?.school) return scoped;
    return id;
  }
  function hiddenIds() {
    return new Set(Object.values(store.hidden).filter(row => row && (!row.school || store.hidden[hiddenKey(row.id)] === row)).map(row => row.id));
  }

  function findItems({ keyword, id } = {}, { includeSchool = false } = {}) {
    if (id !== undefined) {
      const key = identifier(id);
      const item = Object.hasOwn(store.items, key) ? store.items[key] : null;
      const hidden = Object.hasOwn(store.hidden, hiddenKey(key)) ? store.hidden[hiddenKey(key)] : null;
      return { items: item ? [copy(item)] : [], hidden: hidden && (includeSchool || !hidden.school) ? [copy(hidden)] : [], warnings: warning() };
    }
    if (keyword != null && typeof keyword !== 'string') throw new LocalItemError('关键词须为文本');
    const needle = String(keyword ?? '').trim().slice(0, 120).toLowerCase();
    const matches = item => {
      if (!needle) return true;
      return `${item.title ?? ''} ${item.location ?? ''} ${item.notes ?? ''} ${item.date ?? ''} ${item.source ?? ''}`
        .toLowerCase().includes(needle);
    };
    const items = Object.values(store.items)
      .filter(item => isObject(item) && typeof item.title === 'string' && matches(item))
      .map(copy).sort(comparePersonal);
    const hidden = Object.values(store.hidden)
      .filter(item => isObject(item) && typeof item.title === 'string' && matches(item)
        && (item.school !== true || (includeSchool && store.hidden[hiddenKey(item.id)] === item)))
      .map(copy)
      .sort((a, b) => (b.hiddenAt ?? 0) - (a.hiddenAt ?? 0));
    return { items, hidden, warnings: warning() };
  }

  function mutate(data, { findImported, includeSchool = false, createId } = {}) {
    if (!isObject(data)) throw new LocalItemError('请求格式无效');
    const action = data.action;
    if (!ACTIONS.has(action)) throw new LocalItemError('操作须为 create、update、remove 或 restore');

    if (action === 'create') {
      if (data.id != null) throw new LocalItemError('新建日程不需要 ID');
      const draft = normalizeDraft(data);
      const duplicate = createId ? store.items[createId]
        : Object.values(store.items).find(item => isObject(item) && signature(item) === signature(draft));
      if (duplicate) return { status: 'exists', item: copy(duplicate) };
      const timestamp = now();
      const item = { id: createId ?? `per_${randomUUID()}`, ...draft, ...(draft.done ? { completedAt: timestamp } : {}),
        createdAt: timestamp, updatedAt: timestamp };
      if (createId && Object.hasOwn(store.hidden, createId)) {
        const { [createId]: removed, ...hidden } = store.hidden;
        persist({ ...store, hidden, items: { ...store.items, [item.id]: item } });
      } else persist({ ...store, items: { ...store.items, [item.id]: item } });
      return { status: 'created', item: copy(item) };
    }

    const id = identifier(data.id);

    if (action === 'update') {
      const current = store.items[id];
      if (!current) {
        const hidden = store.hidden[hiddenKey(id)];
        if (hidden?.school === true && includeSchool !== true) {
          throw new LocalItemError('只能修改本地新建的日程；导入日程不会被改动');
        }
        if (hidden) throw new LocalItemError('该日程已删除，请先恢复再修改');
        throw new LocalItemError('只能修改本地新建的日程；导入日程不会被改动');
      }
      const merged = {
        ...current,
        ...(data.kind !== undefined ? { kind: data.kind } : {}),
        ...(data.title !== undefined ? { title: data.title } : {}),
        ...(data.date !== undefined ? { date: data.date } : {}),
        ...(data.startTime !== undefined ? { startTime: data.startTime } : {}),
        ...(data.endTime !== undefined ? { endTime: data.endTime } : {}),
        ...(data.location !== undefined ? { location: data.location } : {}),
        ...(data.notes !== undefined ? { notes: data.notes } : {}),
        ...(data.done !== undefined ? { done: data.done } : {})
      };
      const normalized = normalizeDraft(merged);
      const timestamp = now();
      const wasDone = current.kind === 'task' && current.done === true;
      const item = { ...current, ...normalized, updatedAt: timestamp };
      if (normalized.done) {
        const completedAt = wasDone ? current.completedAt : timestamp;
        if (Number.isFinite(completedAt)) item.completedAt = completedAt;
        else delete item.completedAt;
      } else {
        delete item.completedAt;
      }
      persist({ ...store, items: { ...store.items, [id]: item } });
      return { status: 'updated', item: copy(item) };
    }

    if (action === 'restore') {
      const hidden = store.hidden[hiddenKey(id)];
      if (!hidden) {
        if (store.items[id]) return { status: 'already_restored', item: copy(store.items[id]) };
        throw new LocalItemError('找不到可恢复的日程');
      }
      const { [hiddenKey(id)]: removed, ...rest } = store.hidden;
      if (removed.imported === true && removed.school === true && includeSchool !== true) {
        throw new LocalItemError('找不到可恢复的日程');
      }
      if (removed.imported === true) {
        persist({ ...store, hidden: rest });
        return { status: 'restored', imported: true, id, date: removed.date };
      }
      const { hiddenAt, removed: _removed, ...item } = removed;
      normalizeDraft(item);
      persist({ ...store, hidden: rest, items: { ...store.items, [id]: item } });
      return { status: 'restored', item: copy(item) };
    }

    // remove
    const current = store.items[id];
    if (current) {
      const { [id]: removed, ...rest } = store.items;
      const tombstone = { ...removed, removed: true, hiddenAt: now() };
      persist({ ...store, items: rest, hidden: { ...store.hidden, [id]: tombstone } });
      return { status: 'removed', item: copy(removed), restorable: true };
    }
    const hidden = store.hidden[hiddenKey(id)];
    if (hidden) {
      if (hidden.school === true && includeSchool !== true) {
        throw new LocalItemError('该日期查不到这个条目；请先在安排中确认后再删除');
      }
      return { status: hidden.imported === true ? 'already_hidden' : 'already_removed', id, date: hidden.date };
    }
    if (typeof findImported !== 'function') throw new LocalItemError('只能删除本地新建的日程');
    // Hiding an imported occurrence requires a date that currently exposes the
    // id; a guessed id alone must not hide anything. The school data and the
    // imported ICS are never touched.
    const date = dateValue(data.date, '删除导入日程的日期');
    if (!date) throw new LocalItemError('删除导入日程时须提供该条目的日期');
    const entry = findImported(id, date);
    if (!entry) throw new LocalItemError('该日期查不到这个条目；请先在安排中确认后再删除');
    const school = entry.school === true;
    const tombstone = school
      ? {
        id,
        imported: true,
        school: true,
        kind: entry.kind,
        title: '已隐藏的教务课次',
        date: entry.date ?? shDate(entry.start),
        hiddenAt: now()
      }
      : {
        id,
        imported: true,
        school: false,
        kind: entry.kind,
        title: entry.title,
        source: entry.source,
        date: entry.date ?? shDate(entry.start),
        start: entry.start,
        end: entry.end,
        allDay: Boolean(entry.allDay),
        hiddenAt: now()
      };
    persist({ ...store, hidden: { ...store.hidden, [hiddenKey(id, school)]: tombstone } });
    return {
      status: 'hidden_imported',
      hidden: copy(tombstone),
      note: '只隐藏本地显示，未修改学校数据或 ICS 文件'
    };
  }

  return { mutate, findItems, entriesIn, taskBoard, hiddenIds, warnings: warning,
    setOwner(key) { owner = key; } };
}
