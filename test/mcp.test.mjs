import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect as netConnect } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import {
  apply,
  buildMcpRegistration,
  inject,
  createCampusPipe,
  createHostHandlers,
  normalizeSchoolStatus
} from '../src/mcp-host.mjs';
import { parseCalendar } from '../src/calendar.mjs';
import { openCampus } from '../src/state.mjs';
import { createCampusTransit } from '../src/campus-transit.mjs';
import { createPlanner } from '../src/planning.mjs';
import { GradesError } from '../src/grades.mjs';
import { ExamsError } from '../src/exams.mjs';

const SERVER_SOURCE = 'https://jw.ustc.edu.cn/for-std/course-table';

function tempDir(t, prefix = 'dsh-campus-mcp-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedPublicData(dir) {
  const now = Date.now();
  writeFileSync(
    join(dir, 'feed.json'),
    JSON.stringify({
      version: 1,
      sources: {
        news: {
          items: [
            {
              id: 'news:/info/1055/123.htm',
              source: 'news',
              title: '测试公开新闻',
              url: 'https://news.ustc.edu.cn/info/1055/123.htm',
              date: '2026-12-01',
              time: null,
              location: null,
              start: null,
              end: null
            }
          ],
          fetchedAt: now,
          error: null
        },
        lug: { items: [], fetchedAt: now, error: null }
      }
    }),
    'utf8'
  );
  writeFileSync(
    join(dir, 'materials.json'),
    JSON.stringify({
      version: 1,
      index: {
        data: {
          courses: [{ code: '001046', name: '数值分析', has_resources: true }]
        },
        fetchedAt: now,
        error: null
      },
      courses: {
        '001046': {
          data: {
            schema_version: 1,
            code: '001046',
            name: '数值分析',
            resources: [
              {
                id: 'resource-1',
                title: '公开资料索引条目',
                type: 'notes',
                locations: [
                  {
                    source_id: 'ustc-mirror',
                    access: 'open',
                    page_url: 'https://twinjades.github.io/USTC_Study_Materials_Navigation/',
                    download_url: 'https://twinjades.github.io/USTC_Study_Materials_Navigation/'
                  }
                ]
              }
            ]
          },
          fetchedAt: now,
          error: null
        }
      }
    }),
    'utf8'
  );
}

function fakeContext(dir, summary, extra = {}) {
  const cleanups = [];
  const registrations = [];
  return {
    cleanups,
    registrations,
    ctx: {
      profileContext: { dir },
      ustcSchool: extra.school ?? { summary },
      ustcCampus: extra.campus,
      ustcBb: extra.bb,
      ustcGrades: extra.grades,
      ustcLibrarySpaces: extra.library,
      ustcLibraryBooking: extra.libraryBooking,
      ustcHsLibrary: extra.hsLibrary,
      ustcYouth: extra.youth,
      ustcYouthActions: extra.youthActions,
      ustcExams: extra.exams,
      ustcTransit: extra.transit,
      ustcNotifAi: extra.notifai,
      effect(fn) {
        const dispose = fn();
        cleanups.push(dispose);
        return dispose;
      },
      mcpManager: {
        register(name, entry) {
          registrations.push({ name, entry });
        }
      }
    }
  };
}

function clientEnv(entry) {
  const base = {
    PATH: process.env.PATH ?? '',
    SystemRoot: process.env.SystemRoot ?? '',
    TEMP: process.env.TEMP ?? tmpdir(),
    TMP: process.env.TMP ?? tmpdir()
  };
  return { ...base, ...entry.env };
}

async function connect(t, entry) {
  const transport = new StdioClientTransport({
    command: entry.command,
    args: entry.args,
    cwd: entry.cwd,
    env: clientEnv(entry),
    stderr: 'pipe'
  });
  const client = new Client({ name: 'campus-mcp-test', version: '0.0.0' });
  await client.connect(transport);
  t.after(async () => {
    try {
      await client.close();
    } catch {
      /* already gone */
    }
  });
  return client;
}

function parseText(result) {
  assert.equal(result.isError, undefined);
  assert.ok(Array.isArray(result.content));
  assert.equal(result.content[0]?.type, 'text');
  return JSON.parse(result.content[0].text);
}

async function registrationFor(t, summary, extra = {}) {
  const profile = tempDir(t);
  const { ctx, registrations, cleanups } = fakeContext(profile, summary, extra);
  await apply(ctx);
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup();
      } catch {
        /* ignore */
      }
    }
  });
  assert.equal(registrations.length, 1);
  const { name, entry } = registrations[0];
  assert.equal(name, 'ustc_campus');
  assert.equal(entry.transport, 'stdio');
  assert.ok(entry.env.CAMPUS_MCP_DATA_DIR);
  return entry;
}

test('school status exposes only fixed safe keys and never timetable fields', async (t) => {
  const entry = await registrationFor(t, async () => ({
    state: 'connected',
    count: 3,
    timetable: [{ title: 'SECRET COURSE', room: 'SECRET ROOM', teacher: 'SECRET TEACHER' }],
    message: 'SECRET UPSTREAM MESSAGE',
    source: 'https://evil.example/',
    token: 'SECRET TOKEN'
  }));

  const client = await connect(t, entry);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    'calendar_edit',
    'calendar_list',
    'campus_public_search',
    'course_reviews',
    'school_timetable',
    'school_timetable_status'
  ]);
  const statusTool = tools.find((tool) => tool.name === 'school_timetable_status');
  assert.equal(statusTool.annotations?.readOnlyHint, true);
  assert.deepEqual(statusTool.inputSchema.properties ?? {}, {});

  const result = await client.callTool({ name: 'school_timetable_status', arguments: {} });
  const status = parseText(result);
  assert.deepEqual(Object.keys(status).sort(), ['count', 'message', 'source', 'status']);
  assert.equal(status.status, 'ok');
  assert.equal(status.count, 3);
  assert.equal(status.source, SERVER_SOURCE);
  assert.ok(status.message.length > 0);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes('SECRET'), false);
  assert.equal(serialized.includes('evil.example'), false);
});

test('BB MCP 路径直交只回传结果与作业，手选准备单只回传校园页链接', async t => {
  const id = '38e82d1f-9b11-4da8-8a20-36ab17482a8f';
  const calls=[];
  const listCalls=[];
  const inspectCalls=[];
  const submitCalls=[];
  const assignment={courseId:'_1_1',contentId:'_2_1',title:'合成作业',reviewUrl:'https://www.bb.ustc.edu.cn/webapps/assignment/uploadAssignment?course_id=_1_1&content_id=_2_1&mode=view'};
  const entry=await registrationFor(t,async()=>null,{bb:{
    listCourses:async()=>({courses:[{id:'_1_1',title:'合成课程'}]}),
    listAssignments:async args=>{listCalls.push(args);return {courseId:args.courseId,assignments:[{contentId:'_2_1',submissionState:args.checkStatus?'not_submitted':'not_checked'}]};},
    inspectAssignment:async args=>{inspectCalls.push(args);return {courseId:args.courseId,contentId:args.contentId,title:'合成作业',reviewUrl:assignment.reviewUrl,pageKind:'upload_form',submissionState:'not_submitted',submitted:false};},
    request:async args=>{calls.push(args);return {id,assignment,state:'awaiting_materials',message:'尚未提交，请在校园页选择附件。',busy:false,filePaths:['D:/tmp/private.pdf']};},
    submitDirect:async args=>{submitCalls.push(args);return {state:'submitted',message:'已提交到 Blackboard。',assignment,filePaths:args.filePaths,preparation:{state:'verified',result:{newAttemptId:'_3_1',submittedAtText:'10:00'}}};}
  }});
  const client=await connect(t,entry);
  const names=(await client.listTools()).tools.map(x=>x.name);
  assert(names.includes('bb_request_submission'));
  assert(names.includes('bb_inspect_assignment'));
  assert(names.includes('bb_submit_assignment'));
  assert.equal(names.includes('bb_submission_status'),false);
  const direct=parseText(await client.callTool({name:'bb_submit_assignment',arguments:{courseId:'_1_1',contentId:'_2_1',filePaths:['D:/tmp/lab.pdf']}}));
  assert.deepEqual(direct,{
    state:'submitted',
    message:'已提交到 Blackboard。',
    assignment,
    review:{kind:'official_record_page',label:'在 Blackboard 查看该作业和提交记录',url:assignment.reviewUrl}
  });
  assert.deepEqual(submitCalls,[{courseId:'_1_1',contentId:'_2_1',filePaths:['D:/tmp/lab.pdf'],comment:'',resubmit:false,allowLate:false}]);
  const listed=parseText(await client.callTool({name:'bb_list_assignments',arguments:{courseId:'_1_1',checkStatus:true}}));
  assert.equal(listed.assignments[0].submissionState,'not_submitted');
  assert.deepEqual(listCalls,[{courseId:'_1_1',checkStatus:true}]);
  const inspected=parseText(await client.callTool({name:'bb_inspect_assignment',arguments:{courseId:'_1_1',contentId:'_2_1'}}));
  assert.equal(inspected.submissionState,'not_submitted');
  assert.equal(inspected.review.url,assignment.reviewUrl);
  assert.deepEqual(inspectCalls,[{courseId:'_1_1',contentId:'_2_1',includeAttachmentNames:false}]);
  const reply=parseText(await client.callTool({name:'bb_request_submission',arguments:{courseId:'_1_1',contentId:'_2_1'}}));
  assert.deepEqual(reply,{
    id,
    assignment,
    state:'awaiting_materials',
    message:'尚未提交，请在校园页选择附件。',
    review:{kind:'local',label:'在校园页选择 BB 作业附件',url:`https://ustc-campus.invalid/bb/${id}`}
  });
  assert.deepEqual(calls,[{courseId:'_1_1',contentId:'_2_1'}]);
});

test('school grades default to summary and library occupancy does not imply bookability over stdio', async t => {
  const entry=await registrationFor(t,async()=>null,{
    grades:{terms:async()=>({semesters:[{id:10,name:'合成学期'}]}),read:async({semesterId,includeDetails=false})=>({state:'ok',semesterId,overview:{passedCredits:4},grades:includeDetails?[{courseName:'合成课程'}]:[],detailsOmitted:!includeDetails})},
    library:{categories:async()=>({state:'ok',items:[{kindId:100_000_007,kindName:'合成研讨室'}]}),availability:async({date,kindId})=>({state:'ok',date,kindId,items:[{devName:'合成空间',occupied:[],occupancyKnown:false}]})}
  });
  const client=await connect(t,entry);
  const terms=parseText(await client.callTool({name:'school_grade_terms',arguments:{}}));
  const summary=parseText(await client.callTool({name:'school_grades',arguments:{semesterId:terms.semesters[0].id}}));
  assert.deepEqual(summary,{state:'ok',semesterId:10,overview:{passedCredits:4},grades:[],detailsOmitted:true,
    review:{kind:'official_portal',label:'打开教务成绩单核对',url:'https://jw.ustc.edu.cn/for-std/grade/sheet'}});
  const details=parseText(await client.callTool({name:'school_grades',arguments:{semesterId:10,includeDetails:true}}));
  assert.equal(details.grades[0].courseName,'合成课程');
  const categories=parseText(await client.callTool({name:'library_space_categories',arguments:{}}));
  const resources=parseText(await client.callTool({name:'library_space_availability',arguments:{date:'2026-12-03',kindId:categories.items[0].kindId}}));
  assert.deepEqual(resources.items,[{devName:'合成空间',occupied:[],occupancyKnown:false}]);
  assert.equal((await client.callTool({name:'library_space_availability',arguments:{date:'2026-12-03',kindId:0}})).isError,true);
});

test('venue chat requests only prepare, and report official records separately from authorization', async t=>{
  const planId='04558de0-9fa5-4287-a740-bf780073ee95';
  const date='2026-12-04';
  const input={kindId:1,devId:101,begin:`${date} 14:00`,end:`${date} 15:30`,title:'小组讨论',participants:['private-student']};
  const portal={kind:'official_portal',label:'打开西区图书馆预约系统，查看本人记录',url:'https://ic.lib.ustc.edu.cn/'};
  const plan={date,begin:input.begin,end:input.end,resource:{devName:'合成研讨间'},people:2,participants:input.participants};
  const ready={state:'ready',planId,plan,digest:'private-digest',requestSent:false,message:'等待本人确认，尚未提交。'};
  const calls=[];
  let result=ready;
  const entry=await registrationFor(t,async()=>null,{libraryBooking:{
    prepare:async data=>{calls.push(data);return ready;},
    status:async()=>result,
    reservations:async data=>({state:'ok',date:data.date,items:[result.reservation],review:portal}),
    confirm:async()=>assert.fail('MCP must never confirm')
  }});
  const client=await connect(t,entry);
  const tools=(await client.listTools()).tools.map(x=>x.name);
  assert.deepEqual(tools.filter(name=>/^library_/.test(name)).sort(),['library_booking_status','library_my_reservations','library_request_booking']);
  const request=arguments_=>client.callTool({name:'library_request_booking',arguments:arguments_});
  assert.equal((await request({...input,authorized:true})).isError,true);
  assert.equal(calls.length,0);
  const draft=parseText(await request(input));
  assert.deepEqual(calls,[input]);
  assert.equal(draft.requestSent,false);
  assert.equal(draft.reservation,undefined);
  assert.match(draft.message,/尚未提交/);
  assert.equal(draft.review.url,`https://ustc-campus.invalid/library/${planId}`);
  assert.doesNotMatch(JSON.stringify(draft),/private-digest|private-student/);
  const check=async()=>parseText(await client.callTool({name:'library_booking_status',arguments:{planId}}));
  result={...ready,state:'uncertain',requestSent:true,review:portal};
  const uncertain=await check();
  assert.equal(uncertain.reservation,undefined);
  assert.match(uncertain.message,/预约记录/);
  const reservation={id:'official-record-01',status:256};
  result={...result,state:'verified',reservation,message:'已读到本人预约记录；审核状态以校方为准。'};
  const verified=await check();
  assert.deepEqual(verified.reservation,reservation);
  assert.deepEqual(verified.review,portal);
  const records=parseText(await client.callTool({name:'library_my_reservations',arguments:{date}}));
  assert.deepEqual(records.items,[reservation]);
  assert.equal(records.date,date);
});

test('exam and shuttle tools preserve source scope without private fields or a guessed service day', async t => {
  const entry=await registrationFor(t,async()=>null,{
    exams:{read:async ({from,through})=>({state:'ok',from,through,complete:true,entries:[{title:'合成考试',date:from,startTime:'09:00',endTime:'11:00',location:'合成考场',examType:'期末',lessonCode:'private-class',note:'PRIVATE-NOTE'}]})},
    transit:{read:async ({scheduleType})=>scheduleType ? {state:'ok',dayType:scheduleType,departures:[{time:'09:00'}]}:{state:'needs_schedule_type',departures:[],schedules:{workday:{departures:[{time:'09:00'}]},holiday:{departures:[{time:'11:00'}]}}}}
  });
  const client=await connect(t,entry);
  const date='2026-12-03';
  const exams=parseText(await client.callTool({name:'school_exams',arguments:{from:date,through:date}}));
  assert.deepEqual(exams.entries,[{title:'合成考试',date,startTime:'09:00',endTime:'11:00',location:'合成考场',examType:'期末'}]);
  assert.equal((await client.callTool({name:'school_exams',arguments:{from:date,through:'2027-03-01'}})).isError,true);
  const trip={fromCampus:'东区',toCampus:'西区',date};
  const ordinary=parseText(await client.callTool({name:'campus_shuttle',arguments:trip}));
  assert.equal(ordinary.departures,undefined);
  assert.equal(ordinary.schedules.holiday.departures[0].time,'11:00');
  const explicit=parseText(await client.callTool({name:'campus_shuttle',arguments:{...trip,scheduleType:'workday'}}));
  assert.equal(explicit.departures[0].time,'09:00');
  const chineseExplicit=parseText(await client.callTool({name:'campus_shuttle',arguments:{...trip,scheduleType:'工作日'}}));
  assert.equal(chineseExplicit.departures[0].time,'09:00');
  const gaoxin=parseText(await client.callTool({name:'campus_shuttle',arguments:{fromCampus:'中区',toCampus:'高新园区',date,scheduleType:'workday'}}));
  assert.equal(gaoxin.departures[0].time,'09:00');
  const taihu=parseText(await client.callTool({name:'campus_shuttle',arguments:{fromCampus:'东区',toCampus:'太湖路园区',date,scheduleType:'workday'}}));
  assert.equal(taihu.departures[0].time,'09:00');
});

test('youth MCP tools expose reads and preparation only without direct submit', async t => {
  const planId = '11111111-2222-4333-8444-555555555555';
  const entry = await registrationFor(t, async () => null, {
    youth: {
      listActivities: async ({ mode, keyword }) => ({ state: 'ok', mode, items: [{ id: 'act1', title: keyword || '活动一' }] }),
      getActivityDetail: async ({ itemId }) => ({ state: 'ok', id: itemId, title: '活动一', signInRequired: true }),
      readCredits: async () => ({ state: 'ok', sumScore: 5.5, moduleHours: { 智: 2 }, attendanceRecords: [] })
    },
    youthActions: {
      prepareEnroll: async ({ itemId }) => ({ state: 'ready', planId, action: 'enroll', requestSent: false, plan: { itemId } }),
      prepareCancel: async ({ itemId }) => ({ state: 'ready', planId, action: 'cancel', requestSent: false, plan: { itemId } }),
      status: async () => ({ state: 'verified', planId, action: 'enroll', requestSent: true })
    }
  });
  const client = await connect(t, entry);
  const names = (await client.listTools()).tools.map((x) => x.name);
  for (const expected of ['youth_list_activities', 'youth_activity_detail', 'youth_credits_attendance', 'youth_request_enroll', 'youth_request_cancel', 'youth_action_status']) {
    assert(names.includes(expected), `missing ${expected}`);
  }
  assert(!names.includes('campus_submit_youth_action'), 'DSH-only submit tool must not be exposed via MCP');

  const list = parseText(await client.callTool({ name: 'youth_list_activities', arguments: { mode: 'enrolling', keyword: '宣介' } }));
  assert.equal(list.items[0].title, '宣介');
  assert.match(list.review.url, /young\.ustc\.edu\.cn/);

  const detail = parseText(await client.callTool({ name: 'youth_activity_detail', arguments: { itemId: 'act1' } }));
  assert.equal(detail.signInRequired, true);

  const credits = parseText(await client.callTool({ name: 'youth_credits_attendance', arguments: {} }));
  assert.equal(credits.sumScore, 5.5);

  const enrollDraft = parseText(await client.callTool({ name: 'youth_request_enroll', arguments: { itemId: 'act1' } }));
  assert.equal(enrollDraft.requestSent, false);
  assert.equal(enrollDraft.planId, planId);

  const cancelDraft = parseText(await client.callTool({ name: 'youth_request_cancel', arguments: { itemId: 'act1' } }));
  assert.equal(cancelDraft.action, 'cancel');

  const checked = parseText(await client.callTool({ name: 'youth_action_status', arguments: { planId } }));
  assert.equal(checked.state, 'verified');
});

test('high-tech campus library MCP tools expose reads and preparation only without direct submit', async t => {
  const planId = '22222222-3333-4444-8555-666666666666';
  const entry = await registrationFor(t, async () => null, {
    hsLibrary: {
      categories: async () => ({ state: 'ok', campus: '高新园区图书馆', groups: [{ groupId: 1, name: '学习空间', partitions: [{ partitionId: 38, name: '单人研讨室' }] }] }),
      availability: async ({ groupId, partitionId, date }) => ({ state: 'ok', campus: '高新园区图书馆', groupId, partitionId, date, ruleSummary: '开放时段 07:00–23:00', rooms: [{ resId: 875, name: '510B', availableForSlot: true }] }),
      reservations: async () => ({ state: 'ok', campus: '高新园区图书馆', items: [{ appointmentId: 9001, resourceName: '510B', stateText: '预约成功', cancellable: true }], total: 1 }),
      prepareBooking: async ({ resId, roomCode, date, startTime, endTime }) => ({ state: 'ready', campus: '高新园区图书馆', planId, action: 'book', requestSent: false, plan: { resId, roomCode, date, startTime, endTime } }),
      prepareCancel: async ({ appointmentId }) => ({ state: 'ready', campus: '高新园区图书馆', planId, action: 'cancel', requestSent: false, plan: { appointmentId } }),
      status: async () => ({ state: 'verified', campus: '高新园区图书馆', planId, action: 'book', requestSent: true })
    }
  });
  const client = await connect(t, entry);
  const names = (await client.listTools()).tools.map((x) => x.name);
  for (const expected of ['hs_library_categories', 'hs_library_availability', 'hs_library_my_reservations', 'hs_library_request_booking', 'hs_library_request_cancel', 'hs_library_booking_status']) {
    assert(names.includes(expected), `missing ${expected}`);
  }
  assert(!names.includes('campus_submit_hs_library'), 'DSH-only submit tool must not be exposed via MCP');

  const cats = parseText(await client.callTool({ name: 'hs_library_categories', arguments: {} }));
  assert.equal(cats.groups[0].name, '学习空间');
  assert.match(cats.review.url, /hs\.lib\.ustc\.edu\.cn/);

  const avail = parseText(await client.callTool({ name: 'hs_library_availability', arguments: { groupId: 1, partitionId: 38, date: '2026-12-03', startTime: '14:00', endTime: '16:00' } }));
  assert.equal(avail.rooms[0].name, '510B');

  const mine = parseText(await client.callTool({ name: 'hs_library_my_reservations', arguments: {} }));
  assert.equal(mine.items[0].appointmentId, 9001);

  const bookDraft = parseText(await client.callTool({ name: 'hs_library_request_booking', arguments: { groupId: 1, partitionId: 38, resId: 875, date: '2026-12-03', startTime: '14:00', endTime: '16:00' } }));
  assert.equal(bookDraft.requestSent, false);
  assert.equal(bookDraft.planId, planId);

  const bookByCode = parseText(await client.callTool({ name: 'hs_library_request_booking', arguments: { roomCode: '510B', date: '2026-12-03', startTime: '14:00', endTime: '16:00' } }));
  assert.equal(bookByCode.requestSent, false);
  assert.equal(bookByCode.plan.roomCode, '510B');

  const cancelDraft = parseText(await client.callTool({ name: 'hs_library_request_cancel', arguments: { appointmentId: 9001 } }));
  assert.equal(cancelDraft.action, 'cancel');

  const checked = parseText(await client.callTool({ name: 'hs_library_booking_status', arguments: { planId } }));
  assert.equal(checked.state, 'verified');
});

test('school status degrades to a fixed unavailable/error status without leaking details', async (t) => {
  const broken = await registrationFor(t, async () => {
    throw new Error('upstream SECRET stack detail');
  });
  const brokenClient = await connect(t, broken);
  const errorStatus = parseText(
    await brokenClient.callTool({ name: 'school_timetable_status', arguments: {} })
  );
  assert.equal(errorStatus.status, 'error');
  assert.equal(errorStatus.count, null);
  assert.equal(errorStatus.source, SERVER_SOURCE);
  assert.equal(JSON.stringify(errorStatus).includes('SECRET'), false);

  const offline = await registrationFor(t, async () => ({ status: 'ok', count: 9 }));
  const offlineEntry = { ...offline, env: { ...offline.env } };
  delete offlineEntry.env.CAMPUS_MCP_PIPE;
  const offlineClient = await connect(t, offlineEntry);
  const offlineStatus = parseText(
    await offlineClient.callTool({ name: 'school_timetable_status', arguments: {} })
  );
  assert.equal(offlineStatus.status, 'unavailable');
  assert.equal(offlineStatus.count, null);
});

test('campus_public_search returns verified clickable public links and validates input', async (t) => {
  const dataDir = tempDir(t, 'dsh-campus-mcp-public-');
  seedPublicData(dataDir);
  const registered = await registrationFor(t, async () => ({ status: 'ok', count: 1 }));
  const entry = { ...registered, env: { ...registered.env, CAMPUS_MCP_DATA_DIR: dataDir } };
  const client = await connect(t, entry);
  const { tools } = await client.listTools();
  const searchTool = tools.find((tool) => tool.name === 'campus_public_search');
  assert.ok(searchTool);
  assert.equal(searchTool.annotations?.readOnlyHint, true);
  assert.ok(searchTool.inputSchema.properties.query);
  assert.ok(searchTool.inputSchema.properties.limit);

  const result = await client.callTool({
    name: 'campus_public_search',
    arguments: { keyword: '测试', source: 'news', query: '001046', limit: 5 }
  });
  const payload = parseText(result);
  assert.equal(payload.timezone, 'Asia/Shanghai');
  assert.equal(payload.feed.items.length, 1);
  assert.equal(payload.feed.items[0].url, 'https://news.ustc.edu.cn/info/1055/123.htm');
  assert.equal(payload.feed.items[0].source, 'news');
  assert.equal(payload.materials.status, 'ok');
  assert.equal(payload.materials.resources.length, 1);
  const resource = payload.materials.resources[0];
  assert.match(resource.url, /^https:\/\//);
  assert.match(resource.pageUrl, /^https:\/\//);
  assert.equal(resource.licenseNote, undefined);
  assert.equal(JSON.stringify(payload).includes('schedule'), false);
  assert.equal(JSON.stringify(payload).includes('timetable'), false);

  const queryOnly = parseText(await client.callTool({
    name: 'campus_public_search',
    arguments: { query: '001046' }
  }));
  assert.equal(queryOnly.feed, null);
  assert.equal(queryOnly.materials.resources.length, 1);
  assert.equal(queryOnly.materials.resources[0].licenseNote, undefined);
  assert.match(queryOnly.materials.resources[0].url, /^https:\/\//);

  const invalid = await client.callTool({
    name: 'campus_public_search',
    arguments: { limit: 1000 }
  });
  assert.equal(invalid.isError, true);
});

test('campus_public_search projects cached enrollment fields for youth items', async (t) => {
  const campus = {
    queryFeed: () => ({
      items: [{
        id: 'youth-enrolling:abc123',
        source: 'youth-enrolling',
        category: 'activity',
        intent: 'activity',
        requiresRegistration: true,
        title: '二课活动',
        url: 'https://young.ustc.edu.cn/',
        date: '2026-12-06',
        time: null,
        location: null,
        start: null,
        end: null,
        reason: '二课报名中（已报名 0/130，余 130）',
        past: false,
        enrollment: {
          state: 'cached',
          unit: 'person',
          capacity: 130,
          enrolledCount: 0,
          remainingSlots: 130,
          ratio: '0/130',
          note: '报名人数、人数上限与余量来自列表缓存，可能不是实时数据；报名时以官方校验为准。'
        },
        enrolledCount: 999,
        remainingSlots: 1,
        enrollmentRatio: '999/130'
      }],
      total: 1,
      sources: [{ id: 'youth-enrolling', label: '青春科大 · 报名中二课', category: 'activity', fetchedAt: 1, error: null }]
    })
  };
  const entry = await registrationFor(t, async () => ({ status: 'ok', count: 1 }), { campus });
  const client = await connect(t, entry);
  const payload = parseText(await client.callTool({
    name: 'campus_public_search',
    arguments: { source: 'youth-enrolling' }
  }));
  const [item] = payload.feed.items;
  assert.deepEqual(item.enrollment, {
    state: 'cached',
    unit: 'person',
    capacity: 130,
    enrolledCount: 0,
    remainingSlots: 130,
    ratio: '0/130',
    note: '报名人数、人数上限与余量来自列表缓存，可能不是实时数据；报名时以官方校验为准。'
  });
  assert.equal(item.enrollmentRatio, undefined);
  assert.equal(item.remainingSlots, undefined);
  assert.equal(item.enrolledCount, undefined);
});

test('course_reviews is registered read-only and validates input before any request', async (t) => {
  const entry = await registrationFor(t, async () => ({ status: 'ok', count: 1 }));
  const client = await connect(t, entry);
  const { tools } = await client.listTools();
  const tool = tools.find((candidate) => candidate.name === 'course_reviews');
  assert.ok(tool);
  assert.equal(tool.annotations?.readOnlyHint, true);
  assert.equal(tool.annotations?.openWorldHint, true);
  assert.ok(tool.inputSchema.properties.query);
  assert.ok(tool.inputSchema.properties.teachers);
  assert.ok(tool.inputSchema.properties.courseId);
  assert.equal(tool.inputSchema.properties.source, undefined);

  const missing = await client.callTool({ name: 'course_reviews', arguments: {} });
  assert.equal(missing.isError, true);

  const badLimit = await client.callTool({ name: 'course_reviews', arguments: { query: '数据结构', limit: 50 } });
  assert.equal(badLimit.isError, true);

  const badId = await client.callTool({ name: 'course_reviews', arguments: { courseId: -3 } });
  assert.equal(badId.isError, true);
});

test('host registration uses a random local pipe, the expected script and safe status transport', async (t) => {
  const profile = tempDir(t);
  let calls = 0;
  const pipe = await createCampusPipe({
    handlers: {
      'school-status': async () => {
        calls += 1;
        return {
          state: 'connected',
          count: 7,
          timetable: [{ title: 'SECRET' }],
          message: 'SECRET'
        };
      }
    }
  });
  t.after(() => pipe.close());

  assert.ok(pipe.address.length > 0);
  assert.ok(pipe.token.length >= 32);
  if (process.platform === 'win32') {
    assert.match(pipe.address, /^\\\\\.\\pipe\\dsh-ustc-campus-/);
  } else {
    assert.equal(pipe.address.startsWith('\\\\'), false);
  }

  const entry = buildMcpRegistration(pipe, join(profile, 'ustc-campus-mcp'));
  assert.equal(entry.transport, 'stdio');
  assert.equal(entry.args.length, 1);
  assert.match(entry.args[0], /[/\\]src[/\\]mcp\.mjs$/);
  assert.equal(entry.env.CAMPUS_MCP_PIPE, pipe.address);
  assert.equal(entry.env.CAMPUS_MCP_IPC_TOKEN, pipe.token);
  assert.equal(entry.env.CAMPUS_MCP_DATA_DIR, join(profile, 'ustc-campus-mcp'));
  assert.notEqual(entry.env.CAMPUS_MCP_DATA_DIR, join(profile, 'ustc-campus'));
  assert.deepEqual(
    Object.keys(entry.env).sort(),
    process.versions.electron && entry.env.ELECTRON_RUN_AS_NODE
      ? ['CAMPUS_MCP_DATA_DIR', 'CAMPUS_MCP_IPC_TOKEN', 'CAMPUS_MCP_PIPE', 'ELECTRON_RUN_AS_NODE']
      : ['CAMPUS_MCP_DATA_DIR', 'CAMPUS_MCP_IPC_TOKEN', 'CAMPUS_MCP_PIPE']
  );
  if (!process.versions.electron) assert.equal(entry.command, process.execPath);

  const client = await connect(t, entry);
  const status = parseText(await client.callTool({ name: 'school_timetable_status', arguments: {} }));
  assert.equal(status.status, 'ok');
  assert.equal(status.count, 7);
  assert.equal(calls, 1);
  assert.equal(JSON.stringify(status).includes('SECRET'), false);
});

test('status pipe rejects a request without its random capability token', async (t) => {
  const pipe = await createCampusPipe({
    handlers: { 'school-status': async () => ({ state: 'connected', count: 99 }) }
  });
  t.after(() => pipe.close());

  const reply = await new Promise((resolve) => {
    const socket = netConnect(pipe.address);
    let data = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ v: 1, op: 'school-status', token: 'wrong' })}\n`);
    });
    socket.on('data', (chunk) => {
      data += chunk;
      if (data.includes('\n')) {
        socket.destroy();
        resolve(data);
      }
    });
    socket.on('error', () => resolve(data));
  });

  const parsed = JSON.parse(reply.trim());
  assert.equal(parsed.ok, false);
  assert.equal(JSON.stringify(parsed).includes('99'), false);
});

function schoolAgendaFixture() {
  return {
    state: 'ok',
    complete: true,
    warnings: ['custom_dates_not_expanded:1'],
    checkedAt: Date.now(),
    studentId: 'SECRET-STUDENT',
    semesterId: 42,
    entries: [
      {
        date: '2026-12-04',
        week: 12,
        start: '14:00',
        end: '15:30',
        startUnit: 5,
        endUnit: 6,
        title: '数据结构A',
        courseKey: '4c91e9832b6d4792f1983e59',
        room: '101',
        building: '一教',
        campus: '东区',
        source: SERVER_SOURCE,
        internalId: 'SECRET-INTERNAL'
      },
      {
        date: '2026-12-04',
        week: 12,
        start: '16:00',
        end: '17:30',
        startUnit: 7,
        endUnit: 8,
        title: '数据结构A 期中考试',
        room: '201',
        building: '二教',
        campus: '西区',
        source: SERVER_SOURCE
      }
    ]
  };
}

function pipeRequest(pipe, body) {
  return new Promise((resolve) => {
    const socket = netConnect(pipe.address);
    let data = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ v: 1, token: pipe.token, ...body })}\n`);
    });
    socket.on('data', (chunk) => {
      data += chunk;
      if (!data.includes('\n')) return;
      socket.destroy();
      try {
        resolve(JSON.parse(data.slice(0, data.indexOf('\n'))));
      } catch {
        resolve({ ok: false, error: 'invalid-frame' });
      }
    });
    socket.on('error', () => resolve({ ok: false, error: 'transport' }));
  });
}

test('school_timetable returns bounded, normalized official rows only', async (t) => {
  let calls = 0;
  const entry = await registrationFor(t, null, {
    school: {
      summary: async () => ({ state: 'connected', count: 2 }),
      status: () => ({ state: 'connected', count: 2 }),
      credentialStatus: async () => ({ enabled: true }),
      agenda: async ({ from, through }) => {
        calls += 1;
        assert.equal(from, '2026-11-30');
        assert.equal(through, '2026-12-06');
        return schoolAgendaFixture();
      }
    }
  });
  const client = await connect(t, entry);
  const { tools } = await client.listTools();
  const tool = tools.find((item) => item.name === 'school_timetable');
  assert.ok(tool);
  assert.equal(tool.annotations?.readOnlyHint, true);
  assert.ok(tool.inputSchema.properties.from);
  assert.ok(tool.inputSchema.properties.through);

  const payload = parseText(await client.callTool({
    name: 'school_timetable',
    arguments: { from: '2026-11-30', through: '2026-12-06' }
  }));
  assert.equal(payload.state, 'ok');
  assert.equal(payload.complete, true);
  assert.equal(payload.source, SERVER_SOURCE);
  assert.equal(payload.timezone, 'Asia/Shanghai');
  assert.equal(payload.entries.length, 2);
  assert.equal(payload.total, 2);
  assert.equal(payload.warnings[0], 'custom_dates_not_expanded:1');

  const first = payload.entries[0];
  assert.deepEqual(Object.keys(first).sort(), [
    'allDay',
    'date',
    'end',
    'endTime',
    'kind',
    'location',
    'source',
    'start',
    'startTime',
    'time',
    'title'
  ]);
  assert.equal(first.title, '数据结构A');
  assert.equal(first.date, '2026-12-04');
  assert.equal(first.startTime, '14:00');
  assert.equal(first.endTime, '15:30');
  assert.equal(first.time, '14:00–15:30');
  assert.equal(first.location, '东区 一教 101');
  assert.equal(first.kind, 'course');
  assert.equal(first.allDay, false);
  assert.equal(Number.isSafeInteger(first.start), true);
  assert.equal(payload.entries[1].title, '数据结构A 期中考试');
  assert.equal(payload.entries[1].location, '西区 二教 201');

  const serialized = JSON.stringify(payload);
  assert.equal(serialized.includes('SECRET'), false);
  assert.equal(serialized.includes('studentId'), false);
  assert.equal(serialized.includes('semesterId'), false);
  assert.equal(serialized.includes('startUnit'), false);
  assert.equal(serialized.includes('internalId'), false);
  assert.equal(serialized.includes('"id"'), false);

  const tooLong = await client.callTool({
    name: 'school_timetable',
    arguments: { from: '2026-11-01', through: '2026-12-03' }
  });
  assert.equal(tooLong.isError, true);
  const reversed = await client.callTool({
    name: 'school_timetable',
    arguments: { from: '2026-12-06', through: '2026-11-30' }
  });
  assert.equal(reversed.isError, true);
  const impossible = await client.callTool({
    name: 'school_timetable',
    arguments: { from: '2026-02-30', through: '2026-03-02' }
  });
  assert.equal(impossible.isError, true);
  const unsupported = await client.callTool({
    name: 'school_timetable',
    arguments: { from: '2026-11-30', through: '2026-12-06', includeSchool: true }
  });
  assert.equal(unsupported.isError, true);
  assert.equal(calls, 1);
});

test('school_timetable reports an auth state without touching the upstream', async (t) => {
  let agendaCalls = 0;
  const entry = await registrationFor(t, null, {
    school: {
      summary: async () => ({ state: 'signed_out' }),
      status: () => ({ state: 'signed_out' }),
      credentialStatus: async () => ({ enabled: false }),
      agenda: async () => {
        agendaCalls += 1;
        return { state: 'ok', complete: true, entries: [], warnings: [] };
      }
    }
  });
  const client = await connect(t, entry);
  const payload = parseText(await client.callTool({
    name: 'school_timetable',
    arguments: { from: '2026-11-30', through: '2026-12-06' }
  }));
  assert.equal(payload.state, 'signed-out');
  assert.equal(payload.entries.length, 0);
  assert.match(payload.message, /尚未登录/);
  assert.equal(agendaCalls, 0);
});

test('课表读取保留浏览器及 IPC 超时的故障类别', async t => {
  let timeout = false;
  const client = await connect(t, await registrationFor(t, null, { school: {
    status: () => ({ state: 'connected' }),
    agenda: async () => {
      if (timeout) throw Object.assign(new Error('internal connection detail'), { code: 'IPC_TIMEOUT' });
      return { state: 'unavailable', fault: { category: 'browser', code: 'browser_launch_failed', reportable: true } };
    }
  } }));
  for (const kind of ['browser', 'timeout']) {
    timeout = kind === 'timeout';
    const tool = await client.callTool({ name: 'school_timetable', arguments: { from: '2026-11-30', through: '2026-12-06' } });
    const value = parseText(tool);
    assert.equal(value.report?.args?.kind, kind);
    assert.equal(value.fault, undefined);
    assert.doesNotMatch(tool.content[0].text, /internal connection detail/);
  }
});

test('教务结构变化可上报，权限与登录等待不误报', async t => {
  let pending = false;
  const client = await connect(t, await registrationFor(t, null, {
    grades: {
      terms: async () => { throw new GradesError('PRIVATE_UPSTREAM_BODY', 'incompatible'); },
      read: async () => {
        if (pending) throw Object.assign(new Error('请完成验证'), { code: 'SCHOOL_MFA_REQUIRED' });
        throw new GradesError('当前账号无权限', 'access_denied');
      }
    },
    exams: { read: async () => { throw new ExamsError('PRIVATE_UPSTREAM_BODY', 'network'); } }
  }));
  for (const [name, args, kind] of [
    ['school_grade_terms', {}, 'parse'],
    ['school_exams', { from: '2026-12-01', through: '2026-12-01' }, 'network']
  ]) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_UPSTREAM_BODY/);
    assert.equal(JSON.parse(result.content[1].text).report.args.kind, kind);
  }
  for (const isWaiting of [false, true]) {
    pending = isWaiting;
    const result = await client.callTool({ name: 'school_grades', arguments: {} });
    assert.match(result.content[0].text, isWaiting ? /完成验证/ : /无权限/);
    assert.equal(result.content.length, 1);
  }
});

test('Blackboard 路径直交超时结果不明，不能据此判断提交失败', async t => {
  let writes = 0;
  const client = await connect(t, await registrationFor(t, null, { bb: {
    submitDirect: async () => {
      writes++;
      throw Object.assign(new Error('IPC timeout'), { code: 'IPC_TIMEOUT' });
    }
  } }));
  const result = parseText(await client.callTool({ name: 'bb_submit_assignment', arguments: {
    courseId: '_1_1', contentId: '_2_1', filePaths: ['D:/tmp/lab.pdf']
  } }));
  assert.equal(result.state, 'uncertain');
  assert.match(result.message, /结果不明/);
  assert.match(result.message, /不能据此判断/);
  assert.equal(result.report?.args?.kind, 'uncertain');
  assert.equal(new URL(result.review.url).searchParams.get('content_id'), '_2_1');
  assert.equal(writes, 1);
});

test('calendar_list and calendar_edit perform real bounded writes over stdio', async (t) => {
  const profile = tempDir(t);
  const campusDir = join(profile, 'ustc-campus');
  mkdirSync(campusDir, { recursive: true });
  writeFileSync(
    join(campusDir, 'items.json'),
    JSON.stringify({
      version: 1,
      items: {},
      hidden: {
        school_hidden_1: {
          id: 'school_hidden_1',
          imported: true,
          school: true,
          kind: 'course',
          title: '已隐藏的教务课次',
          date: '2026-12-04',
          hiddenAt: Date.now()
        }
      }
    }),
    'utf8'
  );
  writeFileSync(
    join(campusDir, 'schedule.json'),
    JSON.stringify({
      'personal:course:测试导入': {
        label: '测试导入',
        kind: 'course',
        demo: false,
        importedAt: Date.now(),
        calendar: parseCalendar([
          'BEGIN:VCALENDAR',
          'VERSION:2.0',
          'PRODID:-//dsh-ustc-campus-test//EN',
          'BEGIN:VEVENT',
          'UID:test-course-1',
          'DTSTAMP:20261201T000000Z',
          'DTSTART:20261204T060000Z',
          'DTEND:20261204T073000Z',
          'SUMMARY:导入课程',
          'LOCATION:三教301',
          'END:VEVENT',
          'END:VCALENDAR',
          ''
        ].join('\r\n'))
      }
    }),
    'utf8'
  );
  const campus = openCampus(campusDir);
  t.after(() => campus.close());
  const school = {
    summary: async () => ({ state: 'connected', count: 0 }),
    status: () => ({ state: 'connected', count: 0 }),
    agenda: async () => ({ state: 'ok', complete: true, entries: [], warnings: [] })
  };
  const fake = fakeContext(profile, null, { campus, school });
  await apply(fake.ctx);
  t.after(async () => {
    for (const cleanup of fake.cleanups.reverse()) {
      try {
        await cleanup();
      } catch {
        /* ignore */
      }
    }
  });
  const entry = fake.registrations[0].entry;
  const client = await connect(t, entry);

  const initial = parseText(await client.callTool({
    name: 'calendar_list',
    arguments: { from: '2026-12-01', through: '2026-12-07' }
  }));
  assert.equal(initial.state, 'ok');
  assert.equal(initial.entries.length, 1);
  assert.equal(initial.entries[0].title, '导入课程');
  assert.equal(initial.entries[0].kind, 'course');
  assert.equal(initial.entries[0].date, '2026-12-04');
  assert.equal(initial.entries[0].location, '三教301');
  assert.equal(initial.entries[0].source, '测试导入');
  assert.equal(initial.hidden.length, 0);
  assert.equal(JSON.stringify(initial).includes('school_hidden_1'), false);
  assert.equal(JSON.stringify(initial).includes('已隐藏的教务课次'), false);

  const created = parseText(await client.callTool({
    name: 'calendar_edit',
    arguments: {
      action: 'create',
      kind: 'event',
      title: '小组会议',
      date: '2026-12-04',
      startTime: '14:00',
      endTime: '15:00',
      location: '图书馆研讨室',
      notes: '带电脑'
    }
  }));
  assert.equal(created.status, 'created');
  assert.match(created.item.id, /^per_/);
  const id = created.item.id;
  assert.equal(created.review.kind,'local');
  assert.equal(new URL(created.review.url).searchParams.get('id'),id);

  const listed = parseText(await client.callTool({
    name: 'calendar_list',
    arguments: { from: '2026-12-01', through: '2026-12-07', keyword: '图书馆' }
  }));
  assert.equal(listed.entries.length, 1);
  assert.equal(listed.entries[0].id, id);
  assert.equal(listed.entries[0].title, '小组会议');
  assert.equal(listed.entries[0].date, '2026-12-04');
  assert.equal(listed.entries[0].time, '14:00–15:00');
  assert.equal(listed.entries[0].location, '图书馆研讨室');
  assert.equal(listed.entries[0].notes, '带电脑');

  const updated = parseText(await client.callTool({
    name: 'calendar_edit',
    arguments: { action: 'update', id, title: '小组会议（改）', location: '二教' }
  }));
  assert.equal(updated.status, 'updated');
  assert.equal(updated.item.title, '小组会议（改）');

  const removed = parseText(await client.callTool({
    name: 'calendar_edit',
    arguments: { action: 'remove', id }
  }));
  assert.equal(removed.status, 'removed');
  assert.equal(removed.restorable, true);
  assert.equal(removed.item.id, id);
  assert.equal(new URL(removed.review.url).searchParams.get('view'),'removed');

  const afterRemove = parseText(await client.callTool({
    name: 'calendar_list',
    arguments: { from: '2026-12-01', through: '2026-12-07' }
  }));
  assert.equal(afterRemove.entries.length, 1);
  assert.equal(afterRemove.entries[0].title, '导入课程');
  assert.equal(afterRemove.hidden.length, 1);
  assert.equal(afterRemove.hidden[0].id, id);
  assert.equal(JSON.stringify(afterRemove).includes('school_hidden_1'), false);

  const restored = parseText(await client.callTool({
    name: 'calendar_edit',
    arguments: { action: 'restore', id }
  }));
  assert.equal(restored.status, 'restored');
  assert.equal(restored.item.title, '小组会议（改）');

  const importedId = afterRemove.entries[0].id;
  const hiddenImported = parseText(await client.callTool({
    name: 'calendar_edit',
    arguments: { action: 'remove', id: importedId, date: '2026-12-04' }
  }));
  assert.equal(hiddenImported.status, 'hidden_imported');
  assert.equal(hiddenImported.hidden.title, '导入课程');
  assert.match(hiddenImported.note, /只隐藏本地显示/);
  const afterHide = parseText(await client.callTool({
    name: 'calendar_list',
    arguments: { from: '2026-12-01', through: '2026-12-07' }
  }));
  assert.equal(afterHide.entries.length, 1);
  assert.equal(afterHide.entries[0].title, '小组会议（改）');
  assert.equal(afterHide.hidden.length, 1);
  assert.equal(afterHide.hidden[0].id, importedId);
  const restoredImported = parseText(await client.callTool({
    name: 'calendar_edit',
    arguments: { action: 'restore', id: importedId }
  }));
  assert.equal(restoredImported.status, 'restored');
  assert.equal(restoredImported.imported, true);
  const restoredLink=new URL(restoredImported.review.url);
  assert.equal(restoredLink.searchParams.get('id'),importedId);
  assert.equal(restoredLink.searchParams.get('date'),'2026-12-04');
  const afterRestoreImported = parseText(await client.callTool({
    name: 'calendar_list',
    arguments: { from: '2026-12-01', through: '2026-12-07' }
  }));
  assert.equal(afterRestoreImported.entries.length, 2);

  // A fresh MCP child reads the same persisted local calendar.
  await client.close();
  const restarted = await connect(t, entry);
  const persisted = parseText(await restarted.callTool({
    name: 'calendar_list',
    arguments: { from: '2026-12-01', through: '2026-12-07', keyword: '小组会议' }
  }));
  assert.equal(persisted.entries.length, 1);
  assert.equal(persisted.entries[0].id, id);

  // Owner-only school rows cannot be touched through the model tool.
  const restoreSchool = await restarted.callTool({
    name: 'calendar_edit',
    arguments: { action: 'restore', id: 'school_hidden_1' }
  });
  assert.equal(restoreSchool.isError, true);
  const removeSchool = await restarted.callTool({
    name: 'calendar_edit',
    arguments: { action: 'remove', id: 'school_hidden_1', date: '2026-12-04' }
  });
  assert.equal(removeSchool.isError, true);
  const schoolLeak = parseText(await restarted.callTool({
    name: 'calendar_list',
    arguments: { from: '2026-12-01', through: '2026-12-07' }
  }));
  assert.equal(JSON.stringify(schoolLeak).includes('school_hidden_1'), false);

  const unknownField = await restarted.callTool({
    name: 'calendar_edit',
    arguments: { action: 'create', kind: 'event', title: 'x', date: '2026-12-04', includeSchool: true }
  });
  assert.equal(unknownField.isError, true);
  const impossible = await restarted.callTool({
    name: 'calendar_list',
    arguments: { from: '2026-02-30', through: '2026-03-02' }
  });
  assert.equal(impossible.isError, true);
  const overlong = await restarted.callTool({
    name: 'calendar_edit',
    arguments: { action: 'create', kind: 'note', title: 'x'.repeat(201) }
  });
  assert.equal(overlong.isError, true);
});

test('the pipe only mounts explicitly registered operations', async (t) => {
  const pipe = await createCampusPipe({
    handlers: {
      'school-status': async () => ({ state: 'connected', count: 1 }),
      'future-op': async (args) => ({ echo: args.value })
    }
  });
  t.after(() => pipe.close());

  const future = await pipeRequest(pipe, { op: 'future-op', args: { value: 'mounted' } });
  assert.equal(future.ok, true);
  assert.equal(future.result.echo, 'mounted');

  const unknown = await pipeRequest(pipe, { op: 'calendar-edit', args: {} });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error, 'bad-request');

  const status = await pipeRequest(pipe, { op: 'school-status' });
  assert.equal(status.ok, true);
  assert.equal(status.result.status, 'ok');
});

test('normalizeSchoolStatus drops unknown text and maps ordinary summaries', () => {
  assert.deepEqual(normalizeSchoolStatus({ status: 'signed-out', count: 2, message: 'SECRET' }), {
    status: 'signed-out',
    count: null,
    source: SERVER_SOURCE,
    message: '教务登录已失效，需要本人重新授权。'
  });
  assert.deepEqual(normalizeSchoolStatus({ configured: false }), {
    status: 'not-configured',
    count: null,
    source: SERVER_SOURCE,
    message: '尚未配置教务课表连接。'
  });
  assert.equal(normalizeSchoolStatus({ state: 'connected', count: 4 }).status, 'ok');
  assert.equal(normalizeSchoolStatus({ state: 'pending' }).status, 'pending');
  assert.equal(normalizeSchoolStatus({ state: 'expired' }).status, 'signed-out');
  assert.equal(normalizeSchoolStatus({ status: 'SECRET', count: -1 }).status, 'unavailable');
  assert.equal(normalizeSchoolStatus({ status: 'SECRET', count: -1 }).count, null);
  assert.equal(normalizeSchoolStatus(null).status, 'unavailable');
});

test('bb_list_courses returns structured not_connected with login review link when unauthenticated', async (t) => {
  const entry = await registrationFor(t, async () => null, {
    bb: {
      listCourses: async () => {
        throw new Error('尚未连接学校会话');
      }
    }
  });
  const client = await connect(t, entry);
  const res = parseText(await client.callTool({ name: 'bb_list_courses', arguments: {} }));
  assert.equal(res.state, 'not_connected');
  assert.match(res.message, /登录学校账号/);
  assert.match(res.review.url, /bb\.ustc\.edu\.cn/);
});

test('BB tools keep scoped authentication separate and offer an issue only for operational failure', async t => {
  let code;
  const entry = await registrationFor(t, async () => null, { bb: { async listCourses() {
    if (!code) throw new Error('private traceback for PB00000001');
    throw Object.assign(new Error('请完成身份验证'), { code });
  } } });
  const client = await connect(t, entry);
  const list = arguments_ => client.callTool({ name: 'bb_list_courses', arguments: arguments_ });
  for (const [reason, state] of [['SCHOOL_LOGIN_PENDING', 'school_login_pending'], ['SCHOOL_MFA_REQUIRED', 'school_mfa_required'],
    ['BB_LOGIN_PENDING', 'bb_login_pending'], ['BB_MFA_REQUIRED', 'bb_mfa_required'], ['BB_SESSION_EXPIRED', 'bb_session_expired']]) {
    code = reason;
    const result = parseText(await list({}));
    assert.equal(result.state, state);
    assert.equal(result.report, undefined);
    assert.equal(result.review?.url, reason.endsWith('_MFA_REQUIRED') ? 'https://ustc-campus.invalid/school' : undefined);
  }
  const invalid = await list({ term: 'wrong' });
  assert.equal(invalid.isError, true);
  assert.doesNotMatch(JSON.stringify(invalid), /campus_report_issue/);
  code = null;
  const failed = await list({ keyword: 'private course title' });
  assert.equal(failed.isError, true);
  assert.deepEqual(JSON.parse(failed.content[1].text).report.args, { mode: 'automatic', tool: 'bb_list_courses', kind: 'internal' });
  assert.doesNotMatch(JSON.stringify(failed), /private|PB00000001/);
});

test('host tools return an explicit error instead of emitting bare null when upstream returns null', async (t) => {
  const entry = await registrationFor(t, async () => null, {
    libraryBooking: {
      reservations: async () => null
    }
  });
  const client = await connect(t, entry);
  const res = await client.callTool({ name: 'library_my_reservations', arguments: { date: '2026-12-04' } });
  assert.equal(res.isError, true);
  assert.doesNotMatch(res.content[0].text, /^null$/);
});

test('feed MCP search is explicit, and topic tuning cannot bypass host verification', async (t) => {
  let feedArgs;
  const tuneCalls = [];
  const sources = [{ id: 'news', label: '新闻网', category: 'campus', fetchedAt: 1, error: null }];
  const availableSources = [...sources, { id: 'lug', label: 'LUG', category: 'tech', fetchedAt: 1, error: null }];
  const campus = {
    queryFeed(args) {
      feedArgs = args;
      return {
        items: [{
          id: 'news:1', source: 'news', category: 'campus', title: '古琴音乐会',
          url: 'https://news.ustc.edu.cn/1', date: '2026-12-05', time: null,
          location: null, start: null, end: null, reason: '校园新闻', past: false
        }],
        sources,
        availableSources
      };
    },
    refresh() { return { sources }; },
    recordFeedFeedback(args) { return { status: 'recorded', action: args.action }; },
    feedProfile() { return { topics: [], topicAdjustments: [] }; },
    tuneFeedTopic(data, options) {
      tuneCalls.push({ data, options });
      if (data.strength === 'heavy' && options?.verifiedInstruction !== true) {
        return { status: 'forbidden', message: '宿主无法核实明确指令。' };
      }
      return {
        status: 'adjusted',
        undoId: '00000000-0000-4000-8000-000000000001',
        adjustment: { topic: data.topic, direction: data.direction, strength: data.strength }
      };
    },
    undoFeedTopicAdjustment() { return { status: 'undone' }; }
  };
  const entry = await registrationFor(t, async () => ({ status: 'ok', count: 1 }), { campus });
  const client = await connect(t, entry);
  const { tools } = await client.listTools();
  const feedback = tools.find((tool) => tool.name === 'campus_feed_feedback');
  assert.ok(feedback);
  assert.equal(feedback.inputSchema.properties.action.enum.includes('set_interests'), false);
  assert.equal(feedback.inputSchema.properties.action.enum.includes('reset'), false);
  assert.equal(feedback.inputSchema.properties.interests, undefined);
  const tune = tools.find((tool) => tool.name === 'campus_tune_feed_topic');
  assert.ok(tune);
  assert.equal(tune.inputSchema.properties.weight, undefined);

  const search = parseText(await client.callTool({
    name: 'campus_public_search',
    arguments: { keyword: '音乐会', source: 'news', limit: 5 }
  }));
  assert.equal(feedArgs.recordSearch, true);
  assert.equal(feedArgs.searchChannel, 'chat');
  assert.equal(feedArgs.keyword, '音乐会');
  assert.deepEqual(search.feed.availableSources.map((item) => item.id), ['news', 'lug']);

  const heavy = parseText(await client.callTool({
    name: 'campus_tune_feed_topic',
    arguments: { topic: 'activity_club', direction: 'more', strength: 'heavy' }
  }));
  assert.equal(heavy.status, 'forbidden');
  assert.equal(tuneCalls.length, 0, 'heavy must be rejected before the state API');

  const light = parseText(await client.callTool({
    name: 'campus_tune_feed_topic',
    arguments: { topic: 'activity_club', direction: 'less', strength: 'light' }
  }));
  assert.equal(light.status, 'adjusted');
  assert.equal(tuneCalls[0].options.verifiedInstruction, false);
  assert.equal(tuneCalls[0].data.source ?? 'chat', 'chat');

  const history = await client.callTool({
    name: 'campus_feed_feedback',
    arguments: { action: 'set_interests', interests: ['古琴'] }
  });
  assert.equal(history.isError, true);

  const handlers = createHostHandlers({ ustcCampus: campus });
  assert.throws(() => handlers['feed-feedback']({ action: 'reset' }), /校园页/);
  const direct = handlers['feed-tune']({ topic: 'activity_club', direction: 'more', strength: 'heavy' });
  assert.equal(direct.status, 'forbidden');
  assert.equal(tuneCalls.length, 1);
  assert.deepEqual(handlers['feed-tune']({ action: 'undo', adjustmentId: '00000000-0000-4000-8000-000000000001' }), { status: 'undone' });
});

/* ------------------------------------------------------------------ */
/* NotifAI (scope='notifai' on campus_public_search; 0 new tool names)  */
/* ------------------------------------------------------------------ */

const NOTIFAI_BODY = '字'.repeat(4_100);

/** An in-memory stand-in for the host's NotifAI store. */
function notifaiStore(overrides = {}) {
  const calls = { list: [], sync: [], detail: [], fetched: [] };
  const items = [
    {
      id: 'notice-exam-1',
      title: '关于2026年秋季学期期末考试安排的通知',
      sourceId: 'teach',
      source: '教务处',
      sourceGroup: '校级部门',
      categories: ['exam'],
      contentType: 'notice',
      publishDate: '2026-12-01',
      deadline: '2026-12-20',
      aiSummary: '期末考试将于1月5日开始，请及时查询考场。',
      targetAudience: '全体本科生',
      originUrl: 'https://www.teach.ustc.edu.cn/notice/1',
      attachments: [{ name: '考场安排.pdf', url: 'https://www.teach.ustc.edu.cn/files/1.pdf' }],
      contentLoaded: true,
      cleanContent: NOTIFAI_BODY,
      bookmarked: true,
      todoItemId: 'local-todo-1',
      firstSeen: '2026-12-01T00:00:00.000Z',
      lastCrawl: '2026-12-07T10:00:00.000Z',
      upstreamMissing: false,
      score: 0.91,
      reason: '近期截止 · 考试安排',
      topics: ['academic_course'],
      apiKey: 'SECRET-UPSTREAM-KEY'
    },
    {
      id: 'notice-lib-2',
      title: '图书馆寒假开放时间',
      sourceId: 'library',
      source: '图书馆',
      sourceGroup: '校级部门',
      categories: ['library'],
      contentType: 'news',
      publishDate: '2026-12-05',
      deadline: null,
      aiSummary: '',
      targetAudience: '',
      originUrl: 'http://library.ustc.edu.cn/hours',
      attachments: [{ name: '内网', url: 'http://192.168.1.10/hours.pdf' }],
      contentLoaded: false,
      bookmarked: false,
      todoItemId: null,
      firstSeen: '2026-12-05T00:00:00.000Z',
      lastCrawl: '2026-12-07T10:00:00.000Z',
      upstreamMissing: false
    }
  ];
  const state = { state: 'ok', lastSyncAt: 1_767_000_000_000, lastUpstreamCrawlAt: '2026-12-07T10:56:14Z', cachedCount: 2,
    bookmarkedCount: 1, upcomingDeadlines7d: 1, retentionDays: 180, upstreamError: null, ...overrides.status };
  const store = {
    calls,
    state,
    items,
    list: async (data, trusted) => {
      calls.list.push({ data, trusted });
      if (overrides.list) return overrides.list(data, trusted, items);
      const hit = data.keyword ? items.filter((item) => item.title.includes(data.keyword)) : items;
      return { items: hit, total: hit.length, sources: [{ id: 'teach', name: '教务处', group: '校级部门', count: 1 }],
        categories: [{ key: 'exam', name: '考试安排', description: '考试相关', count: 1 }], sync: state };
    },
    sync: async (options) => {
      calls.sync.push(options);
      return { sync: state, syncedNew: 0, pruned: 0 };
    },
    cachedDetail: ({ id }) => {
      calls.detail.push({ id });
      const item = items.find((entry) => entry.id === id);
      if (!item) throw new Error('本机缓存中没有这条 NotifAI 通知。');
      return { ...item, ...(overrides.unloaded?.has(id) ? { contentLoaded: false, cleanContent: '' } : {}) };
    },
    detail: async ({ id }) => {
      calls.fetched.push(id);
      if (overrides.fetchDetail) return overrides.fetchDetail(id);
      const item = items.find((entry) => entry.id === id);
      if (!item) throw new Error('本机缓存中没有这条 NotifAI 通知。');
      return { item: { ...item, contentLoaded: true, cleanContent: NOTIFAI_BODY }, fromCache: false, upstreamError: null };
    },
    status: () => state,
    ...overrides.methods
  };
  return store;
}

async function notifaiClient(t, overrides) {
  const store = notifaiStore(overrides);
  const campus = { feedProfile: () => ({}), recordFeedFeedback: () => ({ ok: true }), tuneFeedTopic: () => ({ status: 'forbidden' }) };
  const entry = await registrationFor(t, async () => ({ status: 'ok', count: 1 }), { notifai: store, campus });
  const client = await connect(t, entry);
  return { client, store, entry };
}

function notifaiPayload(result) {
  const payload = parseText(result);
  assert.equal(payload.timezone, 'Asia/Shanghai');
  assert.equal(payload.feed ?? null, null);
  assert.equal(payload.materials ?? null, null);
  assert.ok(payload.notifai);
  return payload.notifai;
}

test('campus_public_search scope=notifai adds no tool name and projects only public fields', async (t) => {
  const { client, store } = await notifaiClient(t);
  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name);
  assert.equal(names.includes('notifai_search'), false);
  assert.equal(names.filter((name) => /notifai/i.test(name)).length, 0);
  const before = ['school_timetable_status', 'school_timetable', 'calendar_list', 'calendar_edit', 'campus_public_search',
    'course_reviews', 'campus_feed_feedback', 'campus_tune_feed_topic', 'campus_custom_feeds'];
  for (const name of before) assert.ok(names.includes(name), `missing ${name}`);
  const search = tools.find((tool) => tool.name === 'campus_public_search');
  assert.ok(search.inputSchema.properties.scope.enum.includes('notifai'));
  for (const key of ['onlyDeadlines', 'deadlineDays', 'noticeId', 'contentType']) {
    assert.ok(search.inputSchema.properties[key], `missing schema key ${key}`);
  }
  assert.equal(search.annotations?.readOnlyHint, true);

  const notifai = notifaiPayload(await client.callTool({ name: 'campus_public_search', arguments: { scope: 'notifai' } }));
  assert.equal(notifai.status, 'ok');
  assert.equal(notifai.total, 2);
  assert.equal(notifai.items.length, 2);
  assert.deepEqual(store.calls.list[0].trusted, { offset: 0, deadlineDays: 30, searchChannel: 'chat', publicOnly: true });
  assert.equal(store.calls.list[0].data.pageSize, 10);
  assert.equal(store.calls.list[0].data.sort, 'recommended');
  assert.equal(store.calls.sync.length, 0, 'a warm cache must not trigger a sync');

  const [exam, library] = notifai.items;
  assert.deepEqual(Object.keys(exam).sort(), [
    'aiSummary', 'attachments', 'categories', 'contentLoaded', 'contentType', 'deadline', 'id', 'originUrl',
    'publishDate', 'reason', 'score', 'source', 'sourceGroup', 'sourceId', 'targetAudience', 'title', 'topics',
    'upstreamMissing'
  ].sort());
  assert.equal(exam.originUrl, 'https://www.teach.ustc.edu.cn/notice/1');
  assert.equal(exam.cleanContent, undefined, 'list results never carry a body');
  assert.equal(exam.bookmarked, undefined);
  assert.equal(exam.todoItemId, undefined);
  assert.equal(exam.firstSeen, undefined);
  assert.equal(library.originUrl, null, 'a non-https school address is not a review link');
  assert.deepEqual(library.attachments, [], 'private-network attachment links are dropped');
  assert.deepEqual(notifai.categories, [{ key: 'exam', name: '考试安排', description: '考试相关', count: 1 }]);
  assert.equal(notifai.sync.state, 'ok');
  assert.equal(notifai.sync.bookmarkedCount, undefined, 'the owner\'s favorite count is personal data');
});

test('campus_public_search scope=notifai filters by keyword, category and deadline window', async (t) => {
  const { client, store } = await notifaiClient(t);
  const byKeyword = notifaiPayload(await client.callTool({
    name: 'campus_public_search', arguments: { scope: 'notifai', keyword: '期末考试' }
  }));
  assert.equal(store.calls.list.at(-1).data.keyword, '期末考试');
  assert.equal(store.calls.list.at(-1).data.recordSearch, true, 'the keyword is kept in the local profile only');
  assert.equal(byKeyword.items.length, 1);
  assert.equal(byKeyword.items[0].id, 'notice-exam-1');
  assert.equal(byKeyword.nextOffset, null);

  await client.callTool({
    name: 'campus_public_search', arguments: { scope: 'notifai', category: 'exam', contentType: 'notice', source: 'teach', limit: 1 }
  });
  const filtered = store.calls.list.at(-1).data;
  assert.equal(filtered.category, 'exam');
  assert.equal(filtered.contentType, 'notice');
  assert.equal(filtered.source, 'teach');
  assert.equal(filtered.pageSize, 1);

  await client.callTool({
    name: 'campus_public_search', arguments: { scope: 'notifai', onlyDeadlines: true, deadlineDays: 7, offset: 2 }
  });
  const deadlines = store.calls.list.at(-1);
  assert.equal(deadlines.data.view, 'deadlines');
  assert.equal(deadlines.data.sort, 'deadline');
  assert.equal(deadlines.trusted.deadlineDays, 7, 'MCP accepts 1-90 days, not only the desktop 7/30/90 steps');
  assert.equal(deadlines.trusted.offset, 2);

  const implied = notifaiPayload(await client.callTool({ name: 'campus_public_search', arguments: { noticeId: 'notice-exam-1' } }));
  assert.ok(implied.item, 'a noticeId alone implies the NotifAI scope');

  for (const arguments_ of [{ scope: 'notifai', deadlineDays: 0 }, { scope: 'notifai', deadlineDays: 91 },
    { scope: 'notifai', deadlineDays: 1.5 }, { scope: 'notifai', noticeId: 'x'.repeat(121) },
    { scope: 'notifai', contentType: 'blog' }, { scope: 'notifai', category: 'Bad Key' }]) {
    const invalid = await client.callTool({ name: 'campus_public_search', arguments: arguments_ });
    assert.equal(invalid.isError, true, JSON.stringify(arguments_));
  }
  assert.equal(store.calls.list.length, 3, 'invalid input is rejected before any store query');
});

test('campus_public_search scope=notifai detail clips the body and links only the official page', async (t) => {
  const { client, store } = await notifaiClient(t);
  const result = await client.callTool({ name: 'campus_public_search', arguments: { scope: 'notifai', noticeId: 'notice-exam-1' } });
  const notifai = notifaiPayload(result);
  assert.deepEqual(store.calls.detail, [{ id: 'notice-exam-1' }]);
  assert.equal(store.calls.list.length, 0, 'a detail read does not run a list query');
  assert.equal(store.calls.sync.length, 0);
  const { item } = notifai;
  assert.equal([...item.cleanContent].length, 4_000);
  assert.equal(item.contentTruncated, true);
  assert.equal(item.bookmarked, undefined);
  assert.equal(item.todoItemId, undefined);
  assert.equal(item.apiKey, undefined);
  assert.equal(JSON.stringify(result).includes('SECRET'), false);
  assert.deepEqual(parseText(result).review, {
    kind: 'official_source',
    label: '查看通知原文（学校官网）',
    url: 'https://www.teach.ustc.edu.cn/notice/1'
  });
  const onDemand = parseText(await client.callTool({ name: 'campus_public_search', arguments: { scope: 'notifai', noticeId: 'notice-lib-2' } }));
  assert.equal(onDemand.notifai.bodyStatus, undefined, 'a successful on-demand fetch carries no failure status');
  assert.equal([...onDemand.notifai.item.cleanContent].length, 4_000, 'a cached notice without a body is fetched on demand');
  assert.deepEqual(store.calls.fetched, ['notice-lib-2'], 'only the body of a cached notice is fetched');
  assert.equal(onDemand.review, undefined, 'no official page means no review link');
  assert.equal(store.calls.sync.length, 0, 'an on-demand body never triggers a sync');

  const missing = await client.callTool({ name: 'campus_public_search', arguments: { scope: 'notifai', noticeId: 'notice-gone' } });
  assert.equal(missing.isError, true);
  assert.equal(JSON.stringify(missing).includes('本机缓存'), false, 'store messages are not relayed verbatim');
});

test('campus_public_search scope=notifai bounds the wait for a body and reports it when the fetch fails', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const { client, store } = await notifaiClient(t, { unloaded: new Set(['notice-lib-2']), fetchDetail: () => gate });
  const started = Date.now();
  const result = parseText(await client.callTool({ name: 'campus_public_search', arguments: { scope: 'notifai', noticeId: 'notice-lib-2' } }));
  release();
  assert.equal(store.calls.fetched.length, 1);
  assert.equal(result.notifai.bodyStatus, 'not_downloaded');
  assert.equal(result.notifai.item.title, '图书馆寒假开放时间', 'the cached summary is still returned');
  assert.equal(result.notifai.item.cleanContent, '');
  assert.equal(Date.now() - started < 11_000, true, 'the wait stops at the 8 second bound');
});

test('campus_public_search scope=notifai reports a failed body fetch without leaking the upstream error', async (t) => {
  const { client } = await notifaiClient(t, {
    unloaded: new Set(['notice-lib-2']),
    fetchDetail: () => { throw new Error('ECONNRESET SECRET-HOST'); }
  });
  const result = parseText(await client.callTool({ name: 'campus_public_search', arguments: { scope: 'notifai', noticeId: 'notice-lib-2' } }));
  assert.equal(result.notifai.bodyStatus, 'not_downloaded');
  assert.equal(result.notifai.item.title, '图书馆寒假开放时间');
  assert.equal(JSON.stringify(result).includes('SECRET-HOST'), false, 'upstream errors stay in the host');
});

test('campus_public_search scope=notifai fetches a body with no search or identity payload', async (t) => {
  const { client, store } = await notifaiClient(t, { unloaded: new Set(['notice-lib-2']) });
  const payload = parseText(await client.callTool({
    name: 'campus_public_search', arguments: { scope: 'notifai', noticeId: 'notice-lib-2', keyword: '秘密', interests: ['密码'] }
  }));
  assert.ok(payload.notifai.item.cleanContent.length > 0);
  assert.deepEqual(store.calls.fetched, ['notice-lib-2'], 'the body request carries only the notice id');
  assert.deepEqual(store.calls.list, [], 'a detail read runs no list query');
});

test('campus_public_search scope=notifai resolves the research collision and allows sort=time', async (t) => {
  const dataDir = tempDir(t, 'dsh-campus-mcp-collision-');
  seedPublicData(dataDir);
  const legacy = { id: 'news-research:/info/1055/124.htm', source: 'news-research', title: '测试科研进展',
    url: 'https://news.ustc.edu.cn/info/1055/124.htm', date: '2026-12-01', time: null, location: null, start: null, end: null };
  writeFileSync(join(dataDir, 'feed.json'), JSON.stringify({ version: 1,
    sources: { 'news-research': { items: [legacy], fetchedAt: Date.now(), error: null } }
  }));
  const store = notifaiStore();
  const registered = await registrationFor(t, async () => ({ status: 'ok', count: 1 }), { notifai: store });
  const client = await connect(t, { ...registered, env: { ...registered.env, CAMPUS_MCP_DATA_DIR: dataDir } });
  const notifai = notifaiPayload(await client.callTool({ name: 'campus_public_search', arguments: { scope: 'notifai', category: 'research' } }));
  assert.equal(notifai.status, 'ok');
  assert.equal(store.calls.list.at(-1).data.category, 'research');

  const legacySearch = parseText(await client.callTool({ name: 'campus_public_search', arguments: { scope: 'feed', category: 'research' } }));
  assert.equal(legacySearch.feed.items[0]?.title, legacy.title);
  assert.equal(store.calls.list.length, 1, 'the legacy scope keeps the legacy meaning of research');

  const timed = notifaiPayload(await client.callTool({ name: 'campus_public_search', arguments: { scope: 'notifai', sort: 'time' } }));
  assert.equal(timed.status, 'ok');
  assert.equal(store.calls.list.at(-1).data.sort, 'time');
});

test('campus_public_search scope=notifai implies onlyDeadlines from deadlineDays', async (t) => {
  const { client, store } = await notifaiClient(t);
  notifaiPayload(await client.callTool({ name: 'campus_public_search', arguments: { scope: 'notifai', deadlineDays: 7 } }));
  let call = store.calls.list.at(-1);
  assert.equal(call.data.view, 'deadlines');
  assert.equal(call.data.sort, 'deadline');
  assert.equal(call.trusted.deadlineDays, 7);

  notifaiPayload(await client.callTool({ name: 'campus_public_search', arguments: { scope: 'notifai', deadlineDays: 7, sort: 'time' } }));
  call = store.calls.list.at(-1);
  assert.equal(call.data.view, 'deadlines', 'the implied deadline filter still applies');
  assert.equal(call.data.sort, 'time', 'an explicit sort wins over the implied deadline order');

  notifaiPayload(await client.callTool({ name: 'campus_public_search', arguments: { scope: 'notifai' } }));
  call = store.calls.list.at(-1);
  assert.equal(call.data.view, undefined);
  assert.equal(call.data.sort, 'recommended');
});

test('campus_public_search scope=notifai wakes a cold cache once and reads offline when upstream is down', async (t) => {
  let syncs = 0;
  let ready = false;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const store = notifaiStore({
    status: { state: 'idle', lastSyncAt: null, cachedCount: 0, lastUpstreamCrawlAt: null, bookmarkedCount: 0, upcomingDeadlines7d: 0 },
    list: (data, trusted, items) => {
      // After the failed cold start the host keeps serving whatever is cached.
      const visible = ready ? items : [];
      return { items: visible, total: visible.length, sync: { state: 'degraded', lastSyncAt: null, cachedCount: visible.length,
        bookmarkedCount: 0, upcomingDeadlines7d: 0, retentionDays: 180, upstreamError: 'connect ETIMEDOUT SECRET-HOST api.notifai.top' } };
    },
    methods: {
      sync: async (options) => {
        store.calls.sync.push(options);
        syncs += 1;
        await gate;
        ready = true;
        return {};
      },
      status: () => ({ state: 'idle', lastSyncAt: null, cachedCount: 0 })
    }
  });
  const entry = await registrationFor(t, async () => ({ status: 'ok', count: 1 }), { notifai: store });
  const client = await connect(t, entry);

  const first = client.callTool({ name: 'campus_public_search', arguments: { scope: 'notifai', keyword: '选课' } });
  const second = client.callTool({ name: 'campus_public_search', arguments: { scope: 'notifai', keyword: '补考' } });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(syncs, 1, 'concurrent cold starts share one sync');
  release();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  for (const result of [firstResult, secondResult]) {
    const notifai = notifaiPayload(result);
    assert.equal(notifai.status, 'ok');
    assert.equal(notifai.sync.state, 'degraded');
    assert.equal(notifai.total, 2, 'a concurrent caller must wait for the shared cold start');
    assert.equal(notifai.sync.upstreamError, 'NotifAI 暂时无法同步，以下内容来自本机缓存。');
    assert.equal(JSON.stringify(result).includes('SECRET-HOST'), false, 'raw upstream errors stay in the host');
    assert.equal(JSON.stringify(result).includes('ETIMEDOUT'), false);
  }
  assert.equal(store.calls.sync.length, 1);
  assert.deepEqual(store.calls.sync[0], {}, 'the cold-start sync never forwards the search words');
  assert.equal(store.calls.list.every((call) => call.trusted.searchChannel === 'chat'), true);

  await client.callTool({ name: 'campus_public_search', arguments: { scope: 'notifai' } });
  assert.equal(store.calls.sync.length, 1, 'later calls do not repeat the cold start');
});

test('campus_public_search keeps legacy scopes and rejects NotifAI-only options outside notifai', async (t) => {
  const dataDir = tempDir(t, 'dsh-campus-mcp-legacy-');
  seedPublicData(dataDir);
  const store = notifaiStore();
  const registered = await registrationFor(t, async () => ({ status: 'ok', count: 1 }), { notifai: store });
  const entry = { ...registered, env: { ...registered.env, CAMPUS_MCP_DATA_DIR: dataDir } };
  const client = await connect(t, entry);

  const legacy = parseText(await client.callTool({ name: 'campus_public_search', arguments: { keyword: '测试', source: 'news' } }));
  assert.equal(legacy.feed.items.length, 1);
  assert.equal(legacy.feed.items[0].url, 'https://news.ustc.edu.cn/info/1055/123.htm');
  assert.equal(legacy.materials, null);
  assert.equal(legacy.notifai, undefined);
  assert.equal(store.calls.list.length, 0, 'legacy scopes never touch the NotifAI store');

  const materials = parseText(await client.callTool({ name: 'campus_public_search', arguments: { query: '001046' } }));
  assert.equal(materials.feed, null);
  assert.equal(materials.materials.resources.length, 1);

  for (const arguments_ of [{ scope: 'all', category: 'not_a_category' }, { scope: 'all', deadlineDays: 7 },
    { scope: 'feed', onlyDeadlines: true }, { scope: 'feed', noticeId: 'notice-exam-1' },
    { scope: 'materials', contentType: 'notice' },
    { scope: 'notifai', category: 'Bad Key' }, { scope: 'notifai', query: '001046' }]) {
    const invalid = await client.callTool({ name: 'campus_public_search', arguments: arguments_ });
    assert.equal(invalid.isError, true, JSON.stringify(arguments_));
  }
  assert.equal(store.calls.list.length, 0, 'rejected legacy calls never widen into NotifAI');
});

test('NotifAI pipe handlers are mounted only with the host service and hide it from other hosts', async (t) => {
  const bare = createHostHandlers({});
  assert.equal(bare['notifai-search'], undefined);
  assert.equal(bare['notifai-detail'], undefined);
  const pipe = await createCampusPipe({ handlers: bare });
  t.after(() => pipe.close());
  const unknown = await pipeRequest(pipe, { op: 'notifai-search', args: {} });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error, 'bad-request');

  const store = notifaiStore();
  const withService = await createCampusPipe({ handlers: createHostHandlers({ ustcNotifAi: store }) });
  t.after(() => withService.close());
  const listed = await pipeRequest(withService, { op: 'notifai-search', args: { offset: 0, pageSize: 2 } });
  assert.equal(listed.ok, true);
  assert.equal(listed.result.items.length, 2);
  assert.equal(JSON.stringify(listed).includes('SECRET'), false);
  assert.equal(JSON.stringify(listed).includes('bookmarked'), false);
  assert.equal(JSON.stringify(listed).includes('todoItemId'), false);
  assert.deepEqual(store.calls.list[0].trusted, { offset: 0, deadlineDays: 30, searchChannel: 'chat', publicOnly: true });

  const detail = await pipeRequest(withService, { op: 'notifai-detail', args: { id: 'notice-exam-1' } });
  assert.equal([...detail.result.item.cleanContent].length, 4_000);
  const absent = await pipeRequest(withService, { op: 'notifai-detail', args: { id: 'notice-gone' } });
  assert.equal(absent.ok, true);
  assert.equal(absent.result.item, null);
});

test('NotifAI search describes only the matched sources, at most 15, over a 137 source catalog', async (t) => {
  const catalog = Array.from({ length: 137 }, (_, index) => ({
    id: `src-${index}`, name: `来源${index}号`, group: index % 2 ? '二级学院' : '校级部门', count: 3
  }));
  const items = Array.from({ length: 20 }, (_, index) => ({
    id: `notice-${index}`, title: `通知 ${index}`, sourceId: `src-${index}`, source: `来源${index}号`, sourceGroup: '校级部门',
    categories: ['admin'], contentType: 'notice', publishDate: '2026-12-01', deadline: null, aiSummary: '', targetAudience: '',
    originUrl: null, attachments: [], contentLoaded: true, cleanContent: '', bookmarked: false, todoItemId: null, upstreamMissing: false
  }));
  const store = notifaiStore({ list: () => ({ items, total: 20, sources: catalog, categories: [], sync: { state: 'ok' } }) });
  const pipe = await createCampusPipe({ handlers: createHostHandlers({ ustcNotifAi: store }) });
  t.after(() => pipe.close());
  const { ok, result } = await pipeRequest(pipe, { op: 'notifai-search', args: { pageSize: 30 } });
  assert.equal(ok, true);
  assert.equal(result.sources.length, 15, 'the catalog of 137 sources is never dumped');
  assert.deepEqual(result.sources[0], { id: 'src-0', name: '来源0号', group: '校级部门', count: 3 });
  assert.equal(result.sources.some((entry) => entry.id === 'src-99'), false, 'sources without a hit are not described');
  assert.equal(JSON.stringify(result).length < 12_000, true, 'the response stays small');
});

test('campus_feed_feedback profile returns the original profile with a redacted effective identity and used source labels', async (t) => {
  const profile = {
    shortTermInterests: [{ term: '选课', weight: 0.5 }],
    pinnedInterests: ['古琴'],
    topics: [{ id: 'academic_course', label: '选课教务与培养', sourceLabels: ['资讯反馈'] }],
    topSources: [{ source: 'notifai:teach', ctr: 0.6 }, { source: 'news', ctr: 0.4 }],
    mutedTopics: [],
    weights: { shortTerm: 0.24 },
    stats: { totalPositive: 2 },
    identity: {
      autoEnabled: true,
      youthGapBoostEnabled: false,
      auto: { major: '数学与应用数学', studentId: 'PB00000001', colleges: ['少年班学院'] },
      manual: { major: '计算机科学与技术', gradeYear: 2024 },
      effective: {
        degreeLevel: 'undergrad', gradeYear: 2024, colleges: ['少年班学院', 'PB00000001 计算机学院', 'xsyxx1@mail.ustc.edu.cn'],
        major: '计算机科学与技术', hasMinor: true, campusZones: ['main', 'east'], focusStages: ['course_credits', 'secret_stage'],
        youthGapModules: ['美', '劳育', '劳动', '劳']
      },
      autoSources: ['教务学籍信息']
    },
    sourceLabels: { 'notifai:teach': 'NotifAI · 教务处', news: '学校新闻', 'notifai:unused': 'NotifAI · 无人引用' },
    accountScopedProfile: { accountKey: 'SECRET-ACCOUNT-KEY', fields: {} },
    futureField: 'SECRET-FUTURE-FIELD'
  };
  const campus = { feedProfile: () => profile, recordFeedFeedback: () => ({ ok: true }), tuneFeedTopic: () => ({ status: 'forbidden' }) };
  const registered = await registrationFor(t, async () => ({ status: 'ok', count: 1 }), { campus });
  const client = await connect(t, registered);
  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, ['calendar_edit', 'calendar_list', 'campus_custom_feeds', 'campus_feed_feedback', 'campus_public_search',
    'campus_tune_feed_topic', 'course_reviews', 'school_timetable', 'school_timetable_status']);

  const result = parseText(await client.callTool({ name: 'campus_feed_feedback', arguments: { action: 'profile' } }));
  assert.deepEqual(result.shortTermInterests, profile.shortTermInterests);
  assert.deepEqual(result.pinnedInterests, ['古琴']);
  assert.deepEqual(result.topics, profile.topics);
  assert.deepEqual(result.stats, { totalPositive: 2 });
  assert.deepEqual(result.identity, {
    autoEnabled: true,
    youthGapBoostEnabled: false,
    effective: {
      degreeLevel: 'undergrad', gradeYear: 2024, colleges: ['少年班学院'], major: '计算机科学与技术', hasMinor: true,
      campusZones: ['main'], focusStages: ['course_credits'], youthGapModules: ['美育', '劳育']
    }
  });
  assert.deepEqual(result.sourceLabels, { 'notifai:teach': 'NotifAI · 教务处', news: '学校新闻' });
  const text = JSON.stringify(result);
  for (const secret of ['SECRET', 'PB00000001', 'xsyxx1', 'studentId', 'accountKey', 'autoSources', '"auto"', '"manual"', 'secret_stage']) {
    assert.equal(text.includes(secret), false, `${secret} must not reach the model`);
  }
  assert.deepEqual(Object.keys(result).sort(), [
    'identity', 'mutedTopics', 'pinnedInterests', 'shortTermInterests', 'sourceLabels', 'stats', 'topics', 'topSources', 'weights'
  ].sort(), 'only allow-listed keys are returned');
});

test('the host injects the NotifAI service and the child registers no NotifAI tool name', async () => {
  assert.equal(inject.includes('ustcNotifAi'), true);
  assert.equal(inject.includes('profileContext'), true);
});

test('school_timetable_status and MCP tools emit sanitized report offers strictly on operational/uncertain faults', async (t) => {
  // 1. Reportable browser faults emit report & preserve safe message
  for (const reason of ['browser_profile_locked', 'browser_launch_failed', 'browser_module_failed', 'browser_page_unavailable']) {
    const reg = await registrationFor(t, async () => ({
      state: 'unavailable',
      reason,
      message: `${reason} safe text`,
      fault: { category: 'browser', code: reason, reportable: true }
    }));
    const client = await connect(t, reg);
    const out = parseText(await client.callTool({ name: 'school_timetable_status', arguments: {} }));
    assert.equal(out.status, 'unavailable', reason);
    assert.match(out.message, new RegExp(reason), reason);
    assert.equal(out.fault, undefined, 'raw fault must not leak into MCP output');
    assert.equal(out.report?.args?.kind, 'browser', reason);
    assert.equal(out.report?.args?.tool, 'school_timetable_status', reason);
  }

  // 2. Non-reportable states (browser_missing, signed-out, pending, ok) emit no report
  for (const raw of [
    { state: 'unavailable', reason: 'browser_missing', message: '未找到可用的 Chrome 或 Edge 浏览器' },
    { state: 'signed_out' },
    { state: 'pending' },
    { state: 'connected', count: 5 }
  ]) {
    const reg = await registrationFor(t, async () => raw);
    const client = await connect(t, reg);
    const out = parseText(await client.callTool({ name: 'school_timetable_status', arguments: {} }));
    assert.equal(out.report, undefined, JSON.stringify(raw));
  }

  // 3. IPC timeout in school-status emits report with timeout kind
  {
    const reg = await registrationFor(t, async () => {
      throw Object.assign(new Error('timeout'), { code: 'IPC_TIMEOUT' });
    });
    const client = await connect(t, reg);
    const out = parseText(await client.callTool({ name: 'school_timetable_status', arguments: {} }));
    assert.equal(out.status, 'unavailable');
    assert.equal(out.report?.args?.kind, 'timeout');
    assert.equal(out.report?.args?.tool, 'school_timetable_status');

    const normalized = normalizeSchoolStatus({ status: 'unavailable', fault: { category: 'timeout', code: 'request_timeout', reportable: true } });
    assert.equal(normalized.status, 'unavailable');
    assert.deepEqual(normalized.fault, { category: 'timeout', code: 'request_timeout', reportable: true });
  }

  // 4. Returned uncertain/failure results vs non-reportable business outcomes in addHostTool
  {
    const reg = await registrationFor(t, async () => ({ state: 'connected', count: 1 }), {
      libraryBooking: {
        status: async () => ({
          state: 'uncertain',
          campus: '西区图书馆',
          operation: 'reserve',
          planId: '00000000-0000-4000-8000-000000000001',
          requestSent: true,
          accepted: null,
          requiresUserAction: false,
          untrustedContent: true,
          fault: { category: 'uncertain', code: 'library_receipt_uncertain', reportable: true }
        })
      },
      youthActions: {
        status: async () => ({
          state: 'verified',
          planId: '00000000-0000-4000-8000-000000000002',
          action: 'enroll',
          channel: 'chat',
          digest: 'd',
          requestSent: true,
          accepted: true,
          untrustedContent: true
        })
      },
      transit: {
        read: async () => ({
          state: 'unavailable',
          reason: 'source_unavailable',
          message: '不可用',
          fault: { category: 'upstream', code: 'upstream_error', reportable: true }
        })
      }
    });
    const client = await connect(t, reg);
    const lib = parseText(await client.callTool({ name: 'library_booking_status', arguments: { planId: '00000000-0000-4000-8000-000000000001' } }));
    assert.equal(lib.state, 'uncertain');
    assert.equal(lib.report?.args?.kind, 'uncertain');

    const youth = parseText(await client.callTool({ name: 'youth_action_status', arguments: { planId: '00000000-0000-4000-8000-000000000002' } }));
    assert.equal(youth.state, 'verified');
    assert.equal(youth.report, undefined);

    const shuttle = parseText(await client.callTool({ name: 'campus_shuttle', arguments: { fromCampus: '东区', toCampus: '西区', date: '2026-12-08' } }));
    assert.equal(shuttle.state, 'unavailable');
    assert.equal(shuttle.report?.args?.kind, 'upstream');
  }
});
test('campus_agenda 经 stdio 端到端：只读、输入校验、分页与脱敏', async t => {
  const at = (date, clock) => Date.parse(`${date}T${clock}:00+08:00`);
  const entries = [
    { id: 'school_1', kind: 'course', title: '高等数学', date: '2026-12-07', start: at('2026-12-07', '10:00'), end: at('2026-12-07', '11:40'), allDay: false, location: '二教 201', source: '学校教务', teacher: 'PRIVATE-TEACHER', url: 'https://jw.ustc.edu.cn/private' },
    { id: 'local_1', kind: 'task', title: '交报告', date: '2026-12-08', start: at('2026-12-08', '23:59'), end: at('2026-12-08', '23:59'), allDay: false, location: '', source: '本地日程', notes: 'PRIVATE-NOTE' }
  ];
  const open = [{ id: 'bb_1', title: '数值作业', courseTitle: '数值分析', date: '2026-12-08', time: '23:59', status: 'not_submitted', dueAt: '2026-12-08T23:59:00+08:00', url: 'https://www.bb.ustc.edu.cn/private' }];
  const planner = createPlanner({
    readAgenda: async ({ from, through }) => ({
      from,
      through,
      timezone: 'Asia/Shanghai',
      entries,
      unscheduled: [],
      truncated: false,
      warnings: [],
      freshness: { school: { at: 1, stale: false }, exams: { at: 2, stale: false }, youth: { at: 3, stale: false }, reservations: { at: 4, stale: false }, assignments: { at: 5, stale: false } },
      school: { complete: true },
      exams: { complete: true },
      youth: { complete: true },
      reservations: { complete: true },
      assignments: { complete: true, open, completed: [] }
    })
  });
  const entry = await registrationFor(t, async () => null, { campus: { plan: (name, args) => planner(name, args) } });
  const client = await connect(t, entry);

  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name);
  const tool = tools.find((candidate) => candidate.name === 'campus_agenda');
  assert.ok(tool, 'campus_agenda');
  assert.equal(tool.annotations?.readOnlyHint, true);
  assert.equal(tool.annotations?.openWorldHint, true);
  assert.ok(tool.description.length > 0);
  for (const name of ['campus_find_free_slots', 'bb_my_assignments', 'school_training_progress']) {
    assert.equal(names.includes(name), false, name);
  }

  const agenda = parseText(await client.callTool({ name: 'campus_agenda', arguments: { from: '2026-12-07', through: '2026-12-08' } }));
  assert.equal(agenda.state, 'ok');
  assert.equal(agenda.complete, true);
  assert.deepEqual(agenda.items.map((row) => row.title), ['高等数学', '交报告', '数值作业']);
  assert.deepEqual(agenda.review, { kind: 'local', label: '打开本地日历', url: 'https://ustc-campus.invalid/result?date=2026-12-07' });
  assert.equal(JSON.stringify(agenda).includes('PRIVATE'), false);
  assert.equal(JSON.stringify(agenda).includes('school_1'), false);

  const page1 = parseText(await client.callTool({ name: 'campus_agenda', arguments: { from: '2026-12-07', through: '2026-12-08', limit: 2 } }));
  assert.deepEqual(page1.items.map((row) => row.title), ['高等数学', '交报告']);
  assert.equal(page1.total, 3);
  assert.equal(page1.truncated, true);
  assert.equal(page1.nextOffset, 2);
  const page2 = parseText(await client.callTool({ name: 'campus_agenda', arguments: { from: '2026-12-07', through: '2026-12-08', offset: page1.nextOffset, limit: 2 } }));
  assert.deepEqual(page2.items.map((row) => row.title), ['数值作业']);
  assert.equal(page2.total, 3);
  assert.equal(page2.truncated, false);
  assert.equal(page2.nextOffset, null);

  const tooLong = await client.callTool({ name: 'campus_agenda', arguments: { from: '2026-12-01', through: '2027-01-05' } });
  assert.equal(tooLong.isError, true);
  assert.match(tooLong.content[0].text, /31 天/);
  const missing = await client.callTool({ name: 'campus_agenda', arguments: { from: '2026-12-07' } });
  assert.equal(missing.isError, true);
  const unknownKey = await client.callTool({ name: 'campus_agenda', arguments: { from: '2026-12-07', through: '2026-12-07', includeDemo: true } });
  assert.equal(unknownKey.isError, true);

  const guarded = createHostHandlers({ ustcCampus: { plan: () => assert.fail('越界区间不应到达 planner') } });
  assert.throws(() => guarded.campus_agenda({ from: '2026-12-01', through: '2027-01-05' }), /31/);
});

test('campus_agenda 在来源不完整时经 stdio 明确标注 partial，且不提供故障上报', async t => {
  const planner = createPlanner({
    readAgenda: async ({ from, through }) => ({
      from,
      through,
      timezone: 'Asia/Shanghai',
      entries: [],
      unscheduled: [],
      truncated: false,
      warnings: [],
      freshness: { school: { at: 1, stale: false }, exams: { at: 2, stale: false }, youth: { at: 3, stale: false }, reservations: { at: 4, stale: false }, assignments: { at: 5, stale: false } },
      school: { complete: true },
      exams: { complete: false },
      youth: { complete: true },
      reservations: { complete: true },
      assignments: { complete: false, open: [], completed: [] }
    })
  });
  const entry = await registrationFor(t, async () => null, { campus: { plan: (name, args) => planner(name, args) } });
  const client = await connect(t, entry);

  const agenda = parseText(await client.callTool({ name: 'campus_agenda', arguments: { from: '2026-12-07', through: '2026-12-07' } }));
  assert.equal(agenda.state, 'partial');
  assert.equal(agenda.complete, false);
  assert.match(agenda.message, /考试、BB 作业未完整核对/);
  assert.equal(agenda.report, undefined);
});

test('班车调休字段经 stdio 保留：调休上班、法定节假日与手动覆盖', async t => {
  const page = (dayType) => `<!doctype html>
<html>
  <body>
    <input type="radio" checked name="category" value="校园班车" />
    <input type="radio" checked name="week[]" value="${dayType}" />
    <div id="select_tip_msg">2026年8月30日运行。</div>
    <div class="transit-list"><ul class="mui-table-view">
      <li><button>东区</button><i class="fa fa-caret-right"></i><button>西区</button>
        <div><h5>发车时间：</h5><p>${dayType === '工作日' ? '7:30' : '11:35'}</p></div>
      </li>
    </ul></div>
  </body>
</html>`;
  const transit = createCampusTransit({
    now: () => Date.parse('2026-12-02T12:00:00+08:00'),
    fetch: async (url) => {
      const holiday = new URL(String(url)).searchParams.getAll('week[]').includes('节假日');
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'text/html; charset=utf-8' },
        text: async () => page(holiday ? '节假日' : '工作日')
      };
    }
  });
  const entry = await registrationFor(t, async () => null, { transit: { read: (query) => transit.read(query) } });
  const client = await connect(t, entry);
  const firstTime = (branch) => branch.departures?.[0]?.time ?? branch.routes?.[0]?.departures?.[0]?.time;
  const trip = { fromCampus: '东区', toCampus: '西区', date: '2026-10-10' };

  const both = parseText(await client.callTool({ name: 'campus_shuttle', arguments: trip }));
  assert.equal(both.state, 'needs_schedule_type');
  assert.deepEqual([both.autoScheduleType, both.dayBasis, both.dayBadge], ['workday', 'makeup_workday', '调休班']);
  assert.equal(firstTime(both.schedules.workday), '07:30');
  assert.equal(firstTime(both.schedules.holiday), '11:35');

  const makeup = parseText(await client.callTool({ name: 'campus_shuttle', arguments: { ...trip, scheduleType: 'workday' } }));
  assert.equal(makeup.state, 'ok');
  assert.equal(firstTime(makeup), '07:30');
  assert.deepEqual([makeup.autoScheduleType, makeup.dayBasis, makeup.dayBadge], ['workday', 'makeup_workday', '调休班']);

  const override = parseText(await client.callTool({ name: 'campus_shuttle', arguments: { ...trip, scheduleType: 'holiday' } }));
  assert.equal(override.state, 'ok');
  assert.equal(override.dayType, 'holiday');
  assert.equal(firstTime(override), '11:35');
  assert.deepEqual([override.autoScheduleType, override.dayBasis, override.dayBadge], ['workday', 'manual_override', '节假日']);

  const holiday = parseText(await client.callTool({ name: 'campus_shuttle', arguments: { fromCampus: '东区', toCampus: '西区', date: '2026-10-01' } }));
  assert.equal(holiday.state, 'needs_schedule_type');
  assert.deepEqual([holiday.autoScheduleType, holiday.dayBasis, holiday.dayBadge], ['holiday', 'holiday_calendar', '国庆节']);

  const weekday = parseText(await client.callTool({ name: 'campus_shuttle', arguments: { fromCampus: '东区', toCampus: '西区', date: '2026-12-03' } }));
  assert.deepEqual([weekday.autoScheduleType, weekday.dayBasis, weekday.dayBadge], ['workday', 'weekend_rule', '工作日']);
});
