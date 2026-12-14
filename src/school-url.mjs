/**
 * Fixed school hosts, the URL predicates and the coded error every school
 * module shares.  This is the leaf module: nothing here touches a browser, a
 * session or stored state.
 *
 * Only the registrable school domain (`ustc.edu.cn`, eTLD+1) is official, and
 * lookalike hosts such as `evilustc.edu.cn` or `jw.ustc.edu.cn.evil.example`
 * are rejected.
 */

export const SCHOOL_ORIGIN = 'https://jw.ustc.edu.cn';
export const SCHOOL_SOURCE = `${SCHOOL_ORIGIN}/for-std/course-table`;

export const OFFICIAL_DOMAIN = 'ustc.edu.cn';
export const JW_HOST = 'jw.ustc.edu.cn';
export const CAS_HOST = 'id.ustc.edu.cn';
export const CAS_LOGIN_PATH = '/cas/login';

export function officialHost(host) {
  const value = String(host ?? '').toLowerCase();
  return value === OFFICIAL_DOMAIN || value.endsWith(`.${OFFICIAL_DOMAIN}`);
}

export function parseUrl(raw) {
  try {
    const url = new URL(String(raw));
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

export function isLoginPath(path) {
  return /^\/(?:login|signin|sign-in|home)(?:\/|$)/i.test(path) || /\/login(?:\/|$)/i.test(path);
}

/** An error carrying only a fixed code and fixed text, never upstream content. */
export function accessError(code, message) {
  return Object.assign(new Error(message), { code });
}

/** The one exact CAS login page: https://id.ustc.edu.cn/cas/login, nothing else. */
export function exactLoginUrl(raw) {
  const url = raw instanceof URL ? raw : parseUrl(raw);
  return Boolean(
    url
    && url.protocol === 'https:'
    && url.hostname === CAS_HOST
    && !url.port
    && !url.username
    && !url.password
    && url.pathname === CAS_LOGIN_PATH
  );
}
