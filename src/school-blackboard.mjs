import { accessError, CAS_HOST, exactLoginUrl, parseUrl } from './school-url.mjs';

/**
 * Blackboard's own sign-in, independent of any session state: the fixed
 * official targets, which URLs count as that sign-in, and the coded errors a
 * caller sees while it is pending, blocked or unfinished.  Nothing here reads
 * credentials, cookies or a browser; the school session drives the window.
 */

export const BB_ORIGIN = 'https://www.bb.ustc.edu.cn';
export const BB_AUTH_ORIGINS = new Set([BB_ORIGIN, 'https://bb.ustc.edu.cn', 'https://passport.ustc.edu.cn', `https://${CAS_HOST}`]);
const BB_PORTAL_PATH = '/webapps/portal/frameset.jsp';
const BB_CALLBACK_PATH = '/webapps/bb-SSOIntegrationDemo-BBLEARN/execute/authValidate/customLogin';
const bbCallback = new URL(BB_CALLBACK_PATH, BB_ORIGIN);
bbCallback.searchParams.set('returnUrl', `${BB_ORIGIN}${BB_PORTAL_PATH}`);
bbCallback.searchParams.set('authProviderId', '_103_1');
export const bbLoginUrl = new URL('https://passport.ustc.edu.cn/login');
bbLoginUrl.searchParams.set('service', bbCallback.href);
export const bbPortalUrl = `${BB_ORIGIN}${BB_PORTAL_PATH}`;
export const BB_GATEWAY_PATH = '/nginx_auth/';
const BB_GATEWAY_LOGIN_PATH = `${BB_GATEWAY_PATH}login.php`;
// The official gateway's Login link encodes the original BB destination as hex.
export const bbGatewayLoginUrl = `${BB_ORIGIN}${BB_GATEWAY_LOGIN_PATH}?next=${Buffer.from(bbPortalUrl).toString('hex')}`;
export const BB_RECOVERY_TIMEOUT_MS = 10_000;
export const BB_REJECTED_CREDENTIALS_BACKOFF_MS = 60_000;

export const bbAuthMessages = {
  pending: '正在连接 Blackboard，请稍后再试。',
  mfa: 'Blackboard 需要本人完成学校验证。请在校园页的「学号登录」里打开 Blackboard 验证窗口。',
  expired: 'Blackboard 的官方认证未完成，本次操作没有完成。教务账号仍已连接。',
  credentials: '学校未接受保存的凭据，无法自动连接 Blackboard。请核对保存的学号和密码。',
  manual: '没有可用的自动登录凭据。可在校园页手动连接 Blackboard。'
};

export function isBlackboardPortal(url) {
  return url && [BB_ORIGIN, 'https://bb.ustc.edu.cn'].includes(url.origin)
    && (url.pathname === BB_PORTAL_PATH || url.pathname === '/webapps/portal/execute/tabs/tabAction');
}

export function isBlackboardCas(url) {
  if (!exactLoginUrl(url)) return false;
  const service = parseUrl(url.searchParams.get('service'));
  if (service?.href === bbGatewayLoginUrl) return true;
  // The only credential-bearing service is Blackboard's configured provider.
  return service?.origin === BB_ORIGIN && service.pathname === BB_CALLBACK_PATH
    && service.searchParams.get('returnUrl') === `${BB_ORIGIN}${BB_PORTAL_PATH}`
    && service.searchParams.get('authProviderId') === '_103_1';
}

export function blackboardAuthError(state) {
  return accessError({ pending: 'BB_LOGIN_PENDING', mfa: 'BB_MFA_REQUIRED' }[state] ?? 'BB_SESSION_EXPIRED', bbAuthMessages[state]);
}
