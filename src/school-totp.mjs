import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { disposeResponse, responseLocation, responseStatus } from './school-read.mjs';
import { CAS_HOST, CAS_LOGIN_PATH, exactLoginUrl, officialHost, parseUrl } from './school-url.mjs';

/**
 * RFC 6238 TOTP codec, Google Authenticator `otpauth://` and
 * `otpauth-migration://` import/export helpers, and native USTC CAS HTTP API
 * authentication + OTP second-factor submission.
 *
 * Uses Node's built-in `node:crypto` exclusively with zero third-party
 * dependencies. Error messages never echo back secrets or raw URIs.
 */

export const CAS_LOGIN_ORIGIN = `https://${CAS_HOST}`;
export const CAS_LOGIN_EXACT_URL = `${CAS_LOGIN_ORIGIN}${CAS_LOGIN_PATH}`;
export const CAS_OTP_ENROLL_URL = `${CAS_LOGIN_ORIGIN}/gate/cas-success/safe-center/login-otp`;
export const CAS_OTP_VERIFY_URL = `${CAS_LOGIN_ORIGIN}/cas/api/protected/otpAuthn/verifyToken`;
export const CAS_OTP_GENERATE_PATH_RE = /\/(?:otpAuthn|otp)\/generateSecret$/i;
export const CAS_RISK_FP_URL = 'https://analytics.ustc.edu.cn/fp';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const ALLOWED_ALGORITHMS = new Set(['SHA1', 'SHA256', 'SHA512', 'MD5']);
const ALLOWED_DIGITS = new Set([6, 8]);
const MAX_IMPORT_CHARS = 16 * 1024;
const MAX_MIGRATION_BYTES = 64 * 1024;
const MAX_LABEL_CHARS = 64;
const MAX_REDIRECT_HOPS = 8;

const PROTO_ALGO_DECODE = { 0: 'SHA1', 1: 'SHA1', 2: 'SHA256', 3: 'SHA512', 4: 'MD5' };
const PROTO_ALGO_ENCODE = { SHA1: 1, SHA256: 2, SHA512: 3, MD5: 4 };
const PROTO_DIGITS_DECODE = { 0: 6, 1: 6, 2: 8 };
const PROTO_DIGITS_ENCODE = { 6: 1, 8: 2 };

export class SchoolTotpError extends Error {
  constructor(message, code = 'invalid_totp') {
    super(message);
    this.name = 'SchoolTotpError';
    this.code = code;
  }
}

export function decodeBase32(raw) {
  if (typeof raw !== 'string') throw new SchoolTotpError('动态口令密钥格式无效', 'invalid_secret');
  const clean = raw.replace(/[\s._=-]+/g, '').toUpperCase();
  if (clean.length < 8 || clean.length > 256 || !/^[A-Z2-7]+$/.test(clean)) {
    throw new SchoolTotpError('动态口令密钥必须为有效的 Base32 字符串', 'invalid_secret');
  }
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    value = (value << 5) | BASE32_ALPHABET.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  if (out.length < 5 || out.length > 128) {
    throw new SchoolTotpError('动态口令密钥长度不在有效范围内', 'invalid_secret');
  }
  return Buffer.from(out);
}

export function encodeBase32(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buf.length < 5 || buf.length > 128) {
    throw new SchoolTotpError('动态口令密钥长度不在有效范围内', 'invalid_secret');
  }
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 0x1f];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 0x1f];
  }
  return out;
}

export function normalizeBase32Secret(raw) {
  if (typeof raw !== 'string' || CONTROL_RE.test(raw)) {
    throw new SchoolTotpError('动态口令密钥格式无效', 'invalid_secret');
  }
  const clean = raw.replace(/[\s._=-]+/g, '').toUpperCase();
  decodeBase32(clean);
  return clean;
}

function sanitizeLabel(raw, fallback = '') {
  if (raw == null) return fallback;
  if (typeof raw !== 'string') throw new SchoolTotpError('动态口令标签格式无效', 'invalid_totp');
  const trimmed = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return (trimmed || fallback).slice(0, MAX_LABEL_CHARS);
}

export function validateTotpConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SchoolTotpError('动态口令配置格式无效', 'invalid_totp');
  }
  const secret = normalizeBase32Secret(raw.secret);
  const algoRaw = raw.algorithm == null ? 'SHA1' : String(raw.algorithm).trim().toUpperCase().replace(/^SHA-/, 'SHA');
  if (!ALLOWED_ALGORITHMS.has(algoRaw)) {
    throw new SchoolTotpError('不支持的动态口令哈希算法', 'unsupported_algorithm');
  }
  const digits = raw.digits == null ? 6 : Number(raw.digits);
  if (!Number.isInteger(digits) || !ALLOWED_DIGITS.has(digits)) {
    throw new SchoolTotpError('动态口令位数仅支持 6 位或 8 位', 'unsupported_digits');
  }
  const period = raw.period == null ? 30 : Number(raw.period);
  if (!Number.isInteger(period) || period < 1 || period > 300) {
    throw new SchoolTotpError('动态口令时间步长无效', 'unsupported_period');
  }
  const name = sanitizeLabel(raw.name, '');
  const issuer = sanitizeLabel(raw.issuer, 'USTC');
  return { secret, algorithm: algoRaw, digits, period, name, issuer };
}

function readVarint(buf, state) {
  let result = 0n;
  let shift = 0n;
  for (let i = 0; i < 10; i += 1) {
    if (state.pos >= buf.length) throw new SchoolTotpError('迁移链接数据不完整', 'invalid_migration');
    const byte = buf[state.pos];
    state.pos += 1;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return Number(result);
    shift += 7n;
  }
  throw new SchoolTotpError('迁移链接编码无效', 'invalid_migration');
}

function parseProtoFields(buf) {
  const state = { pos: 0 };
  const fields = [];
  while (state.pos < buf.length) {
    const tag = readVarint(buf, state);
    const fieldNum = tag >>> 3;
    const wireType = tag & 7;
    if (fieldNum === 0) throw new SchoolTotpError('迁移链接编码无效', 'invalid_migration');
    if (wireType === 0) {
      fields.push({ fieldNum, wireType, value: readVarint(buf, state) });
    } else if (wireType === 2) {
      const length = readVarint(buf, state);
      if (length < 0 || state.pos + length > buf.length) {
        throw new SchoolTotpError('迁移链接数据截断', 'invalid_migration');
      }
      const value = buf.subarray(state.pos, state.pos + length);
      state.pos += length;
      fields.push({ fieldNum, wireType, value });
    } else if (wireType === 1) {
      if (state.pos + 8 > buf.length) throw new SchoolTotpError('迁移链接数据截断', 'invalid_migration');
      state.pos += 8;
    } else if (wireType === 5) {
      if (state.pos + 4 > buf.length) throw new SchoolTotpError('迁移链接数据截断', 'invalid_migration');
      state.pos += 4;
    } else {
      throw new SchoolTotpError('迁移链接包含无法解析的字段类型', 'invalid_migration');
    }
  }
  return fields;
}

function encodeVarint(num) {
  let n = BigInt(num);
  if (n < 0n) throw new SchoolTotpError('迁移编码整数无效', 'invalid_migration');
  const bytes = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (n > 0n);
  return Buffer.from(bytes);
}

function protoVarintField(fieldNum, value) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(value)]);
}

function protoBytesField(fieldNum, bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, 'utf8');
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
}

function parseImportUrl(raw, invalidMsg, parseMsg, code) {
  if (typeof raw !== 'string') throw new SchoolTotpError(invalidMsg, code);
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_IMPORT_CHARS || CONTROL_RE.test(trimmed)) {
    throw new SchoolTotpError(invalidMsg, code);
  }
  try { return new URL(trimmed); } catch {
    throw new SchoolTotpError(parseMsg, code);
  }
}

export function parseOtpMigrationUri(raw) {
  const url = parseImportUrl(raw, '迁移链接格式无效', '无法解析 otpauth-migration:// 链接', 'invalid_migration');
  if (url.protocol !== 'otpauth-migration:' || url.hostname.toLowerCase() !== 'offline') {
    throw new SchoolTotpError('仅支持 otpauth-migration://offline 导出链接', 'invalid_migration');
  }
  const dataRaw = url.searchParams.get('data');
  if (!dataRaw) throw new SchoolTotpError('迁移链接缺少 data 参数', 'invalid_migration');
  const b64 = dataRaw.replace(/\s+/g, '+');
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(b64)) {
    throw new SchoolTotpError('迁移链接 data 参数不是有效的 Base64 编码', 'invalid_migration');
  }
  const payload = Buffer.from(b64.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (payload.length === 0 || payload.length > MAX_MIGRATION_BYTES) {
    throw new SchoolTotpError('迁移链接载荷大小无效', 'invalid_migration');
  }

  const topFields = parseProtoFields(payload);
  const rawEntries = topFields.filter((f) => f.fieldNum === 1 && f.wireType === 2).map((f) => f.value);
  if (rawEntries.length === 0) {
    throw new SchoolTotpError('迁移链接中未找到动态口令记录', 'invalid_migration');
  }
  if (rawEntries.length > 1) {
    throw new SchoolTotpError(`迁移链接包含 ${rawEntries.length} 条动态口令，仅支持仅含一条记录的导出链接`, 'multiple_entries');
  }

  const entryFields = parseProtoFields(rawEntries[0]);
  let secretBytes = null;
  let name = '';
  let issuer = '';
  let algorithm = 'SHA1';
  let digits = 6;
  let otpType = 2;

  for (const field of entryFields) {
    if (field.fieldNum === 1 && field.wireType === 2) {
      secretBytes = field.value;
    } else if (field.fieldNum === 2 && field.wireType === 2) {
      name = field.value.toString('utf8');
    } else if (field.fieldNum === 3 && field.wireType === 2) {
      issuer = field.value.toString('utf8');
    } else if (field.fieldNum === 4 && field.wireType === 0) {
      const mapped = PROTO_ALGO_DECODE[field.value];
      if (!mapped) throw new SchoolTotpError('迁移链接包含不支持的哈希算法', 'unsupported_algorithm');
      algorithm = mapped;
    } else if (field.fieldNum === 5 && field.wireType === 0) {
      const mapped = PROTO_DIGITS_DECODE[field.value];
      if (!mapped) throw new SchoolTotpError('迁移链接包含不支持的口令位数', 'unsupported_digits');
      digits = mapped;
    } else if (field.fieldNum === 6 && field.wireType === 0) {
      otpType = field.value;
    }
  }

  if (otpType === 1) {
    throw new SchoolTotpError('暂不支持基于计数器的 HOTP，请导入基于时间的 TOTP 动态口令', 'unsupported_type');
  }
  if (otpType !== 0 && otpType !== 2) {
    throw new SchoolTotpError('迁移链接包含不支持的动态口令类型', 'unsupported_type');
  }
  if (!secretBytes || secretBytes.length === 0) {
    throw new SchoolTotpError('迁移链接缺少动态口令密钥', 'invalid_secret');
  }

  return validateTotpConfig({
    secret: encodeBase32(secretBytes),
    algorithm,
    digits,
    period: 30,
    name,
    issuer: issuer || 'USTC'
  });
}

export function encodeOtpMigrationUri(rawConfig, { batchId } = {}) {
  const config = validateTotpConfig(rawConfig);
  const secretBytes = decodeBase32(config.secret);
  const entryParts = [
    protoBytesField(1, secretBytes),
    protoBytesField(2, config.name || 'USTC'),
    protoBytesField(3, config.issuer || 'USTC'),
    protoVarintField(4, PROTO_ALGO_ENCODE[config.algorithm] ?? 1),
    protoVarintField(5, PROTO_DIGITS_ENCODE[config.digits] ?? 1),
    protoVarintField(6, 2)
  ];
  const entryBytes = Buffer.concat(entryParts);
  const id = Number.isInteger(batchId) && batchId > 0
    ? batchId
    : ((randomBytes(4).readUInt32BE(0) & 0x7fffffff) || 1);
  const payload = Buffer.concat([
    protoBytesField(1, entryBytes),
    protoVarintField(2, 1),
    protoVarintField(3, 1),
    protoVarintField(4, 0),
    protoVarintField(5, id)
  ]);
  return `otpauth-migration://offline?data=${encodeURIComponent(payload.toString('base64'))}`;
}

export function parseOtpAuthUri(raw) {
  const url = parseImportUrl(raw, 'otpauth:// 链接格式无效', '无法解析 otpauth:// 链接', 'invalid_uri');
  if (url.protocol !== 'otpauth:') {
    throw new SchoolTotpError('链接协议必须为 otpauth://', 'invalid_uri');
  }
  const kind = url.hostname.toLowerCase();
  if (kind === 'hotp') {
    throw new SchoolTotpError('暂不支持基于计数器的 HOTP，请导入基于时间的 TOTP 动态口令', 'unsupported_type');
  }
  if (kind !== 'totp') {
    throw new SchoolTotpError('仅支持 otpauth://totp/ 格式的动态口令链接', 'unsupported_type');
  }
  const secret = url.searchParams.get('secret');
  if (!secret) throw new SchoolTotpError('otpauth:// 链接缺少 secret 参数', 'invalid_secret');

  let label = '';
  try { label = decodeURIComponent(url.pathname.replace(/^\/+/, '')); } catch {
    label = url.pathname.replace(/^\/+/, '');
  }
  let labelIssuer = '';
  let labelName = label;
  const colon = label.indexOf(':');
  if (colon >= 0) {
    labelIssuer = label.slice(0, colon).trim();
    labelName = label.slice(colon + 1).trim();
  }
  const issuer = url.searchParams.get('issuer') || labelIssuer || 'USTC';
  const algorithm = url.searchParams.get('algorithm') || 'SHA1';
  const digitsParam = url.searchParams.get('digits');
  const periodParam = url.searchParams.get('period');
  return validateTotpConfig({
    secret,
    algorithm,
    digits: digitsParam == null || digitsParam === '' ? 6 : Number(digitsParam),
    period: periodParam == null || periodParam === '' ? 30 : Number(periodParam),
    name: labelName,
    issuer
  });
}

export function parseOtpImport(rawInput) {
  if (typeof rawInput !== 'string') {
    throw new SchoolTotpError('请输入动态口令链接或 Base32 密钥', 'invalid_totp');
  }
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.length > MAX_IMPORT_CHARS) {
    throw new SchoolTotpError('请输入有效的动态口令链接或 Base32 密钥', 'invalid_totp');
  }
  if (/^otpauth-migration:\/\//i.test(trimmed)) return parseOtpMigrationUri(trimmed);
  if (/^otpauth:\/\//i.test(trimmed)) return parseOtpAuthUri(trimmed);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    throw new SchoolTotpError('仅支持 otpauth://、otpauth-migration:// 或直接输入 Base32 密钥', 'invalid_uri');
  }
  return validateTotpConfig({ secret: trimmed });
}

export function generateTotp(rawConfig, timeMs = Date.now()) {
  const config = validateTotpConfig(rawConfig);
  const counter = BigInt(Math.floor(timeMs / 1000 / config.period));
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(counter);
  const key = decodeBase32(config.secret);
  const hmac = createHmac(config.algorithm.toLowerCase(), key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code = ((hmac[offset] & 0x7f) << 24)
    | ((hmac[offset + 1] & 0xff) << 16)
    | ((hmac[offset + 2] & 0xff) << 8)
    | (hmac[offset + 3] & 0xff);
  return String(code % (10 ** config.digits)).padStart(config.digits, '0');
}

export function parseGenerateSecretPayload(json) {
  if (!json || typeof json !== 'object' || !json.data || typeof json.data !== 'object') {
    return null;
  }
  if (json.code != null && Number(json.code) !== 200) {
    return null;
  }
  const { data } = json;
  if (typeof data.secret !== 'string' || !data.secret.trim()) return null;
  try {
    const config = validateTotpConfig({
      secret: data.secret,
      algorithm: data.algo || 'SHA1',
      digits: data.digits == null ? 6 : Number(data.digits),
      period: data.period == null ? 30 : Number(data.period),
      name: typeof data.userId === 'string' ? data.userId : '',
      issuer: typeof data.name === 'string' && data.name.trim() ? data.name : 'USTC'
    });
    return {
      ...config,
      userId: typeof data.userId === 'string' ? data.userId.trim() : '',
      objectId: typeof data.objectId === 'string' ? data.objectId.trim() : ''
    };
  } catch {
    return null;
  }
}

export function aesEncryptEcb(base64Key, plaintext) {
  const key = Buffer.from(String(base64Key), 'base64');
  const algo = key.length === 16 ? 'aes-128-ecb'
    : key.length === 24 ? 'aes-192-ecb'
    : key.length === 32 ? 'aes-256-ecb'
    : null;
  if (!algo) throw new SchoolTotpError('CAS 加密密钥长度无效', 'invalid_crypto');
  const cipher = createCipheriv(algo, key, null);
  cipher.setAutoPadding(true);
  return Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]).toString('base64');
}

export function makeCasCsrfHeaders(bytes = randomBytes(32)) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let key = '';
  for (let i = 0; i < 32; i += 1) {
    key += alphabet[bytes[i] % alphabet.length];
  }
  const b64 = Buffer.from(key, 'utf8').toString('base64');
  const half = Math.floor(b64.length / 2);
  const combined = b64.slice(0, half) + b64 + b64.slice(half);
  const value = createHash('md5').update(combined).digest('hex');
  return { 'Csrf-Key': key, 'Csrf-Value': value };
}

function decodeHtmlEntities(text) {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

export function extractCasElement(html, id) {
  if (typeof html !== 'string' || !html) return '';
  const match = html.match(new RegExp(`<[^>]+\\bid=["']${id}["'][^>]*>([\\s\\S]*?)</`, 'i'));
  return match ? decodeHtmlEntities(match[1].trim()) : '';
}

function resolveOfficialUrl(location, base, allowedOrigins) {
  let next;
  try { next = parseUrl(base ? new URL(location, base).href : location); } catch { return null; }
  if (!next || !officialHost(next.hostname)) return null;
  if (allowedOrigins && !allowedOrigins.has(next.origin)) return null;
  return next;
}

async function readResponseText(res) {
  try { return typeof res.text === 'function' ? await res.text() : ''; }
  catch { return ''; }
  finally { await disposeResponse(res); }
}

async function followOfficialRedirects(request, startUrl, { timeoutMs, allowedOrigins = null } = {}) {
  let current = resolveOfficialUrl(startUrl, null, allowedOrigins);
  if (!current) return { kind: 'origin' };

  for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop += 1) {
    let res;
    try {
      res = await request.get(current.href, {
        maxRedirects: 0,
        failOnStatusCode: false,
        timeout: timeoutMs
      });
    } catch {
      return { kind: 'network' };
    }
    const status = responseStatus(res);
    if (status >= 300 && status < 400) {
      const loc = responseLocation(res);
      await disposeResponse(res);
      if (!loc) return { kind: 'unsupported', url: current };
      const next = resolveOfficialUrl(loc, current, allowedOrigins);
      if (!next) return { kind: 'origin' };
      current = next;
      continue;
    }
    const body = await readResponseText(res);
    return { kind: 'response', status, url: current, body };
  }
  return { kind: 'unsupported', url: current };
}

const RISK_HEX_KEYS = [
  'deviceSalt', 'rememberToken', 'fonts', 'deviceMemory',
  'hardwareConcurrency', 'cpuClass', 'fingerprint', 'canvasFingerprint'
];
const RISK_DEFAULTS = {
  timezone: '"Asia/Shanghai"',
  platform: '"Win32"',
  language: '"zh-CN"',
  screenResolution: '[1100,780]',
  webglFingerprint: '{"vendor":"Google Inc.","renderer":"Google SwiftShader"}',
  maxTouchPoints: '0',
  colorDepth: '24',
  pixelRatio: '1',
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
};

export function createRiskDeviceProfile() {
  const profile = { version: 1 };
  for (const key of RISK_HEX_KEYS) profile[key] = randomBytes(32).toString('hex');
  return { ...profile, ...RISK_DEFAULTS };
}

export function normalizeRiskDeviceProfile(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const profile = { version: 1 };
  for (const key of RISK_HEX_KEYS) {
    if (typeof raw[key] !== 'string' || !/^[0-9a-f]{64}$/.test(raw[key])) return null;
    profile[key] = raw[key];
  }
  for (const [key, fallback] of Object.entries(RISK_DEFAULTS)) {
    profile[key] = typeof raw[key] === 'string' ? raw[key] : fallback;
  }
  return profile;
}

async function fetchRiskFingerprintToken(request, deviceProfile, referer, timeoutMs) {
  const profile = normalizeRiskDeviceProfile(deviceProfile);
  if (!profile || !request || typeof request.post !== 'function') return '';
  const sha256 = (value) => createHash('sha256').update(value).digest('hex');
  const payload = {
    fonts: profile.fonts,
    deviceMemory: profile.deviceMemory,
    hardwareConcurrency: profile.hardwareConcurrency,
    localgroupId: '',
    timezone: profile.timezone,
    cpuClass: profile.cpuClass,
    platform: profile.platform,
    language: profile.language,
    screenResolution: profile.screenResolution,
    fingerprint: profile.fingerprint,
    cookieValue: sha256(profile.deviceSalt),
    rememberToken: sha256(profile.rememberToken),
    noticeAck: '0',
    canvasFingerprint: profile.canvasFingerprint,
    webglFingerprint: profile.webglFingerprint,
    maxTouchPoints: profile.maxTouchPoints,
    colorDepth: profile.colorDepth,
    pixelRatio: profile.pixelRatio,
    userAgent: profile.userAgent,
    platformAuthenticator: 'nonsupport'
  };
  let res;
  try {
    res = await request.post(CAS_RISK_FP_URL, {
      data: payload,
      headers: {
        'Content-Type': 'application/json',
        Origin: CAS_LOGIN_ORIGIN,
        Referer: referer,
        'User-Agent': profile.userAgent
      },
      failOnStatusCode: false,
      timeout: Math.min(timeoutMs, 5_000)
    });
  } catch {
    return '';
  }
  if (responseStatus(res) !== 200) {
    await disposeResponse(res);
    return '';
  }
  const text = await readResponseText(res);
  try {
    const parsed = text ? JSON.parse(text) : null;
    return typeof parsed?.responsetoken === 'string' ? parsed.responsetoken : '';
  } catch {
    return '';
  }
}

/**
 * Complete USTC CAS second-factor authentication using TOTP through the
 * official `verifyToken` and `otpLogin` endpoints.  Single attempt only;
 * failures return `mfa` so callers fall back to interactive verification.
 */
export async function completeCasOtpChallenge(request, {
  userObjectId,
  username,
  execution,
  totp,
  referer = CAS_LOGIN_EXACT_URL,
  trustDevice = true,
  timeoutMs = 20_000,
  now = Date.now,
  allowedOrigins = null
}) {
  if (!request || typeof request.post !== 'function') return { kind: 'unsupported' };
  if (!userObjectId || !username || !execution || !totp?.secret) return { kind: 'mfa' };

  let token;
  try {
    token = generateTotp(totp, now());
  } catch {
    return { kind: 'mfa' };
  }

  let verifyRes;
  try {
    verifyRes = await request.post(CAS_OTP_VERIFY_URL, {
      data: { userObjectId, token },
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/plain, */*',
        Referer: referer,
        'sid-language': 'zh_CN',
        ...makeCasCsrfHeaders()
      },
      failOnStatusCode: false,
      timeout: timeoutMs
    });
  } catch {
    return { kind: 'network' };
  }

  const verifyStatus = responseStatus(verifyRes);
  const verifyText = await readResponseText(verifyRes);
  let verifyJson = null;
  try { verifyJson = verifyText ? JSON.parse(verifyText) : null; } catch { verifyJson = null; }

  if (verifyStatus !== 200 || verifyJson?.code !== 200 || verifyJson?.data?.result !== true) {
    return { kind: 'mfa' };
  }
  const sessionCode = verifyJson.data.sessionCode;
  if (typeof sessionCode !== 'string' || !sessionCode) return { kind: 'mfa' };

  let otpRes;
  try {
    otpRes = await request.post(CAS_LOGIN_EXACT_URL, {
      form: {
        type: 'otpLogin',
        _eventId: 'submit',
        geolocation: '',
        execution,
        captcha_code: '',
        username,
        password: `${token},${sessionCode}`,
        trustDevice: trustDevice ? 'true' : 'false'
      },
      headers: {
        Origin: CAS_LOGIN_ORIGIN,
        Referer: referer
      },
      maxRedirects: 0,
      failOnStatusCode: false,
      timeout: timeoutMs
    });
  } catch {
    return { kind: 'network' };
  }

  const otpStatus = responseStatus(otpRes);
  const location = responseLocation(otpRes);
  await disposeResponse(otpRes);

  if (otpStatus >= 300 && otpStatus < 400 && location) {
    const next = resolveOfficialUrl(location, CAS_LOGIN_EXACT_URL, allowedOrigins);
    return next ? { kind: 'redirect', location: next.href } : { kind: 'origin' };
  }
  return { kind: 'mfa' };
}

/**
 * Native HTTP API sign-in for USTC CAS (`UsernamePassword` + optional TOTP
 * `otpLogin`).  All requests execute on the caller's Playwright request context
 * so `SOURCEID_TGC` and target service session cookies land directly in the
 * isolated browser jar.
 *
 * Returns `{ kind: 'authenticated' | 'credentials' | 'mfa' | 'origin' | 'network' | 'unsupported', url? }`.
 * `'unsupported'` signals the caller to fall back cleanly to the browser DOM
 * form (for example when mock tests omit `request.post` or CAS markup changes).
 */
export async function authenticateCasByApi(request, entryUrl, credentials, totp, {
  timeoutMs = 20_000,
  now = Date.now,
  allowedOrigins = null,
  deviceProfile = null,
  trustDevice = true,
  isTargetUrl = () => false,
  badCredentialsRe = /密码错误|用户名或密码不正确|账号或密码(?:不|错误)|认证信息无效|Invalid\s+credentials|incorrect\s+(?:username|password)/i,
  mfaRe = /二次(?:身份)?验证|动态口令|动态密码|邮箱验证码|手机验证码|请输入验证码|验证码已发送|图形验证码|拖动.{0,6}滑块/i
} = {}) {
  if (!request || typeof request.get !== 'function' || typeof request.post !== 'function') {
    return { kind: 'unsupported' };
  }
  if (!credentials?.username || !credentials?.password) return { kind: 'unsupported' };

  const landed = await followOfficialRedirects(request, entryUrl, { timeoutMs, allowedOrigins });
  if (landed.kind !== 'response') return landed;
  if (isTargetUrl(landed.url)) return { kind: 'authenticated', url: landed.url };
  if (landed.status !== 200 || !exactLoginUrl(landed.url)) return { kind: 'unsupported', url: landed.url };

  const croypto = extractCasElement(landed.body, 'login-croypto');
  const execution1 = extractCasElement(landed.body, 'login-page-flowkey');
  if (!croypto || !execution1) return { kind: 'unsupported', url: landed.url };

  let encryptedPassword;
  let encryptedCaptcha;
  let encryptedRisk = null;
  const riskSwitch = extractCasElement(landed.body, 'riskSystemSwitch');
  const riskGroupId = extractCasElement(landed.body, 'riskSystemGroupId');
  const targetSystem = extractCasElement(landed.body, 'targetSystem');
  const siteId = extractCasElement(landed.body, 'siteId');
  const riskToken = riskSwitch === 'USTC' && deviceProfile
    ? await fetchRiskFingerprintToken(request, deviceProfile, landed.url.href, timeoutMs)
    : '';
  try {
    encryptedPassword = aesEncryptEcb(croypto, credentials.password);
    encryptedCaptcha = aesEncryptEcb(croypto, '{}');
    if (riskSwitch === 'USTC') {
      encryptedRisk = aesEncryptEcb(croypto, JSON.stringify({ token: riskToken, groupId: riskGroupId || '' }));
    }
  } catch {
    return { kind: 'unsupported', url: landed.url };
  }

  const form = {
    username: credentials.username,
    type: 'UsernamePassword',
    _eventId: 'submit',
    geolocation: '',
    execution: execution1,
    captcha_code: '',
    croypto,
    password: encryptedPassword,
    captcha_payload: encryptedCaptcha
  };
  if (riskSwitch === 'USTC') {
    form.risk_payload = encryptedRisk;
    form.targetSystem = targetSystem;
    form.siteId = siteId;
    form.riskEngine = 'true';
  }

  let loginRes;
  try {
    loginRes = await request.post(CAS_LOGIN_EXACT_URL, {
      form,
      headers: {
        Origin: CAS_LOGIN_ORIGIN,
        Referer: landed.url.href
      },
      maxRedirects: 0,
      failOnStatusCode: false,
      timeout: timeoutMs
    });
  } catch {
    return { kind: 'network' };
  }

  const loginStatus = responseStatus(loginRes);
  const loginLocation = responseLocation(loginRes);
  if (loginStatus >= 300 && loginStatus < 400 && loginLocation) {
    await disposeResponse(loginRes);
    const next = resolveOfficialUrl(loginLocation, CAS_LOGIN_EXACT_URL, allowedOrigins);
    if (!next) return { kind: 'origin' };
    const followed = await followOfficialRedirects(request, next.href, { timeoutMs, allowedOrigins });
    if (followed.kind === 'origin' || followed.kind === 'network') return followed;
    return { kind: 'authenticated', url: followed.url ?? next, otpUsed: false };
  }

  const body2 = await readResponseText(loginRes);

  if (loginStatus !== 200 && loginStatus !== 401) return { kind: 'unsupported', url: landed.url };

  const ssoSecond = extractCasElement(body2, 'sso-second');
  if (ssoSecond === 'true') {
    if (!totp?.secret) return { kind: 'mfa', url: landed.url, otpAttempted: false };
    const userObjectId = extractCasElement(body2, 'user-object-id');
    const secondUserId = extractCasElement(body2, 'second-auth-user-id') || credentials.username;
    const execution2 = extractCasElement(body2, 'login-page-flowkey');
    const otpResult = await completeCasOtpChallenge(request, {
      userObjectId,
      username: secondUserId,
      execution: execution2,
      totp,
      referer: landed.url.href,
      trustDevice,
      timeoutMs,
      now,
      allowedOrigins
    });
    if (otpResult.kind !== 'redirect') {
      return {
        kind: otpResult.kind === 'origin' || otpResult.kind === 'network' ? otpResult.kind : 'mfa',
        url: landed.url,
        otpAttempted: true
      };
    }
    const followed = await followOfficialRedirects(request, otpResult.location, { timeoutMs, allowedOrigins });
    if (followed.kind === 'origin' || followed.kind === 'network') return followed;
    return { kind: 'authenticated', url: followed.url ?? parseUrl(otpResult.location), otpUsed: true };
  }

  const errCode = extractCasElement(body2, 'login-error-code');
  const errMsg = extractCasElement(body2, 'login-error-msg');
  if (badCredentialsRe.test(errMsg) || badCredentialsRe.test(body2)
    || /^(?:1320001|1320002|1320003|1320004|1320005|1320006|1020001|1020002|1020003)$/i.test(errCode)) {
    return { kind: 'credentials', url: landed.url };
  }
  if (mfaRe.test(errMsg) || mfaRe.test(body2)) return { kind: 'mfa', url: landed.url, otpAttempted: false };
  if (loginStatus === 401) return { kind: 'credentials', url: landed.url };
  return { kind: 'unsupported', url: landed.url };
}

const TEST_DEVICE_PRESETS = [
  {
    timezone: '"America/New_York"',
    platform: '"MacIntel"',
    language: '"en-US"',
    vendor: 'Apple Inc.',
    rendererPrefix: 'Apple GPU',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15'
  },
  {
    timezone: '"Europe/London"',
    platform: '"Linux x86_64"',
    language: '"en-GB"',
    vendor: 'Mesa',
    rendererPrefix: 'llvmpipe',
    userAgent: 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0'
  }
];

export function createUntrustedTestDeviceProfile(variant = 0) {
  const preset = TEST_DEVICE_PRESETS[Math.abs(variant) % TEST_DEVICE_PRESETS.length];
  const tag = randomBytes(4).toString('hex');
  const w = 960 + (randomBytes(1)[0] % 480);
  const h = 640 + (randomBytes(1)[0] % 320);
  return {
    ...createRiskDeviceProfile(),
    timezone: preset.timezone,
    platform: preset.platform,
    language: preset.language,
    screenResolution: `[${w},${h}]`,
    webglFingerprint: JSON.stringify({ vendor: preset.vendor, renderer: `${preset.rendererPrefix} ${tag}` }),
    userAgent: preset.userAgent
  };
}

export function createEphemeralHttpRequest(userAgent, fetchImpl = fetch) {
  const cookies = new Map();
  const storeCookies = (urlStr, setCookies) => {
    const url = new URL(urlStr);
    for (const raw of setCookies) {
      const parts = String(raw).split(';').map((s) => s.trim());
      const eq = parts[0].indexOf('=');
      if (eq < 0) continue;
      const name = parts[0].slice(0, eq).trim();
      const value = parts[0].slice(eq + 1).trim();
      let domain = url.hostname.toLowerCase();
      let path = '/';
      let maxAge = null;
      for (const attr of parts.slice(1)) {
        const [k, ...rest] = attr.split('=');
        const kl = k.trim().toLowerCase();
        const v = rest.join('=').trim();
        if (kl === 'domain' && v) domain = v.replace(/^\./, '').toLowerCase();
        else if (kl === 'path' && v) path = v;
        else if (kl === 'max-age') maxAge = Number(v);
      }
      const key = `${domain}|${path}|${name}`;
      if (maxAge === 0 || value === 'deleteMe') cookies.delete(key);
      else cookies.set(key, { name, value, domain, path });
    }
  };
  const cookieHeaderFor = (urlStr) => {
    const url = new URL(urlStr);
    const host = url.hostname.toLowerCase();
    return [...cookies.values()]
      .filter((c) => (host === c.domain || host.endsWith(`.${c.domain}`)) && url.pathname.startsWith(c.path))
      .map((c) => `${c.name}=${c.value}`)
      .join('; ');
  };
  const send = async (method, url, opts = {}) => {
    const headers = new Headers(opts.headers || {});
    if (userAgent && !headers.has('User-Agent')) headers.set('User-Agent', userAgent);
    const ck = cookieHeaderFor(url);
    if (ck) headers.set('Cookie', ck);
    let body;
    if (opts.form) {
      if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/x-www-form-urlencoded');
      body = new URLSearchParams(opts.form).toString();
    } else if (opts.data !== undefined) {
      if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
      body = JSON.stringify(opts.data);
    }
    const signal = Number.isFinite(opts.timeout) && opts.timeout > 0 && typeof AbortSignal?.timeout === 'function'
      ? AbortSignal.timeout(opts.timeout)
      : undefined;
    const res = await fetchImpl(url, { method, headers, body, redirect: 'manual', signal });
    const setCookies = typeof res.headers?.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    storeCookies(url, setCookies);
    const headerObj = Object.fromEntries(res.headers.entries());
    return {
      status: () => res.status,
      headers: () => headerObj,
      text: () => res.text(),
      dispose: async () => {}
    };
  };
  return {
    get: (url, opts) => send('GET', url, opts),
    post: (url, opts) => send('POST', url, opts)
  };
}

/**
 * Isolated end-to-end verification of saved credentials + TOTP against USTC CAS.
 * Uses ephemeral in-memory cookie jars and unseen randomized device profiles with
 * `trustDevice: false`, so it never modifies browser cookies, `school-device.json`,
 * or server-side trusted devices.
 */
const TEST_FAILURE_MESSAGES = {
  credentials: '学校未接受当前已保存的学号或密码，未能进入二次验证步骤，请核对已保存凭据。',
  network: '无法连接统一身份认证服务器，请检查网络后重试。',
  origin: '登录跳转到了非官方站点，已中止测试。',
  unsupported: '统一身份认证返回了无法识别的响应，未能完成动态口令测试。'
};

export async function testCasTotp(credentials, totp, {
  entryUrl = 'https://jw.ustc.edu.cn/ucas-sso/login',
  timeoutMs = 20_000,
  now = Date.now,
  requestFactory = (ua) => createEphemeralHttpRequest(ua),
  isTargetUrl = (u) => u.hostname === 'jw.ustc.edu.cn' && u.pathname !== '/login' && u.pathname !== '/ucas-sso/login'
} = {}) {
  for (let variant = 0; variant < 2; variant += 1) {
    const profile = createUntrustedTestDeviceProfile(variant);
    const request = requestFactory(profile.userAgent, variant, profile);
    const res = await authenticateCasByApi(request, entryUrl, credentials, totp, {
      timeoutMs,
      now,
      deviceProfile: profile,
      trustDevice: false,
      isTargetUrl
    });
    if (res.kind === 'authenticated') {
      if (res.otpUsed) {
        return {
          ok: true,
          triggered2fa: true,
          reason: 'verified_2fa',
          message: 'OTP 测试通过：已强制触发二次验证并通过动态口令完成认证（未信任本次临时设备）。'
        };
      }
      if (variant === 0) continue;
      return {
        ok: true,
        triggered2fa: false,
        reason: 'direct_no_2fa',
        message: '账号密码校验通过，但校方风控对两次临时新设备均未触发二次验证，本次未能走入动态口令校验步骤。'
      };
    }
    if (res.kind === 'mfa') {
      return {
        ok: false,
        triggered2fa: true,
        reason: res.otpAttempted ? 'otp' : 'mfa',
        message: res.otpAttempted
          ? '已触发二次验证，但动态口令校验未通过。请检查本机系统时间是否准确，或等待 30 秒进入下一周期后重试；若仍失败请重新获取或导入动态口令。'
          : '已触发非动态口令类型的二次验证或图形验证码，当前无法通过纯 API 验证动态口令。'
      };
    }
    const reason = res.kind in TEST_FAILURE_MESSAGES ? res.kind : 'unsupported';
    return { ok: false, triggered2fa: false, reason, message: TEST_FAILURE_MESSAGES[reason] };
  }
}
