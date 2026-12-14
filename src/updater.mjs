import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { CampusInputError, makeFault } from './faults.mjs';

export const PLUGIN_NAME = 'dsh-ustc-campus';
export const REPOSITORY_URL = 'https://github.com/TwinJades/dsh-ustc-campus';
export const RELEASES_URL = `${REPOSITORY_URL}/releases`;
const LATEST_URL = `${RELEASES_URL}/latest`;
/** This repository's own releases API, the only place the Beta channel reads the release list from. */
const REPO_PATH = REPOSITORY_URL.split('/').slice(-2).join('/');
const API_URL = `https://api.github.com/repos/${REPO_PATH}/releases?per_page=30`;
const API_PATH = new RegExp(`^/repos/${REPO_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/releases$`);
/** Newest releases the Beta channel reads: the API lists them newest first. */
const MAX_PAGES = 5;
const MAX_JSON = 1024 * 1024;
/** The Beta preference, kept beside the plugin's other local state on this machine. */
const PREF_FILE = 'update-channel.json';
/** A Beta release is tagged `x.y.z-beta.N` and marked as a prerelease; nothing else is offered. */
const BETA_TAG = /^v?\d+\.\d+\.\d+-beta\.(?:0|[1-9]\d*)$/;
const CHECK_TTL = 10 * 60 * 1000;
const MAX_TGZ = 20 * 1024 * 1024;
/** Uncompressed archive ceiling; a plugin package is source plus a browser bundle, far below this. */
const MAX_UNPACKED = 64 * 1024 * 1024;
const CHECK_TIMEOUT = 8000;
const DOWNLOAD_TIMEOUT = 45_000;
/** How long the running copy waits for the host to confirm that the school browser is released. */
const PREPARE_TIMEOUT = 6000;
/** Redirect statuses the updater follows; each hop must again be a public HTTPS address. */
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 4;
/** Hosts that serve GitHub release pages and their assets; a redirect anywhere else is refused. */
const ALLOWED_HOSTS = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const UPDATES_DIR = 'updates';
const JOB_FILE = 'last-update.json';
const TAG = /^v?((?:\d+\.\d+\.\d+)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/;
const CORE = /^(\d+)\.(\d+)\.(\d+)$/;

/** A refused download or package; its message is safe to show and the old plugin is untouched. */
class UpdaterError extends Error {}

/**
 * Strict semantic version order. A release outranks its prereleases; numeric identifiers compare as
 * whole numbers without a precision limit, and text compares in ASCII order.
 * Returns NaN when either side is not a strict version.
 */
export function compareVersions(a, b) {
  const parse = value => {
    if (typeof value !== 'string') return null;
    const match = TAG.exec(value);
    if (!match) return null;
    // Only the first hyphen starts the prerelease, so `1.0.0-rc-1` keeps its later hyphens.
    const hyphen = match[1].indexOf('-');
    const core = hyphen === -1 ? match[1] : match[1].slice(0, hyphen);
    const pre = hyphen === -1 ? [] : match[1].slice(hyphen + 1).split('.');
    const parts = CORE.exec(core);
    if (!parts || parts.slice(1).some(part => part.length > 1 && part.startsWith('0'))) return null;
    return { core: parts.slice(1).map(BigInt), pre, numeric: pre.map(part => /^\d+$/.test(part)) };
  };
  const left = parse(a), right = parse(b);
  if (!left || !right) return NaN;
  for (let i = 0; i < 3; i++) {
    if (left.core[i] !== right.core[i]) return left.core[i] < right.core[i] ? -1 : 1;
  }
  if (!left.pre.length || !right.pre.length) {
    if (left.pre.length === right.pre.length) return 0;
    return left.pre.length ? -1 : 1;
  }
  const count = Math.max(left.pre.length, right.pre.length);
  for (let i = 0; i < count; i++) {
    const l = left.pre[i], r = right.pre[i];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    if (l === r) continue;
    const ln = left.numeric[i], rn = right.numeric[i];
    if (ln && rn) {
      const order = BigInt(l) < BigInt(r) ? -1 : BigInt(l) > BigInt(r) ? 1 : 0;
      if (order) return order;
      continue;
    }
    if (ln !== rn) return ln ? -1 : 1;
    return l < r ? -1 : 1;
  }
  return 0;
}
const clean = text => String(text).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
function messageOf(error) { return clean(error?.message ?? error ?? '未知错误'); }

/**
 * Whether a version names a prerelease. Anything that is not a strict version counts as one, so it is
 * never offered on the stable channel.
 */
function prereleaseOf(value) {
  const match = typeof value === 'string' ? TAG.exec(value) : null;
  return !match || match[1].includes('-');
}

/** Local package facts read once at startup; the running copy is what an update replaces, so they never change. */
export function readPackageInfo(url = new URL('../package.json', import.meta.url)) {
  const manifest = JSON.parse(readFileSync(url, 'utf8'));
  const repository = typeof manifest.repository?.url === 'string' ? manifest.repository.url : '';
  const slug = /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(repository);
  return { name: manifest.name, version: manifest.version,
    repositoryUrl: slug ? `https://github.com/${slug[1]}` : REPOSITORY_URL };
}

/**
 * The host's plugin manager, looked up when an operation runs rather than when the updater is created:
 * `ctx.get` yields nothing until the provider is active, which may be after this plugin starts.
 * An object passed as `manager` replaces the lookup, for tests and hosts without the service.
 */
function managerOf(ctx, injected) {
  if (injected !== undefined) return injected;
  let found;
  try { found = typeof ctx?.get === 'function' ? ctx.get('pluginManager') : ctx?.pluginManager; }
  catch { found = ctx?.pluginManager; }
  return found && typeof found.listBundles === 'function' && typeof found.removeBundle === 'function'
    && typeof found.installBundle === 'function' ? found : null;
}


const TAR_BLOCK = 512;
const PREFIX = 'package/';
const MANIFEST = 'package/package.json';
const MANIFEST_MAX = 16 * 1024;
const PATH_MAX = 1024;
const FILE_TYPES = new Set(['0', '\0']);
/** Header types that carry no file: GNU long name, PAX extended (per entry) and PAX global. */
const LONG_NAME = 'L', PAX_LOCAL = 'x', PAX_GLOBAL = 'g';
const text = (block, start, end) => block.subarray(start, end).toString('utf8').replace(/\0[\s\S]*$/, '');
/** A non-negative octal number from a header field; NaN for anything else, base-256 included. */
function octal(block, start, end) {
  const raw = text(block, start, end).trim();
  if (!/^[0-7]{1,21}$/.test(raw)) return NaN;
  const value = parseInt(raw, 8);
  return Number.isSafeInteger(value) ? value : NaN;
}
/**
 * One path component of a package entry. Only plain letters, digits and `._-` are accepted, and a
 * component may not start with a dot or end with a dot or space. That refuses traversal, Windows
 * alternate data streams and devices, and names that Windows would silently rewrite.
 */
const PART = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const DOS_DEVICES = new Set(['con', 'prn', 'aux', 'nul', 'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9', 'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9']);
const safePath = path => {
  if (!path.startsWith(PREFIX) || path.length <= PREFIX.length || path.length > PATH_MAX || path.includes('\\')
    || /[\u0000-\u001f\u007f]/.test(path)) return false;
  const parts = path.slice(PREFIX.length).split('/');
  for (const part of parts) {
    if (!PART.test(part) || part.endsWith('.') || DOS_DEVICES.has(part.split('.')[0].toLowerCase())) return false;
  }
  return true;
};

/**
 * A header's checksum the way tar verifies it: every byte of the block, with the checksum field read as
 * spaces. GNU tar writes an unsigned sum; some writers sign it, so a matching signed value is accepted too.
 */
function checksumOk(block) {
  const stored = octal(block, 148, 156);
  if (Number.isNaN(stored)) return false;
  let unsigned = 0, signed = 0;
  for (let i = 0; i < TAR_BLOCK; i++) {
    const byte = i >= 148 && i < 156 ? 0x20 : block[i];
    unsigned += byte;
    signed += byte < 128 ? byte : byte - 256;
  }
  return stored === unsigned || stored === signed;
}

/**
 * PAX records of one extended or global header: `<length> key=value<terminator>`, the length counting the
 * whole record. POSIX terminates with NUL; the tar npm packs with terminates with a newline.
 * The map has no prototype, so a record named `__proto__` is just a key.
 */
function paxRecords(body) {
  const records = Object.create(null);
  let offset = 0;
  while (offset < body.length) {
    const space = body.indexOf(0x20, offset);
    if (space === -1) throw new UpdaterError('安装包 PAX 头无效');
    const length = Number(body.toString('latin1', offset, space));
    const equals = body.indexOf(0x3d, space);
    // `length` counts from `offset`; the record ends with its terminator at `offset + length - 1`.
    if (!/^[1-9][0-9]*$/.test(body.toString('latin1', offset, space)) || length < equals - offset + 3 || length > body.length - offset
      || equals === -1 || equals - offset >= length - 2 || !(body[offset + length - 1] === 0 || body[offset + length - 1] === 0x0a)) throw new UpdaterError('安装包 PAX 头无效');
    records[body.toString('utf8', space + 1, equals)] = body.toString('utf8', equals + 1, offset + length - 1);
    offset += length;
  }
  return records;
}

/** Read the next tar header and validate it. `null` means the archive ended at a zero block. */
function readHeader(block) {
  if (block.every(byte => byte === 0)) return null;
  const type = String.fromCharCode(block[156]);
  // A ustar prefix is stored without its separating slash.
  const name = text(block, 0, 100);
  const prefix = text(block, 345, 500);
  const path = prefix ? `${prefix}/${name}` : name;
  const size = octal(block, 124, 136);
  if (!checksumOk(block)) throw new UpdaterError(`安装包 tar 头校验和错误：${clean(name)}`);
  if (Number.isNaN(size) || size > MAX_UNPACKED) throw new UpdaterError('安装包 tar 结构无效');
  if (type === LONG_NAME || type === PAX_LOCAL || type === PAX_GLOBAL) return { kind: type, size, meta: true };
  const directory = type === '5';
  if (!FILE_TYPES.has(type) && !directory) throw new UpdaterError(`安装包含链接、设备、稀疏文件或不支持的条目：${clean(path)}`);
  if (directory && size !== 0) throw new UpdaterError('安装包 tar 结构无效');
  return { path, size, kind: type, meta: false };
}

/**
 * Walk a `.tgz` without extracting or executing it. The gzip stream is decompressed to its
 * end, so a file truncated before its CRC and length trailer, or one whose checksum fails,
 * is rejected, as is one with data after its end blocks. Every entry must be a regular file or
 * directory under `package/`, named once, and `package/package.json` must belong to this plugin
 * at `expectedVersion` and declare a DSH bundle. Ustar prefixes, PAX extended and global headers
 * and GNU long names are all read, which is what `npm pack` and `pnpm pack` write for long paths.
 * @returns name, version and sha256 of the file
 */
export function inspectTgz(file, expectedVersion) {
  return new Promise((ok, fail) => {
    const hash = createHash('sha256');
    const input = createReadStream(file);
    const gunzip = createGunzip();
    let buffer = Buffer.alloc(0), pending = null, manifest = null, unpacked = 0, ended = false;
    let entries = 0, zeroBlocks = 0;
    let paxGlobal = Object.create(null), paxLocal = null, longName = null;
    const names = new Set();
    const stop = error => {
      if (ended) return;
      ended = true;
      input.destroy();
      gunzip.destroy();
      fail(error);
    };
    const settle = () => {
      if (!entries) return stop(new UpdaterError('安装包为空'));
      if (pending) return stop(new UpdaterError('安装包在条目中途结束'));
      if (zeroBlocks < 2) return stop(new UpdaterError('安装包在结束块之前中断'));
      if (buffer.some(byte => byte !== 0) || paxLocal || longName !== null) return stop(new UpdaterError('安装包结束块之后还有数据'));
      if (!manifest) return stop(new UpdaterError('安装包内缺少 package/package.json'));
      if (manifest.name !== PLUGIN_NAME) return stop(new UpdaterError(`安装包属于其他插件（${clean(manifest.name)}）`));
      if (manifest.version !== expectedVersion) return stop(new UpdaterError(`安装包版本 ${clean(manifest.version)} 与目标版本不符`));
      if (manifest.dsh?.bundle === undefined) return stop(new UpdaterError('安装包不是 DSH 插件包'));
      ok({ name: manifest.name, version: manifest.version, sha256: hash.digest('hex') });
    };
    const consume = chunk => {
      unpacked += chunk.length;
      if (unpacked > MAX_UNPACKED) throw new UpdaterError('安装包解压后超过大小上限');
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      for (;;) {
        if (pending) {
          const take = Math.min(pending.left, buffer.length);
          const content = Math.min(take, pending.content);
          if (pending.body !== null) {
            pending.body = Buffer.concat([pending.body, buffer.subarray(0, content)]);
            if (pending.body.length > MANIFEST_MAX) throw new UpdaterError('package.json 或包头过大');
          }
          buffer = buffer.subarray(take);
          pending.left -= take;
          pending.content -= content;
          if (pending.left > 0) return;
          const done = pending;
          pending = null;
          if (done.meta) {
            if (done.header.kind === LONG_NAME) longName = done.body.toString('utf8').replace(/\0[\s\S]*$/, '');
            else if (done.header.kind === PAX_LOCAL) paxLocal = paxRecords(done.body);
            else paxGlobal = paxRecords(done.body);
            continue;
          }
          if (done.path === MANIFEST) {
            if (manifest) throw new UpdaterError('安装包含重复的 package.json');
            try { manifest = JSON.parse(done.body.toString('utf8')); }
            catch { throw new UpdaterError('package.json 无法解析'); }
          }
          continue;
        }
        if (buffer.length < TAR_BLOCK) return;
        const block = buffer.subarray(0, TAR_BLOCK);
        buffer = buffer.subarray(TAR_BLOCK);
        if (block.every(byte => byte === 0)) { zeroBlocks += 1; continue; }
        // Entries may not follow the zero blocks that end the archive, however much zero padding follows.
        if (zeroBlocks) return stop(new UpdaterError('安装包结束块之后还有数据'));
        entries += 1;
        const header = readHeader(block);
        if (header === null) continue;
        let { path, size } = header;
        if (header.meta === false) {
          const records = { ...paxGlobal, ...(paxLocal ?? {}) };
          const sparse = Object.keys(records).some(key => key.startsWith('GNU.sparse.'));
          paxLocal = null;
          if (sparse) throw new UpdaterError('安装包含稀疏文件');
          if (longName !== null) { path = longName; longName = null; }
          if (records.path !== undefined) path = records.path;
          if (records.size !== undefined) {
            size = Number(records.size);
            if (!/^\d{1,16}$/.test(records.size) || !Number.isSafeInteger(size)) throw new UpdaterError('安装包 PAX 头无效');
          }
          if (size > MAX_UNPACKED) throw new UpdaterError('安装包 tar 结构无效');
          if (!safePath(header.kind === '5' ? path.replace(/\/$/, '') : path)) throw new UpdaterError(`安装包路径不安全：${clean(path)}`);
          const isManifest = path.toLowerCase() === MANIFEST;
          if (isManifest && !FILE_TYPES.has(header.kind)) throw new UpdaterError('package.json 不是普通文件');
          // Windows and macOS keep one file for two names that differ only in case, so such a pair is refused.
          const identity = header.kind === '5' ? `${path.replace(/\/$/, '').toLowerCase()}/` : path.toLowerCase();
          if (names.has(identity)) throw new UpdaterError(`安装包含重复的条目：${clean(path)}`);
          names.add(identity);
        }
        // Data and its padding are skipped as one span; only the manifest and metadata bodies are kept.
        const padding = (TAR_BLOCK - size % TAR_BLOCK) % TAR_BLOCK;
        const meta = header.meta;
        pending = { path: meta ? '' : path, left: size + padding, content: size, meta, header,
          body: meta || path.toLowerCase() === MANIFEST ? Buffer.alloc(0) : null };
      }
    };
    input.on('error', stop);
    gunzip.on('error', () => stop(new UpdaterError('安装包不是完整的 gzip 文件')));
    gunzip.on('data', chunk => { try { consume(chunk); } catch (error) { stop(error); } });
    gunzip.on('end', () => { try { settle(); } catch (error) { stop(error); } });
    input.on('data', chunk => hash.update(chunk));
    input.pipe(gunzip);
  });
}

/**
 * `beforeReplace` is the host's `school.prepareReplacement`: called only once `replacing` is on disk
 * and a removal is about to unload this copy, it resolves to a function that makes this copy usable
 * again, and rejects while school work is in flight or the browser cannot be confirmed released.
 */
export function createUpdater({ ctx, dir, now = Date.now, fetch = globalThis.fetch, manifest = readPackageInfo(), manager, beforeReplace = null,
  timeouts = {}, pause = ms => new Promise(ok => { setTimeout(ok, ms); }) } = {}) {
  const limits = { check: CHECK_TIMEOUT, download: DOWNLOAD_TIMEOUT, prepare: PREPARE_TIMEOUT, ...timeouts };
  const host = () => managerOf(ctx, manager);
  const updatesDir = join(dir, UPDATES_DIR);
  const state = { check: null, job: readJob(), beta: readPreference() };
  let checking = null, applying = null;

  function readJob() {
    try {
      const job = JSON.parse(readFileSync(join(updatesDir, JOB_FILE), 'utf8'));
      return job && typeof job === 'object' && typeof job.state === 'string' ? job : null;
    } catch { return null; }
  }
  /** Written through a temporary file, so a reader never sees a half-written job. */
  function writeJob(job) {
    state.job = job;
    const file = join(updatesDir, JOB_FILE);
    try {
      mkdirSync(updatesDir, { recursive: true });
      const part = `${file}.${randomUUID()}.part`;
      try {
        writeFileSync(part, JSON.stringify(job), { flag: 'wx', mode: 0o600 });
        renameSync(part, file);
      } finally { remove(part); }
      return true;
    } catch { return false; }
  }

  /** The saved Beta preference; anything unreadable or not exactly `true` means the stable channel. */
  function readPreference() {
    try { return JSON.parse(readFileSync(join(dir, PREF_FILE), 'utf8'))?.betaEnabled === true; }
    catch { return false; }
  }
  /** Written through a temporary file, so a reader never sees a half-written preference. */
  function writePreference(betaEnabled) {
    const file = join(dir, PREF_FILE);
    try {
      mkdirSync(dir, { recursive: true });
      const part = `${file}.${randomUUID()}.part`;
      try {
        writeFileSync(part, JSON.stringify({ betaEnabled }), { flag: 'wx', mode: 0o600 });
        renameSync(part, file);
      } finally { remove(part); }
      return true;
    } catch { return false; }
  }
  /**
   * Turn the Beta channel on or off for this machine. The preference is on disk before it takes effect,
   * so a failed write changes nothing; a switch drops the check made on the other channel, and one
   * made while an update is installing is refused so the two cannot cross.
   */
  function setBeta(data = {}) {
    if (data == null || typeof data !== 'object' || Array.isArray(data) || typeof data.enabled !== 'boolean'
      || Object.keys(data).length !== 1) throw new CampusInputError('Beta 偏好参数无效');
    if (applying) throw new CampusInputError('已有更新正在进行，请稍候');
    if (!writePreference(data.enabled)) throw Object.assign(new Error('无法保存 Beta 偏好，设置未更改'), { fault: makeFault('storage', 'storage_error') });
    if (state.beta !== data.enabled) { state.beta = data.enabled; state.check = null; }
    return info();
  }

  const RETRY_DELAY = 400;
  const isTimeout = error => error?.name === 'AbortError' || error?.name === 'TimeoutError';
  /** Only faults that a second attempt can plausibly survive are retried. */
  const transient = error => isTimeout(error) || error instanceof TypeError;

  /** Run once, or a second time after a short pause when the failure looks like a passing network fault. */
  async function attempt(run) {
    try { return await run(); }
    catch (error) {
      if (!transient(error)) throw error;
      await pause(RETRY_DELAY);
      return run();
    }
  }

  /**
   * One request whose deadline covers the response body: the abort signal stays live until the body is
   * consumed, so a server that stalls mid-body cannot hold the transfer past `timeout`.
   */
  function request(url, options, timeout) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    const release = () => clearTimeout(timer);
    return fetch(url, { ...options, redirect: 'manual', signal: controller.signal }).then(
      response => Object.assign(response, { release, signal: controller.signal }), error => { release(); throw error; });
  }
  /** Cancel a body the updater will not read, then release the request's deadline. */
  async function discard(response) {
    await response.body?.cancel().catch(() => {});
    response.release?.();
  }

  /**
   * An address the updater may request: HTTPS, default port, no user information, on a host that serves
   * this repository's releases. An exact list of names refuses every other destination, local addresses
   * included, without having to resolve anything.
   */
  function publicHttps(url) {
    let parsed;
    try { parsed = new URL(url); } catch { return null; }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port || !ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    return parsed;
  }

  /**
   * Follow up to four redirects, each to a public HTTPS address, and settle on the final response.
   * Bodies of intermediate answers are cancelled so no stream is left open.
   */
  async function follow(url, options, budget) {
    // One budget for the whole chain: every hop, and the final body, run on what remains of it.
    const deadline = Date.now() + budget;
    let current = url;
    for (let hop = 0; ; hop++) {
      const target = publicHttps(current);
      if (!target) throw new UpdaterError('更新地址不是可用的 HTTPS 地址');
      const left = deadline - Date.now();
      if (left <= 0) throw new UpdaterError('网络请求超时，请重试');
      const response = await attempt(() => request(target.href, options, left));
      if (!REDIRECTS.has(response.status)) return { response, url: target, deadline };
      const location = response.headers.get('location');
      await discard(response);
      if (!location) throw new UpdaterError('更新地址重定向缺少目标');
      if (hop >= MAX_REDIRECTS) throw new UpdaterError('更新地址重定向次数过多');
      current = new URL(location, target).href;
    }
  }

  /** Status of the tarball at `url`, following redirects the same way the download does. */
  async function head(url) {
    const { response } = await follow(url, { method: 'HEAD' }, limits.check);
    const status = response.status;
    await discard(response);
    return status;
  }

  function checkResult(patch) {
    const fault = patch?.error ? makeFault('update', 'update_check_failed') : null;
    return { checkedAt: now(), currentVersion: manifest.version, latestVersion: null, latestTag: null, hasUpdate: false,
      releaseUrl: RELEASES_URL, tgzUrl: null, tgzAvailable: false, error: null, ...patch, ...(fault ? { fault } : {}) };
  }

  /** The release tag address of this repository, and of no other. */
  const TAG_PATH = new RegExp(`^/${REPOSITORY_URL.split('/').slice(-2).join('/')}/releases/tag/([^/]+)$`);
  /** The prebuilt package attached to a release, named after the tag exactly as the release spells it. */
  const assetUrl = tag => `${RELEASES_URL}/download/${encodeURIComponent(tag)}/${PLUGIN_NAME}-${tag.replace(/^v/, '')}.tgz`;
  /**
   * Find the latest release from where GitHub's `releases/latest` sends the browser: its `Location`
   * names the tag, so the release page itself is never loaded. A repository without a release is sent
   * to the release list instead, which is not an error. A prerelease behind this address is not a
   * stable release, so the stable channel offers nothing.
   */
  async function stableTag() {
    const response = await attempt(() => request(LATEST_URL, { method: 'GET' }, limits.check));
    const status = response.status;
    const location = response.headers.get('location');
    await discard(response);
    // Any answer that does not name a release of this repository means there is none yet.
    if (status >= 400 && status !== 404) throw new UpdaterError(`GitHub 返回 ${status}`);
    const tag = REDIRECTS.has(status) && location ? parseTag(new URL(location, LATEST_URL)) : null;
    if (tag === null || prereleaseOf(tag) || Number.isNaN(compareVersions(tag, '0.0.0'))) return null;
    return tag;
  }
  /** An address of this repository's releases API, and of no other host, repository or path. */
  function apiUrl(url) {
    let parsed;
    try { parsed = new URL(url); } catch { return null; }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port
      || parsed.hostname !== 'api.github.com' || !API_PATH.test(parsed.pathname)) return null;
    return parsed;
  }
  /**
   * The tag of a release this channel may offer, or null: a public release is either a stable
   * `x.y.z` or a prerelease marked as one and tagged `x.y.z-beta.N`. Drafts, other prerelease
   * names and tags that are not strict versions are refused.
   */
  function offered(release) {
    if (!release || typeof release !== 'object' || release.draft !== false || typeof release.prerelease !== 'boolean') return null;
    const tag = typeof release.tag_name === 'string' && release.tag_name.length <= 64 ? release.tag_name : null;
    if (tag === null || Number.isNaN(compareVersions(tag, '0.0.0'))) return null;
    if (release.prerelease) return BETA_TAG.test(tag) ? tag : null;
    return prereleaseOf(tag) ? null : tag;
  }
  /** Read a JSON body of bounded size; the request's deadline stays live until the last byte is read. */
  async function readJson(response) {
    if (response.status !== 200) { await discard(response); throw new UpdaterError(`GitHub 返回 ${response.status}`); }
    const reader = response.body?.getReader();
    if (!reader) { response.release?.(); throw new UpdaterError('GitHub 发布列表没有内容'); }
    const parts = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_JSON) { await reader.cancel().catch(() => {}); throw new UpdaterError('GitHub 发布列表超过大小上限'); }
        parts.push(value);
      }
    } finally { response.release?.(); }
    try { return JSON.parse(Buffer.concat(parts).toString('utf8')); }
    catch { throw new UpdaterError('GitHub 发布列表不是有效的 JSON'); }
  }
  /**
   * The highest release the Beta channel may offer, read from the repository's releases API: stable
   * releases and `x.y.z-beta.N` prereleases together, so a stable release outranks its own betas.
   * One deadline covers every page; a `next` link that names anything but this API is not followed,
   * and what the pages already read stands.
   */
  async function betaTag() {
    const deadline = Date.now() + limits.check;
    let url = API_URL, best = null;
    for (let page = 0; page < MAX_PAGES && url; page++) {
      const target = apiUrl(url);
      if (!target) break;
      const left = deadline - Date.now();
      if (left <= 0) throw new UpdaterError('网络请求超时，请重试');
      const response = await attempt(() => request(target.href, { method: 'GET',
        headers: { accept: 'application/vnd.github+json', 'user-agent': PLUGIN_NAME } }, left));
      const link = response.headers.get('link');
      const releases = await readJson(response);
      if (!Array.isArray(releases)) throw new UpdaterError('GitHub 发布列表格式无效');
      for (const release of releases) {
        const tag = offered(release);
        if (tag !== null && (best === null || compareVersions(tag, best) > 0)) best = tag;
      }
      url = /<([^>]+)>\s*;\s*rel="next"/.exec(link ?? '')?.[1] ?? null;
    }
    return best;
  }
  /** What a check says about `tag`: its version, its page and, when it is newer, its package. */
  async function checkTag(tag) {
    const version = tag.replace(/^v/, '');
    const hasUpdate = compareVersions(version, manifest.version) > 0;
    const result = { latestVersion: version, latestTag: tag, hasUpdate, releaseUrl: `${RELEASES_URL}/tag/${encodeURIComponent(tag)}` };
    if (!hasUpdate) return checkResult(result);
    result.tgzUrl = assetUrl(tag);
    try { result.tgzAvailable = await head(result.tgzUrl) === 200; }
    catch { /* the release is still reported; only its package is marked unavailable */ }
    return checkResult(result);
  }
  async function runCheck(beta) {
    try {
      const tag = beta ? await betaTag() : await stableTag();
      return tag === null ? checkResult({}) : await checkTag(tag);
    } catch (error) {
      return checkResult({ error: messageOf(error) });
    }
  }
  /** The tag a release address of this repository names, or null when the address is not one. */
  function parseTag(url) {
    if (url.origin !== new URL(REPOSITORY_URL).origin) return null;
    const match = TAG_PATH.exec(url.pathname);
    return match ? decodeURIComponent(match[1]) : null;
  }
  /** The version an update request names: a strict semantic version of bounded length, or a refusal. */
  function requestedVersion(value) {
    if (typeof value !== 'string' || value.length > 64 || !TAG.test(value) || Number.isNaN(compareVersions(value, '0.0.0'))) throw new CampusInputError('目标版本号无效');
    return value.replace(/^v/, '');
  }

  /** Cache one successful check for ten minutes; a forced check, or a retry after a failure, always refetches. */
  function checkUpdate(data = {}) {
    if (data == null || typeof data !== 'object' || Array.isArray(data)) throw new CampusInputError('检查更新参数无效');
    if (data.force !== undefined && typeof data.force !== 'boolean') throw new CampusInputError('检查更新参数无效');
    for (const key of Object.keys(data)) if (key !== 'force') throw new CampusInputError('检查更新参数无效');
    const cached = state.check;
    if (data.force !== true && cached && cached.error === null && now() - cached.checkedAt < CHECK_TTL) return Promise.resolve(cached);
    if (checking) return checking;
    checking = (async () => {
      let beta = state.beta;
      for (;;) {
        const result = await runCheck(beta);
        // A channel switched while the lookup ran is not answered from the other one: look again.
        if (state.beta === beta) { state.check = result; return result; }
        beta = state.beta;
      }
    })().finally(() => { checking = null; });
    return checking;
  }

  function cachePath(version) { return join(updatesDir, `${PLUGIN_NAME}-${version}.tgz`); }
  const remove = file => { try { rmSync(file, { force: true }); } catch { /* best effort */ } };
  /**
   * Only files this updater names: a cached package `<plugin>-<version>.tgz`, a download in progress
   * `<plugin>-<version>.tgz.<id>.part`, or a partial file left by an earlier version of the updater.
   * Nothing else in the folder is touched.
   */
  const OWN = new RegExp(`^${PLUGIN_NAME}-(\\S+?)\\.tgz(?:\\.[0-9a-f-]{36}\\.part|\\.part)?$`);
  /** A download older than this is not in flight and was left behind by an earlier run. */
  const STALE_PART = 10 * 60 * 1000;
  /**
   * Delete downloads abandoned by earlier runs and cached packages that are neither the running
   * version's, the one being installed nor the one a manual fallback last handed to the user.
   * A download still in flight is younger than the age limit and is left alone.
   */
  function sweep(keep) {
    let names;
    try { names = readdirSync(updatesDir); } catch { return; }
    for (const name of names) {
      const match = OWN.exec(name);
      if (!match) continue;
      const file = join(updatesDir, name);
      if (name.endsWith('.part')) {
        try { if (now() - statSync(file).mtimeMs > STALE_PART) remove(file); } catch { /* already gone */ }
      } else if (!keep.has(name)) remove(file);
    }
  }
  /**
   * The packages that must survive a sweep right now: the running version's, the one being installed,
   * the one a manual fallback last handed to the user and the tarball the profile is installed from.
   */
  const kept = extra => new Set([manifest.version, state.job?.toVersion, state.job?.localTgzPath?.match(OWN)?.[1], cachedVersion(installSource()),
    ...extra].filter(Boolean).map(version => `${PLUGIN_NAME}-${version}.tgz`));
  /** The cached package a `file:` install spec names, when it is one this updater stores; other specs name none. */
  function cachedVersion(spec) {
    const match = /^file:(.*)$/s.exec(spec ?? '');
    if (!match) return null;
    let path = match[1].replace(/\\/g, '/').replace(/^~(?=$|\/)/, () => homedir());
    if (/^\/[A-Za-z]:/.test(path)) path = path.slice(1);
    if (!isAbsolute(path)) path = join(ctx?.profileContext?.dir ?? '.', path);
    if (dirname(path) !== updatesDir) return null;
    return OWN.exec(basename(path))?.[1];
  }

  /**
   * Download to `<target>.part` on the remaining budget of one deadline that covers every redirect and
   * the whole body, so a stalled transfer ends at the limit instead of hanging. The body, the size limit
   * and the file are one pipeline: a failure anywhere, the disk included, surfaces through one promise
   * and nothing is left behind.
   */
  async function fetchTgz(url, target, version) {
    // Each download has a partial file of its own, so two updaters sharing this folder never remove
    // each other's work.
    const part = `${target}.${randomUUID()}.part`;
    const { response, deadline } = await follow(url, { method: 'GET' }, limits.download);
    if (response.status !== 200) { await discard(response); throw new UpdaterError(`下载失败（HTTP ${response.status}）`); }
    if (!response.body) { await discard(response); throw new UpdaterError('下载失败：响应没有内容'); }
    let size = 0;
    const limit = new Transform({
      transform(chunk, encoding, done) {
        size += chunk.length;
        if (size > MAX_TGZ) return done(new UpdaterError('安装包超过 20 MiB 上限'));
        done(null, chunk);
      }
    });
    // The budget left after the redirects bounds the body too. The request's own signal and the
    // remaining deadline both reach the pipeline, so a body that stops sending cannot hold the
    // download open whatever its stream does on abort; every stream is then destroyed and the file removed.
    const left = deadline - Date.now();
    if (left <= 0) { await discard(response); throw new UpdaterError('下载超时，请重试'); }
    const expiry = AbortSignal.timeout(left);
    try {
      mkdirSync(updatesDir, { recursive: true });
      await pipeline(Readable.fromWeb(response.body), limit, createWriteStream(part, { flags: 'wx' }), { signal: AbortSignal.any([expiry, response.signal]) });
      // Only a verified package takes the final name; anything else is removed before the caller hears of it.
      const info = await inspectTgz(part, version);
      renameSync(part, target);
      return info;
    } catch (error) {
      if (expiry.aborted || response.signal?.aborted || isTimeout(error) || error?.name === 'AbortError') throw new UpdaterError('下载超时，请重试');
      throw error;
    } finally {
      remove(part);
      response.release?.();
    }
  }

  /** Bring a verified tarball of `version` into the cache: reuse one already there after checking it again. */
  async function stage(url, version) {
    const target = cachePath(version);
    sweep(kept([version]));
    if (existsSync(target)) {
      try { return await inspectTgz(target, version); }
      catch { remove(target); }
    }
    return fetchTgz(url, target, version);
  }

  function job(state, patch) {
    const result = { state, fromVersion: manifest.version, toVersion: null, localTgzPath: null, message: '', copyHint: null, restartRequired: false, updatedAt: now(), ...patch };
    writeJob(result);
    return result;
  }
  const MANUAL = '请复制下方路径到「插件 → 添加插件」中粘贴安装。';

  function applyUpdate(data = {}) {
    if (data == null || typeof data !== 'object' || Array.isArray(data)) throw new CampusInputError('更新参数无效');
    for (const key of Object.keys(data)) if (key !== 'targetVersion') throw new CampusInputError('更新参数无效');
    const target = data.targetVersion === undefined ? null : requestedVersion(data.targetVersion);
    // A prerelease is installable only on the Beta channel, and only the Beta naming the channel offers.
    if (target !== null && prereleaseOf(target) && !(state.beta && BETA_TAG.test(target))) {
      throw new CampusInputError(state.beta ? '目标版本不是 Beta 版本' : '未启用 Beta，无法安装预发行版本');
    }
    if (applying) {
      if (applying.target !== target) throw new CampusInputError('已有更新正在进行，请稍候');
      return applying.promise;
    }
    const entry = { target, promise: null };
    entry.promise = runApply(target).finally(() => { if (applying === entry) applying = null; });
    applying = entry;
    return entry.promise;
  }

  async function runApply(targetVersion) {
    let version = targetVersion, touching = false;
    try {
      if (version && compareVersions(version, manifest.version) <= 0) throw new UpdaterError('目标版本不高于当前版本');
      let tgzUrl;
      if (version) {
        // An explicit target keeps the release's own tag when the latest check already resolved it.
        const known = state.check?.latestVersion === version && state.check.error === null ? state.check : null;
        tgzUrl = known?.tgzUrl ?? assetUrl(`v${version}`);
      } else {
        const check = await checkUpdate({ force: true });
        if (check.error) throw new UpdaterError(check.error);
        if (!check.hasUpdate || !check.tgzUrl) throw new UpdaterError(check.latestVersion ? '当前已是最新版本' : '未找到可用的更新');
        version = check.latestVersion; tgzUrl = check.tgzUrl;
      }
      const localTgzPath = cachePath(version);
      await stage(tgzUrl, version);
      if (!host()) return job('fallback_manual', { toVersion: version, localTgzPath, copyHint: localTgzPath,
        message: `已下载新版安装包，当前宿主不支持自动替换。${MANUAL}` });
      touching = true;
      return await replace(version, localTgzPath);
    } catch (error) {
      if (error instanceof CampusInputError) throw error;
      const target = version && compareVersions(version, manifest.version) > 0 ? version : null;
      return job('failed', {
        toVersion: target,
        fault: makeFault('update', 'update_failed'),
        message: `更新失败，${touching ? '插件可能已被移除，请手动重新安装' : '旧版未受影响'}：${messageOf(error)}`
      });
    }
  }

  /** What `service` reports for this plugin, or null when it cannot list the profile's bundles. */
  async function installedBundle(service) {
    try {
      const bundles = await service.listBundles();
      return Array.isArray(bundles) ? bundles.find(item => item?.name === PLUGIN_NAME) ?? null : null;
    } catch { return null; }
  }
  /** The spec the host itself reinstalls the current copy from, or null when it reports none. */
  const previousSourceOf = async service => {
    const installed = await installedBundle(service);
    return typeof installed?.source === 'string' && installed.source ? installed.source : null;
  };
  /** What an installation asks the host to end up with: this plugin at `version`, selected to run. */
  const wanted = version => ({ enabled: true, expected: { name: PLUGIN_NAME, version } });

  /**
   * Install the verified tarball over the running copy and, when that fails, bring the previous copy back
   * through the host. The result says which of the two the host ended up with.
   *
   * Under HMR the host refuses to install over an existing dependency, so the running copy is removed
   * first; that removal unloads this plugin while the call is in flight, which is why `replacing` is on
   * disk before it. The school browser is released only for that removal: a host that refuses to prepare,
   * or does not answer in time, keeps the running copy and the update falls back to a manual install.
   * Without HMR, or when the host answers `stop-profile` to the removal, the new version is installed
   * directly and takes effect after a restart.
   */
  async function replace(version, localTgzPath) {
    // One service object for the whole replacement: this plugin is unloaded part-way through, after
    // which looking it up again through the context is not reliable.
    const service = host();
    const previousSpec = await previousSourceOf(service);
    const hmr = hasHmr();
    let removed = null, installed = null, restored = null, resume = null;
    try {
      if (hmr) {
        const pending = { state: 'replacing', fromVersion: manifest.version, toVersion: version, localTgzPath,
          message: '正在替换插件', copyHint: null, restartRequired: false, updatedAt: now() };
        if (!writeJob(pending)) return job('fallback_manual', { toVersion: version, localTgzPath, copyHint: localTgzPath,
          fault: makeFault('update', 'update_state_write_failed'),
          message: `无法保存更新状态，旧版未动。${MANUAL}` });
        if (typeof beforeReplace === 'function') {
          const prepared = await prepare();
          if (prepared.timedOut) return job('fallback_manual', { toVersion: version, localTgzPath, copyHint: localTgzPath,
            fault: makeFault('update', 'update_release_timeout'),
            message: `未能确认学校浏览器已关闭，为免打断正在进行的学校操作，旧版未动。请等登录或查询结束后重试。${MANUAL}` });
          if (prepared.error) return job('fallback_manual', { toVersion: version, localTgzPath, copyHint: localTgzPath,
            fault: makeFault('update', 'update_release_failed'),
            message: `无法替换旧版，已保留旧版：${messageOf(prepared.error)}。请等登录或查询结束后重试。${MANUAL}` });
          resume = typeof prepared.resume === 'function' ? prepared.resume : null;
        }
        removed = await settled(() => service.removeBundle(PLUGIN_NAME));
        if (!succeeded(removed) && removed.error?.code !== 'stop-profile') {
          const held = await installedBundle(service);
          if (held?.version === manifest.version && held.enabled !== false && !held.error) {
            return job('fallback_manual', { toVersion: version, localTgzPath, copyHint: localTgzPath,
              fault: makeFault('update', 'update_remove_failed'),
              message: `无法替换旧版，已保留旧版：${diagnostic(removed)}。${MANUAL}` });
          }
          return unrecovered(version, localTgzPath, removed, null, '旧版移除失败');
        }
      }
      installed = await settled(() => service.installBundle(localTgzPath, wanted(version)));
      if (succeeded(installed)) return done(installed, version, localTgzPath);
      // A failed enable keeps the new dependency on disk while a failed package step restores the old one,
      // so only the host's own listing says which version the profile holds now.
      const held = (await installedBundle(service))?.version;
      if (held === manifest.version) return job('fallback_manual', { toVersion: version, localTgzPath, copyHint: localTgzPath,
        fault: makeFault('update', 'update_install_failed'),
        message: `宿主安装新版失败，旧版未受影响：${diagnostic(installed)}。${MANUAL}` });
      if (previousSpec && held === version && hmr && succeeded(removed)) {
        const discarded = await settled(() => service.removeBundle(PLUGIN_NAME));
        if (!succeeded(discarded)) return unrecovered(version, localTgzPath, installed, discarded);
      }
      const restoreAllowed = previousSpec && (held !== version || !hmr || succeeded(removed));
      restored = restoreAllowed ? await settled(() => service.installBundle(previousSpec, wanted(manifest.version))) : null;
      if (succeeded(restored)) return job('fallback_manual', { toVersion: version, localTgzPath, copyHint: localTgzPath,
        fault: makeFault('update', 'update_install_failed'),
        message: `宿主安装新版失败，已恢复旧版：${diagnostic(installed)}。${MANUAL}` });
      return unrecovered(version, localTgzPath, installed, restored);
    } finally {
      // An answer of `applied` means the host swapped this copy out, or loaded another in its place;
      // otherwise this copy keeps running and must not stay closed for school work.
      const swapped = [removed, installed, restored].some(result => result?.application === 'applied');
      if (resume && !swapped) await settled(resume);
    }
  }
  /**
   * The host's answer to `beforeReplace`: `{ resume }`, `{ error }` when it refuses, or `{ timedOut }`
   * when it has not answered within `timeouts.prepare`. The deadline is dropped as soon as the hook
   * answers. A late answer no longer replaces anything, but its resume function is still called, so a
   * copy that waited on the hook is not left closed.
   */
  function prepare() {
    return new Promise(resolve => {
      let hook;
      try { hook = beforeReplace(); } catch (error) { resolve({ error }); return; }
      const answer = Promise.resolve(hook).then(resume => ({ resume }), error => ({ error }));
      const timer = setTimeout(() => {
        resolve({ timedOut: true });
        answer.then(late => { if (typeof late.resume === 'function') settled(late.resume); });
      }, limits.prepare);
      answer.then(result => { clearTimeout(timer); resolve(result); });
    });
  }
  const succeeded = result => result?.application === 'applied' || result?.application === 'restart-required';
  /** A host rejection, returned or thrown, in the shape the host uses for a failed operation; its code is kept. */
  async function settled(run) {
    try {
      const result = await run();
      return result ?? { application: 'failed', error: { diagnostic: '宿主没有返回结果' } };
    } catch (error) {
      return { application: 'failed', error: { diagnostic: messageOf(error), ...(typeof error?.code === 'string' ? { code: error.code } : {}) } };
    }
  }
  function done(installed, version, path) {
    const restartRequired = installed.application === 'restart-required';
    return job(restartRequired ? 'restart_required' : 'updated_hot', { toVersion: version, localTgzPath: path, restartRequired,
      message: restartRequired ? '新版已安装，请重启 DSH 生效' : '已更新到最新版本' });
  }
  /** The running copy is gone and could not be brought back: say so plainly and leave the package for a manual install. */
  function unrecovered(version, path, failed, restore, outcome = '旧版未能恢复') {
    const detail = restore ? `；恢复旧版也失败（${diagnostic(restore)}）` : '';
    return job('fallback_manual', { toVersion: version, localTgzPath: path, copyHint: path,
      fault: makeFault('update', 'update_unrecovered'),
      message: `${outcome}（${diagnostic(failed)}）${detail}，插件当前不可用。${MANUAL}` });
  }
  function diagnostic(result) { return clean(result?.error?.diagnostic ?? result?.error?.code ?? result?.packageResult?.output ?? '未知原因'); }

  /** Whether the host applies plugin changes without a restart. */
  function hasHmr() { try { return Boolean(ctx?.get?.('hmr')); } catch { return false; } }

  /** The profile's saved dependency spec for this plugin, read from disk without asking the host. */
  function installSource() {
    try {
      const spec = JSON.parse(readFileSync(join(ctx?.profileContext?.dir ?? '', 'package.json'), 'utf8'))?.dependencies?.[PLUGIN_NAME];
      return typeof spec === 'string' ? spec : null;
    } catch { return null; }
  }

  /** Self-update needs the host manager's three operations; recovery after a failed install is best effort. */
  function capability() {
    if (!host()) return { canSelfUpdate: false, selfUpdateReason: '当前宿主未提供插件管理器，无法自动替换' };
    return { canSelfUpdate: true, selfUpdateReason: null };
  }

  /**
   * Settle a job a replaced copy left as `replacing` once the running version is the one it installed:
   * the new copy reads what the old one last wrote to disk, and closes the job as applied live.
   */
  function reconcile() {
    if (state.job?.state !== 'replacing') return;
    const job = readJob() ?? state.job;
    if (job.state !== 'replacing') { state.job = job; return; }
    if (job.toVersion !== manifest.version) return;
    state.job = { ...job, state: 'updated_hot', restartRequired: false, message: '已更新至最新版', updatedAt: now() };
    writeJob(state.job);
  }
  /** Drop what earlier runs left behind; the running, pending and fallback packages stay. */
  sweep(kept([]));

  function info(data = {}) {
    if (data == null || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length) throw new CampusInputError('插件信息参数无效');
    reconcile();
    const job = state.job;
    const obsolete = job?.toVersion && (compareVersions(job.toVersion, manifest.version) < 0
      || (job.toVersion === manifest.version && job.state !== 'updated_hot'));
    // A manual fallback to a Beta package is not shown once Beta is off, so nothing points at that package.
    const offChannel = job?.state === 'fallback_manual' && !state.beta && typeof job.toVersion === 'string' && prereleaseOf(job.toVersion);
    return { name: PLUGIN_NAME, version: manifest.version, repositoryUrl: REPOSITORY_URL, releasesUrl: RELEASES_URL,
      installSource: installSource(), ...capability(), betaEnabled: state.beta, latestCheck: state.check,
      updateJob: obsolete || offChannel ? null : job };
  }
  return { info, setBeta, checkUpdate, applyUpdate };
}
