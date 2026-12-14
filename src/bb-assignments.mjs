import { BbTodoError } from './bb-todos.mjs';
import { termCodeFromLabel } from './bb.mjs';
import { usable } from './account-sources.mjs';

// Blackboard assignment rules: how a synced row is shown, which rows count as
// open or crossed off, and what a complete/uncomplete request may do.
const BB_ID = /^bb_[A-Za-z0-9_]+:[A-Za-z0-9_]+$/;
const BB_DUE = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}):00\+08:00$/;
const BB_URL = /^https:\/\/(?:www\.)?bb\.ustc\.edu\.cn\//;

export const assignmentTerm = snapshot => termCodeFromLabel(snapshot?.semesterName);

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
export function assignmentBoard(snapshotItems, completedRecords, term) {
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

export function assignmentState(snapshot, items) {
  if (!usable(snapshot)) return items.length ? 'partial' : (snapshot?.state ?? 'not_connected');
  if (snapshot.complete !== true) return 'partial';
  return items.length ? 'ok' : 'empty';
}

// Course ids already listed for the same term, so the next sync can tell a
// newly published assignment from one the previous read already returned.
export function knownAssignmentIds(previous, term) {
  if (!term || previous?.term !== term) return [];
  const knownIds = new Set();
  for (const group of [previous.items,previous.undated]) for (const row of group ?? []) {
    const id = /^bb_([^:]+):/.exec(row.id)?.[1];
    if (id) knownIds.add(id);
  }
  return [...knownIds];
}

// A request against the currently synced snapshot. A submission Blackboard
// confirmed can never be crossed off or restored locally.
export function resolveAssignmentMutation(data, snapshot) {
  if (!data || typeof data !== 'object' || typeof data.id !== 'string' || !BB_ID.test(data.id)) {
    throw new BbTodoError('Blackboard 作业 ID 无效');
  }
  if (data.action !== 'complete' && data.action !== 'uncomplete') throw new BbTodoError('操作须为 complete 或 uncomplete');
  const item = (Array.isArray(snapshot?.items) ? snapshot.items : []).find((row) => row?.id === data.id);
  if (item?.submitted === true) {
    throw new BbTodoError('该作业已确认在 Blackboard 提交，不能撤销提交记录');
  }
  if (data.action === 'uncomplete') return { action: 'uncomplete', id: data.id };
  if (!item) throw new BbTodoError('该 Blackboard 作业不在当前同步结果中，请刷新后再试');
  return { action: 'complete', item: { ...item, term: snapshot.term } };
}
