import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { decodeCredentials, encodeCredentials, managerError, runProcess } from './school-vault-core.mjs';

export const SECRET_TOOL = 'secret-tool';
export const ITEM_LABEL = 'dsh-ustc-campus';
// Non-secret lookup attributes; the school account and password both live in
// the item's secret value.
export const ATTRIBUTE_ACCOUNT = 'dsh-ustc-campus';
// `secret-tool` exits 1 without any message when nothing matches; a real
// failure always prints a reason on stderr.
const SILENT_MISS = 1;

export function secretToolPath() {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, SECRET_TOOL);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Linux Secret Service through libsecret's `secret-tool`.  The secret is piped
 * to `secret-tool store` on stdin; lookup and clear only carry non-secret
 * attributes in argv.
 */
export function createLinuxBackend({
  run = runProcess,
  available = secretToolPath() !== null,
  secretTool = secretToolPath() ?? SECRET_TOOL
} = {}) {
  const attributes = service => ['service', service, 'account', ATTRIBUTE_ACCOUNT];
  const call = async (args, input = '') => {
    const { code, stdout, stderr } = await run({ command: secretTool, args, input, captureStderr: true });
    return { code, stdout, stderr: stderr.toString('utf8') };
  };
  const isSilentMiss = ({ code, stderr }) => code === SILENT_MISS && stderr.trim() === '';
  const lookup = async service => {
    const result = await call(['lookup', ...attributes(service)]);
    if (result.code === 0) return result.stdout;
    if (isSilentMiss(result)) return null;
    throw managerError();
  };

  return {
    available,
    async read(service) {
      const bytes = await lookup(service);
      if (bytes === null) return null;
      try { return decodeCredentials(bytes); } catch { throw managerError(); }
    },
    async exists(service) {
      return (await lookup(service)) !== null;
    },
    async write(service, credentials) {
      const result = await call(
        ['store', `--label=${ITEM_LABEL}`, ...attributes(service)],
        encodeCredentials(credentials)
      );
      if (result.code !== 0) throw managerError();
    },
    async remove(service) {
      const found = (await lookup(service)) !== null;
      const result = await call(['clear', ...attributes(service)]);
      if (result.code !== 0 && !isSilentMiss(result)) throw managerError();
      // Never report a cleared vault while an entry survives.
      if ((await lookup(service)) !== null) throw managerError();
      return found;
    }
  };
}
