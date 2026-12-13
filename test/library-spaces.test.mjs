import assert from 'node:assert/strict';
import test from 'node:test';

import { createLibrarySpaces } from '../src/library-spaces.mjs';

const ORIGIN = 'https://ic.lib.ustc.edu.cn';
const ENTRY = `${ORIGIN}/`;
const PRIVATE = 'must-not-leak';

const MENU_ROWS = [
  {
    kindId: 1,
    kindName: '小型讨论室',
    resvMemo: '需核对人数',
    resvUser: PRIVATE
  },
  {
    kindId: 8,
    kindName: '云面试间',
    resvMemo: ''
  }
];

function json(body, { status = 200 } = {}) {
  return {
    status: () => status,
    headers: () => ({ 'content-type': 'application/json;charset=utf-8' }),
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    dispose: async () => {}
  };
}

const ANONYMOUS = { code: 300, data: null };

// `passwordFrames` models the real CAS page: the login form is rendered inside
// an iframe, so only a frame-aware probe can see the password field.
function page({
  finalUrl = ENTRY,
  gotoStatus = 200,
  gotoError = null,
  waitForTimeout = null,
  passwordFrames = null,
  passwordInMainFrame = false
} = {}) {
  const state = {
    url: finalUrl,
    gotos: [],
    closed: false
  };
  const locator = (present) => ({ count: async () => (present ? 1 : 0) });
  const value = {
    async goto(url, options) {
      state.gotos.push({ url, options });
      if (gotoError) throw gotoError;
      return { status: () => gotoStatus, url: () => state.url };
    },
    url: () => state.url,
    async close() {
      state.closed = true;
    },
    state
  };
  if (waitForTimeout) value.waitForTimeout = waitForTimeout;
  if (passwordFrames || passwordInMainFrame) {
    value.locator = () => locator(passwordInMainFrame);
    value.frames = () => [
      { locator: () => locator(passwordInMainFrame) },
      ...(passwordFrames || []).map((present) => ({ locator: () => locator(present) }))
    ];
  }
  return value;
}

function contextWith(handler, { page: fakePage = null } = {}) {
  const calls = [];
  const context = {
    request: {
      async get(url, options = {}) {
        calls.push({ type: 'request', url, options });
        return handler(url, options);
      }
    }
  };
  if (fakePage) {
    context.newPage = async () => {
      calls.push({ type: 'newPage' });
      return fakePage;
    };
  }
  return { context, calls };
}

// The live platform answers `auth/address` with an http URL on its own host;
// the reader enters it over https.
const SSO_ENTRY = 'http://ic.lib.ustc.edu.cn/authcenter/toLoginPage?redirectUrl=x';
const SSO_ENTRY_HTTPS = 'https://ic.lib.ustc.edu.cn/authcenter/toLoginPage?redirectUrl=x';

function siteHandler({
  info = { code: 0, data: { logonName: PRIVATE, pid: PRIVATE } },
  menu = { code: 0, data: MENU_ROWS },
  reserve = { code: 0, data: [], count: 0 },
  address = { code: 0, data: SSO_ENTRY }
} = {}) {
  return (url) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, ORIGIN);
    if (parsed.pathname === '/ic-web/auth/userInfo') return json(info);
    if (parsed.pathname === '/ic-web/auth/address') return json(address);
    if (parsed.pathname === '/ic-web/roomMenu') return json(menu);
    if (parsed.pathname === '/ic-web/reserve') return json(reserve);
    assert.fail(`unexpected request ${url}`);
  };
}

function reader(context) {
  return createLibrarySpaces({ withSchoolContext: async (callback) => callback(context) });
}

function paths(calls) {
  return calls
    .filter((call) => call.type === 'request')
    .map((call) => new URL(call.url).pathname);
}

function only(rows) {
  return rows.map((row) => ({
    kindId: row.kindId,
    kindName: row.kindName,
    resvMemo: row.resvMemo
  }));
}

test('an established session is verified through the official API without opening a page', async () => {
  const fakePage = page();
  const { context, calls } = contextWith(siteHandler(), { page: fakePage });
  const output = await reader(context).categories();

  assert.equal(output.state, 'ok');
  assert.equal(output.campus, '西区图书馆');
  assert.equal(output.complete, true);
  assert.equal(output.untrustedContent, true);
  assert.deepEqual(output.items, only(MENU_ROWS));

  assert.deepEqual(fakePage.state.gotos, []);
  assert.equal(fakePage.state.closed, false);
  assert.equal(calls.some((call) => call.type === 'newPage'), false);
  assert.deepEqual(paths(calls), ['/ic-web/auth/userInfo', '/ic-web/roomMenu']);

  const userInfoCall = calls.find((call) => call.type === 'request');
  assert.equal(userInfoCall.options.maxRedirects, 0);
  assert.equal(userInfoCall.options.failOnStatusCode, false);
  assert.equal(userInfoCall.options.headers.accept, 'application/json');

  assert.doesNotMatch(JSON.stringify(output), /must-not-leak/);
});

test('an anonymous session enters the official SSO URL and closes the page', async () => {
  const fakePage = page();
  const { context, calls } = contextWith(siteHandler({ info: ANONYMOUS }), { page: fakePage });
  const output = await reader(context).categories();

  assert.equal(output.state, 'not_connected');
  // The heavy home page is never opened; the platform's own SSO URL is, over
  // https even though the platform handed it out as http.
  assert.deepEqual(fakePage.state.gotos.map((entry) => entry.url), [SSO_ENTRY_HTTPS]);
  assert.equal(fakePage.state.gotos[0].options.waitUntil, 'commit');
  assert.equal(fakePage.state.closed, true);
  assert.deepEqual(paths(calls), [
    '/ic-web/auth/userInfo',
    '/ic-web/auth/address',
    '/ic-web/auth/userInfo'
  ]);
});

test('an unreadable or foreign SSO address falls back to the official entry', async () => {
  for (const address of [
    { code: 500, data: null },
    { code: 0, data: 'https://evil.example/login' },
    { code: 0, data: 'https://ic.lib.ustc.edu.cn:8443/x' },
    { code: 0, data: 42 },
    { code: 0, data: null }
  ]) {
    const fakePage = page();
    const { context } = contextWith(siteHandler({ info: ANONYMOUS, address }), { page: fakePage });
    assert.equal((await reader(context).categories()).state, 'not_connected');
    assert.deepEqual(fakePage.state.gotos.map((entry) => entry.url), [ENTRY]);
    assert.equal(fakePage.state.closed, true);
  }
});

test('the page guard upgrades official HTTP logins and rejects other navigation', async () => {
  const fakePage = page();
  let guard = null;
  fakePage.route = async (pattern, handler) => {
    assert.equal(pattern, '**/*');
    guard = handler;
  };
  const { context } = contextWith(siteHandler({ info: ANONYMOUS }), { page: fakePage });
  assert.equal((await reader(context).categories()).state, 'not_connected');
  assert.equal(typeof guard, 'function');
  // The SSO URL the platform hands out is plain http on its own host and is
  // entered over https, so the guard has nothing to upgrade on the first hop.
  assert.equal(fakePage.state.gotos[0].url, SSO_ENTRY_HTTPS);

  async function call(url, { navigation = true, method = 'GET', frame = null, asMethod = false } = {}) {
    const log = [];
    const request = {
      url: () => url,
      isNavigationRequest: () => navigation,
      method
    };
    if (frame !== null) request.frame = () => ({ parentFrame: () => (frame === 'main' ? null : {}) });
    await guard({
      // Playwright exposes `request` as a method; a property-style object is
      // the older shape.  Both must be enforced, never silently continued.
      request: asMethod ? (() => request) : request,
      continue: async () => { log.push('continue'); },
      abort: async () => { log.push('abort'); },
      fulfill: async (value) => { log.push(value); }
    });
    return log;
  }

  assert.deepEqual(await call('http://ic.lib.ustc.edu.cn/authcenter/doAuth?ticket=x'), [
    { status: 307, headers: { location: 'https://ic.lib.ustc.edu.cn/authcenter/doAuth?ticket=x' } }
  ]);
  assert.deepEqual(await call('http://ic.lib.ustc.edu.cn/authcenter/toLoginPage', { asMethod: true }), [
    { status: 307, headers: { location: 'https://ic.lib.ustc.edu.cn/authcenter/toLoginPage' } }
  ]);
  assert.deepEqual(await call('https://evil.example/', { asMethod: true }), ['abort']);
  assert.deepEqual(await call('https://passport.ustc.edu.cn/login?service=x'), ['continue']);
  assert.deepEqual(await call('https://evil.example/'), ['abort']);
  assert.deepEqual(await call('http://cdn.example/file.js', { navigation: false }), ['continue']);
  assert.deepEqual(await call('http://ic.lib.ustc.edu.cn/authcenter/doAuth', { method: 'POST' }), ['abort']);
  // The CAS login form lives in an iframe: a sub-frame document load is also
  // reported as a navigation request and must not be blocked.
  assert.deepEqual(await call('https://id.ustc.edu.cn/cas/login', { frame: 'child' }), ['continue']);
  assert.deepEqual(await call('https://evil.example/', { frame: 'main' }), ['abort']);
});

test('a bare function on route.request never turns the guard into a pass-through', async () => {
  const fakePage = page();
  let guard = null;
  fakePage.route = async (pattern, handler) => { guard = handler; };
  const { context } = contextWith(siteHandler({ info: ANONYMOUS }), { page: fakePage });
  await reader(context).categories();

  const log = [];
  await guard({
    request: () => ({
      url: () => 'https://evil.example/',
      isNavigationRequest: () => true,
      method: () => 'GET'
    }),
    continue: async () => { log.push('continue'); },
    abort: async () => { log.push('abort'); },
    fulfill: async (value) => { log.push(value); }
  });
  assert.deepEqual(log, ['abort']);
});

test('request-only contexts skip navigation and still read through the official API', async () => {
  const { context, calls } = contextWith(siteHandler());
  const output = await reader(context).categories();
  assert.equal(output.state, 'ok');
  assert.deepEqual(paths(calls), ['/ic-web/auth/userInfo', '/ic-web/roomMenu']);
});

test('untrusted category text is reduced to plain text', async () => {
  const menu = {
    code: 0,
    data: [
      { kindId: 1, kindName: '<img src=x onerror=alert(1)> 讨论室', resvMemo: 'a <b>note</b>' }
    ]
  };
  const { context } = contextWith(siteHandler({ menu }));
  const output = await reader(context).categories();
  assert.equal(output.state, 'ok');
  assert.equal(output.items[0].kindName, '讨论室');
  assert.equal(output.items[0].resvMemo, 'a note');
  assert.doesNotMatch(JSON.stringify(output), /[<>]/);
});

test('empty categories are empty rather than a failure', async () => {
  const { context } = contextWith(siteHandler({ menu: { code: 0, data: [] } }));
  const output = await reader(context).categories();
  assert.equal(output.state, 'empty');
  assert.equal(output.complete, true);
  assert.deepEqual(output.items, []);
  assert.match(output.message, /没有/);
});

test('unreadable category rows fail without inventing categories', async () => {
  const { context } = contextWith(siteHandler({ menu: { code: 0, data: [{ kindId: 'x' }] } }));
  const output = await reader(context).categories();
  assert.equal(output.state, 'failure');
  assert.equal(output.complete, false);
  assert.deepEqual(output.items, []);
});

test('official large category identifiers survive discovery and the room query', async()=>{
  const kindId=100_000_007;
  const {context,calls}=contextWith(siteHandler({menu:{code:0,data:[{kindId,kindName:'学校分类'}]},reserve:{code:0,count:1,data:[{kindId,devId:100_000_021,devName:'研讨间'}]}}));
  const spaces=reader(context);
  const [category]=(await spaces.categories()).items;
  assert.equal(category.kindId,kindId);
  const rooms=await spaces.availability({date:'2026-12-04',kindId:category.kindId});
  assert.equal(rooms.items[0].kindId,kindId);
  assert(calls.some(call=>call.url&&new URL(call.url).searchParams.get('kindIds')===String(kindId)));
});

test('navigation to an identity provider is reported as not connected', async () => {
  const fakePage = page({ finalUrl: 'https://passport.ustc.edu.cn/login?service=example' });
  const { context, calls } = contextWith(siteHandler({ info: ANONYMOUS }), { page: fakePage });
  const output = await reader(context).availability({ date: '2026-12-04', kindId: 1 });
  assert.equal(output.state, 'not_connected');
  assert.deepEqual(output.items, []);
  assert.deepEqual(paths(calls), ['/ic-web/auth/userInfo', '/ic-web/auth/address']);
  assert.equal(fakePage.state.closed, true);
});

test('a CAS login form inside an iframe ends the attempt without further polling', async () => {
  for (const host of ['id.ustc.edu.cn', 'passport.ustc.edu.cn']) {
    let waits = 0;
    let reads = 0;
    const fakePage = page({
      finalUrl: `https://${host}/cas/login`,
      waitForTimeout: async () => { waits++; },
      passwordFrames: [false, true]
    });
    const { context, calls } = contextWith((url) => {
      if (new URL(url).pathname === '/ic-web/auth/userInfo') reads += 1;
      return siteHandler({ info: ANONYMOUS })(url);
    }, { page: fakePage });
    assert.equal((await reader(context).categories()).state, 'not_connected');
    // The form is visible as soon as the page lands, so the platform API is
    // read once (the session probe) and never polled again.
    assert.deepEqual(paths(calls), ['/ic-web/auth/userInfo', '/ic-web/auth/address']);
    assert.equal(reads, 1);
    assert.equal(waits, 0);
  }
});

test('a page that lingers on the identity host while the redirect is in flight is not a login wall', async () => {
  let reads = 0;
  let polls = 0;
  let signedIn = false;
  const fakePage = page({
    finalUrl: 'https://passport.ustc.edu.cn/login?service=example',
    waitForTimeout: async () => {
      polls += 1;
      // The CAS redirect back to the official host takes far longer than
      // three polls; the session only exists once the API reports code 0.
      if (polls >= 6) {
        fakePage.state.url = ENTRY;
        signedIn = true;
      }
    }
  });
  const { context, calls } = contextWith((url) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/ic-web/auth/userInfo') {
      reads += 1;
      return json(signedIn ? { code: 0, data: { logonName: PRIVATE } } : ANONYMOUS);
    }
    if (parsed.pathname === '/ic-web/auth/address') return json({ code: 0, data: SSO_ENTRY });
    if (parsed.pathname === '/ic-web/roomMenu') return json({ code: 0, data: MENU_ROWS });
    assert.fail(`unexpected request ${url}`);
  }, { page: fakePage });

  const output = await reader(context).categories();
  assert.equal(output.state, 'ok');
  assert.deepEqual(output.items, only(MENU_ROWS));
  assert.equal(polls, 6);
  assert.equal(reads, 8);
  assert.deepEqual(paths(calls).slice(-1), ['/ic-web/roomMenu']);
});

test('a transient read failure during verification does not end the session attempt', async () => {
  let reads = 0;
  const fakePage = page({ waitForTimeout: async () => {} });
  const { context } = contextWith((url) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/ic-web/auth/userInfo') {
      reads += 1;
      if (reads === 1) return json(ANONYMOUS);
      if (reads === 2) return json(null, { status: 500 });
      return json({ code: 0, data: { logonName: PRIVATE } });
    }
    if (parsed.pathname === '/ic-web/auth/address') return json({ code: 0, data: SSO_ENTRY });
    if (parsed.pathname === '/ic-web/roomMenu') return json({ code: 0, data: MENU_ROWS });
    assert.fail(`unexpected request ${url}`);
  }, { page: fakePage });

  assert.equal((await reader(context).categories()).state, 'ok');
  assert.equal(reads, 3);
});

test('the platform auth chain may pass over http on the official host', async () => {
  let reads = 0;
  const fakePage = page({
    finalUrl: 'http://ic.lib.ustc.edu.cn/authcenter/doAuth/abc',
    waitForTimeout: async () => {}
  });
  const { context } = contextWith((url) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/ic-web/auth/userInfo') {
      reads += 1;
      return json(reads === 1 ? ANONYMOUS : { code: 0, data: { logonName: PRIVATE } });
    }
    if (parsed.pathname === '/ic-web/auth/address') return json({ code: 0, data: SSO_ENTRY });
    if (parsed.pathname === '/ic-web/roomMenu') return json({ code: 0, data: MENU_ROWS });
    assert.fail(`unexpected request ${url}`);
  }, { page: fakePage });

  assert.equal((await reader(context).categories()).state, 'ok');
});

test('a redirect chain that outlives the navigation timeout still establishes the session', async () => {
  let reads = 0;
  let signedIn = false;
  const timeout = new Error('page.goto: Timeout 15000ms exceeded.');
  timeout.name = 'TimeoutError';
  const fakePage = page({
    finalUrl: 'https://id.ustc.edu.cn/cas/login?service=example',
    gotoError: timeout,
    waitForTimeout: async () => { signedIn = true; }
  });
  const { context } = contextWith((url) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/ic-web/auth/userInfo') {
      reads += 1;
      return json(signedIn ? { code: 0, data: { logonName: PRIVATE } } : ANONYMOUS);
    }
    if (parsed.pathname === '/ic-web/auth/address') return json({ code: 0, data: SSO_ENTRY });
    if (parsed.pathname === '/ic-web/roomMenu') return json({ code: 0, data: MENU_ROWS });
    assert.fail(`unexpected request ${url}`);
  }, { page: fakePage });

  // The page keeps running the CAS redirect after goto gave up; the session
  // is accepted once the platform API reports code 0.
  assert.equal((await reader(context).categories()).state, 'ok');
  assert.equal(fakePage.state.closed, true);
});

test('a navigation timeout on an unrelated host is still a failure', async () => {
  const timeout = new Error('page.goto: Timeout 15000ms exceeded.');
  timeout.name = 'TimeoutError';
  const fakePage = page({ finalUrl: 'https://evil.example/', gotoError: timeout });
  const { context } = contextWith(siteHandler({ info: ANONYMOUS }), { page: fakePage });
  assert.equal((await reader(context).categories()).state, 'failure');
});

test('a page on an unrelated host is a failure, not a login wall', async () => {
  const fakePage = page({ finalUrl: 'https://evil.example/', waitForTimeout: async () => {} });
  const { context, calls } = contextWith(siteHandler({ info: ANONYMOUS }), { page: fakePage });
  assert.equal((await reader(context).categories()).state, 'failure');
  assert.deepEqual(paths(calls), ['/ic-web/auth/userInfo', '/ic-web/auth/address']);
});

test('an exhausted budget is a timeout, never a claim that the account is signed out', async () => {
  const flaky = page({ waitForTimeout: async () => { throw new Error('page detached'); } });
  const flakyContext = contextWith((url) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/ic-web/auth/userInfo') return json(null, { status: 500 });
    if (parsed.pathname === '/ic-web/auth/address') return json({ code: 0, data: SSO_ENTRY });
    assert.fail(`unexpected request ${url}`);
  }, { page: flaky }).context;
  const flakyOutput = await reader(flakyContext).categories();
  assert.equal(flakyOutput.state, 'failure');
  assert.equal(flakyOutput.reason, 'timeout');

  // A 300 answer while the login chain is still in flight says nothing about
  // the account; only a visible login form reports not connected.
  const anonymous = page({ waitForTimeout: async () => { throw new Error('page detached'); } });
  const anonymousContext = contextWith(siteHandler({ info: ANONYMOUS }), { page: anonymous }).context;
  const anonymousOutput = await reader(anonymousContext).categories();
  assert.equal(anonymousOutput.state, 'failure');
  assert.equal(anonymousOutput.reason, 'timeout');
});

test('an aborted navigation that lands on an identity host is not connected', async () => {
  const fakePage = page({
    finalUrl: 'https://id.ustc.edu.cn/cas/login?service=example',
    gotoError: new Error('navigation aborted')
  });
  const { context } = contextWith(siteHandler({ info: ANONYMOUS }), { page: fakePage });
  const output = await reader(context).categories();
  assert.equal(output.state, 'not_connected');
  assert.equal(fakePage.state.closed, true);
});

test('a navigation failure on the official entry is a failure', async () => {
  const fakePage = page({ gotoError: new Error('network down') });
  const { context } = contextWith(siteHandler({ info: ANONYMOUS }), { page: fakePage });
  const output = await reader(context).categories();
  assert.equal(output.state, 'failure');
  assert.equal(fakePage.state.closed, true);
});

test('an anonymous platform session is not connected and stops before the menu', async () => {
  const fakePage = page();
  const { context, calls } = contextWith(siteHandler({
    info: { code: 300, data: null }
  }), { page: fakePage });
  const output = await reader(context).categories();
  assert.equal(output.state, 'not_connected');
  assert.deepEqual(paths(calls), [
    '/ic-web/auth/userInfo',
    '/ic-web/auth/address',
    '/ic-web/auth/userInfo'
  ]);
  assert.equal(fakePage.state.closed, true);
});

test('HTTP authentication responses from userInfo are not connected', async () => {
  const fakePage = page();
  const { context } = contextWith(() => json(null, { status: 401 }), { page: fakePage });
  const output = await reader(context).categories();
  assert.equal(output.state, 'not_connected');
});

test('code 0 with a null user is a failure, not a signed-in session', async () => {
  const { context } = contextWith(siteHandler({ info: { code: 0, data: null } }));
  const output = await reader(context).categories();
  assert.equal(output.state, 'failure');
  assert.deepEqual(paths([]), []);
});

test('an HTML login page is not connected and unrelated markup is a failure', async () => {
  const login = contextWith(() => json('<html><title>统一身份认证</title>登录</html>')).context;
  assert.equal((await reader(login).categories()).state, 'not_connected');

  const unrelated = contextWith(() => json('<html>maintenance</html>')).context;
  assert.equal((await reader(unrelated).categories()).state, 'failure');
});

test('availability maps occupancy, rules and opening data while dropping other people', async () => {
  const reserve = {
    code: 0,
    count: 2,
    data: [
      {
        devId: 101,
        devName: '研讨间 A',
        kindId: 1,
        kindName: '小型讨论室',
        labName: '西区图书馆',
        minUser: 3,
        maxUser: 8,
        openStart: '08:00',
        openEnd: '22:00',
        openTimes: [{ openStartTime: '08:00', openEndTime: '22:00', extra: PRIVATE }],
        openState: 1,
        devStatus: 1,
        onlyView: 0,
        resvInfo: [
          {
            startTime: '2026-12-04 14:00',
            endTime: '2026-12-04 15:00',
            resvBeginTime: '2026-12-04 14:00',
            resvEndTime: '2026-12-04 15:00',
            resvName: PRIVATE,
            resvPhone: PRIVATE,
            certNo: PRIVATE
          }
        ],
        resvRule: {
          minResvTime: 60,
          maxResvTime: 240,
          earliestResvTime: 0,
          latestResvTime: 24,
          cancelTime: 30,
          timeInterval: 30,
          secret: PRIVATE
        },
        resvUser: PRIVATE
      },
      {
        devId: 102,
        devName: '研讨间 B',
        kindId: 1,
        kindName: '小型讨论室',
        labName: '西区图书馆',
        minUser: 2,
        maxUser: 4,
        openStart: '08:00',
        openEnd: '22:00',
        openState: 2,
        devStatus: 1,
        onlyView: 1
      }
    ]
  };
  const fakePage = page();
  const { context, calls } = contextWith(siteHandler({ reserve }), { page: fakePage });
  const output = await reader(context).availability({ date: '2026-12-04', kindId: 1 });

  assert.equal(output.state, 'ok');
  assert.equal(output.date, '2026-12-04');
  assert.equal(output.kindId, 1);
  assert.equal(output.page, 1);
  assert.equal(output.limit, 20);
  assert.equal(output.total, 2);
  assert.equal(output.nextPage, null);
  assert.equal(output.complete, true);
  assert.equal(output.timeZone, 'Asia/Shanghai');
  assert.match(output.occupancyNote, /实时占用情况/);

  assert.equal(output.items.length, 2);
  assert.deepEqual(output.items[0], {
    devId: 101,
    devName: '研讨间 A',
    kindId: 1,
    kindName: '小型讨论室',
    labName: '西区图书馆',
    minUser: 3,
    maxUser: 8,
    openStart: '08:00',
    openEnd: '22:00',
    openTimes: [{ openStartTime: '08:00', openEndTime: '22:00' }],
    openState: 1,
    devStatus: 1,
    onlyView: 0,
    occupancyKnown: true,
    occupied: [
      {
        startTime: '2026-12-04 14:00',
        endTime: '2026-12-04 15:00',
        resvBeginTime: '2026-12-04 14:00',
        resvEndTime: '2026-12-04 15:00'
      }
    ],
    rules: {
      minResvTime: 60,
      maxResvTime: 240,
      earliestResvTime: 0,
      latestResvTime: 24,
      cancelTime: 30,
      timeInterval: 30
    },
    ruleSummary: [
      '单次预约时长 60–240 分钟',
      '最晚须在开始前 24 分钟预约',
      '起止时间粒度 30 分钟'
    ]
  });
  assert.equal(output.items[1].occupancyKnown, false);
  assert.deepEqual(output.items[1].occupied, []);
  assert.equal(Object.hasOwn(output.items[1], 'available'), false);
  assert.equal(output.items[1].rules, null);
  assert.deepEqual(output.items[1].ruleSummary, []);

  assert.doesNotMatch(JSON.stringify(output), /must-not-leak/);

  const reserveCall = calls.find((call) => call.type === 'request'
    && new URL(call.url).pathname === '/ic-web/reserve');
  const params = new URL(reserveCall.url).searchParams;
  assert.equal(params.get('sysKind'), '1');
  assert.equal(params.get('resvDates'), '20261204');
  assert.equal(params.get('page'), '1');
  assert.equal(params.get('pageSize'), '20');
  assert.equal(params.get('kindIds'), '1');
  assert.equal(params.get('labId'), '');
  // The session was already established, so no page was opened for it.
  assert.deepEqual(fakePage.state.gotos, []);
  assert.equal(fakePage.state.closed, false);
});

test('an absent occupancy list is unknown and never reported as free', async () => {
  const reserve = {
    code: 0,
    count: 3,
    data: [
      { devId: 1, devName: '无占用字段', kindId: 1, resvInfo: null },
      { devId: 2, devName: '空占用列表', kindId: 1, resvInfo: [] },
      { devId: 3, devName: '损坏占用项', kindId: 1, resvInfo: [{ unknown: true }] }
    ]
  };
  const { context } = contextWith(siteHandler({ reserve }));
  const output = await reader(context).availability({ date: '2026-12-04', kindId: 1 });
  assert.equal(output.state, 'ok');
  assert.equal(output.items[0].occupancyKnown, false);
  assert.deepEqual(output.items[0].occupied, []);
  assert.equal(output.items[1].occupancyKnown, true);
  assert.deepEqual(output.items[1].occupied, []);
  assert.equal(output.items[2].occupancyKnown, false);
  assert.deepEqual(output.items[2].occupied, []);
  assert.doesNotMatch(JSON.stringify(output), /"available"|"free"/);
});

test('an empty availability page is empty and keeps the page envelope', async () => {
  const { context } = contextWith(siteHandler({
    reserve: { code: 0, count: 0, data: [] }
  }));
  const output = await reader(context).availability({ date: '2026-12-04', kindId: 1 });
  assert.equal(output.state, 'empty');
  assert.equal(output.complete, true);
  assert.deepEqual(output.items, []);
  assert.equal(output.total, 0);
  assert.equal(output.nextPage, null);
  assert.equal(output.date, '2026-12-04');
  assert.match(output.message, /没有/);
});

test('an empty page with a positive total is an upstream inconsistency, not empty', async () => {
  const { context } = contextWith(siteHandler({
    reserve: { code: 0, count: 5, data: [] }
  }));
  const output = await reader(context).availability({ date: '2026-12-04', kindId: 1 });
  assert.equal(output.state, 'failure');
  assert.equal(output.reason, 'inconsistent_count');
  assert.deepEqual(output.items, []);
});

test('pagination follows the reported total and stays within the requested page', async () => {
  const reserve = {
    code: 0,
    count: 45,
    data: [{ devId: 7, devName: '研讨间', kindId: 1 }]
  };
  const first = contextWith(siteHandler({ reserve })).context;
  const firstOutput = await reader(first).availability({
    date: '2026-12-04',
    kindId: 1,
    page: 1,
    limit: 20
  });
  assert.equal(firstOutput.nextPage, 2);

  const middle = contextWith(siteHandler({ reserve })).context;
  const middleOutput = await reader(middle).availability({
    date: '2026-12-04',
    kindId: 1,
    page: 2,
    limit: 20
  });
  assert.equal(middleOutput.nextPage, 3);

  const last = contextWith(siteHandler({ reserve })).context;
  const lastOutput = await reader(last).availability({
    date: '2026-12-04',
    kindId: 1,
    page: 3,
    limit: 20
  });
  assert.equal(lastOutput.nextPage, null);
});

test('numeric strings are accepted and normalized for tool arguments', async () => {
  const { context, calls } = contextWith(siteHandler({
    reserve: { code: 0, count: 1, data: [{ devId: 9, devName: '研讨间', kindId: 1 }] }
  }));
  const output = await reader(context).availability({
    date: ' 2026-12-04 ',
    kindId: '1',
    page: '2',
    limit: '5'
  });
  assert.equal(output.state, 'ok');
  assert.equal(output.kindId, 1);
  assert.equal(output.page, 2);
  assert.equal(output.limit, 5);
  const reserveCall = calls.find((call) => new URL(call.url).pathname === '/ic-web/reserve');
  const params = new URL(reserveCall.url).searchParams;
  assert.equal(params.get('page'), '2');
  assert.equal(params.get('pageSize'), '5');
  assert.equal(params.get('kindIds'), '1');
});

test('invalid dates and bounds are rejected before any school session is opened', async () => {
  const invalid = [
    {},
    null,
    { date: '2026-02-30', kindId: 1 },
    { date: '2026-13-01', kindId: 1 },
    { date: '2026-00-10', kindId: 1 },
    { date: '2026-2-04', kindId: 1 },
    { date: '2026-12-04x', kindId: 1 },
    { date: '20261204', kindId: 1 },
    { date: '2026-12-04', kindId: 0 },
    { date: '2026-12-04', kindId: -1 },
    { date: '2026-12-04', kindId: 1.5 },
    { date: '2026-12-04', kindId: '1x' },
    { date: '2026-12-04', kindId: 1, page: 0 },
    { date: '2026-12-04', kindId: 1, page: 101 },
    { date: '2026-12-04', kindId: 1, page: 1.5 },
    { date: '2026-12-04', kindId: 1, limit: 0 },
    { date: '2026-12-04', kindId: 1, limit: 51 },
    { date: '2026-12-04', kindId: 1, limit: '20x' }
  ];
  let opened = false;
  const spaces = createLibrarySpaces({
    withSchoolContext: async () => {
      opened = true;
      throw new Error('must not run');
    }
  });
  for (const value of invalid) {
    const output = await spaces.availability(value);
    assert.equal(output.state, 'invalid', JSON.stringify(value));
    assert.equal(output.reason, 'arguments');
    assert.deepEqual(output.items, []);
    assert.equal(output.complete, false);
  }
  assert.equal(opened, false);
});

test('an unknown kind id is rejected without reading the reservation list', async () => {
  const { context, calls } = contextWith(siteHandler({
    menu: { code: 0, data: [{ kindId: 1, kindName: '小型讨论室' }] }
  }));
  const output = await reader(context).availability({ date: '2026-12-04', kindId: 2 });
  assert.equal(output.state, 'invalid');
  assert.equal(output.reason, 'unknown_kind');
  assert.deepEqual(paths(calls), ['/ic-web/auth/userInfo', '/ic-web/roomMenu']);
  assert.equal(calls.some((call) => new URL(call.url).pathname === '/ic-web/reserve'), false);
});

test('upstream errors and malformed reservation data are failures', async () => {
  const httpError = contextWith(siteHandler({
    reserve: 'unavailable'
  })).context;
  const httpOutput = await reader(httpError).availability({ date: '2026-12-04', kindId: 1 });
  assert.equal(httpOutput.state, 'failure');

  const codeError = contextWith(siteHandler({
    reserve: { code: 500, data: null }
  })).context;
  const codeOutput = await reader(codeError).availability({ date: '2026-12-04', kindId: 1 });
  assert.equal(codeOutput.state, 'failure');

  const shapeError = contextWith(siteHandler({
    reserve: { code: 0, data: { rows: [] } }
  })).context;
  const shapeOutput = await reader(shapeError).availability({ date: '2026-12-04', kindId: 1 });
  assert.equal(shapeOutput.state, 'failure');
});

test('reservation service failures keep the query fields for the caller', async () => {
  const { context } = contextWith(siteHandler({ reserve: { code: 500, data: null } }));
  const output = await reader(context).availability({
    date: '2026-12-04',
    kindId: 1,
    page: 2,
    limit: 5
  });
  assert.equal(output.state, 'failure');
  assert.equal(output.date, '2026-12-04');
  assert.equal(output.kindId, 1);
  assert.equal(output.page, 2);
  assert.equal(output.limit, 5);
});

test('school accessor errors distinguish anonymous sessions from failures', async () => {
  const signedOut = createLibrarySpaces({
    withSchoolContext: async () => {
      const error = new Error('signed out');
      error.code = 'SCHOOL_NOT_CONNECTED';
      throw error;
    }
  });
  assert.equal((await signedOut.categories()).state, 'not_connected');
  assert.equal((await signedOut.availability({ date: '2026-12-04', kindId: 1 })).state, 'not_connected');

  const broken = createLibrarySpaces({
    withSchoolContext: async () => {
      throw new Error('integration failed');
    }
  });
  assert.equal((await broken.categories()).state, 'failure');

  const noContext = createLibrarySpaces({
    withSchoolContext: async (callback) => callback(null)
  });
  assert.equal((await noContext.categories()).state, 'not_connected');
  assert.equal((await noContext.availability({ date: '2026-12-04', kindId: 1 })).state, 'not_connected');

  const malformed = createLibrarySpaces({
    withSchoolContext: async (callback) => callback({})
  });
  assert.equal((await malformed.categories()).state, 'not_connected');
});

test('a scoped accessor that discards the callback value still returns the read result', async () => {
  const { context } = contextWith(siteHandler());
  const spaces = createLibrarySpaces({
    withSchoolContext: async (callback) => {
      await callback(context);
    }
  });
  assert.equal((await spaces.categories()).state, 'ok');
});

test('the callback runs inside the school-owned scope and is never closed by this reader', async () => {
  const { context } = contextWith(siteHandler());
  let inScope = false;
  let requestsInsideScope = 0;
  const request = context.request.get;
  context.request.get = async (...args) => {
    if (inScope) requestsInsideScope += 1;
    return request(...args);
  };
  const spaces = createLibrarySpaces({
    withSchoolContext: async (callback) => {
      inScope = true;
      try {
        return await callback(context);
      } finally {
        inScope = false;
      }
    }
  });
  assert.equal(inScope, false);
  assert.equal((await spaces.categories()).state, 'ok');
  assert.equal(inScope, false);
  assert.equal(requestsInsideScope, 2);
});

test('a session that becomes ready during bounded polling is accepted', async () => {
  let infoCalls = 0;
  const handler = (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/ic-web/auth/userInfo') {
      infoCalls += 1;
      return infoCalls === 1
        ? json({ code: 300, data: null })
        : json({ code: 0, data: { logonName: PRIVATE } });
    }
    if (parsed.pathname === '/ic-web/auth/address') return json({ code: 0, data: SSO_ENTRY });
    if (parsed.pathname === '/ic-web/roomMenu') return json({ code: 0, data: MENU_ROWS });
    assert.fail(`unexpected request ${url}`);
  };
  const fakePage = page({ waitForTimeout: async () => {} });
  const { context } = contextWith(handler, { page: fakePage });
  const output = await reader(context).categories();
  assert.equal(output.state, 'ok');
  assert.equal(infoCalls, 2);
  assert.equal(fakePage.state.closed, true);
});

test('unreadable open windows are null and an explicit empty list stays empty', async () => {
  const reserve = {
    code: 0,
    count: 2,
    data: [
      { devId: 1, devName: '损坏开放时间', kindId: 1, openTimes: [{ unknown: true }] },
      { devId: 2, devName: '空开放时间', kindId: 1, openTimes: [] }
    ]
  };
  const { context } = contextWith(siteHandler({ reserve }));
  const output = await reader(context).availability({ date: '2026-12-04', kindId: 1 });
  assert.equal(output.items[0].openTimes, null);
  assert.deepEqual(output.items[1].openTimes, []);
});

test('the next page is not advertised beyond the bounded page range', async () => {
  const reserve = {
    code: 0,
    count: 1_000_000,
    data: [{ devId: 7, devName: '研讨间', kindId: 1 }]
  };
  const { context } = contextWith(siteHandler({ reserve }));
  const output = await reader(context).availability({
    date: '2026-12-04',
    kindId: 1,
    page: 100,
    limit: 50
  });
  assert.equal(output.state, 'ok');
  assert.equal(output.total, 1_000_000);
  assert.equal(output.nextPage, null);
});

test('createLibrarySpaces requires a school accessor', () => {
  assert.throws(() => createLibrarySpaces({}), TypeError);
  assert.throws(() => createLibrarySpaces(), TypeError);
});

test('ruleSummary explains openState 0 and earliestResvTime 2880 clearly', async () => {
  const reserve = {
    code: 0,
    count: 1,
    data: [
      {
        devId: 109,
        devName: '研讨间 X',
        kindId: 1,
        openStart: '00:00',
        openEnd: '00:00',
        openTimes: [],
        openState: 0,
        resvInfo: [],
        resvRule: { minResvTime: 30, maxResvTime: 240, earliestResvTime: 2880, latestResvTime: 0, timeInterval: 30 }
      }
    ]
  };
  const { context } = contextWith(siteHandler({ reserve }));
  const output = await reader(context).availability({ date: '2026-12-04', kindId: 1 });
  assert.deepEqual(output.items[0].ruleSummary, [
    '当天开放时段为空或 openState 为 0，可能未开放预约，请以官方页面为准',
    '单次预约时长 30–240 分钟',
    '最多可提前 2880 分钟（约 48 小时）预约',
    '起止时间粒度 30 分钟'
  ]);
});

test('openSession coalesces concurrent callers and allows an in-flight SSO redirect to settle', async () => {
  let infoCalls = 0;
  let newPageCalls = 0;
  let settled = false;
  let urlNow = 'https://passport.ustc.edu.cn/login?service=x';
  const fakePage = {
    url: () => urlNow,
    async goto() {},
    async route() {},
    async waitForTimeout() {
      settled = true;
      urlNow = 'https://ic.lib.ustc.edu.cn/';
    },
    async close() {}
  };
  const context = {
    async newPage() {
      newPageCalls += 1;
      return fakePage;
    },
    request: {
      async get(rawUrl) {
        const parsed = new URL(rawUrl);
        if (parsed.pathname === '/ic-web/auth/userInfo') {
          infoCalls += 1;
          return settled
            ? json({ code: 0, data: { logonName: PRIVATE } })
            : json({ code: 300, data: null });
        }
        if (parsed.pathname === '/ic-web/auth/address') return json({ code: 0, data: SSO_ENTRY });
        if (parsed.pathname === '/ic-web/roomMenu') return json({ code: 0, data: MENU_ROWS });
        if (parsed.pathname === '/ic-web/reserve') return json({ code: 0, count: 1, data: [{ devId: 101, devName: '101', kindId: 1 }] });
        assert.fail(`unexpected request ${rawUrl}`);
      }
    }
  };
  const spaces = reader(context);
  const [cats, avail] = await Promise.all([
    spaces.categories(),
    spaces.availability({ date: '2026-12-04', kindId: 1 })
  ]);
  assert.equal(cats.state, 'ok');
  assert.equal(avail.state, 'ok');
  assert.equal(newPageCalls, 1);
  // One probe for the coalesced session, then the two reads that follow the
  // SSO redirect while the page was still on the identity host.
  assert.equal(infoCalls, 3);
});

test('a session that is already valid is never reopened by a later call', async () => {
  let infoCalls = 0;
  let newPageCalls = 0;
  const context = {
    async newPage() {
      newPageCalls += 1;
      throw new Error('a valid session must not open a page');
    },
    request: {
      async get(rawUrl) {
        const parsed = new URL(rawUrl);
        if (parsed.pathname === '/ic-web/auth/userInfo') {
          infoCalls += 1;
          return json({ code: 0, data: { logonName: PRIVATE } });
        }
        if (parsed.pathname === '/ic-web/roomMenu') return json({ code: 0, data: MENU_ROWS });
        assert.fail(`unexpected request ${rawUrl}`);
      }
    }
  };
  const spaces = reader(context);
  assert.equal((await spaces.categories()).state, 'ok');
  assert.equal((await spaces.categories()).state, 'ok');
  assert.equal(newPageCalls, 0);
  assert.equal(infoCalls, 2);
});
