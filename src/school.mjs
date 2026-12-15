import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  classifyBrowserLaunchError,
  installManagedChromium,
  LaunchError,
  launchBrowser,
  SCHOOL_BROWSERS_DIR
} from './school-browser.mjs';
import {
  BB_AUTH_ORIGINS, BB_GATEWAY_PATH, BB_ORIGIN, BB_RECOVERY_TIMEOUT_MS,
  BB_REJECTED_CREDENTIALS_BACKOFF_MS, bbAuthMessages, bbGatewayLoginUrl, bbLoginUrl, bbPortalUrl,
  blackboardAuthError, isBlackboardCas, isBlackboardPortal
} from './school-blackboard.mjs';
import {
  createSchoolReader, disposeResponse, faultForStatus, isAgendaRange, iso, responseLocation, responseStatus
} from './school-read.mjs';
import {
  CAS_OTP_ENROLL_URL,
  CAS_OTP_GENERATE_PATH_RE,
  SchoolTotpError,
  authenticateCasByApi,
  completeCasOtpChallenge,
  createRiskDeviceProfile,
  encodeOtpMigrationUri,
  normalizeRiskDeviceProfile,
  parseGenerateSecretPayload,
  parseOtpImport,
  testCasTotp
} from './school-totp.mjs';
import { accessError, CAS_HOST, exactLoginUrl, isLoginPath, JW_HOST, officialHost, parseUrl } from './school-url.mjs';

/**
 * Isolated USTC academic-system session.
 *
 * The everyday browser is never read: the user authenticates in a persistent
 * Chromium profile created inside the campus data directory, or the Host
 * supplies a vault and this module submits exactly that explicit credential to
 * the school's normal CAS form.  Only the school's registrable domain
 * (`ustc.edu.cn`, eTLD+1) is accepted for top-level navigation, and
 * `jw.ustc.edu.cn` is the only origin read.  Lookalike hosts such as
 * `evilustc.edu.cn` or `jw.ustc.edu.cn.evil.example` are rejected.
 *
 * Stored credentials are only used for an explicit login or one background
 * reconnect after a genuine expiry.  Logout deletes the vault entry and
 * persists a pause, so a restart cannot replay it.  MFA is never automated.
 *
 * Read requests are limited to the fixed course-table paths below. No caller
 * supplied URL is ever fetched, and the public summary returns only a derived
 * course count and availability, never timetable rows, internal IDs or logs.
 *
 * Background work retains a headless context. Mode changes transfer only
 * school cookies in memory, after closing the old context on the same profile.
 * Logout clears only the dedicated profile, never the user's usual browser.
 */

import { SCHOOL_ORIGIN, SCHOOL_SOURCE } from './school-url.mjs';

export const SCHOOL_LOGIN_URL = `${SCHOOL_ORIGIN}/home`;
export const SCHOOL_STATUS_FILE = 'school.json';
export const SCHOOL_DEVICE_FILE = 'school-device.json';
export const SCHOOL_PROFILE_DIR = 'school-browser';
export const SCHOOL_CAS_LOGIN_URL = 'https://id.ustc.edu.cn/cas/login';

const STATUS_VERSION = 1;
const STATUS_STATES = new Set(['connected', 'signed_out', 'expired', 'unavailable', 'unknown']);
const REASONS = new Set([
  'auth', 'auto', 'browser', 'browser_module_failed', 'browser_missing', 'browser_profile_locked',
  'browser_launch_failed', 'browser_page_unavailable', 'closed', 'credentials', 'incomplete', 'incompatible',
  'logout', 'mfa', 'network', 'origin', 'otp_failed', 'profile_missing', 'timeout', 'window_closed'
]);

function isMfaReason(reason) {
  return reason === 'mfa' || reason === 'otp_failed';
}

const CAS_USERNAME_SELECTOR = 'input[placeholder*="学工号"], input[placeholder*="GID"], input[name="username"], input#username';
const CAS_PASSWORD_SELECTOR = 'input[type="password"]';
const CAS_SUBMIT_SELECTOR = 'button, input[type="submit"]';
const CAS_LOGIN_LABEL = /^(?:登录|登\s*录|立即登录|Sign\s*In|Log\s*In)$/i;
const CAS_BAD_CREDENTIALS = /密码错误|用户名或密码不正确|账号或密码(?:不|错误)|认证信息无效|Invalid\s+credentials|incorrect\s+(?:username|password)/i;
const CAS_MFA = /二次(?:身份)?验证|动态口令|动态密码|邮箱验证码|手机验证码|请输入验证码|验证码已发送|图形验证码|拖动.{0,6}滑块|slide.{0,12}verify|Trusted\s+email|Email\s+verification|Verification\s+code|one[-\s]time\s+(?:password|code)/i;
const MAX_USERNAME_CHARS = 512;
const MAX_PASSWORD_CHARS = 1024;
const CREDENTIAL_CONTROL = /[\u0000-\u001f\u007f]/;

const DEFAULT_LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_AUTO_LOGIN_TIMEOUT_MS = 2 * 60 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 750;
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const DEFAULT_LAUNCH_TIMEOUT_MS = 20_000;


function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
}

function contextUsable(context) {
  if (!context || typeof context.pages !== 'function') return Boolean(context);
  try {
    const pages = context.pages();
    if (!Array.isArray(pages) || pages.length === 0) return false;
    return pages.some((page) => page && (typeof page.isClosed !== 'function' || !page.isClosed()));
  } catch {
    return false;
  }
}

const NOT_CONNECTED_MESSAGES = {
  credentials: '学校未接受已保存的凭据，请核对账号或密码。',
  otp_failed: '学校要求二次验证，自动提交动态口令校验未通过。请核对本机系统时间或重新获取动态口令，也可主动选择「网页手动登录」。',
  mfa: '学校要求二次验证（当前账号尚未导入动态口令）。请添加动态口令或主动选择「网页手动登录」。',
  window_closed: '登录验证窗口已关闭，尚未完成统一身份认证。',
  timeout: '等待统一身份认证超时，请重新登录。'
};

function messageFor(state, reason, { vault = true } = {}) {
  switch (state) {
    case 'connected':
      return '已连接教务系统，可读取课表摘要。';
    case 'pending':
      if (reason === 'otp_failed') return '学校要求二次验证，已自动提交动态口令但校方校验未通过。请核对本机系统时间或重新获取动态口令，也可从任务栏打开学校浏览器或点「打开学校验证窗口」亲自完成验证。';
      if (reason === 'mfa') return '学校要求二次验证（当前账号尚未导入动态口令）。请从任务栏打开学校浏览器，或点「打开学校验证窗口」，亲自完成二次验证；也可在下方为该账号添加动态口令。';
      if (reason === 'auto') return '正在使用已保存的凭据重新连接教务系统。';
      return '请在打开的独立浏览器窗口完成统一身份认证。';
    case 'expired':
      if (reason in NOT_CONNECTED_MESSAGES) return NOT_CONNECTED_MESSAGES[reason];
      if (!vault) return '教务登录已过期。当前系统没有可用的凭据库，无法自动登录，请选择「网页手动登录」。';
      return '教务登录已过期，请重新登录。';
    case 'signed_out':
      if (reason in NOT_CONNECTED_MESSAGES) return NOT_CONNECTED_MESSAGES[reason];
      if (!vault) return '尚未登录教务系统。当前系统没有可用的凭据库，无法保存账号密码，请选择「网页手动登录」。';
      return '尚未登录教务系统。保存账号密码可静默登录，也可主动选择网页登录。';
    case 'unavailable':
      switch (reason) {
        case 'browser_module_failed':
          return '浏览器驱动组件加载失败，无法启动学校浏览器（请重启应用或重新安装插件）。';
        case 'browser_missing':
          return '未找到可用的 Chromium 内核浏览器，无法打开官方登录页。可选择下载插件专用 Chromium。';
        case 'browser_profile_locked':
          return '学校浏览器配置目录正被另一个会话占用，请先关闭已打开的学校浏览器窗口后重试。';
        case 'browser_launch_failed':
        case 'browser':
          return '已检测到浏览器，但启动学校浏览器失败，请稍后重试或重启应用。';
        case 'browser_page_unavailable':
          return '学校浏览器已启动，但无法打开可用页面，请稍后重试。';
        case 'closed':
          return '校园会话已关闭。';
        case 'incompatible':
          return '教务系统页面结构已变化，暂时无法读取课表摘要。';
        case 'network':
          return '暂时无法连接教务系统，请检查网络后重试。';
        case 'origin':
          return '登录跳转到了非官方站点，已停止。';
        default:
          return '教务系统暂时不可用。';
      }
    default:
      return '尚未检查教务登录状态。';
  }
}

function normalizeStored(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const state = STATUS_STATES.has(raw.state) ? raw.state : null;
  if (!state) return null;
  const reason = REASONS.has(raw.reason) ? raw.reason : null;
  const count = Number.isInteger(raw.count) && raw.count >= 0 ? raw.count : null;
  const checkedAt = Number.isFinite(raw.checkedAt) ? raw.checkedAt : null;
  const connectedAt = Number.isFinite(raw.connectedAt) ? raw.connectedAt : null;
  const scheduleAvailable = typeof raw.scheduleAvailable === 'boolean' ? raw.scheduleAvailable : null;
  const credentialPause = raw.credentialPause === true;
  const autoFor = Number.isFinite(raw.autoFor) ? raw.autoFor : null;
  const accountKey = typeof raw.accountKey === 'string' && /^[a-f0-9]{64}$/.test(raw.accountKey) ? raw.accountKey : null;
  if (state === 'connected' && count === null) {
    return {
      state: 'unavailable', count: null, scheduleAvailable: null, checkedAt, connectedAt,
      reason: 'incomplete', credentialPause, autoFor
    };
  }
  return {
    state,
    count: state === 'connected' ? count : null,
    scheduleAvailable: state === 'connected' ? scheduleAvailable : null,
    checkedAt,
    connectedAt,
    reason,
    credentialPause,
    accountKey,
    autoFor
  };
}

function normalizeCredentials(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { username, password } = raw;
  if (typeof username !== 'string' || typeof password !== 'string') return null;
  if (!username || !password) return null;
  if (username.length > MAX_USERNAME_CHARS || password.length > MAX_PASSWORD_CHARS) return null;
  if (CREDENTIAL_CONTROL.test(username) || CREDENTIAL_CONTROL.test(password)) return null;
  return { username, password };
}

function usableVault(vault) {
  if (!vault || typeof vault !== 'object') return null;
  for (const method of ['read', 'save', 'remove', 'exists']) {
    if (typeof vault[method] !== 'function') return null;
  }
  return vault;
}

const defaultLauncher = (browsersDir) => (dir, options) => launchBrowser(options, dir, browsersDir);

async function launchIsolatedWindow(browsersDir, contextOptions) {
  const browser = await launchBrowser({
    headless: false,
    timeout: DEFAULT_LAUNCH_TIMEOUT_MS,
    args: ['--no-first-run', '--no-default-browser-check']
  }, null, browsersDir);
  try {
    const context = await browser.newContext({
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      ...contextOptions
    });
    return { context, close: () => browser.close() };
  } catch (error) {
    await browser.close();
    throw error;
  }
}


async function locatorCount(locator) {
  try {
    if (!locator || typeof locator.count !== 'function') return 0;
    const value = await locator.count();
    return Number.isInteger(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

async function visibleItems(root, selector) {
  if (!root || typeof root.locator !== 'function') return [];
  let locator;
  try { locator = root.locator(selector); } catch { return []; }
  const count = await locatorCount(locator);
  if (!count) return [];
  const items = [];
  for (let index = 0; index < count; index += 1) {
    let item;
    try { item = locator.nth(index); } catch { continue; }
    if (!item) continue;
    let visible = true;
    try {
      if (typeof item.isVisible === 'function') visible = await item.isVisible();
    } catch {
      visible = false;
    }
    if (visible) items.push(item);
  }
  return items;
}

async function elementText(item) {
  try {
    if (item && typeof item.innerText === 'function') {
      const text = await item.innerText();
      if (typeof text === 'string' && text.trim()) return text.trim();
    }
  } catch {
    /* fall through to the value attribute */
  }
  try {
    if (item && typeof item.getAttribute === 'function') {
      const value = await item.getAttribute('value');
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  } catch {
    /* no text */
  }
  return '';
}

async function pageBodyText(page, timeout) {
  if (!page) return '';
  try {
    if (typeof page.bodyText === 'string') return page.bodyText;
    if (typeof page.locator === 'function') {
      const body = page.locator('body');
      if (body && typeof body.innerText === 'function' && (await locatorCount(body)) === 1) {
        const text = await body.innerText({ timeout });
        if (typeof text === 'string') return text;
      }
    }
    if (typeof page.textContent === 'function') {
      const text = await page.textContent('body', { timeout });
      if (typeof text === 'string') return text;
    }
  } catch {
    /* page content is unavailable */
  }
  return '';
}

async function pageElementText(page, id, timeout) {
  if (!page || typeof page.locator !== 'function') return '';
  try {
    const locator = page.locator(`#${id}`);
    if ((await locatorCount(locator)) !== 1) return '';
    const item = typeof locator.first === 'function' ? locator.first() : locator;
    if (typeof item.textContent === 'function') {
      const text = await item.textContent({ timeout });
      if (typeof text === 'string') return text.trim();
    }
    if (typeof item.innerText === 'function') {
      const text = await item.innerText({ timeout });
      if (typeof text === 'string') return text.trim();
    }
  } catch {
    /* element unavailable */
  }
  return '';
}

async function tryCompleteCasOtpFromPage(page, context, credentials, totp, { timeoutMs, now, allowedOrigins = null } = {}) {
  if (!totp?.secret || !context?.request || typeof context.request.post !== 'function') return null;
  const ssoSecond = await pageElementText(page, 'sso-second', timeoutMs);
  if (ssoSecond !== 'true') return null;
  const userObjectId = await pageElementText(page, 'user-object-id', timeoutMs);
  const secondUserId = (await pageElementText(page, 'second-auth-user-id', timeoutMs)) || credentials?.username || '';
  const execution = await pageElementText(page, 'login-page-flowkey', timeoutMs);
  if (!userObjectId || !secondUserId || !execution) return null;
  return completeCasOtpChallenge(context.request, {
    userObjectId,
    username: secondUserId,
    execution,
    totp,
    referer: typeof page.url === 'function' ? page.url() : SCHOOL_CAS_LOGIN_URL,
    trustDevice: true,
    timeoutMs,
    now,
    allowedOrigins
  });
}

/**
 * Submit the school's normal CAS form exactly once.  The current top-level page
 * must be https://id.ustc.edu.cn/cas/login, the form must POST back to that
 * same exact URL (an empty action is the normal page), and there must be one
 * visible username field, one visible password field and one login button.
 * Anything else returns without filling or clicking, so a hostile or changed
 * form can never receive the stored credential.
 */
async function submitOfficialLoginForm(page, credentials, canSubmit = () => true, timeout) {
  const current = page && typeof page.url === 'function' ? parseUrl(page.url()) : null;
  if (!current) return { kind: 'origin' };
  if (current.hostname !== CAS_HOST) return { kind: 'origin' };
  if (!exactLoginUrl(current)) return { kind: 'form' };
  if (typeof page.locator !== 'function') return { kind: 'form' };


  let forms;
  try { forms = await visibleItems(page, 'form:has(input[type="password"])'); } catch { return { kind: 'form' }; }
  const candidates = [];
  for (const candidate of forms) {
    const passwords = await visibleItems(candidate, CAS_PASSWORD_SELECTOR);
    if (passwords.length === 1) candidates.push({ form: candidate, passwords });
  }
  if (candidates.length !== 1) return { kind: 'form' };
  const { form, passwords } = candidates[0];

  let method = '';
  try { method = String((await form.getAttribute('method')) ?? '').trim().toLowerCase(); } catch { method = ''; }
  if (method !== 'post') return { kind: 'form' };

  let formTarget = '';
  try { formTarget = String((await form.getAttribute('target')) ?? '').trim(); } catch { formTarget = ''; }
  if (formTarget && formTarget !== '_self') return { kind: 'form' };

  let action = '';
  try { action = String((await form.getAttribute('action')) ?? '').trim(); } catch { action = ''; }
  if (action && action !== '#') {
    let resolved;
    try { resolved = new URL(action, current); } catch { return { kind: 'form' }; }
    if (!exactLoginUrl(resolved)) return { kind: 'form' };
  }

  const usernames = await visibleItems(form, CAS_USERNAME_SELECTOR);
  if (usernames.length !== 1 || passwords.length !== 1) return { kind: 'form' };

  const controls = await visibleItems(form, CAS_SUBMIT_SELECTOR);
  const buttons = [];
  for (const control of controls) {
    if (!CAS_LOGIN_LABEL.test(await elementText(control))) continue;
    let type = '';
    try { type = String((await control.getAttribute('type')) ?? '').trim().toLowerCase(); } catch { type = ''; }
    if (type && type !== 'submit') continue;
    let formAction = '';
    try { formAction = String((await control.getAttribute('formaction')) ?? '').trim(); } catch { formAction = ''; }
    if (formAction) {
      let resolved;
      try { resolved = new URL(formAction, current); } catch { continue; }
      if (!exactLoginUrl(resolved)) continue;
    }
    let formMethod = '';
    try { formMethod = String((await control.getAttribute('formmethod')) ?? '').trim().toLowerCase(); } catch { formMethod = ''; }
    if (formMethod && formMethod !== 'post') continue;
    let buttonTarget = '';
    try { buttonTarget = String((await control.getAttribute('formtarget')) ?? '').trim(); } catch { buttonTarget = ''; }
    if (buttonTarget && buttonTarget !== '_self') continue;
    buttons.push(control);
  }
  if (buttons.length !== 1) return { kind: 'form' };
  let enabled = true;
  try {
    if (typeof buttons[0].isEnabled === 'function') enabled = await buttons[0].isEnabled();
  } catch {
    enabled = false;
  }
  if (!enabled) return { kind: 'form' };

  const allowed = () => canSubmit() && exactLoginUrl(page.url());
  try {
    if (!allowed()) return { kind: 'origin' };
    await usernames[0].fill(credentials.username, { timeout });
    if (!allowed()) return { kind: 'origin' };
    await passwords[0].fill(credentials.password, { timeout });
  } catch {
    return { kind: 'form' };
  }
  try {
    if (!allowed()) return { kind: 'origin' };
    await buttons[0].click({ timeout });
  } catch {
    return { kind: 'unavailable' };
  }
  return { kind: 'submitted' };
}

/**
 * The school's own `/login` page exposes exactly one unified-login anchor.
 * Follow it at most once, and only when its resolved HTTPS destination is the
 * fixed school entry, never an arbitrary link supplied by page content.
 */
async function followUnifiedLogin(page, current) {
  if (!page || typeof page.locator !== 'function') return { kind: 'missing' };
  const anchors = await visibleItems(page, '#login-unified-wrapper');
  if (anchors.length !== 1) return { kind: 'missing' };
  const anchor = anchors[0];
  let href = '';
  try { href = String((await anchor.getAttribute('href')) ?? '').trim(); } catch { return { kind: 'missing' }; }
  if (!href) return { kind: 'missing' };
  let resolved;
  try { resolved = new URL(href, current); } catch { return { kind: 'origin' }; }
  const allowed = resolved.protocol === 'https:'
    && !resolved.port
    && !resolved.username
    && !resolved.password
    && (
      (resolved.hostname === JW_HOST && resolved.pathname === '/ucas-sso/login')
      || exactLoginUrl(resolved)
    );
  if (!allowed) return { kind: 'origin' };
  let target = '';
  try { target = String((await anchor.getAttribute('target')) ?? '').trim(); } catch { target = ''; }
  if (target && target !== '_self') return { kind: 'missing' };
  if (!/统一身份认证登录/.test(await elementText(anchor))) return { kind: 'missing' };
  try {
    await anchor.click({ noWaitAfter: true });
  } catch {
    return { kind: 'failed' };
  }
  return { kind: 'clicked' };
}
/**
 * @param {object} options
 * @param {string} options.dir campus data directory (profile and status live here)
 * @param {Function} [options.launcher] test seam matching launchPersistentContext
 * @param {Function} [options.browserInstaller] test seam for the explicit managed-browser download
 * @param {Function} [options.now]
 * @param {number} [options.loginTimeoutMs]
 * @param {number} [options.pollIntervalMs]
 * @param {number} [options.requestTimeoutMs]
 * @param {{read:Function,save:Function,remove:Function,exists:Function}} [options.vault]
 *   explicit credential store supplied by the Host; never a page or a browser profile
 * @param {Function} [options.onAccountVerified] called with the verified owner key
 *   (or null) whenever this session confirms who owns the cached data
 */
export function createSchool({
  dir,
  launcher = null,
  now = Date.now,
  blackboardLauncher = null,
  totpEnrollmentLauncher = null,
  totpTestRequestFactory = null,
  browserInstaller = installManagedChromium,
  loginTimeoutMs = DEFAULT_LOGIN_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  autoLoginWaitMs = 12_000,
  launchRetryDelays = [500, 1000, 1500],
  vault = null,
  invalidateAccountData = () => {},
  onAccountVerified = () => {}
} = {}) {
  if (typeof dir !== 'string' || !dir) throw new TypeError('dir must be a non-empty string');
  if (launcher != null && typeof launcher !== 'function') throw new TypeError('launcher must be a function');
  if (blackboardLauncher != null && typeof blackboardLauncher !== 'function') {
    throw new TypeError('blackboardLauncher must be a function');
  }
  if (totpEnrollmentLauncher != null && typeof totpEnrollmentLauncher !== 'function') {
    throw new TypeError('totpEnrollmentLauncher must be a function');
  }
  if (typeof browserInstaller !== 'function') throw new TypeError('browserInstaller must be a function');
  if (vault != null && !usableVault(vault)) {
    throw new TypeError('vault must provide read, save, remove and exists');
  }

  const profileDir = join(dir, SCHOOL_PROFILE_DIR);
  // A browser downloaded for this plugin never shares a machine-wide directory.
  const browsersDir = join(dir, SCHOOL_BROWSERS_DIR);
  const openSchoolBrowser = launcher ?? defaultLauncher(browsersDir);
  const openBlackboardWindow = blackboardLauncher ?? (() => launchIsolatedWindow(browsersDir, { serviceWorkers: 'block' }));
  const openTotpEnrollmentWindow = totpEnrollmentLauncher ?? (() => launchIsolatedWindow(browsersDir, { viewport: { width: 1100, height: 780 } }));
  const isJwTargetUrl = (url) => url.hostname === JW_HOST && !isLoginPath(url.pathname) && url.pathname !== '/ucas-sso/login';
  const statusPath = join(dir, SCHOOL_STATUS_FILE);
  const devicePath = join(dir, SCHOOL_DEVICE_FILE);
  const courseKeyPath = join(dir, 'course-color-key');
  let courseKeySeed;
  let deviceProfile = null;
  const pollMs = Math.max(1, Math.trunc(pollIntervalMs));
  const requestMs = Math.max(1, Math.trunc(requestTimeoutMs));
  const loginMs = Math.max(1, Math.trunc(loginTimeoutMs));
  const autoMs = Math.max(1, Math.min(loginMs, DEFAULT_AUTO_LOGIN_TIMEOUT_MS));
  const autoWaitMs = Math.max(0, Math.trunc(autoLoginWaitMs));
  const credentialsVault = usableVault(vault);
  // Every EAMS read, parse and projection lives in the reader; this session
  // only supplies an authenticated context and owns the status and the profile.
  const reader = createSchoolReader({ requestTimeoutMs: requestMs, courseColorSeed, now });
  const { agendaView, sliceAgenda } = reader;

  mkdirSync(dir, { recursive: true });
  let record = loadRecord();
  let closed = false;
  let activeLogin = null;
  let verifying = null;
  let loginStarting = null;
  let startingContext = null;
  let verifyContext = null;
  let live = null;
  let reading = Promise.resolve();
  let activeReaders = 0;
  const readerWaiters = [];
  let draining = null;
  let loggingOut = null;
  let autoStarting = false;
  let savingCredentials = null;
  let changingAccount = false;
  let autoTask = null;
  let autoWanted = false;
  let resumeCheckedAt = -Infinity;
  let manualBlackboard = null;
  let totpEnrollment = null;
  let lastTotpEnrollment = { state: 'idle', saved: false, message: '' };
  let loginStartingManual = false;
  let launching = 0;
  let queuedReads = 0;
  let replacing = false;
  let closing = null;
  let releasing = null;
  const replacementWaiters = [];
  function releaseReaderWaiters() {
    if (activeReaders === 0) {
      while (readerWaiters.length) readerWaiters.shift()();
    }
  }

  function waitForReaders() {
    if (activeReaders === 0) return Promise.resolve();
    return new Promise((resolve) => readerWaiters.push(resolve));
  }

  function serialized(task) {
    queuedReads += 1;
    const run = reading.then(task, task).finally(() => {
      queuedReads -= 1;
    });
    reading = run.then(() => undefined, () => undefined);
    return run;
  }

  // `strict` is the hand-over to a replacement copy: a close that fails there
  // means the profile cannot be confirmed released.
  async function dropLive({ strict = false } = {}) {
    const current = live;
    if (!strict) live = null;
    if (!current) return;
    let finishDrain;
    const prevDrain = draining;
    const nextDrain = new Promise((resolve) => { finishDrain = resolve; });
    draining = nextDrain;
    try {
      if (prevDrain) await prevDrain;
      await waitForReaders();
      if (strict) {
        await current.context.close();
        live = null;
      } else await closeQuietly(current.context);
    } finally {
      if (draining === nextDrain) draining = null;
      finishDrain();
    }
  }

  function loadRecord() {
    let raw;
    try {
      raw = JSON.parse(readFileSync(statusPath, 'utf8'));
    } catch (error) {
      return error && error.code === 'ENOENT' ? null : {
        state: 'unknown', count: null, scheduleAvailable: null, checkedAt: null,
        connectedAt: null, reason: null, credentialPause: false, autoFor: null
      };
    }
    return normalizeStored(raw);
  }

  function persist(force = false) {
    if (!record || replacing || (closed && !force)) return;
    const temporary = `${statusPath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({ version: STATUS_VERSION, ...record }), { mode: 0o600 });
      renameSync(temporary, statusPath);
    } catch {
      try { unlinkSync(temporary); } catch { /* retain the in-memory status */ }
    }
  }

  function courseColorSeed() {
    if (courseKeySeed) return courseKeySeed;
    try {
      const stored = readFileSync(courseKeyPath);
      if (stored.length === 32) return (courseKeySeed = stored);
    } catch { /* an older installation has no palette key yet */ }
    const fresh = randomBytes(32);
    try { writeFileSync(courseKeyPath, fresh, { flag: 'wx', mode: 0o600 }); }
    catch { /* still stable for the lifetime of this host */ }
    return (courseKeySeed = fresh);
  }

  function loadOrCreateDeviceProfile() {
    if (deviceProfile) return deviceProfile;
    try {
      const parsed = normalizeRiskDeviceProfile(JSON.parse(readFileSync(devicePath, 'utf8')));
      if (parsed) return (deviceProfile = parsed);
    } catch { /* missing or unreadable device profile */ }
    const fresh = createRiskDeviceProfile();
    if (!replacing && !closed) {
      const temporary = `${devicePath}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temporary, JSON.stringify(fresh), { mode: 0o600 });
        renameSync(temporary, devicePath);
      } catch {
        try { unlinkSync(temporary); } catch { /* retain in-memory device profile */ }
      }
    }
    return (deviceProfile = fresh);
  }

  function clearDeviceProfile() {
    deviceProfile = null;
    try { unlinkSync(devicePath); } catch { /* already absent */ }
  }

  function launchFailureReason(error) {
    if (error?.reason === 'network') return 'network';
    return REASONS.has(error?.reason) ? error.reason : 'browser_launch_failed';
  }

  function view(state, { count = null, scheduleAvailable = null, checkedAt = null, reason = null } = {}) {
    const connected = state === 'connected' && Number.isInteger(count) && count >= 0;
    if (state === 'connected' && !connected) {
      state = 'unavailable';
      reason = 'incomplete';
    }
    const fault = faultForStatus(state, reason);
    return {
      state,
      connected,
      authenticated: connected,
      count: connected ? count : null,
      scheduleAvailable: connected && typeof scheduleAvailable === 'boolean' ? scheduleAvailable : null,
      source: SCHOOL_SOURCE,
      message: messageFor(state, reason, { vault: vaultAvailable() }),
      checkedAt: iso(checkedAt),
      reason,
      ...(fault ? { fault } : {})
    };
  }

  function viewRecord() {
    if (closed) return view('unavailable', { reason: 'closed' });
    if (!record) return view('signed_out');
    return view(record.state, {
      count: record.count,
      scheduleAvailable: record.scheduleAvailable,
      checkedAt: record.checkedAt,
      reason: record.reason
    });
  }

  function save({ state, count = null, scheduleAvailable = null, reason = null, accountKey = record?.accountKey ?? null }) {
    if (closed) return view('unavailable', { reason: 'closed' });
    const timestamp = now();
    record = {
      state,
      count: state === 'connected' ? count : null,
      scheduleAvailable: state === 'connected' ? scheduleAvailable : null,
      checkedAt: timestamp,
      connectedAt: state === 'connected' ? timestamp : record?.connectedAt ?? null,
      accountKey: state === 'signed_out' ? null : accountKey,
      reason,
      credentialPause: record?.credentialPause === true,
      autoFor: state === 'connected' ? null : record?.autoFor ?? null
    };
    persist();
    return viewRecord();
  }

  function saveConnected(result) {
    if (!Number.isInteger(result.count) || result.count < 0) return save({ state: 'unavailable', reason: 'incompatible' });
    resumeCheckedAt = -Infinity;
    if (record?.accountKey && record.accountKey !== result.accountKey) invalidateAccountData();
    const saved = save({
      state: 'connected',
      count: result.count,
      scheduleAvailable: result.scheduleAvailable === true,
      accountKey: result.accountKey
    });
    if (saved.state === 'connected') onAccountVerified(result.accountKey);
    return saved;
  }

  function saveUnavailable(reason) {
    return save({ state: 'unavailable', reason });
  }

  function saveNotConnected(priorConnected, reason = null) {
    return save({ state: priorConnected ? 'expired' : 'signed_out', reason });
  }

  function saveLoggedOut() {
    if (closed) return view('unavailable', { reason: 'closed' });
    record = {
      state: 'signed_out',
      count: null,
      scheduleAvailable: null,
      checkedAt: now(),
      connectedAt: null,
      reason: 'logout',
      credentialPause: true,
      autoFor: null
    };
    persist();
    return viewRecord();
  }

  function vaultAvailable() {
    return Boolean(credentialsVault && credentialsVault.available !== false);
  }

  function hasTotpVault() {
    return Boolean(
      vaultAvailable()
      && typeof credentialsVault.readTotp === 'function'
      && typeof credentialsVault.saveTotp === 'function'
      && typeof credentialsVault.removeTotp === 'function'
      && typeof credentialsVault.existsTotp === 'function'
    );
  }

  async function readStoredCredentials() {
    if (!credentialsVault || !vaultAvailable()) return null;
    try {
      return normalizeCredentials(await credentialsVault.read());
    } catch {
      return null;
    }
  }

  async function removeStoredCredentials() {
    if (!credentialsVault || !vaultAvailable()) return false;
    try {
      await credentialsVault.remove();
      return true;
    } catch {
      return false;
    }
  }

  async function readStoredTotp() {
    if (!hasTotpVault()) return null;
    try {
      return await credentialsVault.readTotp();
    } catch {
      return null;
    }
  }

  async function existsStoredTotp() {
    if (!hasTotpVault()) return false;
    try {
      return (await credentialsVault.existsTotp()) === true;
    } catch {
      return false;
    }
  }

  function saveRequiresLogout() {
    return Boolean(
      closed
      || loggingOut
      || live
      || activeLogin
      || loginStarting
      || verifying
      || autoStarting
      || startingContext
      || verifyContext
      || record?.state === 'connected'
    );
  }

  function credentialView({ saved = false, totpSaved = false } = {}) {
    const available = vaultAvailable();
    return {
      saved: saved === true && available,
      available,
      enabled: saved === true && available && record?.credentialPause !== true,
      requiresLogout: saveRequiresLogout(),
      totpSaved: totpSaved === true && hasTotpVault(),
      totpEnrolling: Boolean(totpEnrollment)
    };
  }

  function emptySignedOutRecord() {
    return {
      state: 'signed_out', count: null, scheduleAvailable: null, checkedAt: now(),
      connectedAt: null, reason: null, credentialPause: false, autoFor: null
    };
  }

  /** Boolean-only summary: never expose the stored account, password or TOTP secret. */
  async function credentialStatus() {
    if (!credentialsVault || !vaultAvailable()) {
      return { saved: false, available: false, enabled: false, requiresLogout: false, totpSaved: false, totpEnrolling: false };
    }
    let saved = false;
    let totpSaved = false;
    try {
      saved = (await credentialsVault.exists()) === true;
      if (hasTotpVault()) totpSaved = (await credentialsVault.existsTotp()) === true;
    } catch {
      return { saved: false, available: false, enabled: false, requiresLogout: saveRequiresLogout(), totpSaved: false, totpEnrolling: Boolean(totpEnrollment) };
    }
    return credentialView({ saved, totpSaved });
  }

  function ownsCachedData() {
    return !closed && !loggingOut && !changingAccount && Number.isFinite(record?.connectedAt);
  }

  function saveCredentials(data) {
    if (savingCredentials) return savingCredentials;
    savingCredentials = storeCredentials(data).finally(() => {
      changingAccount = false;
      savingCredentials = null;
    });
    return savingCredentials;
  }

  async function storeCredentials(data) {
    // Account changes rewrite the shared status and vault; wait for a hand-over to end.
    await replacementEnd();
    if (!credentialsVault || !vaultAvailable()) {
      return { saved: false, available: false, enabled: false, requiresLogout: false };
    }
    // A new saved account must never inherit the old account's live session.
    if (saveRequiresLogout()) {
      return {
        saved: false, available: true, enabled: false,
        requiresLogout: true, reason: 'logout_required'
      };
    }
    const credentials = normalizeCredentials(data);
    if (!credentials) {
      return { saved: false, available: true, enabled: false, requiresLogout: false };
    }

    let previous = null;
    try { previous = await readStoredCredentials(); } catch { previous = null; }
    // A concurrent summary/auto may have started while the old value was read.
    if (saveRequiresLogout()) {
      return {
        saved: false, available: true, enabled: false,
        requiresLogout: true, reason: 'logout_required'
      };
    }
    const sameAccount = Boolean(previous && previous.username === credentials.username);
    const preservedTotp = sameAccount ? await readStoredTotp() : null;
    if (!sameAccount) {
      changingAccount = true;
      invalidateAccountData();
      // Invalidate the old owned session without deleting the user's browser
      // profile: clear cookies in the dedicated profile and require success.
      autoWanted = false;
      const cleared = await clearDedicatedCookies();
      if (!cleared || saveRequiresLogout()) {
        record = record
          ? { ...record, credentialPause: true, autoFor: null }
          : { ...emptySignedOutRecord(), credentialPause: true };
        persist();
        return {
          saved: false, available: true, enabled: false,
          requiresLogout: true, reason: 'logout_required',
          totpSaved: await existsStoredTotp()
        };
      }
      if (previous || record?.accountKey) clearDeviceProfile();
      record = { ...emptySignedOutRecord(), credentialPause: true };
      persist();
    }

    try {
      await credentialsVault.save(preservedTotp ? { ...credentials, totp: preservedTotp } : credentials);
    } catch (error) {
      const invalid = error?.code === 'invalid-input';
      return { saved: false, available: invalid, enabled: false, requiresLogout: saveRequiresLogout(),
        reason: invalid ? 'invalid_input' : 'vault_unavailable',
        totpSaved: await existsStoredTotp() };
    }
    record = record
      ? { ...record, credentialPause: false, autoFor: null }
      : emptySignedOutRecord();
    persist();
    return { saved: true, available: true, enabled: true, requiresLogout: false, totpSaved: await existsStoredTotp() };
  }

  function casApiLogin(request, url, credentials, totp, options) {
    return authenticateCasByApi(request, url, credentials, totp, {
      timeoutMs: requestMs,
      now,
      deviceProfile: loadOrCreateDeviceProfile(),
      trustDevice: true,
      badCredentialsRe: CAS_BAD_CREDENTIALS,
      mfaRe: CAS_MFA,
      ...options
    });
  }

  async function requireTotpVault(vaultMsg, { requireAccount = false, accountMsg = '', checkBusy = false } = {}) {
    await replacementEnd();
    if (closed || (checkBusy && replacing)) throw accessError('SCHOOL_CLOSED', '校园会话已关闭。');
    if (checkBusy && (loggingOut || changingAccount)) {
      throw accessError('SCHOOL_LOGIN_PENDING', '账号操作正在进行，请稍后再试。');
    }
    if (!hasTotpVault()) throw accessError('VAULT_UNAVAILABLE', vaultMsg);
    if (!requireAccount) return null;
    const creds = await readStoredCredentials();
    if (!creds) throw accessError('ACCOUNT_REQUIRED', accountMsg);
    return creds;
  }

  async function importTotp(data) {
    const creds = await requireTotpVault('当前系统没有可用的系统凭据库，无法保存动态口令。', {
      requireAccount: true,
      accountMsg: '请先保存学校学号与密码，再为该账号绑定动态口令。'
    });
    const raw = typeof data === 'string' ? data : (data?.code ?? data?.input ?? '');
    const parsed = parseOtpImport(raw);
    if (!parsed.name) parsed.name = creds.username.slice(0, 64);
    try {
      await credentialsVault.saveTotp(parsed);
    } catch (error) {
      if (error?.code === 'account-required') throw accessError('ACCOUNT_REQUIRED', '请先保存学校学号与密码，再为该账号绑定动态口令。');
      if (error?.code === 'invalid-input') throw new SchoolTotpError(error.message, 'invalid_totp');
      throw accessError('VAULT_UNAVAILABLE', '未能写入系统凭据库，请检查系统凭据服务后重试。');
    }
    lastTotpEnrollment = { state: 'idle', saved: true, message: '' };
    return credentialStatus();
  }

  async function removeTotp() {
    await requireTotpVault('当前系统没有可用的系统凭据库，无法删除动态口令。');
    await stopTotpEnrollment();
    try {
      await credentialsVault.removeTotp();
    } catch {
      throw accessError('VAULT_UNAVAILABLE', '未能从系统凭据库删除动态口令，请稍后重试。');
    }
    lastTotpEnrollment = { state: 'idle', saved: false, message: '' };
    return credentialStatus();
  }

  async function exportTotp() {
    await requireTotpVault('当前系统没有可用的系统凭据库，无法导出动态口令。');
    let totp;
    try {
      totp = await credentialsVault.readTotp();
    } catch {
      throw accessError('VAULT_UNAVAILABLE', '无法读取系统凭据库中的动态口令，请稍后重试。');
    }
    if (!totp) throw accessError('TOTP_NOT_FOUND', '尚未导入动态口令，无法导出。');
    if (!totp.name) {
      const creds = await readStoredCredentials();
      if (creds?.username) totp = { ...totp, name: creds.username.slice(0, 64) };
    }
    return { uri: encodeOtpMigrationUri(totp) };
  }

  async function testTotp() {
    const credentials = await requireTotpVault('当前系统没有可用的系统凭据库，无法读取动态口令。', {
      requireAccount: true,
      accountMsg: '请先保存学校学号与密码，再测试动态口令。'
    });
    const totp = await readStoredTotp();
    if (!totp) throw accessError('TOTP_NOT_FOUND', '当前账号尚未导入动态口令，无法测试。');
    return testCasTotp(credentials, totp, {
      entryUrl: `${SCHOOL_ORIGIN}/ucas-sso/login`,
      timeoutMs: requestMs,
      now,
      ...(typeof totpTestRequestFactory === 'function' ? { requestFactory: totpTestRequestFactory } : {}),
      isTargetUrl: isJwTargetUrl
    });
  }

  function totpEnrollmentStatus() {
    if (totpEnrollment) {
      return {
        state: totpEnrollment.captured ? 'captured' : 'pending',
        active: true,
        saved: totpEnrollment.captured,
        message: totpEnrollment.message
      };
    }
    return { ...lastTotpEnrollment, active: false };
  }

  async function stopTotpEnrollment() {
    const session = totpEnrollment;
    if (!session) return totpEnrollmentStatus();
    session.stopped = true;
    await closeQuietly(session.browser);
    try { await session.task; } catch { /* enrollment settles its own state */ }
    return totpEnrollmentStatus();
  }

  async function startTotpEnrollment() {
    const creds = await requireTotpVault('当前系统没有可用的系统凭据库，无法保存动态口令。', {
      requireAccount: true,
      accountMsg: '请先保存学校学号与密码，再通过浏览器为该账号获取动态口令。',
      checkBusy: true
    });
    if (totpEnrollment) {
      try { await totpEnrollment.page?.bringToFront?.(); } catch { /* closing */ }
      return totpEnrollmentStatus();
    }
    const session = {
      browser: null,
      page: null,
      stopped: false,
      captured: false,
      error: '',
      expectedUsername: creds.username,
      saving: Promise.resolve(),
      message: '请在打开的独立浏览器窗口登录统一身份认证，进入动态口令页面后点击「点我获取二维码」并完成验证；获取到动态口令后将自动保存并关闭窗口。'
    };
    totpEnrollment = session;
    const isAlive = () => !closed && !loggingOut && !session.stopped && totpEnrollment === session;

    const attachPageListener = (page) => {
      if (!page || typeof page.on !== 'function') return;
      page.on('response', (res) => {
        const resUrl = parseUrl(typeof res.url === 'function' ? res.url() : res.url);
        if (!resUrl || resUrl.hostname !== CAS_HOST || responseStatus(res) !== 200) return;
        if (!CAS_OTP_GENERATE_PATH_RE.test(resUrl.pathname)) return;
        session.saving = session.saving.then(async () => {
          if (!isAlive() || session.captured || session.error) return;
          let body = null;
          try {
            body = typeof res.json === 'function' ? await res.json() : JSON.parse(await res.text());
          } catch {
            return;
          }
          const parsed = parseGenerateSecretPayload(body);
          if (!parsed || !isAlive()) return;
          if (parsed.userId && parsed.userId.toLowerCase() !== session.expectedUsername.toLowerCase()) {
            session.error = '捕获到的动态口令与当前已保存的学校学号不一致，未保存。';
            session.message = session.error;
            return;
          }
          try {
            await credentialsVault.saveTotp({ ...parsed, name: parsed.name || session.expectedUsername.slice(0, 64) });
          } catch (error) {
            session.error = error?.code === 'account-required'
              ? '已保存的学校账号已不存在，未能保存动态口令。'
              : '已读取到动态口令，但写入系统凭据库失败。';
            session.message = session.error;
            return;
          }
          session.captured = true;
          session.message = '动态口令已获取并保存到当前账号。';
        }).catch(() => {});
      });
    };

    session.task = (async () => {
      let finalState = 'closed';
      let finalMessage = '未捕获到动态口令，浏览器窗口已关闭。';
      try {
        session.browser = await openTotpEnrollmentWindow();
        if (!isAlive()) return;
        const { context } = session.browser;
        if (typeof context.on === 'function') {
          try { context.on('page', attachPageListener); } catch { /* optional */ }
        }
        session.page = await pickPage(context);
        attachPageListener(session.page);
        if (!isAlive()) return;
        await session.page.goto(CAS_OTP_ENROLL_URL, { waitUntil: 'domcontentloaded', timeout: requestMs });
        const end = now() + loginMs;
        while (isAlive() && now() < end && !session.page.isClosed()) {
          const current = parseUrl(session.page.url());
          if (!current || !officialHost(current.hostname)) {
            finalState = 'error';
            finalMessage = '浏览器跳转到了非官方站点，已停止获取动态口令。';
            break;
          }
          await session.saving;
          if (session.captured || session.error) break;
          await sleep(pollMs);
        }
        await session.saving;
        if (finalState === 'closed') {
          if (session.captured) {
            finalState = 'captured';
            finalMessage = '动态口令已获取并保存到当前账号。';
          } else if (session.error) {
            finalState = 'error';
            finalMessage = session.error;
          } else if (now() >= end) {
            finalState = 'error';
            finalMessage = '等待获取动态口令超时，请重新尝试。';
          }
        }
      } catch (error) {
        finalState = 'error';
        finalMessage = messageFor('unavailable', launchFailureReason(error));
      } finally {
        await session.saving.catch(() => {});
        await closeQuietly(session.browser);
        lastTotpEnrollment = {
          state: session.stopped && !session.captured ? 'idle' : finalState,
          saved: session.captured,
          message: session.stopped && !session.captured ? '' : finalMessage
        };
        if (totpEnrollment === session) totpEnrollment = null;
      }
    })();

    return totpEnrollmentStatus();
  }

  async function forgetCredentials() {
    await replacementEnd();
    record = record
      ? { ...record, credentialPause: true, autoFor: null }
      : { ...emptySignedOutRecord(), credentialPause: true };
    persist();
    await stopTotpEnrollment();
    if (activeLogin || loginStarting || autoStarting || verifying) {
      try { await stopLogin(); } catch { /* the login records its own state */ }
    }
    await removeStoredCredentials();
    return credentialStatus();
  }

  function requestAutoReconnect() {
    autoWanted = true;
  }

  function flushAutoReconnect() {
    if (!autoWanted) return;
    autoWanted = false;
    maybeAutoReconnect();
  }

  /**
   * One background reconnect for one genuine expiry.  The persisted
   * `autoFor === connectedAt` latch makes a failed attempt stay failed across
   * repeated summary/agenda calls and Host restarts; only a new explicit save
   * or a successful login clears it.
   */
  function maybeAutoReconnect() {
    if (closed || loggingOut || changingAccount || activeLogin || loginStarting || verifying || autoStarting) return null;
    if (!credentialsVault || !vaultAvailable()) return null;
    if (!record || record.state !== 'expired' || record.credentialPause === true) return null;
    if (!Number.isFinite(record.connectedAt) || record.autoFor === record.connectedAt) return null;
    const epoch = record.connectedAt;
    record = { ...record, autoFor: epoch };
    persist();
    autoStarting = true;
    autoTask = (async () => {
      const credentials = await readStoredCredentials();
      if (!credentials || closed || loggingOut) return;
      if (!record || record.state !== 'expired' || record.autoFor !== epoch || record.credentialPause === true) return;
      await startLogin(credentials);
    })().catch(() => undefined).finally(() => {
      autoStarting = false;
      autoTask = null;
    });
    return autoTask;
  }

  async function launch(headless = true, { allowDuringLogout = false } = {}) {
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const launchOptions = {
      headless,
      timeout: DEFAULT_LAUNCH_TIMEOUT_MS,
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      viewport: { width: 1100, height: 780 },
      args: ['--no-first-run', '--no-default-browser-check', '--disable-session-crashed-bubble', '--hide-crash-restore-bubble']
    };
    for (let attempt = 0; ; attempt += 1) {
      if (closed || replacing || (loggingOut && !allowDuringLogout)) throw new LaunchError('closed');
      let context;
      launching += 1;
      try {
        context = await openSchoolBrowser(profileDir, launchOptions);
      } catch (error) {
        if (error?.reason === 'network') throw new LaunchError('network');
        const reason = classifyBrowserLaunchError(error);
        if (reason === 'browser_profile_locked' && attempt < launchRetryDelays.length && !closed && !replacing && (!loggingOut || allowDuringLogout)) {
          await sleep(launchRetryDelays[attempt]);
          continue;
        }
        throw new LaunchError(reason);
      } finally {
        launching -= 1;
      }
      if (!context || typeof context.close !== 'function') throw new LaunchError('browser_launch_failed');
      return context;
    }
  }

  async function closeQuietly(context) {
    if (!context) return;
    try { await context.close(); } catch { /* already closed */ }
  }

  // Chromium may discard session cookies on close. Carry just the school jar
  // across modes; never export browser storage or persist this transfer.
  async function switchMode(context, headless) {
    const cookies = (await context.cookies?.() ?? []).filter(cookie => officialHost(cookie.domain.replace(/^\./, '')));
    await context.close();
    if (closed || loggingOut) return null;
    const next = await launch(headless);
    try {
      if (closed || loggingOut) {
        await closeQuietly(next);
        return null;
      }
      if (cookies.length) await next.addCookies(cookies);
      return next;
    } catch (error) {
      await closeQuietly(next);
      throw error;
    }
  }

  async function pickPage(context) {
    let pages = [];
    if (typeof context.pages === 'function') {
      try { pages = context.pages() ?? []; } catch { pages = []; }
    }
    let page = Array.isArray(pages) ? pages.find((candidate) => candidate && !candidate.isClosed?.()) : null;
    if (!page && typeof context.newPage === 'function') {
      try {
        page = await context.newPage();
      } catch (err) {
        const mapped = classifyBrowserLaunchError(err);
        throw new LaunchError(mapped === 'browser_profile_locked' ? mapped : 'browser_page_unavailable');
      }
    }
    if (!page) throw new LaunchError('browser_page_unavailable');
    return page;
  }

  function retainContext(context) {
    live = { context, casReady: false, casRefreshedAt: 0, casRefreshing: null, blackboard: null, bbRecovery: null };
    if (typeof context.on === 'function') {
      try {
        context.on('close', () => {
          if (live?.context === context) live = null;
        });
      } catch {
        /* a context without events still works until close() */
      }
    }
  }

  function retainSession(session) {
    session.retained = true;
    retainContext(session.context);
    if (live?.context === session.context) {
      live.casReady = true;
      live.casRefreshedAt = now();
    }
  }

  async function ensureCasSession(liveRef, { force = false } = {}) {
    if (!liveRef || live !== liveRef || closed || loggingOut || record?.credentialPause === true || !vaultAvailable()) {
      return false;
    }
    if (!force && liveRef.casReady === true) return true;
    if (liveRef.casRefreshing) return liveRef.casRefreshing;

    liveRef.casRefreshing = (async () => {
      const casProbeUrl = `${SCHOOL_CAS_LOGIN_URL}?service=${encodeURIComponent(SCHOOL_LOGIN_URL)}`;
      let probe;
      try {
        probe = await liveRef.context.request.get(casProbeUrl, {
          maxRedirects: 0,
          failOnStatusCode: false,
          timeout: Math.min(requestMs, 10_000)
        });
      } catch {
        liveRef.casReady = true;
        return false;
      }
      if (!probe || typeof probe.text !== 'function') {
        await disposeResponse(probe);
        liveRef.casReady = true;
        return false;
      }
      const status = responseStatus(probe);
      if (status >= 300 && status < 400) {
        const loc = responseLocation(probe);
        await disposeResponse(probe);
        let next = null;
        try { next = loc ? new URL(loc, casProbeUrl) : null; } catch { next = null; }
        if (next && next.hostname === JW_HOST) {
          liveRef.casReady = true;
          liveRef.casRefreshedAt = now();
          return true;
        }
        liveRef.casReady = true;
        return false;
      }
      if (status !== 200) {
        await disposeResponse(probe);
        liveRef.casReady = true;
        return false;
      }
      let probeText = '';
      try { probeText = await probe.text(); } catch { probeText = ''; }
      await disposeResponse(probe);
      if (!/cas|id\.ustc\.edu\.cn|password|username/i.test(probeText)) {
        liveRef.casReady = true;
        return false;
      }

      const credentials = await readStoredCredentials();
      if (!credentials || closed || loggingOut || live !== liveRef) {
        liveRef.casReady = true;
        return false;
      }
      const totp = await readStoredTotp();
      if (closed || loggingOut || live !== liveRef) {
        liveRef.casReady = true;
        return false;
      }
      if (typeof liveRef.context.request?.post === 'function') {
        const apiRes = await casApiLogin(liveRef.context.request, casProbeUrl, credentials, totp, {
          isTargetUrl: (url) => url.hostname === JW_HOST
        });
        if (closed || loggingOut || live !== liveRef) return false;
        if (apiRes.kind === 'authenticated') {
          liveRef.casReady = true;
          liveRef.casRefreshedAt = now();
          return true;
        }
        if (apiRes.kind === 'mfa') {
          beginCasMfa(liveRef, apiRes.url ?? parseUrl(casProbeUrl), apiRes.otpAttempted ? 'otp_failed' : 'mfa');
          return false;
        }
        if (apiRes.kind === 'credentials' || apiRes.kind === 'origin' || apiRes.kind === 'network') {
          return false;
        }
      }
      if (typeof liveRef.context.newPage !== 'function') {
        liveRef.casReady = true;
        return false;
      }

      let page = null;
      try {
        page = await liveRef.context.newPage();
        await page.goto(casProbeUrl, { waitUntil: 'domcontentloaded', timeout: requestMs });
        if (closed || loggingOut || live !== liveRef) return false;
        let submitted = false;
        let otpTried = false;
        let formMisses = 0;
        const deadline = now() + Math.min(autoMs, 25_000);
        while (!closed && !loggingOut && live === liveRef && !page.isClosed() && now() < deadline) {
          const current = parseUrl(page.url());
          if (!current || !officialHost(current.hostname)) return false;
          if (current.hostname === JW_HOST) {
            liveRef.casReady = true;
            liveRef.casRefreshedAt = now();
            return true;
          }
          const body = await pageBodyText(page);
          if ((submitted || !exactLoginUrl(current) || /图形验证码|滑块/.test(body)) && CAS_MFA.test(body)) {
            let challengeReason = 'mfa';
            if (!otpTried && totp) {
              otpTried = true;
              const otp = await tryCompleteCasOtpFromPage(page, liveRef.context, credentials, totp, { timeoutMs: requestMs, now });
              if (closed || loggingOut || live !== liveRef) return false;
              if (otp?.kind === 'redirect') {
                await page.goto(otp.location, { waitUntil: 'domcontentloaded', timeout: requestMs });
                continue;
              }
              if (otp !== null) challengeReason = 'otp_failed';
            }
            beginCasMfa(liveRef, current, challengeReason);
            return false;
          }
          if (submitted && CAS_BAD_CREDENTIALS.test(body)) {
            return false;
          }
          if (!submitted && exactLoginUrl(current)) {
            const res = await submitOfficialLoginForm(page, credentials);
            if (closed || loggingOut || live !== liveRef) return false;
            if (res.kind === 'submitted') {
              submitted = true;
              formMisses = 0;
            } else if (res.kind === 'origin' || res.kind === 'unavailable') {
              return false;
            } else {
              formMisses += 1;
              if (formMisses >= 15) return false;
            }
          }
          await sleep(pollMs);
        }
        return false;
      } catch {
        return false;
      } finally {
        if (page) {
          try { await page.close(); } catch { /* ignore */ }
        }
      }
    })().finally(() => {
      liveRef.casRefreshing = null;
    });
    return liveRef.casRefreshing;
  }

  function restrictSchoolPage(page, origins) {
    return page.route('**/*', route => {
      const url = parseUrl(route.request().url());
      return url && origins.has(url.origin) ? route.continue() : route.abort();
    });
  }

  async function blackboardPage(context, timeout) {
    const page = await context.newPage();
    try {
      await restrictSchoolPage(page, BB_AUTH_ORIGINS);
      await page.goto(bbPortalUrl, { waitUntil: 'domcontentloaded', timeout });
      return page;
    } catch (error) {
      await closeQuietly(page);
      throw error;
    }
  }

  async function continueBlackboardLogin(page, url, followed, timeout) {
    if (url.origin !== BB_ORIGIN) return false;
    const gateway = url.pathname === BB_GATEWAY_PATH;
    // frameset.jsp can contain a guest portal instead of redirecting to login.
    if (isBlackboardPortal(url)) {
      let guest = false;
      for (const frame of page.frames?.() ?? [page]) {
        if (parseUrl(frame.url())?.origin !== BB_ORIGIN) continue;
        if (await locatorCount(frame.locator?.('form#loginForm, a[id="topframe.login.label"]'))) {
          guest = true;
          break;
        }
      }
      if (!guest) return false;
    } else if (!gateway && url.pathname !== '/' && !url.pathname.startsWith('/webapps/login')) return false;
    const target = gateway ? bbGatewayLoginUrl : bbLoginUrl.href;
    if (followed.has(target)) throw blackboardAuthError('expired');
    followed.add(target);
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout });
    return true;
  }

  async function recoverBlackboard(liveRef) {
    if (liveRef.bbRecovery) return liveRef.bbRecovery;
    const last = liveRef.blackboard;
    if (last?.state === 'mfa') return 'mfa';
    if (last?.state === 'credentials' && now() - last.at < BB_REJECTED_CREDENTIALS_BACKOFF_MS) return 'credentials';
    const alive = () => !closed && !loggingOut && !changingAccount && !activeLogin && !loginStarting && !manualBlackboard && live === liveRef;
    liveRef.blackboard = { state: 'pending', at: now() };
    liveRef.bbRecovery = (async () => {
      let page;
      try {
        const timeout = Math.min(BB_RECOVERY_TIMEOUT_MS, requestMs, autoMs);
        const end = performance.now() + timeout;
        const remaining = () => Math.max(1, Math.ceil(end - performance.now()));
        page = await blackboardPage(liveRef.context, remaining());
        let credentials;
        let totp;
        const submitted = new Set();
        const followed = new Set();
        const otpTried = new Set();
        while (alive() && !page.isClosed() && performance.now() < end) {
          const url = parseUrl(page.url());
          if (!url || !BB_AUTH_ORIGINS.has(url.origin)) break;
          if (await continueBlackboardLogin(page, url, followed, remaining())) continue;
          if (isBlackboardPortal(url)) return 'connected';
          if (isBlackboardCas(url)) {
            // The network gateway and Blackboard can each request a CAS ticket.
            const service = url.searchParams.get('service');
            const sent = submitted.has(service);
            const text = await pageBodyText(page, remaining());
            if (CAS_MFA.test(text) && (sent || /图形验证码|滑块/.test(text))) {
              if (!otpTried.has(service)) {
                otpTried.add(service);
                totp ??= await readStoredTotp() ?? false;
                if (totp) {
                  const otp = await tryCompleteCasOtpFromPage(page, liveRef.context, credentials || null, totp, {
                    timeoutMs: remaining(),
                    now,
                    allowedOrigins: BB_AUTH_ORIGINS
                  });
                  if (otp?.kind === 'redirect') {
                    await page.goto(otp.location, { waitUntil: 'domcontentloaded', timeout: remaining() });
                    continue;
                  }
                }
              }
              return 'mfa';
            }
            if (sent && CAS_BAD_CREDENTIALS.test(text)) return 'credentials';
            if (!sent) {
              if (record?.credentialPause === true || !vaultAvailable()) return 'manual';
              credentials ??= await readStoredCredentials() ?? false;
              if (!credentials) return 'manual';
              const canSubmit = () => alive() && record?.credentialPause !== true && isBlackboardCas(parseUrl(page.url()));
              if (!canSubmit() || performance.now() >= end) break;
              if (typeof liveRef.context.request?.post === 'function') {
                totp ??= await readStoredTotp() ?? false;
                const apiRes = await casApiLogin(liveRef.context.request, url.href, credentials, totp || null, {
                  timeoutMs: remaining(),
                  allowedOrigins: BB_AUTH_ORIGINS,
                  isTargetUrl: (u) => u.origin === BB_ORIGIN && !isBlackboardCas(u)
                });
                if (!alive()) break;
                if (apiRes.kind === 'authenticated') {
                  submitted.add(service);
                  await page.goto(apiRes.url?.href || bbPortalUrl, { waitUntil: 'domcontentloaded', timeout: remaining() });
                  continue;
                }
                if (apiRes.kind === 'credentials') return 'credentials';
                if (apiRes.kind === 'mfa') return 'mfa';
                if (apiRes.kind === 'origin' || apiRes.kind === 'network') break;
              }
              const result = await submitOfficialLoginForm(page, credentials, canSubmit, remaining());
              if (result.kind === 'origin' || result.kind === 'unavailable') break;
              if (result.kind === 'submitted') submitted.add(service);
            }
          } else if (url.hostname === CAS_HOST && CAS_MFA.test(await pageBodyText(page, remaining()))) {
            return 'mfa';
          }
          await sleep(Math.min(pollMs, remaining()));
        }
      } catch { /* retain the owner; a Blackboard login failure is not an EAMS failure */ }
      finally { await closeQuietly(page); }
      return 'expired';
    })().then(state => {
      liveRef.blackboard = { state, at: now() };
      return state;
    }).finally(() => { liveRef.bbRecovery = null; });
    return liveRef.bbRecovery;
  }

  // A manual sign-in could select a different user. Keep its cookies isolated,
  // verify the owner with a fresh EAMS session, then copy only Blackboard cookies.
  async function openBlackboardLogin() {
    if (manualBlackboard) {
      try { await manualBlackboard.page?.bringToFront(); } catch { /* the login window is closing */ }
      return status();
    }
    if (!live && !closed && !replacing && !loggingOut && !changingAccount && Number.isFinite(record?.connectedAt)) await summary();
    if (manualBlackboard) return status();
    const previous = live;
    const owner = record?.accountKey;
    if (closed || loggingOut || changingAccount || activeLogin || loginStarting || autoStarting || !previous || !owner || record.state !== 'connected') {
      throw currentAccessError();
    }
    // Reserving the interactive login cancels silent recovery. Let any
    // already-started recovery settle before taking over its state.
    const recovery = previous.bbRecovery;
    if (recovery) {
      const state = await recovery;
      if (closed || loggingOut || changingAccount || activeLogin || loginStarting || autoStarting
        || live !== previous || record?.accountKey !== owner || record.state !== 'connected') throw currentAccessError();
      if (manualBlackboard || state === 'connected') return status();
    }
    const session = { phase: previous.blackboard?.state === 'mfa' ? 'mfa' : 'pending', page: null, browser: null, stopped: false };
    manualBlackboard = session;
    const active = () => !closed && !loggingOut && !changingAccount && !session.stopped && live === previous && record?.accountKey === owner;
    session.task = (async () => {
      let result = 'expired';
      try {
        session.browser = await openBlackboardWindow();
        if (!active()) return;
        const { context } = session.browser;
        session.page = await blackboardPage(context, requestMs);
        const end = now() + loginMs;
        const followed = new Set();
        while (active() && now() < end && !session.page.isClosed()) {
          const url = parseUrl(session.page.url());
          if (!url || !BB_AUTH_ORIGINS.has(url.origin)) break;
          if (await continueBlackboardLogin(session.page, url, followed, requestMs)) continue;
          if (isBlackboardPortal(url)) {
            const probe = await context.newPage();
            try {
              await restrictSchoolPage(probe, new Set([...BB_AUTH_ORIGINS, SCHOOL_ORIGIN]));
              await probe.goto(SCHOOL_LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: requestMs });
              const landed = parseUrl(probe.url());
              if (landed?.origin === SCHOOL_ORIGIN && landed.pathname === '/login') {
                const followed = await followUnifiedLogin(probe, landed);
                if (followed.kind === 'clicked') await probe.waitForURL(url => url.origin === SCHOOL_ORIGIN && url.pathname !== '/login' && url.pathname !== '/ucas-sso/login',
                  { waitUntil: 'domcontentloaded', timeout: requestMs });
              }
            } finally { await closeQuietly(probe); }
            const inspected = await reader.inspect(context, { priorConnected: true });
            if (inspected.kind !== 'connected' || inspected.accountKey !== owner || !active()) break;
            const fresh = (await context.cookies())
              .filter(cookie => ['www.bb.ustc.edu.cn', 'bb.ustc.edu.cn'].includes(cookie.domain.replace(/^\./, '')));
            if (!fresh.length || !active()) break;
            // Logout waits for this transaction before clearing the live jar.
            await previous.context.addCookies(fresh);
            result = 'connected';
            break;
          }
          if (url.hostname === CAS_HOST && CAS_MFA.test(await pageBodyText(session.page, requestMs))) session.phase = 'mfa';
          await sleep(pollMs);
        }
      } catch { /* a failed Blackboard login must not invalidate the live school profile */ }
      finally {
        await closeQuietly(session.browser);
        if (active()) previous.blackboard = { state: result, at: now() };
        if (manualBlackboard === session) manualBlackboard = null;
      }
    })();
    return status();
  }

  async function showChallenge(session, url, reason = 'mfa') {
    const next = await switchMode(session.context, false);
    if (!next) return;
    session.context = next;
    if (session.stopped) return;
    session.page = await pickPage(next);
    await session.page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: requestMs });
    session.reason = reason === 'otp_failed' ? 'otp_failed' : 'mfa';
    await runLogin(session);
  }

  function beginCasMfa(liveRef, url, reason = 'mfa') {
    if (activeLogin || closed || loggingOut || live !== liveRef) return;
    const session = { context: liveRef.context, reason: 'auto', stopped: false };
    activeLogin = session;
    // Do not wait for readers inside their CAS refresh. Drain them before
    // reopening the persistent profile, and block new readers meanwhile.
    session.task = serialized(async () => {
      await waitForReaders();
      if (closed || loggingOut || session.stopped || live !== liveRef) return false;
      live = null;
      return true;
    }).then(async detached => {
      if (!detached) return;
      try { await showChallenge(session, url, reason); }
      catch { if (!closed && !loggingOut && !session.stopped) saveUnavailable('browser'); }
      finally { if (!session.retained) await closeQuietly(session.context); }
    }).finally(() => {
      if (activeLogin === session) activeLogin = null;
    });
  }

  async function runLogin(session) {
    const deadline = now() + loginMs;
    let last = null;
    let networkFailures = 0;
    try {
      while (!closed && !session.stopped && now() < deadline) {
        if (session.page.isClosed()) {
          last = 'window_closed';
          break;
        }
        let current;
        try { current = parseUrl(session.page.url()); } catch { current = null; }
        if (!current) {
          last = 'incompatible';
          break;
        }
        if (!officialHost(current.hostname)) {
          saveUnavailable('origin');
          return;
        }
        if (current.hostname === JW_HOST) {
          const inspected = await serialized(() => reader.inspect(session.context, { priorConnected: Boolean(record?.connectedAt) }));
          if (inspected.kind === 'connected') {
            if (closed || loggingOut || session.stopped) return;
            try {
              session.context = await switchMode(session.context, true);
            } catch {
              saveUnavailable('browser');
              return;
            }
            if (closed || loggingOut || session.stopped || !session.context) return;
            retainSession(session);
            saveConnected(inspected);
            return;
          }
          if (inspected.kind === 'expired' || inspected.kind === 'signed_out') {
            last = inspected.kind;
            networkFailures = 0;
          } else if (inspected.kind === 'unavailable') {
            last = inspected.reason === 'origin' || inspected.reason === 'incompatible' ? inspected.reason : 'network';
            if (last === 'origin' || last === 'incompatible') {
              saveUnavailable(last);
              return;
            }
            networkFailures += 1;
          }
        }
        await sleep(pollMs);
      }
      if (closed || loggingOut || session.stopped) return;
      if (last === 'window_closed') {
        const closeReason = isMfaReason(session.reason) ? session.reason : 'window_closed';
        saveNotConnected(Boolean(record?.connectedAt), closeReason);
      } else if (last === 'network' && networkFailures > 0) {
        saveUnavailable('network');
      } else if (last === 'expired' || last === 'signed_out') {
        save({ state: last, reason: 'timeout' });
      } else if (last === 'incompatible' || last === 'origin') {
        saveUnavailable(last);
      } else {
        saveNotConnected(Boolean(record?.connectedAt), 'timeout');
      }
    } catch {
      if (!closed && !loggingOut && !session.stopped) saveUnavailable('network');
    } finally {
      if (!session.retained) await closeQuietly(session.context);
      if (activeLogin === session) activeLogin = null;
    }
  }

  async function runStoredLogin(session, credentials) {
    const deadline = now() + autoMs;
    let submitted = false;
    let otpTried = false;
    let last = null;
    let formMisses = 0;
    let unifiedMisses = 0;
    try {
      const totp = await readStoredTotp();
      if (closed || loggingOut || session.stopped || record?.credentialPause === true) return;
      if (typeof session.context.request?.post === 'function') {
        const apiRes = await casApiLogin(session.context.request, `${SCHOOL_ORIGIN}/ucas-sso/login`, credentials, totp, {
          isTargetUrl: isJwTargetUrl
        });
        if (closed || loggingOut || session.stopped || record?.credentialPause === true) return;
        if (apiRes.kind === 'authenticated') {
          const inspected = await serialized(() => reader.inspect(session.context, { priorConnected: Boolean(record?.connectedAt) }));
          if (closed || loggingOut || session.stopped || record?.credentialPause === true) return;
          if (inspected.kind === 'connected') {
            const saved = saveConnected(inspected);
            if (saved.state === 'connected') retainSession(session);
            return;
          }
          if (inspected.kind === 'unavailable') {
            saveUnavailable(inspected.reason ?? 'incompatible');
            return;
          }
        } else if (apiRes.kind === 'credentials') {
          saveNotConnected(Boolean(record?.connectedAt), 'credentials');
          return;
        } else if (apiRes.kind === 'origin') {
          saveUnavailable('origin');
          return;
        } else if (apiRes.kind === 'network') {
          saveUnavailable('network');
          return;
        } else if (apiRes.kind === 'mfa') {
          return await showChallenge(
            session,
            apiRes.url ?? parseUrl(SCHOOL_CAS_LOGIN_URL),
            apiRes.otpAttempted ? 'otp_failed' : 'mfa'
          );
        }
      }

      while (!closed && !loggingOut && !session.stopped
        && record?.credentialPause !== true && now() < deadline) {
        if (session.page.isClosed()) {
          last = 'window_closed';
          break;
        }
        let current;
        try { current = parseUrl(session.page.url()); } catch { current = null; }
        if (!current) {
          last = 'incompatible';
          break;
        }
        if (!officialHost(current.hostname)) {
          saveUnavailable('origin');
          return;
        }
        if (!isMfaReason(session.reason) && (current.hostname === CAS_HOST || submitted && current.hostname !== JW_HOST)) {
          const text = await pageBodyText(session.page);
          if (CAS_BAD_CREDENTIALS.test(text) && submitted) {
            if (closed || loggingOut || session.stopped) return;
            saveNotConnected(Boolean(record?.connectedAt), 'credentials');
            return;
          }
          if (CAS_MFA.test(text) && (submitted || !exactLoginUrl(current) || /(?:图形验证码|拖动.{0,6}滑块)/.test(text))) {
            let challengeReason = 'mfa';
            if (!otpTried && totp) {
              otpTried = true;
              const otp = await tryCompleteCasOtpFromPage(session.page, session.context, credentials, totp, { timeoutMs: requestMs, now });
              if (closed || loggingOut || session.stopped || record?.credentialPause === true) return;
              if (otp?.kind === 'redirect') {
                await session.page.goto(otp.location, { waitUntil: 'domcontentloaded', timeout: requestMs });
                continue;
              }
              if (otp !== null) challengeReason = 'otp_failed';
            }
            return await showChallenge(session, current, challengeReason);
          }
        }
        if (current.hostname === JW_HOST) {
          if (current.pathname === '/login' && !session.followedUnified) {
            const followed = await followUnifiedLogin(session.page, current);
            if (closed || loggingOut || record?.credentialPause === true) return;
            if (followed.kind === 'clicked') {
              session.followedUnified = true;
              last = 'unified';
              unifiedMisses = 0;
              await sleep(pollMs);
              continue;
            }
            if (followed.kind === 'origin') {
              saveUnavailable('origin');
              return;
            }
            if (followed.kind === 'failed') {
              session.followedUnified = true;
              last = 'form';
              break;
            }
            unifiedMisses += 1;
            if (unifiedMisses >= 5) {
              last = 'form';
              break;
            }
            await sleep(pollMs);
            continue;
          }
          const inspected = await serialized(() => reader.inspect(session.context, { priorConnected: Boolean(record?.connectedAt) }));
          if (closed || loggingOut || record?.credentialPause === true) return;
          if (inspected.kind === 'connected') {
            if (closed || loggingOut || session.stopped) return;
            const saved = saveConnected(inspected);
            if (saved.state === 'connected') retainSession(session);
            return;
          }
          if (inspected.kind === 'expired' || inspected.kind === 'signed_out') {
            last = inspected.kind;
          } else if (inspected.kind === 'unavailable') {
            last = inspected.reason ?? 'incompatible';
          }
          await sleep(pollMs);
          continue;
        }
        if (!exactLoginUrl(current)) {
          last = 'timeout';
          await sleep(pollMs);
          continue;
        }
        if (!submitted) {
          const result = await submitOfficialLoginForm(session.page, credentials);
          if (closed || loggingOut) return;
          if (result.kind === 'submitted') {
            submitted = true;
            last = 'submitted';
            formMisses = 0;
          } else if (result.kind === 'origin') {
            saveUnavailable('origin');
            return;
          } else if (result.kind === 'unavailable') {
            last = 'network';
            break;
          } else {
            formMisses += 1;
            if (formMisses >= 5) {
              last = 'form';
              break;
            }
            await sleep(pollMs);
            continue;
          }
        }
        await sleep(pollMs);
      }
      if (closed || loggingOut || record?.credentialPause === true) return;
      if (last === 'window_closed') {
        saveNotConnected(Boolean(record?.connectedAt), 'window_closed');
      } else if (last === 'form' || last === 'incompatible') {
        saveUnavailable('incompatible');
      } else if (last === 'network') {
        saveUnavailable('network');
      } else {
        saveNotConnected(Boolean(record?.connectedAt), 'timeout');
      }
    } catch {
      if (!closed && !loggingOut) saveUnavailable('network');
    } finally {
      if (!session.retained) await closeQuietly(session.context);
      if (activeLogin === session) activeLogin = null;
    }
  }

  async function startLogin(credentials = null) {
    if (closed) return view('unavailable', { reason: 'closed' });
    if (loggingOut || changingAccount) return view('signed_out', { reason: 'logout' });
    if (activeLogin) return view('pending', { reason: activeLogin.reason ?? 'auth' });
    if (live && credentials) return summary();
    if (verifying) {
      try { await verifying; } catch { /* verification reports its own state */ }
      if (closed) return view('unavailable', { reason: 'closed' });
      if (loggingOut) return view('signed_out', { reason: 'logout' });
      if (live && credentials) return viewRecord();
    }
    if (!credentials) {
      invalidateAccountData();
      await serialized(async () => {
        if (!closed && !loggingOut) await dropLive();
      });
      if (closed || loggingOut) return status();
    } else {
      await serialized(() => undefined);
      if (closed) return view('unavailable', { reason: 'closed' });
      if (loggingOut || changingAccount) return view('signed_out', { reason: 'logout' });
      if (live) return summary();
    }

    let context;
    let page;
    try {
      context = await launch(Boolean(credentials));
      startingContext = context;
      if (closed || loggingOut) {
        await closeQuietly(context);
        return closed ? view('unavailable', { reason: 'closed' }) : view('signed_out', { reason: 'logout' });
      }
      page = await pickPage(context);
      if (closed || loggingOut) {
        await closeQuietly(context);
        return closed ? view('unavailable', { reason: 'closed' }) : view('signed_out', { reason: 'logout' });
      }
      try {
        await page.goto(SCHOOL_LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: requestMs });
      } catch {
        await closeQuietly(context);
        return saveUnavailable('network');
      }
      const current = parseUrl(page.url());
      if (!current || !officialHost(current.hostname)) {
        await closeQuietly(context);
        return saveUnavailable('origin');
      }
      if (closed || loggingOut) {
        await closeQuietly(context);
        return closed ? view('unavailable', { reason: 'closed' }) : view('signed_out', { reason: 'logout' });
      }
      const session = {
        context,
        page,
        stopped: false,
        followedUnified: false,
        reason: credentials ? 'auto' : 'auth'
      };
      activeLogin = session;
      const task = credentials
        ? runStoredLogin(session, credentials)
        : runLogin(session);
      session.task = task.finally(() => {
        if (activeLogin === session) activeLogin = null;
      });
      return view('pending', { reason: session.reason });
    } catch (error) {
      await closeQuietly(context);
      return saveUnavailable(launchFailureReason(error));
    } finally {
      if (startingContext === context) startingContext = null;
    }
  }

  async function login({manual = false} = {}) {
    if (closed || replacing) return view('unavailable', { reason: 'closed' });
    if (loggingOut || changingAccount) return view('signed_out', { reason: 'logout' });
    if (manualBlackboard && manual) await stopBlackboardLogin();
    if (activeLogin) {
      const session = activeLogin;
      if (manual && (isMfaReason(session.reason) || session.reason === 'auth')) {
        await session.page?.bringToFront?.();
      }
      return status();
    }
    if (autoTask) return view('pending', { reason: 'auto' });
    if (live && !manual) return summary();
    if (loginStarting) return loginStarting;
    if (manual) {
      loginStartingManual = true;
      loginStarting = startLogin().finally(() => { loginStartingManual = false; loginStarting = null; });
      return loginStarting;
    }
    loginStarting = (async () => {
      const credentials = record?.credentialPause !== true && vaultAvailable() ? await readStoredCredentials() : null;
      if (!credentials) return viewRecord();
      if (record?.state === 'expired' && Number.isFinite(record.connectedAt)) {
        record = { ...record, autoFor: record.connectedAt };
        persist();
      }
      return startLogin(credentials);
    })().finally(() => {
      loginStartingManual = false;
      loginStarting = null;
    });
    return loginStarting;
  }

  async function summary() {
    if (closed || replacing) return view('unavailable', { reason: 'closed' });
    if (loggingOut || changingAccount) return view('signed_out', { reason: 'logout' });
    if (activeLogin) return view('pending', { reason: activeLogin.reason ?? 'auth' });
    if (loginStarting) return view('pending', { reason: 'auth' });
    if (verifying) return verifying;

    verifying = serialized(async () => {
      if (closed || loggingOut || changingAccount) return status();
      if (live && !contextUsable(live.context)) await dropLive();
      if (live) {
        const result = await reader.inspect(live.context, { priorConnected: true });
        if (closed || loggingOut) return status();
        if (result.kind === 'connected') { saveConnected(result); return status(); }
        if (result.kind === 'expired' || result.kind === 'signed_out') {
          await dropLive();
          const saved = saveNotConnected(result.kind === 'expired');
          if (result.kind === 'expired') requestAutoReconnect();
          return saved;
        }
        return saveUnavailable(result.reason ?? 'incompatible');
      }

      let context;
      try {
        context = await launch();
        verifyContext = context;
        if (closed) return view('unavailable', { reason: 'closed' });
        const result = await reader.inspect(context, { priorConnected: Boolean(record?.connectedAt) });
        if (closed) return view('unavailable', { reason: 'closed' });
        if (loggingOut) return view('signed_out', { reason: 'logout' });
        if (result.kind === 'connected') {
          retainContext(context);
          verifyContext = null;
          const saved = saveConnected(result);
          context = null;
          return saved;
        }
        if (result.kind === 'expired' || result.kind === 'signed_out') {
          const saved = saveNotConnected(result.kind === 'expired');
          if (result.kind === 'expired') requestAutoReconnect();
          return saved;
        }
        return saveUnavailable(result.reason ?? 'incompatible');
      } catch (error) {
        if (closed) return view('unavailable', { reason: 'closed' });
        return saveUnavailable(launchFailureReason(error));
      } finally {
        if (verifyContext === context) verifyContext = null;
        await closeQuietly(context);
      }
    }).finally(() => {
      verifying = null;
      flushAutoReconnect();
    });

    return verifying;
  }

  /**
   * Local-only agenda over a bounded range.  It returns dated rows only when
   * the platform supplied an explicit week/weekday date; an unmapped day is
   * reported as incomplete rather than converted from a calendar week.  The
   * The owner page uses the dated rows; the chat adapter projects only requested fields.
   */
  async function agenda(options = {}) {
    const from = options?.from;
    const through = options?.through;
    if (!isAgendaRange(from, through)) {
      return agendaView('unavailable', { from, through, reason: 'invalid_range' });
    }
    return sliceAgenda(await semesterAgenda(), { from, through });
  }

  async function semesterAgenda() {
    const readyState = () => {
      if (closed || replacing) return { state: 'unavailable', reason: 'closed' };
      if (loggingOut || changingAccount) return { state: 'signed_out', reason: 'logout' };
      if (activeLogin || loginStarting || autoStarting) return { state: 'pending', reason: activeLogin?.reason ?? 'auth' };
    };
    const blocked = readyState();
    if (blocked) return blocked;
    let reconnect = false;
    const agendaResult = await serialized(async () => {
      const blocked = readyState();
      if (blocked) return blocked;
      let context = null;
      let temporary = false;
      try {
        if (live && !contextUsable(live.context)) await dropLive();
        if (live) {
          context = live.context;
        } else {
          context = await launch();
          verifyContext = context;
          temporary = true;
        }
        if (closed || loggingOut) return readyState();
        const result = await reader.readAgenda(context, Boolean(record?.connectedAt));
        if (closed || loggingOut || loginStarting) return readyState();
        if (result.kind === 'ok') {
          if (temporary) {
            retainContext(context);
            verifyContext = null;
            temporary = false;
          }
          const { accountKey, ...schedule } = result;
          if (record?.state !== 'connected' || record.accountKey !== accountKey) {
            if (schedule.count !== null) saveConnected({ count: schedule.count, scheduleAvailable: true, accountKey });
          }
          return { ...schedule, state: 'ok' };
        }
        if (result.kind === 'expired' || result.kind === 'signed_out') {
          if (live?.context === context) await dropLive();
          const saved = saveNotConnected(result.kind === 'expired');
          reconnect = result.kind === 'expired';
          return { state: result.kind, reason: saved.reason };
        }
        return { state: 'unavailable', reason: result.reason ?? 'incompatible' };
      } catch (error) {
        return { state: 'unavailable', reason: launchFailureReason(error) };
      } finally {
        if (temporary) {
          if (verifyContext === context) verifyContext = null;
          await closeQuietly(context);
        }
      }
    });
    if (reconnect && maybeAutoReconnect()) return {state:'pending',reason:'auto'};
    return agendaResult;
  }

  async function stopLogin() {
    autoWanted = false;
    if (loginStarting) {
      try { await loginStarting; } catch { /* status reports the failure */ }
    }
    if (autoTask) {
      try { await autoTask; } catch { /* the auto task reports its own state */ }
    }
    const session = activeLogin;
    if (session) {
      session.stopped = true;
      await closeQuietly(session.context);
      try { await session.task; } catch { /* runLogin records its own state */ }
    }
  }

  async function stopBlackboardLogin() {
    const session = manualBlackboard;
    if (!session) return;
    session.stopped = true;
    await closeQuietly(session.browser);
    await session.task;
  }

  /**
   * Clear cookies only through this module's dedicated persistent profile.
   * Playwright is given the isolated profile directory exclusively; no everyday
   * browser profile path is ever opened, read or modified.
   */
  async function clearDedicatedCookies() {
    if (closed) return false;
    let cleared = false;
    if (live) {
      const active = live.context;
      try {
        if (typeof active.clearCookies === 'function') {
          await active.clearCookies();
          cleared = true;
        }
      } catch {
        /* retry with a fresh context on the same dedicated profile */
      }
      await dropLive();
      if (cleared) return true;
    }
    if (!existsSync(profileDir)) return true;
    let context;
    try {
      context = await launch(true, { allowDuringLogout: true });
      verifyContext = context;
      if (closed) return false;
      if (typeof context.clearCookies !== 'function') return false;
      await context.clearCookies();
      return true;
    } catch {
      return false;
    } finally {
      if (verifyContext === context) verifyContext = null;
      if (context) await closeQuietly(context);
    }
  }

  function logout() {
    if (loggingOut) return loggingOut;
    loggingOut = (async () => {
      // Logout rewrites the shared status and vault; wait for a hand-over to end.
      await replacementEnd();
      let cacheError;
      try { invalidateAccountData(); } catch (error) { cacheError = error; }
      if (savingCredentials) await savingCredentials.catch(() => {});
      autoWanted = false;
      await stopLogin();
      await stopBlackboardLogin();
      await stopTotpEnrollment();
      const credentialsRemoved = await removeStoredCredentials();
      clearDeviceProfile();
      record = record
        ? { ...record, credentialPause: true, autoFor: null }
        : { ...emptySignedOutRecord(), credentialPause: true };
      if (closed) {
        persist(true);
        return { ...view('unavailable', { reason: 'closed' }), cookiesCleared: false, credentialsRemoved };
      }
      persist();
      if (verifying) {
        try { await verifying; } catch { /* verification records its own state */ }
      }
      return serialized(async () => {
        if (closed) {
          persist(true);
          return { ...view('unavailable', { reason: 'closed' }), cookiesCleared: false, credentialsRemoved };
        }
        const cookiesCleared = await clearDedicatedCookies();
        const signedOut = saveLoggedOut();
        if (cacheError) throw cacheError;
        return { ...signedOut, cookiesCleared, credentialsRemoved };
      });
    })().finally(() => { loggingOut = null; });
    return loggingOut;
  }

  function replacementEnd() {
    if (!replacing || closed) return Promise.resolve();
    return new Promise((resolve) => replacementWaiters.push(resolve));
  }

  function endReplacementWait() {
    while (replacementWaiters.length) replacementWaiters.shift()();
  }

  /** Why the dedicated profile cannot be handed over right now, or null when it can. */
  function replacementBlocker() {
    if (loggingOut || savingCredentials || changingAccount) return '账号操作正在进行';
    if (manualBlackboard) return 'Blackboard 验证窗口尚未关闭';
    if (totpEnrollment) return '动态口令获取窗口尚未关闭';
    if (activeLogin) {
      if (isMfaReason(activeLogin.reason)) return '学校登录正在等待本人验证';
      if (activeLogin.reason === 'auth') return '学校网页登录尚未完成';
      return '学校正在静默登录';
    }
    if (verifying || loginStarting || autoStarting || autoTask || startingContext || verifyContext) return '学校正在启动浏览器或检查登录状态';
    if (launching || queuedReads || activeReaders || draining) return '学校查询或 Blackboard 操作正在进行';
    return null;
  }

  /**
   * Hand the dedicated profile to a replacement copy of this plugin.  The gate
   * is taken before the first await, so no launch can slip in between; school
   * work in flight is never interrupted, the caller falls back instead.  Only a
   * close that is confirmed counts as released: otherwise nothing may open the
   * profile.  The resolved function makes this copy usable again, once, when the
   * replacement does not unload it.
   */
  function prepareReplacement() {
    const idle = () => undefined;
    if (closed) return Promise.resolve(closing).then(() => idle);
    if (replacing) throw accessError('SCHOOL_BUSY', '学校浏览器正在交给新版，请稍后重试。');
    const blocker = replacementBlocker();
    if (blocker) throw accessError('SCHOOL_BUSY', `${blocker}，为免打断，学校浏览器保持打开`);
    replacing = true;
    releasing = dropLive({ strict: true }).then(
      () => resumeAfterReplacement,
      () => {
        resumeAfterReplacement();
        throw accessError('SCHOOL_BROWSER_RELEASE_FAILED', '无法确认学校浏览器已关闭');
      }
    );
    return releasing;
  }

  function resumeAfterReplacement() {
    if (!replacing) return;
    replacing = false;
    try {
      deviceProfile = null;
      const previous = record?.accountKey ?? null;
      // The copy that took over may have persisted a newer status.
      if (!closed) record = loadRecord();
      const owner = ownsCachedData() ? record?.accountKey ?? null : null;
      // Data of the previous owner must be retired before the new owner is exposed.
      if (previous && previous !== owner) invalidateAccountData();
      onAccountVerified(owner);
    } finally {
      endReplacementWait();
    }
  }

  async function close() {
    if (closed) return closing;
    closed = true;
    autoWanted = false;
    endReplacementWait();
    if (activeLogin) activeLogin.stopped = true;
    closing = (async () => {
      if (releasing) await Promise.allSettled([releasing]);
      await stopBlackboardLogin();
      await stopTotpEnrollment();
      await Promise.race([waitForReaders(), sleep(3_000)]);
      const contexts = [startingContext, activeLogin?.context, verifyContext, live?.context].filter(Boolean);
      startingContext = null;
      activeLogin = null;
      verifyContext = null;
      live = null;
      await Promise.allSettled(contexts.map((context) => closeQuietly(context)));
    })();
    return closing;
  }

  function status() {
    if (closed) return view('unavailable', { reason: 'closed' });
    if (loggingOut || changingAccount) return view('signed_out', { reason: 'logout' });
    if (activeLogin) return view('pending', { reason: activeLogin.reason ?? 'auth' });
    if (loginStarting) return view('pending', { reason: 'auth' });
    if (autoStarting) return view('pending', { reason: 'auto' });
    const base = viewRecord();
    if (record?.state === 'connected' && !existsSync(profileDir)) {
      return view('expired', {
        checkedAt: record.checkedAt,
        reason: 'profile_missing'
      });
    }
    const bb = manualBlackboard?.phase ?? live?.blackboard?.state;
    return bb && base.state === 'connected'
      ? { ...base, blackboard: { state: bb, message: bbAuthMessages[bb] ?? null, interactive: Boolean(manualBlackboard) } } : base;
  }

  function currentAccessError() {
    if (isMfaReason(activeLogin?.reason)) return accessError('SCHOOL_MFA_REQUIRED', messageFor('pending', activeLogin.reason));
    if (activeLogin || loginStarting || autoStarting) {
      return accessError('SCHOOL_LOGIN_PENDING', '学校正在连接或等待登录，请完成当前登录后再试。');
    }
    if (replacing) return accessError('SCHOOL_LOGIN_PENDING', '学校会话正在交给新版，请稍后重试。');
    return accessError('SCHOOL_NOT_CONNECTED', '请先登录学校账号。');
  }

  /**
   * Wait, within one budget, for a background sign-in that is already running:
   * the reconnect after an expiry, or the start of a sign-in with saved
   * credentials.  A sign-in that needs the person ends the wait at once.
   */
  async function waitForBackgroundLogin(deadline) {
    const background = () => Boolean(autoStarting || autoTask
      || (loginStarting && !loginStartingManual) || activeLogin?.reason === 'auto');
    while (background() && !closed && !loggingOut && !changingAccount && now() < deadline) {
      const waitMs = Math.min(pollMs, Math.max(1, deadline - now()));
      const running = [autoTask, loginStarting, activeLogin?.task]
        .filter(Boolean)
        .map(task => task.then(() => undefined, () => undefined));
      await Promise.race([...running, sleep(waitMs)]);
    }
  }

  async function withSchoolContext(operation, { refreshCas = true, blackboard = false, recover = false } = {}) {
    if (blackboard && manualBlackboard && !closed && !loggingOut) throw blackboardAuthError(manualBlackboard.phase);
    // One budget per call, shared by every background sign-in phase it meets,
    // including the one the saved-profile check below may start.
    const waitDeadline = now() + autoWaitMs;
    await waitForBackgroundLogin(waitDeadline);
    if (activeLogin || loginStarting || autoStarting) throw currentAccessError();
    if (!live && !closed && !replacing && !loggingOut && !changingAccount && Number.isFinite(record?.connectedAt)) {
      // A previous owner exists but this process has no browser yet: verify the
      // saved profile once (bounded by the same 60s backoff as agenda recovery).
      // An account-less profile never opens a browser from this path.
      if (verifying) {
        await verifying;
      } else if (record.state !== 'pending' && now() - resumeCheckedAt >= 60_000) {
        resumeCheckedAt = now();
        await summary();
      }
      await waitForBackgroundLogin(waitDeadline);
    }
    while (draining && !closed && !loggingOut) await draining;
    const liveRef = live;
    if (blackboard && manualBlackboard && !closed && !loggingOut) throw blackboardAuthError(manualBlackboard.phase);
    if (closed || replacing || loggingOut || changingAccount || activeLogin || loginStarting || autoStarting
      || !liveRef || !contextUsable(liveRef.context)) throw currentAccessError();
    const context = liveRef.context;
    activeReaders += 1;
    try {
      if (blackboard) {
        try {
          const result = await operation(context);
          if (liveRef.blackboard) liveRef.blackboard = { state: 'connected', at: now() };
          return result;
        } catch (error) {
          if (error?.code !== 'authentication_required') throw error;
          if (manualBlackboard) throw blackboardAuthError(manualBlackboard.phase);
          if (!recover) {
            if (!liveRef.blackboard || liveRef.blackboard.state === 'connected') {
              liveRef.blackboard = { state: 'expired', at: now() };
            }
            throw blackboardAuthError(liveRef.blackboard.state);
          }
          const state = await recoverBlackboard(liveRef);
          if (closed || loggingOut || changingAccount || activeLogin || loginStarting || live !== liveRef) throw currentAccessError();
          if (manualBlackboard) throw blackboardAuthError(manualBlackboard.phase);
          if (state !== 'connected') throw blackboardAuthError(state);
          try { return await operation(context); }
          catch (retryError) {
            if (retryError?.code !== 'authentication_required') throw retryError;
            liveRef.blackboard = { state: 'expired', at: now() };
            throw blackboardAuthError('expired');
          }
        }
      }
      if (refreshCas) await ensureCasSession(liveRef);
      if (closed || loggingOut || activeLogin || loginStarting) throw currentAccessError();
      let result = await operation(context);
      if (refreshCas && result && typeof result === 'object' && result.state === 'not_connected'
        && vaultAvailable() && record?.credentialPause !== true
        && now() - (liveRef.casRefreshedAt ?? 0) > 60_000) {
        const refreshed = await ensureCasSession(liveRef, { force: true });
        if (refreshed) result = await operation(context);
      }
      return result;
    } catch (error) {
      const code = String(error?.code ?? '').toLowerCase();
      if (refreshCas && code === 'authentication_required' && vaultAvailable() && record?.credentialPause !== true
        && now() - (liveRef.casRefreshedAt ?? 0) > 60_000) {
        const refreshed = await ensureCasSession(liveRef, { force: true });
        if (refreshed) return await operation(context);
      }
      throw error;
    } finally {
      activeReaders -= 1;
      releaseReaderWaiters();
    }
  }

  /**
   * Download the plugin's own Chromium.  Only ever runs on an explicit,
   * confirmed request; resolves to `{ ok: true }` or `{ ok: false, message }`
   * with fixed text, never a download log.
   */
  function installBrowser() {
    if (closed) return Promise.resolve({ ok: false, message: '校园会话已关闭。' });
    return browserInstaller(browsersDir);
  }

  return {
    status,
    login,
    installBrowser,
    openBlackboardLogin,
    logout,
    summary,
    agenda,
    semesterAgenda,
    sliceAgenda,
    ownsCachedData,
    readIdentity: options => withSchoolContext(context => reader.readIdentity(context, Boolean(record?.connectedAt)), options),
    feedAccountKey: () => ownsCachedData() ? record?.accountKey ?? null : null,
    isLive: () => Boolean(live && contextUsable(live.context)),
    withSchoolContext,
    saveCredentials,
    forgetCredentials,
    credentialStatus,
    importTotp,
    removeTotp,
    exportTotp,
    testTotp,
    startTotpEnrollment,
    totpEnrollmentStatus,
    stopTotpEnrollment,
    prepareReplacement,
    close
  };
}
