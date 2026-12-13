import { spawn as nodeSpawn } from 'node:child_process';
import { mkdirSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * School browser runtime: which Chromium binary the isolated school profile is
 * opened with, and the one explicitly confirmed download of the plugin's own
 * Chromium when the machine has none.
 *
 * Order: installed Chrome, installed Edge, any other system Chromium, then the
 * plugin-managed Chromium.  Nothing is ever downloaded on its own; the managed
 * build only appears after `installManagedChromium` ran.
 */

export const SCHOOL_BROWSERS_DIR = 'school-browsers';
export const INSTALL_TIMEOUT_MS = 15 * 60 * 1000;

export class LaunchError extends Error {
  constructor(reason = 'browser_launch_failed') {
    super('browser unavailable');
    this.reason = reason;
  }
}

const BROWSER_MODULE_RE = /ERR_MODULE_NOT_FOUND|cannot find (?:module|package).*playwright/i;
const PROFILE_LOCK_RE = /singletonlock|processsingleton|user data directory is already in use|profile appears to be in use|opening in existing browser session|already running/i;
const BROWSER_MISSING_RE = /ENOENT|executable doesn't exist|distribution .* is not found|failed to find|no chrome or edge|not installed|cannot find .*(?:chrome|edge)/i;

export function classifyBrowserLaunchError(error) {
  if (error instanceof LaunchError && error.reason) return error.reason;
  const text = `${String(error?.code ?? '')} ${String(error?.message ?? '')}`;
  if (BROWSER_MODULE_RE.test(text)) return 'browser_module_failed';
  if (PROFILE_LOCK_RE.test(text)) return 'browser_profile_locked';
  if (BROWSER_MISSING_RE.test(text)) return 'browser_missing';
  return 'browser_launch_failed';
}

const requireBrowserDriver = createRequire(import.meta.url);

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function playwrightPackageRoot() {
  return dirname(requireBrowserDriver.resolve('playwright-core/package.json'));
}

export function loadPlaywrightDriver() {
  // Avoid the ESM-to-CJS bridge: after DSH evicts a loaded driver, it can expose an unfinished dependency.
  const { chromium } = requireBrowserDriver('playwright-core');
  if (!chromium
    || typeof chromium.launchPersistentContext !== 'function'
    || typeof chromium.launch !== 'function') {
    throw new LaunchError('browser_module_failed');
  }
  return chromium;
}

/** Chromium-family binaries that may exist on a machine, in preference order. */
export function systemChromiumExecutables({
  platform = process.platform,
  env = process.env,
  home = homedir()
} = {}) {
  const paths = [];
  if (platform === 'win32') {
    for (const root of [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA]) {
      if (!root) continue;
      paths.push(join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      paths.push(join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      paths.push(join(root, 'Chromium', 'Application', 'chrome.exe'));
    }
  } else if (platform === 'darwin') {
    for (const root of ['/Applications', join(home, 'Applications')]) {
      paths.push(join(root, 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'));
      paths.push(join(root, 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'));
      paths.push(join(root, 'Chromium.app', 'Contents', 'MacOS', 'Chromium'));
    }
  } else if (platform === 'linux') {
    paths.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/opt/google/chrome/chrome',
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
      '/usr/lib/chromium/chromium',
      '/usr/lib/chromium-browser/chromium'
    );
  }
  return [...new Set(paths)].filter(isFile);
}

const CHROME_FOR_TESTING = ['Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'];
const MANAGED_LAYOUTS = {
  win32: { x64: [['chrome-win64', 'chrome.exe']], arm64: [['chrome-win64', 'chrome.exe']] },
  darwin: {
    x64: [['chrome-mac-x64', ...CHROME_FOR_TESTING], ['chrome-mac', ...CHROME_FOR_TESTING]],
    arm64: [['chrome-mac-arm64', ...CHROME_FOR_TESTING]]
  },
  linux: {
    x64: [['chrome-linux64', 'chrome'], ['chrome-linux', 'chrome']],
    arm64: [['chrome-linux-arm64', 'chrome']]
  }
};

/**
 * Executable of a completed managed Chromium install inside `browsersDir`, or
 * null.  The directory is the plugin's own, so a scan of its `chromium-<rev>`
 * folders is enough and never depends on the host's Playwright registry.
 */
export function managedChromiumExecutable(browsersDir, {
  platform = process.platform,
  arch = process.arch
} = {}) {
  const layouts = MANAGED_LAYOUTS[platform]?.[arch] ?? [];
  if (!layouts.length) return null;
  let entries;
  try {
    entries = readdirSync(browsersDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const revision = (name) => Number(name.slice('chromium-'.length));
  const installs = entries
    .filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && /^chromium-\d+$/.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => revision(b) - revision(a));
  for (const name of installs) {
    const root = join(browsersDir, name);
    if (!isFile(join(root, 'INSTALLATION_COMPLETE'))) continue;
    for (const layout of layouts) {
      const executable = join(root, ...layout);
      if (isFile(executable)) return executable;
    }
  }
  return null;
}

/**
 * Open the school browser.  A locked dedicated profile is a second live
 * session: no other binary is pointed at it and nothing is retried.
 */
export async function launchBrowser(options, profileDir, browsersDir, {
  driver = loadPlaywrightDriver,
  system = systemChromiumExecutables,
  managed = () => managedChromiumExecutable(browsersDir)
} = {}) {
  let chromium;
  try {
    chromium = driver();
  } catch (error) {
    throw error instanceof LaunchError ? error : new LaunchError('browser_module_failed');
  }
  const managedExecutable = managed();
  const attempts = [
    { channel: 'chrome' },
    { channel: 'msedge' },
    ...system().map((executablePath) => ({ executablePath })),
    ...(managedExecutable ? [{ executablePath: managedExecutable }] : [])
  ];
  const reasons = [];
  for (const attempt of attempts) {
    try {
      return profileDir
        ? await chromium.launchPersistentContext(profileDir, { ...options, ...attempt })
        : await chromium.launch({ ...options, ...attempt });
    } catch (error) {
      const reason = classifyBrowserLaunchError(error);
      if (reason === 'browser_profile_locked' || reason === 'browser_module_failed') {
        throw new LaunchError(reason);
      }
      reasons.push(reason);
    }
  }
  if (reasons.length && reasons.every((reason) => reason === 'browser_missing')) {
    throw new LaunchError('browser_missing');
  }
  throw new LaunchError('browser_launch_failed');
}

/** The CLI of the playwright-core installed with this plugin, never a fetched one. */
export function resolvePlaywrightCli() {
  const cli = join(playwrightPackageRoot(), 'cli.js');
  if (!isFile(cli)) throw new Error('playwright-core cli is missing');
  return cli;
}

/** Child environment for the download: the plugin's own directory, nothing else changed. */
export function installEnvironment(browsersDir, baseEnv = process.env, electron = Boolean(process.versions.electron)) {
  const env = { ...baseEnv, PLAYWRIGHT_BROWSERS_PATH: browsersDir, PLAYWRIGHT_SKIP_BROWSER_GC: '1' };
  // An explicit, confirmed request must not be silently skipped.
  delete env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD;
  // Under Electron the host executable only behaves as Node with this set.
  if (electron) env.ELECTRON_RUN_AS_NODE = '1';
  return env;
}

const INSTALL_ARGS = ['install', 'chromium', '--no-shell', '--no-progress', '--no-remove'];

function runCli(spawn, command, args, options, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, options);
    } catch {
      resolve({ code: null, spawnError: true });
      return;
    }
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      finish({ code: null, timedOut: true });
    }, timeoutMs);
    child.on('error', () => finish({ code: null, spawnError: true }));
    child.on('close', (code) => finish({ code }));
    // Drained, never surfaced: the CLI log carries local paths and download URLs.
    child.stdout?.on('data', () => {});
    child.stderr?.on('data', () => {});
  });
}

const failure = (message) => ({ ok: false, message });

// One download per target directory: two profiles never share an outcome.
const installing = new Map();

/**
 * Download the plugin's own Chromium into `browsersDir`.  Only ever runs when
 * called; concurrent calls share one download.  Resolves to `{ ok: true }` or
 * `{ ok: false, message }` with fixed text, never an upstream log.
 */
export function installManagedChromium(browsersDir, {
  spawn = nodeSpawn,
  cli = resolvePlaywrightCli,
  executable = () => managedChromiumExecutable(browsersDir),
  timeoutMs = INSTALL_TIMEOUT_MS
} = {}) {
  const running = installing.get(browsersDir);
  if (running) return running;
  const download = (async () => {
    if (executable()) return { ok: true };
    let command;
    try {
      command = cli();
    } catch {
      return failure('未找到随插件安装的浏览器驱动组件，无法下载浏览器。');
    }
    try {
      mkdirSync(browsersDir, { recursive: true });
    } catch {
      return failure('无法创建浏览器安装目录，请检查磁盘权限后重试。');
    }
    const result = await runCli(spawn, process.execPath, [command, ...INSTALL_ARGS], {
      env: installEnvironment(browsersDir),
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    }, timeoutMs);
    if (result.timedOut) return failure('浏览器下载超时，请检查网络后重试。');
    if (result.spawnError) return failure('无法启动浏览器下载程序，请稍后重试。');
    if (result.code !== 0) return failure('浏览器下载失败，请检查网络后重试。');
    if (!executable()) return failure('浏览器下载未完成，请稍后重试。');
    return { ok: true };
  })().finally(() => {
    if (installing.get(browsersDir) === download) installing.delete(browsersDir);
  });
  installing.set(browsersDir, download);
  return download;
}
