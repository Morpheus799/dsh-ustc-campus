import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { campusApi, faultOf, SOURCE_URL } from './api.mjs';
import { AccountIcon, RefreshIcon } from './icons.jsx';
import { FaultReportButton } from './FaultReportButton.jsx';
import { MdBadge, MdButton, MdDialog, MdStatusBanner, SafeLink } from './ui.jsx';

export function describeSchoolStatus(status) {
  if (!status) return { label: '尚未核对', tone: 'neutral', needsMfa: false };
  const isOtpFailed = status.state === 'pending' && status.reason === 'otp_failed';
  const needsMfa = status.state === 'pending' && (status.reason === 'mfa' || isOtpFailed);
  if (isOtpFailed) return { label: '动态口令验证失败', tone: 'error', needsMfa: true };
  if (needsMfa) return { label: '需要本人验证', tone: 'warning', needsMfa: true };
  if (status.state === 'pending' && status.reason === 'auto') {
    return { label: '正在后台登录', tone: 'primary', needsMfa: false };
  }
  if (status.state === 'signed_out' || status.state === 'expired') {
    if (status.reason === 'credentials') return { label: '凭据未通过', tone: 'error', needsMfa: false };
    if (status.reason === 'otp_failed') return { label: '动态口令验证失败', tone: 'error', needsMfa: false };
    if (status.reason === 'mfa') return { label: '需要二次验证', tone: 'warning', needsMfa: false };
  }
  const map = {
    connected: { label: '已登录', tone: 'success', needsMfa: false },
    pending: { label: '等候本人登录', tone: 'primary', needsMfa: false },
    expired: { label: '登录已失效', tone: 'error', needsMfa: false },
    signed_out: { label: '未登录', tone: 'neutral', needsMfa: false },
    unavailable: { label: '暂无法核对', tone: 'neutral', needsMfa: false },
    unknown: { label: '尚未核对', tone: 'neutral', needsMfa: false }
  };
  return map[status.state] ?? { label: '尚未核对', tone: 'neutral', needsMfa: false };
}

export function AccountStatusPill({ schoolStatus, onClick }) {
  const meta = describeSchoolStatus(schoolStatus);
  let variantClass = '';
  let dotClass = 'uc-status-dot';
  if (schoolStatus?.state === 'connected') {
    variantClass = 'uc-account-pill--connected';
  } else if (meta.needsMfa) {
    variantClass = 'uc-account-pill--mfa';
    dotClass += ' uc-status-dot--pulse';
  } else if (schoolStatus?.state === 'pending') {
    variantClass = 'uc-account-pill--pending';
    dotClass += ' uc-status-dot--pulse';
  } else if (schoolStatus?.state === 'expired') {
    variantClass = 'uc-account-pill--expired';
  }

  return (
    <button
      type="button"
      className={`uc-account-pill ${variantClass}`.trim()}
      onClick={onClick}
      aria-label={`学号登录：${meta.label}`}
      title={`学号登录：${meta.label}`}
    >
      <span className={dotClass} aria-hidden="true" />
      <AccountIcon size={16} />
      <span>{schoolStatus?.state === 'connected' ? '已登录' : meta.label}</span>
    </button>
  );
}

export function SchoolAccountDialog({
  open,
  onClose,
  schoolStatus,
  onStatusUpdate,
  onAccountChanged,
  onWatchPending,
  onReportFault
}) {
  const [credStatus, setCredStatus] = useState(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [browserInstall, setBrowserInstall] = useState(null);
  const [cleanupPending, setCleanupPending] = useState(false);
  const [credError, setCredError] = useState('');
  const [credFault, setCredFault] = useState(null);
  const [statusBanner, setStatusBanner] = useState(null); // { tone, text, fault? }
  const [editing, setEditing] = useState(false);
  const [confirmAction, setConfirmAction] = useState(null); // null | 'forget' | 'logout' | 'remove-totp'
  const [totpMode, setTotpMode] = useState(null); // null | 'choose' | 'code'
  const [totpCodeInput, setTotpCodeInput] = useState('');
  const [totpEnroll, setTotpEnroll] = useState(null);
  const [totpExportUri, setTotpExportUri] = useState('');
  const [totpCopied, setTotpCopied] = useState(false);
  const [totpTesting, setTotpTesting] = useState(false);
  const [totpBanner, setTotpBanner] = useState(null);
  const formId = useId();
  const totpFormId = useId();
  const credCtrlRef = useRef(null);
  const totpPollRef = useRef(null);

  const meta = describeSchoolStatus(schoolStatus);
  const blackboard = schoolStatus?.blackboard;

  const stopTotpPolling = useCallback(() => {
    if (totpPollRef.current) {
      clearInterval(totpPollRef.current);
      totpPollRef.current = null;
    }
  }, []);

  const resetTotpUi = useCallback((clearBanner = true) => {
    setTotpMode(null);
    setTotpCodeInput('');
    setTotpEnroll(null);
    setTotpExportUri('');
    setTotpCopied(false);
    setTotpTesting(false);
    if (clearBanner) setTotpBanner(null);
  }, []);

  const loadCredStatus = useCallback(async (signal) => {
    try {
      const res = await campusApi('school-credential-status', {}, signal);
      if (!signal?.aborted) setCredStatus(res);
      return res;
    } catch (err) {
      if (!signal?.aborted) {
        setCredError(err.message);
        setCredFault(faultOf(err));
      }
      return null;
    }
  }, []);

  const startTotpPolling = useCallback(() => {
    if (totpPollRef.current) return;
    totpPollRef.current = setInterval(async () => {
      try {
        const res = await campusApi('school-totp-enroll-status');
        setTotpEnroll(res);
        if (res?.saved) {
          setTotpBanner({ tone: 'success', text: res.message || '动态口令已获取并保存到系统凭据库。' });
          await loadCredStatus();
        }
        if (!res?.active) {
          stopTotpPolling();
          if (!res?.saved && res?.message) {
            setTotpBanner({ tone: res.state === 'error' ? 'error' : 'warning', text: res.message });
          }
          await loadCredStatus();
        }
      } catch {
        /* retry next tick */
      }
    }, 1500);
  }, [loadCredStatus, stopTotpPolling]);

  useEffect(() => {
    credCtrlRef.current?.abort();
    stopTotpPolling();
    if (!open) {
      setEditing(false);
      setUsername('');
      setPassword('');
      setStatusBanner(null);
      setCredError('');
      setCredFault(null);
      setConfirmAction(null);
      resetTotpUi();
      return undefined;
    }
    setCredStatus(null);
    const controller = new AbortController();
    credCtrlRef.current = controller;
    void loadCredStatus(controller.signal).then((res) => {
      if (!controller.signal.aborted && res?.totpEnrolling) {
        setTotpEnroll({ state: 'pending', active: true, saved: false, message: '请在已打开的浏览器窗口完成动态口令获取。' });
        startTotpPolling();
      }
    });
    return () => {
      controller.abort();
      stopTotpPolling();
    };
  }, [open, loadCredStatus, resetTotpUi, startTotpPolling, stopTotpPolling]);

  const installBrowser = async () => {
    setBrowserInstall({ pending: true, message: '正在下载专用 Chromium，可关闭此窗口。' });
    try {
      const result = await campusApi('school-install-browser', { confirm: true });
      setBrowserInstall(result.ok
        ? { ok: true, message: '专用 Chromium 已安装，请重新登录。' }
        : { message: result.message });
    } catch {
      setBrowserInstall({ message: '未能确认安装结果，请重新登录检查，或安装 Chrome、Edge 后重试。' });
    }
  };

  const signIn = async (manual) => {
    if (browserInstall?.ok) setBrowserInstall(null);
    setBusy(true);
    setStatusBanner({ tone: 'info', text: '正在连接学校…' });
    try {
      const next = await campusApi('school-login', { manual });
      onStatusUpdate?.(next);
      setStatusBanner(null);
      if (next.state === 'pending') onWatchPending?.();
      if (next.state === 'connected') onAccountChanged?.();
    } catch (err) {
      setStatusBanner({ tone: 'error', text: err.message, fault: faultOf(err) });
    } finally {
      setBusy(false);
    }
  };

  const connectBlackboard = async () => {
    setBusy(true);
    setStatusBanner({ tone: 'info', text: '正在打开 Blackboard 学校登录窗口…' });
    try {
      const next = await campusApi('bb-login');
      onStatusUpdate?.(next);
      setStatusBanner(null);
      if (next.blackboard?.interactive) onWatchPending?.();
    } catch (err) {
      setStatusBanner({ tone: 'error', text: err.message, fault: faultOf(err) });
    } finally {
      setBusy(false);
    }
  };

  const recheckSummary = async () => {
    if (browserInstall?.ok) setBrowserInstall(null);
    setBusy(true);
    setStatusBanner({ tone: 'info', text: '正在核对教务课表…' });
    try {
      const next = await campusApi('school-summary');
      onStatusUpdate?.(next);
      setStatusBanner(null);
      onAccountChanged?.();
    } catch (err) {
      setStatusBanner({ tone: 'error', text: err.message, fault: faultOf(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveCredentials = async (event) => {
    event.preventDefault();
    const payload = { username, password };
    setBusy(true);
    setCredError('');
    setCredFault(null);
    try {
      const res = await campusApi('school-credentials-save', payload);
      setCredStatus(res);
      if (res.enabled || res.saved) {
        setUsername('');
        setPassword('');
      }
      if (res.enabled) {
        setEditing(false);
        await signIn(false);
      } else if (res.reason === 'vault_unavailable') {
        setPassword('');
        setCredError('未能写入系统凭据库。请解锁后重新打开此窗口，或使用网页手动登录。');
      } else if (res.reason === 'invalid_input') {
        setCredError('系统凭据库无法保存此学号或密码，请检查长度和格式。');
      } else if (res.available && !res.requiresLogout) {
        setCredError('没有保存凭据，请检查学号和密码后再试。');
      }
    } catch (err) {
      setCredError(err.message);
      setCredFault(faultOf(err));
    } finally {
      setBusy(false);
    }
  };

  const handleForgetCredentials = async () => {
    setBusy(true);
    setCredError('');
    setCredFault(null);
    stopTotpPolling();
    try {
      const res = await campusApi('school-credentials-forget');
      setCredStatus(res);
      setConfirmAction(null);
      resetTotpUi();
    } catch (err) {
      setCredError(err.message);
      setCredFault(faultOf(err));
    } finally {
      setBusy(false);
    }
  };

  const runTotpAction = async (task) => {
    setBusy(true);
    try {
      await task();
    } catch (err) {
      setTotpBanner({ tone: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const handleStartBrowserTotp = () => runTotpAction(async () => {
    setTotpBanner(null);
    setTotpExportUri('');
    setTotpCopied(false);
    const res = await campusApi('school-totp-enroll-browser');
    setTotpMode(null);
    setTotpEnroll(res);
    if (res?.message) setTotpBanner({ tone: res.saved ? 'success' : 'info', text: res.message });
    if (res?.active) startTotpPolling();
    else await loadCredStatus();
  });

  const handleCancelTotpEnroll = () => runTotpAction(async () => {
    stopTotpPolling();
    const res = await campusApi('school-totp-enroll-cancel');
    setTotpEnroll(res);
    setTotpBanner(res?.saved
      ? { tone: 'success', text: res.message || '动态口令已保存到系统凭据库。' }
      : { tone: 'info', text: '已取消浏览器获取动态口令。' });
    await loadCredStatus();
  });

  const handleImportTotpCode = (event) => {
    event.preventDefault();
    return runTotpAction(async () => {
      setTotpBanner(null);
      setTotpExportUri('');
      setTotpCopied(false);
      const res = await campusApi('school-totp-import', { code: totpCodeInput });
      setCredStatus(res);
      setTotpCodeInput('');
      setTotpMode(null);
      setTotpBanner({ tone: 'success', text: '动态口令已导入并保存到系统凭据库。' });
    });
  };

  const handleRemoveTotp = () => runTotpAction(async () => {
    setTotpBanner(null);
    stopTotpPolling();
    const res = await campusApi('school-totp-remove');
    setCredStatus(res);
    setConfirmAction(null);
    resetTotpUi(false);
    setTotpBanner({ tone: 'success', text: '已删除本机系统凭据库中保存的动态口令。' });
  });

  const handleExportTotp = () => runTotpAction(async () => {
    setTotpBanner(null);
    setTotpCopied(false);
    const res = await campusApi('school-totp-export');
    setTotpExportUri(res?.uri ?? '');
  });

  const handleTestTotp = () => runTotpAction(async () => {
    setTotpTesting(true);
    setTotpBanner({ tone: 'info', text: '正在使用独立临时会话触发二次验证并测试动态口令…' });
    try {
      const res = await campusApi('school-totp-test');
      const tone = res?.ok ? (res.triggered2fa ? 'success' : 'warning') : 'error';
      setTotpBanner({ tone, text: res?.message || (res?.ok ? '动态口令测试通过。' : '动态口令测试未通过。') });
    } finally {
      setTotpTesting(false);
    }
  });

  const handleCopyExportUri = async () => {
    if (!totpExportUri) return;
    try {
      await navigator?.clipboard?.writeText?.(totpExportUri);
      setTotpCopied(true);
    } catch {
      setTotpBanner({ tone: 'warning', text: '未能写入剪贴板，请手动选中上方迁移链接复制。' });
    }
  };

  const handleLogout = async () => {
    setBusy(true);
    setStatusBanner(null);
    resetTotpUi();
    stopTotpPolling();
    try {
      const res = await campusApi('school-logout');
      onStatusUpdate?.(res);
      onAccountChanged?.();
      setConfirmAction(null);
      setCleanupPending(!res.credentialsRemoved || !res.cookiesCleared);
      setStatusBanner(
        res.credentialsRemoved && res.cookiesCleared
          ? { tone: 'success', text: '已清除本机保存的凭据和学校登录 Cookie。' }
          : { tone: 'warning', text: '登录已停用，但凭据或 Cookie 未完全清理，请先重试退出再卸载。' }
      );
      await loadCredStatus();
    } catch (err) {
      setStatusBanner({ tone: 'error', text: err.message, fault: faultOf(err) });
    } finally {
      setBusy(false);
    }
  };

  const browserMissing = schoolStatus?.reason === 'browser_missing';
  const detailLine = browserMissing && browserInstall?.ok ? '' : schoolStatus?.message ?? '';
  const statusFault = faultOf(schoolStatus);
  const detailBannerTone = schoolStatus?.reason === 'credentials' || schoolStatus?.reason === 'otp_failed'
    ? 'error'
    : schoolStatus?.reason === 'mfa' || schoolStatus?.reason === 'window_closed' || schoolStatus?.reason === 'timeout'
      ? 'warning'
      : null;

  const credNote = credStatus
    ? credStatus.requiresLogout
      ? '要更换保存的学号，请先退出登录。'
      : !credStatus.available
        ? '系统凭据服务不可用，请使用网页手动登录。'
        : credStatus.enabled
          ? '已保存到本机系统凭据库，自动登录已启用。'
          : credStatus.saved
            ? '已保存，自动登录已暂停。'
            : '尚未保存凭据。'
    : '正在读取凭据状态…';
  const showForm = credStatus?.available && !credStatus.requiresLogout && (!credStatus.saved || editing);
  const canLogOut = ['connected', 'expired', 'pending'].includes(schoolStatus?.state) || credStatus?.requiresLogout
    || cleanupPending || (schoolStatus?.reason === 'logout' && !credStatus?.available);
  const totpSaved = credStatus?.totpSaved === true;
  const totpBoundReady = Boolean(credStatus?.available && credStatus?.saved);
  const totpBadge = !credStatus
    ? { label: '读取中', tone: 'neutral' }
    : !credStatus.available
      ? { label: '凭据库不可用', tone: 'neutral' }
      : !credStatus.saved
        ? { label: '需先保存账号', tone: 'neutral' }
        : totpEnroll?.active && !totpSaved
          ? { label: '获取中', tone: 'primary' }
          : totpSaved
            ? { label: '已导入', tone: 'success' }
            : { label: '未导入', tone: 'neutral' };
  const totpNote = !credStatus
    ? '正在读取动态口令状态…'
    : !credStatus.available
      ? '系统凭据服务不可用，无法保存动态口令。'
      : !credStatus.saved
        ? '动态口令与已保存的学校账号一对一绑定存储。请先保存学号与密码，再为该账号添加动态口令。'
        : totpSaved
          ? '该账号已绑定动态口令（随账号凭据一同保存于本机系统凭据库），遇到二次验证时将自动通过 API 完成登录。'
          : '该账号尚未绑定动态口令。添加后遇到二次验证时将自动通过 API 完成登录。';

  return (
    <MdDialog
      open={open}
      onClose={() => { if (!busy) onClose?.(); }}
      closedBy={busy ? 'none' : 'any'}
      title="学号登录"
      footer={<MdButton variant="tonal" disabled={busy} onClick={onClose}>关闭</MdButton>}
    >
      <p className="uc-muted" style={{ margin: 0 }}>
        仅在二次验证或手动登录时打开学校窗口。选择自动登录后，密码由本机系统凭据库保管。
      </p>

      {/* Current Status Card */}
      <div className="uc-surface-card uc-account-section">
        <div className="uc-account-row uc-account-row--spread">
          <div className="uc-account-row">
            <MdBadge tone={meta.tone}>{meta.label}</MdBadge>
            {schoolStatus?.state === 'connected' && Number.isInteger(schoolStatus?.count) ? (
              <span className="uc-tabular uc-muted" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
                {schoolStatus.count} 个教学班
              </span>
            ) : null}
          </div>
          <MdButton
            variant="text"
            size="sm"
            icon={<RefreshIcon size={15} className={busy ? 'uc-icon-spin' : ''} />}
            disabled={busy}
            onClick={recheckSummary}
          >
            重新核对
          </MdButton>
        </div>
        {detailLine ? (
          detailBannerTone && !statusBanner ? (
            <MdStatusBanner tone={detailBannerTone}>{detailLine}</MdStatusBanner>
          ) : (
            <div style={{ fontSize: 'var(--md-sys-typescale-body-small-size)', color: 'var(--md-sys-color-on-surface-variant)' }}>
              {detailLine}
            </div>
          )
        ) : null}
        {browserMissing ? (
          <div className="uc-account-section" aria-live="polite">
            {browserInstall && <MdStatusBanner tone={browserInstall.pending ? 'info' : browserInstall.ok ? 'success' : 'error'}>
              {browserInstall.message}
            </MdStatusBanner>}
            {!browserInstall?.ok && !browserInstall?.pending ? (
              <>
                <span className="uc-muted">可下载数百 MB 的专用浏览器，仅供校园插件使用，不会更改默认浏览器。</span>
                <MdButton type="button" variant="tonal" disabled={busy} onClick={installBrowser}>下载并安装专用 Chromium</MdButton>
              </>
            ) : null}
          </div>
        ) : null}
        {statusFault && !statusBanner ? (
          <div className="uc-account-row">
            <FaultReportButton fault={statusFault} tool="desktop_school_login" onReportFault={onReportFault} />
          </div>
        ) : null}
        {statusBanner ? (
          <MdStatusBanner
            tone={statusBanner.tone}
            action={<FaultReportButton fault={statusBanner.fault ?? (statusBanner.tone === 'error' ? statusFault : null)} tool="desktop_school_login" onReportFault={onReportFault} />}
          >
            {statusBanner.text}
          </MdStatusBanner>
        ) : null}

        {meta.needsMfa ? (
          <MdButton variant="filled" disabled={busy} onClick={() => signIn(true)}>
            打开学校验证窗口
          </MdButton>
        ) : null}
        {schoolStatus?.state === 'connected' && (blackboard?.state === 'mfa' || blackboard?.state === 'manual') ? (
          <MdButton variant="outlined" disabled={busy} onClick={connectBlackboard}>
            {blackboard.state === 'mfa' ? '打开 Blackboard 验证窗口' : '手动连接 Blackboard'}
          </MdButton>
        ) : null}
      </div>

      {/* Credential Form */}
      <div className="uc-surface-card uc-surface-card--outlined uc-account-section">
        <div className="uc-account-row uc-account-row--spread">
          <strong>自动登录</strong>
          <SafeLink href={SOURCE_URL}>官方课表页</SafeLink>
        </div>

        <div style={{ fontSize: 'var(--md-sys-typescale-body-small-size)', color: 'var(--md-sys-color-on-surface-variant)' }}>
          {credNote}
        </div>

        {credError ? (
          <MdStatusBanner
            tone="error"
            action={<FaultReportButton fault={credFault} tool="desktop_school_login" onReportFault={onReportFault} />}
          >
            {credError}
          </MdStatusBanner>
        ) : null}

        {showForm ? (
          <form id={formId} method="post" onSubmit={handleSaveCredentials} className="uc-account-fields">
            <label className="uc-field">
              <span className="uc-field-label">学号</span>
              <input
                className="uc-input"
                name="username"
                autoComplete="username"
                required
                spellCheck={false}
                autoCapitalize="none"
                autoCorrect="off"
                maxLength={160}
                disabled={busy}
                value={username}
                onChange={(e) => setUsername(e.target.value)}
              />
            </label>
            <label className="uc-field">
              <span className="uc-field-label">密码</span>
              <input
                className="uc-input"
                type="password"
                name="password"
                autoComplete="current-password"
                required
                maxLength={512}
                disabled={busy}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
          </form>
        ) : null}

        <div className="uc-account-row" aria-label="登录方式" role="group">
          {showForm ? (
            <MdButton type="submit" form={formId} variant={meta.needsMfa ? 'tonal' : 'filled'} disabled={busy}>
              保存并自动登录
            </MdButton>
          ) : credStatus?.enabled ? (
            <MdButton variant={meta.needsMfa ? 'tonal' : 'filled'} disabled={busy} onClick={() => signIn(false)}>
              后台重新登录
            </MdButton>
          ) : null}
          {!meta.needsMfa ? (
            <MdButton variant="outlined" disabled={busy} onClick={() => signIn(true)}>
              网页手动登录
            </MdButton>
          ) : null}
          {credStatus?.saved && !credStatus.requiresLogout ? (
            <MdButton variant="text" disabled={busy} onClick={() => {
              setUsername('');
              setPassword('');
              setEditing(!editing);
            }} aria-expanded={Boolean(showForm)}>
              {editing ? '取消更换' : '更换凭据'}
            </MdButton>
          ) : null}
        </div>

        {/* Account-bound Dynamic OTP (TOTP) section */}
        <div
          className="uc-account-section"
          style={{ borderTop: '1px solid var(--md-sys-color-outline-variant)', paddingTop: 12, marginTop: 4 }}
        >
          <div className="uc-account-row uc-account-row--spread">
            <strong>账号动态口令（OTP）</strong>
            <MdBadge tone={totpBadge.tone}>{totpBadge.label}</MdBadge>
          </div>

          <div style={{ fontSize: 'var(--md-sys-typescale-body-small-size)', color: 'var(--md-sys-color-on-surface-variant)' }}>
            {totpNote}
          </div>

          {totpBanner ? (
            <MdStatusBanner tone={totpBanner.tone}>{totpBanner.text}</MdStatusBanner>
          ) : null}

          {totpBoundReady && !totpSaved ? (
            totpEnroll?.active ? (
              <div className="uc-account-row">
                <MdButton variant="outlined" disabled={busy} onClick={handleCancelTotpEnroll}>
                  取消获取
                </MdButton>
              </div>
            ) : totpMode === null ? (
              <div className="uc-account-row">
                <MdButton
                  variant="tonal"
                  disabled={busy}
                  onClick={() => {
                    setTotpBanner(null);
                    setTotpMode('choose');
                  }}
                >
                  添加 OTP
                </MdButton>
              </div>
            ) : totpMode === 'choose' ? (
              <div className="uc-account-row" role="group" aria-label="添加 OTP 方式">
                <MdButton variant="filled" disabled={busy} onClick={handleStartBrowserTotp}>
                  通过浏览器获取
                </MdButton>
                <MdButton
                  variant="outlined"
                  disabled={busy}
                  onClick={() => {
                    setTotpBanner(null);
                    setTotpMode('code');
                  }}
                >
                  通过 OTP 代码获取
                </MdButton>
                <MdButton variant="text" disabled={busy} onClick={() => setTotpMode(null)}>
                  取消
                </MdButton>
              </div>
            ) : (
              <form id={totpFormId} onSubmit={handleImportTotpCode} className="uc-account-fields">
                <label className="uc-field">
                  <span className="uc-field-label">OTP 代码或密钥</span>
                  <input
                    className="uc-input"
                    name="totpCode"
                    autoComplete="off"
                    required
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                    placeholder="otpauth://、仅含一条记录的 otpauth-migration:// 或 Base32 密钥"
                    disabled={busy}
                    value={totpCodeInput}
                    onChange={(e) => setTotpCodeInput(e.target.value)}
                  />
                </label>
                <span className="uc-muted" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
                  支持 otpauth://、仅含一条记录的 otpauth-migration:// 迁移链接或直接输入 Base32 密钥。
                </span>
                <div className="uc-account-row">
                  <MdButton type="submit" form={totpFormId} variant="filled" disabled={busy}>
                    确认导入
                  </MdButton>
                  <MdButton
                    variant="text"
                    disabled={busy}
                    onClick={() => {
                      setTotpCodeInput('');
                      setTotpBanner(null);
                      setTotpMode('choose');
                    }}
                  >
                    返回
                  </MdButton>
                </div>
              </form>
            )
          ) : null}

          {totpBoundReady && totpSaved ? (
            <>
              {confirmAction === 'remove-totp' ? (
                <div className="uc-surface-card" style={{ padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <span style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
                    确定删除当前账号绑定的动态口令？账号和密码将继续保留。
                  </span>
                  <div className="uc-account-row">
                    <MdButton variant="text" size="sm" disabled={busy} onClick={() => setConfirmAction(null)}>
                      取消
                    </MdButton>
                    <MdButton variant="danger" size="sm" disabled={busy} onClick={() => void handleRemoveTotp()}>
                      确认删除 OTP
                    </MdButton>
                  </div>
                </div>
              ) : (
                <div className="uc-account-row" role="group" aria-label="动态口令管理">
                  <MdButton variant="tonal" disabled={busy} onClick={handleTestTotp}>
                    {totpTesting ? '测试中…' : '测试 OTP'}
                  </MdButton>
                  <MdButton variant="outlined" disabled={busy} onClick={handleExportTotp}>
                    导出 OTP
                  </MdButton>
                  <MdButton variant="text" className="uc-account-danger" disabled={busy} onClick={() => setConfirmAction('remove-totp')}>
                    删除 OTP
                  </MdButton>
                </div>
              )}
              {totpExportUri ? (
                <div className="uc-account-fields">
                  <label className="uc-field">
                    <span className="uc-field-label">导出链接（otpauth-migration://）</span>
                    <input
                      className="uc-input"
                      readOnly
                      spellCheck={false}
                      value={totpExportUri}
                      onFocus={(e) => e.target?.select?.()}
                    />
                  </label>
                  <span className="uc-muted" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
                    导出格式为 Google Authenticator 兼容的 otpauth-migration:// 迁移链接，包含密钥，使用后请及时隐藏。
                  </span>
                  <div className="uc-account-row">
                    <MdButton variant="tonal" size="sm" onClick={handleCopyExportUri}>
                      {totpCopied ? '已复制' : '复制链接'}
                    </MdButton>
                    <MdButton
                      variant="text"
                      size="sm"
                      onClick={() => {
                        setTotpExportUri('');
                        setTotpCopied(false);
                      }}
                    >
                      隐藏
                    </MdButton>
                  </div>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      </div>

      {credStatus?.saved || canLogOut ? (
        <div className="uc-account-section uc-account-management" aria-label="凭据和会话管理" role="group">
          {confirmAction === 'forget' || confirmAction === 'logout' ? (
            <div className="uc-surface-card" style={{ padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 8 }}>
              <span style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
                {confirmAction === 'forget'
                  ? '确定删除本机系统凭据库中保存的学号、密码及绑定的动态口令？'
                  : '确定退出当前学校账号并清除登录会话？'}
              </span>
              <div className="uc-account-row">
                <MdButton variant="text" size="sm" disabled={busy} onClick={() => setConfirmAction(null)}>
                  取消
                </MdButton>
                <MdButton
                  variant="danger"
                  size="sm"
                  disabled={busy}
                  onClick={() => void (confirmAction === 'forget' ? handleForgetCredentials() : handleLogout())}
                >
                  {confirmAction === 'forget' ? '确认删除凭据' : '确认退出登录'}
                </MdButton>
              </div>
            </div>
          ) : (
            <div className="uc-account-row">
              {credStatus?.saved ? (
                <MdButton variant="text" disabled={busy} onClick={() => setConfirmAction('forget')}>
                  删除已保存凭据
                </MdButton>
              ) : null}
              {canLogOut ? (
                <MdButton variant="text" className="uc-account-danger" disabled={busy} onClick={() => setConfirmAction('logout')}>
                  {cleanupPending ? '重试退出登录' : '退出登录'}
                </MdButton>
              ) : null}
            </div>
          )}
        </div>
      ) : null}
    </MdDialog>
  );
}
