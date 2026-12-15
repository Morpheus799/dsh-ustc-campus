import assert from 'node:assert/strict';
import { createDecipheriv, createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';
import { build } from 'esbuild';

import {
  CAS_LOGIN_EXACT_URL,
  CAS_OTP_ENROLL_URL,
  CAS_OTP_VERIFY_URL,
  CAS_RISK_FP_URL,
  SchoolTotpError,
  aesEncryptEcb,
  authenticateCasByApi,
  createRiskDeviceProfile,
  decodeBase32,
  encodeBase32,
  encodeOtpMigrationUri,
  generateTotp,
  makeCasCsrfHeaders,
  normalizeRiskDeviceProfile,
  parseGenerateSecretPayload,
  parseOtpImport,
  parseOtpMigrationUri,
  testCasTotp
} from '../src/school-totp.mjs';
import { createSchool, SCHOOL_DEVICE_FILE } from '../src/school.mjs';
import { createSchoolVault, SchoolVaultError } from '../src/school-vault.mjs';
import { createLinuxBackend } from '../src/school-vault-linux.mjs';
import { createMacBackend } from '../src/school-vault-macos.mjs';
import { createWindowsBackend } from '../src/school-vault-windows.mjs';
import { SCHOOL_SOURCE } from '../src/school-url.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

// RFC 6238 ASCII "12345678901234567890" -> Base32
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const TEST_KEY_B64 = Buffer.from('0123456789abcdef', 'utf8').toString('base64');
const FIXED_NOW = () => 59 * 1000;
const EXPECTED_OTP = generateTotp({ secret: RFC_SECRET }, FIXED_NOW());
const JW_SSO_URL = 'https://jw.ustc.edu.cn/ucas-sso/login';
const CAS_SERVICE_URL = `${CAS_LOGIN_EXACT_URL}?service=https%3A%2F%2Fjw.ustc.edu.cn%2Fucas-sso%2Flogin`;

const mockRes = (status, body = '', headers = {}, url = '') => ({
  status: () => status,
  url: () => url,
  headers: () => headers,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
});

const makeCasHtml1 = (riskGroupId = null) =>
  `<p id="login-croypto">${TEST_KEY_B64}</p><p id="login-page-flowkey">exec-1</p>`
  + (riskGroupId ? `<p id="riskSystemSwitch">USTC</p><p id="riskSystemGroupId">${riskGroupId}</p><p id="targetSystem">sso</p><p id="siteId">sourceId</p>` : '');

const makeCasHtml2 = (objId = 'obj-1') =>
  `<p id="sso-second">true</p><p id="user-object-id">${objId}</p><p id="second-auth-user-id">PB25000001</p><p id="login-page-flowkey">exec-2</p>`;

async function waitUntil(pred, attempts = 60, delayMs = 10) {
  for (let i = 0; i < attempts && !pred(); i += 1) {
    await new Promise((r) => setTimeout(r, delayMs));
  }
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-totp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeVault({ creds = null, totp = null } = {}) {
  const state = {
    creds: creds ? { username: creds.username, password: creds.password } : null,
    totp: creds && totp ? { ...totp } : null,
    saves: 0,
    totpSaves: 0,
    removes: 0,
    totpRemoves: 0
  };
  return {
    available: true,
    state,
    async read() { return state.creds ? { ...state.creds } : null; },
    async save(v) {
      state.saves += 1;
      state.creds = { username: v.username, password: v.password };
      state.totp = v.totp ? { ...v.totp } : null;
    },
    async remove() {
      state.removes += 1;
      const had = Boolean(state.creds);
      state.creds = null;
      state.totp = null;
      return had;
    },
    async exists() { return Boolean(state.creds); },
    async readTotp() { return state.creds && state.totp ? { ...state.totp } : null; },
    async saveTotp(v) {
      if (!state.creds) throw new SchoolVaultError('请先保存学校账号和密码，再绑定动态口令', 'account-required');
      state.totpSaves += 1;
      state.totp = { ...v };
    },
    async removeTotp() {
      state.totpRemoves += 1;
      const had = Boolean(state.creds && state.totp);
      state.totp = null;
      return had;
    },
    async existsTotp() { return Boolean(state.creds && state.totp); }
  };
}

function makeMultiEntryMigrationUri(count) {
  const secretBytes = decodeBase32('JBSWY3DPEHPK3PXP');
  const encodeVarint = (n) => {
    const out = [];
    let v = n;
    do {
      let b = v & 0x7f;
      v >>>= 7;
      if (v > 0) b |= 0x80;
      out.push(b);
    } while (v > 0);
    return Buffer.from(out);
  };
  const bytesField = (num, buf) => Buffer.concat([encodeVarint((num << 3) | 2), encodeVarint(buf.length), buf]);
  const varintField = (num, val) => Buffer.concat([encodeVarint((num << 3) | 0), encodeVarint(val)]);
  const entry = Buffer.concat([
    bytesField(1, secretBytes),
    bytesField(2, Buffer.from('PB000001')),
    bytesField(3, Buffer.from('USTC')),
    varintField(4, 1),
    varintField(5, 1),
    varintField(6, 2)
  ]);
  const parts = [];
  for (let i = 0; i < count; i += 1) parts.push(bytesField(1, entry));
  parts.push(varintField(2, 1), varintField(3, 1), varintField(4, 0), varintField(5, 42));
  return `otpauth-migration://offline?data=${encodeURIComponent(Buffer.concat(parts).toString('base64'))}`;
}

function makeHotpMigrationUri() {
  const secretBytes = decodeBase32('JBSWY3DPEHPK3PXP');
  const entry = Buffer.concat([
    Buffer.from([0x0a, secretBytes.length]), secretBytes,
    Buffer.from([0x12, 0x04, ...Buffer.from('user')]),
    Buffer.from([0x20, 0x01, 0x28, 0x01, 0x30, 0x01]) // type=1 (HOTP)
  ]);
  const payload = Buffer.concat([Buffer.from([0x0a, entry.length]), entry, Buffer.from([0x10, 0x01])]);
  return `otpauth-migration://offline?data=${encodeURIComponent(payload.toString('base64'))}`;
}

test('RFC 6238 TOTP test vectors and Base32 round-trip', () => {
  assert.equal(encodeBase32(decodeBase32('JBSWY3DPEHPK3PXP')), 'JBSWY3DPEHPK3PXP');
  assert.equal(generateTotp({ secret: RFC_SECRET }, 59 * 1000), '287082');
  assert.equal(generateTotp({ secret: RFC_SECRET }, 1111111109 * 1000), '081804');
  assert.equal(generateTotp({ secret: RFC_SECRET }, 1234567890 * 1000), '005924');
  assert.equal(generateTotp({ secret: RFC_SECRET, digits: 8 }, 59 * 1000), '94287082');
});

test('parseOtpImport supports otpauth://, single-entry migration, and raw secret; rejects multi-entry migration and HOTP', () => {
  // 1. otpauth://totp/
  const fromUri = parseOtpImport('otpauth://totp/USTC:PB25000001?secret=jbsw-y3dp-ehpk-3pxp&issuer=USTC&algorithm=SHA1&digits=6&period=30');
  assert.deepEqual(fromUri, {
    secret: 'JBSWY3DPEHPK3PXP',
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    name: 'PB25000001',
    issuer: 'USTC'
  });

  // 2. otpauth-migration:// round-trip (single entry)
  const exported = encodeOtpMigrationUri(fromUri, { batchId: 12345 });
  assert.ok(exported.startsWith('otpauth-migration://offline?data='));
  assert.deepEqual(parseOtpImport(exported), fromUri);
  assert.deepEqual(parseOtpMigrationUri(exported), fromUri);

  // 3. Direct Base32 secret
  const fromRaw = parseOtpImport('  jbsw y3dp ehpk 3pxp  ');
  assert.equal(fromRaw.secret, 'JBSWY3DPEHPK3PXP');
  assert.equal(fromRaw.algorithm, 'SHA1');
  assert.equal(fromRaw.digits, 6);
  assert.equal(fromRaw.period, 30);

  // 4. Reject multi-entry migration
  const twoEntries = makeMultiEntryMigrationUri(2);
  assert.throws(
    () => parseOtpImport(twoEntries),
    (err) => err instanceof SchoolTotpError && err.code === 'multiple_entries' && /2/.test(err.message)
  );

  // 5. Reject zero-entry migration
  assert.throws(
    () => parseOtpImport(makeMultiEntryMigrationUri(0)),
    (err) => err instanceof SchoolTotpError && err.code === 'invalid_migration'
  );

  // 6. Reject HOTP in both otpauth:// and otpauth-migration://
  assert.throws(
    () => parseOtpImport('otpauth://hotp/USTC:PB1?secret=JBSWY3DPEHPK3PXP&counter=1'),
    (err) => err instanceof SchoolTotpError && err.code === 'unsupported_type'
  );
  assert.throws(
    () => parseOtpImport(makeHotpMigrationUri()),
    (err) => err instanceof SchoolTotpError && err.code === 'unsupported_type'
  );

  // 7. Reject invalid scheme and bad Base32 without leaking input
  assert.throws(
    () => parseOtpImport('https://example.com/secret-must-not-leak'),
    (err) => err instanceof SchoolTotpError && !err.message.includes('secret-must-not-leak')
  );
  assert.throws(
    () => parseOtpImport('NOT!VALID!BASE32!SECRET'),
    (err) => err instanceof SchoolTotpError && !err.message.includes('NOT!VALID')
  );
});

test('AES-128-ECB, Csrf headers, and generateSecret payload parsing match CAS protocol', () => {
  const cipherText = aesEncryptEcb(TEST_KEY_B64, 'my-secret-password');
  const decipher = createDecipheriv('aes-128-ecb', Buffer.from(TEST_KEY_B64, 'base64'), null);
  const plain = Buffer.concat([decipher.update(Buffer.from(cipherText, 'base64')), decipher.final()]).toString('utf8');
  assert.equal(plain, 'my-secret-password');

  const csrf = makeCasCsrfHeaders(Buffer.alloc(32, 1));
  assert.equal(csrf['Csrf-Key'].length, 32);
  const b64 = Buffer.from(csrf['Csrf-Key'], 'utf8').toString('base64');
  const expected = createHash('md5').update(b64.slice(0, b64.length / 2) + b64 + b64.slice(b64.length / 2)).digest('hex');
  assert.equal(csrf['Csrf-Value'], expected);

  const parsed = parseGenerateSecretPayload({
    code: 200,
    message: 'OK',
    data: { objectId: '68a051dc91f8263a71b70866', userId: 'PB25000099', name: '测试同学', secret: 'JBSWY3DPEHPK3PXP', time: 1797242581627 }
  });
  assert.equal(parsed.secret, 'JBSWY3DPEHPK3PXP');
  assert.equal(parsed.name, 'PB25000099');
  assert.equal(parsed.issuer, '测试同学');
  assert.equal(parsed.algorithm, 'SHA1');
  assert.equal(parsed.digits, 6);
  assert.equal(parsed.period, 30);
  assert.equal(parseGenerateSecretPayload({ code: '200', data: { userId: 'PB1', secret: 'JBSWY3DPEHPK3PXP' } })?.secret, 'JBSWY3DPEHPK3PXP');
  assert.equal(parseGenerateSecretPayload({ code: 412, data: { userId: 'PB1', secret: 'JBSWY3DPEHPK3PXP' } }), null);
});

test('school-vault embeds TOTP inside the single per-account entry across Windows, macOS, and Linux backends', async (t) => {
  // 1. Windows backend
  const winStore = new Map();
  const winCalls = [];
  const winRun = async ({ args, input }) => {
    winCalls.push({ args, input });
    const req = JSON.parse(String(input));
    if (req.op === 'write') {
      winStore.set(req.target, { username: req.username, password: req.password });
      return { code: 0, stdout: Buffer.from('{"ok":true,"found":true}'), stderr: Buffer.alloc(0) };
    }
    if (req.op === 'exists') {
      return { code: 0, stdout: Buffer.from(JSON.stringify({ ok: true, found: winStore.has(req.target) })), stderr: Buffer.alloc(0) };
    }
    if (req.op === 'read') {
      const hit = winStore.get(req.target);
      return { code: 0, stdout: Buffer.from(JSON.stringify(hit ? { ok: true, found: true, ...hit } : { ok: true, found: false })), stderr: Buffer.alloc(0) };
    }
    if (req.op === 'delete') {
      const had = winStore.delete(req.target);
      return { code: 0, stdout: Buffer.from(JSON.stringify({ ok: true, found: had })), stderr: Buffer.alloc(0) };
    }
    return { code: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  };

  // 2. macOS backend
  const macStore = new Map();
  const macRun = async ({ input }) => {
    const line = String(input).trim();
    const key = /-s (\S+) -a (\S+)/.exec(line);
    const id = `${key[1]}|${key[2]}`;
    if (line.startsWith('add-generic-password')) {
      const hex = /-X ([0-9a-f]+)$/.exec(line)[1];
      macStore.set(id, Buffer.from(hex, 'hex'));
      return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    }
    if (line.startsWith('delete-generic-password')) {
      return { code: macStore.delete(id) ? 0 : 44, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    }
    if (line.startsWith('find-generic-password')) {
      const val = macStore.get(id);
      if (!val) return { code: 44, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      return { code: 0, stdout: line.endsWith(' -w') ? Buffer.from(`${val.toString('hex')}\n`) : Buffer.alloc(0), stderr: Buffer.alloc(0) };
    }
    return { code: 2, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  };

  // 3. Linux backend
  const linuxStore = new Map();
  const linuxRun = async ({ args, input }) => {
    const [action, ...rest] = args;
    const attrs = {};
    const pairs = rest.filter((a) => !a.startsWith('--'));
    for (let i = 0; i < pairs.length; i += 2) attrs[pairs[i]] = pairs[i + 1];
    const id = `${attrs.service}|${attrs.account}`;
    if (action === 'store') {
      linuxStore.set(id, Buffer.from(input));
      return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    }
    if (action === 'lookup') {
      const val = linuxStore.get(id);
      return val ? { code: 0, stdout: val, stderr: Buffer.alloc(0) } : { code: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    }
    if (action === 'clear') {
      return { code: linuxStore.delete(id) ? 0 : 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    }
    return { code: 2, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  };

  const cases = [
    { name: 'win32', store: winStore, vault: createSchoolVault(tempDir(t), { platform: 'win32', backends: { win32: () => createWindowsBackend({ run: winRun, available: true }) } }) },
    { name: 'darwin', store: macStore, vault: createSchoolVault(tempDir(t), { platform: 'darwin', backends: { darwin: () => createMacBackend({ run: macRun, available: true }) } }) },
    { name: 'linux', store: linuxStore, vault: createSchoolVault(tempDir(t), { platform: 'linux', backends: { linux: () => createLinuxBackend({ run: linuxRun, available: true }) } }) }
  ];

  for (const { name, store, vault } of cases) {
    // Cannot save TOTP without an account
    await assert.rejects(
      () => vault.saveTotp({ secret: 'JBSWY3DPEHPK3PXP' }),
      (err) => err instanceof SchoolVaultError && err.code === 'account-required',
      `${name}: saveTotp must require a saved account`
    );

    await vault.save({ username: 'PB000001', password: 'pw1' });
    assert.equal(await vault.existsTotp(), false);
    assert.equal(await vault.readTotp(), null);

    await vault.saveTotp({ secret: 'JBSWY3DPEHPK3PXP', issuer: 'USTC' });
    assert.equal(store.size, 1, `${name}: password and TOTP share one single vault entry`);
    assert.equal(await vault.existsTotp(), true);
    assert.deepEqual(await vault.readTotp(), {
      secret: 'JBSWY3DPEHPK3PXP',
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      name: 'PB000001',
      issuer: 'USTC'
    });
    assert.deepEqual(await vault.read(), { username: 'PB000001', password: 'pw1' });

    // Removing TOTP keeps the saved account password
    assert.equal(await vault.removeTotp(), true);
    assert.equal(await vault.existsTotp(), false);
    assert.deepEqual(await vault.read(), { username: 'PB000001', password: 'pw1' });

    // Re-adding TOTP and removing the account removes both atomically
    await vault.saveTotp({ secret: 'JBSWY3DPEHPK3PXP', name: 'PB000001', issuer: 'USTC' });
    assert.equal(await vault.remove(), true);
    assert.equal(store.size, 0, `${name}: removing account removes embedded TOTP atomically`);
    assert.equal(await vault.exists(), false);
    assert.equal(await vault.existsTotp(), false);
  }
  for (const call of winCalls) assert.ok(!call.args.join(' ').includes('JBSWY3DPEHPK3PXP'));
});

test('authenticateCasByApi completes UsernamePassword + TOTP 2FA and handles bad OTP / hostile redirects', async () => {
  const posts = [];
  const casHtml1 = makeCasHtml1('grp');
  const casHtml2 = makeCasHtml2('obj24hex0000000000000001');

  const request = {
    async get(url) {
      if (url === JW_SSO_URL) return mockRes(302, '', { location: CAS_SERVICE_URL });
      if (url.startsWith(CAS_LOGIN_EXACT_URL)) return mockRes(200, casHtml1);
      if (url === `${JW_SSO_URL}?ticket=ST-OK`) return mockRes(302, '', { location: 'https://jw.ustc.edu.cn/home' });
      if (url === 'https://jw.ustc.edu.cn/home') return mockRes(200, '<html>home</html>');
      throw new Error(`unexpected GET ${url}`);
    },
    async post(url, opts) {
      posts.push({ url, opts });
      if (url === CAS_LOGIN_EXACT_URL && opts.form?.type === 'UsernamePassword') {
        assert.equal(opts.form.execution, 'exec-1');
        assert.equal(opts.form.password, aesEncryptEcb(TEST_KEY_B64, 'my-pass'));
        return mockRes(200, casHtml2);
      }
      if (url === CAS_OTP_VERIFY_URL) {
        assert.equal(opts.data.userObjectId, 'obj24hex0000000000000001');
        assert.equal(opts.data.token, EXPECTED_OTP);
        assert.equal(opts.headers['Csrf-Key'].length, 32);
        return mockRes(200, { code: 200, message: 'OK', data: { result: true, sessionCode: 'S12345' } });
      }
      if (url === CAS_LOGIN_EXACT_URL && opts.form?.type === 'otpLogin') {
        assert.equal(opts.form.execution, 'exec-2');
        assert.equal(opts.form.username, 'PB25000001');
        assert.equal(opts.form.password, `${EXPECTED_OTP},S12345`);
        assert.equal(opts.form.trustDevice, 'true');
        return mockRes(302, '', { location: `${JW_SSO_URL}?ticket=ST-OK` });
      }
      throw new Error(`unexpected POST ${url}`);
    }
  };

  const result = await authenticateCasByApi(
    request,
    JW_SSO_URL,
    { username: 'PB25000001', password: 'my-pass' },
    { secret: RFC_SECRET, algorithm: 'SHA1', digits: 6, period: 30 },
    { now: FIXED_NOW }
  );
  assert.equal(result.kind, 'authenticated');
  assert.equal(result.url.href, 'https://jw.ustc.edu.cn/home');
  assert.equal(posts.length, 3);

  // Without TOTP, hitting 2FA falls back to mfa cleanly
  const noTotp = await authenticateCasByApi(
    request,
    JW_SSO_URL,
    { username: 'PB25000001', password: 'my-pass' },
    null,
    { now: FIXED_NOW }
  );
  assert.equal(noTotp.kind, 'mfa');

  // HTTP 401 with "认证信息无效。" is classified immediately as bad credentials
  const badCredReq = {
    get: request.get,
    async post(url, opts) {
      if (url === CAS_LOGIN_EXACT_URL && opts.form?.type === 'UsernamePassword') {
        return mockRes(401, '<div class="alert alert-danger" id="login-error-msg"><span>认证信息无效。</span></div>');
      }
      throw new Error(`unexpected POST ${url}`);
    }
  };
  const badCredRes = await authenticateCasByApi(
    badCredReq,
    JW_SSO_URL,
    { username: 'PB25000001', password: 'wrong-pass' },
    { secret: RFC_SECRET, algorithm: 'SHA1', digits: 6, period: 30 },
    { now: FIXED_NOW }
  );
  assert.equal(badCredRes.kind, 'credentials');
});

test('authenticateCasByApi submits stable deviceProfile to /fp, encrypts risk_payload, and creates/reuses/clears school-device.json', async (t) => {
  const profile = createRiskDeviceProfile();
  assert.deepEqual(normalizeRiskDeviceProfile(profile), profile);
  assert.equal(normalizeRiskDeviceProfile({ deviceSalt: 'short' }), null);

  const casHtml1 = makeCasHtml1('grp-1');
  const casHtml2 = makeCasHtml2();

  const trustedCookies = new Set();
  const fpPayloads = [];
  const otpSubmissions = [];
  const makeRequest = () => {
    let authed = false;
    return {
      async get(url) {
        if (url === JW_SSO_URL) return mockRes(302, '', { location: CAS_SERVICE_URL });
        if (url.startsWith(CAS_LOGIN_EXACT_URL)) return mockRes(200, casHtml1);
        if (url === `${JW_SSO_URL}?ticket=ST-TRUST`) {
          authed = true;
          return mockRes(302, '', { location: 'https://jw.ustc.edu.cn/home' });
        }
        if (url === 'https://jw.ustc.edu.cn/home') return mockRes(200, '<html>ok</html>');
        if (url === SCHOOL_SOURCE) {
          assert.equal(authed, true);
          return mockRes(200, '<select id="allSemesters"><option value="42" selected>2026 秋</option></select><script>window.config={bizTypeId:7};</script>', {}, 'https://jw.ustc.edu.cn/for-std/course-table/info/123');
        }
        if (url.startsWith('https://jw.ustc.edu.cn/for-std/course-table/get-data?')) {
          return mockRes(200, { lessons: [{ id: 1, code: 'CS1', course: { code: 'CS1', nameZh: '课1' } }], weekIndices: [1] }, {}, url);
        }
        if (url.startsWith('https://jw.ustc.edu.cn/for-std/course-table/semester/')) {
          return mockRes(200, { studentTableVm: { activities: [] } }, {}, url);
        }
        throw new Error(`unexpected GET ${url}`);
      },
      async post(url, opts) {
        if (url === CAS_RISK_FP_URL) {
          fpPayloads.push(opts.data);
          return mockRes(200, { responsetoken: `fp-${opts.data.cookieValue}` });
        }
        if (url === CAS_LOGIN_EXACT_URL && opts.form?.type === 'UsernamePassword') {
          const decipher = createDecipheriv('aes-128-ecb', Buffer.from(TEST_KEY_B64, 'base64'), null);
          const risk = JSON.parse(Buffer.concat([decipher.update(Buffer.from(opts.form.risk_payload, 'base64')), decipher.final()]).toString('utf8'));
          assert.equal(risk.groupId, 'grp-1');
          assert.ok(risk.token.startsWith('fp-'));
          if (trustedCookies.has(risk.token)) {
            return mockRes(302, '', { location: `${JW_SSO_URL}?ticket=ST-TRUST` });
          }
          return mockRes(200, casHtml2);
        }
        if (url === CAS_OTP_VERIFY_URL) {
          return mockRes(200, { code: 200, data: { result: true, sessionCode: 'S77777' } });
        }
        if (url === CAS_LOGIN_EXACT_URL && opts.form?.type === 'otpLogin') {
          otpSubmissions.push(opts.form);
          if (opts.form.trustDevice === 'true' && fpPayloads.length > 0) {
            trustedCookies.add(`fp-${fpPayloads[fpPayloads.length - 1].cookieValue}`);
          }
          return mockRes(302, '', { location: `${JW_SSO_URL}?ticket=ST-TRUST` });
        }
        throw new Error(`unexpected POST ${url}`);
      }
    };
  };

  const makeCtx = () => {
    const page = { url: () => 'https://jw.ustc.edu.cn/login', isClosed: () => false, async goto() {}, close() {} };
    return { pages: () => [page], async close() {}, async clearCookies() {}, request: makeRequest() };
  };

  const dir = tempDir(t);
  const devicePath = join(dir, SCHOOL_DEVICE_FILE);
  const vault = makeFakeVault({
    creds: { username: 'PB25000001', password: 'pw' },
    totp: { secret: RFC_SECRET, algorithm: 'SHA1', digits: 6, period: 30, name: 'PB25000001', issuer: 'USTC' }
  });

  // First session: creates school-device.json, triggers 2FA once, submits trustDevice=true
  const school1 = createSchool({ dir, vault, now: FIXED_NOW, pollIntervalMs: 5, launcher: async () => makeCtx() });
  await school1.login();
  await waitUntil(() => school1.status().state === 'connected');
  assert.equal(school1.status().state, 'connected');
  assert.equal(existsSync(devicePath), true, 'school-device.json is persisted after login');
  assert.equal(fpPayloads.length, 1);
  assert.equal(otpSubmissions.length, 1);
  assert.equal(otpSubmissions[0].trustDevice, 'true');
  const savedDevice = JSON.parse(readFileSync(devicePath, 'utf8'));
  assert.equal(fpPayloads[0].cookieValue, createHash('sha256').update(savedDevice.deviceSalt).digest('hex'));
  assert.equal(fpPayloads[0].rememberToken, createHash('sha256').update(savedDevice.rememberToken).digest('hex'));
  await school1.close();

  // Second session after restart with fresh empty context: reuses school-device.json and bypasses 2FA
  const school2 = createSchool({ dir, vault, now: FIXED_NOW, pollIntervalMs: 5, launcher: async () => makeCtx() });
  t.after(() => school2.close());
  await school2.login();
  await waitUntil(() => school2.status().state === 'connected');
  assert.equal(school2.status().state, 'connected');
  assert.equal(fpPayloads.length, 2);
  assert.equal(fpPayloads[1].cookieValue, fpPayloads[0].cookieValue);
  assert.equal(fpPayloads[1].rememberToken, fpPayloads[0].rememberToken);
  assert.equal(otpSubmissions.length, 1, 'second login with trusted device skips 2FA');

  // Logout removes school-device.json
  await school2.logout();
  assert.equal(existsSync(devicePath), false, 'logout removes school-device.json');

  // Switching accounts removes prior school-device.json
  const dir3 = tempDir(t);
  const devicePath3 = join(dir3, SCHOOL_DEVICE_FILE);
  const vault3 = makeFakeVault({
    creds: { username: 'PB25000001', password: 'pw1' },
    totp: { secret: RFC_SECRET, algorithm: 'SHA1', digits: 6, period: 30, name: 'PB25000001', issuer: 'USTC' }
  });
  const school3 = createSchool({ dir: dir3, vault: vault3, now: FIXED_NOW, pollIntervalMs: 5, launcher: async () => makeCtx() });
  await school3.login();
  await waitUntil(() => school3.status().state === 'connected');
  assert.equal(existsSync(devicePath3), true);
  await school3.close();

  const expiredCtx = () => {
    const page = { url: () => 'https://jw.ustc.edu.cn/login', isClosed: () => false, async goto() {}, close() {} };
    return {
      pages: () => [page],
      async close() {},
      async clearCookies() {},
      request: {
        async get(url) {
          if (url === SCHOOL_SOURCE) return mockRes(302, '', { location: 'https://jw.ustc.edu.cn/login' }, url);
          return mockRes(302, '', { location: CAS_LOGIN_EXACT_URL }, url);
        }
      }
    };
  };
  const school3b = createSchool({ dir: dir3, vault: vault3, now: FIXED_NOW, pollIntervalMs: 5, launcher: async () => expiredCtx() });
  t.after(() => school3b.close());
  await school3b.forgetCredentials();
  const expired = await school3b.summary();
  assert.equal(expired.state, 'expired');
  await vault3.save({ username: 'PB25000001', password: 'pw1' });
  const switched = await school3b.saveCredentials({ username: 'PB25000002', password: 'pw2' });
  assert.equal(switched.saved, true);
  assert.equal(switched.totpSaved, false);
  assert.equal(existsSync(devicePath3), false, 'switching saved account clears prior school-device.json');
});

test('createSchool importTotp, exportTotp, removeTotp, browser enrollment, and native API login with TOTP', async (t) => {
  const dir = tempDir(t);
  const vault = makeFakeVault({ creds: { username: 'PB25000001', password: 'pw' } });

  // Fake enrollment window that emits a generateSecret response
  let emitResponse = null;
  let enrollClosed = false;
  let enrollGotoUrl = '';
  let enrollUrl = CAS_LOGIN_EXACT_URL;
  const enrollPage = {
    url: () => enrollUrl,
    isClosed: () => enrollClosed,
    async goto(u) { enrollGotoUrl = u; enrollUrl = u; },
    on(event, fn) { if (event === 'response') emitResponse = fn; },
    async bringToFront() {}
  };
  const totpEnrollmentLauncher = async () => ({
    context: { pages: () => [enrollPage] },
    async close() { enrollClosed = true; }
  });

  // Fake headless school context with native API request.get + request.post
  let authed = false;
  const headlessPage = {
    url: () => 'https://jw.ustc.edu.cn/login',
    isClosed: () => false,
    async goto() {},
    close() {}
  };
  const headlessCtx = {
    pages: () => [headlessPage],
    async close() {},
    request: {
      async get(url) {
        if (url === JW_SSO_URL) return mockRes(302, '', { location: CAS_SERVICE_URL });
        if (url.startsWith(CAS_LOGIN_EXACT_URL)) return mockRes(200, makeCasHtml1());
        if (url === `${JW_SSO_URL}?ticket=ST-1`) {
          authed = true;
          return mockRes(302, '', { location: 'https://jw.ustc.edu.cn/home' });
        }
        if (url === 'https://jw.ustc.edu.cn/home') return mockRes(200, '<html>ok</html>');
        if (url === SCHOOL_SOURCE) {
          assert.equal(authed, true);
          return mockRes(200, '<select id="allSemesters"><option value="42" selected>2026 秋</option></select><script>window.config={bizTypeId:7};</script>', {}, 'https://jw.ustc.edu.cn/for-std/course-table/info/123');
        }
        if (url.startsWith('https://jw.ustc.edu.cn/for-std/course-table/get-data?')) {
          return mockRes(200, { lessons: [{ id: 1, code: 'CS1', course: { code: 'CS1', nameZh: '课1' } }], weekIndices: [1] }, {}, url);
        }
        if (url.startsWith('https://jw.ustc.edu.cn/for-std/course-table/semester/')) {
          return mockRes(200, { studentTableVm: { activities: [] } }, {}, url);
        }
        throw new Error(`unexpected GET ${url}`);
      },
      async post(url, opts) {
        if (url === CAS_LOGIN_EXACT_URL && opts.form?.type === 'UsernamePassword') {
          return mockRes(200, makeCasHtml2());
        }
        if (url === CAS_OTP_VERIFY_URL && opts.data?.token === EXPECTED_OTP) {
          return mockRes(200, { code: 200, data: { result: true, sessionCode: 'C99999' } });
        }
        if (url === CAS_LOGIN_EXACT_URL && opts.form?.type === 'otpLogin' && opts.form?.password === `${EXPECTED_OTP},C99999`) {
          return mockRes(302, '', { location: `${JW_SSO_URL}?ticket=ST-1` });
        }
        throw new Error(`unexpected POST ${url}`);
      }
    }
  };

  const school = createSchool({
    dir,
    vault,
    now: FIXED_NOW,
    pollIntervalMs: 5,
    launcher: async () => headlessCtx,
    totpEnrollmentLauncher
  });
  t.after(() => school.close());

  // 1. Browser enrollment opens safe-center/login-otp directly, captures generateSecret and closes window immediately
  const enrollStart = await school.startTotpEnrollment();
  assert.equal(enrollStart.active, true);
  assert.throws(() => school.prepareReplacement(), (e) => e.code === 'SCHOOL_BUSY');
  await waitUntil(() => Boolean(emitResponse), 40, 5);
  assert.ok(emitResponse, 'enrollment page listener attached');
  assert.equal(enrollGotoUrl, CAS_OTP_ENROLL_URL);
  emitResponse({
    url: () => 'https://id.ustc.edu.cn/gate/linkid/protected/api/aggregate/otp/generateSecret',
    status: () => 200,
    json: async () => ({ code: 200, data: { objectId: 'obj-1', userId: 'PB25000001', name: '测试', secret: RFC_SECRET } })
  });
  await waitUntil(() => !school.totpEnrollmentStatus().active);
  assert.equal(enrollClosed, true, 'browser window closes immediately once OTP is captured');
  assert.equal(school.totpEnrollmentStatus().state, 'captured');
  assert.equal((await school.credentialStatus()).totpSaved, true);

  // 2. Export returns single-entry otpauth-migration:// URI
  const exported = await school.exportTotp();
  assert.ok(exported.uri.startsWith('otpauth-migration://offline?data='));
  assert.equal(parseOtpImport(exported.uri).secret, RFC_SECRET);

  // 3. Headless stored login completes automatically through native API + TOTP 2FA
  await school.login();
  await waitUntil(() => school.status().state === 'connected');
  assert.equal(school.status().state, 'connected');
  assert.equal(school.status().count, 1);

  // 4. Remove OTP and re-import via code
  const afterRemove = await school.removeTotp();
  assert.equal(afterRemove.totpSaved, false);
  await assert.rejects(() => school.exportTotp(), (e) => e.code === 'TOTP_NOT_FOUND');

  const afterImport = await school.importTotp({ code: exported.uri });
  assert.equal(afterImport.totpSaved, true);

  // 5. Logout clears both password and TOTP
  const out = await school.logout();
  assert.equal(out.credentialsRemoved, true);
  assert.equal(vault.state.creds, null);
  assert.equal(vault.state.totp, null);

  // 6. OTP is strictly bound to one saved account:
  //    - Cannot import or enroll before saving an account
  //    - Updating same account's password preserves its bound OTP
  //    - Capturing an OTP belonging to a different userId is rejected and closes the browser
  //    - Switching account or forgetting credentials clears the bound OTP
  const dir2 = tempDir(t);
  const vault2 = makeFakeVault();
  let emitMismatch = null;
  let mismatchClosed = false;
  const mismatchPage = {
    url: () => CAS_OTP_ENROLL_URL,
    isClosed: () => mismatchClosed,
    async goto() {},
    on(event, fn) { if (event === 'response') emitMismatch = fn; },
    async bringToFront() {}
  };
  const school2 = createSchool({
    dir: dir2,
    vault: vault2,
    pollIntervalMs: 5,
    launcher: async () => headlessCtx,
    totpEnrollmentLauncher: async () => ({
      context: { pages: () => [mismatchPage] },
      async close() { mismatchClosed = true; }
    })
  });
  t.after(() => school2.close());

  await assert.rejects(() => school2.importTotp({ code: RFC_SECRET }), (e) => e.code === 'ACCOUNT_REQUIRED');
  await assert.rejects(() => school2.startTotpEnrollment(), (e) => e.code === 'ACCOUNT_REQUIRED');

  const firstSave = await school2.saveCredentials({ username: 'PB25000001', password: 'pw1' });
  assert.equal(firstSave.saved, true);
  assert.equal(firstSave.totpSaved, false);

  // Browser enrollment rejects OTP for another student ID
  await school2.startTotpEnrollment();
  await waitUntil(() => Boolean(emitMismatch), 40, 5);
  emitMismatch({
    url: () => 'https://id.ustc.edu.cn/cas/api/protected/otpAuthn/generateSecret',
    status: () => 200,
    json: async () => ({ code: 200, data: { userId: 'PB99999999', name: '他人', secret: RFC_SECRET } })
  });
  await waitUntil(() => !school2.totpEnrollmentStatus().active);
  assert.equal(mismatchClosed, true);
  assert.equal(school2.totpEnrollmentStatus().state, 'error');
  assert.equal((await school2.credentialStatus()).totpSaved, false);

  // Bind OTP to PB25000001; updating same account password keeps OTP
  assert.equal((await school2.importTotp({ code: RFC_SECRET })).totpSaved, true);
  const sameAccountUpdate = await school2.saveCredentials({ username: 'PB25000001', password: 'pw1-updated' });
  assert.equal(sameAccountUpdate.saved, true);
  assert.equal(sameAccountUpdate.totpSaved, true, 'updating password for the same account preserves its bound OTP');

  // Switching to another account clears old OTP
  const switchSave = await school2.saveCredentials({ username: 'PB25000002', password: 'pw2' });
  assert.equal(switchSave.saved, true);
  assert.equal(switchSave.totpSaved, false, 'switching to another saved account must clear old OTP');

  // Forgetting credentials clears both password and bound OTP
  assert.equal((await school2.importTotp({ code: RFC_SECRET })).totpSaved, true);
  const forgotten = await school2.forgetCredentials();
  assert.equal(forgotten.saved, false);
  assert.equal(forgotten.totpSaved, false, 'forgetting saved credentials also removes bound OTP');
});

test('testCasTotp and school.testTotp force unseen untrusted 2FA without touching school-device.json', async (t) => {
  const casHtml1 = makeCasHtml1('grp');
  const casHtml2 = makeCasHtml2();

  const makeMockFactory = ({ triggerOnVariant = 0, acceptOtp = true, badPwd = false } = {}) => {
    const seen = { variants: [], trustValues: [], userAgents: [] };
    const factory = (ua, variant) => {
      seen.variants.push(variant);
      seen.userAgents.push(ua);
      return {
        async get(url) {
          if (url === JW_SSO_URL) return mockRes(302, '', { location: CAS_SERVICE_URL });
          if (url.startsWith(CAS_LOGIN_EXACT_URL)) return mockRes(200, casHtml1);
          if (url === `${JW_SSO_URL}?ticket=ST-TEST`) return mockRes(302, '', { location: 'https://jw.ustc.edu.cn/home' });
          if (url === 'https://jw.ustc.edu.cn/home') return mockRes(200, '<html>ok</html>');
          throw new Error(`unexpected GET ${url}`);
        },
        async post(url, opts) {
          if (url === CAS_RISK_FP_URL) return mockRes(200, { responsetoken: `tok-${variant}` });
          if (url === CAS_LOGIN_EXACT_URL && opts.form?.type === 'UsernamePassword') {
            if (badPwd) return mockRes(401, '<div id="login-error-msg"><span>认证信息无效。</span></div>');
            if (variant >= triggerOnVariant) return mockRes(200, casHtml2);
            return mockRes(302, '', { location: `${JW_SSO_URL}?ticket=ST-TEST` });
          }
          if (url === CAS_OTP_VERIFY_URL) {
            if (acceptOtp && opts.data?.token === EXPECTED_OTP) {
              return mockRes(200, { code: 200, data: { result: true, sessionCode: 'SC1234' } });
            }
            return mockRes(200, { code: 412, data: { errorCode: 1030045 } });
          }
          if (url === CAS_LOGIN_EXACT_URL && opts.form?.type === 'otpLogin') {
            seen.trustValues.push(opts.form.trustDevice);
            return mockRes(302, '', { location: `${JW_SSO_URL}?ticket=ST-TEST` });
          }
          throw new Error(`unexpected POST ${url}`);
        }
      };
    };
    return { factory, seen };
  };

  // 1. Triggers 2FA on second variant after first returns direct 302; submits trustDevice='false'
  const retryMock = makeMockFactory({ triggerOnVariant: 1, acceptOtp: true });
  const rRetry = await testCasTotp(
    { username: 'PB25000001', password: 'pw' },
    { secret: RFC_SECRET, algorithm: 'SHA1', digits: 6, period: 30 },
    { now: FIXED_NOW, requestFactory: retryMock.factory }
  );
  assert.equal(rRetry.ok, true);
  assert.equal(rRetry.triggered2fa, true);
  assert.equal(rRetry.reason, 'verified_2fa');
  assert.deepEqual(retryMock.seen.variants, [0, 1]);
  assert.deepEqual(retryMock.seen.trustValues, ['false']);
  assert.notEqual(retryMock.seen.userAgents[0], retryMock.seen.userAgents[1]);

  // 2. Both variants bypass 2FA -> honest direct_no_2fa outcome
  const directMock = makeMockFactory({ triggerOnVariant: 99 });
  const rDirect = await testCasTotp(
    { username: 'PB25000001', password: 'pw' },
    { secret: RFC_SECRET, algorithm: 'SHA1', digits: 6, period: 30 },
    { now: FIXED_NOW, requestFactory: directMock.factory }
  );
  assert.equal(rDirect.ok, true);
  assert.equal(rDirect.triggered2fa, false);
  assert.equal(rDirect.reason, 'direct_no_2fa');

  // 3. Rejects bad OTP when 2FA triggers
  const badOtpMock = makeMockFactory({ triggerOnVariant: 0, acceptOtp: false });
  const rBadOtp = await testCasTotp(
    { username: 'PB25000001', password: 'pw' },
    { secret: RFC_SECRET, algorithm: 'SHA1', digits: 6, period: 30 },
    { now: FIXED_NOW, requestFactory: badOtpMock.factory }
  );
  assert.equal(rBadOtp.ok, false);
  assert.equal(rBadOtp.triggered2fa, true);
  assert.equal(rBadOtp.reason, 'otp');

  // 4. Rejects bad credentials immediately
  const badPwdMock = makeMockFactory({ badPwd: true });
  const rBadPwd = await testCasTotp(
    { username: 'PB25000001', password: 'wrong' },
    { secret: RFC_SECRET, algorithm: 'SHA1', digits: 6, period: 30 },
    { now: FIXED_NOW, requestFactory: badPwdMock.factory }
  );
  assert.equal(rBadPwd.ok, false);
  assert.equal(rBadPwd.reason, 'credentials');

  // 5. school.testTotp validates prerequisites and leaves school-device.json untouched
  const dir = tempDir(t);
  const vault = makeFakeVault();
  const okMock = makeMockFactory({ triggerOnVariant: 0, acceptOtp: true });
  const school = createSchool({ dir, vault, now: FIXED_NOW, totpTestRequestFactory: okMock.factory });
  t.after(() => school.close());

  await assert.rejects(() => school.testTotp(), (e) => e.code === 'ACCOUNT_REQUIRED');
  await school.saveCredentials({ username: 'PB25000001', password: 'pw' });
  await assert.rejects(() => school.testTotp(), (e) => e.code === 'TOTP_NOT_FOUND');
  await school.importTotp({ code: RFC_SECRET });
  const tested = await school.testTotp();
  assert.equal(tested.ok, true);
  assert.equal(tested.triggered2fa, true);
  assert.equal(existsSync(join(dir, SCHOOL_DEVICE_FILE)), false, 'testTotp must not create or mutate school-device.json');
});

test('auto-login distinguishes 2FA without OTP (mfa) from OTP verification failure (otp_failed) including after window close', async (t) => {
  const casHtml1 = makeCasHtml1();
  const casHtml2 = makeCasHtml2();

  const makeCase = async ({ withTotp }) => {
    const dir = tempDir(t);
    const vault = makeFakeVault({
      creds: { username: 'PB25000001', password: 'pw' },
      totp: withTotp ? { secret: RFC_SECRET, algorithm: 'SHA1', digits: 6, period: 30, name: 'PB25000001', issuer: 'USTC' } : null
    });
    let headedClosed = false;
    const makePage = (headed) => ({
      url: () => CAS_LOGIN_EXACT_URL,
      isClosed: () => (headed ? headedClosed : false),
      async goto() {},
      close() { if (headed) headedClosed = true; }
    });
    const makeCtx = (headed) => ({
      pages: () => [makePage(headed)],
      async cookies() { return []; },
      async addCookies() {},
      async close() {},
      request: {
        async get(url) {
          if (url === JW_SSO_URL) return mockRes(302, '', { location: CAS_SERVICE_URL });
          if (url.startsWith(CAS_LOGIN_EXACT_URL)) return mockRes(200, casHtml1);
          throw new Error(`unexpected GET ${url}`);
        },
        async post(url, opts) {
          if (url === CAS_LOGIN_EXACT_URL && opts.form?.type === 'UsernamePassword') return mockRes(200, casHtml2);
          if (url === CAS_OTP_VERIFY_URL) return mockRes(200, { code: 412, data: { errorCode: 1030045 } });
          throw new Error(`unexpected POST ${url}`);
        }
      }
    });
    let launchIdx = 0;
    const school = createSchool({
      dir,
      vault,
      now: FIXED_NOW,
      pollIntervalMs: 5,
      launcher: async () => makeCtx(launchIdx++ > 0)
    });
    t.after(() => school.close());
    await school.login();
    await waitUntil(() => school.status().reason !== 'auto');
    const pendingStatus = school.status();
    headedClosed = true;
    await waitUntil(() => school.status().state !== 'pending');
    const afterCloseStatus = school.status();
    return { pendingStatus, afterCloseStatus };
  };

  const noOtp = await makeCase({ withTotp: false });
  assert.equal(noOtp.pendingStatus.state, 'pending');
  assert.equal(noOtp.pendingStatus.reason, 'mfa');
  assert.match(noOtp.pendingStatus.message, /尚未导入动态口令/);
  assert.equal(noOtp.afterCloseStatus.state, 'signed_out');
  assert.equal(noOtp.afterCloseStatus.reason, 'mfa');
  assert.match(noOtp.afterCloseStatus.message, /尚未导入动态口令/);

  const badOtp = await makeCase({ withTotp: true });
  assert.equal(badOtp.pendingStatus.state, 'pending');
  assert.equal(badOtp.pendingStatus.reason, 'otp_failed');
  assert.match(badOtp.pendingStatus.message, /动态口令.*校验未通过/);
  assert.equal(badOtp.afterCloseStatus.state, 'signed_out');
  assert.equal(badOtp.afterCloseStatus.reason, 'otp_failed');
  assert.match(badOtp.afterCloseStatus.message, /动态口令校验未通过/);
});

test('SchoolAccountDialog renders OTP status, add options (browser & code), export migration, and delete flow', async () => {
  const { outputFiles: [out] } = await build({
    entryPoints: [join(ROOT, 'src/client/SchoolAccountDialog.jsx')],
    write: false,
    bundle: true,
    platform: 'browser',
    format: 'cjs',
    target: 'chrome130',
    external: ['react'],
    jsx: 'transform',
    jsxFactory: 'React.createElement',
    jsxFragment: 'React.Fragment'
  });

  // Minimal hook runner
  let states = [];
  let cursor = 0;
  let effects = [];
  let refs = [];
  let refCursor = 0;
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    Fragment: Symbol('Fragment'),
    useState: (init) => {
      const idx = cursor++;
      if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init;
      return [states[idx], (v) => { states[idx] = typeof v === 'function' ? v(states[idx]) : v; }];
    },
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useId: () => `id-${cursor++}`,
    useRef: (init) => {
      const idx = refCursor++;
      if (!(idx in refs)) refs[idx] = { current: init };
      return refs[idx];
    },
    useEffect: (fn) => { effects.push(fn); },
    useLayoutEffect: () => {}
  };

  let accountSaved = false;
  let totpSaved = false;
  const ops = [];
  const sampleMigration = encodeOtpMigrationUri({ secret: RFC_SECRET, name: 'PB25000001', issuer: 'USTC' }, { batchId: 9 });
  const mod = { exports: {} };
  vm.runInNewContext(`(function(module, exports, require){${out.text}})`, {
    URL,
    AbortController,
    setInterval: () => 1,
    clearInterval: () => {},
    navigator: { clipboard: { writeText: async () => {} } },
    fetch: async (_, init) => {
      const { op, data } = JSON.parse(init.body);
      ops.push({ op, data });
      if (op === 'school-credential-status') {
        return { ok: true, status: 200, json: async () => ({ value: { available: true, saved: accountSaved, enabled: accountSaved, requiresLogout: false, totpSaved, totpEnrolling: false } }) };
      }
      if (op === 'school-totp-import') {
        totpSaved = true;
        return { ok: true, status: 200, json: async () => ({ value: { available: true, saved: true, enabled: true, requiresLogout: false, totpSaved: true, totpEnrolling: false } }) };
      }
      if (op === 'school-totp-export') {
        return { ok: true, status: 200, json: async () => ({ value: { uri: sampleMigration } }) };
      }
      if (op === 'school-totp-test') {
        return { ok: true, status: 200, json: async () => ({ value: { ok: true, triggered2fa: true, reason: 'verified_2fa', message: 'OTP 测试通过：已强制触发二次验证并通过动态口令完成认证。' } }) };
      }
      if (op === 'school-totp-remove') {
        totpSaved = false;
        return { ok: true, status: 200, json: async () => ({ value: { available: true, saved: true, enabled: true, requiresLogout: false, totpSaved: false, totpEnrolling: false } }) };
      }
      return { ok: true, status: 200, json: async () => ({ value: {} }) };
    },
    console
  })(mod, mod.exports, () => react);

  const renderTree = (node) => {
    if (node == null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(renderTree);
    if (typeof node.type === 'function') return renderTree(node.type({ ...node.props, children: node.children }));
    return { ...node, children: (node.children ?? []).map(renderTree) };
  };
  const textOf = (node) => {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(textOf).join('');
    return textOf(node.children);
  };
  const findNodes = (node, pred, acc = []) => {
    if (!node || typeof node !== 'object') return acc;
    if (Array.isArray(node)) { node.forEach((n) => findNodes(n, pred, acc)); return acc; }
    if (pred(node)) acc.push(node);
    findNodes(node.children, pred, acc);
    return acc;
  };
  const props = { open: true, schoolStatus: { state: 'signed_out' } };
  const render = () => {
    cursor = 0; refCursor = 0; effects = [];
    return renderTree({ type: mod.exports.SchoolAccountDialog, props, children: [] });
  };

  // Without saved account: prompts to save account first, no standalone 添加 OTP button
  render();
  for (const fn of effects) fn();
  await new Promise((r) => setTimeout(r, 10));
  let tree = render();
  assert.match(textOf(tree), /需先保存账号/);
  assert.equal(findNodes(tree, (n) => n.props?.onClick && textOf(n) === '添加 OTP').length, 0);

  // With saved account: 未导入 + 添加 OTP
  accountSaved = true;
  states = []; refs = [];
  render();
  for (const fn of effects) fn();
  await new Promise((r) => setTimeout(r, 10));

  tree = render();
  assert.match(textOf(tree), /未导入/);
  const addBtn = findNodes(tree, (n) => n.props?.onClick && textOf(n) === '添加 OTP')[0];
  assert.ok(addBtn);
  addBtn.props.onClick();

  // Choosing mode shows both 1.通过浏览器获取 and 2.通过 OTP 代码获取
  tree = render();
  assert.ok(findNodes(tree, (n) => n.props?.onClick && textOf(n) === '通过浏览器获取')[0]);
  const codeBtn = findNodes(tree, (n) => n.props?.onClick && textOf(n) === '通过 OTP 代码获取')[0];
  assert.ok(codeBtn);
  codeBtn.props.onClick();

  // Enter code and submit
  tree = render();
  const input = findNodes(tree, (n) => n.type === 'input' && n.props?.name === 'totpCode')[0];
  assert.ok(input);
  input.props.onChange({ target: { value: sampleMigration } });
  tree = render();
  const form = findNodes(tree, (n) => n.type === 'form' && n.props?.onSubmit && findNodes(n, (c) => c.props?.name === 'totpCode').length > 0)[0];
  await form.props.onSubmit({ preventDefault() {} });

  // After import: 已导入 + 测试 OTP + 导出 OTP + 删除 OTP
  tree = render();
  assert.match(textOf(tree), /已导入/);
  const testBtn = findNodes(tree, (n) => n.props?.onClick && textOf(n) === '测试 OTP')[0];
  assert.ok(testBtn);
  await testBtn.props.onClick();
  tree = render();
  assert.match(textOf(tree), /OTP 测试通过/);

  const exportBtn = findNodes(tree, (n) => n.props?.onClick && textOf(n) === '导出 OTP')[0];
  assert.ok(exportBtn);
  await exportBtn.props.onClick();

  tree = render();
  const exportInput = findNodes(tree, (n) => n.type === 'input' && n.props?.readOnly && n.props?.value === sampleMigration)[0];
  assert.ok(exportInput, 'exported migration URI is displayed');

  // Delete OTP with confirmation
  const delBtn = findNodes(tree, (n) => n.props?.onClick && textOf(n) === '删除 OTP')[0];
  assert.ok(delBtn);
  delBtn.props.onClick();
  tree = render();
  const confirmDel = findNodes(tree, (n) => n.props?.onClick && textOf(n) === '确认删除 OTP')[0];
  assert.ok(confirmDel);
  confirmDel.props.onClick();
  await new Promise((r) => setTimeout(r, 10));

  tree = render();
  assert.match(textOf(tree), /未导入/);
  assert.deepEqual(ops.map((x) => x.op), [
    'school-credential-status',
    'school-credential-status',
    'school-totp-import',
    'school-totp-test',
    'school-totp-export',
    'school-totp-remove'
  ]);

  // describeSchoolStatus distinguishes pending/settled mfa, otp_failed, and credentials
  const desc = (s) => ({ ...mod.exports.describeSchoolStatus(s) });
  assert.deepEqual(desc({ state: 'pending', reason: 'mfa' }), { label: '需要本人验证', tone: 'warning', needsMfa: true });
  assert.deepEqual(desc({ state: 'pending', reason: 'otp_failed' }), { label: '动态口令验证失败', tone: 'error', needsMfa: true });
  assert.deepEqual(desc({ state: 'signed_out', reason: 'otp_failed' }), { label: '动态口令验证失败', tone: 'error', needsMfa: false });
  assert.deepEqual(desc({ state: 'signed_out', reason: 'mfa' }), { label: '需要二次验证', tone: 'warning', needsMfa: false });
  assert.deepEqual(desc({ state: 'signed_out', reason: 'credentials' }), { label: '凭据未通过', tone: 'error', needsMfa: false });
});
