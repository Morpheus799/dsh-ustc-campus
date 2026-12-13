import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createPlanner } from '../src/planning.mjs';

/*
 * 真实 createPlanner + 受控业务数据：只替换日程读取函数，
 * 下面的投影、时间边界与不完整性规则全部由 planner 自己执行。
 */
const MINUTE = 60_000;
const at = (date, clock) => Date.parse(`${date}T${clock}:00+08:00`);
const plain = (value) => JSON.parse(JSON.stringify(value));

function makePlanner({ agenda } = {}) {
  const calls = { agenda: [] };
  const query = createPlanner({
    async readAgenda(opts) {
      calls.agenda.push(opts);
      return typeof agenda === 'function' ? agenda(opts) : agenda;
    }
  });
  return { query, calls };
}

function agendaOf({ from, through, entries = [], unscheduled = [], open = [], completed = [], patch = {} }) {
  return {
    from,
    through,
    timezone: 'Asia/Shanghai',
    entries,
    unscheduled,
    truncated: false,
    warnings: [],
    freshness: {
      school: { at: 1, stale: false },
      exams: { at: 2, stale: false },
      youth: { at: 3, stale: false },
      reservations: { at: 4, stale: false },
      assignments: { at: 5, stale: false }
    },
    school: { complete: true },
    exams: { complete: true },
    youth: { complete: true },
    reservations: { complete: true },
    assignments: { complete: true, open, completed },
    ...patch
  };
}

const entry = (id, kind, title, date, start, end, extra = {}) => ({
  id,
  kind,
  title,
  date,
  start,
  end,
  allDay: false,
  location: '',
  source: '本地日程',
  ...extra
});

const bbRow = (id, title, courseTitle, date, time, extra = {}) => ({
  id,
  title,
  courseTitle,
  date,
  time,
  status: 'not_submitted',
  ...(date ? { dueAt: `${date}T${time}:00+08:00` } : {}),
  ...extra
});

const PRIVATE = /PRIVATE|school_1|res_1|local_6|demo_1|bb_\d|dueAt|submittedAt|jw\.ustc\.edu\.cn\/private|bb\.ustc\.edu\.cn\/private|terms|notes/;

test('campus_agenda 合并课表、考试、预约、本地事项与作业截止，并按日期时间排序', async () => {
  const entries = [
    entry('school_1', 'course', '高等数学', '2026-12-07', at('2026-12-07', '08:00'), at('2026-12-07', '09:40'), {
      location: '二教 201',
      source: '学校教务',
      url: 'https://jw.ustc.edu.cn/private',
      teacher: 'PRIVATE-TEACHER'
    }),
    entry('school_2', 'exam', '期末考试', '2026-12-08', at('2026-12-08', '14:00'), at('2026-12-08', '16:00'), {
      location: '第三教学楼',
      source: '学校教务'
    }),
    entry('res_1', 'reservation', '研讨间预约', '2026-12-07', at('2026-12-07', '19:00'), at('2026-12-07', '20:00'), {
      location: '西区图书馆',
      source: '西区图书馆'
    }),
    entry('local_1', 'event', '跨夜活动', '2026-12-07', at('2026-12-07', '23:00'), at('2026-12-08', '01:00'), { notes: 'PRIVATE-NOTE' }),
    entry('local_2', 'event', '校庆', '2026-12-08', at('2026-12-08', '00:00'), at('2026-12-08', '00:00'), { allDay: true, location: '全校' }),
    entry('local_3', 'task', '交报告', '2026-12-07', at('2026-12-07', '23:59'), at('2026-12-07', '23:59')),
    entry('local_4', 'task', '自习', '2026-12-07', at('2026-12-07', '10:00'), at('2026-12-07', '12:00'), { location: '图书馆' }),
    entry('local_5', 'task', '已完成任务', '2026-12-07', at('2026-12-07', '13:00'), at('2026-12-07', '14:00'), { done: true }),
    entry('local_6', 'note', '备忘', '2026-12-07', at('2026-12-07', '15:00'), at('2026-12-07', '15:00'), { notes: 'PRIVATE-NOTE' }),
    entry('demo_1', 'event', '示例日程', '2026-12-07', at('2026-12-07', '16:00'), at('2026-12-07', '17:00'), { demo: true })
  ];
  const open = [
    bbRow('bb_1', '数值作业', '数值分析', '2026-12-08', '23:59', { url: 'https://www.bb.ustc.edu.cn/private' }),
    bbRow('bb_2', '范围外作业', '大学物理', '2026-12-20', '23:59'),
    bbRow('bb_3', '范围前作业', '大学物理', '2026-12-01', '23:59')
  ];
  const { query, calls } = makePlanner({ agenda: agendaOf({ from: '2026-12-07', through: '2026-12-08', entries, open }) });

  const result = plain(await query('campus_agenda', { from: '2026-12-07', through: '2026-12-08' }));

  assert.deepEqual(result.items.map((row) => row.title), [
    '高等数学', '自习', '研讨间预约', '跨夜活动', '交报告', '校庆', '期末考试', '数值作业'
  ]);
  assert.deepEqual(result.items[0], {
    title: '高等数学', kind: 'course', source: '学校教务', date: '2026-12-07',
    location: '二教 201', startTime: '08:00', endTime: '09:40', endDate: '2026-12-07'
  });
  assert.deepEqual(result.items[3], {
    title: '跨夜活动', kind: 'event', source: '本地日程', date: '2026-12-07',
    startTime: '23:00', endTime: '01:00', endDate: '2026-12-08'
  });
  assert.deepEqual(result.items[4], {
    title: '交报告', kind: 'task', source: '本地日程', date: '2026-12-07', startTime: '23:59', status: '截止'
  });
  assert.deepEqual(result.items[5], { title: '校庆', kind: 'event', source: '本地日程', date: '2026-12-08', location: '全校' });
  assert.deepEqual(result.items[6], {
    title: '期末考试', kind: 'exam', source: '学校教务', date: '2026-12-08',
    location: '第三教学楼', startTime: '14:00', endTime: '16:00', endDate: '2026-12-08'
  });
  assert.deepEqual(result.items[7], {
    title: '数值作业', courseTitle: '数值分析', date: '2026-12-08', startTime: '23:59',
    kind: 'assignment', source: 'Blackboard', status: '待提交'
  });

  assert.equal(result.state, 'ok');
  assert.equal(result.complete, true);
  assert.equal(result.from, '2026-12-07');
  assert.equal(result.through, '2026-12-08');
  assert.equal(result.timezone, 'Asia/Shanghai');
  assert.deepEqual(result.sources, [
    { name: '课表', complete: true, fetchedAt: 1 },
    { name: '考试', complete: true, fetchedAt: 2 },
    { name: '已报名二课', complete: true, fetchedAt: 3 },
    { name: '预约', complete: true, fetchedAt: 4 },
    { name: 'BB 作业', complete: true, fetchedAt: 5 },
    { name: '本地日历', complete: true, fetchedAt: null }
  ]);
  assert.equal(result.message, undefined);
  assert.deepEqual(
    { total: result.total, offset: result.offset, truncated: result.truncated, nextOffset: result.nextOffset },
    { total: 8, offset: 0, truncated: false, nextOffset: null }
  );
  assert.doesNotMatch(JSON.stringify(result), PRIVATE);
  assert.deepEqual(calls.agenda, [{ from: '2026-12-07', through: '2026-12-08' }]);
});

test('campus_agenda 按标题、地点、课程名筛选关键词，可附未排期任务并分页不重不漏', async () => {
  const entries = [];
  for (let index = 0; index < 30; index += 1) {
    const start = at('2026-12-07', '08:00') + index * MINUTE;
    entries.push(entry(`e${index}`, 'event', `事项 ${index}`, '2026-12-07', start, start + 30 * MINUTE));
  }
  entries.push(entry('lab', 'event', 'Lab Report', '2026-12-07', at('2026-12-07', '12:00'), at('2026-12-07', '13:00'), { location: 'Room A' }));
  const open = [bbRow('bb_1', '数值作业', '数值分析', '2026-12-08', '23:59')];
  const unscheduled = [
    { id: 'u1', kind: 'task', title: '未排期任务', source: '本地日程', done: false },
    { id: 'u2', kind: 'task', title: '已完成的未排期任务', source: '本地日程', done: true },
    { id: 'u3', kind: 'note', title: '未排期笔记', source: '本地日程' }
  ];
  const { query } = makePlanner({ agenda: agendaOf({ from: '2026-12-07', through: '2026-12-08', entries, unscheduled, open }) });
  const range = { from: '2026-12-07', through: '2026-12-08' };
  const titles = async (args) => plain(await query('campus_agenda', args)).items.map((row) => row.title);

  const first = plain(await query('campus_agenda', range));
  assert.equal(first.total, 32);
  assert.equal(first.items.length, 25);
  assert.equal(first.truncated, true);
  assert.equal(first.nextOffset, 25);
  assert.deepEqual(first.items.slice(0, 2).map((row) => row.title), ['事项 0', '事项 1']);

  const second = plain(await query('campus_agenda', { ...range, offset: first.nextOffset }));
  assert.deepEqual(second.items.map((row) => row.title), ['事项 25', '事项 26', '事项 27', '事项 28', '事项 29', 'Lab Report', '数值作业']);
  assert.equal(second.total, 32);
  assert.equal(second.offset, 25);
  assert.equal(second.truncated, false);
  assert.equal(second.nextOffset, null);

  const beyond = plain(await query('campus_agenda', { ...range, offset: 200 }));
  assert.deepEqual(beyond.items, []);
  assert.equal(beyond.total, 32);
  assert.equal(beyond.truncated, false);
  assert.equal(beyond.nextOffset, null);

  assert.deepEqual(await titles({ ...range, keyword: 'lab' }), ['Lab Report']);
  assert.deepEqual(await titles({ ...range, keyword: 'room a' }), ['Lab Report']);
  assert.deepEqual(await titles({ ...range, keyword: '数值' }), ['数值作业']);
  const none = plain(await query('campus_agenda', { ...range, keyword: '不存在的关键词' }));
  assert.deepEqual(none.items, []);
  assert.equal(none.total, 0);
  assert.equal(none.nextOffset, null);

  const withUnscheduled = plain(await query('campus_agenda', { ...range, includeUnscheduled: true, limit: 50 }));
  assert.equal(withUnscheduled.total, 33);
  assert.deepEqual(withUnscheduled.items.at(-1), {
    title: '未排期任务', kind: 'task', source: '本地日程', date: null, status: '待完成'
  });
});

test('campus_agenda 逐项标出未完整或过期的来源，含本地日历被截断与告警', async () => {
  const base = { from: '2026-12-07', through: '2026-12-07', entries: [entry('c1', 'course', '高等数学', '2026-12-07', at('2026-12-07', '08:00'), at('2026-12-07', '09:40'), { source: '学校教务' })] };

  const degraded = makePlanner({
    agenda: agendaOf({
      ...base,
      patch: {
        exams: { complete: false },
        freshness: {
          school: { at: 1, stale: false },
          exams: { at: 2, stale: false },
          youth: { at: 3, stale: true },
          reservations: { at: 4, stale: false },
          assignments: { at: 5, stale: false }
        },
        truncated: true,
        warnings: ['本地日程数据格式无法读取，原文件未修改']
      }
    })
  });
  const result = plain(await degraded.query('campus_agenda', { from: '2026-12-07', through: '2026-12-07' }));
  assert.equal(result.state, 'partial');
  assert.equal(result.complete, false);
  assert.match(result.message, /考试、已报名二课、本地日历未完整核对/);
  assert.deepEqual(result.sources, [
    { name: '课表', complete: true, fetchedAt: 1 },
    { name: '考试', complete: false, fetchedAt: 2 },
    { name: '已报名二课', complete: false, fetchedAt: 3 },
    { name: '预约', complete: true, fetchedAt: 4 },
    { name: 'BB 作业', complete: true, fetchedAt: 5 },
    { name: '本地日历', complete: false, fetchedAt: null }
  ]);
  assert.equal(result.items.length, 1);

  const stale = makePlanner({
    agenda: agendaOf({
      ...base,
      patch: {
        freshness: {
          school: { at: 1, stale: true },
          exams: { at: 2, stale: false },
          youth: { at: 3, stale: false },
          reservations: { at: 4, stale: false },
          assignments: { at: 5, stale: false }
        }
      }
    })
  });
  const staleResult = plain(await stale.query('campus_agenda', { from: '2026-12-07', through: '2026-12-07' }));
  assert.equal(staleResult.state, 'partial');
  assert.equal(staleResult.complete, false);
  assert.match(staleResult.message, /课表未完整核对/);
  assert.deepEqual(staleResult.sources.map((source) => source.complete), [false, true, true, true, true, true]);
});

test('campus_agenda 对格式错误或越界的查询返回 invalid，且不读取任何数据源', async () => {
  const { query, calls } = makePlanner();
  const generic = '请检查查询日期、时间和数量。';
  const cases = [
    ['campus_agenda', { from: '2026-12-07' }, generic],
    ['campus_agenda', { from: '2026-12-07', through: '2026-12-07', includeDemo: true }, generic],
    ['campus_agenda', { from: '2026-12-10', through: '2026-12-01' }, '请选择 1–31 天的日期区间。'],
    ['campus_agenda', { from: '2026-12-01', through: '2027-01-01' }, '请选择 1–31 天的日期区间。'],
    ['campus_agenda', { from: '2026-02-30', through: '2026-03-01' }, '请使用有效的公历日期。'],
    ['campus_agenda', { from: '2026-12-07', through: '2026-12-07', limit: 0 }, generic],
    ['campus_agenda', { from: '2026-12-07', through: '2026-12-07', limit: 51 }, generic],
    ['campus_agenda', { from: '2026-12-07', through: '2026-12-07', offset: -1 }, generic],
    ['campus_agenda', { from: '2026-12-07', through: '2026-12-07', keyword: '' }, generic]
  ];
  for (const [name, args, message] of cases) {
    assert.deepEqual(await query(name, args), { state: 'invalid', message }, `${name} ${JSON.stringify(args)}`);
  }
  assert.deepEqual(calls, { agenda: [] });
});
