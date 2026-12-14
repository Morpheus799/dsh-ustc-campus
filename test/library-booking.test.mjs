import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createLibraryBooking, LIBRARY_BOOKING_STATES } from '../src/library-booking.mjs';
import { createAccountLifecycle } from '../src/account-lifecycle.mjs';
import { createLibraryApprovals } from '../src/library-approvals.mjs';

const ORIGIN = 'https://ic.lib.ustc.edu.cn';
const ENTRY = `${ORIGIN}/`;
const NOW = Date.parse('2026-12-02T10:00:00+08:00');
const BEGIN = '2026-12-04 14:00';
const END = '2026-12-04 15:30';

const ROOM = {
  devId: 101,
  devName: '西区图书馆研讨间 A',
  kindId: 1,
  kindName: '小型讨论室',
  labName: '三层',
  minUser: 2,
  maxUser: 6,
  openStart: '08:00',
  openEnd: '22:00',
  openTimes: [{ openStartTime: '08:00', openEndTime: '22:00' }],
  openState: 0,
  devStatus: 0,
  onlyView: 0,
  resvInfo: [],
  resvRule: {
    minResvTime: 30,
    maxResvTime: 240,
    earliestResvTime: 10_080,
    latestResvTime: 0,
    timeInterval: 30,
    cancelTime: 30
  }
};

function json(body, { status = 200 } = {}) {
  return {
    status: () => status,
    headers: () => ({ 'content-type': 'application/json;charset=utf-8' }),
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    dispose: async () => {}
  };
}

function reservation(overrides = {}) {
  return {
    uuid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    appAccNo: 'U1',
    testName: '小组讨论',
    resvBeginTime: '2026-12-04 14:00:00',
    resvEndTime: '2026-12-04 15:30:00',
    resvStatus: 1,
    resvDevInfoList: [{ devId: 101, devName: '研讨间 A', roomName: 'A', labName: '三层' }],
    resvMember: ['U1', 'U2'],
    memo: 'private-memo',
    phone: '13800000000',
    ...overrides
  };
}

function fakePage({ finalUrl = ENTRY, gotoStatus = 200, gotoError = null } = {}) {
  const state = { url: finalUrl, gotos: [], closed: false, guard: null };
  return {
    state,
    async goto(url, options) {
      state.gotos.push({ url, options });
      if (gotoError) throw gotoError;
      return { status: () => gotoStatus, url: () => state.url };
    },
    url: () => state.url,
    async close() {
      state.closed = true;
    },
    async route(pattern, handler) {
      state.routePattern = pattern;
      state.guard = handler;
    }
  };
}

function server(options = {}) {
  const state = {
    now: NOW,
    user: { code: 0, data: { accNo: 'U1', logonName: 'alice' } },
    rooms: [{ ...ROOM }],
    roomPages: null,
    roomCount: null,
    mineRows: [],
    minePages: null,
    mineCount: null,
    members: {
      bob: [{ logonName: 'bob', accNo: 'U2', status: 0, localstatus: 0 }]
    },
    config: [{ sysKey: 'resvCode', sysValue: '0' }],
    address: { code: 0, data: 'http://ic.lib.ustc.edu.cn/authcenter/toLoginPage?redirectUrl=x' },
    post: { code: 0 },
    postText: null,
    postStatus: 200,
    postThrow: null,
    onPost: null,
    fail: {},
    calls: [],
    ...options
  };
  state.calls = [];
  return state;
}

function route(state, url, method) {
  const path = url.pathname;
  const failure = state.fail[path];
  if (failure) return json(failure.body ?? null, { status: failure.status ?? 500 });
  if (path === '/ic-web/auth/userInfo') return json(state.user);
  if (path === '/ic-web/auth/address') return json(state.address);
  if (path === '/ic-web/reserve/resvInfo') {
    const page = Number(url.searchParams.get('page'));
    if (state.minePages) {
      return json({
        code: 0,
        count: state.mineCount ?? state.minePages.flat().length,
        data: state.minePages[page - 1] ?? []
      });
    }
    return json({ code: 0, count: state.mineRows.length, data: state.mineRows });
  }
  if (path === '/ic-web/account/getMembers') {
    const key = (url.searchParams.get('key') || '').toLowerCase();
    const value = state.members[key];
    return json({ code: 0, data: Array.isArray(value) ? value : (value ? [value] : []) });
  }
  if (path === '/ic-web/sysConfig/public') return json({ code: 0, data: state.config });
  if (path === '/ic-web/reserve' && method === 'GET') {
    const page = Number(url.searchParams.get('page'));
    if (state.roomPages) {
      return json({
        code: 0,
        count: state.roomCount ?? state.roomPages.flat().length,
        data: state.roomPages[page - 1] ?? []
      });
    }
    return json({ code: 0, count: state.rooms.length, data: state.rooms });
  }
  throw new Error(`unexpected ${method} ${url}`);
}

function contextFor(state, { page = null } = {}) {
  const calls = [];
  const context = {
    request: {
      async get(url, options = {}) {
        calls.push({ type: 'get', url, options });
        return route(state, new URL(url), 'GET');
      },
      async post(url, options = {}) {
        calls.push({ type: 'post', url, options });
        if (state.postThrow) throw state.postThrow;
        if (state.postStatus !== 200) return json(state.post, { status: state.postStatus });
        if (state.onPost) await state.onPost(state);
        if (state.postText !== null) {
          return { status: () => 200, text: async () => state.postText, dispose: async () => {} };
        }
        return json(state.post);
      }
    }
  };
  if (page) context.newPage = async () => calls.push({ type: 'newPage' }) && page;
  return { context, calls };
}

function bookingFor(state, options = {}) {
  const { context, calls } = contextFor(state, options);
  const booking = createLibraryBooking({
    withSchoolContext: async (callback) => callback(context),
    now: () => state.now,
    dataDir: options.dataDir ?? null
  });
  return { booking, calls };
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-booking-'));
}

function planFile(dir) {
  return join(dir, 'library-booking', 'plans.json');
}

function writePlanFile(dir, value) {
  mkdirSync(join(dir, 'library-booking'), { recursive: true });
  writeFileSync(planFile(dir), typeof value === 'string' ? value : JSON.stringify(value));
}

function input(overrides = {}) {
  return {
    kindId: 1,
    devId: 101,
    begin: BEGIN,
    end: END,
    title: '小组讨论',
    participants: ['bob'],
    ...overrides
  };
}

function gets(calls) {
  return calls.filter((call) => call.type === 'get').map((call) => new URL(call.url));
}

function posts(calls) {
  return calls.filter((call) => call.type === 'post');
}

function participantsOf(count) {
  const members = {};
  const names = [];
  for (let index = 1; index <= count; index += 1) {
    const name = `peer${index}`;
    names.push(name);
    members[name] = [{ logonName: name, accNo: `P${index}`, status: 0, localstatus: 0 }];
  }
  return { members, names };
}

test('prepare freezes an exact plan without writing and exposes no private fields', async () => {
  const state = server();
  const { booking, calls } = bookingFor(state);
  const output = await booking.prepare(input({ participants: ['bob', 'BOB'] }));

  assert.equal(output.state, 'ready');
  assert.equal(output.campus, '西区图书馆');
  assert.equal(output.operation, 'reserve');
  assert.equal(output.timeZone, 'Asia/Shanghai');
  assert.match(output.planId, /^[0-9a-f-]{36}$/);
  assert.match(output.digest, /^[0-9a-f]{64}$/);
  assert.equal(output.requestSent, false);
  assert.equal(output.accepted, null);
  assert.equal(output.requiresUserAction, false);
  assert.equal(output.untrustedContent, true);
  assert.equal(output.plan.requiresConfirmation, true);
  assert.equal(output.plan.people, 2);
  assert.deepEqual(output.plan.participants, ['bob']);
  assert.equal(output.plan.begin, BEGIN);
  assert.equal(output.plan.end, END);
  assert.equal(output.plan.purpose, '小组讨论');
  assert.equal(output.plan.resource.devId, 101);
  assert.equal(output.plan.resource.devName, '西区图书馆研讨间 A');
  assert.equal(output.plan.resource.minUser, 2);

  assert.deepEqual(gets(calls).map((url) => url.pathname), [
    '/ic-web/auth/userInfo',
    '/ic-web/account/getMembers',
    '/ic-web/reserve',
    '/ic-web/reserve/resvInfo'
  ]);
  assert.equal(posts(calls).length, 0);

  const availability = gets(calls)[2];
  assert.equal(availability.searchParams.get('resvDates'), '20261204');
  assert.equal(availability.searchParams.get('kindIds'), '1');
  assert.equal(availability.searchParams.get('sysKind'), '1');
  assert.equal(availability.searchParams.get('pageSize'), '50');
  assert.equal(availability.searchParams.get('labId'), '');

  const mine = gets(calls)[3];
  assert.equal(mine.searchParams.get('beginDate'), '2026-12-04');
  assert.equal(mine.searchParams.get('endDate'), '2026-12-04');
  assert.equal(mine.searchParams.get('needStatus'), '0');
  assert.equal(mine.searchParams.get('pageNum'), '50');
  assert.equal(mine.searchParams.get('orderKey'), 'gmt_create');
  assert.equal(mine.searchParams.get('orderModel'), 'desc');

  const text = JSON.stringify(output);
  for (const secret of ['U1', 'alice', 'accNo', 'resvMember', 'private-memo', '13800000000']) {
    assert.doesNotMatch(text, new RegExp(secret));
  }

  const second = await booking.prepare(input());
  assert.equal(second.digest, output.digest);
  assert.notEqual(second.planId, output.planId);
  const changed = await booking.prepare(input({ title: '另一场讨论' }));
  assert.notEqual(changed.digest, output.digest);
});

test('changing accounts while a west booking waits for confirmation prevents the write', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { booking, calls } = bookingFor(server());
  const account = createAccountLifecycle({ clearDrafts: () => approvals.clear(), clearPersonalData() {} });
  const approvals = createLibraryApprovals({ libraryBooking: booking, account, refresh: () => assert.fail('unexpected refresh') });
  const { planId } = await approvals.prepare(input());
  const result = await approvals.confirm({ planId }, async (_kind, _text, signal) => {
    account.invalidate();
    assert.equal(signal.aborted, true);
    return 'approved';
  }, new AbortController().signal);
  assert.equal(result.state, 'expired');
  assert.equal(posts(calls).length, 0);
  assert.equal((await approvals.status({ planId })).state, 'expired');
});

test('invalid booking arguments are rejected before any school access', async () => {
  let opened = false;
  const booking = createLibraryBooking({
    withSchoolContext: async () => {
      opened = true;
      throw new Error('must not run');
    }
  });
  const cases = [
    {},
    input({ kindId: 0 }),
    input({ kindId: 1.5 }),
    input({ kindId: '1x' }),
    input({ devId: 0 }),
    input({ devId: 'x' }),
    input({ begin: '2026-12-04T14:00' }),
    input({ end: '2026-12-04 15:3' }),
    input({ begin: '2026-12-04 14:00', end: '2026-12-04 14:00' }),
    input({ begin: '2026-12-04 15:00', end: '2026-12-04 14:00' }),
    input({ begin: '2026-12-04 14:00', end: '2026-12-05 15:00' }),
    input({ begin: '2026-02-30 14:00' }),
    input({ begin: '2026-12-01 14:00' }),
    input({ title: '' }),
    input({ title: 'x'.repeat(101) }),
    input({ title: 'bad\u0000title' }),
    input({ participants: 'bob' }),
    input({ participants: ['bad account'] }),
    input({ participants: new Array(21).fill('bob') }),
    input({ participants: [7] })
  ];
  for (const value of cases) {
    const output = await booking.prepare(value);
    assert.equal(output.state, 'invalid', JSON.stringify(value));
    assert.equal(output.reason, 'arguments');
    assert.equal(output.planId, null);
    assert.equal(output.requestSent, false);
  }
  assert.equal(opened, false);
});

test('participants must resolve uniquely and active, while the signed-in account is implicit', async () => {
  const unknown = server();
  const unknownRun = bookingFor(unknown);
  const unknownPlan = await unknownRun.booking.prepare(input({ participants: ['nobody'] }));
  assert.equal(unknownPlan.state, 'invalid');
  assert.equal(unknownPlan.reason, 'participants');
  assert.deepEqual(gets(unknownRun.calls).map((url) => url.pathname), [
    '/ic-web/auth/userInfo',
    '/ic-web/account/getMembers'
  ]);

  const ambiguous = server();
  ambiguous.members.bob = [
    { logonName: 'bob', accNo: 'U2', status: 0, localstatus: 0 },
    { logonName: 'BOB', accNo: 'U3', status: 0, localstatus: 0 }
  ];
  assert.equal((await bookingFor(ambiguous).booking.prepare(input())).reason, 'participants');

  const inactive = server();
  inactive.members.bob = [{ logonName: 'bob', accNo: 'U2', status: 2 }];
  assert.equal((await bookingFor(inactive).booking.prepare(input())).reason, 'participants');

  const localInactive = server();
  localInactive.members.bob = [{ logonName: 'bob', accNo: 'U2', status: 0, localstatus: 2 }];
  assert.equal((await bookingFor(localInactive).booking.prepare(input())).reason, 'participants');

  const selfOnly = server({ rooms: [{ ...ROOM, minUser: 1 }] });
  const selfRun = await bookingFor(selfOnly).booking.prepare(input({ participants: ['alice'] }));
  assert.equal(selfRun.state, 'ready');
  assert.equal(selfRun.plan.people, 1);
  assert.deepEqual(selfRun.plan.participants, []);
  assert.equal(gets(selfOnly.calls).some((url) => url.pathname === '/ic-web/account/getMembers'), false);
});

test('resource and rule prechecks stop without inventing availability', async () => {
  async function attempt({ room = {}, members = null, participants = ['bob'], mine = null } = {}) {
    const state = server();
    state.rooms = [{ ...ROOM, ...room }];
    if (members) state.members = members;
    if (mine) state.mineRows = mine;
    const { booking, calls } = bookingFor(state);
    const output = await booking.prepare(input({ participants }));
    return { output, calls, state };
  }

  assert.equal((await attempt({ room: { devId: 999 } })).output.state, 'not_found');
  assert.deepEqual((await attempt({ room: { onlyView: 1 } })).output.reason, 'not_bookable');
  assert.deepEqual((await attempt({ room: { devStatus: 1 } })).output.reason, 'not_bookable');
  assert.equal((await attempt({ participants: [] })).output.reason, 'capacity');

  const six = participantsOf(6);
  assert.equal((await attempt({ members: six.members, participants: six.names })).output.reason, 'capacity');
  assert.equal((await attempt({ room: { openTimes: [{ openStartTime: '09:00', openEndTime: '12:00' }] } })).output.reason, 'outside_open_hours');
  assert.equal((await attempt({ room: { openTimes: [{ unknown: true }] } })).output.reason, 'rules_unreadable');
  assert.equal((await attempt({ room: { resvRule: { ...ROOM.resvRule, minResvTime: 120 } } })).output.reason, 'duration_rule');
  assert.equal((await attempt({ room: { resvRule: { ...ROOM.resvRule, maxResvTime: 60 } } })).output.reason, 'duration_rule');
  assert.equal((await attempt({ room: { resvRule: { ...ROOM.resvRule, earliestResvTime: 1000 } } })).output.reason, 'advance_rule');
  assert.equal((await attempt({ room: { resvRule: { ...ROOM.resvRule, latestResvTime: 4000 } } })).output.reason, 'advance_rule');
  assert.equal((await attempt({ room: { resvRule: { ...ROOM.resvRule, timeInterval: 60 } } })).output.reason, 'interval_rule');
  assert.equal((await attempt({ room: { resvRule: { ...ROOM.resvRule, maxResvTime: '60' } } })).output.reason, 'rules_unreadable');
  assert.equal((await attempt({ room: { resvInfo: [{ startTime: '14:30', endTime: '15:00' }] } })).output.reason, 'occupied');
  assert.equal((await attempt({ room: { resvInfo: [{ startTime: 'soon' }] } })).output.reason, 'occupancy_unreadable');

  const adjacent = await attempt({ room: { resvInfo: [{ startTime: '13:30', endTime: '14:00' }] } });
  assert.equal(adjacent.output.state, 'ready');
  assert.equal(posts(adjacent.calls).length, 0);

  // Real USTC 48h window: earliestResvTime=2880 (max 48h ahead), latestResvTime=0
  const ustcRule = { ...ROOM.resvRule, earliestResvTime: 2880, latestResvTime: 0 };
  const withinState = server();
  withinState.rooms = [{ ...ROOM, resvRule: ustcRule }];
  const within48h = await bookingFor(withinState).booking.prepare(input({
    begin: '2026-12-03 14:00',
    end: '2026-12-03 15:00'
  }));
  assert.equal(within48h.state, 'ready');
  const beyondState = server();
  beyondState.rooms = [{ ...ROOM, resvRule: ustcRule }];
  const beyond48h = await bookingFor(beyondState).booking.prepare(input({
    begin: '2026-12-06 14:00',
    end: '2026-12-06 15:00'
  }));
  assert.equal(beyond48h.state, 'not_bookable');
  assert.equal(beyond48h.reason, 'advance_rule');
  assert.equal(posts(beyondState.calls).length, 0);

  const past = server();
  const pastOut = await bookingFor(past).booking.prepare(input({
    begin: '2026-12-02 09:00',
    end: '2026-12-02 10:30'
  }));
  assert.equal(pastOut.state, 'not_bookable');
  assert.equal(pastOut.reason, 'advance_rule');
  assert.equal(posts(past.calls).length, 0);
});

test('confirm requires the exact digest and explicit authorization before any session work', async () => {
  const state = server();
  const { booking, calls } = bookingFor(state);
  const plan = await booking.prepare(input());
  const opened = calls.length;

  const missing = await booking.confirm({ planId: plan.planId, digest: plan.digest });
  assert.equal(missing.state, 'authorization_required');
  assert.equal(missing.reason, 'authorization_required');
  assert.equal(calls.length, opened);

  const wrong = await booking.confirm({ planId: plan.planId, digest: '0'.repeat(64), authorized: true });
  assert.equal(wrong.state, 'authorization_required');
  assert.equal(wrong.reason, 'digest_mismatch');
  assert.equal(calls.length, opened);

  const unknown = await booking.confirm({ planId: 'not-a-plan', digest: plan.digest, authorized: true });
  assert.equal(unknown.state, 'invalid');
  assert.equal(unknown.reason, 'plan_not_found');
  assert.equal(calls.length, opened);

  assert.equal(posts(calls).length, 0);
});

test('confirm submits once, then verifies only through the official personal records', async () => {
  const state = server({post:{code:'0'}});
  state.onPost = (current) => {
    current.mineRows.push(reservation());
  };
  const { booking, calls } = bookingFor(state);
  const plan = await booking.prepare(input());

  const output = await booking.confirm({
    planId: plan.planId,
    digest: plan.digest,
    authorized: true
  });

  assert.equal(output.state, 'verified');
  assert.equal(output.requestSent, true);
  assert.equal(output.accepted, true);
  assert.equal(output.requiresUserAction, false);
  assert.equal(output.planId, plan.planId);
  assert.equal(output.digest, plan.digest);
  assert.equal(output.plan.people, 2);
  assert.equal(output.reservation.id, reservation().uuid);
  assert.equal(output.reservation.title, '小组讨论');
  assert.equal(output.reservation.status, 1);
  assert.equal(output.reservation.resources[0].devId, 101);
  assert.match(output.message, /本人(?:官方)?预约记录/);
  assert.equal(output.review.kind,'official_portal');
  assert.equal(output.review.url,'https://ic.lib.ustc.edu.cn/');

  const sent = posts(calls);
  assert.equal(sent.length, 1);
  assert.equal(new URL(sent[0].url).pathname, '/ic-web/reserve');
  assert.equal(sent[0].options.maxRedirects, 0);
  assert.deepEqual(sent[0].options.data, {
    sysKind: 1,
    appAccNo: 'U1',
    memberKind: 2,
    resvBeginTime: '2026-12-04 14:00:00',
    resvEndTime: '2026-12-04 15:30:00',
    testName: '小组讨论',
    resvKind: 2,
    resvProperty: 0,
    appUrl: '',
    resvMember: ['U1', 'U2'],
    resvDev: [101],
    memo: '',
    captcha: '',
    addServices: []
  });

  assert.equal(gets(calls).filter((url) => url.pathname === '/ic-web/reserve/resvInfo').length, 3);
  const text = JSON.stringify(output);
  for (const secret of ['U1', 'U2', 'alice', 'accNo', 'resvMember', 'private-memo', '13800000000']) {
    assert.doesNotMatch(text, new RegExp(secret));
  }

  const replay = await booking.confirm({ planId: plan.planId, digest: plan.digest, authorized: true });
  assert.equal(replay.state, 'verified');
  assert.equal(posts(calls).length, 1);

  const status = await booking.status({ planId: plan.planId });
  assert.equal(status.state, 'verified');
  assert.equal(posts(calls).length, 1);
  state.user={code:0,data:{accNo:'different-student',logonName:'different'}};
  const foreign=await booking.status({planId:plan.planId});
  assert.equal(foreign.state,'not_connected');
  assert.equal(foreign.reservation,undefined);
  assert.equal(foreign.plan,undefined);
  assert.equal(posts(calls).length,1);
});

test('a reservation verification code is a distinct stop and never submits', async () => {
  const state = server();
  state.config = [{ sysKey: 'resvCode', sysValue: '1' }];
  const { booking, calls } = bookingFor(state);
  const plan = await booking.prepare(input());

  const output = await booking.confirm({ planId: plan.planId, digest: plan.digest, authorized: true });
  assert.equal(output.state, 'manual_verification_required');
  assert.equal(output.requiresUserAction, true);
  assert.equal(output.requestSent, false);
  assert.equal(output.accepted, null);
  assert.equal(output.reason, 'captcha_required');
  assert.match(output.message, /验证码/);
  assert.equal(output.review.url,ENTRY);
  assert.equal(posts(calls).length, 0);

  const again = await booking.confirm({ planId: plan.planId, digest: plan.digest, authorized: true });
  assert.equal(again.state, 'manual_verification_required');
  assert.equal(again.review.url,ENTRY);
  assert.equal(posts(calls).length, 0);
});

test('an existing identical reservation stops before a duplicate write', async () => {
  const state = server();
  const { booking, calls } = bookingFor(state);
  const plan = await booking.prepare(input());
  state.mineRows = [reservation()];

  const output = await booking.confirm({ planId: plan.planId, digest: plan.digest, authorized: true });
  assert.equal(output.state, 'state_changed');
  assert.equal(output.reason, 'already_exists');
  assert.equal(output.requestSent, false);
  assert.equal(posts(calls).length, 0);

  const ambiguous = server();
  const ambiguousRun = bookingFor(ambiguous);
  const ambiguousPlan = await ambiguousRun.booking.prepare(input());
  ambiguous.mineRows = [
    reservation({ uuid: 'uuid-one' }),
    reservation({ uuid: 'uuid-two' })
  ];
  const ambiguousOutput = await ambiguousRun.booking.confirm({
    planId: ambiguousPlan.planId,
    digest: ambiguousPlan.digest,
    authorized: true
  });
  assert.equal(ambiguousOutput.reason, 'ambiguous_existing');
  assert.equal(posts(ambiguousRun.calls).length, 0);
});

test('changed identity, resource, rules or occupancy invalidate the frozen plan', async () => {
  const identity = server();
  const identityRun = bookingFor(identity);
  const identityPlan = await identityRun.booking.prepare(input());
  identity.user = { code: 0, data: { accNo: 'U9', logonName: 'alice' } };
  const identityOut = await identityRun.booking.confirm({ planId: identityPlan.planId, digest: identityPlan.digest, authorized: true });
  assert.equal(identityOut.state, 'state_changed');
  assert.equal(identityOut.reason, 'identity_mismatch');
  assert.equal(posts(identityRun.calls).length, 0);

  const resource = server();
  const resourceRun = bookingFor(resource);
  const resourcePlan = await resourceRun.booking.prepare(input());
  resource.rooms = [{ ...ROOM, devStatus: 1 }];
  const resourceOut = await resourceRun.booking.confirm({ planId: resourcePlan.planId, digest: resourcePlan.digest, authorized: true });
  assert.equal(resourceOut.state, 'state_changed');
  assert.equal(resourceOut.reason, 'not_bookable');
  assert.equal(posts(resourceRun.calls).length, 0);

  const missing = server();
  const missingRun = bookingFor(missing);
  const missingPlan = await missingRun.booking.prepare(input());
  missing.rooms = [{ ...ROOM, devId: 999 }];
  const missingOut = await missingRun.booking.confirm({ planId: missingPlan.planId, digest: missingPlan.digest, authorized: true });
  assert.equal(missingOut.reason, 'resource_unavailable');

  const occupied = server();
  const occupiedRun = bookingFor(occupied);
  const occupiedPlan = await occupiedRun.booking.prepare(input());
  occupied.rooms = [{ ...ROOM, resvInfo: [{ startTime: '14:30', endTime: '15:00' }] }];
  const occupiedOut = await occupiedRun.booking.confirm({ planId: occupiedPlan.planId, digest: occupiedPlan.digest, authorized: true });
  assert.equal(occupiedOut.reason, 'occupied');
  assert.equal(posts(occupiedRun.calls).length, 0);
});

test('a transient read failure before the write keeps the plan ready', async () => {
  const state = server();
  state.onPost = (current) => current.mineRows.push(reservation());
  const { booking, calls } = bookingFor(state);
  const plan = await booking.prepare(input());
  state.fail['/ic-web/reserve/resvInfo'] = { status: 500 };

  const failed = await booking.confirm({ planId: plan.planId, digest: plan.digest, authorized: true });
  assert.equal(failed.state, 'failure');
  assert.equal(failed.requestSent, false);
  assert.equal(posts(calls).length, 0);

  delete state.fail['/ic-web/reserve/resvInfo'];
  const retried = await booking.confirm({ planId: plan.planId, digest: plan.digest, authorized: true });
  assert.equal(retried.state, 'verified');
  assert.equal(posts(calls).length, 1);
});

test('an uncertain submission is never re-posted and status can only read back', async () => {
  const state = server();
  state.postThrow = new Error('connection reset');
  const { booking, calls } = bookingFor(state);
  const plan = await booking.prepare(input());

  const first = await booking.confirm({ planId: plan.planId, digest: plan.digest, authorized: true });
  assert.equal(first.state, 'uncertain');
  assert.equal(first.requestSent, true);
  assert.equal(first.accepted, null);
  assert.match(first.message, /避免重复预约/);
  assert.equal(posts(calls).length, 1);

  const replay = await booking.confirm({ planId: plan.planId, digest: plan.digest, authorized: true });
  assert.equal(replay.state, 'uncertain');
  assert.equal(posts(calls).length, 1);

  const before = await booking.status({ planId: plan.planId });
  assert.equal(before.state, 'uncertain');
  assert.equal(posts(calls).length, 1);

  state.mineRows.push(reservation());
  const after = await booking.status({ planId: plan.planId });
  assert.equal(after.state, 'verified');
  assert.equal(after.accepted, true);
  assert.equal(after.reservation.id, reservation().uuid);
  assert.equal(posts(calls).length, 1);
});

test('HTTP and body failures during POST are uncertain; a platform refusal is definitive', async () => {
  const http = server();
  http.postStatus = 500;
  const httpRun = bookingFor(http);
  const httpPlan = await httpRun.booking.prepare(input());
  const httpOut = await httpRun.booking.confirm({ planId: httpPlan.planId, digest: httpPlan.digest, authorized: true });
  assert.equal(httpOut.state, 'uncertain');
  assert.equal(httpOut.requestSent, true);
  assert.equal(posts(httpRun.calls).length, 1);

  const malformed = server();
  malformed.postText = 'not json';
  const malformedRun = bookingFor(malformed);
  const malformedPlan = await malformedRun.booking.prepare(input());
  const malformedOut = await malformedRun.booking.confirm({ planId: malformedPlan.planId, digest: malformedPlan.digest, authorized: true });
  assert.equal(malformedOut.state, 'uncertain');
  assert.equal(posts(malformedRun.calls).length, 1);

  const oversized = server();
  oversized.postText = 'x'.repeat(100_001);
  const oversizedRun = bookingFor(oversized);
  const oversizedPlan = await oversizedRun.booking.prepare(input());
  const oversizedOut = await oversizedRun.booking.confirm({ planId: oversizedPlan.planId, digest: oversizedPlan.digest, authorized: true });
  assert.equal(oversizedOut.state, 'uncertain');

  const refused = server();
  refused.post = { code: 500, message: '<b>平台拒绝</b>' };
  const refusedRun = bookingFor(refused);
  const refusedPlan = await refusedRun.booking.prepare(input());
  const refusedOut = await refusedRun.booking.confirm({ planId: refusedPlan.planId, digest: refusedPlan.digest, authorized: true });
  assert.equal(refusedOut.state, 'rejected');
  assert.equal(refusedOut.requestSent, true);
  assert.equal(refusedOut.accepted, false);
  assert.equal(refusedOut.message, '平台拒绝');
  assert.doesNotMatch(JSON.stringify(refusedOut), /[<>]/);
  const refusedReplay = await refusedRun.booking.confirm({ planId: refusedPlan.planId, digest: refusedPlan.digest, authorized: true });
  assert.equal(refusedReplay.state, 'rejected');
  assert.equal(posts(refusedRun.calls).length, 1);
});

test('an accepted POST with a failed readback stays uncertain until records show it', async () => {
  const state = server();
  state.onPost = (current) => {
    current.fail['/ic-web/reserve/resvInfo'] = { status: 500 };
  };
  const { booking, calls } = bookingFor(state);
  const plan = await booking.prepare(input());

  const output = await booking.confirm({ planId: plan.planId, digest: plan.digest, authorized: true });
  assert.equal(output.state, 'uncertain');
  assert.equal(output.requestSent, true);
  assert.equal(output.accepted, null);
  assert.equal(posts(calls).length, 1);

  delete state.fail['/ic-web/reserve/resvInfo'];
  state.mineRows.push(reservation({ uuid: 'created-after-retry' }));
  const status = await booking.status({ planId: plan.planId });
  assert.equal(status.state, 'verified');
  assert.equal(status.reservation.id, 'created-after-retry');
  assert.equal(posts(calls).length, 1);
});

test('expired, unauthenticated and malformed sessions do not write', async () => {
  const expired = server();
  const expiredRun = bookingFor(expired);
  const expiredPlan = await expiredRun.booking.prepare(input());
  expired.now += 31 * 60_000;
  const expiredOut = await expiredRun.booking.confirm({ planId: expiredPlan.planId, digest: expiredPlan.digest, authorized: true });
  assert.equal(expiredOut.state, 'expired');
  assert.equal(posts(expiredRun.calls).length, 0);

  const signedOut = createLibraryBooking({
    withSchoolContext: async () => {
      const error = new Error('signed out');
      error.code = 'SCHOOL_NOT_CONNECTED';
      throw error;
    }
  });
  assert.equal((await signedOut.prepare(input())).state, 'not_connected');

  const anonymous = server();
  anonymous.user = { code: 300, data: null };
  assert.equal((await bookingFor(anonymous).booking.prepare(input())).state, 'not_connected');

  const noAccount = server();
  noAccount.user = { code: 0, data: { logonName: 'alice' } };
  assert.equal((await bookingFor(noAccount).booking.prepare(input())).state, 'failure');

  const lost = server();
  lost.onPost = (current) => current.mineRows.push(reservation());
  const lostRun = bookingFor(lost);
  const lostPlan = await lostRun.booking.prepare(input());
  lost.user = { code: 300, data: null };
  const lostOut = await lostRun.booking.confirm({ planId: lostPlan.planId, digest: lostPlan.digest, authorized: true });
  assert.equal(lostOut.state, 'not_connected');
  assert.equal(lostOut.requestSent, false);
  assert.equal(posts(lostRun.calls).length, 0);

  lost.user = { code: 0, data: { accNo: 'U1', logonName: 'alice' } };
  const recovered = await lostRun.booking.confirm({ planId: lostPlan.planId, digest: lostPlan.digest, authorized: true });
  assert.equal(recovered.state, 'verified');
  assert.equal(posts(lostRun.calls).length, 1);
});

test('room lookup and personal records are read through bounded pagination', async () => {
  const state = server();
  state.roomPages = [Array.from({ length: 50 }, (_, index) => ({ devId: index + 1, kindId: 1 })), [{ ...ROOM }]];
  state.roomCount = 51;
  state.minePages = [
    Array.from({ length: 50 }, (_, index) => ({ uuid: `old-${index}` })),
    [{ uuid: 'old-50' }]
  ];
  state.mineCount = 51;
  const { booking, calls } = bookingFor(state);
  const output = await booking.prepare(input());
  assert.equal(output.state, 'ready');
  const availability = gets(calls).filter((url) => url.pathname === '/ic-web/reserve');
  assert.equal(availability.length, 2);
  assert.equal(availability[1].searchParams.get('page'), '2');
  const mine = gets(calls).filter((url) => url.pathname === '/ic-web/reserve/resvInfo');
  assert.equal(mine.length, 2);
  assert.equal(mine[1].searchParams.get('page'), '2');

  const incomplete = server();
  incomplete.minePages = [Array.from({ length: 50 }, (_, index) => ({ uuid: `old-${index}` }))];
  incomplete.mineCount = 60;
  const incompleteOut = await bookingFor(incomplete).booking.prepare(input());
  assert.equal(incompleteOut.state, 'failure');
  assert.equal(incompleteOut.reason, 'records_incomplete');
});

test('official appointment history shows reservation state without exposing member data or writing', async()=>{
  const current=server({mineRows:[reservation({resvStatus:256})]});
  const {booking,calls}=bookingFor(current);
  const result=await booking.reservations({date:'2026-12-04'});
  assert.equal(result.state,'ok');
  assert.equal(result.items[0].id,reservation().uuid);
  assert.equal(result.items[0].status,256);
  assert.doesNotMatch(JSON.stringify(result),/U1|U2|private-memo|13800000000/);
  assert.equal(posts(calls).length,0);
  current.mineRows=[];
  assert.equal((await booking.reservations({date:'2026-12-04'})).state,'empty');
  current.minePages=[Array.from({length:50},(_,i)=>reservation({uuid:`row-${i}`})),[reservation({uuid:'row-0'})]];
  current.mineCount=51;
  const incomplete=await booking.reservations({date:'2026-12-04'});
  assert.equal(incomplete.complete,false);
  assert.equal(incomplete.reason,'incomplete');
  assert.equal(posts(calls).length,0);
});

test('west agenda shows confirmed bookings for the week, not pending, rejected or ended requests', async () => {
  const rows = [1, 1 | 256, 1 | 512, 1 | 128, 1 | 8192, 1024 | 2].map((resvStatus, i) =>
    reservation({ uuid: `booking-${i}`, resvStatus }));
  const { booking, calls } = bookingFor(server({ mineRows: rows }));
  const result = await booking.agenda({ from: '2026-11-30', through: '2026-12-06' });
  assert.deepEqual(result.entries.map(({ id, title, start, end }) => [id, title, (end - start) / 60_000]), [
    ['library_west_booking-0', '研讨间 A', 90], ['library_west_booking-5', '研讨间 A', 90]
  ]);
  const request = gets(calls).find(url => url.pathname.endsWith('/resvInfo'));
  assert.deepEqual([request.searchParams.get('beginDate'), request.searchParams.get('endDate')], ['2026-11-30', '2026-12-06']);
  assert.equal(posts(calls).length, 0);
});

test('an established session prepares without opening or guarding a page', async () => {
  const state = server();
  const page = fakePage();
  const { booking, calls } = bookingFor(state, { page });
  const output = await booking.prepare(input());
  assert.equal(output.state, 'ready');
  // The platform API already reports the session, so the browser is not used.
  assert.deepEqual(page.state.gotos, []);
  assert.equal(page.state.routePattern, undefined);
  assert.equal(page.state.closed, false);
  assert.equal(calls.filter((call) => call.type === 'newPage').length, 0);
  assert.equal(posts(calls).length, 0);
});

test('an anonymous session opens the official SSO URL under the guard and closes it', async () => {
  const state = server();
  state.user = { code: 300, data: null };
  const page = fakePage();
  const { booking, calls } = bookingFor(state, { page });
  const output = await booking.prepare(input());

  assert.equal(output.state, 'not_connected');
  assert.equal(output.requestSent, false);
  // The platform's own SSO URL is entered directly, over https; the heavy home
  // page is not.
  assert.deepEqual(page.state.gotos.map((entry) => entry.url), [
    state.address.data.replace('http://', 'https://')
  ]);
  assert.equal(page.state.gotos[0].options.waitUntil, 'commit');
  assert.equal(page.state.routePattern, '**/*');
  assert.equal(page.state.closed, true);
  assert.equal(calls.filter((call) => call.type === 'newPage').length, 1);
  assert.deepEqual(gets(calls).map((url) => url.pathname), [
    '/ic-web/auth/userInfo',
    '/ic-web/auth/address',
    '/ic-web/auth/userInfo'
  ]);
  assert.equal(posts(calls).length, 0);
});

test('an unreadable SSO address falls back to the official entry page', async () => {
  const state = server();
  state.user = { code: 300, data: null };
  state.address = { code: 500, data: null };
  const page = fakePage();
  const { booking } = bookingFor(state, { page });
  assert.equal((await booking.prepare(input())).state, 'not_connected');
  assert.deepEqual(page.state.gotos.map((entry) => entry.url), [ENTRY]);
  assert.equal(page.state.closed, true);
});

test('readback display text is plain text and drops fields outside the whitelist', async () => {
  const state = server();
  const title = '小组 <b>讨论</b>';
  state.onPost = (current) => current.mineRows.push(reservation({ testName: title }));
  const { booking } = bookingFor(state);
  const plan = await booking.prepare(input({ title }));
  assert.equal(plan.state, 'ready');

  const output = await booking.confirm({ planId: plan.planId, digest: plan.digest, authorized: true });
  assert.equal(output.state, 'verified');
  assert.equal(output.reservation.title, '小组 讨论');
  assert.doesNotMatch(JSON.stringify(output.reservation), /[<>]/);
  assert.doesNotMatch(JSON.stringify(output.reservation), /private-memo|13800000000|resvMember/);
});

test('status never opens a ready plan for writing and rejects unknown plans', async () => {
  const state = server();
  const { booking, calls } = bookingFor(state);
  const plan = await booking.prepare(input());
  const before = calls.length;
  const status = await booking.status({ planId: plan.planId });
  assert.equal(status.state, 'ready');
  assert.equal(calls.length, before);
  assert.equal((await booking.status({ planId: 'missing' })).state, 'invalid');
  assert.equal((await booking.status({ planId: 'missing' })).reason, 'plan_not_found');
});

test('durable uncertain plans survive restart and expose only own minimal recovery data', async () => {
  const dir = tempDir();
  try {
    const state = server();
    state.postThrow = new Error('network lost');
    const first = bookingFor(state, { dataDir: dir });
    const plan = await first.booking.prepare(input());
    const uncertain = await first.booking.confirm({
      planId: plan.planId,
      digest: plan.digest,
      authorized: true
    });
    assert.equal(uncertain.state, 'uncertain');

    const file = JSON.parse(readFileSync(planFile(dir), 'utf8'));
    assert.equal(file.version, 1);
    assert.equal(file.plans.length, 1);
    const stored = file.plans[0];
    assert.equal(stored.state, 'uncertain');
    assert.equal(stored.content.appAccNo, 'U1');
    assert.equal(stored.content.people, 2);
    assert.equal('members' in stored.content, false);
    assert.equal('accounts' in stored.content, false);
    assert.doesNotMatch(
      JSON.stringify(file),
      /bob|U2|alice|private-memo|13800000000|resvMember/
    );

    // Simulate a crash after the pre-send marker was written.
    file.plans[0].state = 'executing';
    writePlanFile(dir, file);

    const second = bookingFor(state, { dataDir: dir });
    const own = await second.booking.unresolved();
    assert.equal(own.state, 'ok');
    assert.equal(own.complete, true);
    assert.equal(own.items.length, 1);
    assert.equal(own.items[0].planId, plan.planId);
    assert.equal(own.items[0].state, 'uncertain');
    assert.deepEqual(own.items[0].resource, { devName: '西区图书馆研讨间 A', labName: '三层' });
    assert.equal(own.items[0].begin, BEGIN);
    assert.equal(own.items[0].end, END);
    assert.equal(own.items[0].purpose, '小组讨论');
    assert.equal(own.items[0].receiptCheck, 'available');
    assert.equal('digest' in own.items[0], false);
    assert.equal('appAccNo' in own.items[0], false);
    assert.doesNotMatch(JSON.stringify(own), /U1|U2|bob|alice|digest/);
    assert.equal(
      gets(second.calls).some((url) => url.pathname === '/ic-web/reserve/resvInfo'),
      false
    );

    state.user = { code: 0, data: { accNo: 'U9', logonName: 'other' } };
    const foreign = await second.booking.unresolved();
    assert.equal(foreign.state, 'ok');
    assert.deepEqual(foreign.items, []);

    const foreignStatus = await second.booking.status({ planId: plan.planId });
    assert.equal(foreignStatus.state, 'uncertain');
    assert.equal(foreignStatus.reason, 'identity_mismatch');
    assert.equal(foreignStatus.digest, null);
    assert.equal('plan' in foreignStatus, false);
    assert.equal(
      gets(second.calls).some((url) => url.pathname === '/ic-web/reserve/resvInfo'),
      false
    );

    const third = bookingFor(state, { dataDir: dir });
    const replay = await third.booking.confirm({
      planId: plan.planId,
      digest: plan.digest,
      authorized: true
    });
    assert.equal(replay.state, 'uncertain');
    assert.equal(replay.requestSent, true);
    assert.equal(posts(third.calls).length, 0);

    state.user = { code: 0, data: { accNo: 'U1', logonName: 'alice' } };
    state.mineRows.push(reservation({ uuid: 'restored-record' }));
    const status = await third.booking.status({ planId: plan.planId });
    assert.equal(status.state, 'verified');
    assert.equal(status.reservation.id, 'restored-record');
    assert.equal(posts(third.calls).length, 0);
    assert.deepEqual(JSON.parse(readFileSync(planFile(dir), 'utf8')).plans, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a malformed durable file fails closed and is never overwritten', async () => {
  const dir = tempDir();
  try {
    const corrupt = '{"version":1,"plans":';
    writePlanFile(dir, corrupt);
    const state = server();
    const run = bookingFor(state, { dataDir: dir });

    const blocked = await run.booking.prepare(input());
    assert.equal(blocked.state, 'failure');
    assert.equal(blocked.reason, 'durable_unreadable');
    assert.equal(posts(run.calls).length, 0);
    assert.equal(gets(run.calls).length, 0);
    assert.equal(readFileSync(planFile(dir), 'utf8'), corrupt);

    const validJsonBadEntry = tempDir();
    try {
      writePlanFile(validJsonBadEntry, { version: 1, plans: [{ id: 'not-a-plan' }] });
      const malformedRun = bookingFor(server(), { dataDir: validJsonBadEntry });
      const malformed = await malformedRun.booking.prepare(input());
      assert.equal(malformed.reason, 'durable_unreadable');
      assert.equal(posts(malformedRun.calls).length, 0);
    } finally {
      rmSync(validJsonBadEntry, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a ready plan cannot send when its durable file becomes unreadable', async () => {
  const dir = tempDir();
  try {
    const state = server();
    state.onPost = (current) => current.mineRows.push(reservation());
    const run = bookingFor(state, { dataDir: dir });
    const plan = await run.booking.prepare(input());
    assert.equal(plan.state, 'ready');

    writePlanFile(dir, 'not json');
    const blocked = await run.booking.confirm({
      planId: plan.planId,
      digest: plan.digest,
      authorized: true
    });
    assert.equal(blocked.state, 'failure');
    assert.equal(blocked.reason, 'durable_unreadable');
    assert.equal(blocked.requestSent, false);
    assert.equal(posts(run.calls).length, 0);
    assert.equal(readFileSync(planFile(dir), 'utf8'), 'not json');

    writePlanFile(dir, { version: 1, plans: [] });
    const fresh = bookingFor(state, { dataDir: dir });
    const replacement = await fresh.booking.prepare(input());
    assert.equal(replacement.state, 'ready');
    const verified = await fresh.booking.confirm({
      planId: replacement.planId,
      digest: replacement.digest,
      authorized: true
    });
    assert.equal(verified.state, 'verified');
    assert.equal(posts(fresh.calls).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a POST response without a usable code is uncertain and releases the lock', async () => {
  const state = server();
  state.post = { message: 'no code here' };
  const run = bookingFor(state);
  const plan = await run.booking.prepare(input());

  const first = await run.booking.confirm({
    planId: plan.planId,
    digest: plan.digest,
    authorized: true
  });
  assert.equal(first.state, 'uncertain');
  assert.equal(first.requestSent, true);
  assert.equal(first.accepted, null);

  const second = await run.booking.confirm({
    planId: plan.planId,
    digest: plan.digest,
    authorized: true
  });
  assert.equal(second.state, 'uncertain');
  assert.equal(second.reason, 'non_code');
  assert.equal(posts(run.calls).length, 1);

  const status = await run.booking.status({ planId: plan.planId });
  assert.equal(status.state, 'uncertain');
  assert.equal(posts(run.calls).length, 1);
});

test('an absent or unreadable captcha field fails closed', async () => {
  const absent = server();
  absent.config = [];
  const absentRun = bookingFor(absent);
  const absentPlan = await absentRun.booking.prepare(input());
  const absentOut = await absentRun.booking.confirm({
    planId: absentPlan.planId,
    digest: absentPlan.digest,
    authorized: true
  });
  assert.equal(absentOut.state, 'manual_verification_required');
  assert.equal(absentOut.reason, 'captcha_unknown');
  assert.equal(absentOut.requiresUserAction, true);
  assert.equal(posts(absentRun.calls).length, 0);
  assert.equal((await absentRun.booking.confirm({
    planId: absentPlan.planId,
    digest: absentPlan.digest,
    authorized: true
  })).state, 'manual_verification_required');
  assert.equal(posts(absentRun.calls).length, 0);

  const unreadable = server();
  unreadable.config = [{ sysKey: 'resvCode', sysValue: null }];
  const unreadableRun = bookingFor(unreadable);
  const unreadablePlan = await unreadableRun.booking.prepare(input());
  const unreadableOut = await unreadableRun.booking.confirm({
    planId: unreadablePlan.planId,
    digest: unreadablePlan.digest,
    authorized: true
  });
  assert.equal(unreadableOut.reason, 'captcha_unknown');
  assert.equal(posts(unreadableRun.calls).length, 0);
});

test('unresolved works in memory and does not expose a digest', async () => {
  const state = server();
  state.postThrow = new Error('network lost');
  const run = bookingFor(state);
  const plan = await run.booking.prepare(input());
  await run.booking.confirm({ planId: plan.planId, digest: plan.digest, authorized: true });

  const output = await run.booking.unresolved();
  assert.equal(output.state, 'ok');
  assert.equal(output.items.length, 1);
  assert.equal(output.items[0].planId, plan.planId);
  assert.equal('digest' in output.items[0], false);
  assert.doesNotMatch(JSON.stringify(output), /U1|U2|bob|alice|digest/);
});

test('a separate plan cannot double-book a slot with an unresolved first send', async () => {
  const dir=tempDir();
  try {
    const state=server();state.postThrow=Error('unknown whether school received the first request');
    const first=bookingFor(state,{dataDir:dir});
    const original=await first.booking.prepare(input());
    assert.equal((await first.booking.confirm({planId:original.planId,digest:original.digest,authorized:true})).state,'uncertain');
    const fresh=bookingFor(state,{dataDir:dir});
    const another=await fresh.booking.prepare({...input(),title:'different purpose, same slot'});
    assert.equal(another.state,'ready');
    const blocked=await fresh.booking.confirm({planId:another.planId,digest:another.digest,authorized:true});
    assert.equal(blocked.reason,'slot_already_requested');
    assert.equal(blocked.requestSent,false);
    assert.equal(posts(first.calls).length,1);
    assert.equal(posts(fresh.calls).length,0);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('disconnecting during official preflight prevents an approved reservation from sending', async () => {
  const abort = new AbortController();
  const state = server();
  const {context,calls} = contextFor(state);
  const get=context.request.get;
  context.request.get=async (url,options)=>{
    if(new URL(url).pathname==='/ic-web/sysConfig/public') abort.abort();
    return get(url,options);
  };
  const booking=createLibraryBooking({withSchoolContext:fn=>fn(context),now:()=>NOW});
  const p=await booking.prepare(input());
  assert.equal(p.state,'ready');
  const result=await booking.confirm({planId:p.planId,digest:p.digest,authorized:true},abort.signal);
  assert.equal(result.reason,'confirmation_expired');
  assert.equal(result.requestSent,false);
  assert.equal(posts(calls).length,0);
});

test('the factory validates its accessor and clock', () => {
  assert.throws(() => createLibraryBooking({}), TypeError);
  assert.throws(() => createLibraryBooking(), TypeError);
  assert.throws(() => createLibraryBooking({ withSchoolContext: async () => {}, now: 1 }), TypeError);
  assert.ok(LIBRARY_BOOKING_STATES.includes('uncertain'));
  assert.ok(LIBRARY_BOOKING_STATES.includes('manual_verification_required'));
});
