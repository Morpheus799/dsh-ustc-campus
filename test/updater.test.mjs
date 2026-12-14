import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { gzipSync, gunzipSync } from 'node:zlib';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareVersions, createUpdater, inspectTgz } from '../src/updater.mjs';
import { CampusInputError } from '../src/faults.mjs';

const CURRENT = '0.3.8';
const LATEST = 'https://github.com/TwinJades/dsh-ustc-campus/releases/latest';
const TAG_URL = 'https://github.com/TwinJades/dsh-ustc-campus/releases/tag/';
const ASSET = version => `https://github.com/TwinJades/dsh-ustc-campus/releases/download/v${version}/dsh-ustc-campus-${version}.tgz`;
const manifest = { name: 'dsh-ustc-campus', version: CURRENT, repositoryUrl: 'https://github.com/TwinJades/dsh-ustc-campus' };

/** A tar writer whose entries are explicit, so tests can craft unsafe or corrupt packages. */
function tar(entries) {
  const octal = (n, size) => n.toString(8).padStart(size - 1, '0') + '\0';
  const out = [];
  for (const item of entries) {
    const header = Buffer.alloc(512);
    const data = Buffer.from(item.data ?? '');
    header.write(item.name ?? '', 0, 100);
    header.write(octal(0o644, 8), 100);
    header.write(octal(0, 8), 108);
    header.write(octal(0, 8), 116);
    header.write(octal(item.size ?? data.length, 12), 124);
    header.write('        ', 148);
    header.write(item.type ?? '0', 156);
    header.write('ustar\0' + '00', 257);
    header.write(item.prefix ?? '', 345, 155);
    let sum = 0;
    for (const byte of header) sum += byte;
    // Six octal digits, a NUL and a space: the width tar readers expect.
    header.write((item.checksum ?? sum).toString(8).padStart(6, '0') + '\0 ', 148);
    out.push(header, data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  out.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(out));
}
const entry = (name, data, extra = {}) => ({ name, data, ...extra });
const packageJson = (version, extra = {}) => JSON.stringify({ name: 'dsh-ustc-campus', version, dsh: { bundle: {} }, ...extra });
const tgz = (version, extra, more = []) => tar([entry('package/package.json', packageJson(version, extra)), entry('package/src/index.mjs', 'export {}'), ...more]);
/** One PAX header holding `records` for the entry that follows it; each record ends with a newline, as npm packs it. */
const pax = (records, type = 'x') => {
  let body = '';
  for (const [key, value] of records) {
    const record = `${key}=${value}`;
    const width = String(record.length + 4).length === 1 ? 1 : String(record.length + 5).length === 2 ? 2 : 3;
    body += `${String(record.length + width + 2).padStart(width, '0')} ${record}\n`;
  }
  const data = Buffer.from(body);
  return entry('PaxHeaders/package', data, { type, size: data.length });
};

/**
 * `tag` answers the request for `releases/latest`, `asset` the request for a package.
 * An answer is `{ status, location, body }`, a `Response`, or a function throwing.
 */
function setup(t, { manager, bytes, hmr, latest = 'v9.9.9', tag, asset, spec, fetch: custom, timeouts, beforeReplace } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'updater-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'ustc-campus'); mkdirSync(dir);
  const profile = join(root, 'profile'); mkdirSync(profile);
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ dependencies: { 'dsh-ustc-campus': spec } }));
  let time = 1_000_000;
  const requests = [];
  const fetch = custom ?? (async (url, options) => {
    requests.push({ url, method: options.method });
    const answer = url === LATEST ? (tag ? tag() : { status: 302, location: `${TAG_URL}${latest}` })
      : options.method === 'HEAD' ? { status: typeof asset === 'function' ? asset(url) : asset ?? 200 }
        : { status: 200, body: bytes };
    if (typeof answer === 'function') return answer();
    return answer instanceof Response ? answer : new Response(answer.body ?? null, { status: answer.status, headers: answer.location ? { location: answer.location } : {} });
  });
  const ctx = { profileContext: { dir: profile }, get: name => name === 'hmr' ? hmr : name === 'pluginManager' ? manager : undefined };
  const updater = createUpdater({ ctx, dir, fetch, manifest, now: () => time, pause: async () => {}, beforeReplace, ...(timeouts ? { timeouts } : {}) });
  return { root, dir, profile, updater, requests, ctx, advance: ms => { time += ms; } };
}

/**
 * A host manager that records calls and tracks the installed copy the way the real one does:
 * a removal clears it, an applied or restart-required installation sets it, a failed one leaves it.
 */
function host({ version = CURRENT, source = 'dsh-ustc-campus@0.3.8', install = () => ({ stage: 'enable', application: 'applied' }), remove } = {}) {
  const log = [];
  const installed = { version, source };
  const answer = (stage, application, error) => ({ stage, target: 'dsh-ustc-campus', changed: true, application, ...(error ? { error } : {}) });
  return {
    log, installed,
    manager: {
      async listBundles() { return installed.version ? [{ name: 'dsh-ustc-campus', ...installed, removable: true }] : []; },
      async removeBundle() {
        log.push({ op: 'remove' });
        const outcome = remove ? await remove() : answer('remove', 'applied');
        if (outcome?.application === 'applied' || outcome?.application === 'restart-required') { installed.version = null; installed.source = null; }
        if (outcome instanceof Error) throw outcome;
        return outcome;
      },
      async installBundle(spec, options) {
        log.push({ op: 'install', spec, expected: options?.expected });
        const outcome = await install(spec, options);
        if (outcome instanceof Error) throw outcome;
        if (outcome?.application === 'applied' || outcome?.application === 'restart-required') {
          installed.version = outcome.version ?? options.expected?.version;
          installed.source = spec;
        }
        return outcome;
      }
    }
  };
}
const applied = (version, extra = {}) => ({ stage: 'enable', application: 'applied', version, ...extra });
const failure = code => ({ stage: 'install', application: 'failed', changed: false, error: { code: 'operation-error', diagnostic: `pnpm: ${code}` } });
const code = value => Object.assign(new Error(value), { code: value });

test('compareVersions orders releases, prereleases and large numbers strictly', () => {
  assert.equal(compareVersions('0.3.9', '0.3.10'), -1);
  assert.equal(compareVersions('1.0.0-rc.1', '1.0.0'), -1);
  assert.equal(compareVersions('1.0.0-alpha', '1.0.0-alpha.1'), -1);
  assert.equal(compareVersions('1.0.0-2', '1.0.0-10'), -1);
  assert.equal(compareVersions('99999999999999999999.0.0', '100000000000000000000.0.0'), -1);
  assert.equal(compareVersions('v1.0.0', '1.0.0'), 0);
  assert.ok(Number.isNaN(compareVersions('1.0', '1.0.0')));
  assert.ok(Number.isNaN(compareVersions('1.0.0', 'latest')));
});

test('check resolves the release tag behind a 302 and keeps its original spelling', async t => {
  const { updater, requests } = setup(t);
  const check = await updater.checkUpdate({ force: true });
  assert.equal(check.latestVersion, '9.9.9');
  assert.equal(check.latestTag, 'v9.9.9');
  assert.equal(check.hasUpdate, true);
  assert.equal(check.releaseUrl, `${TAG_URL}v9.9.9`);
  assert.equal(check.tgzUrl, ASSET('9.9.9'));
  assert.equal(check.tgzAvailable, true);
  assert.equal(check.error, null);
  // The tag is read from the redirect itself: the release page is never loaded.
  assert.deepEqual(requests.map(r => r.method), ['GET', 'HEAD']);
});

test('a tag written without v is kept as the tag and names the package without it', async t => {
  const { updater, requests } = setup(t, { latest: '0.4.0' });
  const check = await updater.checkUpdate();
  assert.equal(check.latestTag, '0.4.0');
  assert.equal(check.latestVersion, '0.4.0');
  assert.equal(check.releaseUrl, `${TAG_URL}0.4.0`);
  assert.equal(check.tgzUrl, 'https://github.com/TwinJades/dsh-ustc-campus/releases/download/0.4.0/dsh-ustc-campus-0.4.0.tgz');
  assert.ok(requests.some(r => r.url === check.tgzUrl));
});
test('a release address of another repository is not taken for this one', async t => {
  const { updater, requests } = setup(t, { tag: () => ({ status: 302, location: 'https://github.com/SomeoneElse/other-plugin/releases/tag/v9.9.9' }) });
  const check = await updater.checkUpdate({ force: true });
  assert.equal(check.error, null);
  assert.equal(check.hasUpdate, false);
  assert.equal(requests.length, 1);
});

test('a repository without releases is not an error and reports no update', async t => {
  for (const answer of [{ status: 302, location: 'https://github.com/TwinJades/dsh-ustc-campus/releases' }, { status: 404 }, { status: 200 }]) {
    const { updater } = setup(t, { tag: () => answer });
    const check = await updater.checkUpdate({ force: true });
    assert.equal(check.error, null);
    assert.equal(check.hasUpdate, false);
    assert.equal(check.latestVersion, null);
    assert.equal(check.releaseUrl, 'https://github.com/TwinJades/dsh-ustc-campus/releases');
  }
});

test('a failing asset check keeps the version and the release link', async t => {
  for (const asset of [() => 404, () => { throw new TypeError('fetch failed'); }]) {
    const { updater } = setup(t, { asset });
    const check = await updater.checkUpdate({ force: true });
    assert.equal(check.latestVersion, '9.9.9');
    assert.equal(check.hasUpdate, true);
    assert.equal(check.releaseUrl, `${TAG_URL}v9.9.9`);
    assert.equal(check.tgzUrl, ASSET('9.9.9'));
    assert.equal(check.tgzAvailable, false);
    assert.equal(check.error, null);
  }
});

test('a failed release lookup is reported and is not cached', async t => {
  let status = 500;
  const { updater, requests } = setup(t, { tag: () => status === 500 ? { status } : { status, location: `${TAG_URL}v9.9.9` } });
  assert.match((await updater.checkUpdate({ force: true })).error, /GitHub 返回 500/);
  status = 302;
  assert.equal((await updater.checkUpdate()).latestVersion, '9.9.9');
  assert.equal(requests.filter(r => r.url === LATEST).length, 2);
});

test('a transient fault during a check is retried once', async t => {
  let failures = 1;
  const { updater, requests } = setup(t, { tag: () => { if (failures-- > 0) throw new TypeError('fetch failed'); return { status: 302, location: `${TAG_URL}v9.9.9` }; } });
  const check = await updater.checkUpdate({ force: true });
  assert.equal(check.latestVersion, '9.9.9');
  assert.equal(requests.filter(r => r.url === LATEST).length, 2);
});

test('a persistent fault is reported after the single retry', async t => {
  const { updater, requests } = setup(t, { tag: () => { throw new TypeError('fetch failed'); } });
  assert.match((await updater.checkUpdate({ force: true })).error, /fetch failed/);
  assert.equal(requests.filter(r => r.url === LATEST).length, 2);
});

test('checks are cached for ten minutes and a forced check refetches', async t => {
  const { updater, requests, advance } = setup(t);
  const checks = () => requests.filter(r => r.url === LATEST).length;
  await updater.checkUpdate();
  await updater.checkUpdate();
  assert.equal(checks(), 1);
  advance(10 * 60 * 1000 - 1);
  await updater.checkUpdate();
  assert.equal(checks(), 1);
  await updater.checkUpdate({ force: true });
  assert.equal(checks(), 2);
});

test('check and apply reject malformed input', async t => {
  const { updater } = setup(t, { bytes: tgz('9.9.9') });
  for (const data of [null, [], 'force', { force: 'yes' }, { extra: 1 }]) assert.throws(() => updater.checkUpdate(data), CampusInputError);
  for (const data of [null, [], { targetVersion: 1 }, { targetVersion: 'latest' }, { targetVersion: '1.0.0', extra: 1 }]) {
    assert.throws(() => updater.applyUpdate(data), CampusInputError);
  }
  assert.throws(() => updater.info({ extra: 1 }), CampusInputError);
});

const DOWNLOAD = 'https://github.com/TwinJades/dsh-ustc-campus/releases/download/v9.9.9/dsh-ustc-campus-9.9.9.tgz';
const CDN = 'https://release-assets.githubusercontent.com/packages/9.9.9?token=1';
/** A fetch that serves the package through `hops` redirects; the release lookup always names v9.9.9. */
function routed(t, { bytes, hops = {}, asset, head, timeouts } = {}) {
  const requests = [];
  const fetch = async (url, options) => {
    requests.push({ url, method: options.method });
    if (url === LATEST) return new Response(null, { status: 302, headers: { location: `${TAG_URL}v9.9.9` } });
    // Any listed value, an empty one included, is a redirect target.
    if (url in hops) return new Response(null, { status: 302, ...(hops[url] ? { headers: { location: hops[url] } } : {}) });
    if (options.method === 'HEAD') return new Response(null, { status: head ?? 200 });
    return typeof asset === 'function' ? asset(url) : new Response(bytes, { status: 200 });
  };
  return { ...setup(t, { fetch, timeouts }), requests };
}
const jobOf = (updater, data) => updater.applyUpdate(data);

test('the download follows HTTPS redirects and the verified package takes its final name', async t => {
  const bytes = tgz('9.9.9');
  const { updater, dir, requests } = routed(t, { bytes, hops: { [DOWNLOAD]: 'https://objects.githubusercontent.com/redirected', 'https://objects.githubusercontent.com/redirected': CDN } });
  const job = await jobOf(updater, { targetVersion: '9.9.9' });
  assert.equal(job.state, 'fallback_manual');
  assert.equal(job.localTgzPath, join(dir, 'updates', 'dsh-ustc-campus-9.9.9.tgz'));
  assert.equal(readFileSync(job.localTgzPath).length, bytes.length);
  assert.ok(requests.some(r => r.method === 'GET' && r.url === CDN));
  assert.deepEqual(readdirSync(join(dir, 'updates')).sort(), ['dsh-ustc-campus-9.9.9.tgz', 'last-update.json']);
});

test('a redirect is refused before the request unless it is HTTPS on a GitHub release host', async t => {
  const refused = [
    'http://github.com/p.tgz', 'https://github.com:8443/p.tgz', 'https://user:pw@github.com/p.tgz',
    'https://objects.example.com/p.tgz', 'https://github.com.example.com/p.tgz', 'https://notgithub.com/p.tgz',
    'https://github.com./p.tgz', 'https://127.0.0.1/p.tgz', 'https://10.0.0.1/p.tgz', 'https://192.168.1.2/p.tgz',
    'https://169.254.169.254/latest/meta', 'https://localhost/p.tgz', 'https://[::1]/p.tgz', 'https://[::ffff:7f00:1]/p.tgz', 'https://[fd00::1]/p.tgz',
  ];
  for (const target of refused) {
    const { updater, requests } = routed(t, { bytes: tgz('9.9.9'), hops: { [DOWNLOAD]: target } });
    const job = await jobOf(updater, { targetVersion: '9.9.9' });
    assert.equal(job.state, 'failed', target);
    assert.match(job.message, /HTTPS/, target);
    assert.ok(!requests.some(r => r.url === target), `${target} must not be requested`);
  }
});
test('an allowed host in a redirect is followed', async t => {
  for (const host of ['objects.githubusercontent.com', 'release-assets.githubusercontent.com']) {
    const { updater, requests } = routed(t, { bytes: tgz('9.9.9'), hops: { [DOWNLOAD]: `https://${host}/asset` } });
    const job = await jobOf(updater, { targetVersion: '9.9.9' });
    assert.equal(job.state, 'fallback_manual', host);
    assert.ok(requests.some(r => r.method === 'GET' && r.url === `https://${host}/asset`));
  }
});

test('more than four redirects, a redirect without a target and a failed download are refused without leftovers', async t => {
  const ring = 'https://release-assets.githubusercontent.com/ring';
  const cases = [
    { hops: { [DOWNLOAD]: ring, [ring]: ring }, message: /重定向次数过多/ },
    { hops: { [DOWNLOAD]: '' }, message: /重定向缺少目标/ },
    { asset: () => new Response(null, { status: 302 }), message: /重定向缺少目标/ },
    { asset: () => new Response(null, { status: 503 }), message: /HTTP 503/ },
  ];
  for (const item of cases) {
    const { updater, dir } = routed(t, { bytes: tgz('9.9.9'), ...item });
    const job = await jobOf(updater, { targetVersion: '9.9.9' });
    assert.equal(job.state, 'failed');
    assert.match(job.message, item.message);
    assert.deepEqual(readdirSync(join(dir, 'updates')), ['last-update.json']);
  }
});

test('a download that stalls past its deadline fails, releases the body and leaves no partial file', async t => {
  const bytes = tgz('9.9.9');
  let cancelled = false;
  const body = new ReadableStream({
    pull: controller => { controller.enqueue(bytes.subarray(0, 16)); return new Promise(() => {}); },
    cancel: () => { cancelled = true; },
  });
  const { updater, dir } = routed(t, { asset: () => new Response(body), timeouts: { check: 8000, download: 300 } });
  const started = Date.now();
  const job = await jobOf(updater, { targetVersion: '9.9.9' });
  assert.equal(job.state, 'failed');
  assert.match(job.message, /超时/);
  assert.ok(cancelled, 'the stalled body is cancelled');
  assert.ok(Date.now() - started < 5000, 'the deadline is not the full 45 seconds');
  assert.deepEqual(readdirSync(join(dir, 'updates')), ['last-update.json']);
});

test('a package above the size limit is refused and removed', async t => {
  const { updater, dir } = routed(t, { asset: () => new Response(Buffer.alloc(21 * 1024 * 1024)) });
  const job = await jobOf(updater, { targetVersion: '9.9.9' });
  assert.equal(job.state, 'failed');
  assert.match(job.message, /上限/);
  assert.deepEqual(readdirSync(join(dir, 'updates')), ['last-update.json']);
});

test('the deadline is one budget for the whole redirect chain, not one per request', async t => {
  // Each hop answers after 60 ms: inside a 100 ms budget of its own, past 100 ms for the chain as a whole.
  const fetch = async url => {
    if (url === LATEST) return new Response(null, { status: 302, headers: { location: `${TAG_URL}v9.9.9` } });
    await new Promise(ok => setTimeout(ok, 60));
    return new Response(null, { status: 302, headers: { location: `https://release-assets.githubusercontent.com/hop/${url.length}` } });
  };
  const { updater } = setup(t, { fetch, timeouts: { check: 8000, download: 100 } });
  const job = await updater.applyUpdate({ targetVersion: '9.9.9' });
  assert.equal(job.state, 'failed');
  assert.match(job.message, /超时/);
});

test('real npm pack validates tar prefixes and PAX long paths', async t => {
  const { root } = setup(t);
  const project = join(root, 'package-src');
  const manifestPath = join(project, 'package.json');
  const components = ['a'.repeat(81), 'b'.repeat(81), 'c'.repeat(81), 'd'.repeat(26)];
  mkdirSync(join(project, ...components), { recursive: true });
  writeFileSync(manifestPath, packageJson('9.9.9'));
  writeFileSync(join(project, components[0], components[1], 'short.mjs'), 'export const prefix = true');
  writeFileSync(join(project, ...components, 'long.mjs'), 'export const pax = true');
  const binary = process.platform === 'win32' ? 'cmd.exe' : 'npm';
  const args = process.platform === 'win32' ? ['/d', '/s', '/c', 'npm.cmd pack --ignore-scripts --quiet'] : ['pack', '--ignore-scripts', '--quiet'];
  const output = execFileSync(binary, args, { cwd: project, encoding: 'utf8', timeout: 10_000 });
  const file = join(project, output.trim());
  const data = gunzipSync(readFileSync(file));
  assert.ok(data.includes(Buffer.from('path=package/')), 'npm emitted an extended PAX path for the >255-byte entry');
  const inspected = await inspectTgz(file, '9.9.9');
  assert.equal(inspected.name, 'dsh-ustc-campus');
  assert.equal(inspected.version, '9.9.9');
});

test('PAX applies to one file, GNU LongLink and USTAR prefix compose, and malformed paths are refused', async t => {
  const { root } = setup(t);
  const valid = join(root, 'local.tgz');
  writeFileSync(valid, tar([
    pax([['comment', 'metadata']], 'g'), pax([['path', 'package/package.json']]), entry('ignored', packageJson('9.9.9')),
    entry('././@LongLink', `package/${'a'.repeat(111)}/module.mjs\0`, { type: 'L' }), entry('truncated', 'export {}'),
    entry('index.mjs', 'export {}', { prefix: 'package/src' })
  ]));
  assert.equal((await inspectTgz(valid, '9.9.9')).version, '9.9.9');
  const check = async (bytes, matcher) => {
    const file = join(root, 'bad.tgz');
    writeFileSync(file, bytes);
    await assert.rejects(inspectTgz(file, '9.9.9'), matcher);
  };
  await check(tgz('9.9.9', {}, [pax([['path', 'package/../outside']]), entry('ignored', 'bad')]), /路径不安全/);
  await check(tgz('9.9.9', {}, [entry('package/PACKAGE.JSON', packageJson('9.9.9'))]), /重复/);
  await check(tgz('9.9.9', {}, [entry('package/app.mjs:extra', 'bad')]), /路径不安全/);
  await check(tgz('9.9.9', {}, [entry('package/com1.txt', 'bad')]), /路径不安全/);
  await check(tgz('9.9.9', {}, [entry('package/trailing.', 'bad')]), /路径不安全/);
  await check(tgz('9.9.9').subarray(0, -8), /完整的 gzip/);
  await check(gzipSync(Buffer.concat([gunzipSync(tgz('9.9.9')), Buffer.from('trailing')])), /结束块之后/);
});

test('same version and downgrade do not fetch, remove or overwrite an installed tarball', async t => {
  const fake = host();
  const { updater, dir, requests } = setup(t, { manager: fake.manager, hmr: true });
  const updateDir = join(dir, 'updates'); mkdirSync(updateDir);
  const current = join(updateDir, `dsh-ustc-campus-${CURRENT}.tgz`);
  const bytes = tgz(CURRENT);
  writeFileSync(current, bytes);
  for (const targetVersion of [CURRENT, 'v0.3.7']) {
    const result = await updater.applyUpdate({ targetVersion });
    assert.equal(result.state, 'failed');
    assert.match(result.message, /不高于当前版本/);
  }
  assert.deepEqual(fake.log, []);
  assert.deepEqual(requests, []);
  assert.deepEqual(readFileSync(current), bytes);
});

test('verified non-HMR packages install directly and report the deferred restart', async t => {
  const fake = host({ install: (_, options) => {
    assert.equal(options.enabled, true);
    return applied('9.9.9', { application: 'restart-required' });
  } });
  const { updater } = setup(t, { bytes: tgz('9.9.9'), manager: fake.manager });
  assert.equal(updater.info().canSelfUpdate, true);
  const result = await updater.applyUpdate({ targetVersion: 'v9.9.9' });
  assert.equal(result.state, 'restart_required');
  assert.equal(result.restartRequired, true);
  assert.deepEqual(fake.log.map(row => row.op), ['install']);
  assert.deepEqual(fake.log[0].expected, { name: 'dsh-ustc-campus', version: '9.9.9' });
});

test('stop-profile returned or thrown allows direct install and never retries remove', async t => {
  for (const stop of [code('stop-profile'), { application: 'failed', error: { code: 'stop-profile' } }]) {
    const fake = host({ remove: () => stop, install: () => applied('9.9.9', { application: 'restart-required' }) });
    const { updater } = setup(t, { bytes: tgz('9.9.9'), manager: fake.manager, hmr: true });
    const result = await updater.applyUpdate({ targetVersion: '9.9.9' });
    assert.equal(result.state, 'restart_required');
    assert.deepEqual(fake.log.map(row => row.op), ['remove', 'install']);
  }
});

test('an external upgrade supersedes a persisted hot update or restart reminder', t => {
  const { dir } = setup(t);
  mkdirSync(join(dir, 'updates'), { recursive: true });
  for (const [state, toVersion] of [['updated_hot', '0.4.3'], ['restart_required', '0.5.2']]) {
    writeFileSync(join(dir, 'updates', 'last-update.json'), JSON.stringify({ state, toVersion }));
    const updater = createUpdater({ dir, manifest: { ...manifest, version: '0.5.2' } });
    assert.equal(updater.info().updateJob, null);
  }
});

test('HMR survives self-unload, exposes replacing on disk, and the new instance settles it', async t => {
  let newInstance;
  let dir;
  const fake = host({ install: (_, options) => {
    assert.equal(options.enabled, true);
    const replacing = JSON.parse(readFileSync(join(dir, 'updates', 'last-update.json'), 'utf8'));
    assert.equal(replacing.state, 'replacing');
    newInstance = createUpdater({ dir, manifest: { ...manifest, version: '9.9.9' } });
    assert.equal(newInstance.info().updateJob.state, 'updated_hot');
    return applied('9.9.9');
  } });
  const kit = setup(t, { bytes: tgz('9.9.9'), manager: fake.manager, hmr: true, spec: 'github:TwinJades/dsh-ustc-campus#v0.3.8' });
  dir = kit.dir;
  const outcome = await kit.updater.applyUpdate();
  assert.equal(outcome.state, 'updated_hot');
  assert.equal(newInstance.info().updateJob.toVersion, '9.9.9');
  assert.deepEqual(fake.log.map(row => row.op), ['remove', 'install']);
});

test('existing GitHub, registry and relative file users can update; failed HMR attempts recover the prior source', async t => {
  for (const source of ['github:TwinJades/dsh-ustc-campus#v0.3.8', 'dsh-ustc-campus@0.3.8', 'file:../old.tgz']) {
    const fake = host({ source, install: (_, options) => options.expected.version === CURRENT ? applied(CURRENT) : failure('target failed') });
    const { updater, root } = setup(t, { hmr: true, spec: source, manager: fake.manager, bytes: tgz('9.9.9') });
    if (source.startsWith('file:')) writeFileSync(join(root, 'old.tgz'), tgz(CURRENT));
    assert.equal(updater.info().canSelfUpdate, true);
    const result = await updater.applyUpdate({ targetVersion: '9.9.9' });
    assert.equal(result.state, 'fallback_manual');
    assert.equal(result.localTgzPath, result.copyHint);
    assert.match(result.message, /已恢复旧版/);
    assert.equal(fake.installed.version, CURRENT);
    assert.deepEqual(fake.log.map(row => row.op), ['remove', 'install', 'install']);
  }
});

test('failed downloads leave the running package untouched and unrecoverable HMR is reported honestly', async t => {
  const safe = host();
  const broken = setup(t, { hmr: true, manager: safe.manager, bytes: Buffer.from('bad gzip') });
  assert.equal((await broken.updater.applyUpdate({ targetVersion: '9.9.9' })).state, 'failed');
  assert.deepEqual(safe.log, []);
  assert.equal(safe.installed.version, CURRENT);

  const unrecoverable = host({ install: () => failure('offline') });
  const running = setup(t, { hmr: true, manager: unrecoverable.manager, bytes: tgz('9.9.9') });
  const result = await running.updater.applyUpdate({ targetVersion: '9.9.9' });
  assert.equal(result.state, 'fallback_manual');
  assert.match(result.message, /旧版未能恢复/);
  assert.equal(unrecoverable.installed.version, null);
  assert.ok(existsSync(result.localTgzPath));
});

test('HMR removes a new package that failed to activate, then restores the previous copy', async t => {
  const fake = host({ install: (spec, options) => {
    if (options.expected.version === CURRENT) return applied(CURRENT);
    fake.installed.version = '9.9.9';
    fake.installed.source = spec;
    return { ...failure('load failed'), stage: 'enable', changed: true };
  } });
  const { updater } = setup(t, { hmr: true, manager: fake.manager, bytes: tgz('9.9.9') });
  const result = await updater.applyUpdate({ targetVersion: '9.9.9' });
  assert.equal(result.state, 'fallback_manual');
  assert.match(result.message, /已恢复旧版/);
  assert.equal(fake.installed.version, CURRENT);
  assert.deepEqual(fake.log.map(row => row.op), ['remove', 'install', 'remove', 'install']);
});

test('HMR leaves the old plugin in place when replacing state cannot be written', async t => {
  let prepared = 0;
  const fake = host();
  const { dir, updater } = setup(t, { hmr: true, manager: fake.manager, bytes: tgz('9.9.9'), beforeReplace: async () => { prepared += 1; return () => {}; } });
  mkdirSync(join(dir, 'updates', 'last-update.json'), { recursive: true });
  const result = await updater.applyUpdate({ targetVersion: '9.9.9' });
  assert.equal(result.state, 'fallback_manual');
  assert.match(result.message, /旧版未动/);
  assert.ok(existsSync(result.localTgzPath));
  assert.deepEqual(fake.log, []);
  assert.equal(prepared, 0, 'the school browser is not released when nothing will be removed');
});

test('startup cleanup removes only owned stale downloads and retains the installed and manual artifacts', t => {
  const { dir } = setup(t);
  const updates = join(dir, 'updates'); mkdirSync(updates);
  const current = `dsh-ustc-campus-${CURRENT}.tgz`, manual = 'dsh-ustc-campus-9.9.9.tgz';
  const old = 'dsh-ustc-campus-0.3.7.tgz', aged = `${old}.part`, live = `${manual}.part`, unrelated = 'something-else.tgz';
  for (const name of [current, manual, old, aged, live, unrelated]) writeFileSync(join(updates, name), 'fixture');
  utimesSync(join(updates, aged), 1, 1);
  writeFileSync(join(updates, 'last-update.json'), JSON.stringify({ state: 'fallback_manual', toVersion: '9.9.9', localTgzPath: join(updates, manual) }));
  createUpdater({ dir, manifest });
  assert.deepEqual(readdirSync(updates).sort(), [current, manual, live, unrelated, 'last-update.json'].sort());
});

/** A promise settled by hand, standing in for a hook that answers later than the updater waits. */
function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
const MANUAL_MESSAGE = '请复制下方路径到「插件 → 添加插件」中粘贴安装。';

test('updater awaits beforeReplace after recording replacing and resumes a copy the host did not unload', async t => {
  const order = [];
  let dir, resumed = 0;
  // The removal is deferred and the new version fails to load, so this copy keeps running throughout.
  const fake = host({ source: `github:TwinJades/dsh-ustc-campus#v${CURRENT}`,
    remove: () => { order.push('remove'); return { stage: 'remove', application: 'restart-required' }; },
    install: (spec, options) => {
      order.push('install');
      if (options.expected.version === CURRENT) return applied(CURRENT, { application: 'restart-required' });
      fake.installed.version = '9.9.9';
      fake.installed.source = spec;
      return { ...failure('load failed'), stage: 'enable', changed: true };
    } });
  const kit = setup(t, { hmr: true, bytes: tgz('9.9.9'), manager: fake.manager, spec: `github:TwinJades/dsh-ustc-campus#v${CURRENT}`,
    beforeReplace: () => {
      order.push('beforeReplace-start');
      // What follows may unload this copy, so the job on disk already says so.
      assert.equal(JSON.parse(readFileSync(join(dir, 'updates', 'last-update.json'), 'utf8')).state, 'replacing');
      return new Promise(ok => { setTimeout(() => { order.push('beforeReplace-done'); ok(() => { resumed += 1; }); }, 20); });
    } });
  dir = kit.dir;
  const result = await kit.updater.applyUpdate({ targetVersion: '9.9.9' });
  assert.equal(result.state, 'fallback_manual');
  assert.match(result.message, /已恢复旧版/);
  assert.equal(result.fault.code, 'update_install_failed');
  assert.deepEqual(order, ['beforeReplace-start', 'beforeReplace-done', 'remove', 'install', 'remove', 'install']);
  assert.equal(resumed, 1);
  assert.equal(fake.installed.version, CURRENT);

  // A failed download attaches the sanitized update fault; so does an unrecovered HMR replacement.
  const failDir = mkdtempSync(join(tmpdir(), 'dsh-campus-upd-fault-'));
  t.after(() => rmSync(failDir, { recursive: true, force: true }));
  const failUpdater = createUpdater({ ...kit.ctx, dir: failDir, manifest, fetch: async () => { throw new Error('offline'); }, pause: async () => {} });
  const checkErr = await failUpdater.checkUpdate({ force: true });
  assert.ok(checkErr.error);
  assert.deepEqual(checkErr.fault, { category: 'update', code: 'update_check_failed', reportable: true });

  const applyErr = await failUpdater.applyUpdate({ targetVersion: '9.9.9' });
  assert.equal(applyErr.state, 'failed');
  assert.deepEqual(applyErr.fault, { category: 'update', code: 'update_failed', reportable: true });

  const fakeRecover = host({ install: () => failure('install boom') });
  const hmFail = setup(t, { hmr: true, manager: fakeRecover.manager, bytes: tgz('9.9.9') });
  const fallbackRes = await hmFail.updater.applyUpdate({ targetVersion: '9.9.9' });
  assert.equal(fallbackRes.state, 'fallback_manual');
  assert.deepEqual(fallbackRes.fault, { category: 'update', code: 'update_unrecovered', reportable: true });
});

test('a hot replacement does not resume the copy the host unloaded', async t => {
  const order = [];
  const fake = host();
  const { updater } = setup(t, { hmr: true, bytes: tgz('9.9.9'), manager: fake.manager, beforeReplace: async () => () => { order.push('resume'); } });
  assert.equal((await updater.applyUpdate({ targetVersion: '9.9.9' })).state, 'updated_hot');
  assert.deepEqual(fake.log.map(row => row.op), ['remove', 'install']);
  assert.deepEqual(order, []);
});

test('a refused preparation keeps the old plugin and falls back to a manual install', async t => {
  for (const refuse of [() => { throw new Error('学校账号正在登录'); }, async () => { throw new Error('学校账号正在查询'); }]) {
    const fake = host();
    const { updater } = setup(t, { hmr: true, manager: fake.manager, bytes: tgz('9.9.9'), beforeReplace: refuse });
    const result = await updater.applyUpdate({ targetVersion: '9.9.9' });
    assert.equal(result.state, 'fallback_manual');
    assert.equal(result.copyHint, result.localTgzPath);
    assert.match(result.message, /已保留旧版：学校账号正在.*请等登录或查询结束后重试。/);
    assert.ok(result.message.endsWith(MANUAL_MESSAGE));
    assert.deepEqual(result.fault, { category: 'update', code: 'update_release_failed', reportable: true });
    assert.deepEqual(fake.log, []);
    assert.equal(fake.installed.version, CURRENT);
  }
});

test('a preparation that does not answer in time is not waited for, and its late answer is released', async t => {
  const fake = host();
  const answer = deferred();
  let resumed = 0;
  const limits = { prepare: 40 };
  const kit = setup(t, { hmr: true, manager: fake.manager, bytes: tgz('9.9.9'), timeouts: limits, beforeReplace: () => answer.promise });
  const result = await kit.updater.applyUpdate({ targetVersion: '9.9.9' });
  assert.equal(result.state, 'fallback_manual');
  assert.ok(result.message.startsWith('未能确认学校浏览器已关闭'), 'the reason is named first');
  assert.ok(result.message.endsWith(MANUAL_MESSAGE), 'and the manual way out follows it');
  assert.deepEqual(result.fault, { category: 'update', code: 'update_release_timeout', reportable: true });
  assert.deepEqual(fake.log, []);
  assert.equal(fake.installed.version, CURRENT);
  assert.equal(resumed, 0);

  // The hook answers after the update gave up: nothing is replaced, but the copy it kept waiting is resumed.
  answer.resolve(() => { resumed += 1; });
  await new Promise(ok => setTimeout(ok, 20));
  assert.equal(resumed, 1);
  assert.deepEqual(fake.log, []);

  // A late refusal, or a hook that never answers, leaves the old plugin in place too.
  const lateRefusal = deferred();
  const refusing = setup(t, { hmr: true, manager: fake.manager, bytes: tgz('9.9.9'), timeouts: limits, beforeReplace: () => lateRefusal.promise });
  assert.equal((await refusing.updater.applyUpdate({ targetVersion: '9.9.9' })).fault.code, 'update_release_timeout');
  lateRefusal.reject(new Error('too late'));
  const silent = setup(t, { hmr: true, manager: fake.manager, bytes: tgz('9.9.9'), timeouts: limits, beforeReplace: () => new Promise(() => {}) });
  assert.equal((await silent.updater.applyUpdate({ targetVersion: '9.9.9' })).fault.code, 'update_release_timeout');
  await new Promise(ok => setTimeout(ok, 20));
  assert.deepEqual(fake.log, []);
  assert.equal(fake.installed.version, CURRENT);
  assert.equal(kit.updater.info().updateJob.state, 'fallback_manual');
});

test('without HMR the school browser is not released and the new version waits for a restart', async t => {
  let prepared = 0;
  const fake = host({ install: () => applied('9.9.9', { application: 'restart-required' }) });
  const { updater } = setup(t, { manager: fake.manager, bytes: tgz('9.9.9'), beforeReplace: async () => { prepared += 1; return () => {}; } });
  assert.equal((await updater.applyUpdate({ targetVersion: '9.9.9' })).state, 'restart_required');
  assert.equal(prepared, 0);
  assert.deepEqual(fake.log.map(row => row.op), ['install']);
});

test('a refused removal leaves the old plugin running and resumes it', async t => {
  let resumed = 0;
  const fake = host({ remove: () => failure('profile is busy') });
  const { updater } = setup(t, { hmr: true, manager: fake.manager, bytes: tgz('9.9.9'), beforeReplace: async () => () => { resumed += 1; } });
  const result = await updater.applyUpdate({ targetVersion: '9.9.9' });
  assert.equal(result.state, 'fallback_manual');
  assert.match(result.message, /已保留旧版/);
  assert.deepEqual(fake.log.map(row => row.op), ['remove']);
  assert.equal(fake.installed.version, CURRENT);
  assert.equal(resumed, 1);
  assert.equal(updater.info().updateJob.state, 'fallback_manual');
});

const API = 'https://api.github.com/repos/TwinJades/dsh-ustc-campus/releases?per_page=30';
const rel = (tag_name, extra = {}) => ({ tag_name, draft: false, prerelease: false, ...extra });
/**
 * A fetch that serves the repository's releases API from `pages` (one page per request, `next` naming
 * the following one), `releases/latest` as stable v9.9.9, and packages from `bytes`.
 */
function betaKit(t, { pages = [], bytes, head = 200, timeouts } = {}) {
  const requests = [];
  const fetch = async (url, options) => {
    requests.push({ url, method: options.method });
    if (url === LATEST) return new Response(null, { status: 302, headers: { location: `${TAG_URL}v9.9.9` } });
    if (options.method === 'HEAD') return new Response(null, { status: head });
    if (url.startsWith('https://api.github.com/')) {
      const page = pages.find(item => (item.url ?? API) === url);
      if (!page) return new Response('[]', { status: 200 });
      return new Response(page.body ?? JSON.stringify(page.releases ?? []), { status: page.status ?? 200,
        headers: page.next ? { link: `<${page.next}>; rel="next"` } : {} });
    }
    return new Response(bytes ?? null, { status: 200 });
  };
  return { ...setup(t, { fetch, timeouts }), requests };
}
const apiRequests = requests => requests.filter(request => request.url.startsWith('https://api.github.com/'));

test('the stable channel offers nothing when releases/latest names a prerelease or an unversioned tag', async t => {
  for (const latest of ['v9.9.9-beta.1', 'v9.9.9-rc.1', 'nightly', 'v01.2.3']) {
    const { updater, requests } = setup(t, { latest });
    const check = await updater.checkUpdate({ force: true });
    assert.equal(check.error, null);
    assert.equal(check.hasUpdate, false);
    assert.equal(check.latestVersion, null);
    assert.equal(check.tgzUrl, null);
    assert.equal(check.releaseUrl, 'https://github.com/TwinJades/dsh-ustc-campus/releases');
    // The tag is refused before any package is looked up.
    assert.deepEqual(requests.map(request => request.method), ['GET']);
  }
});

test('Beta offers the highest stable or beta.N release and ignores drafts and other prereleases', async t => {
  const kit = betaKit(t, { pages: [{ releases: [
    rel('v9.9.9-beta.2', { prerelease: true }), rel('v9.9.9-beta.10', { prerelease: true }), rel('v9.9.9-beta.3', { prerelease: true }),
    rel('v9.9.9-alpha.1', { prerelease: true }), rel('v9.9.9-rc.1', { prerelease: true }), rel('v9.9.9-beta.1'),
    rel('v9.9.9-beta.1.2', { prerelease: true }), rel('v9.10.0-beta.1', { prerelease: true, draft: true }), rel('v10.0.0', { draft: true }),
    rel('nightly', { prerelease: true }), rel('v9.9.9'),
  ] }] });
  kit.updater.setBeta({ enabled: true });
  const check = await kit.updater.checkUpdate({ force: true });
  // A stable release outranks its own betas.
  assert.equal(check.latestVersion, '9.9.9');
  assert.equal(check.latestTag, 'v9.9.9');
  assert.equal(check.hasUpdate, true);
  assert.equal(check.releaseUrl, `${TAG_URL}v9.9.9`);
  assert.equal(check.tgzUrl, ASSET('9.9.9'));
  assert.equal(check.tgzAvailable, true);
  assert.equal(check.error, null);
  assert.deepEqual(apiRequests(kit.requests).map(request => request.url), [API]);
});

test('Beta picks a beta above the newest stable and installs it through the same package checks', async t => {
  const bytes = tgz('9.9.9-beta.2');
  const kit = betaKit(t, { pages: [{ releases: [rel('v9.9.9-beta.2', { prerelease: true }), rel('v9.9.8')] }], bytes });
  kit.updater.setBeta({ enabled: true });
  const job = await kit.updater.applyUpdate();
  assert.equal(job.state, 'fallback_manual');
  assert.equal(job.toVersion, '9.9.9-beta.2');
  assert.equal(job.localTgzPath, join(kit.dir, 'updates', 'dsh-ustc-campus-9.9.9-beta.2.tgz'));
  assert.deepEqual((await inspectTgz(job.localTgzPath, '9.9.9-beta.2')).version, '9.9.9-beta.2');

  // A package whose version is not the one the channel named is refused and leaves nothing behind.
  const wrong = betaKit(t, { pages: [{ releases: [rel('v9.9.9-beta.2', { prerelease: true })] }], bytes: tgz('9.9.9-beta.1') });
  wrong.updater.setBeta({ enabled: true });
  const failed = await wrong.updater.applyUpdate();
  assert.equal(failed.state, 'failed');
  assert.match(failed.message, /与目标版本不符/);
  assert.deepEqual(readdirSync(join(wrong.dir, 'updates')), ['last-update.json']);
});

test('the Beta list is read page by page, from this API only, and for a bounded number of pages', async t => {
  const paged = betaKit(t, { pages: [
    { releases: [rel('v9.9.9-beta.1', { prerelease: true })], next: `${API}&page=2` },
    { url: `${API}&page=2`, releases: [rel('v9.9.9-beta.2', { prerelease: true })] },
  ] });
  paged.updater.setBeta({ enabled: true });
  assert.equal((await paged.updater.checkUpdate({ force: true })).latestVersion, '9.9.9-beta.2');
  assert.equal(apiRequests(paged.requests).length, 2);

  // A `next` link to another host, repository or path is not followed; what was read stands.
  for (const next of ['https://evil.example.com/repos/TwinJades/dsh-ustc-campus/releases?page=2',
    'https://api.github.com/repos/SomeoneElse/other/releases?page=2', 'http://api.github.com/repos/TwinJades/dsh-ustc-campus/releases?page=2',
    'https://api.github.com/repos/TwinJades/dsh-ustc-campus/releases/1']) {
    const foreign = betaKit(t, { pages: [{ releases: [rel('v9.9.9-beta.1', { prerelease: true })], next }] });
    foreign.updater.setBeta({ enabled: true });
    const check = await foreign.updater.checkUpdate({ force: true });
    assert.equal(check.error, null);
    assert.equal(check.latestVersion, '9.9.9-beta.1');
    assert.equal(apiRequests(foreign.requests).length, 1);
  }

  // Pages beyond the fifth are never requested, so the newest beta on a later page is not offered.
  const many = betaKit(t, { pages: Array.from({ length: 6 }, (_, index) => ({
    url: index ? `${API}&page=${index + 1}` : API, next: `${API}&page=${index + 2}`,
    releases: index === 4 ? [rel('v9.9.9-beta.5', { prerelease: true })] : index === 5 ? [rel('v9.9.9-beta.6', { prerelease: true })] : [],
  })) });
  many.updater.setBeta({ enabled: true });
  assert.equal((await many.updater.checkUpdate({ force: true })).latestVersion, '9.9.9-beta.5');
  assert.equal(apiRequests(many.requests).length, 5);
});

test('an oversized, malformed or unanswered Beta list is reported as a failed check', async t => {
  const huge = betaKit(t, { pages: [{ body: JSON.stringify([rel('v9.9.9'), { note: 'x'.repeat(1024 * 1024) }]) }] });
  huge.updater.setBeta({ enabled: true });
  assert.match((await huge.updater.checkUpdate({ force: true })).error, /超过大小上限/);

  for (const page of [{ body: '{not json' }, { body: JSON.stringify({ message: 'rate limited' }) }, { status: 403, body: '[]' }]) {
    const kit = betaKit(t, { pages: [page] });
    kit.updater.setBeta({ enabled: true });
    const check = await kit.updater.checkUpdate({ force: true });
    assert.ok(check.error);
    assert.deepEqual(check.fault, { category: 'update', code: 'update_check_failed', reportable: true });
    assert.equal(check.hasUpdate, false);
  }

  // The deadline is the request's own signal: an API that never answers ends the check.
  let attempts = 0;
  const stalled = setup(t, { timeouts: { check: 40 }, fetch: (url, options) => {
    if (!url.startsWith('https://api.github.com/')) return new Response(null, { status: 302, headers: { location: `${TAG_URL}v9.9.9` } });
    attempts += 1;
    return new Promise((_, fail) => options.signal.addEventListener('abort', () => fail(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
  } });
  stalled.updater.setBeta({ enabled: true });
  const check = await stalled.updater.checkUpdate({ force: true });
  assert.equal(check.error, 'aborted');
  assert.equal(check.latestVersion, null);
  assert.equal(attempts, 2);
});

test('setBeta persists the preference atomically, reports it and rejects malformed input', t => {
  const kit = setup(t);
  assert.equal(kit.updater.info().betaEnabled, false);
  assert.equal(kit.updater.setBeta({ enabled: true }).betaEnabled, true);
  assert.deepEqual(JSON.parse(readFileSync(join(kit.dir, 'update-channel.json'), 'utf8')), { betaEnabled: true });
  assert.deepEqual(readdirSync(kit.dir), ['update-channel.json']);
  const reopened = createUpdater({ ctx: kit.ctx, dir: kit.dir, manifest, fetch: async () => new Response(null, { status: 200 }), now: () => 1_000_000 });
  assert.equal(reopened.info().betaEnabled, true);
  assert.equal(kit.updater.setBeta({ enabled: false }).betaEnabled, false);

  for (const data of [null, [], 'on', {}, { enabled: 'yes' }, { enabled: true, extra: 1 }]) {
    assert.throws(() => kit.updater.setBeta(data), CampusInputError);
  }
  assert.equal(kit.updater.info().betaEnabled, false);

  // Anything but an exact `true` on disk means the stable channel.
  for (const saved of ['{', 'null', '"true"', JSON.stringify({ betaEnabled: 'true' }), JSON.stringify({ betaEnabled: 1 })]) {
    writeFileSync(join(kit.dir, 'update-channel.json'), saved);
    assert.equal(createUpdater({ ctx: kit.ctx, dir: kit.dir, manifest, now: () => 1_000_000 }).info().betaEnabled, false);
  }
});

test('a failed preference write changes nothing and leaves no partial file', t => {
  const kit = setup(t);
  mkdirSync(join(kit.dir, 'update-channel.json'));
  assert.throws(() => kit.updater.setBeta({ enabled: true }), error => error.fault?.code === 'storage_error');
  assert.equal(kit.updater.info().betaEnabled, false);
  assert.deepEqual(readdirSync(kit.dir), ['update-channel.json']);
});

test('switching channels drops the other channel\'s check and a check in flight is redone on the new one', async t => {
  const stable = setup(t);
  await stable.updater.checkUpdate();
  assert.equal(stable.updater.info().latestCheck.latestVersion, '9.9.9');
  stable.updater.setBeta({ enabled: true });
  assert.equal(stable.updater.info().latestCheck, null);

  // The lookup that was already running for the stable channel does not answer the Beta channel.
  const gate = deferred();
  const requests = [];
  const kit = setup(t, { fetch: async (url, options) => {
    requests.push(url);
    if (url === LATEST) { await gate.promise; return new Response(null, { status: 302, headers: { location: `${TAG_URL}v9.9.9` } }); }
    if (options.method === 'HEAD') return new Response(null, { status: 200 });
    return new Response(JSON.stringify([rel('v9.9.9-beta.1', { prerelease: true })]), { status: 200 });
  } });
  const pending = kit.updater.checkUpdate();
  kit.updater.setBeta({ enabled: true });
  gate.resolve();
  const check = await pending;
  assert.equal(check.latestVersion, '9.9.9-beta.1');
  assert.equal(kit.updater.info().latestCheck.latestVersion, '9.9.9-beta.1');
  assert.ok(requests.includes(API));
});

test('the channel cannot be switched while an update is installing', async t => {
  const gate = deferred();
  const kit = setup(t, { fetch: async (url, options) => {
    if (options.method === 'HEAD') return new Response(null, { status: 200 });
    await gate.promise;
    return new Response(tgz('9.9.9'), { status: 200 });
  } });
  const job = kit.updater.applyUpdate({ targetVersion: '9.9.9' });
  assert.throws(() => kit.updater.setBeta({ enabled: true }), CampusInputError);
  gate.resolve();
  assert.equal((await job).state, 'fallback_manual');
  assert.equal(kit.updater.info().betaEnabled, false);
});

test('a prerelease is installable only on the Beta channel and only under the Beta naming', async t => {
  const kit = setup(t, { bytes: tgz('9.9.9-beta.1') });
  assert.throws(() => kit.updater.applyUpdate({ targetVersion: '9.9.9-beta.1' }), CampusInputError);
  kit.updater.setBeta({ enabled: true });
  assert.throws(() => kit.updater.applyUpdate({ targetVersion: '9.9.9-rc.1' }), CampusInputError);
  const job = await kit.updater.applyUpdate({ targetVersion: '9.9.9-beta.1' });
  assert.equal(job.state, 'fallback_manual');
  assert.equal(job.toVersion, '9.9.9-beta.1');
});

test('switching back to stable looks only at stable releases and never downgrades a Beta already installed', async t => {
  const requests = [];
  const fetch = async (url, options) => {
    requests.push(url);
    if (url === LATEST) return new Response(null, { status: 302, headers: { location: `${TAG_URL}v9.9.9` } });
    if (options.method === 'HEAD') return new Response(null, { status: 200 });
    return new Response(JSON.stringify([rel('v9.9.9-beta.2', { prerelease: true })]), { status: 200 });
  };
  const kit = setup(t, { fetch });
  const updater = createUpdater({ ctx: kit.ctx, dir: kit.dir, manifest: { ...manifest, version: '10.0.0-beta.1' }, fetch, now: () => 1_000_000, pause: async () => {} });
  updater.setBeta({ enabled: true });
  assert.equal((await updater.checkUpdate({ force: true })).latestVersion, '9.9.9-beta.2');
  updater.setBeta({ enabled: false });
  const check = await updater.checkUpdate({ force: true });
  assert.equal(check.latestVersion, '9.9.9');
  assert.equal(check.hasUpdate, false);
  assert.equal(check.tgzUrl, null);
  const job = await updater.applyUpdate();
  assert.equal(job.state, 'failed');
  assert.match(job.message, /当前已是最新版本/);
  // The release list is not read on the stable channel, and no package is fetched.
  assert.equal(requests.filter(url => url.startsWith('https://api.github.com/')).length, 1);
  assert.equal(requests.filter(url => url.includes('/download/')).length, 0);
});

test('a manual fallback to a Beta package is no longer offered once Beta is off', async t => {
  const kit = setup(t, { bytes: tgz('9.9.9-beta.1') });
  kit.updater.setBeta({ enabled: true });
  const job = await kit.updater.applyUpdate({ targetVersion: '9.9.9-beta.1' });
  assert.equal(job.state, 'fallback_manual');
  assert.equal(kit.updater.info().updateJob.state, 'fallback_manual');
  kit.updater.setBeta({ enabled: false });
  assert.equal(kit.updater.info().updateJob, null);
  // A stable fallback is untouched by the channel.
  const stable = setup(t, { bytes: tgz('9.9.9') });
  await stable.updater.applyUpdate({ targetVersion: '9.9.9' });
  stable.updater.setBeta({ enabled: true });
  assert.equal(stable.updater.info().updateJob.state, 'fallback_manual');
});
