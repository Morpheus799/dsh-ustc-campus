import { spawn } from 'node:child_process';

export class SchoolVaultError extends Error {
  constructor(message, code = 'vault') {
    super(message);
    this.name = 'SchoolVaultError';
    this.code = code;
  }
}

export const TARGET_PREFIX = 'dsh-ustc-campus/profile/v1/';
export const TIMEOUT_MS = 15_000;
export const MAX_OUTPUT_BYTES = 64 * 1024;
export const MAX_USERNAME = 512;
export const MAX_PASSWORD = 1024;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

// Messages never repeat tool output, so a stored credential cannot leak through
// an error surfaced to the user.
export const managerError = () => new SchoolVaultError('无法访问系统凭据库', 'credential-manager');
export const unavailableError = () => new SchoolVaultError('当前系统没有可用的系统凭据库', 'unavailable');
export const invalidError = () => new SchoolVaultError('用户名或密码格式无效', 'invalid-input');
export const timeoutError = () => new SchoolVaultError('系统凭据库响应超时', 'timeout');

export function validateCredentials(value) {
  try {
    if (value == null || typeof value !== 'object' || Array.isArray(value)) throw invalidError();
    const { username, password } = value;
    if (typeof username !== 'string' || typeof password !== 'string') throw invalidError();
    if (!username || username.length > MAX_USERNAME || CONTROL_RE.test(username)) throw invalidError();
    if (!password || password.length > MAX_PASSWORD || CONTROL_RE.test(password)) throw invalidError();
    return { username, password };
  } catch {
    throw invalidError();
  }
}

/** One self-describing blob for backends that keep a single secret per item. */
export function encodeCredentials(credentials) {
  return Buffer.from(JSON.stringify({ username: credentials.username, password: credentials.password }), 'utf8');
}

export function decodeCredentials(bytes) {
  return validateCredentials(JSON.parse(Buffer.from(bytes).toString('utf8')));
}

/**
 * Run one credential tool.  The credential only ever travels through the
 * child's stdin/stdout pipes: nothing secret is passed in `args`, the
 * environment or a temporary file.
 */
export function runProcess({
  command,
  args,
  input = '',
  captureStderr = false,
  timeoutMs = TIMEOUT_MS,
  maxOutputBytes = MAX_OUTPUT_BYTES
}) {
  return new Promise((resolvePromise, rejectPromise) => {
    let child;
    try {
      child = spawn(command, args, {
        windowsHide: true,
        stdio: ['pipe', 'pipe', captureStderr ? 'pipe' : 'ignore']
      });
    } catch {
      rejectPromise(managerError());
      return;
    }

    let settled = false;
    let size = 0;
    let timer;
    const stdout = [];
    const stderr = [];
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        try { child.kill(); } catch { /* process already gone */ }
        try { child.stdin.destroy(); } catch { /* already closed */ }
        rejectPromise(error);
        return;
      }
      resolvePromise(value);
    };
    timer = setTimeout(() => finish(timeoutError()), timeoutMs);
    const collect = chunks => chunk => {
      if (settled) return;
      size += chunk.length;
      if (size > maxOutputBytes) { finish(managerError()); return; }
      chunks.push(chunk);
    };

    child.stdout.on('data', collect(stdout));
    if (captureStderr) child.stderr.on('data', collect(stderr));
    child.on('error', () => finish(managerError()));
    child.on('close', code => finish(null, {
      code,
      stdout: Buffer.concat(stdout),
      stderr: Buffer.concat(stderr)
    }));
    child.stdin.on('error', () => finish(managerError()));
    try { child.stdin.end(input); } catch { finish(managerError()); }
  });
}
