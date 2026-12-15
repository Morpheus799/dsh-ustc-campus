import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  createSchool,
  SCHOOL_CAS_LOGIN_URL,
  SCHOOL_LOGIN_URL,
  SCHOOL_PROFILE_DIR,
  SCHOOL_STATUS_FILE
} from '../src/school.mjs';
import { SCHOOL_SOURCE } from '../src/school-url.mjs';
import { createSnapshotCache } from '../src/snapshot-cache.mjs';
import { SCHOOL_BROWSERS_DIR } from '../src/school-browser.mjs';

const INFO_URL = 'https://jw.ustc.edu.cn/for-std/course-table/info/123456';
const PASSPORT_URL = 'https://passport.ustc.edu.cn/login?service=https%3A%2F%2Fjw.ustc.edu.cn';
const DATA_PREFIX = 'https://jw.ustc.edu.cn/for-std/course-table/get-data?';
const PRINT_PREFIX = 'https://jw.ustc.edu.cn/for-std/course-table/semester/';

const DATA_URL = `${DATA_PREFIX}bizTypeId=7&semesterId=42&dataId=123456`;
const PRINT_URL = `${PRINT_PREFIX}42/print-data/123456?weekIndex=`;

const CONTEXT_HTML = `<!doctype html><html><body>
<select id="allSemesters">
  <option value="42" selected>2026 秋</option>
  <option value="41">2026 春</option>
</select>
<script>window.config = { bizTypeId: 7 };</script>
</body></html>`;

const LESSONS = {
  lessons: [
    { id: 1001, code: 'CS1001', course: { code: 'CS1001', nameZh: '秘密课程甲' } },
    { id: 1001, code: 'CS1001', course: { code: 'CS1001', nameZh: '秘密课程甲' } },
    { id: 1002, code: 'CS1002', course: { code: 'CS1002', nameZh: '秘密课程乙' } }
  ],
  weekIndices: [1, 2]
};
const ACTIVITIES = {
  studentTableVm: {
    activities: [
      { courseName: '秘密课程甲', room: '神秘教室', weekday: 5 },
      { courseName: '秘密课程乙', room: '另一间教室', weekday: 3 }
    ]
  }
};

const WEEK_DATES = {
  1: { 1: '2026-09-07', 2: '2026-09-08', 3: '2026-09-09', 4: '2026-09-10', 5: '2026-09-11', 6: '2026-09-12', 7: '2026-09-06' },
  2: { 1: '2026-09-14', 2: '2026-09-15', 3: '2026-09-16', 4: '2026-09-17', 5: '2026-09-18', 6: '2026-09-19', 7: '2026-09-13' }
};
const DATED_LESSONS = {
  lessons: LESSONS.lessons,
  weekIndices: [1, 2],
  oddWeekIndex2dayOfWeek2Date: WEEK_DATES
};
const DATED_ACTIVITIES = {
  studentTableVm: {
    activities: [
      {
        lessonId: 1001, courseCode: 'CS1001', courseName: '秘密课程甲', room: '神秘教室',
        building: '教学楼', campus: '西区', weekday: 5, weeksArray: [1, 2],
        startDate: '14:00', endDate: '15:30', startUnit: 5, endUnit: 6
      },
      {
        lessonId: 1002, courseCode: 'CS1002', courseName: '秘密课程乙', room: '另一间教室',
        building: '实验楼', campus: '东区', weekday: 3, weeksArray: [2],
        startDate: '10:00', endDate: '11:40', startUnit: 3, endUnit: 4
      },
      {
        lessonId: 1003, courseCode: 'CS1003', courseName: '周日课程', room: '周日教室',
        weekday: 7, weeksArray: [2], startDate: '09:00', endDate: '10:00'
      },
      {
        lessonId: 1004, courseCode: 'CS1004', courseName: '自定义日期', room: '自定义教室',
        weekday: 1, weeksArray: [2], selfDefineDate: true
      }
    ]
  }
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, message = 'condition not met', timeout = 2000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) assert.fail(message);
    await sleep(5);
  }
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-school-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function response(url, body, status = 200, headers = {}) {
  return {
    status,
    url: () => url,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    headers: () => headers
  };
}

function redirect(location, status = 302) {
  return response(location, '', status, { location });
}

function fakePage({ start = SCHOOL_LOGIN_URL, gotoUrl = PASSPORT_URL, gotoError = null } = {}) {
  let url = start;
  let closed = false;
  return {
    gotos: [],
    async goto(target) {
      this.gotos.push(target);
      if (gotoError) throw gotoError;
      url = gotoUrl;
    },
    url: () => url,
    isClosed: () => closed,
    advance(next) { url = next; },
    close() { closed = true; },
    get closed() { return closed; }
  };
}

function fakeContext({ page = fakePage(), request = null, closeLog = [] } = {}) {
  let closed = false;
  return {
    page,
    request: request ?? { get: async () => { throw new Error('unexpected request'); } },
    pages: () => [page],
    async close() {
      if (closed) return;
      closed = true;
      closeLog.push('closed');
      page.close();
    },
    get closed() { return closed; }
  };
}

function mockRequest({ contextHtml = CONTEXT_HTML, contextUrl = INFO_URL, data = LESSONS, dataUrl, print = ACTIVITIES, printUrl, fail = null, calls = [] } = {}) {
  return {
    async get(url) {
      calls.push(url);
      if (fail) throw fail;
      if (url === SCHOOL_SOURCE) return response(contextUrl, contextHtml);
      if (url.startsWith(DATA_PREFIX)) return response(dataUrl ?? url, data);
      if (url.startsWith(PRINT_PREFIX)) return response(printUrl ?? url, print);
      throw new Error(`unexpected URL ${url}`);
    }
  };
}
function routedRequest(routes, { calls = [], optionsLog = [] } = {}) {
  return {
    async get(url, options) {
      calls.push(url);
      optionsLog.push(options);
      const route = routes[url];
      if (route === undefined) throw new Error(`unexpected URL ${url}`);
      const value = typeof route === 'function' ? await route(url, options) : route;
      if (value instanceof Error) throw value;
      return value;
    }
  };
}

function writeConnectedStatus(dir, count = 2) {
  writeFileSync(join(dir, SCHOOL_STATUS_FILE), JSON.stringify({
    version: 1, state: 'connected', count, scheduleAvailable: true,
    checkedAt: Date.now(), connectedAt: Date.now(), reason: null
  }));
}

function makeLauncher(plan = {}) {
  const launches = [];
  const contexts = [];
  const launcher = async (profileDir, options) => {
    launches.push({ profileDir, options });
    if (plan.error) throw plan.error;
    const context = plan.context ? plan.context(contexts.length) : fakeContext();
    contexts.push(context);
    return context;
  };
  launcher.launches = launches;
  launcher.contexts = contexts;
  return launcher;
}

function summaryLeakCheck(summary) {
  const text = JSON.stringify(summary);
  for (const secret of ['秘密课程', '神秘教室', '123456', 'CS1001', 'CS1002', '2026 秋', '秘密']) {
    assert.ok(!text.includes(secret), `summary leaked ${secret}`);
  }
  assert.ok(!('lessons' in summary));
  assert.ok(!('activities' in summary));
}

test('fresh status is signed_out and performs no browser or campus request', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher();
  const school = createSchool({ dir, launcher });

  const status = await school.status();
  assert.equal(status.state, 'signed_out');
  assert.equal(status.connected, false);
  assert.equal(status.authenticated, false);
  assert.equal(status.count, null);
  assert.equal(status.source, SCHOOL_SOURCE);
  assert.match(status.message, /尚未登录/);
  assert.equal(launcher.launches.length, 0);
  await school.close();
});

test('login opens the official page and returns pending without waiting for authentication', async (t) => {
  const dir = tempDir(t);
  const page = fakePage();
  const launcher = makeLauncher({ context: () => fakeContext({ page, request: mockRequest() }) });
  const school = createSchool({ dir, launcher, pollIntervalMs: 5, loginTimeoutMs: 200 });

  const pending = await school.login({manual:true});
  assert.equal(pending.state, 'pending');
  assert.equal(pending.connected, false);
  assert.equal(pending.count, null);
  assert.equal(page.gotos[0], SCHOOL_LOGIN_URL);
  assert.equal(launcher.launches[0].options.headless, false);
  assert.equal(launcher.launches[0].options.timeout, 20_000);
  assert.ok(launcher.launches[0].options.args.includes('--disable-session-crashed-bubble'));
  assert.ok(launcher.launches[0].options.args.includes('--hide-crash-restore-bubble'));
  assert.ok(launcher.launches[0].profileDir.startsWith(dir));
  assert.ok(launcher.launches[0].profileDir.includes(SCHOOL_PROFILE_DIR));

  const status = await school.status();
  assert.equal(status.state, 'pending');

  await school.close();
  assert.equal(launcher.contexts[0].closed, true);
  assert.equal((await school.status()).state, 'unavailable');
});

test('manual login closes the window and transfers only school cookies to headless summaries', async (t) => {
  const dir = tempDir(t);
  const calls = [];
  const page = fakePage();
  const launcher = makeLauncher({
    context: index => fakeContext({ ...(index === 0 ? { page } : {}), request: mockRequest({ calls }) })
  });
  const schoolCookie = { name: 'school', value: 'session', domain: '.ustc.edu.cn', path: '/' };
  const imported = [];
  const launch = async (...args) => {
    if (launcher.contexts.length) assert.equal(launcher.contexts[0].closed, true);
    const ctx = await launcher(...args);
    ctx.cookies = () => [schoolCookie, { ...schoolCookie, domain: 'foreign.example' }];
    ctx.addCookies = cookies => imported.push(...cookies);
    return ctx;
  };
  const school = createSchool({ dir, launcher: launch, pollIntervalMs: 5, loginTimeoutMs: 1000 });

  assert.equal((await school.login({manual:true})).state, 'pending');
  page.advance(INFO_URL);

  await waitFor(async () => (await school.status()).state === 'connected', 'login did not connect');
  const status = await school.status();
  assert.equal(status.connected, true);
  assert.equal(status.authenticated, true);
  assert.equal(status.count, 2);
  assert.equal(status.scheduleAvailable, true);
  assert.equal(status.source, SCHOOL_SOURCE);
  assert.equal(Number.isInteger(status.count), true);

  assert.deepEqual(imported, [schoolCookie]);
  assert.deepEqual(launcher.launches.map(entry => entry.options.headless), [false, true]);
  assert.equal(launcher.contexts[1].closed, false);
  assert.deepEqual(calls, [
    SCHOOL_SOURCE,
    `${DATA_PREFIX}bizTypeId=7&semesterId=42&dataId=123456`,
    `${PRINT_PREFIX}42/print-data/123456?weekIndex=`
  ]);
  const liveSummary = await school.summary();
  assert.equal(liveSummary.state, 'connected');
  assert.equal(liveSummary.count, 2);
  assert.equal(liveSummary.scheduleAvailable, true);
  assert.equal(launcher.launches.length, 2, 'live summary must reuse the headless browser');
  assert.equal(calls.length, 6, 'live summary must use the retained cookie jar');
  summaryLeakCheck(liveSummary);
  summaryLeakCheck(status);
  await school.close();
  assert.equal(launcher.contexts[1].closed, true, 'close must release the retained headless browser');
});

test('summary verifies read-only fixed paths and returns only derived counts', async (t) => {
  const dir = tempDir(t);
  const calls = [];
  const launcher = makeLauncher({
    context: () => fakeContext({ request: mockRequest({ calls }) })
  });
  const school = createSchool({ dir, launcher, requestTimeoutMs: 500 });

  const summary = await school.summary();
  assert.equal(summary.state, 'connected');
  assert.equal(summary.connected, true);
  assert.equal(summary.authenticated, true);
  assert.equal(summary.count, 2);
  assert.equal(summary.scheduleAvailable, true);
  assert.equal(summary.source, SCHOOL_SOURCE);
  assert.equal(launcher.launches.length, 1);
  assert.equal(launcher.launches[0].options.headless, true);
  assert.deepEqual(calls, [
    SCHOOL_SOURCE,
    `${DATA_PREFIX}bizTypeId=7&semesterId=42&dataId=123456`,
    `${PRINT_PREFIX}42/print-data/123456?weekIndex=`
  ]);
  summaryLeakCheck(summary);

  const stored = readFileSync(join(dir, SCHOOL_STATUS_FILE), 'utf8');
  assert.ok(!stored.includes('秘密'));
  assert.ok(!stored.includes('123456'));
  assert.ok(stored.includes('"count":2'));

  const before = launcher.launches.length;
  assert.equal((await school.status()).state, 'connected');
  assert.equal(launcher.launches.length, before, 'status must not launch a browser');
  await school.close();
});

test('a restored official session serves dependent operations without opening another browser', async t => {
  const dir = tempDir(t);
  mkdirSync(join(dir, SCHOOL_PROFILE_DIR), { recursive:true });
  writeConnectedStatus(dir);
  const launcher = makeLauncher({context:()=>fakeContext({request:mockRequest()})});
  const school = createSchool({dir,launcher});
  t.after(()=>school.close());
  const contexts = await Promise.all([school.withSchoolContext(ctx=>ctx),school.withSchoolContext(ctx=>ctx)]);
  assert.equal(contexts[0], contexts[1]);
  assert.equal(launcher.launches.length, 1);
  assert.equal(contexts[0].closed, false);
});

test('summary reports expired when a previous session now lands on the identity provider', async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, SCHOOL_STATUS_FILE), JSON.stringify({
    version: 1, state: 'connected', count: 4, scheduleAvailable: true,
    checkedAt: Date.now(), connectedAt: Date.now(), reason: null
  }));
  const launcher = makeLauncher({
    context: () => fakeContext({
      request: mockRequest({ contextUrl: PASSPORT_URL, contextHtml: '<html>统一身份认证</html>' })
    })
  });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'expired');
  assert.equal(summary.connected, false);
  assert.equal(summary.authenticated, false);
  assert.equal(summary.count, null);
  assert.match(summary.message, /过期/);
  assert.equal((await school.status()).state, 'expired');
  await school.close();
});

test('summary reports signed_out on a fresh profile with no session', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher({
    context: () => fakeContext({
      request: mockRequest({ contextUrl: PASSPORT_URL, contextHtml: '<html>登录</html>' })
    })
  });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'signed_out');
  assert.equal(summary.authenticated, false);
  assert.equal(summary.count, null);
  await school.close();
});

test('network failure is distinct from signed out and expired', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher({
    context: () => fakeContext({ request: mockRequest({ fail: new Error('offline') }) })
  });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'unavailable');
  assert.equal(summary.reason, 'network');
  assert.equal(summary.connected, false);
  assert.equal(summary.count, null);
  assert.match(summary.message, /网络/);
  assert.equal((await school.status()).reason, 'network');
  await school.close();
});

test('unexpected or lookalike redirect targets are rejected before reading', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher({
    context: () => fakeContext({
      request: mockRequest({ contextUrl: 'https://jw.ustc.edu.cn.evil.example/for-std/course-table/info/1' })
    })
  });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'unavailable');
  assert.equal(summary.reason, 'origin');
  assert.equal(summary.authenticated, false);
  await school.close();
});

test('changed upstream markup becomes unavailable, not a fake empty timetable', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher({
    context: () => fakeContext({
      request: mockRequest({ contextHtml: '<html><body>new layout</body></html>' })
    })
  });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'unavailable');
  assert.equal(summary.reason, 'incompatible');
  assert.equal(summary.count, null);
  await school.close();
});

test('changed course data becomes unavailable instead of a false count', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher({
    context: () => fakeContext({ request: mockRequest({ data: { lessons: null } }) })
  });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'unavailable');
  assert.equal(summary.reason, 'incompatible');
  assert.equal(summary.count, null);
  await school.close();
});

test('schedule unavailability does not hide a verified course count', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher({
    context: () => fakeContext({ request: mockRequest({ print: { studentTableVm: {} } }) })
  });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'connected');
  assert.equal(summary.count, 2);
  assert.equal(summary.scheduleAvailable, false);
  await school.close();
});

test('zero selected courses is a valid connected count', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher({
    context: () => fakeContext({ request: mockRequest({ data: { lessons: [] } }) })
  });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'connected');
  assert.equal(summary.connected, true);
  assert.equal(summary.count, 0);
  assert.equal(Number.isInteger(summary.count), true);
  await school.close();
});

test('missing browser or launch failure is unavailable with a display message', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher({ error: new Error('no chrome or edge') });
  const school = createSchool({ dir, launcher });

  const result = await school.login({manual:true});
  assert.equal(result.state, 'unavailable');
  assert.equal(result.reason, 'browser_missing');
  assert.equal(result.fault, undefined);
  assert.match(result.message, /Chromium 内核浏览器/);
  assert.equal(result.count, null);
  assert.equal((await school.status()).state, 'unavailable');
  await school.close();
});

test('login navigation failure is unavailable rather than pending', async (t) => {
  const dir = tempDir(t);
  const page = fakePage({ gotoError: new Error('offline') });
  const launcher = makeLauncher({ context: () => fakeContext({ page, request: mockRequest() }) });
  const school = createSchool({ dir, launcher });

  const result = await school.login({manual:true});
  assert.equal(result.state, 'unavailable');
  assert.equal(result.reason, 'network');
  assert.equal(launcher.contexts[0].closed, true);
  await school.close();
});

test('login refuses to continue after a non-official redirect', async (t) => {
  const dir = tempDir(t);
  const page = fakePage({ gotoUrl: 'https://evilustc.edu.cn/login' });
  const launcher = makeLauncher({ context: () => fakeContext({ page, request: mockRequest() }) });
  const school = createSchool({ dir, launcher });

  const result = await school.login({manual:true});
  assert.equal(result.state, 'unavailable');
  assert.equal(result.reason, 'origin');
  assert.equal(launcher.contexts[0].closed, true);
  await school.close();
});

test('login timeout settles as signed_out and releases the isolated browser', async (t) => {
  const dir = tempDir(t);
  const page = fakePage();
  const launcher = makeLauncher({ context: () => fakeContext({ page, request: mockRequest() }) });
  const school = createSchool({ dir, launcher, pollIntervalMs: 5, loginTimeoutMs: 60 });

  assert.equal((await school.login({manual:true})).state, 'pending');
  await waitFor(async () => {
    const status = await school.status();
    return status.state !== 'pending';
  }, 'login timeout did not settle');
  const status = await school.status();
  assert.equal(status.state, 'signed_out');
  assert.equal(status.reason, 'timeout');
  assert.equal(status.count, null);
  await waitFor(() => launcher.contexts[0].closed, 'timeout browser was not closed');
  await school.close();
});

test('close cancels a pending login and its browser context', async (t) => {
  const dir = tempDir(t);
  const page = fakePage();
  const launcher = makeLauncher({ context: () => fakeContext({ page, request: mockRequest() }) });
  const school = createSchool({ dir, launcher, pollIntervalMs: 5, loginTimeoutMs: 1000 });

  await school.login({manual:true});
  await school.close();
  assert.equal(launcher.contexts[0].closed, true);
  assert.equal((await school.status()).state, 'unavailable');
  assert.equal((await school.summary()).state, 'unavailable');
  assert.equal((await school.login()).state, 'unavailable');
});

test('status persists across instances and never invokes the launcher', async (t) => {
  const dir = tempDir(t);
  const page = fakePage();
  const launcher = makeLauncher({ context: () => fakeContext({ page, request: mockRequest() }) });
  const school = createSchool({ dir, launcher, pollIntervalMs: 5 });

  await school.login({manual:true});
  page.advance(INFO_URL);
  await waitFor(async () => (await school.status()).state === 'connected', 'did not connect');
  await school.close();

  const offlineLauncher = makeLauncher({ error: new Error('must not launch') });
  const restored = createSchool({ dir, launcher: offlineLauncher });
  const status = await restored.status();
  assert.equal(status.state, 'connected');
  assert.equal(status.count, 2);
  assert.equal(offlineLauncher.launches.length, 0);
  await restored.close();
});

test('deleting the isolated profile downgrades cached connected status locally', async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, SCHOOL_STATUS_FILE), JSON.stringify({
    version: 1, state: 'connected', count: 3, scheduleAvailable: true,
    checkedAt: Date.now(), connectedAt: Date.now(), reason: null
  }));
  const launcher = makeLauncher();
  const school = createSchool({ dir, launcher });

  const status = await school.status();
  assert.equal(status.state, 'expired');
  assert.equal(status.reason, 'profile_missing');
  assert.equal(status.count, null);
  assert.equal(launcher.launches.length, 0);
  await school.close();
});

test('corrupt local status is unknown rather than a fabricated connection', async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, SCHOOL_STATUS_FILE), '{not json');
  mkdirSync(join(dir, SCHOOL_PROFILE_DIR), { recursive: true });
  const launcher = makeLauncher();
  const school = createSchool({ dir, launcher });

  const status = await school.status();
  assert.equal(status.state, 'unknown');
  assert.equal(status.count, null);
  assert.equal(existsSync(join(dir, SCHOOL_PROFILE_DIR)), true);
  await school.close();
});

test('source redirect to the identity provider expires without requesting it', async (t) => {
  const dir = tempDir(t);
  writeConnectedStatus(dir);
  const calls = [];
  const request = routedRequest({ [SCHOOL_SOURCE]: redirect(PASSPORT_URL) }, { calls });
  const launcher = makeLauncher({ context: () => fakeContext({ request }) });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'expired');
  assert.equal(summary.authenticated, false);
  assert.equal(summary.count, null);
  assert.deepEqual(calls, [SCHOOL_SOURCE], 'must not follow the identity-provider hop');
  await school.close();
});

test('same-host login redirect is signed_out, not unavailable', async (t) => {
  const dir = tempDir(t);
  const calls = [];
  const request = routedRequest({
    [SCHOOL_SOURCE]: redirect('https://jw.ustc.edu.cn/home')
  }, { calls });
  const launcher = makeLauncher({ context: () => fakeContext({ request }) });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'signed_out');
  assert.equal(summary.authenticated, false);
  assert.equal(summary.reason, null);
  assert.deepEqual(calls, [SCHOOL_SOURCE]);
  await school.close();
});

test('same-host login page markup is signed_out, not unavailable', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher({
    context: () => fakeContext({
      request: mockRequest({ contextHtml: '<form><input type="password" name="password"></form>' })
    })
  });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'signed_out');
  assert.equal(summary.authenticated, false);
  assert.equal(summary.reason, null);
  await school.close();
});

test('a redirect from the course-data read to login expires immediately', async (t) => {
  const dir = tempDir(t);
  writeConnectedStatus(dir);
  const calls = [];
  const request = routedRequest({
    [SCHOOL_SOURCE]: response(INFO_URL, CONTEXT_HTML),
    [DATA_URL]: redirect('https://jw.ustc.edu.cn/home')
  }, { calls });
  const launcher = makeLauncher({ context: () => fakeContext({ request }) });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'expired');
  assert.equal(summary.authenticated, false);
  assert.deepEqual(calls, [SCHOOL_SOURCE, DATA_URL], 'must not read timetable after expiry');
  await school.close();
});

test('redirect chains on fixed jw paths are followed with maxRedirects disabled', async (t) => {
  const dir = tempDir(t);
  const calls = [];
  const optionsLog = [];
  const request = routedRequest({
    [SCHOOL_SOURCE]: redirect(INFO_URL),
    [INFO_URL]: response(INFO_URL, CONTEXT_HTML),
    [DATA_URL]: response(DATA_URL, LESSONS),
    [PRINT_URL]: response(PRINT_URL, ACTIVITIES)
  }, { calls, optionsLog });
  const launcher = makeLauncher({ context: () => fakeContext({ request }) });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'connected');
  assert.equal(summary.count, 2);
  assert.deepEqual(calls, [SCHOOL_SOURCE, INFO_URL, DATA_URL, PRINT_URL]);
  assert.equal(optionsLog.length, 4);
  assert.ok(optionsLog.every((options) => options.maxRedirects === 0));
  await school.close();
});

test('a non-official intermediate hop is rejected before it is requested', async (t) => {
  const dir = tempDir(t);
  const calls = [];
  const request = routedRequest({
    [SCHOOL_SOURCE]: redirect('https://evilustc.edu.cn/login')
  }, { calls });
  const launcher = makeLauncher({ context: () => fakeContext({ request }) });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'unavailable');
  assert.equal(summary.reason, 'origin');
  assert.deepEqual(calls, [SCHOOL_SOURCE]);
  await school.close();
});

test('a redirect to another jw path is not read', async (t) => {
  const dir = tempDir(t);
  const calls = [];
  const request = routedRequest({
    [SCHOOL_SOURCE]: redirect('https://jw.ustc.edu.cn/for-std/grade/sheet')
  }, { calls });
  const launcher = makeLauncher({ context: () => fakeContext({ request }) });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'unavailable');
  assert.equal(summary.reason, 'incompatible');
  assert.deepEqual(calls, [SCHOOL_SOURCE], 'only fixed read paths may be requested');
  await school.close();
});

test('wrapped response objects with status() and method headers are supported', async (t) => {
  const dir = tempDir(t);
  const wrapped = (url, body) => ({
    status: () => 200,
    url: () => url,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    headers: () => ({})
  });
  const request = routedRequest({
    [SCHOOL_SOURCE]: wrapped(INFO_URL, CONTEXT_HTML),
    [DATA_URL]: wrapped(DATA_URL, LESSONS),
    [PRINT_URL]: wrapped(PRINT_URL, ACTIVITIES)
  });
  const launcher = makeLauncher({ context: () => fakeContext({ request }) });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'connected');
  assert.equal(summary.count, 2);
  await school.close();
});

test('simultaneous login calls share a single browser initialization', async (t) => {
  const dir = tempDir(t);
  const page = fakePage();
  const launches = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const launcher = async (profileDir, options) => {
    launches.push({ profileDir, options });
    await gate;
    return fakeContext({ page, request: mockRequest() });
  };
  const school = createSchool({ dir, launcher, pollIntervalMs: 5, loginTimeoutMs: 500 });

  const first = school.login({manual:true});
  const second = school.login({manual:true});
  await waitFor(() => launches.length === 1);
  assert.equal(launches.length, 1);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.state, 'pending');
  assert.equal(b.state, 'pending');
  assert.equal(launches.length, 1);
  assert.equal((await school.status()).state, 'pending');
  await school.close();
});

test('the real signed-out 302 to jw /login is reported as signed_out', async (t) => {
  const dir = tempDir(t);
  const calls = [];
  let textReads = 0;
  let disposals = 0;
  const signedOut = {
    status: () => 302,
    url: () => SCHOOL_SOURCE,
    headers: () => ({ location: '/login?refer=https://jw.ustc.edu.cn/for-std/course-table' }),
    text: async () => {
      textReads += 1;
      return 'credential page';
    },
    dispose: async () => {
      disposals += 1;
    }
  };
  const request = routedRequest({ [SCHOOL_SOURCE]: signedOut }, { calls });
  const launcher = makeLauncher({ context: () => fakeContext({ request }) });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'signed_out');
  assert.equal(summary.authenticated, false);
  assert.equal(summary.reason, null);
  assert.deepEqual(calls, [SCHOOL_SOURCE], 'must not fetch the credential page');
  assert.equal(textReads, 0, 'must not capture the login page body');
  assert.equal(disposals, 1);
  await school.close();
});

test('close disposes the browser context while initial navigation is pending', async (t) => {
  const dir = tempDir(t);
  let gotoStarted = false;
  let releaseGoto;
  const gate = new Promise((resolve) => { releaseGoto = resolve; });
  const page = {
    async goto() {
      gotoStarted = true;
      await gate;
    },
    url: () => PASSPORT_URL,
    isClosed: () => false,
    close() {}
  };
  const context = fakeContext({ page, request: mockRequest() });
  const launcher = makeLauncher({ context: () => context });
  const school = createSchool({ dir, launcher });

  const pending = school.login({manual:true});
  await waitFor(() => gotoStarted, 'navigation did not start');
  await school.close();
  assert.equal(context.closed, true, 'close must dispose the initializing context');
  releaseGoto();
  const result = await pending;
  assert.equal(result.state, 'unavailable');
  assert.equal(result.reason, 'closed');
});

test('a network failure while reading course data is reported as network', async (t) => {
  const dir = tempDir(t);
  const dataFailure = {
    status: () => 200,
    url: () => DATA_URL,
    headers: () => ({}),
    text: async () => { throw new Error('connection reset'); }
  };
  const request = routedRequest({
    [SCHOOL_SOURCE]: response(INFO_URL, CONTEXT_HTML),
    [DATA_URL]: dataFailure
  });
  const launcher = makeLauncher({ context: () => fakeContext({ request }) });
  const school = createSchool({ dir, launcher });

  const summary = await school.summary();
  assert.equal(summary.state, 'unavailable');
  assert.equal(summary.reason, 'network');
  assert.equal(summary.count, null);
  await school.close();
});

test('agenda reuses the authenticated browser and serializes with summary', async (t) => {
  const dir = tempDir(t);
  const calls = [];
  const base = mockRequest({ calls, data: DATED_LESSONS, print: DATED_ACTIVITIES });
  let gate = null;
  const page = fakePage();
  const context = fakeContext({
    page,
    request: {
      async get(url, options) {
        if (gate?.pending) {
          gate.pending = false;
          gate.entered += 1;
          await gate.wait;
        }
        return base.get(url, options);
      }
    }
  });
  context.cookies = () => assert.fail('cookies must never be read or exported');
  context.storageState = () => assert.fail('storage state must never be exported');
  const launcher = makeLauncher({ context: () => context });
  const school = createSchool({ dir, launcher, pollIntervalMs: 5, loginTimeoutMs: 1000 });

  await school.summary();
  calls.length = 0;

  let release;
  const wait = new Promise((resolve) => { release = resolve; });
  gate = { pending: true, entered: 0, wait };
  const agendaPromise = school.agenda({ from: '2026-09-14', through: '2026-09-20' });
  await waitFor(() => gate.entered === 1, 'agenda did not start');
  const summaryPromise = school.summary();
  await sleep(10);
  assert.equal(gate.entered, 1, 'summary must wait for the agenda read to finish');
  assert.equal(launcher.launches.length, 1);
  release();

  const [agenda, summary] = await Promise.all([agendaPromise, summaryPromise]);
  assert.equal(summary.state, 'connected');
  assert.equal(summary.count, 2);
  assert.equal(agenda.state, 'ok');
  assert.equal(agenda.entries.length, 2);
  assert.equal(launcher.launches.length, 1, 'both operations must share the authenticated browser');
  assert.equal(context.closed, false);
  assert.deepEqual(calls, [
    SCHOOL_SOURCE,
    `${DATA_PREFIX}bizTypeId=7&semesterId=42&dataId=123456`,
    `${PRINT_PREFIX}42/print-data/123456?weekIndex=`,
    SCHOOL_SOURCE,
    `${DATA_PREFIX}bizTypeId=7&semesterId=42&dataId=123456`,
    `${PRINT_PREFIX}42/print-data/123456?weekIndex=`
  ]);
  await school.close();
  assert.equal(context.closed, true);
});

test('one printed schedule captures separate weeks and preserves unmapped-date warnings', async t => {
  const calls = [];
  const launcher = makeLauncher({ context: () => fakeContext({ request: mockRequest({ calls, data: DATED_LESSONS, print: DATED_ACTIVITIES }) }) });
  const school = createSchool({ dir: tempDir(t), launcher });
  t.after(() => school.close());
  const snapshot = await school.semesterAgenda();
  assert.equal(snapshot.semesterName, '2026 秋');
  assert.deepEqual(snapshot.selectedCourses,{codes:['CS1001','CS1002'],names:['秘密课程甲','秘密课程乙'],complete:true});
  const slice = date => school.sliceAgenda(snapshot, { from: date, through: date });
  assert.deepEqual(slice('2026-09-11').entries.map(row => row.title), ['秘密课程甲']);
  assert.deepEqual(slice('2026-09-16').entries.map(row => row.title), ['秘密课程乙']);
  const first = slice('2026-09-11').entries[0];
  const repeat = slice('2026-09-18').entries[0];
  const other = slice('2026-09-16').entries[0];
  assert.match(first.courseKey, /^[0-9a-f]{24}$/);
  assert.equal(first.courseKey, repeat.courseKey);
  assert.notEqual(first.courseKey, other.courseKey);
  assert.deepEqual(slice('2026-10-01').warnings, ['no_mapped_dates_in_range']);
  assert.equal(calls.filter(url => url === PRINT_URL).length, 1);
});

test('agenda returns only platform-dated rows inside the requested range', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher({
    context: () => fakeContext({
      request: mockRequest({ data: DATED_LESSONS, print: DATED_ACTIVITIES })
    })
  });
  const school = createSchool({ dir, launcher });

  const result = await school.agenda({ from: '2026-09-14', through: '2026-09-20' });
  assert.equal(result.state, 'ok');
  assert.equal(result.timezone, 'Asia/Shanghai');
  assert.equal(result.from, '2026-09-14');
  assert.equal(result.through, '2026-09-20');
  assert.equal(result.complete, false, 'a self-defined date was not expanded');
  assert.deepEqual(result.entries.map((entry) => entry.date), ['2026-09-16', '2026-09-18']);
  assert.deepEqual(result.entries.map((entry) => entry.start), ['10:00', '14:00']);
  assert.equal(result.entries[1].end, '15:30');
  assert.equal(result.entries[1].room, '神秘教室');
  assert.equal(result.entries[1].building, '教学楼');
  assert.equal(result.entries[1].campus, '西区');
  assert.equal(result.entries[1].startUnit, 5);
  assert.ok(result.warnings.includes('custom_dates_not_expanded:1'));

  const serialized = JSON.stringify(result.entries);
  for (const internal of ['lessonId', 'courseCode', 'CS1001', 'CS1002', '1001', '1002', '123456']) {
    assert.ok(!serialized.includes(internal), `agenda leaked internal field ${internal}`);
  }
  summaryLeakCheck(JSON.parse(readFileSync(join(dir, SCHOOL_STATUS_FILE), 'utf8')));
  await school.close();
});

test('agenda follows the platform Sunday-first week mapping', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher({
    context: () => fakeContext({
      request: mockRequest({ data: DATED_LESSONS, print: DATED_ACTIVITIES })
    })
  });
  const school = createSchool({ dir, launcher });

  const result = await school.agenda({ from: '2026-09-13', through: '2026-09-13' });
  assert.equal(result.state, 'ok');
  assert.deepEqual(result.entries.map((entry) => entry.date), ['2026-09-13']);
  assert.equal(result.entries[0].title, '周日课程');
  assert.equal(result.entries[0].week, 2);
  await school.close();
});

test('agenda does not invent dates when the week mapping is absent', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher({
    context: () => fakeContext({
      request: mockRequest({
        data: { lessons: DATED_LESSONS.lessons, weekIndices: DATED_LESSONS.weekIndices },
        print: DATED_ACTIVITIES
      })
    })
  });
  const school = createSchool({ dir, launcher });

  const result = await school.agenda({ from: '2026-09-14', through: '2026-09-20' });
  assert.equal(result.state, 'unavailable');
  assert.equal(result.reason, 'date_mapping');
  assert.deepEqual(result.entries, []);
  await school.close();
});

test('agenda reports missing weekdays instead of guessing them', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher({
    context: () => fakeContext({
      request: mockRequest({
        data: {
          lessons: DATED_LESSONS.lessons,
          weekIndices: [1, 2],
          oddWeekIndex2dayOfWeek2Date: { 2: { 1: '2026-09-14', 7: '2026-09-13' } }
        },
        print: DATED_ACTIVITIES
      })
    })
  });
  const school = createSchool({ dir, launcher });

  const result = await school.agenda({ from: '2026-09-14', through: '2026-09-18' });
  assert.equal(result.state, 'ok');
  assert.equal(result.complete, false);
  assert.deepEqual(result.entries, []);
  assert.ok(result.warnings.includes('date_mapping_missing:2'));
  await school.close();
});

test('agenda refuses an unbounded or invalid range before launching a browser', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher();
  const school = createSchool({ dir, launcher });

  for (const range of [
    { from: '2026-09-01', through: '2026-10-10' },
    { from: '2026-09-20', through: '2026-09-01' },
    { from: 'not-a-date', through: '2026-09-01' }
  ]) {
    const result = await school.agenda(range);
    assert.equal(result.state, 'unavailable');
    assert.equal(result.reason, 'invalid_range');
    assert.deepEqual(result.entries, []);
  }
  assert.equal(launcher.launches.length, 0);
  await school.close();
});

test('agenda reports signed_out on a fresh profile and releases its temporary browser', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher({
    context: () => fakeContext({
      request: mockRequest({ contextUrl: PASSPORT_URL, contextHtml: '<html>统一身份认证</html>' })
    })
  });
  const school = createSchool({ dir, launcher });

  const result = await school.agenda({ from: '2026-09-14', through: '2026-09-20' });
  assert.equal(result.state, 'signed_out');
  assert.deepEqual(result.entries, []);
  assert.equal(launcher.contexts[0].closed, true);
  await school.close();
});

test('summary drops the retained browser when the session has expired', async (t) => {
  const dir = tempDir(t);
  const page = fakePage();
  const context = fakeContext({ page, request: mockRequest() });
  const launcher = makeLauncher({ context: index => index === 0 ? fakeContext({ page, request: mockRequest() }) : context });
  const school = createSchool({ dir, launcher, pollIntervalMs: 5, loginTimeoutMs: 1000 });

  await school.login({manual:true});
  page.advance(INFO_URL);
  await waitFor(async () => (await school.status()).state === 'connected', 'login did not connect');
  context.request = mockRequest({ contextUrl: PASSPORT_URL, contextHtml: '<html>登录</html>' });

  const summary = await school.summary();
  assert.equal(summary.state, 'expired');
  assert.equal(summary.count, null);
  assert.equal(context.closed, true);
  assert.equal((await school.status()).state, 'expired');
  await school.close();
});

test('agenda is complete when every requested week is mapped', async (t) => {
  const dir = tempDir(t);
  const activities = {
    studentTableVm: {
      activities: DATED_ACTIVITIES.studentTableVm.activities.slice(0, 2)
    }
  };
  const launcher = makeLauncher({
    context: () => fakeContext({
      request: mockRequest({ data: DATED_LESSONS, print: activities })
    })
  });
  const school = createSchool({ dir, launcher });

  const result = await school.agenda({ from: '2026-09-14', through: '2026-09-20' });
  assert.equal(result.state, 'ok');
  assert.equal(result.complete, true);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.entries.map((entry) => entry.date), ['2026-09-16', '2026-09-18']);
  await school.close();
});

test('logout clears only the dedicated profile and returns signed_out', async (t) => {
  const dir = tempDir(t);
  const page = fakePage();
  const context = fakeContext({ request: mockRequest() });
  let clears = 0;
  context.clearCookies = async () => { clears += 1; };
  context.cookies = () => assert.fail('logout must not export cookies');
  context.storageState = () => assert.fail('logout must not export storage state');
  const launcher = makeLauncher({ context: index => index === 0 ? fakeContext({ page, request: mockRequest() }) : context });
  const school = createSchool({ dir, launcher, pollIntervalMs: 5, loginTimeoutMs: 1000 });

  await school.login({manual:true});
  page.advance(INFO_URL);
  await waitFor(async () => (await school.status()).state === 'connected', 'login did not connect');
  const result = await school.logout();

  assert.equal(result.state, 'signed_out');
  assert.equal(result.connected, false);
  assert.equal(result.authenticated, false);
  assert.equal(result.cookiesCleared, true);
  assert.equal(clears, 1);
  assert.equal(context.closed, true);
  assert.deepEqual(launcher.launches.map(entry => entry.options.headless), [false, true]);
  assert.ok(launcher.launches.every((entry) => entry.profileDir === join(dir, SCHOOL_PROFILE_DIR)));

  const stored = JSON.parse(readFileSync(join(dir, SCHOOL_STATUS_FILE), 'utf8'));
  assert.equal(stored.state, 'signed_out');
  assert.equal(stored.connectedAt, null);
  assert.equal(stored.reason, 'logout');
  assert.equal((await school.status()).state, 'signed_out');
  await school.close();
});

test('logout clears a persisted dedicated profile without a live context', async (t) => {
  const dir = tempDir(t);
  mkdirSync(join(dir, SCHOOL_PROFILE_DIR), { recursive: true });
  let clears = 0;
  const context = fakeContext();
  context.clearCookies = async () => { clears += 1; };
  const launcher = makeLauncher({ context: () => context });
  const school = createSchool({ dir, launcher });

  const result = await school.logout();
  assert.equal(result.state, 'signed_out');
  assert.equal(result.cookiesCleared, true);
  assert.equal(clears, 1);
  assert.equal(launcher.launches.length, 1);
  assert.equal(launcher.launches[0].options.headless, true);
  assert.equal(launcher.launches[0].profileDir, join(dir, SCHOOL_PROFILE_DIR));
  assert.equal(context.closed, true);
  await school.close();
});

test('logout without a dedicated profile opens no browser', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher();
  const school = createSchool({ dir, launcher });

  const result = await school.logout();
  assert.equal(result.state, 'signed_out');
  assert.equal(result.cookiesCleared, true);
  assert.equal(launcher.launches.length, 0);
  await school.close();
});

test('logout cancels a pending login and awaits its browser cleanup', async (t) => {
  const dir = tempDir(t);
  const loginPage = fakePage();
  const loginContext = fakeContext({ page: loginPage, request: mockRequest() });
  let loginCleared = 0;
  loginContext.clearCookies = async () => { loginCleared += 1; };
  const clearContext = fakeContext();
  let profileClears = 0;
  clearContext.clearCookies = async () => { profileClears += 1; };
  const launcher = makeLauncher({
    context: (index) => (index === 0 ? loginContext : clearContext)
  });
  const school = createSchool({ dir, launcher, pollIntervalMs: 5, loginTimeoutMs: 10000 });

  assert.equal((await school.login({manual:true})).state, 'pending');
  const result = await school.logout();
  assert.equal(result.state, 'signed_out');
  assert.equal(result.cookiesCleared, true);
  assert.equal(loginCleared, 0);
  assert.equal(profileClears, 1);
  assert.equal(loginContext.closed, true);
  assert.equal(clearContext.closed, true);
  assert.equal(launcher.launches.length, 2);
  await school.close();
});

test('logout is unavailable after close and never reopens the profile', async (t) => {
  const dir = tempDir(t);
  const context = fakeContext();
  let clears = 0;
  context.clearCookies = async () => { clears += 1; };
  const launcher = makeLauncher({ context: () => context });
  const school = createSchool({ dir, launcher });

  await school.logout();
  await school.close();
  const result = await school.logout();
  assert.equal(result.state, 'unavailable');
  assert.equal(result.reason, 'closed');
  assert.equal(clears, 0);
  assert.equal(launcher.launches.length, 0);
});

test('login reuses a retained session instead of opening the profile twice', async (t) => {
  const dir = tempDir(t);
  const page = fakePage();
  const context = fakeContext({ request: mockRequest() });
  context.clearCookies = async () => {};
  const launcher = makeLauncher({ context: index => index === 0 ? fakeContext({ page, request: mockRequest() }) : context });
  const school = createSchool({ dir, launcher, pollIntervalMs: 5, loginTimeoutMs: 1000 });

  await school.login({manual:true});
  page.advance(INFO_URL);
  await waitFor(async () => (await school.status()).state === 'connected', 'login did not connect');
  const repeated = await school.login();
  assert.equal(repeated.state, 'connected');
  assert.equal(repeated.count, 2);
  assert.equal(launcher.launches.length, 2);
  assert.equal(context.closed, false);
  await school.close();
});

const CAS_SERVICE = `${SCHOOL_CAS_LOGIN_URL}?service=https%3A%2F%2Fjw.ustc.edu.cn%2Fhome`;
const USER_INPUT = 'input[placeholder*="学工号"], input[placeholder*="GID"], input[name="username"], input#username';
const PASS_INPUT = 'input[type="password"]';
const SUBMIT_INPUT = 'button, input[type="submit"]';
const PASSWORD_FORM = 'form:has(input[type="password"])';

function fakeVault(initial = null, { removeError = null } = {}) {
  const state = {
    value: initial ? { ...initial } : null,
    reads: 0,
    saves: [],
    removes: 0
  };
  return {
    available: true,
    state,
    async read() {
      state.reads += 1;
      return state.value ? { ...state.value } : null;
    },
    async save(value) {
      state.saves.push({ ...value });
      state.value = { ...value };
    },
    async remove() {
      state.removes += 1;
      if (removeError) throw removeError;
      state.value = null;
    },
    async exists() {
      return Boolean(state.value);
    }
  };
}

function locatorList(items) {
  return {
    count: async () => items.length,
    nth: (index) => items[index]
  };
}

function fakeCasPage({
  casUrl = CAS_SERVICE,
  action = '',
  method = 'post',
  buttonText = '登录',
  bodyText = '',
  afterSubmit = null,
  hiddenPasswordForm = false,
  unifiedHref = null,
  unifiedText = '统一身份认证登录',
  jwLoginUrl = 'https://jw.ustc.edu.cn/login?refer=https%3A%2F%2Fjw.ustc.edu.cn%2Fhome'
} = {}) {
  let url = SCHOOL_LOGIN_URL;
  let closed = false;
  let body = bodyText;
  const fills = [];
  let clicks = 0;
  let anchorClicks = 0;

  const item = (text, onFill) => ({
    isVisible: async () => true,
    isEnabled: async () => true,
    fill: async (value) => { if (onFill) onFill(value); },
    click: async () => {
      clicks += 1;
      if (afterSubmit) await afterSubmit(page);
    },
    innerText: async () => text,
    getAttribute: async (name) => (name === 'value' ? text : null)
  });

  const username = item('', (value) => fills.push({ field: 'username', value }));
  const password = item('', (value) => fills.push({ field: 'password', value }));
  const button = item(buttonText);
  const form = {
    count: async () => 1,
    nth: () => form,
    getAttribute: async (name) => {
      if (name === 'action') return action;
      if (name === 'method') return method;
      return null;
    },
    locator: (selector) => {
      if (selector === USER_INPUT) return locatorList([username]);
      if (selector === PASS_INPUT) return locatorList([password]);
      if (selector === SUBMIT_INPUT) return locatorList([button]);
      throw new Error(`unexpected form selector ${selector}`);
    }
  };
  const hiddenPassword = {
    isVisible: async () => false,
    isEnabled: async () => true,
    fill: async () => {},
    click: async () => {},
    innerText: async () => '',
    getAttribute: async () => null
  };
  const hiddenForm = {
    count: async () => 1,
    nth: () => hiddenForm,
    getAttribute: async () => null,
    locator: (selector) => (selector === PASS_INPUT ? locatorList([hiddenPassword]) : locatorList([]))
  };
  const anchor = {
    isVisible: async () => true,
    innerText: async () => unifiedText,
    getAttribute: async (name) => (name === 'href' ? unifiedHref : null),
    click: async () => {
      anchorClicks += 1;
      url = casUrl;
    }
  };
  const bodyLocator = { count: async () => 1, innerText: async () => body };

  const page = {
    gotos: [],
    fills,
    get clicks() { return clicks; },
    get anchorClicks() { return anchorClicks; },
    async goto(target) {
      this.gotos.push(target);
      url = unifiedHref ? jwLoginUrl : casUrl;
    },
    url: () => url,
    isClosed: () => closed,
    advance(next) { url = next; },
    setBody(next) { body = next; },
    get bodyText() { return body; },
    close() { closed = true; },
    get closed() { return closed; },
    locator(selector) {
      if (selector === PASSWORD_FORM) {
        return locatorList(hiddenPasswordForm ? [form, hiddenForm] : [form]);
      }
      if (selector === '#login-unified-wrapper') {
        return locatorList(unifiedHref ? [anchor] : []);
      }
      if (selector.includes('topframe.login.label')) return locatorList([]);
      if (selector === 'body') return bodyLocator;
      throw new Error(`unexpected page selector ${selector}`);
    }
  };
  return page;
}

function expiredContext() {
  return fakeContext({
    request: mockRequest({ contextUrl: PASSPORT_URL, contextHtml: '<html>统一身份认证</html>' })
  });
}

test('credential status and save/forget expose booleans only and never the account', async (t) => {
  const dir = tempDir(t);
  const vault = fakeVault();
  const school = createSchool({ dir, launcher: makeLauncher(), vault });

  const saved = await school.saveCredentials({ username: 'PB123456', password: 's3cret-密码' });
  assert.equal(saved.saved, true);
  assert.equal(saved.available, true);
  assert.equal(saved.enabled, true);
  assert.equal(saved.requiresLogout, false);
  assert.equal(vault.state.value.username, 'PB123456');

  const status = await school.credentialStatus();
  for (const value of Object.values(status)) assert.equal(typeof value, 'boolean');
  const serialized = JSON.stringify(status);
  assert.ok(!serialized.includes('PB123456'));
  assert.ok(!serialized.includes('s3cret'));

  const forgotten = await school.forgetCredentials();
  for (const value of Object.values(forgotten)) assert.equal(typeof value, 'boolean');
  assert.equal(forgotten.saved, false);
  assert.equal(vault.state.value, null);
  assert.equal(vault.state.removes, 1);

  const stored = JSON.parse(readFileSync(join(dir, SCHOOL_STATUS_FILE), 'utf8'));
  assert.equal(stored.credentialPause, true);
  await school.close();
});

test('manual login never fills or reads a password field', async (t) => {
  const dir = tempDir(t);
  const vault = fakeVault({ username: 'PB000001', password: 'never-typed-by-us' });
  const page = fakePage();
  const launcher = makeLauncher({ context: () => fakeContext({ page, request: mockRequest() }) });
  const school = createSchool({ dir, launcher, vault, pollIntervalMs: 5, loginTimeoutMs: 100 });

  const pending = await school.login({ manual: true });
  assert.equal(pending.state, 'pending');
  assert.equal(pending.reason, 'auth');
  assert.equal(page.gotos[0], SCHOOL_LOGIN_URL);
  assert.equal(launcher.launches[0].options.headless, false);
  assert.equal(vault.state.reads, 0, 'manual login must not use the stored credential');
  assert.ok(!('fills' in page));
  await school.close();
});

test('saved sign-in submits once in a headless browser', async (t) => {
  const dir = tempDir(t);
  const vault = fakeVault({ username: 'PB000002', password: 'saved-password' });
  const cas = fakeCasPage({ afterSubmit: async () => cas.advance(INFO_URL) });
  const launcher = makeLauncher({ context: () => fakeContext({ page: cas, request: mockRequest() }) });
  const school = createSchool({ dir, launcher, vault, pollIntervalMs: 1, loginTimeoutMs: 200 });

  const pending = await school.login();
  assert.equal(pending.state, 'pending');
  assert.equal(launcher.launches[0].options.headless, true);
  await waitFor(async () => (await school.status()).state === 'connected', 'stored login did not connect');
  assert.equal(cas.clicks, 1);
  assert.deepEqual(cas.fills, [
    { field: 'username', value: 'PB000002' },
    { field: 'password', value: 'saved-password' }
  ]);
  await school.close();
});

test('requesting silent login without saved credentials never opens a school window', async t => {
  const dir = tempDir(t);
  const launcher = makeLauncher();
  const school = createSchool({dir,launcher,vault:fakeVault()});
  t.after(()=>school.close());
  const result = await school.login();
  assert.equal(result.state,'signed_out');
  assert.match(result.message,/保存账号密码/);
  assert.equal(launcher.launches.length,0);
});

test('initial sign-in keeps the browser available while MFA is pending', async t => {
  const dir = tempDir(t);
  const cas = fakeCasPage({afterSubmit:async()=>cas.setBody('请输入验证码')});
  const context = fakeContext({page:cas});
  const headed = fakeContext({ page: fakeCasPage() });
  const launcher = makeLauncher({ context: index => index === 0 ? context : headed });
  const school = createSchool({dir,launcher,vault:fakeVault({username:'PB000002',password:'synthetic'}),pollIntervalMs:1,loginTimeoutMs:200});
  t.after(()=>school.close());
  assert.equal((await school.login()).reason,'auto');
  await waitFor(()=>school.status().reason==='mfa','Separate user verification was not announced');
  const after = school.status();
  assert.equal(after.state,'pending');
  assert.equal(context.closed, true);
  assert.equal(headed.closed, false);
  assert.match(after.message,/任务栏/);
  assert.equal(cas.clicks,1);
  assert.deepEqual(launcher.launches.map(entry => entry.options.headless), [true, false]);
});

test('an expired session reconnects once in a headless browser', async (t) => {
  const dir = tempDir(t);
  writeConnectedStatus(dir);
  const vault = fakeVault({ username: 'PB000003', password: 'auto-password' });
  const cas = fakeCasPage({ afterSubmit: async () => cas.advance(INFO_URL) });
  const loginContext = fakeContext({ page: cas, request: mockRequest() });
  const launcher = makeLauncher({
    context: (index) => (index === 1 ? loginContext : expiredContext())
  });
  const school = createSchool({ dir, launcher, vault, pollIntervalMs: 1, loginTimeoutMs: 200 });

  const initial = await school.summary();
  assert.equal(initial.state, 'expired');
  await waitFor(async () => (await school.status()).state === 'connected', 'auto reconnect did not connect');
  assert.equal(cas.clicks, 1);
  assert.deepEqual(cas.fills.map((entry) => entry.value), ['PB000003', 'auto-password']);
  assert.equal(vault.state.reads, 1);
  assert.equal(launcher.launches[1].options.headless, true);
  assert.equal(loginContext.closed, false, 'the reconnected context is retained');

  const stored = JSON.parse(readFileSync(join(dir, SCHOOL_STATUS_FILE), 'utf8'));
  assert.equal(stored.autoFor, null);
  await school.close();
  assert.equal(loginContext.closed, true);
});

test('a failed background reconnect submits once and does not storm', async (t) => {
  const dir = tempDir(t);
  writeConnectedStatus(dir);
  const vault = fakeVault({ username: 'PB000004', password: 'wrong-password' });
  const cas = fakeCasPage({ afterSubmit: async () => cas.setBody('用户名或密码不正确') });
  const loginContext = fakeContext({ page: cas, request: mockRequest() });
  const launcher = makeLauncher({
    context: (index) => (index === 1 ? loginContext : expiredContext())
  });
  const school = createSchool({ dir, launcher, vault, pollIntervalMs: 1, loginTimeoutMs: 200 });

  await school.summary();
  await waitFor(async () => {
    const status = await school.status();
    return status.state === 'expired' && status.reason === 'credentials';
  }, 'failed reconnect did not settle');
  assert.equal(cas.clicks, 1);
  assert.equal(vault.state.reads, 1);
  assert.equal(loginContext.closed, true);

  assert.equal((await school.summary()).state, 'expired');
  assert.equal(cas.clicks, 1, 'the same expiry must not be retried automatically');
  assert.equal(vault.state.reads, 1);
  await school.close();
});

test('a hostile login origin is rejected before any fill', async (t) => {
  const dir = tempDir(t);
  writeConnectedStatus(dir);
  const vault = fakeVault({ username: 'PB000005', password: 'hostile-password' });
  const cas = fakeCasPage({ casUrl: 'https://id.ustc.edu.cn.evil.example/cas/login?service=x' });
  const loginContext = fakeContext({ page: cas, request: mockRequest() });
  const launcher = makeLauncher({
    context: (index) => (index === 1 ? loginContext : expiredContext())
  });
  const school = createSchool({ dir, launcher, vault, pollIntervalMs: 1, loginTimeoutMs: 200 });

  await school.summary();
  await waitFor(async () => {
    const status = await school.status();
    return status.state === 'unavailable' && status.reason === 'origin';
  }, 'hostile origin did not settle');
  assert.equal(cas.fills.length, 0);
  assert.equal(cas.clicks, 0);
  assert.equal(loginContext.closed, true);
  const serialized = JSON.stringify(await school.status());
  assert.ok(!serialized.includes('hostile-password'));
  await school.close();
});

test('a changed form action is never submitted to', async (t) => {
  const dir = tempDir(t);
  writeConnectedStatus(dir);
  const vault = fakeVault({ username: 'PB000006', password: 'foreign-action-password' });
  const cas = fakeCasPage({ action: 'https://evil.example/login' });
  const loginContext = fakeContext({ page: cas, request: mockRequest() });
  const launcher = makeLauncher({
    context: (index) => (index === 1 ? loginContext : expiredContext())
  });
  const school = createSchool({ dir, launcher, vault, pollIntervalMs: 1, loginTimeoutMs: 200 });

  await school.summary();
  await waitFor(async () => {
    const status = await school.status();
    return status.state === 'unavailable' && status.reason === 'incompatible';
  }, 'foreign action did not settle');
  assert.equal(cas.fills.length, 0);
  assert.equal(cas.clicks, 0);
  assert.equal(loginContext.closed, true);
  await school.close();
});

test('MFA transfers the challenge and then closes the interactive window without submitting again', async (t) => {
  const dir = tempDir(t);
  writeConnectedStatus(dir);
  const vault = fakeVault({ username: 'PB000007', password: 'mfa-password' });
  const cas = fakeCasPage({ afterSubmit: async () => cas.setBody('请输入验证码') });
  const context = fakeContext({ page: cas, request: mockRequest() });
  const interactive = fakeCasPage();
  const headed = fakeContext({ page: interactive, request: mockRequest() });
  const headless = fakeContext();
  const challenge = { name: 'cas', value: 'pending', domain: 'id.ustc.edu.cn', path: '/' };
  context.cookies = () => [challenge];
  let shown = 0;
  interactive.bringToFront = async () => { shown++; };
  headed.addCookies = cookies => assert.deepEqual(cookies, [challenge]);
  const launcher = makeLauncher({ context: index => {
    if (index === 0) return expiredContext();
    if (index === 1) return context;
    if (index === 2) { assert.equal(context.closed, true); return headed; }
    assert.equal(headed.closed, true);
    return headless;
  } });
  const school = createSchool({dir,launcher,vault,pollIntervalMs:1,loginTimeoutMs:500});
  t.after(()=>school.close());

  await school.summary();
  await waitFor(()=>school.status().reason==='mfa','MFA handoff did not become available');
  assert.equal(headed.closed, false);
  assert.deepEqual(interactive.gotos, [CAS_SERVICE]);
  assert.equal((await school.login({manual:true})).reason,'mfa');
  assert.equal(shown,1);
  interactive.advance(INFO_URL); // The user, not the plugin, completes the challenge.
  await waitFor(()=>school.status().state==='connected','verified session did not connect');
  assert.equal(cas.clicks,1);
  assert.deepEqual(cas.fills.map(entry=>entry.field),['username','password']);
  assert.equal(interactive.clicks, 0);
  assert.deepEqual(launcher.launches.map(entry => entry.options.headless), [true, true, false, true]);
  assert.equal(headless.closed, false);
});

test('saving a different account is refused while the old session is live', async (t) => {
  const dir = tempDir(t);
  const vault = fakeVault();
  const page = fakePage();
  const context = fakeContext({ page, request: mockRequest() });
  context.clearCookies = async () => {};
  const launcher = makeLauncher({ context: index => index === 0 ? fakeContext({ page, request: mockRequest() }) : context });
  const school = createSchool({ dir, launcher, vault, pollIntervalMs: 1, loginTimeoutMs: 200 });

  await school.login({ manual: true });
  page.advance(INFO_URL);
  await waitFor(async () => (await school.status()).state === 'connected', 'manual login did not connect');

  const rejected = await school.saveCredentials({ username: 'PB000008', password: 'new-account' });
  assert.equal(rejected.saved, false);
  assert.equal(rejected.requiresLogout, true);
  assert.equal(rejected.reason, 'logout_required');
  assert.equal(vault.state.saves.length, 0, 'the old account keeps its session');
  assert.equal((await school.status()).state, 'connected');

  const out = await school.logout();
  assert.equal(out.state, 'signed_out');
  assert.equal(context.closed, true);
  const saved = await school.saveCredentials({ username: 'PB000008', password: 'new-account' });
  assert.equal(saved.saved, true);
  assert.equal(vault.state.value.username, 'PB000008');
  await school.close();
});

test('logout deletes saved credentials and persists a pause that survives restart', async (t) => {
  const dir = tempDir(t);
  const vault = fakeVault({ username: 'PB000009', password: 'old-password' });
  const school = createSchool({ dir, launcher: makeLauncher(), vault });

  const out = await school.logout();
  assert.equal(out.state, 'signed_out');
  assert.equal(out.credentialsRemoved, true);
  assert.equal(vault.state.value, null);
  const stored = JSON.parse(readFileSync(join(dir, SCHOOL_STATUS_FILE), 'utf8'));
  assert.equal(stored.credentialPause, true);
  await school.close();

  // A restart with a credential still present (simulating a failed delete) must
  // not auto-submit while the persisted pause is set.
  writeFileSync(join(dir, SCHOOL_STATUS_FILE), JSON.stringify({
    version: 1, state: 'expired', count: null, scheduleAvailable: null,
    checkedAt: Date.now(), connectedAt: Date.now() - 60000, reason: null,
    credentialPause: true, autoFor: null
  }));
  const restoredVault = fakeVault({ username: 'PB000009', password: 'old-password' });
  const launcher = makeLauncher({ context: () => expiredContext() });
  const restored = createSchool({ dir, launcher, vault: restoredVault, pollIntervalMs: 1, loginTimeoutMs: 200 });
  const summary = await restored.summary();
  assert.equal(summary.state, 'expired');
  assert.equal(restoredVault.state.reads, 0, 'a logged-out credential must not be replayed');
  assert.equal(launcher.launches.length, 1, 'only the verification browser is opened');
  await restored.close();
});

test('logout pauses replay even when the credential store cannot delete', async (t) => {
  const dir = tempDir(t);
  const vault = fakeVault(
    { username: 'PB000010', password: 'undeletable' },
    { removeError: new Error('locked') }
  );
  const school = createSchool({ dir, launcher: makeLauncher(), vault });

  const out = await school.logout();
  assert.equal(out.state, 'signed_out');
  assert.equal(out.credentialsRemoved, false);
  assert.equal(vault.state.value.username, 'PB000010');
  const stored = JSON.parse(readFileSync(join(dir, SCHOOL_STATUS_FILE), 'utf8'));
  assert.equal(stored.credentialPause, true, 'the pause is the fallback against replay');
  await school.close();
});

test('stored login follows the official unified-login anchor once and submits the normal form', async (t) => {
  const dir = tempDir(t);
  const vault = fakeVault({ username: 'PB000011', password: 'entry-password' });
  const cas = fakeCasPage({
    unifiedHref: '/ucas-sso/login',
    action: 'login',
    method: 'POST',
    hiddenPasswordForm: true,
    afterSubmit: async () => cas.advance(INFO_URL)
  });
  const context = fakeContext({ page: cas, request: mockRequest() });
  const launcher = makeLauncher({ context: () => context });
  const school = createSchool({ dir, launcher, vault, pollIntervalMs: 1, loginTimeoutMs: 300 });

  const pending = await school.login();
  assert.equal(pending.state, 'pending');
  await waitFor(async () => (await school.status()).state === 'connected', 'entry login did not connect');
  assert.equal(cas.anchorClicks, 1, 'the official entry is followed once');
  assert.equal(cas.clicks, 1, 'the live-shaped form is submitted once');
  assert.deepEqual(cas.fills.map((entry) => entry.value), ['PB000011', 'entry-password']);
  assert.equal(launcher.launches[0].options.headless, true);
  await school.close();
});

test('an absent form method is rejected instead of defaulting to GET', async (t) => {
  const dir = tempDir(t);
  const vault = fakeVault({ username: 'PB000012', password: 'get-default-password' });
  const cas = fakeCasPage({ method: null });
  const context = fakeContext({ page: cas, request: mockRequest() });
  const launcher = makeLauncher({ context: () => context });
  const school = createSchool({ dir, launcher, vault, pollIntervalMs: 1, loginTimeoutMs: 300 });

  const pending = await school.login();
  assert.equal(pending.state, 'pending');
  await waitFor(async () => {
    const status = await school.status();
    return status.state === 'unavailable' && status.reason === 'incompatible';
  }, 'a form without a POST method was not rejected');
  assert.equal(cas.fills.length, 0);
  assert.equal(cas.clicks, 0);
  assert.equal(context.closed, true);
  await school.close();
});

test('a hostile unified-login anchor is never clicked', async (t) => {
  const dir = tempDir(t);
  const vault = fakeVault({ username: 'PB000013', password: 'anchor-password' });
  const cas = fakeCasPage({ unifiedHref: 'https://evil.example/login' });
  const context = fakeContext({ page: cas, request: mockRequest() });
  const launcher = makeLauncher({ context: () => context });
  const school = createSchool({ dir, launcher, vault, pollIntervalMs: 1, loginTimeoutMs: 300 });

  await school.login();
  await waitFor(async () => {
    const status = await school.status();
    return status.state === 'unavailable' && status.reason === 'origin';
  }, 'a hostile unified anchor was not rejected');
  assert.equal(cas.anchorClicks, 0);
  assert.equal(cas.fills.length, 0);
  assert.equal(cas.clicks, 0);
  await school.close();
});

test('saving a different account clears old cookies without deleting the profile', async (t) => {
  const dir = tempDir(t);
  mkdirSync(join(dir, SCHOOL_PROFILE_DIR), { recursive: true });
  writeFileSync(join(dir, SCHOOL_PROFILE_DIR, 'Old Session'), 'old cookies');
  writeFileSync(join(dir, SCHOOL_STATUS_FILE), JSON.stringify({
    version: 1, state: 'expired', count: 2, scheduleAvailable: true,
    checkedAt: Date.now(), connectedAt: Date.now() - 1000, reason: null,
    credentialPause: false, autoFor: null
  }));
  const vault = fakeVault({ username: 'PB_OLD', password: 'old-password' });
  let clears = 0;
  const context = fakeContext();
  context.clearCookies = async () => { clears += 1; };
  const launcher = makeLauncher({ context: () => context });
  const school = createSchool({ dir, launcher, vault });

  const saved = await school.saveCredentials({ username: 'PB_NEW', password: 'new-password' });
  assert.equal(saved.saved, true);
  assert.equal(clears, 1, 'the old dedicated cookies are cleared');
  assert.equal(launcher.launches.length, 1);
  assert.equal(launcher.launches[0].options.headless, true);
  assert.equal(context.closed, true);
  assert.equal(existsSync(join(dir, SCHOOL_PROFILE_DIR)), true, 'the user profile is kept');
  assert.equal(existsSync(join(dir, SCHOOL_PROFILE_DIR, 'Old Session')), true);
  const stored = JSON.parse(readFileSync(join(dir, SCHOOL_STATUS_FILE), 'utf8'));
  assert.equal(stored.state, 'signed_out');
  assert.equal(stored.connectedAt, null);
  assert.equal(stored.count, null);
  assert.equal(stored.credentialPause, false);
  assert.equal(vault.state.value.username, 'PB_NEW');
  await school.close();
});

test('saving another account purges disk and rejects late old-account snapshots before saving credentials', async t => {
  const dir = tempDir(t);
  const file = join(dir, 'school-cache.json');
  const cache = createSnapshotCache(file);
  await cache.refresh('grades', () => ({ grade: 'prior account' }));
  writeFileSync(join(dir, SCHOOL_STATUS_FILE), JSON.stringify({ version: 1, state: 'expired', connectedAt: Date.now() }));
  const vault = fakeVault({ username: 'old', password: 'old-password' });
  const originalSave = vault.save;
  vault.save = async data => {
    assert.equal(existsSync(file), false);
    await originalSave(data);
  };
  const school = createSchool({ dir, vault, invalidateAccountData: cache.clear });
  t.after(() => school.close());
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const oldRequest = cache.refresh('timetable', () => { entered.resolve(); return gate.promise; });
  await entered.promise;
  assert.equal((await school.saveCredentials({ username: 'new', password: 'new-password' })).saved, true);
  gate.resolve({ title: 'prior account' });
  assert.equal(await oldRequest, undefined);
  assert.equal(existsSync(file), false);
  assert.equal(createSnapshotCache(file).get('grades'), undefined);
});

test('withSchoolContext allows concurrent readers without serial deadlock', async (t) => {
  const dir = tempDir(t);
  const page = fakePage();
  const context = fakeContext({ page, request: mockRequest() });
  const launcher = makeLauncher({ context: () => context });
  const school = createSchool({ dir, launcher, vault: fakeVault() });

  await school.summary();

  let markSecondStarted;
  const secondStarted = new Promise((resolve) => { markSecondStarted = resolve; });
  let bothOverlapped = false;

  const first = school.withSchoolContext(async () => {
    await secondStarted;
    bothOverlapped = true;
    return 'one';
  });
  const second = school.withSchoolContext(async () => {
    markSecondStarted();
    return 'two';
  });

  assert.deepEqual(await Promise.all([first, second]), ['one', 'two']);
  assert.equal(bothOverlapped, true);
  await school.close();
});

test('withSchoolContext coalesces and auto-refreshes an expired CAS SSO session when credentials are stored', async (t) => {
  const dir = tempDir(t);
  writeConnectedStatus(dir, 2);
  const vault = fakeVault({ username: 'PB000099', password: 'cas-refresh-password' });
  let casAuthed = false;
  let newPageCalls = 0;
  const casPage = fakeCasPage({
    afterSubmit: async () => {
      casAuthed = true;
      casPage.advance(SCHOOL_LOGIN_URL);
    }
  });
  let locatorCalls = 0;
  const origLocator = casPage.locator.bind(casPage);
  casPage.locator = (selector) => {
    locatorCalls += 1;
    if (locatorCalls === 1) {
      return {
        count: async () => 0,
        first() { return this; }
      };
    }
    return origLocator(selector);
  };
  const baseReq = mockRequest();
  const context = fakeContext({
    request: {
      async get(url, options) {
        if (url.startsWith('https://id.ustc.edu.cn/cas/login')) {
          return casAuthed
            ? redirect(SCHOOL_LOGIN_URL)
            : response(url, '<form><input id="username"><input type="password"></form>', 200);
        }
        return baseReq.get(url, options);
      }
    }
  });
  context.newPage = async () => {
    newPageCalls += 1;
    return casPage;
  };
  const launcher = makeLauncher({ context: () => context });
  const school = createSchool({ dir, launcher, vault, pollIntervalMs: 1, loginTimeoutMs: 300 });

  const results = await Promise.all([
    school.withSchoolContext(async () => (casAuthed ? { state: 'ok', item: 1 } : { state: 'not_connected' })),
    school.withSchoolContext(async () => (casAuthed ? { state: 'ok', item: 2 } : { state: 'not_connected' }))
  ]);

  assert.deepEqual(results, [{ state: 'ok', item: 1 }, { state: 'ok', item: 2 }]);
  assert.equal(casAuthed, true);
  assert.equal(newPageCalls, 1);
  assert.equal(casPage.clicks, 1);
  await school.close();
});

test('withSchoolContext resumes a persisted owner after restart instead of demanding a new sign-in', async (t) => {
  const dir = tempDir(t);
  mkdirSync(join(dir, SCHOOL_PROFILE_DIR), { recursive: true });
  writeFileSync(join(dir, SCHOOL_STATUS_FILE), JSON.stringify({
    version: 1, state: 'expired', count: null, scheduleAvailable: null,
    checkedAt: Date.now() - 60_000, connectedAt: Date.now() - 86_400_000, reason: null,
    credentialPause: false, autoFor: null
  }));
  const launcher = makeLauncher({ context: () => fakeContext({ request: mockRequest() }) });
  const school = createSchool({ dir, launcher });
  t.after(() => school.close());

  const context = await school.withSchoolContext(ctx => ctx);
  assert.ok(context, 'the resumed session is handed to the operation');
  assert.equal(launcher.launches.length, 1, 'the saved profile is checked once');
  assert.equal((await school.status()).state, 'connected');
});

test('withSchoolContext never opens a browser for an account-less profile', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher();
  const school = createSchool({ dir, launcher });
  t.after(() => school.close());

  await assert.rejects(
    () => school.withSchoolContext(() => null),
    error => error.code === 'SCHOOL_NOT_CONNECTED'
  );
  assert.equal(launcher.launches.length, 0);
});

test('a failed owned-session resume cools down instead of opening a browser per call', async (t) => {
  const dir = tempDir(t);
  mkdirSync(join(dir, SCHOOL_PROFILE_DIR), { recursive: true });
  writeFileSync(join(dir, SCHOOL_STATUS_FILE), JSON.stringify({
    version: 1, state: 'expired', count: null, scheduleAvailable: null,
    checkedAt: Date.now() - 60_000, connectedAt: Date.now() - 86_400_000, reason: null,
    credentialPause: false, autoFor: null
  }));
  const launcher = makeLauncher({ context: () => expiredContext() });
  const school = createSchool({ dir, launcher });
  t.after(() => school.close());

  await assert.rejects(() => school.withSchoolContext(() => null));
  assert.equal((await school.status()).state, 'expired');
  assert.equal(launcher.launches.length, 1);
  await assert.rejects(() => school.withSchoolContext(() => null));
  assert.equal(launcher.launches.length, 1, 'the failed resume is not retried within its cooldown');
});

const BB_TEST_CALLBACK = 'https://www.bb.ustc.edu.cn/webapps/bb-SSOIntegrationDemo-BBLEARN/execute/authValidate/customLogin';
const BB_TEST_PORTAL = 'https://www.bb.ustc.edu.cn/webapps/portal/frameset.jsp';
const bbTestService = `${BB_TEST_CALLBACK}?${new URLSearchParams({ returnUrl: BB_TEST_PORTAL, authProviderId: '_103_1' })}`;
const bbTestCas = `${SCHOOL_CAS_LOGIN_URL}?${new URLSearchParams({ service: bbTestService })}`;
const bbAccess = { blackboard: true, recover: true };
const bbExpired = () => Object.assign(new Error('Blackboard redirect'), { code: 'authentication_required' });

test('Blackboard recovers through Passport once for concurrent reads without replaying writes', { timeout: 2500 }, async t => {
  const dir = tempDir(t);
  writeConnectedStatus(dir);
  const vault = fakeVault({ username: 'PB000099', password: 'synthetic-secret' });
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  let authenticated = false, pages = 0, reads = 0, writes = 0;
  let manualWindows = 0;
  const page = fakeCasPage({ casUrl: bbTestCas, afterSubmit: async current => {
    started.resolve();
    await gate.promise;
    authenticated = true;
    current.advance(BB_TEST_PORTAL);
  } });
  page.route = async () => {};
  const context = fakeContext({ request: mockRequest() });
  context.newPage = async () => { pages++; return page; };
  const school = createSchool({ dir, vault, launcher: makeLauncher({ context: () => context }), pollIntervalMs: 1,
    blackboardLauncher: async () => { manualWindows++; throw new Error('No manual window is needed'); } });
  t.after(() => { gate.resolve(); return school.close(); });
  await school.summary();
  await assert.rejects(school.withSchoolContext(() => { writes++; throw bbExpired(); }, { blackboard: true }), { code: 'BB_SESSION_EXPIRED' });
  assert.equal(writes, 1);
  assert.equal(pages, 0);
  const read = async () => { reads++; if (!authenticated) throw bbExpired(); return 'courses'; };
  const result = Promise.all([school.withSchoolContext(read, bbAccess), school.withSchoolContext(read, bbAccess)]);
  result.catch(() => {});
  await started.promise;
  assert.equal(school.status().state, 'connected');
  assert.equal(school.status().blackboard.state, 'pending');
  assert.equal(await school.withSchoolContext(() => 'EAMS', { refreshCas: false }), 'EAMS');
  const manual = school.openBlackboardLogin();
  gate.resolve();
  assert.deepEqual(await result, ['courses', 'courses']);
  assert.deepEqual((await manual).blackboard, { state: 'connected', message: null, interactive: false });
  assert.equal(manualWindows, 0);
  assert.equal(reads, 4);
  assert.equal(pages, 1);
  assert.equal(page.clicks, 1);
  assert.equal(vault.state.reads, 1);
  assert.equal(page.gotos[0], BB_TEST_PORTAL);
  assert.equal(school.status().blackboard.state, 'connected');
});

test('Blackboard starts at its portal and completes the off-campus gateway and app login on demand', { timeout: 3000 }, async t => {
  const dir = tempDir(t);
  writeConnectedStatus(dir);
  const vault = fakeVault({ username: 'PB000099', password: 'synthetic-secret' });
  const gateway = 'https://www.bb.ustc.edu.cn/nginx_auth/';
  const gatewayLogin = `${gateway}login.php?next=${Buffer.from(BB_TEST_PORTAL).toString('hex')}`;
  const gatewayCas = `${SCHOOL_CAS_LOGIN_URL}?${new URLSearchParams({ service: gatewayLogin })}`;
  const applicationLogin = 'https://www.bb.ustc.edu.cn/webapps/login/';
  const page = fakeCasPage({ afterSubmit: async current => current.advance(current.clicks === 1 ? applicationLogin : BB_TEST_PORTAL) });
  page.route = async () => {};
  page.goto = async target => {
    page.gotos.push(target);
    if (target === BB_TEST_PORTAL) page.advance(gateway);
    else if (target === gatewayLogin) page.advance(gatewayCas);
    else if (new URL(target).searchParams.get('service') === bbTestService) page.advance(bbTestCas);
    else assert.fail('unexpected Blackboard login destination');
  };
  const context = fakeContext({ request: mockRequest() });
  context.newPage = async () => page;
  const school = createSchool({ dir, vault, launcher: makeLauncher({ context: () => context }), pollIntervalMs: 1 });
  t.after(() => school.close());
  await school.summary();
  const result = await school.withSchoolContext(() => {
    if (page.clicks < 2) throw bbExpired();
    return 'courses';
  }, bbAccess);
  assert.equal(result, 'courses');
  assert.deepEqual(page.gotos.slice(0, 2), [BB_TEST_PORTAL, gatewayLogin]);
  assert.equal(page.clicks, 2);
  assert.equal(vault.state.reads, 1);
  assert.equal(page.closed, true);
});

test('guest portal in a Blackboard frame must pass CAS before the course read resumes', async t => {
  const dir = tempDir(t);
  writeConnectedStatus(dir);
  const context = fakeContext({ request: mockRequest() });
  const page = fakeCasPage();
  page.route = async () => {};
  let connected = false;
  page.frames = () => [page, {
    url: () => 'https://www.bb.ustc.edu.cn/webapps/portal/execute/tabs/tabAction',
    locator: selector => locatorList(!connected && selector.includes('topframe.login.label') ? [{}] : [])
  }];
  page.goto = async target => {
    if (new URL(target).searchParams.get('service') === bbTestService) connected = true;
    page.advance(BB_TEST_PORTAL);
  };
  context.newPage = async () => page;
  const school = createSchool({ dir, launcher: makeLauncher({ context: () => context }) });
  t.after(() => school.close());
  await school.summary();
  assert.equal(await school.withSchoolContext(() => {
    if (!connected) throw bbExpired();
    return 'personal courses';
  }, bbAccess), 'personal courses');
});
 
test('each new Blackboard access can recover immediately after a failed login or a short session expiry', { timeout: 2500 }, async t => {
  const dir = tempDir(t);
  writeConnectedStatus(dir);
  const vault = fakeVault({ username: 'PB000099', password: 'synthetic-secret' });
  const context = fakeContext({ request: mockRequest() });
  let launches = 0, submissions = 0, authenticated = false;
  context.newPage = async () => {
    if (++launches === 1) throw new Error('transient browser failure');
    const page = fakeCasPage({ casUrl: bbTestCas, action: 'login', buttonText: '立即登录', afterSubmit: async current => {
      ++submissions;
      authenticated = true;
      current.advance(BB_TEST_PORTAL);
    } });
    page.route = async () => {};
    return page;
  };
  const school = createSchool({ dir, vault, launcher: makeLauncher({ context: () => context }), pollIntervalMs: 1 });
  t.after(() => school.close());
  await school.summary();
  assert.equal(launches, 0, '教务核对不触发 BB 登录');
  const read = () => school.withSchoolContext(() => {
    if (!authenticated) throw bbExpired();
    return 'courses';
  }, bbAccess);
  await assert.rejects(read(), { code: 'BB_SESSION_EXPIRED' });
  assert.equal(await read(), 'courses');
  assert.equal(await read(), 'courses');
  assert.equal(submissions, 1, '同一有效会话不反复提交密码');
  authenticated = false;
  assert.equal(await read(), 'courses');
  assert.equal(submissions, 2);
  assert.equal(school.status().state, 'connected');
});

test('a manual Blackboard click during silent recovery carries MFA into the verification window', { timeout: 2500 }, async t => {
  const dir = tempDir(t);
  writeConnectedStatus(dir);
  const vault = fakeVault({ username: 'PB000099', password: 'synthetic-secret' });
  const submitted = Promise.withResolvers();
  const challenge = Promise.withResolvers();
  const recovery = fakeCasPage({ casUrl: bbTestCas, afterSubmit: async current => {
    submitted.resolve();
    await challenge.promise;
    current.setBody('请输入验证码');
  } });
  recovery.route = async () => {};
  const context = fakeContext({ request: mockRequest() });
  context.newPage = async () => recovery;
  const page = fakePage({ gotoUrl: bbTestCas });
  page.route = async () => {};
  const windowContext = fakeContext({ page });
  windowContext.newPage = async () => page;
  let windows = 0;
  const school = createSchool({ dir, vault, launcher: makeLauncher({ context: () => context }), pollIntervalMs: 1,
    blackboardLauncher: async () => {
      windows++;
      return { context: windowContext, close: () => windowContext.close() };
    } });
  t.after(() => { challenge.resolve(); return school.close(); });
  await school.summary();
  const recover = assert.rejects(school.withSchoolContext(() => { throw bbExpired(); }, bbAccess), { code: 'BB_MFA_REQUIRED' });
  await submitted.promise;
  const opened = Promise.all([school.openBlackboardLogin(), school.openBlackboardLogin()]);
  assert.equal(school.status().blackboard.state, 'pending');
  assert.equal(await school.withSchoolContext(() => 'EAMS', { refreshCas: false }), 'EAMS');
  challenge.resolve();
  const [first, second] = await opened;
  await recover;
  assert.equal(windows, 1);
  for (const status of [first, second, school.status()]) {
    assert.equal(status.state, 'connected');
    assert.equal(status.blackboard.state, 'mfa');
    assert.equal(status.blackboard.interactive, true);
  }
  await assert.rejects(school.withSchoolContext(() => assert.fail('no BB read during MFA'), bbAccess), { code: 'BB_MFA_REQUIRED' });
});

test('Blackboard MFA stays separate and manual recovery imports only same-owner Blackboard cookies', { timeout: 3000 }, async t => {
  for (const sameOwner of [false, true]) {
    const dir = tempDir(t);
    writeConnectedStatus(dir);
    const vault = fakeVault({ username: 'PB000099', password: 'synthetic-secret' });
    const recovery = fakeCasPage({ casUrl: bbTestCas, afterSubmit: async current => current.setBody('请输入验证码') });
    recovery.route = async () => {};
    const liveContext = fakeContext({ request: mockRequest() });
    const imported = [];
    liveContext.newPage = async () => recovery;
    liveContext.addCookies = async cookies => imported.push(...cookies);
    const manual = fakePage({ gotoUrl: BB_TEST_PORTAL });
    const verify = fakePage({ gotoUrl: SCHOOL_LOGIN_URL });
    manual.route = verify.route = async () => {};
    const ownCheck = sameOwner ? mockRequest() : mockRequest({ contextUrl: INFO_URL.replace('123456', '654321'),
      contextHtml: CONTEXT_HTML.replaceAll('123456', '654321') });
    const windowContext = fakeContext({ request: ownCheck });
    let opened = 0, windowClosed = false;
    windowContext.newPage = async () => opened++ === 0 ? manual : verify;
    windowContext.cookies = async () => [{ name: 'bb', domain: 'www.bb.ustc.edu.cn', value: 'fixture' },
      { name: 'cas', domain: 'id.ustc.edu.cn', value: 'never-copy' }];
    const school = createSchool({ dir, vault, launcher: makeLauncher({ context: () => liveContext }), pollIntervalMs: 1,
      blackboardLauncher: async () => ({ context: windowContext, close: async () => { windowClosed = true; } }) });
    t.after(() => school.close());
    await school.summary();
    await assert.rejects(school.withSchoolContext(() => { throw bbExpired(); }, bbAccess), { code: 'BB_MFA_REQUIRED' });
    await assert.rejects(school.withSchoolContext(() => { throw bbExpired(); }, bbAccess), { code: 'BB_MFA_REQUIRED' });
    assert.equal(recovery.clicks, 1);
    assert.equal(school.status().state, 'connected');
    assert.equal((await school.openBlackboardLogin()).blackboard.interactive, true);
    assert.equal(await school.withSchoolContext(() => 'still connected', { refreshCas: false }), 'still connected');
    await waitFor(() => windowClosed && !school.status().blackboard?.interactive);
    assert.equal(opened, 2);
    assert.equal(school.status().blackboard.state, sameOwner ? 'connected' : 'expired');
    assert.deepEqual(imported.map(cookie => cookie.name), sameOwner ? ['bb'] : []);
    assert.equal(school.status().state, 'connected');
  }
});

test('school login in progress does not execute a Blackboard operation or report signed out', async t => {
  const dir = tempDir(t);
  const page = fakePage();
  const school = createSchool({ dir, launcher: makeLauncher({ context: () => fakeContext({ page }) }), pollIntervalMs: 1 });
  t.after(() => school.close());
  assert.equal((await school.login({ manual: true })).state, 'pending');
  await assert.rejects(school.withSchoolContext(() => assert.fail('no Blackboard read during login'), bbAccess), { code: 'SCHOOL_LOGIN_PENDING' });
});

test('readIdentity follows /for-std/student-info redirect to /info/<id> and rejects unexpected paths', async t => {
  const dir = tempDir(t);
  const infoPage = 'https://jw.ustc.edu.cn/for-std/student-info/info/123456';
  const studentHtml = `<ul><li>院系：少年班学院</li><li>专业：物理学</li><li>年级：2025</li><li>学历层次：本科</li><li>校区：东区</li></ul>`;
  const launcher = makeLauncher({
    context: () => fakeContext({
      request: routedRequest({
        [SCHOOL_SOURCE]: response(INFO_URL, CONTEXT_HTML),
        [DATA_URL]: response(DATA_URL, LESSONS),
        [PRINT_URL]: response(PRINT_URL, ACTIVITIES),
        'https://jw.ustc.edu.cn/for-std/student-info': redirect(infoPage),
        [infoPage]: response(infoPage, studentHtml)
      })
    })
  });
  const school = createSchool({ dir, launcher, requestTimeoutMs: 500 });
  t.after(() => school.close());
  assert.equal((await school.summary()).state, 'connected');
  assert.deepEqual(await school.readIdentity(), {
    kind: 'connected',
    identity: { college: '少年班学院', major: '物理学', gradeYear: 2025, degreeLevel: 'undergrad', hasMinor: false, eamsCampus: 'main' }
  });

  const dirBad = tempDir(t);
  const badLauncher = makeLauncher({
    context: () => fakeContext({
      request: routedRequest({
        [SCHOOL_SOURCE]: response(INFO_URL, CONTEXT_HTML),
        [DATA_URL]: response(DATA_URL, LESSONS),
        [PRINT_URL]: response(PRINT_URL, ACTIVITIES),
        'https://jw.ustc.edu.cn/for-std/student-info': redirect('https://jw.ustc.edu.cn/for-std/other/123456')
      })
    })
  });
  const badSchool = createSchool({ dir: dirBad, launcher: badLauncher, requestTimeoutMs: 500 });
  t.after(() => badSchool.close());
  assert.equal((await badSchool.summary()).state, 'connected');
  assert.deepEqual(await badSchool.readIdentity(), { kind: 'unavailable', reason: 'incompatible' });
});

test('browser launch failures distinguish all 5 causes and allow transient profile locks to expire', async (t) => {
  const cases = [
    {
      error: Object.assign(new Error("Cannot find package 'playwright-core'"), { code: 'ERR_MODULE_NOT_FOUND' }),
      reason: 'browser_module_failed',
      messageRe: /浏览器驱动组件/,
      reportable: true
    },
    {
      error: Object.assign(new Error('executable doesn\'t exist at C:/Chrome/chrome.exe'), { code: 'ENOENT' }),
      reason: 'browser_missing',
      messageRe: /Chromium 内核浏览器/,
      reportable: false
    },
    {
      error: new Error('ProcessSingleton: profile is already in use by another Chromium process'),
      reason: 'browser_profile_locked',
      messageRe: /占用|锁定/,
      reportable: true
    },
    {
      error: new Error('Target page, context or browser has been closed unexpectedly'),
      reason: 'browser_launch_failed',
      messageRe: /启动学校浏览器失败/,
      reportable: true
    }
  ];

  for (const item of cases) {
    const dir = tempDir(t);
    const school = createSchool({
      dir,
      launcher: makeLauncher({ error: item.error }),
      launchRetryDelays: [1, 1]
    });
    const res = await school.login({ manual: true });
    assert.equal(res.state, 'unavailable', item.reason);
    assert.equal(res.reason, item.reason, item.reason);
    assert.match(res.message, item.messageRe, item.reason);
    if (item.reportable) {
      assert.deepEqual(res.fault, { category: 'browser', code: item.reason, reportable: true }, item.reason);
    } else {
      assert.equal(res.fault, undefined, item.reason);
    }
    await school.close();
  }

  // Context launches, but page creation throws -> browser_page_unavailable
  {
    const dir = tempDir(t);
    const brokenContext = fakeContext({ request: mockRequest() });
    brokenContext.pages = () => [];
    brokenContext.newPage = async () => { throw new Error('page crashed'); };
    const school = createSchool({ dir, launcher: makeLauncher({ context: () => brokenContext }) });
    const res = await school.login({ manual: true });
    assert.equal(res.state, 'unavailable');
    assert.equal(res.reason, 'browser_page_unavailable');
    assert.deepEqual(res.fault, { category: 'browser', code: 'browser_page_unavailable', reportable: true });
    assert.equal(brokenContext.closed, true);
    await school.close();
  }

  // A previous instance may still be releasing the profile after a hot swap.
  {
    const dir = tempDir(t);
    let attempts = 0;
    const page = fakePage();
    const ctx = fakeContext({ page, request: mockRequest() });
    const school = createSchool({
      dir,
      launchRetryDelays: [5, 5],
      launcher: async () => {
        attempts += 1;
        if (attempts < 3) throw new Error('ProcessSingleton lock held during hot swap');
        return ctx;
      }
    });
    const res = await school.login({ manual: true });
    assert.equal(attempts, 3);
    assert.equal(res.state, 'pending');
    await school.close();
  }
});

test('credential write errors distinguish invalid input from a locked store without returning secrets', async t => {
  for (const code of ['invalid-input', 'credential-manager']) {
    const vault = { read: async () => null, exists: async () => false, remove: async () => false,
      save: async () => { throw Object.assign(new Error('private-value'), { code }); } };
    const school = createSchool({ dir: tempDir(t), vault });
    t.after(() => school.close());
    const result = await school.saveCredentials({ username: 'student', password: 'private-value' });
    assert.equal(result.reason, code === 'invalid-input' ? 'invalid_input' : 'vault_unavailable');
    assert.equal(result.available, code === 'invalid-input');
    assert.doesNotMatch(JSON.stringify(result), /private-value/);
  }
});

test('without a usable credential vault the status still offers manual web login', async (t) => {
  const dir = tempDir(t);
  const launcher = makeLauncher();
  const school = createSchool({ dir, launcher });

  const status = await school.status();
  assert.equal(status.state, 'signed_out');
  assert.match(status.message, /没有可用的凭据库/);
  assert.match(status.message, /手动登录/);
  assert.deepEqual(await school.credentialStatus(), {
    saved: false, available: false, enabled: false, requiresLogout: false, totpSaved: false, totpEnrolling: false
  });

  const manual = await school.login({ manual: true });
  assert.equal(manual.state, 'pending');
  assert.equal(launcher.launches.length, 1);
  await school.close();
});

test('installBrowser runs only on request, into the plugin directory, and reports safe text', async (t) => {
  const dir = tempDir(t);
  const calls = [];
  const school = createSchool({
    dir,
    launcher: makeLauncher(),
    browserInstaller: async (browsersDir) => {
      calls.push(browsersDir);
      return { ok: false, message: '浏览器下载失败，请检查网络后重试。' };
    }
  });

  assert.deepEqual(calls, [], 'nothing is downloaded before an explicit request');
  assert.deepEqual(await school.installBrowser(), { ok: false, message: '浏览器下载失败，请检查网络后重试。' });
  assert.deepEqual(calls, [join(dir, SCHOOL_BROWSERS_DIR)]);

  await school.close();
  assert.deepEqual(await school.installBrowser(), { ok: false, message: '校园会话已关闭。' });
  assert.equal(calls.length, 1, 'a closed session must not download');
});

test('withSchoolContext waits briefly for in-flight auto login while failing fast on manual or MFA login', async (t) => {
  // 1. Headless auto login waits until connected and runs callback
  {
    const dir = tempDir(t);
    const gate = Promise.withResolvers();
    let authed = false;
    const vault = fakeVault({ username: 'PB000011', password: 'synthetic-password' });
    const page = fakeCasPage({
      afterSubmit: async (current) => {
        await gate.promise;
        authed = true;
        current.advance(INFO_URL);
      }
    });
    const ctx = fakeContext({
      page,
      request: mockRequest({ infoStatus: () => (authed ? 200 : 302) })
    });
    const school = createSchool({
      dir,
      vault,
      launcher: makeLauncher({ context: () => ctx }),
      pollIntervalMs: 2,
      loginTimeoutMs: 1_500,
      autoLoginWaitMs: 2_000
    });
    t.after(() => school.close());

    const loginRes = await school.login({ manual: false });
    assert.equal(loginRes.state, 'pending');
    const pendingOp = school.withSchoolContext(async (context) => {
      assert.ok(context);
      return 'ok-after-auto';
    });
    setTimeout(() => gate.resolve(), 30);
    assert.equal(await pendingOp, 'ok-after-auto');
  }

  // 2. Manual/MFA login fails fast without waiting
  {
    const dir = tempDir(t);
    const page = fakePage({ url: 'https://passport.ustc.edu.cn/mfa' });
    const school = createSchool({
      dir,
      launcher: makeLauncher({ context: () => fakeContext({ page }) }),
      pollIntervalMs: 2,
      autoLoginWaitMs: 2_000
    });
    t.after(() => school.close());
    assert.equal((await school.login({ manual: true })).state, 'pending');
    const started = Date.now();
    await assert.rejects(
      school.withSchoolContext(() => assert.fail('must not run during manual login')),
      { code: 'SCHOOL_LOGIN_PENDING' }
    );
    assert.ok(Date.now() - started < 500);
  }
});

const AUTO_WAIT_MS = 2_000;

/** A saved owner whose profile has expired: one check of the profile, then a reconnect on `cas`. */
function reconnectScenario(t, { cas, headed = null, onCheck = null } = {}) {
  const dir = tempDir(t);
  mkdirSync(join(dir, SCHOOL_PROFILE_DIR), { recursive: true });
  writeFileSync(join(dir, SCHOOL_STATUS_FILE), JSON.stringify({
    version: 1, state: 'expired', count: null, scheduleAvailable: null,
    checkedAt: 4_000_000, connectedAt: 4_000_000, reason: null, credentialPause: false, autoFor: null
  }));
  let clock = 5_000_000;
  const loginContext = fakeContext({ page: cas, request: mockRequest() });
  const launcher = makeLauncher({
    context: index => {
      if (index === 1) return loginContext;
      if (index >= 2) return headed;
      onCheck?.();
      return expiredContext();
    }
  });
  const school = createSchool({
    dir, launcher, now: () => clock, pollIntervalMs: 1, loginTimeoutMs: 10_000, autoLoginWaitMs: AUTO_WAIT_MS,
    vault: fakeVault({ username: 'PB000021', password: 'reconnect-password' })
  });
  t.after(() => school.close());
  return { school, launcher, spend: (ms) => { clock += ms; } };
}

test('withSchoolContext spends one wait budget on the reconnect that the saved-profile check starts', { timeout: 4000 }, async t => {
  // The reconnect finishes inside the budget: the operation runs on the restored session.
  {
    const cas = fakeCasPage();
    const { school, launcher } = reconnectScenario(t, { cas });
    const reading = school.withSchoolContext(() => 'read-after-reconnect');
    await waitFor(() => school.status().reason === 'auto', 'the expiry check did not start a reconnect');
    cas.advance(INFO_URL);
    assert.equal(await reading, 'read-after-reconnect');
    assert.equal(launcher.launches.length, 2, 'one check of the saved profile, one reconnect');
    assert.equal(cas.clicks, 1);
  }

  // The check and the reconnect share the budget taken when the operation was called.
  {
    const cas = fakeCasPage();
    const { school, spend } = reconnectScenario(t, { cas, onCheck: () => spend(AUTO_WAIT_MS / 2) });
    const rejected = assert.rejects(
      school.withSchoolContext(() => assert.fail('no operation while the reconnect is pending')),
      { code: 'SCHOOL_LOGIN_PENDING' }
    );
    await waitFor(() => school.status().reason === 'auto', 'the expiry check did not start a reconnect');
    spend(AUTO_WAIT_MS / 2);
    await rejected;
  }
});

test('a reconnect that turns into MFA ends the wait at once with the verification request', { timeout: 4000 }, async t => {
  const cas = fakeCasPage({ afterSubmit: async () => cas.setBody('请输入验证码') });
  const headed = fakeContext({ page: fakeCasPage() });
  const { school } = reconnectScenario(t, { cas, headed });

  await assert.rejects(
    school.withSchoolContext(() => assert.fail('no operation while MFA is pending')),
    { code: 'SCHOOL_MFA_REQUIRED' }
  );
  assert.equal(headed.closed, false, 'the verification window stays open for the person');
  assert.equal(cas.clicks, 1);
});

test('withSchoolContext waits for a sign-in with saved credentials that is still starting', { timeout: 4000 }, async t => {
  {
    const dir = tempDir(t);
    const gate = Promise.withResolvers();
    const submitted = Promise.withResolvers();
    const cas = fakeCasPage({ afterSubmit: async page => { await submitted.promise; page.advance(INFO_URL); } });
    const context = fakeContext({ page: cas, request: mockRequest() });
    const launcher = makeLauncher({ context: () => context });
    let starting = false;
    const school = createSchool({
      dir, vault: fakeVault({ username: 'PB000022', password: 'sign-in-password' }),
      pollIntervalMs: 1, loginTimeoutMs: 10_000, autoLoginWaitMs: 500,
      launcher: async (profileDir, options) => { starting = true; await gate.promise; return launcher(profileDir, options); }
    });
    t.after(() => school.close());
    const login = school.login({ manual: false });

    const reading = school.withSchoolContext(() => 'read-after-sign-in');
    await waitFor(() => starting, 'the sign-in did not reach its launch');
    gate.resolve();
    assert.equal((await login).state, 'pending');
    await waitFor(() => cas.clicks === 1, 'the sign-in did not submit the login form');
    submitted.resolve();
    assert.equal(await reading, 'read-after-sign-in');
    assert.equal(cas.clicks, 1);
  }

  // A window for the person is never waited for, not even while it is still opening.
  {
    const dir = tempDir(t);
    const gate = Promise.withResolvers();
    const launcher = makeLauncher({ context: () => fakeContext() });
    const school = createSchool({
      dir, autoLoginWaitMs: 60_000,
      launcher: async (profileDir, options) => { await gate.promise; return launcher(profileDir, options); }
    });
    t.after(() => school.close());
    void school.login({ manual: true });
    const started = Date.now();
    await assert.rejects(
      school.withSchoolContext(() => assert.fail('no operation while a sign-in window opens')),
      { code: 'SCHOOL_LOGIN_PENDING' }
    );
    assert.ok(Date.now() - started < 1_000);
    gate.resolve();
  }
});

async function connectedSchool(t) {
  const dir = tempDir(t);
  const first = fakeContext({ request: mockRequest() });
  const launcher = makeLauncher({ context: index => (index === 0 ? first : fakeContext({ request: mockRequest() })) });
  const school = createSchool({ dir, launcher, pollIntervalMs: 1 });
  t.after(() => school.close());
  assert.equal((await school.summary()).state, 'connected');
  return { dir, school, launcher, first };
}

test('prepareReplacement refuses while a launch, a sign-in window or an operation is in flight', { timeout: 4000 }, async t => {
  // A launch that has not produced its context yet.
  {
    const dir = tempDir(t);
    const gate = Promise.withResolvers();
    const launcher = makeLauncher({ context: () => fakeContext() });
    let starting = false;
    const school = createSchool({
      dir, launcher: async (profileDir, options) => { starting = true; await gate.promise; return launcher(profileDir, options); }
    });
    t.after(() => school.close());
    const checking = school.summary();
    await waitFor(() => starting, 'the check did not reach its launch');
    assert.throws(() => school.prepareReplacement(), { code: 'SCHOOL_BUSY' });
    gate.resolve();
    await checking;
    assert.equal(launcher.launches.length, 1, 'the launch in flight is neither cancelled nor repeated');
  }

  // A Blackboard write in progress is neither interrupted nor replayed.
  {
    const release = Promise.withResolvers();
    let writes = 0;
    const { school, first } = await connectedSchool(t);
    const writing = school.withSchoolContext(async () => {
      writes += 1;
      await release.promise;
      return 'written';
    }, { blackboard: true, recover: false });
    await waitFor(() => writes === 1, 'the write did not start');
    assert.throws(() => school.prepareReplacement(), { code: 'SCHOOL_BUSY' });
    assert.equal(first.closed, false, 'the write keeps its session');
    release.resolve();
    assert.equal(await writing, 'written');
    assert.equal(writes, 1);
  }

  // A sign-in window that waits for the person.
  {
    const dir = tempDir(t);
    const page = fakePage();
    const first = fakeContext({ page });
    const school = createSchool({ dir, launcher: makeLauncher({ context: () => first }), pollIntervalMs: 1 });
    t.after(() => school.close());
    assert.equal((await school.login({ manual: true })).state, 'pending');
    assert.throws(() => school.prepareReplacement(), { code: 'SCHOOL_BUSY' });
    assert.equal(first.closed, false, 'the sign-in window stays open');
  }
});

test('resuming after a different login retires old data before exposing the new owner', async t => {
  const dir = tempDir(t);
  const changes = [];
  const school = createSchool({ dir, launcher: makeLauncher({ context: () => fakeContext({ request: mockRequest() }) }),
    invalidateAccountData: () => changes.push('invalidate'), onAccountVerified: key => changes.push(key) });
  t.after(() => school.close());
  assert.equal((await school.summary()).state, 'connected');
  const firstOwner = school.feedAccountKey();
  assert.ok(firstOwner);
  assert.equal(changes.at(-1), firstOwner);
  const resume = await school.prepareReplacement();
  const file = join(dir, SCHOOL_STATUS_FILE);
  const secondOwner = 'b'.repeat(64);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), accountKey: secondOwner }));
  changes.length = 0;
  resume();
  assert.deepEqual(changes, ['invalidate', secondOwner]);
  assert.equal(school.feedAccountKey(), secondOwner);
});
test('prepareReplacement releases the profile for the next copy and makes this copy usable again', { timeout: 4000 }, async t => {
  const { dir, school, launcher, first } = await connectedSchool(t);
  const statusBefore = readFileSync(join(dir, SCHOOL_STATUS_FILE), 'utf8');

  const resume = await school.prepareReplacement();
  assert.equal(typeof resume, 'function');
  assert.equal(first.closed, true, 'the profile is released before the hand-over resolves');
  assert.equal(school.isLive(), false);
  assert.equal((await school.summary()).state, 'unavailable', 'the yielded copy opens no browser');
  assert.equal(launcher.launches.length, 1);
  assert.equal(readFileSync(join(dir, SCHOOL_STATUS_FILE), 'utf8'), statusBefore, 'the yielded copy leaves the shared status alone');

  const next = createSchool({ dir, launcher, pollIntervalMs: 1 });
  assert.equal((await next.summary()).state, 'connected', 'the next copy opens the released profile');
  await next.close();

  resume();
  resume();
  assert.equal((await school.summary()).state, 'connected');
  assert.equal(school.isLive(), true);
  assert.equal(launcher.launches.length, 3);
  assert.equal(launcher.contexts[2].closed, false);
});

test('an unconfirmed close hands over nothing and this copy stays usable', { timeout: 4000 }, async t => {
  const { dir, school, launcher, first } = await connectedSchool(t);
  const normalClose = first.close;
  first.close = async () => { throw new Error('browser process did not exit'); };
  await assert.rejects(school.prepareReplacement(), { code: 'SCHOOL_BROWSER_RELEASE_FAILED' });
  assert.equal(await school.withSchoolContext(context => context), first);
  assert.equal(launcher.launches.length, 1);
  first.close = normalClose;

  const closed = createSchool({ dir, launcher });
  await closed.close();
  const resume = await closed.prepareReplacement();
  assert.equal(typeof resume, 'function');
  assert.equal(resume(), undefined);
});

test('close waits for a hand-over that is still releasing the profile', { timeout: 4000 }, async t => {
  const { school, first } = await connectedSchool(t);
  const release = Promise.withResolvers();
  const actualClose = first.close.bind(first);
  first.close = async () => { await release.promise; await actualClose(); };
  const releasing = school.prepareReplacement();
  let closed = false;
  const closing = school.close().then(() => { closed = true; });
  await sleep(10);
  assert.equal(closed, false);
  release.resolve();
  const resume = await releasing;
  assert.equal(typeof resume, 'function');
  await closing;
  resume();
  assert.equal((await school.summary()).reason, 'closed');
});

test('logout waits for a hand-over to end so its pause is not lost', { timeout: 4000 }, async t => {
  const { dir, school } = await connectedSchool(t);
  const resume = await school.prepareReplacement();
  let settled = false;
  const out = school.logout().then((result) => { settled = true; return result; });
  await sleep(20);
  assert.equal(settled, false);
  resume();
  assert.equal((await out).state, 'signed_out');
  assert.equal(JSON.parse(readFileSync(join(dir, SCHOOL_STATUS_FILE), 'utf8')).credentialPause, true);
});

test('an unavailable agenda carries the fault of its cause, an invalid range carries none', async t => {
  const dir = tempDir(t);
  writeConnectedStatus(dir);
  mkdirSync(join(dir, SCHOOL_PROFILE_DIR), { recursive: true });
  const school = createSchool({
    dir, pollIntervalMs: 1,
    launcher: makeLauncher({ context: () => fakeContext({ request: { get: async () => { throw new Error('offline'); } } }) })
  });
  t.after(() => school.close());
  const range = { from: '2026-09-07', through: '2026-09-13' };
  const offline = await school.agenda(range);
  assert.equal(offline.state, 'unavailable');
  assert.equal(offline.reason, 'network');
  assert.deepEqual(offline.fault, { category: 'network', code: 'school_network', reportable: true });
  assert.equal('fault' in await school.agenda({ from: '2026-09-13', through: '2026-09-07' }), false);
});
