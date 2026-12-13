import { z } from 'zod';
import { DAY, localMidnight, shDate } from './calendar.mjs';
import { agendaDiagnostic } from './faults.mjs';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const range = { from: date, through: date, refresh: z.boolean().optional() };
const page = { offset: z.number().int().min(0).max(100000).optional(), limit: z.number().int().min(1).max(50).optional() };
const keyword = z.string().trim().min(1).max(80);
export const queries = {
  campus_agenda: ['综合日程：查询今天、本周等日期范围内的课程、考试、已报名二课、图书馆预约、本地事项与作业截止。优先用此工具，不要分别查各来源。',
    { ...range, ...page, keyword:keyword.optional(), includeUnscheduled:z.boolean().optional() }]
};

const schemas = Object.fromEntries(Object.entries(queries).map(([name,[,fields]]) => [name,z.strictObject(fields)]));
const time = stamp => new Date(stamp + 8 * 3600000).toISOString().slice(11,16);
const matches = (text, query) => !query || text.toLowerCase().includes(query.toLowerCase());
function paginate(rows, { offset = 0, limit = 25 }) {
  const next = offset + limit;
  return { items:rows.slice(offset,next), total:rows.length, offset, truncated:next < rows.length, nextOffset:next < rows.length ? next : null };
}

function display(entry) {
  const { title, kind, source, location, date, start, end, allDay } = entry;
  const timed = !allDay && Number.isFinite(start);
  return { title, kind, source, date:date ?? null, location:location || undefined,
    ...(timed && { startTime:time(start), ...(end > start && { endTime:time(end), endDate:shDate(end) }) }),
    ...(kind === 'task' && { status:timed && !(end > start) ? '截止' : '待完成' }) };
}
function assignment(row) {
  const { title, courseTitle, date, time, status, doneReason } = row;
  return { title, courseTitle, date, startTime:time, kind:'assignment', source:'Blackboard',
    status:doneReason === 'submitted' ? '校方已提交' : doneReason === 'local' ? '本地完成，未核实提交'
      : status === 'draft_present' ? '已有草稿' : status === 'not_submitted' ? '待提交' : '提交待核对' };
}
function summary(agenda, keys) {
  const localIncomplete = Boolean(agenda.truncated || agenda.warnings?.length);
  const incomplete = keys.filter(key => !agenda[key]?.complete || agenda.freshness?.[key]?.stale);
  if (localIncomplete) incomplete.push('local');
  const names = { school:'课表', exams:'考试', youth:'已报名二课', reservations:'预约', assignments:'BB 作业', local:'本地日历' };
  return { state:incomplete.length ? 'partial' : 'ok', complete:!incomplete.length,
    from:agenda.from, through:agenda.through, timezone:'Asia/Shanghai',
    sources:[...keys.map(key => ({ name:names[key], complete:!incomplete.includes(key), fetchedAt:agenda.freshness?.[key]?.at ?? null })),
      { name:names.local, complete:!localIncomplete, fetchedAt:null }],
    ...(agenda.faults?.length && {syncIssues:agenda.faults.map(agendaDiagnostic)}),
    ...(incomplete.length && {message:`${incomplete.map(k=>names[k]).join('、')}未完整核对，结果仅供参考。`}) };
}

export function blocksTime(entry) {
  return !entry.done && entry.kind !== 'assignment' && entry.kind !== 'note'
    && !(entry.kind === 'task' && (entry.allDay || !(entry.end > entry.start)));
}

export function createPlanner({ readAgenda }) {
  return async function query(name, args) {
    const parsed = schemas[name].safeParse(args);
    if (!parsed.success) return {state:'invalid', message:'请检查查询日期、时间和数量。'};
    const opts = parsed.data;
    try {
      const length = localMidnight(opts.through) - localMidnight(opts.from);
      if (length < 0 || length >= 31*DAY) return {state:'invalid', message:'请选择 1–31 天的日期区间。'};
    } catch { return {state:'invalid',message:'请使用有效的公历日期。'}; }
    const agenda = await readAgenda(opts);
    const rows = agenda.entries.filter(e => !e.done && !e.demo && e.kind !== 'note').map(display);
    for (const task of agenda.assignments.open) if (task.date>=opts.from && task.date<=opts.through) rows.push(assignment(task));
    rows.sort((a,b) => a.date.localeCompare(b.date) || (a.startTime ?? '').localeCompare(b.startTime ?? ''));
    if (opts.includeUnscheduled) rows.push(...agenda.unscheduled.filter(e=>e.kind==='task' && !e.done).map(display));
    return { ...summary(agenda,['school','exams','youth','reservations','assignments']),
      ...paginate(rows.filter(r=>matches(`${r.title} ${r.location ?? ''} ${r.courseTitle ?? ''}`,opts.keyword)),opts) };
  };
}
