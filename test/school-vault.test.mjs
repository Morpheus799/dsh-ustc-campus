import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSchoolVault, SchoolVaultError } from '../src/school-vault.mjs';
import { createLinuxBackend } from '../src/school-vault-linux.mjs';
import { createMacBackend } from '../src/school-vault-macos.mjs';
import { createWindowsBackend } from '../src/school-vault-windows.mjs';

const isWindows = process.platform === 'win32';
const SECRET = 'p@ss "quote" \\ backslash 密码';
const ACCOUNT = { username: '测试 user', password: SECRET };

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ustc-campus-vault-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const empty = () => Buffer.alloc(0);
const result = (code, stdout = empty(), stderr = empty()) => ({ code, stdout, stderr });
const codeOf = error => {
  assert(error instanceof SchoolVaultError, `expected SchoolVaultError, got ${error}`);
  return error.code;
};
const rejectsWith = (promise, code) => assert.rejects(promise, error => codeOf(error) === code);

function vaultWith(backend, dir = join(tmpdir(), 'dsh-ustc-campus-vault-test')) {
  return createSchoolVault(dir, { platform: 'test', backends: { test: () => backend } });
}

function assertNoSecretInArgs(calls, secret = SECRET) {
  const hex = Buffer.from(secret, 'utf8').toString('hex');
  const encoded = [secret, hex, Buffer.from(secret, 'utf8').toString('base64'), encodeURIComponent(secret)];
  for (const call of calls) {
    const args = call.args.join('\u0000');
    for (const form of encoded) assert(!args.includes(form), 'the credential must never reach a process argument');
  }
}

// `security -i` reads fixed command lines; an in-memory keychain plays the
// tool's own protocol (exit 44 = errSecItemNotFound, hex output for
// non-printable secrets, one item deleted per command).
function fakeSecurity({ hook = () => undefined } = {}) {
  const items = new Map();
  const calls = [];
  const run = async ({ command, args, input }) => {
    calls.push({ command, args, input: Buffer.from(input) });
    assert.equal(command, '/usr/bin/security');
    assert.deepEqual(args, ['-i', '-q'], 'only fixed flags may reach argv');
    assert.equal(String(input).split('\n').length, 2, 'security -i expects exactly one command line');
    const line = String(input).replace(/\n$/, '');
    const forced = hook(line);
    if (forced !== undefined) return result(forced);
    const key = /-s (\S+) -a (\S+)/.exec(line);
    if (!key) return result(2);
    const id = `${key[1]}\u0000${key[2]}`;
    const list = items.get(id) ?? [];
    if (line.startsWith('add-generic-password')) {
      const hex = /-X ([0-9a-f]+)$/.exec(line);
      if (!hex) return result(2);
      if (list.length) list[list.length - 1] = Buffer.from(hex[1], 'hex');
      else list.push(Buffer.from(hex[1], 'hex'));
      items.set(id, list);
      return result(0);
    }
    if (line.startsWith('delete-generic-password')) {
      if (!list.length) return result(44);
      list.pop();
      if (list.length) items.set(id, list); else items.delete(id);
      return result(0);
    }
    if (line.startsWith('find-generic-password')) {
      if (!list.length) return result(44);
      if (!line.endsWith(' -w')) return result(0);
      const data = list[list.length - 1];
      const printable = data.every(byte => byte >= 0x20 && byte <= 0x7e);
      return result(0, Buffer.from(`${printable ? data.toString('latin1') : data.toString('hex')}\n`, 'latin1'));
    }
    return result(2);
  };
  return { run, calls, items };
}

function fakeSecretTool({ hook = () => undefined } = {}) {
  const items = new Map();
  const calls = [];
  const run = async ({ command, args, input }) => {
    calls.push({ command, args, input: Buffer.from(input) });
    assert.equal(command, 'secret-tool');
    const [action, ...rest] = args;
    const pairs = rest.filter(arg => !arg.startsWith('--'));
    assert.equal(pairs.length % 2, 0, 'attributes are key/value pairs');
    const attributes = {};
    for (let index = 0; index < pairs.length; index += 2) attributes[pairs[index]] = pairs[index + 1];
    const id = JSON.stringify([attributes.service, attributes.account]);
    const forced = hook(action, attributes);
    if (forced !== undefined) return forced;
    if (action === 'store') {
      assert.match(args[1], /^--label=/, 'a stored item needs a label');
      items.set(id, Buffer.from(input));
      return result(0);
    }
    if (action === 'lookup') {
      const stored = items.get(id);
      return stored ? result(0, stored) : result(1);
    }
    if (action === 'clear') {
      if (!items.has(id)) return result(1);
      items.delete(id);
      return result(0);
    }
    return result(2, empty(), Buffer.from('usage'));
  };
  return { run, calls, items };
}

test('a platform without a credential backend reports unavailable and stores nothing', async () => {
  const vault = createSchoolVault(join(tmpdir(), 'dsh-ustc-campus-vault-unavailable'), { platform: 'aix' });
  assert.equal(vault.available, false);
  assert.equal(await vault.read(), null);
  assert.equal(await vault.exists(), false);
  await rejectsWith(vault.save(ACCOUNT), 'unavailable');
  await rejectsWith(vault.remove(), 'unavailable');
});

test('a vault needs a usable profile directory', () => {
  for (const value of [undefined, null, 42, '', '   ', 'bad\u0000dir']) {
    assert.throws(() => createSchoolVault(value), error => codeOf(error) === 'invalid-directory');
  }
});

test('invalid credentials are rejected before any credential tool runs', async () => {
  const security = fakeSecurity();
  const tool = fakeSecretTool();
  const vaults = [
    vaultWith(createMacBackend({ run: security.run, available: true })),
    vaultWith(createLinuxBackend({ run: tool.run, available: true }))
  ];
  const secret = 'must-not-appear-in-errors';

  for (const vault of vaults) {
    for (const value of [undefined, null, 'text', [], {}, { username: 'user' },
      { username: '', password: 'x' }, { username: 'user', password: '' },
      { username: ['user'], password: 'x' }, { username: 'user', password: secret.repeat(50) },
      { username: `${secret}\n`, password: 'x' }, { username: 'user', password: `${secret}\u007f` }]) {
      const touched = security.calls.length + tool.calls.length;
      await assert.rejects(vault.save(value), error => {
        assert.equal(codeOf(error), 'invalid-input');
        assert.doesNotMatch(error.message, /must-not-appear/);
        return true;
      });
      assert.equal(security.calls.length + tool.calls.length, touched, 'no credential tool may run');
    }
    assert.equal(await vault.exists(), false);
  }
});

test('a backend that reports itself unusable falls back to manual login', async () => {
  const backend = {
    available: false,
    async read() { throw new Error('must not run'); },
    async write() { throw new Error('must not run'); },
    async exists() { throw new Error('must not run'); },
    async remove() { throw new Error('must not run'); }
  };
  const vault = vaultWith(backend);
  assert.equal(vault.available, false);
  assert.equal(await vault.read(), null);
  assert.equal(await vault.exists(), false);
  await rejectsWith(vault.save(ACCOUNT), 'unavailable');
  await rejectsWith(vault.remove(), 'unavailable');
});

test('macOS Keychain round trip is isolated per profile directory', async t => {
  const dir = directory(t);
  const security = fakeSecurity();
  const vault = vaultWith(createMacBackend({ run: security.run, available: true }), dir);
  assert.equal(vault.available, true);

  assert.equal(await vault.remove(), false, 'a fresh item has nothing to delete');
  assert.equal(await vault.exists(), false);
  assert.equal(await vault.read(), null);

  assert.equal(await vault.save(ACCOUNT), undefined);
  assert.equal(await vault.exists(), true);
  assert.deepEqual(await vault.read(), ACCOUNT);
  assert.deepEqual(readdirSync(dir), [], 'the profile directory must not contain the secret');

  await vault.save({ username: 'second user', password: 'next password' });
  assert.deepEqual(await vault.read(), { username: 'second user', password: 'next password' });

  const other = vaultWith(createMacBackend({ run: security.run, available: true }), directory(t));
  assert.equal(await other.exists(), false, 'another profile directory must not see this credential');
  assert.equal(await other.read(), null);

  const same = vaultWith(createMacBackend({ run: security.run, available: true }), join(dir, '.'));
  assert.deepEqual(await same.read(), { username: 'second user', password: 'next password' },
    'equivalent absolute paths share one item');

  assert.equal(await vault.remove(), true);
  assert.equal(await vault.remove(), false);
  assert.equal(await vault.exists(), false);
  assert.equal(await vault.read(), null);
  assertNoSecretInArgs(security.calls);
  assert.equal(security.items.size, 0, 'no item may outlive the vault that wrote it');
});

test('macOS Keychain reads hex and raw secrets back unchanged', async () => {
  for (const credentials of [ACCOUNT, { username: 'ascii', password: 'plain-ascii-secret' }]) {
    const security = fakeSecurity();
    const vault = vaultWith(createMacBackend({ run: security.run, available: true }));
    await vault.save(credentials);
    assert.deepEqual(await vault.read(), credentials);
  }
});

test('macOS Keychain refuses a command line that would be truncated', async () => {
  const security = fakeSecurity();
  const vault = vaultWith(createMacBackend({ run: security.run, available: true }));
  await rejectsWith(vault.save({ username: 'user', password: '密'.repeat(1024) }), 'invalid-input');
  assert.equal(security.calls.length, 0, 'a too long secret must not be cut short and stored');
});

test('macOS Keychain separates a missing item from a keychain failure', async () => {
  const missing = vaultWith(createMacBackend({
    run: fakeSecurity({ hook: line => (line.startsWith('find-generic-password') ? 44 : undefined) }).run,
    available: true
  }));
  assert.equal(await missing.read(), null);
  assert.equal(await missing.exists(), false);
  assert.equal(await missing.remove(), false);

  const failing = vaultWith(createMacBackend({
    run: fakeSecurity({ hook: () => 51 }).run,
    available: true
  }));
  await rejectsWith(failing.read(), 'credential-manager');
  await rejectsWith(failing.exists(), 'credential-manager');
  await rejectsWith(failing.save(ACCOUNT), 'credential-manager');
  await rejectsWith(failing.remove(), 'credential-manager');
});

test('macOS Keychain never reports a cleared vault while an entry survives', async () => {
  const survivor = fakeSecurity({
    hook: line => (line.startsWith('delete-generic-password') ? 0 : undefined)
  });
  const stuck = vaultWith(createMacBackend({ run: survivor.run, available: true }));
  await stuck.save(ACCOUNT);
  await rejectsWith(stuck.remove(), 'credential-manager');

  const duplicated = fakeSecurity();
  const vault = vaultWith(createMacBackend({ run: duplicated.run, available: true }));
  await vault.save(ACCOUNT);
  const id = [...duplicated.items.keys()][0];
  duplicated.items.get(id).push(duplicated.items.get(id)[0]);
  assert.equal(await vault.remove(), true, 'duplicates are deleted until the keychain is empty');
  assert.equal(duplicated.items.size, 0);
  assertNoSecretInArgs(duplicated.calls);
});

test('Secret Service round trip keeps the secret in stdin only', async t => {
  const dir = directory(t);
  const tool = fakeSecretTool();
  const vault = vaultWith(createLinuxBackend({ run: tool.run, available: true }), dir);
  assert.equal(vault.available, true);

  assert.equal(await vault.remove(), false);
  assert.equal(await vault.exists(), false);
  assert.equal(await vault.read(), null);

  await vault.save(ACCOUNT);
  assert.equal(await vault.exists(), true);
  assert.deepEqual(await vault.read(), ACCOUNT);
  assert.deepEqual(readdirSync(dir), [], 'the profile directory must not contain the secret');

  await vault.save({ username: 'second user', password: 'next password' });
  assert.deepEqual(await vault.read(), { username: 'second user', password: 'next password' });

  const other = vaultWith(createLinuxBackend({ run: tool.run, available: true }), directory(t));
  assert.equal(await other.exists(), false, 'another profile directory must not see this credential');

  assert.equal(await vault.remove(), true);
  assert.equal(await vault.remove(), false);
  assert.equal(await vault.exists(), false);
  assert.equal(await vault.read(), null);
  assertNoSecretInArgs(tool.calls);
  assert.equal(tool.items.size, 0);
});

test('Secret Service separates a missing item from a service failure', async () => {
  const missing = vaultWith(createLinuxBackend({ run: fakeSecretTool().run, available: true }));
  assert.equal(await missing.read(), null);
  assert.equal(await missing.exists(), false);
  assert.equal(await missing.remove(), false);

  const broken = vaultWith(createLinuxBackend({
    run: fakeSecretTool({ hook: () => result(1, empty(), Buffer.from('secret-tool: Cannot autolaunch')) }).run,
    available: true
  }));
  await rejectsWith(broken.read(), 'credential-manager');
  await rejectsWith(broken.exists(), 'credential-manager');
  await rejectsWith(broken.save(ACCOUNT), 'credential-manager');
  await rejectsWith(broken.remove(), 'credential-manager');
});

test('Secret Service never reports a cleared vault while an entry survives', async () => {
  const silentClear = fakeSecretTool({ hook: action => (action === 'clear' ? result(0) : undefined) });
  const stuck = vaultWith(createLinuxBackend({ run: silentClear.run, available: true }));
  await stuck.save(ACCOUNT);
  await rejectsWith(stuck.remove(), 'credential-manager');
  assert.equal(await stuck.exists(), true, 'the surviving entry is still reported');

  const failingClear = fakeSecretTool({
    hook: action => (action === 'clear' ? result(1, empty(), Buffer.from('secret-tool: is locked')) : undefined)
  });
  const locked = vaultWith(createLinuxBackend({ run: failingClear.run, available: true }));
  await locked.save(ACCOUNT);
  await rejectsWith(locked.remove(), 'credential-manager');
  assertNoSecretInArgs(failingClear.calls);
});

test('Windows Credential Manager protocol stays on stdin', async () => {
  const calls = [];
  const run = async ({ command, args, input }) => {
    calls.push({ command, args, input });
    assert.equal(command.split(/[\\/]/).pop().toLowerCase(), 'powershell.exe');
    assert(args.includes('-EncodedCommand'), 'the script, not the secret, is encoded in argv');
    const request = JSON.parse(String(input));
    const data = { ok: true, found: true };
    if (request.op === 'read') Object.assign(data, ACCOUNT);
    return result(0, Buffer.from(JSON.stringify(data)));
  };
  const vault = vaultWith(createWindowsBackend({ run, available: true }));
  await vault.save(ACCOUNT);
  assert.deepEqual(await vault.read(), ACCOUNT);
  assert.equal(await vault.exists(), true);
  assert.equal(await vault.remove(), true);
  assertNoSecretInArgs(calls);
  const written = JSON.parse(String(calls[0].input));
  assert.deepEqual(written, { op: 'write', target: written.target, username: ACCOUNT.username, password: ACCOUNT.password });
  assert.match(written.target, /^dsh-ustc-campus\/profile\/v1\/[0-9a-f]{64}$/);
});

test('a failed credential manager answer is a service failure, not a missing item', async () => {
  for (const answer of ['not json', '[]', '{"ok":false}', '{"ok":true}', '{"ok":true,"found":true}']) {
    const vault = vaultWith(createWindowsBackend({
      run: async () => result(0, Buffer.from(answer)),
      available: true
    }));
    await rejectsWith(vault.read(), 'credential-manager');
  }
  const crashed = vaultWith(createWindowsBackend({ run: async () => result(1), available: true }));
  await rejectsWith(crashed.exists(), 'credential-manager');
});

test('credential operations are serialised and survive a failure', async () => {
  const order = [];
  let release;
  const gate = new Promise((resolvePromise) => { release = resolvePromise; });
  const backend = {
    available: true,
    async read() { order.push('read:start'); await gate; order.push('read:end'); return null; },
    async write() { order.push('write'); throw new SchoolVaultError('boom', 'credential-manager'); },
    async exists() { order.push('exists'); return false; },
    async remove() { order.push('remove'); return false; }
  };
  const vault = vaultWith(backend);
  const reading = vault.read();
  const saving = vault.save(ACCOUNT);
  await new Promise((resolvePromise) => { setImmediate(resolvePromise); });
  assert.deepEqual(order, ['read:start'], 'a save must not overtake the running read');
  release();
  assert.equal(await reading, null);
  await rejectsWith(saving, 'credential-manager');
  assert.equal(await vault.exists(), false, 'a failed task must not break the queue');
  assert.deepEqual(order, ['read:start', 'read:end', 'write', 'exists']);
});

test('Windows Credential Manager round trip is isolated per profile directory', { skip: !isWindows }, async t => {
  const dir = directory(t);
  const vault = createSchoolVault(dir);
  t.after(async () => { try { await vault.remove(); } catch { /* best effort cleanup */ } });
  assert.equal(vault.available, true);

  assert.equal(await vault.remove(), false, 'a fresh synthetic target has nothing to delete');
  assert.equal(await vault.exists(), false);
  assert.equal(await vault.read(), null);

  assert.equal(await vault.save(ACCOUNT), undefined);
  assert.equal(await vault.exists(), true);
  assert.deepEqual(await vault.read(), ACCOUNT);
  assert.deepEqual(readdirSync(dir), [], 'the profile directory must not contain the secret');

  await vault.save({ username: 'second user', password: 'next password' });
  assert.deepEqual(await vault.read(), { username: 'second user', password: 'next password' });

  const otherDir = directory(t);
  const other = createSchoolVault(otherDir);
  t.after(async () => { try { await other.remove(); } catch { /* best effort cleanup */ } });
  assert.equal(await other.exists(), false, 'another profile directory must not see this credential');
  assert.equal(await other.read(), null);

  const same = createSchoolVault(join(dir, '.'));
  assert.deepEqual(await same.read(), { username: 'second user', password: 'next password' },
    'equivalent absolute paths share one target');

  assert.equal(await vault.remove(), true);
  assert.equal(await vault.remove(), false);
  assert.equal(await vault.exists(), false);
  assert.equal(await vault.read(), null);
});

test('the real system credential store round trips on this platform', { skip: isWindows || process.env.DSH_VAULT_LIVE !== '1' }, async t => {
  const dir = directory(t);
  const vault = createSchoolVault(dir);
  t.after(async () => { try { await vault.remove(); } catch { /* best effort cleanup */ } });
  if (!vault.available) {
    await rejectsWith(vault.save(ACCOUNT), 'unavailable');
    assert.equal(await vault.read(), null);
    return;
  }
  try {
    await vault.save(ACCOUNT);
    assert.deepEqual(await vault.read(), ACCOUNT);
    assert.equal(await vault.remove(), true);
    assert.equal(await vault.read(), null);
  } catch (error) {
    if (error?.code !== 'credential-manager') throw error;
    t.diagnostic(`system credential store unusable here: ${error.code}`);
  }
  assert.deepEqual(readdirSync(dir), [], 'the profile directory must not contain the secret');
});
