import { existsSync } from 'node:fs';
import {
  SchoolVaultError,
  decodeCredentials,
  encodeCredentials,
  managerError,
  runProcess
} from './school-vault-core.mjs';

export const SECURITY_PATH = '/usr/bin/security';
// Non-secret identity of the generic-password item; the school account and
// password both live inside the item's secret data.
export const KEYCHAIN_ACCOUNT = 'dsh-ustc-campus';
// `security -i` reads one command per line from stdin into a fixed 4096-byte
// buffer, so a longer line would be truncated and store a wrong credential.
const MAX_COMMAND_LINE = 4096;
// errSecItemNotFound (-25300) as the process exit status.
const NOT_FOUND = 44;
const MAX_DELETE_ATTEMPTS = 8;

const tooLongError = () => new SchoolVaultError('学号或密码过长，无法写入 macOS 钥匙串', 'invalid-input');

// `security find-generic-password -w` prints non-printable data as hex.  The
// stored blob is JSON and therefore always starts with `{"username":"`, which
// contains non-hex characters, so raw output can never be mistaken for hex.
function parseStored(stdout) {
  let bytes = stdout;
  if (bytes.length > 0 && bytes[bytes.length - 1] === 0x0a) bytes = bytes.subarray(0, -1);
  if (bytes.length === 0) throw managerError();
  const text = bytes.toString('latin1');
  if (text.length % 2 === 0 && /^[0-9a-f]+$/.test(text)) bytes = Buffer.from(text, 'hex');
  try { return decodeCredentials(bytes); } catch { throw managerError(); }
}

/**
 * macOS Keychain through `/usr/bin/security`.  Every command is a fixed line
 * fed to `security -i` on stdin; the secret is hex-encoded in that line and
 * never appears in argv, the environment or a file.
 */
export function createMacBackend({
  run = runProcess,
  available = existsSync(SECURITY_PATH),
  securityPath = SECURITY_PATH
} = {}) {
  const command = async line => {
    const { code, stdout } = await run({
      command: securityPath,
      args: ['-i', '-q'],
      input: `${line}\n`
    });
    return { code, stdout };
  };
  const exists = async service => {
    const { code } = await command(`find-generic-password -s ${service} -a ${KEYCHAIN_ACCOUNT}`);
    if (code === 0) return true;
    if (code === NOT_FOUND) return false;
    throw managerError();
  };

  return {
    available,
    async read(service) {
      const { code, stdout } = await command(`find-generic-password -s ${service} -a ${KEYCHAIN_ACCOUNT} -w`);
      if (code === NOT_FOUND) return null;
      if (code !== 0) throw managerError();
      return parseStored(stdout);
    },
    async write(service, credentials) {
      const line = `add-generic-password -U -s ${service} -a ${KEYCHAIN_ACCOUNT} -X ${encodeCredentials(credentials).toString('hex')}`;
      if (line.length >= MAX_COMMAND_LINE) throw tooLongError();
      const { code } = await command(line);
      if (code !== 0) throw managerError();
    },
    exists,
    async remove(service) {
      let removed = false;
      // A duplicated item leaves the older copy behind; delete until the
      // keychain reports nothing left.
      for (let attempt = 0; attempt < MAX_DELETE_ATTEMPTS; attempt += 1) {
        const { code } = await command(`delete-generic-password -s ${service} -a ${KEYCHAIN_ACCOUNT}`);
        if (code === 0) { removed = true; continue; }
        if (code === NOT_FOUND) break;
        throw managerError();
      }
      // Never report a cleared vault while an entry survives.
      if (await exists(service)) throw managerError();
      return removed;
    }
  };
}
