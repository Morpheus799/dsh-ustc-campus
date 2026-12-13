import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  classifyBrowserLaunchError,
  installEnvironment,
  installManagedChromium,
  LaunchError,
  launchBrowser,
  managedChromiumExecutable,
  resolvePlaywrightCli,
  systemChromiumExecutables
} from '../src/school-browser.mjs';

const MISSING = () => new Error("Chromium distribution 'chrome' is not found");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ustc-campus-browser-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Driver seam: `plan(attempt, options)` returns a context or throws. */
function fakeDriver(plan) {
  const calls = [];
  const chromium = {
    async launchPersistentContext(profileDir, options) {
      calls.push({ kind: 'persistent', profileDir, options });
      return plan(calls.length, options);
    },
    async launch(options) {
      calls.push({ kind: 'ephemeral', options });
      return plan(calls.length, options);
    }
  };
  return { driver: () => chromium, calls };
}

function fakeChild({ code = 0, error = null, hang = false, output = '' } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  queueMicrotask(() => {
    child.stdout.emit('data', output);
    if (error) child.emit('error', error);
    else if (!hang) child.emit('close', code);
  });
  return child;
}

test('a missing driver and launch failures map to fixed reasons', () => {
  assert.equal(classifyBrowserLaunchError(new LaunchError('browser_missing')), 'browser_missing');
  assert.equal(classifyBrowserLaunchError(Object.assign(new Error("Cannot find package 'playwright-core'"), { code: 'ERR_MODULE_NOT_FOUND' })), 'browser_module_failed');
  assert.equal(classifyBrowserLaunchError(new Error('Failed to create a ProcessSingleton for your profile directory.')), 'browser_profile_locked');
  assert.equal(classifyBrowserLaunchError(MISSING()), 'browser_missing');
  assert.equal(classifyBrowserLaunchError(new Error('Target page, context or browser has been closed')), 'browser_launch_failed');
});

test('the school browser falls back Chrome, Edge, system Chromium, then the plugin build', async () => {
  const { driver, calls } = fakeDriver((attempt) => {
    if (attempt <= 3) throw MISSING();
    return { id: 'managed' };
  });
  const context = await launchBrowser({ headless: true }, '/profile', '/browsers', {
    driver,
    system: () => ['/usr/bin/chromium'],
    managed: () => '/browsers/chromium-1255/chrome-linux64/chrome'
  });

  assert.deepEqual(context, { id: 'managed' });
  assert.equal(calls.length, 4);
  assert.ok(calls.every((call) => call.kind === 'persistent' && call.profileDir === '/profile'));
  assert.deepEqual(calls.map((call) => call.options.channel ?? call.options.executablePath), [
    'chrome', 'msedge', '/usr/bin/chromium', '/browsers/chromium-1255/chrome-linux64/chrome'
  ]);
  assert.equal(calls[0].options.headless, true);
});

test('a window without a dedicated profile opens as an ephemeral browser', async () => {
  const { driver, calls } = fakeDriver((attempt) => {
    if (attempt === 1) throw MISSING();
    return { id: 'edge' };
  });
  const browser = await launchBrowser({ headless: false }, null, '/browsers', { driver, system: () => [], managed: () => null });

  assert.deepEqual(browser, { id: 'edge' });
  assert.deepEqual(calls.map((call) => call.kind), ['ephemeral', 'ephemeral']);
});

test('no browser anywhere is browser_missing; a browser that fails to start is a launch failure', async () => {
  const missing = fakeDriver(() => { throw MISSING(); });
  await assert.rejects(
    launchBrowser({}, '/profile', '/browsers', { driver: missing.driver, system: () => [], managed: () => null }),
    (error) => error instanceof LaunchError && error.reason === 'browser_missing'
  );

  const broken = fakeDriver((attempt) => {
    if (attempt === 1) throw MISSING();
    throw new Error('browser exited before a connection could be made');
  });
  await assert.rejects(
    launchBrowser({}, '/profile', '/browsers', { driver: broken.driver, system: () => ['/usr/bin/chromium'], managed: () => null }),
    (error) => error instanceof LaunchError && error.reason === 'browser_launch_failed'
  );
});

test('a locked profile is reported at once and never reopened with another browser', async () => {
  const { driver, calls } = fakeDriver(() => { throw new Error('ProcessSingleton: profile is already in use'); });
  await assert.rejects(
    launchBrowser({}, '/profile', '/browsers', { driver, system: () => ['/usr/bin/chromium'], managed: () => '/browsers/chrome' }),
    (error) => error instanceof LaunchError && error.reason === 'browser_profile_locked'
  );
  assert.equal(calls.length, 1);
});

test('an unloadable driver is a module failure, not a missing browser', async () => {
  await assert.rejects(
    launchBrowser({}, '/profile', '/browsers', {
      driver: () => { throw new Error('playwright-core was evicted'); },
      system: () => ['/usr/bin/chromium'],
      managed: () => null
    }),
    (error) => error instanceof LaunchError && error.reason === 'browser_module_failed'
  );
});

test('system Chromium candidates exist on every platform and only list real files', (t) => {
  const home = tempDir(t);
  const macChromium = join(home, 'Applications', 'Chromium.app', 'Contents', 'MacOS', 'Chromium');
  mkdirSync(join(home, 'Applications', 'Chromium.app', 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(macChromium, '');
  assert.deepEqual(
    systemChromiumExecutables({ platform: 'darwin', home }).filter((path) => path.startsWith(home)),
    [macChromium]
  );

  const root = tempDir(t);
  const chrome = join(root, 'Google', 'Chrome', 'Application', 'chrome.exe');
  const chromium = join(root, 'Chromium', 'Application', 'chrome.exe');
  for (const file of [chrome, chromium]) {
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, '');
  }
  assert.deepEqual(systemChromiumExecutables({ platform: 'win32', env: { PROGRAMFILES: root } }), [chrome, chromium]);

  assert.deepEqual(systemChromiumExecutables({ platform: 'aix', env: {}, home }), []);
});

test('only a completed managed install counts, newest revision first', (t) => {
  const browsers = tempDir(t);
  const layout = {
    win32: ['chrome-win64', 'chrome.exe'],
    darwin: ['chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
    linux: [process.arch === 'arm64' ? 'chrome-linux-arm64' : 'chrome-linux64', 'chrome']
  }[process.platform];
  const install = (revision, { complete = true } = {}) => {
    const root = join(browsers, `chromium-${revision}`);
    mkdirSync(join(root, layout[0]), { recursive: true });
    writeFileSync(join(root, ...layout), '');
    if (complete) writeFileSync(join(root, 'INSTALLATION_COMPLETE'), '');
    return join(root, ...layout);
  };

  assert.equal(managedChromiumExecutable(join(browsers, 'absent')), null);
  assert.equal(managedChromiumExecutable(browsers), null);
  install(1254);
  const newest = install(1255);
  install(1256, { complete: false });
  assert.equal(managedChromiumExecutable(browsers), newest);
  assert.equal(managedChromiumExecutable(browsers, { platform: 'aix' }), null);
});

test('the download only ever runs the CLI of the installed playwright-core', () => {
  const cli = resolvePlaywrightCli();
  assert.ok(existsSync(cli));
  assert.match(cli.replace(/\\/g, '/'), /node_modules\/playwright-core\/cli\.js$/);
});

test('the download environment targets the plugin directory and never skips itself', () => {
  const base = { PATH: '/usr/bin', PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1', PLAYWRIGHT_BROWSERS_PATH: '/machine-wide' };
  const plain = installEnvironment('/plugin/school-browsers', base, false);
  assert.equal(plain.PLAYWRIGHT_BROWSERS_PATH, '/plugin/school-browsers');
  assert.equal(plain.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD, undefined);
  assert.equal(plain.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(plain.PATH, '/usr/bin');
  assert.equal(base.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD, '1', 'the host environment is not mutated');
  assert.equal(installEnvironment('/plugin/school-browsers', base, true).ELECTRON_RUN_AS_NODE, '1');
});

test('an explicit install downloads once, without a shell, into the plugin directory', async (t) => {
  const dir = tempDir(t);
  const browsers = join(dir, 'school-browsers');
  const spawns = [];
  let installed = false;
  const options = {
    spawn: (command, args, childOptions) => {
      spawns.push({ command, args, childOptions });
      installed = true;
      return fakeChild({ output: 'Downloading from https://cdn.example/private-path\n' });
    },
    cli: () => '/plugin/node_modules/playwright-core/cli.js',
    executable: () => (installed ? join(browsers, 'chromium-1255', 'chrome.exe') : null)
  };

  const first = installManagedChromium(browsers, options);
  const second = installManagedChromium(browsers, options);
  assert.equal(first, second, 'a concurrent request shares the one download');
  assert.deepEqual(await first, { ok: true });
  assert.deepEqual(await installManagedChromium(browsers, options), { ok: true });
  assert.equal(spawns.length, 1, 'a completed install is not downloaded again');
  assert.equal(spawns[0].command, process.execPath);
  assert.deepEqual(spawns[0].args, [
    '/plugin/node_modules/playwright-core/cli.js', 'install', 'chromium', '--no-shell', '--no-progress', '--no-remove'
  ]);
  assert.equal(spawns[0].childOptions.shell, false);
  assert.equal(spawns[0].childOptions.windowsHide, true);
  assert.equal(spawns[0].childOptions.env.PLAYWRIGHT_BROWSERS_PATH, browsers);
  assert.equal(existsSync(browsers), true);
});

test('each profile directory gets its own download and never shares an outcome', async (t) => {
  const dir = tempDir(t);
  const started = [];
  const children = [];
  const install = (browsers) => installManagedChromium(browsers, {
    spawn: () => {
      started.push(browsers);
      const child = fakeChild({ hang: true });
      children.push(child);
      return child;
    },
    cli: () => '/plugin/cli.js',
    executable: () => null,
    timeoutMs: 10_000
  });

  const first = install(join(dir, 'a', 'school-browsers'));
  const second = install(join(dir, 'b', 'school-browsers'));
  assert.notEqual(first, second);
  assert.deepEqual(started, [join(dir, 'a', 'school-browsers'), join(dir, 'b', 'school-browsers')]);

  children[0].emit('close', 1);
  children[1].emit('close', 0);
  assert.equal((await first).ok, false);
  assert.equal((await second).ok, false, 'an incomplete download is never reported as installed');

  const retry = install(join(dir, 'a', 'school-browsers'));
  assert.equal(started.length, 3, 'a finished download does not block the next request');
  children[2].emit('close', 1);
  assert.equal((await retry).ok, false);
});

test('a failed install reports fixed text and never the download log', async (t) => {
  const browsers = join(tempDir(t), 'school-browsers');
  const secret = 'https://cdn.example/private-path?token=abc';
  const failing = (child, timeoutMs) => installManagedChromium(browsers, {
    spawn: () => child,
    cli: () => '/plugin/cli.js',
    executable: () => null,
    timeoutMs
  });

  for (const [options, timeoutMs, expected] of [
    [{ code: 1, output: secret }, 1_000, /下载失败/],
    [{ error: new Error(secret) }, 1_000, /无法启动/],
    [{ hang: true }, 20, /超时/],
    [{ code: 0, output: secret }, 1_000, /未完成/]
  ]) {
    const child = fakeChild(options);
    const result = await failing(child, timeoutMs);
    assert.deepEqual(Object.keys(result), ['ok', 'message']);
    assert.equal(result.ok, false);
    assert.match(result.message, expected);
    assert.doesNotMatch(result.message, /cdn\.example|token=abc/);
    assert.equal(child.killed, options.hang === true);
  }
});

test('install failures before the download starts need no network and no process', async (t) => {
  const dir = tempDir(t);
  let spawned = 0;
  const noSpawn = () => { spawned += 1; return fakeChild(); };

  const noCli = await installManagedChromium(join(dir, 'school-browsers'), {
    spawn: noSpawn,
    cli: () => { throw new Error('missing cli'); },
    executable: () => null
  });
  assert.equal(noCli.ok, false);
  assert.match(noCli.message, /浏览器驱动组件/);

  writeFileSync(join(dir, 'blocker'), '');
  const blocked = await installManagedChromium(join(dir, 'blocker', 'school-browsers'), {
    spawn: noSpawn,
    cli: () => '/plugin/cli.js',
    executable: () => null
  });
  assert.equal(blocked.ok, false);
  assert.match(blocked.message, /安装目录/);

  const present = await installManagedChromium(join(dir, 'school-browsers'), {
    spawn: noSpawn,
    cli: () => { throw new Error('must not be needed'); },
    executable: () => join(dir, 'chrome.exe')
  });
  assert.deepEqual(present, { ok: true });
  assert.equal(spawned, 0);
});
