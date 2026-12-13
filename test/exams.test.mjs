import assert from 'node:assert/strict';
import test from 'node:test';

import { localMidnight } from '../src/calendar.mjs';
import { createSnapshotCache } from '../src/snapshot-cache.mjs';
import {
  createExams,
  EXAM_SOURCE,
  ExamsError,
  parseExamTable
} from '../src/exams.mjs';

const HEADERS = [
  '课堂号',
  '考试类型',
  '课程名称',
  '日期时间',
  '考场',
  '教学楼',
  '考场所在校区',
  '考试说明'
];

const ROWS = [
  ['PHYS1004C.05', '期中考试', '电磁学C', '2026-11-07 14:30~16:30', '2121', '第二教学楼', '东区', ''],
  ['EE2506A.01', '期末考试', '模拟与数字电路A', '2026-12-20 09:00~2026-12-20 11:00', '3C102', '第三教学楼', '西区', '带计算器']
];

const COURSE_TABLE_PATH = '/for-std/course-table';
const FINAL_COURSE_TABLE_PATH = '/for-std/course-table/semester/202601/print-data/9876543';
const EXAM_INFO_PATH = '/for-std/exam-arrange/info/9876543';
const STUDENT_ID = '9876543';

function examTable(rows = ROWS, headers = HEADERS) {
  const head = headers.map((name) => `<th>${name}</th>`).join('');
  const body = rows.map((cells) => `<tr>${cells.map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('');
  return `<html><body><table class="table" id="exams"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></body></html>`;
}

function response(url, { status = 200, body = '', headers = {} } = {}) {
  return {
    status: () => status,
    url: () => url,
    headers: () => headers,
    text: async () => body,
    dispose: async () => {}
  };
}

function htmlResponse(url, body) {
  return response(url, {
    headers: { 'content-type': 'text/html; charset=utf-8' },
    body
  });
}

function redirect(url, location, status = 302) {
  return response(url, { status, headers: { location } });
}

function fixture({
  table = examTable(),
  courseTable = () => redirect(COURSE_TABLE_PATH, FINAL_COURSE_TABLE_PATH),
  info = () => htmlResponse(EXAM_INFO_PATH, table)
} = {}) {
  return (url) => {
    if (url.pathname === COURSE_TABLE_PATH) return courseTable(url);
    if (url.pathname === FINAL_COURSE_TABLE_PATH) {
      return htmlResponse(url.href, '<html><body>course table</body></html>');
    }
    if (url.pathname === EXAM_INFO_PATH) return info(url);
    return response(url.href, { status: 404, body: 'not found' });
  };
}

function makeExams(handler = fixture(), { withSchoolContext, cache } = {}) {
  const calls = [];
  const context = {
    request: {
      async get(url, options) {
        calls.push({ url: new URL(url), options });
        return handler(new URL(url), options);
      }
    }
  };
  const exams = createExams({
    withSchoolContext: withSchoolContext ?? (async (callback) => callback(context)),
    cache
  });
  return { exams, calls, context };
}

async function expectCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof ExamsError, `expected ExamsError, got ${error?.name}`);
    assert.equal(error.code, code, `expected code ${code}, got ${error.code}`);
    return true;
  });
}

test('createExams requires an owner callback', () => {
  assert.throws(() => createExams(), TypeError);
  assert.throws(() => createExams({}), TypeError);
});

test('read discovers the student id, requests only the fixed exam fragment and emits exact times', async () => {
  const { exams, calls } = makeExams();

  const result = await exams.read({ from: '2026-11-01', through: '2026-11-30' });

  assert.equal(result.state, 'ok');
  assert.equal(result.from, '2026-11-01');
  assert.equal(result.through, '2026-11-30');
  assert.equal(result.timezone, 'Asia/Shanghai');
  assert.equal(result.source, EXAM_SOURCE);
  assert.equal(result.scope, 'current_semester');
  assert.equal(result.count, 1);
  assert.equal(result.totalOnPage, 2);
  assert.equal(result.outsideRange, 1);
  assert.equal(result.complete, true);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.contentIsUntrusted, true);

  const entry = result.entries[0];
  assert.deepEqual(entry, {
    kind: 'exam',
    course: '电磁学C',
    title: '电磁学C',
    lessonCode: 'PHYS1004C.05',
    examType: '期中考试',
    date: '2026-11-07',
    start: localMidnight('2026-11-07') + (14 * 60 + 30) * 60_000,
    end: localMidnight('2026-11-07') + (16 * 60 + 30) * 60_000,
    startTime: '14:30',
    endTime: '16:30',
    room: '2121',
    building: '第二教学楼',
    campus: '东区',
    location: '东区 第二教学楼 2121',
    note: '',
    source: EXAM_SOURCE
  });

  assert.deepEqual(
    calls.map((call) => call.url.pathname),
    [COURSE_TABLE_PATH, FINAL_COURSE_TABLE_PATH, EXAM_INFO_PATH]
  );
  for (const call of calls) {
    assert.equal(call.options.maxRedirects, 0);
    assert.equal(call.options.failOnStatusCode, false);
    assert.ok(call.options.timeout > 0);
  }

  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(STUDENT_ID), false, 'student id leaked');
  assert.equal(serialized.includes(EXAM_INFO_PATH), false, 'private fragment path leaked');
  assert.equal(serialized.includes('course table'), false, 'course-table body leaked');
});

test('read keeps the same-date and full-date end formats and includes interval boundaries', async () => {
  const { exams } = makeExams();

  const first = await exams.read({ from: '2026-11-07', through: '2026-11-07' });
  assert.equal(first.count, 1);
  assert.equal(first.entries[0].startTime, '14:30');
  assert.equal(first.entries[0].endTime, '16:30');

  const second = await exams.read({ from: '2026-12-20', through: '2026-12-20' });
  assert.equal(second.count, 1);
  assert.equal(second.entries[0].startTime, '09:00');
  assert.equal(second.entries[0].endTime, '11:00');
  assert.equal(second.entries[0].date, '2026-12-20');
  assert.equal(second.entries[0].note, '带计算器');
});

test('full-width tilde, en dash and seconds are parsed without changing the actual time', () => {
  const parsed = parseExamTable(
    examTable([
      ['A.01', '期中', '课程甲', '2026-11-07 14:30～16:30', '1', '一教', '东区', ''],
      ['A.02', '期末', '课程乙', '2026-11-08 09:00–2026-11-08 10:05', '2', '二教', '西区', ''],
      ['A.03', '小测', '课程丙', '2026-11-09 08:00:30~09:00:45', '3', '三教', '南区', '']
    ]),
    { from: '2026-11-01', through: '2026-11-30' }
  );

  assert.equal(parsed.entries.length, 3);
  assert.deepEqual(parsed.entries.map((entry) => entry.startTime), ['14:30', '09:00', '08:00']);
  assert.deepEqual(parsed.entries.map((entry) => entry.endTime), ['16:30', '10:05', '09:00']);
  assert.equal(
    parsed.entries[2].start,
    localMidnight('2026-11-09') + (8 * 60 * 60 + 30) * 1000,
    'seconds must survive in the epoch start'
  );
  assert.equal(
    parsed.entries[2].end,
    localMidnight('2026-11-09') + (9 * 60 * 60 + 45) * 1000,
    'seconds must survive in the epoch end'
  );
});

test('unannounced, incomplete and reversed times are never guessed', () => {
  const parsed = parseExamTable(
    examTable([
      ['A.01', '期末', '待定课程', '待定', '', '', '', ''],
      ['A.02', '期末', '缺结束', '2026-11-07 14:30', '', '', '', ''],
      ['A.03', '期末', '倒序', '2026-11-07 16:30~14:30', '', '', '', ''],
      ['A.04', '期末', '无效日期', '2026-02-30 09:00~10:00', '', '', '', ''],
      ['A.06', '期末', '', '2026-11-07 09:00~10:00', '', '', '', ''],
      ['A.05', '期末', '有效', '2026-11-07 09:00~10:00', '', '', '', '']
    ]),
    { from: '2026-11-01', through: '2026-11-30' }
  );

  assert.deepEqual(parsed.entries.map((entry) => entry.course), ['有效']);
  assert.equal(parsed.totalOnPage, 5);
  assert.equal(parsed.unscheduled, 1);
  assert.equal(parsed.incomplete, 3);
  assert.equal(parsed.invalid, 1);
  assert.equal(parsed.complete, false);
  assert.equal(parsed.warnings.length, 3);
  for (const entry of parsed.entries) {
    assert.equal(Number.isFinite(entry.start), true);
    assert.equal(Number.isFinite(entry.end), true);
  }
});

test('the official #exams table is selected by id and mapped by header name, not position', () => {
  const reordered = [
    '课程名称',
    '日期时间',
    '考场',
    '课堂号',
    '考试类型',
    '教学楼',
    '考场所在校区',
    '考试说明'
  ];
  const html = `
    <table id="other"><tr><td>忽略我</td></tr></table>

    ${examTable([
      ['课程甲', '2026-11-07 08:00~09:00', '101', 'A.01', '期中', '一教', '东区', '说明']
    ], reordered)}
  `;

  const parsed = parseExamTable(html, { from: '2026-11-07', through: '2026-11-07' });
  assert.equal(parsed.entries.length, 1);
  assert.equal(parsed.entries[0].course, '课程甲');
  assert.equal(parsed.entries[0].lessonCode, 'A.01');
  assert.equal(parsed.entries[0].examType, '期中');
  assert.equal(parsed.entries[0].room, '101');
  assert.equal(parsed.entries[0].building, '一教');
  assert.equal(parsed.entries[0].campus, '东区');
  assert.equal(parsed.entries[0].note, '说明');
});

test('a line break inside a cell is treated as a space', () => {
  const parsed = parseExamTable(
    examTable([
      ['A.01', '期末', '课程', '2026-11-07<br>14:30~15:30', '101', '一教', '东区', '']
    ]),
    { from: '2026-11-07', through: '2026-11-07' }
  );

  assert.equal(parsed.entries.length, 1);
  assert.equal(parsed.entries[0].startTime, '14:30');
  assert.equal(parsed.entries[0].endTime, '15:30');
});

test('empty exam table is an explicit empty result, not an error', async () => {
  const { exams } = makeExams(fixture({ table: examTable([]) }));

  const result = await exams.read({ from: '2026-11-01', through: '2026-11-30' });

  assert.equal(result.state, 'empty');
  assert.equal(result.count, 0);
  assert.equal(result.totalOnPage, 0);
  assert.equal(result.complete, true);
  assert.deepEqual(result.entries, []);
});

test('an unchanged old cache is not invented when the table or headers disappear', async () => {
  const noTable = makeExams(fixture({ table: '<html><body>changed</body></html>' })).exams;
  await expectCode(noTable.read({ from: '2026-11-01', through: '2026-11-30' }), 'incompatible');

  const missingHeader = makeExams(fixture({
    table: examTable(ROWS, HEADERS.filter((name) => name !== '日期时间'))
  })).exams;
  await expectCode(
    missingHeader.read({ from: '2026-11-01', through: '2026-11-30' }),
    'incompatible'
  );

  const missingRoom = makeExams(fixture({
    table: examTable(ROWS, HEADERS.filter((name) => name !== '考场'))
  })).exams;
  await expectCode(
    missingRoom.read({ from: '2026-11-01', through: '2026-11-30' }),
    'incompatible'
  );
});

test('input intervals are validated before any network request', async () => {
  const { exams, calls } = makeExams();

  for (const input of [
    undefined,
    null,
    {},
    { from: '2026-11-01' },
    { from: '2026-11-01', through: '2026-11-31' },
    { from: '2026-11-30', through: '2026-11-01' },
    { from: '2026-01-01', through: '2027-01-03' }
  ]) {
    await expectCode(exams.read(input), 'invalid_input');
  }
  assert.equal(calls.length, 0);
});

test('owner and transport failures keep distinct codes without leaking details', async () => {
  const notConnected = createExams({
    withSchoolContext: async () => {
      const error = new Error(`private ${STUDENT_ID} `);
      error.code = 'SCHOOL_NOT_CONNECTED';
      throw error;
    }
  });
  await expectCode(notConnected.read({ from: '2026-11-01', through: '2026-11-30' }), 'not_connected');

  const noContext = createExams({ withSchoolContext: async (callback) => callback({}) });
  await expectCode(noContext.read({ from: '2026-11-01', through: '2026-11-30' }), 'context');

  const neverCalled = createExams({ withSchoolContext: async () => {} });
  await expectCode(neverCalled.read({ from: '2026-11-01', through: '2026-11-30' }), 'unavailable');

  const network = makeExams(() => {
    throw new Error(`socket failed at https://jw.ustc.edu.cn/?token=${STUDENT_ID}`);
  }).exams;
  await assert.rejects(network.read({ from: '2026-11-01', through: '2026-11-30' }), (error) => {
    assert.ok(error instanceof ExamsError);
    assert.equal(error.code, 'network');
    assert.equal(error.message.includes(STUDENT_ID), false);
    assert.equal(error.message.includes('token'), false);
    return true;
  });
});

test('login, permission and server failures are classified', async () => {
  const loginRedirect = makeExams(fixture({
    courseTable: (url) => redirect(url.href, '/login?refer=https%3A%2F%2Fjw.ustc.edu.cn%2Ffor-std%2Fexam-arrange')
  })).exams;
  await expectCode(loginRedirect.read({ from: '2026-11-01', through: '2026-11-30' }), 'authentication_required');

  const loginHtml = makeExams(fixture({
    info: (url) => htmlResponse(url.href, '<html><body><input type="password"></body></html>')
  })).exams;
  await expectCode(loginHtml.read({ from: '2026-11-01', through: '2026-11-30' }), 'authentication_required');

  const unauthorized = makeExams(() => response('https://jw.ustc.edu.cn/', { status: 401 })).exams;
  await expectCode(unauthorized.read({ from: '2026-11-01', through: '2026-11-30' }), 'authentication_required');

  const forbidden = makeExams(() => response('https://jw.ustc.edu.cn/', { status: 403 })).exams;
  await expectCode(forbidden.read({ from: '2026-11-01', through: '2026-11-30' }), 'access_denied');

  const server = makeExams(() => response('https://jw.ustc.edu.cn/', { status: 503 })).exams;
  await expectCode(server.read({ from: '2026-11-01', through: '2026-11-30' }), 'upstream_error');
});

test('redirects, content type, size and missing student id are rejected', async () => {
  const foreign = makeExams(fixture({
    courseTable: (url) => redirect(url.href, 'https://evil.example/for-std/course-table')
  })).exams;
  await expectCode(foreign.read({ from: '2026-11-01', through: '2026-11-30' }), 'incompatible');

  const unexpected = makeExams(fixture({
    courseTable: (url) => redirect(url.href, '/for-std/grade/sheet')
  })).exams;
  await expectCode(unexpected.read({ from: '2026-11-01', through: '2026-11-30' }), 'incompatible');

  const noStudent = makeExams(fixture({
    courseTable: (url) => htmlResponse(url.href, '<html><body>course table</body></html>')
  })).exams;
  await expectCode(noStudent.read({ from: '2026-11-01', through: '2026-11-30' }), 'incompatible');

  const json = makeExams(fixture({
    info: (url) => response(url.href, {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: '{}'
    })
  })).exams;
  await expectCode(json.read({ from: '2026-11-01', through: '2026-11-30' }), 'incompatible');

  const tooLarge = makeExams(fixture({
    info: (url) => response(url.href, {
      status: 200,
      headers: {
        'content-type': 'text/html',
        'content-length': String(6 * 1024 * 1024)
      },
      body: examTable()
    })
  })).exams;
  await expectCode(tooLarge.read({ from: '2026-11-01', through: '2026-11-30' }), 'too_large');
});

test('an explicit force re-reads the exam page instead of the fresh two-hour snapshot', async () => {
  let now = Date.parse('2026-12-01T00:00:00+08:00');
  const cache = createSnapshotCache(null, { now: () => now });
  let table = examTable();
  const { exams, calls } = makeExams(
    fixture({ info: (url) => htmlResponse(url.href, table) }),
    { cache }
  );
  const range = { from: '2026-11-01', through: '2026-12-31' };

  const first = await exams.read(range);
  assert.equal(first.count, 2);
  const afterFirst = calls.length;
  assert.equal(afterFirst, 3);

  now += 60 * 60_000;
  table = examTable([
    ...ROWS,
    ['NEW.01', '期末考试', '新增课程', '2026-12-25 09:00~11:00', '101', '第一教学楼', '东区', '']
  ]);
  const cached = await exams.read(range);
  assert.equal(calls.length, afterFirst, 'a fresh snapshot is served without a request');
  assert.equal(cached.count, 2);

  const forced = await exams.read({ ...range, force: true });
  assert.ok(calls.length > afterFirst, 'force must go back to the exam page');
  assert.equal(forced.count, 3);
  assert.ok(forced.entries.some((entry) => entry.course === '新增课程'));
});

