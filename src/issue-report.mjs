/**
 * Reports plugin problems to the author's public repository.  Nothing leaves the
 * machine until the user answers one conversation question; automatic reports
 * are assembled from fixed facts only, and manual text is reduced to what is
 * safe to publish before the user sees and approves it.
 */
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { approvalFailure } from './approval.mjs';
import { DESKTOP_FAULT_TOOLS, FAULT_CATEGORIES } from './faults.mjs';

export const REPOSITORY = 'TwinJades/dsh-ustc-campus';
export const ISSUES_URL = `https://github.com/${REPOSITORY}/issues`;
const NEW_ISSUE_URL = `${ISSUES_URL}/new`;
const ISSUE_URL_RE = /^https:\/\/github\.com\/TwinJades\/dsh-ustc-campus\/issues\/\d+\/?$/;

export const LIMITS = Object.freeze({ title: 120, body: 4000 });
const REPORTABLE_TOOLS = new Set([
  'campus_agenda',
  'school_timetable_status', 'school_timetable', 'school_grade_terms', 'school_grades', 'school_exams',
  'calendar_list', 'calendar_edit', 'campus_public_search', 'course_reviews', 'campus_shuttle',
  'library_space_categories', 'library_space_availability', 'library_request_booking', 'library_booking_status', 'library_my_reservations',
  'hs_library_categories', 'hs_library_availability', 'hs_library_my_reservations', 'hs_library_request_booking', 'hs_library_request_cancel', 'hs_library_booking_status',
  'youth_list_activities', 'youth_activity_detail', 'youth_credits_attendance', 'youth_request_enroll', 'youth_request_cancel', 'youth_action_status',
  'bb_list_courses', 'bb_list_assignments', 'bb_inspect_assignment', 'bb_submit_assignment', 'bb_request_submission',
  'campus_feed_feedback', 'campus_tune_feed_topic', 'campus_custom_feeds', 'campus_save_event',
  'campus_submit_library_booking', 'campus_submit_hs_library', 'campus_submit_youth_action',
  ...DESKTOP_FAULT_TOOLS
]);
const KINDS = Object.freeze({
  timeout: { label: '超时或没有响应', title: '超时' },
  network: { label: '网络或上游异常', title: '网络异常' },
  upstream: { label: '上游接口或页面异常', title: '上游异常' },
  browser: { label: '浏览器组件或启动故障', title: '浏览器故障' },
  parse: { label: '数据解析失败', title: '解析失败' },
  storage: { label: '本地存储读写失败', title: '存储失败' },
  update: { label: '插件更新失败', title: '更新失败' },
  uncertain: { label: '提交后回执无法核实', title: '回执未核实' },
  degraded: { label: '降级导致缺失请求结果', title: '降级缺失数据' },
  internal: { label: '内部错误', title: '内部错误' }
});
const MODES = Object.freeze({
  automatic: { operation: 'issue_report', prefix: '[问题]' },
  bug: { operation: 'issue_report', prefix: '[问题]' },
  suggestion: { operation: 'issue_feedback', prefix: '[建议]' }
});
const PLATFORMS = Object.freeze({ win32: 'Windows', darwin: 'macOS', linux: 'Linux' });
const GH_TIMEOUT_MS = 20_000;
const GH_MAX_OUTPUT = 64 * 1024;
const GH_OPTIONS = { encoding: 'utf8', shell: false, windowsHide: true, timeout: GH_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: GH_MAX_OUTPUT };
const REMOVED = label => `[已移除：${label}]`;
const SCRUB = [
  // Runs first so an address with a password is not mistaken for a mail address.
  [/(https?:\/\/)[^/\s@]+@/gi, '登录信息', true],
  // Evident secrets and anything shaped like a credential, in key=value or key: value form.
  [/((?:set-cookie|cookie|password|passwd|pwd|passcode|token|secret|session(?:id)?|authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|ticket|jwt|密码|口令|令牌|密钥)\s*["']?\s*[:=：]\s*["']?)(?!\[已移除)[^\s"'<>;,，；、\n]+/gi, '疑似密钥', true],
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '疑似密钥'],
  [/\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|sk-(?:proj-)?[A-Za-z0-9_-]{16,})\b/g, '疑似密钥'],
  // Long mixed letter/digit strings: tokens, API keys, session identifiers.
  [/\b[A-Za-z0-9+/_\-]{32,}={0,2}\b/g, '疑似密钥', false, /[A-Za-z]/, /\d/],
  // Evident personal identifiers.
  [/((?:姓名|真实姓名|学号|账号|账户|用户名|身份证(?:号)?|邮箱|电子邮箱|手机号?|联系电话|联系方式|full[ _-]?name|username|user[_-]?id|student[_-]?id|email|phone)\s*[:=：]\s*["']?)(?!\[已移除)[^\n]+/gi, '个人信息', true],
  [/\b\d{17}[\dXx]\b/g, '证件号码'],
  [/\b1[3-9]\d{9}\b/g, '手机号'],
  [/\b(?:PB|SA|SB|SC|SD|BA|BB|BC|BD|GS)\d{6,10}\b/gi, '疑似学号'],
  [/\b\d{8}\b/g, '疑似学号'],
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '邮箱'],
  [/([A-Za-z]:\\Users\\)[^\\/\s]+/g, '本机用户名', true],
  [/(\/(?:home|Users)\/)[^/\s]+/g, '本机用户名', true],
  [/\/root(?=\/|\b)/g, '本机目录']
];
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g;

function packageVersion() {
  try { return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version; }
  catch { return 'unknown'; }
}

/** Replaces what must not be published.  `redactions` counts the replacements. */
export function scrubText(value) {
  let redactions = 0;
  let text = String(value).replace(CONTROL_RE, '');
  for (const [pattern, label, keep, hasLetter, hasDigit] of SCRUB) {
    text = text.replace(pattern, (match, prefix) => {
      if (hasLetter && !(hasLetter.test(match) && hasDigit.test(match))) return match;
      redactions++;
      return keep ? prefix + REMOVED(label) : REMOVED(label);
    });
  }
  return { text, redactions };
}

function automaticReport({ tool, kind }, env) {
  const runtime = env.versions.electron ? `Electron ${env.versions.electron}（内置 Node ${env.versions.node}）` : `Node ${env.versions.node}`;
  const meta = KINDS[kind];
  return {
    title: `[问题] ${tool} ${meta.title}（v${env.version}）`,
    body: [
      '### 自动错误报告', '',
      `- 工具：${tool}`,
      `- 情况：${meta.label}`,
      `- 插件版本：${env.version}`,
      `- 操作系统：${PLATFORMS[env.platform] ?? '其他'}`,
      `- 运行时：${runtime}`,
      '',
      '这份报告由科大校园工作台插件在工具运行失败后生成，只包含上面列出的基本信息，不包含账号、参数或日志。'
    ].join('\n')
  };
}

/** Builds the exact text that would be published, or the reason it cannot be. */
export function composeReport(args, env) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || !Object.hasOwn(MODES, args.mode)) return { ok: false, message: '请选择报告方式：automatic、bug 或 suggestion。' };
  // Fields carry no value until they are set, whatever the caller leaves on them.
  const fields = Object.keys(args).filter(key => args[key] !== undefined && key !== 'mode');
  const only = allowed => fields.every(key => allowed.includes(key));
  if (args.mode === 'automatic') {
    if (!only(['tool', 'kind'])) return { ok: false, message: 'automatic 方式只接受 tool 和 kind，不接受标题、正文、参数、报错内容或日志。' };
    if (!REPORTABLE_TOOLS.has(args.tool) || !Object.hasOwn(KINDS, args.kind)) {
      return { ok: false, message: `automatic 方式需要本插件的工具名（如 campus_shuttle）和 kind（${FAULT_CATEGORIES.join(' / ')}）。` };
    }
    return { ok: true, ...MODES[args.mode], redactions: 0, ...automaticReport(args, env) };
  }
  if (!only(['title', 'body'])) return { ok: false, message: '描述问题或建议时只提供 title 和 body。' };
  if (typeof args.title !== 'string' || typeof args.body !== 'string') return { ok: false, message: '需要提供 title 和 body。' };
  const title = args.title.trim(), body = args.body.trim();
  if (!title || title.length > LIMITS.title || !body || body.length > LIMITS.body) {
    return { ok: false, message: `title 需为 1–${LIMITS.title} 字，body 需为 1–${LIMITS.body} 字。` };
  }
  const cleanTitle = scrubText(title), cleanBody = scrubText(body);
  const words = text => text.replace(/\[已移除：[^\]]*\]/g, '').trim();
  if (!words(cleanTitle.text) || !words(cleanBody.text)) return { ok: false, message: '移除疑似隐私内容后没有可发送的文字，请改成不含账号、学号或密钥的说明。' };
  const mode = MODES[args.mode];
  return {
    ok: true, operation: mode.operation, redactions: cleanTitle.redactions + cleanBody.redactions,
    title: `${mode.prefix} ${cleanTitle.text.trim()}`,
    body: `${cleanBody.text.trim()}\n\n> 由科大校园工作台插件 v${env.version} 的对话工具提交。`
  };
}

const preview = report => [
  `公开发布到 ${ISSUES_URL}（作者 TwinJades 的公开仓库），任何人都能看到。`,
  '将以你自己的 GitHub 账号提交，不会附带日志、参数或账号信息。',
  '', `标题：${report.title}`, '', report.body
].join('\n');

const withDraft = result => ({ ...result, draft: `${NEW_ISSUE_URL}?title=${encodeURIComponent(result.title)}&body=${encodeURIComponent(result.body)}` });
const CHECK_LIST = `请先到 ${ISSUES_URL} 查看是否已经发布，确认没有后再决定是否重发。`;

/**
 * Runs GitHub CLI without a shell; the body goes through stdin, never argv.
 * `code` is 0 on success, ENOENT when the program is missing, a number when it
 * exited on its own, and null when it was killed or its output could not be
 * captured, which says nothing about whether the request reached GitHub.
 */
export function runGh(file, args, { input, timeoutMs = GH_TIMEOUT_MS, signal } = {}) {
  return new Promise(resolve => {
    // Honor gh's local login, not an unrelated automation token in the parent environment.
    const env = { ...process.env, GH_PROMPT_DISABLED: '1' };
    for (const key of Object.keys(env)) if (/^(GH_TOKEN|GITHUB_TOKEN|GH_HOST)$/i.test(key)) delete env[key];
    const child = execFile(file, args, { ...GH_OPTIONS, env, signal, timeout: timeoutMs }, (error, stdout, stderr) => {
      const code = error?.code === 'ENOENT' ? 'ENOENT' : Number.isInteger(error?.code) ? error.code : error ? null : 0;
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
    // A failed or unreading child must not turn an unread stdin into a crash.
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export function createIssueReporter({ command = 'gh', prefix = [], run = runGh, timeoutMs, version = packageVersion(), platform = process.platform, versions = process.versions } = {}) {
  const env = { version, platform, versions };
  async function submit(report, signal) {
    const declined = (state, message) => withDraft({ state, message, title: report.title, body: report.body });
    const status = await run(command, [...prefix, 'auth', 'status', '--hostname', 'github.com'], { timeoutMs, signal });
    if (signal?.aborted) return { state: 'unavailable', message: '已取消，没有提交。' };
    if (status.code === 'ENOENT') return declined('needs_setup', `没有找到 GitHub CLI（gh），没有自动提交。可以点下面的链接在浏览器里打开已填好的内容，手动发布；或在终端运行 gh auth login 完成设置后重试。`);
    if (status.code !== 0) return declined(status.code === null ? 'failed' : 'unauthenticated', status.code === null
      ? '无法确认 GitHub 登录状态，没有提交报告。可以点下面的链接手动发布，或稍后再试。'
      : 'GitHub CLI 没有可用的 GitHub 登录，没有自动提交。可以点下面的链接手动发布，或在终端运行 gh auth login 后重试。');
    const account = /Logged in to github\.com account ([A-Za-z0-9][A-Za-z0-9-]{0,38})\b/.exec(status.stdout)?.[1];
    const created = await run(command, [...prefix, 'issue', 'create', '--repo', `github.com/${REPOSITORY}`, '--title', report.title, '--body-file', '-'], { input: report.body, timeoutMs, signal });
    const url = created.stdout.trim();
    if (ISSUE_URL_RE.test(url)) return { state: 'posted', url, message: `已${account ? `以 ${account} 的身份` : ''}公开发布到作者仓库，作者能看到这份报告。` };
    if (created.code === 'ENOENT') return declined('needs_setup', 'GitHub CLI 已不可用，没有提交。可以通过链接手动发布。');
    // A server may commit a write and then return an error or close the connection.
    return { state: 'unknown', message: `GitHub CLI 没有返回可确认的地址，无法确定是否已经发布。${CHECK_LIST}` };
  }
  return {
    async report(args, approve, signal) {
      const report = composeReport(args, env);
      if (!report.ok) return { state: 'invalid', message: report.message };
      if (typeof approve !== 'function') return { state: 'unavailable', message: approvalFailure('unavailable') };
      const decision = await approve(report.operation, preview(report), signal ?? new AbortController().signal);
      if (decision !== 'approved') return { state: decision, message: approvalFailure(decision) };
      if (signal?.aborted) return { state: 'unavailable', message: approvalFailure('unavailable') };
      return { ...await submit(report, signal), ...(report.redactions ? { redactions: report.redactions } : {}) };
    }
  };
}
