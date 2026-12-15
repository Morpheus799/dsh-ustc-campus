import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import {
  SchoolVaultError,
  TARGET_PREFIX,
  managerError,
  unavailableError,
  validateCredentials
} from './school-vault-core.mjs';
import { validateTotpConfig } from './school-totp.mjs';
import { createLinuxBackend } from './school-vault-linux.mjs';
import { createMacBackend } from './school-vault-macos.mjs';
import { createWindowsBackend } from './school-vault-windows.mjs';

export { SchoolVaultError } from './school-vault-core.mjs';

const ACCOUNT_ENVELOPE_TAG = 'dsh-ustc-campus:account-v2';

const BACKENDS = {
  win32: createWindowsBackend,
  darwin: createMacBackend,
  linux: createLinuxBackend
};

const CONTROL_RE = /[\u0000-\u001f\u007f]/;

function normalizeTotpInput(value) {
  try {
    return validateTotpConfig(value);
  } catch (error) {
    throw new SchoolVaultError(error?.message || '动态口令格式无效', 'invalid-input');
  }
}

function encodeAccountSecret(password, totp) {
  if (!totp) return password;
  return JSON.stringify({ _dsh: ACCOUNT_ENVELOPE_TAG, p: password, t: totp });
}

function decodeAccountSecret(rawPassword) {
  if (typeof rawPassword === 'string' && rawPassword.startsWith(`{"_dsh":"${ACCOUNT_ENVELOPE_TAG}"`)) {
    try {
      const parsed = JSON.parse(rawPassword);
      if (parsed && parsed._dsh === ACCOUNT_ENVELOPE_TAG && typeof parsed.p === 'string' && parsed.p.length > 0 && parsed.t) {
        return { password: parsed.p, totp: validateTotpConfig(parsed.t) };
      }
    } catch {
      throw managerError();
    }
  }
  return { password: rawPassword, totp: null };
}

/**
 * Create a credential vault bound to one absolute profile directory.
 * The stored item is keyed by a hash of that directory, so two profiles never
 * share a stored school password.  An optional TOTP configuration is embedded
 * inside the same per-account vault entry, so one OTP always belongs to one
 * saved account and is removed atomically with that account.  No credential is
 * written to the profile directory itself, and none ever reaches a process
 * argument, the environment or a temporary file.
 *
 * @param {string} dir profile directory
 * @param {object} [options]
 * @param {string} [options.platform] platform to bind to (tests)
 * @param {Function} [options.run] credential-tool runner (tests)
 * @param {Record<string, Function>} [options.backends] backend factories (tests)
 */
export function createSchoolVault(dir, { platform = process.platform, run, backends = BACKENDS } = {}) {
  if (typeof dir !== 'string' || !dir.trim() || CONTROL_RE.test(dir)) {
    throw new SchoolVaultError('配置目录无效', 'invalid-directory');
  }
  let absolute;
  try { absolute = resolve(dir); }
  catch { throw new SchoolVaultError('配置目录无效', 'invalid-directory'); }
  const normalised = platform === 'win32' ? absolute.toLowerCase() : absolute;
  const service = `${TARGET_PREFIX}${createHash('sha256').update(normalised).digest('hex')}`;
  const factory = backends[platform];
  const backend = typeof factory === 'function' ? factory(run ? { run } : {}) : null;
  const available = Boolean(backend && backend.available);

  // Credential operations are serialised so a save followed by a read in the
  // same turn cannot race.  A failed task does not break the queue.
  let tail = Promise.resolve();
  const enqueue = task => {
    const next = tail.then(task, task);
    tail = next.then(() => undefined, () => undefined);
    return next;
  };
  const call = (op, payload) => enqueue(() => backend[op](service, payload));

  async function read() {
    if (!available) return null;
    const stored = await call('read');
    if (!stored) return null;
    const { password } = decodeAccountSecret(stored.password);
    return { username: stored.username, password };
  }

  async function save(value) {
    if (!available) throw unavailableError();
    const credentials = validateCredentials(value);
    const totp = value?.totp != null ? normalizeTotpInput(value.totp) : null;
    const payload = totp
      ? validateCredentials({ username: credentials.username, password: encodeAccountSecret(credentials.password, totp) })
      : credentials;
    await call('write', payload);
  }

  async function remove() {
    if (!available) throw unavailableError();
    return call('remove');
  }

  async function exists() {
    if (!available) return false;
    return call('exists');
  }

  async function readTotp() {
    if (!available) return null;
    const stored = await call('read');
    if (!stored) return null;
    return decodeAccountSecret(stored.password).totp;
  }

  async function saveTotp(value) {
    if (!available) throw unavailableError();
    const normalized = normalizeTotpInput(value);
    await enqueue(async () => {
      const stored = await backend.read(service);
      if (!stored) {
        throw new SchoolVaultError('请先保存学校账号和密码，再绑定动态口令', 'account-required');
      }
      const { password } = decodeAccountSecret(stored.password);
      const boundTotp = { ...normalized, name: normalized.name || stored.username.slice(0, 64) };
      const payload = validateCredentials({
        username: stored.username,
        password: encodeAccountSecret(password, boundTotp)
      });
      await backend.write(service, payload);
    });
  }

  async function removeTotp() {
    if (!available) throw unavailableError();
    return enqueue(async () => {
      const stored = await backend.read(service);
      if (!stored) return false;
      const { password, totp } = decodeAccountSecret(stored.password);
      if (!totp) return false;
      await backend.write(service, validateCredentials({ username: stored.username, password }));
      return true;
    });
  }

  async function existsTotp() {
    if (!available) return false;
    return (await readTotp()) !== null;
  }

  return Object.freeze({
    available,
    read,
    save,
    remove,
    exists,
    readTotp,
    saveTotp,
    removeTotp,
    existsTotp
  });
}
