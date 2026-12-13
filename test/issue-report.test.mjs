import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { conversationApproval } from '../src/approval.mjs';
import { createIssueReporter, composeReport, ISSUES_URL, REPOSITORY, runGh, scrubText } from '../src/issue-report.mjs';

const ENV = { version: '0.3.8', platform: 'win32', versions: { node: '24.21.0' } };
const APPROVE = '公开发送到 GitHub', REJECT = '不发送';
const ISSUE = `${ISSUES_URL}/12`;
const AUTOMATIC = { mode: 'automatic', tool: 'campus_shuttle', kind: 'timeout' };
const BUG = { mode: 'bug', title: '课表加载失败', body: '登录后课表空白。' };

/** A GitHub CLI stand-in: records every invocation and answers from a script. */
function fakeGh(script = {}) {
  const calls = [];
  const run = async (file, args, options = {}) => {
    calls.push({ file, args, ...options });
    if (args.at(-1) === 'github.com') return { code: 'auth' in script ? script.auth : 0, stdout: script.account === false ? '' : '  ✓ Logged in to github.com account somebody (keyring)\n', stderr: '' };
    return script.create ?? { code: 0, stdout: `${ISSUE}\n`, stderr: '' };
  };
  return { calls, reporter: createIssueReporter({ run, ...ENV }) };
}

/** The real consent gate in front of a scripted user response. */
function user(answer, { readOnly = false, agent = { session: { header: {} } } } = {}) {
  const shown = [];
  const approve = conversationApproval({ get(key) {
    if (key === 'sandboxPolicy') return { resolve: () => ({ mode: readOnly ? 'read-only' : 'workspace-write' }) };
    if (key === 'userQuestions') return { async ask(request) {
      assert.equal(request.agent, agent);
      const [question] = request.questions;
      shown.push(question);
      if (answer instanceof Error) throw answer;
      return { answers: typeof answer === 'function' ? answer(question) : [{ id: question.id, selected: [answer] }] };
    } };
  } }, { agent });
  return { approve, shown };
}
const YES = () => user(APPROVE);

test('automatic reports are built only from fixed facts', () => {
  const report = composeReport({ ...AUTOMATIC, title: undefined, body: undefined }, ENV);
  assert.equal(report.ok, true, 'a field the caller left unset carries nothing');
  assert.equal(report.title, '[问题] campus_shuttle 超时（v0.3.8）');
  assert.deepEqual(report.body.split('\n').slice(2, 7), [
    '- 工具：campus_shuttle', '- 情况：超时或没有响应', '- 插件版本：0.3.8', '- 操作系统：Windows', '- 运行时：Node 24.21.0'
  ]);
  assert.ok(!report.body.includes('Electron'));
  const desktop = composeReport({ mode: 'automatic', tool: 'school_grades', kind: 'internal' }, { ...ENV, platform: 'freebsd', versions: { electron: '38.1.0', node: '22.14.0' } });
  assert.ok(desktop.body.includes('- 操作系统：其他') && desktop.body.includes('- 运行时：Electron 38.1.0（内置 Node 22.14.0）'));
  assert.equal(desktop.title, '[问题] school_grades 内部错误（v0.3.8）');
  assert.equal(composeReport({ mode: 'automatic', tool: 'course_reviews', kind: 'timeout' }, ENV).title, '[问题] course_reviews 超时（v0.3.8）');
});

test('automatic mode refuses free text, unsafe or own tool names and unknown kinds without being asked', async () => {
  const bad = [
    { ...AUTOMATIC, body: 'x' }, { ...AUTOMATIC, title: 'x' }, { ...AUTOMATIC, error: 'TypeError: boom' }, { ...AUTOMATIC, args: 'secret' },
    { mode: 'automatic', tool: 'campus_shuttle; rm -rf /', kind: 'timeout' },
    { mode: 'automatic', tool: 'campus_shuttle\n', kind: 'timeout' },
    { mode: 'automatic', tool: 'course_reviews; rm -rf /', kind: 'timeout' },
    { mode: 'automatic', tool: 'course_reviews', kind: 'timeout', summary: 'x' },
    { mode: 'automatic', tool: 'campus_report_issue', kind: 'internal' },
    { mode: 'automatic', tool: 'campus_fake_tool', kind: 'internal' },
    { mode: 'automatic', tool: 'web_search', kind: 'internal' },
    { mode: 'automatic', tool: 'campus_shuttle', kind: 'crash' }, { mode: 'automatic', tool: 'campus_shuttle' },
    { ...AUTOMATIC, kind: 'constructor' }, { mode: '__proto__', title: 'x', body: 'y' },
    { mode: 'nope' }, null, 'automatic'
  ];
  for (const args of bad) {
    const { calls, reporter } = fakeGh();
    const { approve, shown } = YES();
    const result = await reporter.report(args, approve);
    assert.equal(result.state, 'invalid', JSON.stringify(args));
    assert.equal(shown.length, 0);
    assert.equal(calls.length, 0);
    assert.ok(!JSON.stringify(result).includes('rm -rf'));
  }
});

test('manual text is bounded and scrubbed of evident secrets and personal identifiers before it is shown', () => {
  const body = [
    '登录后课表空白。cookie: JSESSIONID=ABCDEF0123456789abcdef; 之后一直转圈',
    '学号：PB25000001 手机 13812345678 邮箱 someone@mail.ustc.edu.cn',
    '路径 C:\\Users\\zhangsan\\a.txt 和 https://user:pass@jw.ustc.edu.cn/x 以及 /home/lisi/y',
    'token=ghp_16C7e42F292c6912E7710c838347Ae178Bd4'
  ].join('\n');
  const report = composeReport({ mode: 'bug', title: '课表\u202e加载失败', body }, ENV);
  assert.equal(report.ok, true);
  const outgoing = report.title + report.body;
  for (const leak of ['JSESSIONID=ABCDEF', 'PB25000001', '13812345678', 'someone@mail', 'zhangsan', 'lisi', 'user:pass', 'https://user', 'ghp_16C7', '\u202e', 'someone (keyring)']) {
    assert.ok(!outgoing.includes(leak), leak);
  }
  assert.ok(report.redactions >= 5);
  assert.match(report.body, /之后一直转圈/, 'the useful description survives');
  const suggestion = composeReport({ mode: 'suggestion', title: '希望加夜间模式', body: '晚上看课表太亮。' }, ENV);
  assert.equal(suggestion.operation, 'issue_feedback');
  assert.equal(suggestion.title, '[建议] 希望加夜间模式');
  assert.equal(report.operation, 'issue_report');
});

test('manual mode refuses out-of-bound or emptied text and mixed modes', async () => {
  const bad = [
    { mode: 'bug', title: ' \u202e ', body: 'x' }, { mode: 'bug', title: 'x', body: '' },
    { mode: 'bug', title: 'a'.repeat(121), body: 'x' }, { mode: 'bug', title: 'x', body: 'b'.repeat(4001) },
    { mode: 'bug', title: 'x', body: 'x', tool: 'campus_shuttle' }, { mode: 'bug', title: 'x', body: 'x', kind: 'timeout' },
    { mode: 'bug', title: 'x' }, { mode: 'bug', title: 'x', body: 5 }, { mode: 'suggestion', body: 'x' },
    { mode: 'bug', title: '12345678 87654321', body: '13812345678' }
  ];
  for (const args of bad) {
    const { calls, reporter } = fakeGh();
    const { approve, shown } = YES();
    const result = await reporter.report(args, approve);
    assert.equal(result.state, 'invalid', JSON.stringify(args));
    assert.equal(shown.length, 0);
    assert.equal(calls.length, 0);
  }
  assert.equal(composeReport({ mode: 'bug', title: 'a'.repeat(120), body: 'b'.repeat(4000) }, ENV).ok, true);
});

test('scrubText replaces what it removes with a marker and leaves ordinary text alone', () => {
  assert.deepEqual(scrubText('密码= hunter2 然后 13812345678'), { text: '密码= [已移除：疑似密钥] 然后 [已移除：手机号]', redactions: 2 });
  assert.deepEqual(scrubText('课表 third week 2026-12-08 v0.3.8 -------------------------------- '), { text: '课表 third week 2026-12-08 v0.3.8 -------------------------------- ', redactions: 0 });
});

test('the exact public text is shown and nothing is sent until the user picks the approve option', async () => {
  const { calls, reporter } = fakeGh();
  const { approve, shown } = YES();
  const result = await reporter.report(AUTOMATIC, approve);
  assert.equal(result.state, 'posted');
  assert.equal(result.url, ISSUE);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args, ['auth', 'status', '--hostname', 'github.com']);
  const create = calls[1];
  assert.equal(create.file, 'gh');
  assert.deepEqual(create.args, ['issue', 'create', '--repo', `github.com/${REPOSITORY}`, '--title', '[问题] campus_shuttle 超时（v0.3.8）', '--body-file', '-']);
  assert.ok(!create.args.includes(create.input), 'the body never travels through argv');

  const [question] = shown;
  assert.equal(question.id, 'issue_report');
  assert.equal(question.question, '这次操作遇到了问题。你愿意用你的 github向作者提交 issues来报错？我真的很需要你的报错。你的反馈会帮助我迅速改进这个插件。');
  assert.ok(!question.question.includes('github.com/TwinJades'), 'the disclaimer belongs to the detail');
  assert.deepEqual(question.options.map(option => option.label), [REJECT, APPROVE]);
  assert.deepEqual(question.intent, { kind: 'approval', approve: APPROVE, reject: REJECT });
  const detail = question.detail.split('\n').map(line => line.replace(/^ {4}/, '')).join('\n');
  assert.ok(detail.startsWith(`公开发布到 ${ISSUES_URL}（作者 TwinJades 的公开仓库），任何人都能看到。\n将以你自己的 GitHub 账号提交`), detail);
  assert.ok(detail.endsWith(`标题：[问题] campus_shuttle 超时（v0.3.8）\n\n${create.input}`), 'the preview is the exact outgoing text');
  assert.match(result.message, /以 somebody 的身份/);
});

test('a suggestion asks a separate question that does not claim an error', async () => {
  const { reporter, calls } = fakeGh();
  const { approve, shown } = YES();
  const result = await reporter.report({ mode: 'suggestion', title: '夜间模式', body: '晚上太亮。' }, approve);
  assert.equal(result.state, 'posted');
  assert.equal(shown[0].id, 'issue_feedback');
  assert.equal(shown[0].question, '你愿意用你的 GitHub 向作者提交这条建议或反馈吗？你的反馈会帮助我改进这个插件。');
  assert.equal(calls[1].args[5], '[建议] 夜间模式');
  assert.equal(calls[1].input, '晚上太亮。\n\n> 由科大校园工作台插件 v0.3.8 的对话工具提交。');
});

test('only the live user answer can release a report: rejection, other answers, no answer and read-only all send nothing', async () => {
  const cases = [
    ...[REJECT, '确认提交', '', 'yes'].map(answer => ({ answer, state: 'cancelled' })),
    { answer: question => ({ answers: [{ id: 'issue_feedback', selected: [APPROVE] }] }), state: 'cancelled' },
    { answer: () => ({ answers: [{ id: 'issue_report', selected: [APPROVE, REJECT] }] }), state: 'cancelled' },
    { answer: () => ({ answers: [] }), state: 'cancelled' },
    { answer: question => ({ answers: [{ id: question.id, custom: 'yes', selected: [APPROVE] }] }), state: 'cancelled' },
    { answer: new Error('No DSH answerer'), state: 'unavailable' },
    { answer: APPROVE, readOnly: true, state: 'read_only' }
  ];
  for (const { answer, readOnly, state } of cases) {
    const { calls, reporter } = fakeGh();
    const result = await reporter.report(AUTOMATIC, user(answer, { readOnly }).approve);
    assert.equal(result.url, undefined);
    assert.equal(result.draft, undefined, 'no draft without consent');
    assert.equal(calls.length, 0, 'GitHub CLI is never started');
  }
  const { calls, reporter } = fakeGh();
  assert.equal((await reporter.report(AUTOMATIC, undefined)).state, 'unavailable');
  // There is no argument that stands in for the user's answer, even beside a real approval.
  for (const extra of [{ confirm: 'approved' }, { approved: true }, { consent: 'yes' }]) {
    const { calls, reporter } = fakeGh();
    const { approve, shown } = YES();
    const result = await reporter.report({ ...AUTOMATIC, ...extra }, approve);
    assert.equal(result.state, 'invalid');
    assert.equal(shown.length, 0);
    assert.equal(calls.length, 0);
  }
  assert.equal((await reporter.report(AUTOMATIC, YES().approve, AbortSignal.abort())).state, 'unavailable');
  assert.equal(calls.length, 0);
});

test('cancelling during the account check never starts the GitHub write', async () => {
  const abort = new AbortController();
  const calls = [];
  const reporter = createIssueReporter({ ...ENV, run: async (_command, args) => {
    calls.push(args);
    abort.abort();
    return { code: 0, stdout: '', stderr: '' };
  } });
  const result = await reporter.report(AUTOMATIC, YES().approve, abort.signal);
  assert.equal(result.state, 'unavailable');
  assert.equal(result.draft, undefined);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ['auth', 'status', '--hostname', 'github.com']);
});

test('a missing or logged-out GitHub CLI yields only a prefilled draft, and only after consent', async () => {
  const outcomes = [
    { script: { auth: 'ENOENT' }, state: 'needs_setup', message: /没有找到 GitHub CLI/ },
    { script: { auth: 1 }, state: 'unauthenticated', message: /gh auth login/ },
    { script: { auth: null }, state: 'failed', message: /没有提交报告/ },
    { script: { create: { code: 'ENOENT', stdout: '', stderr: '' } }, state: 'needs_setup', message: /GitHub CLI 已不可用/ }
  ];
  for (const { script, state, message } of outcomes) {
    const { calls, reporter } = fakeGh(script);
    const result = await reporter.report(BUG, YES().approve);
    assert.equal(result.state, state);
    assert.match(result.message, message);
    assert.equal(result.url, undefined);
    assert.ok(!JSON.stringify(result).includes('evil.example'), 'GitHub CLI output is not relayed');
    const draft = new URL(result.draft);
    assert.equal(`${draft.origin}${draft.pathname}`, `${ISSUES_URL}/new`);
    assert.equal(draft.searchParams.get('title'), result.title);
    assert.equal(draft.searchParams.get('body'), result.body);
    assert.equal(calls.length, script.auth === undefined ? 2 : 1, 'a login that is not confirmed stops before any create');
    const declined = fakeGh(script);
    assert.equal((await declined.reporter.report(BUG, user(REJECT).approve)).draft, undefined);
  }
});

test('an ambiguous outcome is reported as unknown, with no draft and no retry', async () => {
  const ambiguous = [
    { code: null, stdout: '', stderr: '' },
    { code: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway; Login at https://evil.example' },
    { code: 0, stdout: 'https://github.com/TwinJades/dsh-ustc-campus.evil.example/issues/12', stderr: '' },
    { code: 0, stdout: 'https://github.com/SomeoneElse/dsh-ustc-campus/issues/12', stderr: '' },
    { code: 0, stdout: ISSUE.replace('/12', '/12/evil'), stderr: '' },
    { code: 0, stdout: '', stderr: 'created but could not print' },
  ];
  for (const create of ambiguous) {
    const { calls, reporter } = fakeGh({ create });
    const result = await reporter.report(AUTOMATIC, YES().approve);
    assert.equal(result.state, 'unknown', JSON.stringify(create));
    assert.equal(result.url, undefined);
    assert.equal(result.draft, undefined);
    assert.doesNotMatch(result.message, /evil\.example/);
    assert.match(result.message, /无法确定是否已经发布.*查看是否已经发布，确认没有后再决定是否重发/);
    assert.equal(calls.length, 2, 'it is not retried');
  }

});

test('an issue address printed by GitHub CLI is a published issue even when it exits non-zero', async () => {
  const { reporter } = fakeGh({ create: { code: 1, stdout: `${ISSUE}\n`, stderr: '' } });
  assert.equal((await reporter.report(AUTOMATIC, YES().approve)).url, ISSUE);
});

// Real subprocesses replace GitHub CLI. With no shell, metacharacters stay data,
// and the body reaches the program on stdin.
test('the real runner starts a fixed argv without a shell and feeds the body on stdin', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'campus-issue-gh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'gh.mjs'), calls = join(dir, 'calls.jsonl');
  writeFileSync(file, [
    'import { appendFileSync } from "node:fs";',
    'const [scope, ...args] = [process.argv[3], ...process.argv.slice(4)];',
    'const stdin = await new Promise(resolve => { let text = ""; process.stdin.setEncoding("utf8");',
    '  process.stdin.on("data", chunk => { text += chunk; }); process.stdin.on("end", () => resolve(text)); process.stdin.on("error", () => resolve(text)); });',
    'appendFileSync(process.env.CALLS, JSON.stringify({ scope, args, stdin }) + "\\n");',
    'if (scope === "create" && process.env.CREATE_HANG) await new Promise(resolve => setTimeout(resolve, 60_000));',
    'process.stdout.write(scope === "status" ? "Logged in to github.com account real-user" : process.env.CREATE_STDOUT ?? "https://github.com/TwinJades/dsh-ustc-campus/issues/99\\n");',
  ].join('\n'));
  const logged = () => readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const make = extra => createIssueReporter({ command: process.execPath, prefix: [file], ...ENV, ...extra });
  const previous = { CALLS: process.env.CALLS, CREATE_HANG: process.env.CREATE_HANG };
  process.env.CALLS = calls;
  t.after(() => { for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });

  const title = 'a; echo pwned & calc $(whoami) `whoami` "x"';
  const body = 'line1 $(calc) %PATH%\nline2';
  const posted = await make({}).report({ mode: 'bug', title, body }, YES().approve);
  assert.equal(posted.state, 'posted');
  assert.equal(posted.url, `${ISSUES_URL}/99`);
  assert.match(posted.message, /以 real-user 的身份/);
  const [status, create] = logged();
  assert.deepEqual(status, { scope: 'status', args: ['--hostname', 'github.com'], stdin: '' });
  assert.deepEqual(create, { scope: 'create', args: ['--repo', 'github.com/TwinJades/dsh-ustc-campus', '--title', `[问题] ${title}`, '--body-file', '-'],
    stdin: `${body}\n\n> 由科大校园工作台插件 v0.3.8 的对话工具提交。` });
  assert.equal(logged().length, 2, 'the shell metacharacters started nothing else');

  // A create that never answers is killed and reported as unknown, not retried.
  process.env.CREATE_HANG = '1';
  const started = Date.now();
  const hung = await make({ timeoutMs: 3000 }).report(AUTOMATIC, YES().approve);
  assert.equal(hung.state, 'unknown');
  assert.equal(hung.draft, undefined);
  assert.equal(logged().length, 4, 'exactly one attempt per call');
  assert.ok(Date.now() - started < 10_000);
  delete process.env.CREATE_HANG;

  const missing = await createIssueReporter({ command: join(dir, 'no-such-gh.exe'), ...ENV }).report(BUG, YES().approve);
  assert.equal(missing.state, 'needs_setup');
  assert.equal(logged().length, 4);
});
test('ISSUES_URL is the fixed public repository', () => {
  assert.equal(ISSUES_URL, 'https://github.com/TwinJades/dsh-ustc-campus/issues');
});

// The registered tool itself. The DSH packages come from the running host, not
// this repo, so a child process loads src/tools.mjs with them replaced by
// stand-ins and reports what the real registration does.
test('campus_report_issue waits for userQuestions and is bound to the live consent gate', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'campus-issue-tool-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tools = new URL('../src/tools.mjs', import.meta.url).href;
  const stub = name => `data:text/javascript,${encodeURIComponent(name === 'dsh-tools' ? 'export const defineTool = tool => tool;' : 'export const inject = []; export function apply() {}')}`;
  const hook = join(dir, 'hooks.mjs'), child = join(dir, 'child.mjs'), log = join(dir, 'log.jsonl');
  writeFileSync(hook, `export async function resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-tools') return { url: ${JSON.stringify(stub('dsh-tools'))}, shortCircuit: true };
    if (specifier.startsWith('@deepseek-ai/')) return { url: ${JSON.stringify(stub('other'))}, shortCircuit: true };
    return next(specifier, context);
  }`);
  writeFileSync(child, `
    import { register } from 'node:module';
    import { appendFileSync } from 'node:fs';
    register(${JSON.stringify(pathToFileURL(hook).href)});
    const { apply } = await import(${JSON.stringify(tools)});
    const record = value => appendFileSync(${JSON.stringify(log)}, JSON.stringify(value) + '\\n');
    const registered = new Map(), scopes = [];
    let answer = '公开发送到 GitHub';
    const questions = [];
    const ctx = {
      ustcCampus: {}, ustcLibraryBooking: {}, ustcHsLibrary: {}, ustcYouthActions: {},
      tools: { register: tool => registered.set(tool.name, tool) },
      inject(deps, callback) { if (deps.includes('userQuestions')) scopes.push(callback); },
      get(key) {
        if (key === 'userQuestions') return { async ask({ questions: [question] }) { questions.push(question); return { answers: [{ id: question.id, selected: [answer] }] }; } };
        if (key === 'sandboxPolicy') return { resolve: () => ({ mode: 'workspace-write' }) };
      }
    };
    apply(ctx);
    record({ step: 'before', names: [...registered.keys()] });
    for (const scope of scopes) scope({ ...ctx, tools: { register: tool => registered.set(tool.name, tool) } });
    const tool = registered.get('campus_report_issue');
    record({ step: 'after', names: [...registered.keys()], parameters: Object.keys(tool.parameters), modes: tool.parameters.mode.enum });
    const run = async (args, origin) => { const out = JSON.parse(await tool.execute(args, { agent: { session: { header: { origin } } }, signal: new AbortController().signal })); record({ step: 'run', origin, state: out.state, url: out.url }); return out; };
    await run({ mode: 'automatic', tool: 'campus_shuttle', kind: 'timeout' }, 'subagent');
    answer = '不发送';
    await run({ mode: 'automatic', tool: 'campus_shuttle', kind: 'timeout' }, 'main');
    await run({ mode: 'automatic', tool: 'campus_shuttle', kind: 'timeout', confirm: 'yes' }, 'main');
    record({ step: 'questions', questions: questions.map(q => q.id) });
    record({ step: 'done' });
  `);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['--no-warnings', child], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', chunk => { stderr += chunk; });
    proc.on('error', reject);
    proc.on('exit', code => code === 0 ? resolve() : reject(new Error(stderr)));
  });
  const events = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(events[0], { step: 'before', names: ['campus_save_event'] });
  assert.deepEqual(events[1].names, ['campus_save_event', 'campus_report_issue', 'campus_submit_library_booking', 'campus_submit_hs_library', 'campus_submit_youth_action']);
  assert.deepEqual(events[1].modes, ['automatic', 'bug', 'suggestion']);
  assert.ok(!events[1].parameters.includes('confirm') && !events[1].parameters.includes('approved'));
  assert.deepEqual(events.slice(2, 5).map(e => [e.origin, e.state]), [['subagent', 'unavailable'], ['main', 'cancelled'], ['main', 'invalid']]);
  assert.deepEqual(events.at(-2), { step: 'questions', questions: ['issue_report'] });
});

test('desktop faults can be reported from the main conversation and native tools classify faults uniformly', async (t) => {
  const { FAULT_CATEGORIES } = await import('../src/faults.mjs');
  const { composeReport } = await import('../src/issue-report.mjs');
  const { reporter, calls } = fakeGh();

  for (const kind of FAULT_CATEGORIES) {
    const built = composeReport({ mode: 'automatic', tool: 'desktop_school_login', kind }, { version: '0.4.2', platform: 'win32', versions: { node: '22.0.0' } });
    assert.equal(built.ok, true, kind);
    assert.match(built.title, /^\[问题\] desktop_school_login /);
    assert.match(built.body, /插件版本：0\.4\.2/);
  }

  const args = { mode: 'automatic', tool: 'desktop_updater', kind: 'update' };
  const cancelled = await reporter.report(args, (_operation, preview) => {
    assert.match(preview, /\[问题\] desktop_updater 更新失败/);
    return 'cancelled';
  });
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(calls.length, 0);

  const submitted = await reporter.report(args, () => 'approved');
  assert.equal(submitted.state, 'posted');
  assert.equal(calls.length, 2);

  // Verify native tool wrapper emits report on thrown operational error AND returned uncertain/failure, never on normal business states
  const dir = mkdtempSync(join(tmpdir(), 'campus-tools-fault-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const toolsUrl = new URL('../src/tools.mjs', import.meta.url).href;
  const stub = name => `data:text/javascript,${encodeURIComponent(name === 'dsh-tools' ? 'export const defineTool = tool => tool;' : 'export const inject = []; export function apply() {}')}`;
  const hook = join(dir, 'hooks.mjs'), child = join(dir, 'child.mjs'), outPath = join(dir, 'out.json');
  writeFileSync(hook, `export async function resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-tools') return { url: ${JSON.stringify(stub('dsh-tools'))}, shortCircuit: true };
    if (specifier.startsWith('@deepseek-ai/')) return { url: ${JSON.stringify(stub('other'))}, shortCircuit: true };
    return next(specifier, context);
  }`);
  writeFileSync(child, `
    import { register } from 'node:module';
    import { writeFileSync } from 'node:fs';
    register(${JSON.stringify(pathToFileURL(hook).href)});
    const { apply } = await import(${JSON.stringify(toolsUrl)});
    const registered = new Map(), scopes = [];
    const ctx = {
      ustcCampus: {
        saveEvent: ({ id }) => {
          if (id === 'throw') throw new Error('disk fail');
          if (id === 'not-found') return { state: 'not_found', message: 'not found' };
          return { state: 'saved', item: { id, title: 'x', date: '2026-12-08' } };
        }
      },
      ustcLibraryBooking: {
        confirm: async ({ planId }) => {
          if (planId === 'uncertain-plan') return { state: 'uncertain', planId, message: '待核实', requestSent: true };
          if (planId === 'rejected-plan') return { state: 'rejected', planId, message: '已满', requestSent: true };
          if (planId === 'not-conn') return { state: 'not_connected', message: '请登录' };
          return { state: 'verified', planId };
        }
      },
      ustcHsLibrary: {}, ustcYouthActions: {},
      tools: { register: tool => registered.set(tool.name, tool) },
      inject(deps, callback) { if (deps.includes('userQuestions')) scopes.push(callback); },
      get() { return null; }
    };
    apply(ctx);
    for (const cb of scopes) cb({ ...ctx, tools: { register: tool => registered.set(tool.name, tool) } });
    const exec = { agent: { session: { header: { origin: 'main' } } }, signal: new AbortController().signal };
    const saveTool = registered.get('campus_save_event');
    const libTool = registered.get('campus_submit_library_booking');
    const results = {
      saveThrown: JSON.parse(await saveTool.execute({ id: 'throw' }, exec)),
      saveNotFound: JSON.parse(await saveTool.execute({ id: 'not-found' }, exec)),
      libUncertain: JSON.parse(await libTool.execute({ planId: 'uncertain-plan' }, exec)),
      libRejected: JSON.parse(await libTool.execute({ planId: 'rejected-plan' }, exec)),
      libNotConn: JSON.parse(await libTool.execute({ planId: 'not-conn' }, exec)),
      libVerified: JSON.parse(await libTool.execute({ planId: 'ok-plan' }, exec))
    };
    writeFileSync(${JSON.stringify(outPath)}, JSON.stringify(results));
  `);
  await new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['--no-warnings', child], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', chunk => { stderr += chunk; });
    proc.on('error', reject);
    proc.on('exit', code => code === 0 ? resolve() : reject(new Error(stderr)));
  });
  const res = JSON.parse(readFileSync(outPath, 'utf8'));
  assert.ok(res.saveThrown.report?.args?.kind);
  assert.equal(res.saveNotFound.report, undefined);
  assert.equal(res.libUncertain.report?.args?.kind, 'uncertain');
  assert.equal(res.libRejected.report, undefined);
  assert.equal(res.libNotConn.report, undefined);
  assert.equal(res.libVerified.report, undefined);
});
