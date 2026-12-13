import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import {
  SchoolVaultError,
  TARGET_PREFIX,
  unavailableError,
  validateCredentials
} from './school-vault-core.mjs';
import { createLinuxBackend } from './school-vault-linux.mjs';
import { createMacBackend } from './school-vault-macos.mjs';
import { createWindowsBackend } from './school-vault-windows.mjs';

export { SchoolVaultError } from './school-vault-core.mjs';

const BACKENDS = {
  win32: createWindowsBackend,
  darwin: createMacBackend,
  linux: createLinuxBackend
};

const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/**
 * Create a credential vault bound to one absolute profile directory.
 * The stored item is keyed by a hash of that directory, so two profiles never
 * share a stored school password.  No credential is written to the profile
 * directory itself, and none ever reaches a process argument, the environment
 * or a temporary file.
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
    return call('read');
  }

  async function save(value) {
    if (!available) throw unavailableError();
    const credentials = validateCredentials(value);
    await call('write', credentials);
  }

  async function remove() {
    if (!available) throw unavailableError();
    return call('remove');
  }

  async function exists() {
    if (!available) return false;
    return call('exists');
  }

  return Object.freeze({ available, read, save, remove, exists });
}
