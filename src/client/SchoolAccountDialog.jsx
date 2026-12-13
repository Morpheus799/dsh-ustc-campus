import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { campusApi, faultOf, SOURCE_URL } from './api.mjs';
import { AccountIcon, RefreshIcon } from './icons.jsx';
import { FaultReportButton } from './FaultReportButton.jsx';
import { MdBadge, MdButton, MdDialog, MdStatusBanner, SafeLink } from './ui.jsx';

export function describeSchoolStatus(status) {
  if (!status) return { label: '尚未核对', tone: 'neutral', needsMfa: false };
  const needsMfa = status.state === 'pending' && status.reason === 'mfa';
  if (needsMfa) return { label: '需要本人验证', tone: 'warning', needsMfa: true };
  if (status.state === 'pending' && status.reason === 'auto') {
    return { label: '正在后台登录', tone: 'primary', needsMfa: false };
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
  const [credError, setCredError] = useState('');
  const [credFault, setCredFault] = useState(null);
  const [statusBanner, setStatusBanner] = useState(null); // { tone, text, fault? }
  const [editing, setEditing] = useState(false);
  const [confirmAction, setConfirmAction] = useState(null); // null | 'forget' | 'logout'
  const formId = useId();
  const credCtrlRef = useRef(null);

  const meta = describeSchoolStatus(schoolStatus);
  const blackboard = schoolStatus?.blackboard;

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

  useEffect(() => {
    credCtrlRef.current?.abort();
    if (!open) {
      setEditing(false);
      setUsername('');
      setPassword('');
      setStatusBanner(null);
      setCredError('');
      setCredFault(null);
      setConfirmAction(null);
      return undefined;
    }
    setCredStatus(null);
    const controller = new AbortController();
    credCtrlRef.current = controller;
    void loadCredStatus(controller.signal);
    return () => controller.abort();
  }, [open, loadCredStatus]);

  const signIn = async (manual) => {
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
    try {
      const res = await campusApi('school-credentials-forget');
      setCredStatus(res);
      setConfirmAction(null);
    } catch (err) {
      setCredError(err.message);
      setCredFault(faultOf(err));
    } finally {
      setBusy(false);
    }
  };

  const handleLogout = async () => {
    setBusy(true);
    setStatusBanner(null);
    try {
      const res = await campusApi('school-logout');
      onStatusUpdate?.(res);
      onAccountChanged?.();
      setConfirmAction(null);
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

  const detailLine = schoolStatus?.message ?? '';
  const statusFault = faultOf(schoolStatus);

  const credNote = credStatus
    ? credStatus.requiresLogout
      ? '要更换保存的学号，请先退出登录。'
      : !credStatus.available
        ? '现在无法访问 Windows 凭据管理器。'
        : credStatus.enabled
          ? '已保存到 Windows 凭据管理器，自动登录已启用。'
          : credStatus.saved
            ? '已保存，自动登录已暂停。'
            : '尚未保存凭据。'
    : '正在读取凭据状态…';
  const showForm = credStatus?.available && !credStatus.requiresLogout && (!credStatus.saved || editing);
  const canLogOut = ['connected', 'expired', 'pending'].includes(schoolStatus?.state) || credStatus?.requiresLogout;

  return (
    <MdDialog
      open={open}
      onClose={() => { if (!busy) onClose?.(); }}
      closedBy={busy ? 'none' : 'any'}
      title="学号登录"
      footer={<MdButton variant="tonal" disabled={busy} onClick={onClose}>关闭</MdButton>}
    >
      <p className="uc-muted" style={{ margin: 0 }}>
        学校浏览器平时在后台静默运行，仅遇到二次验证或手动登录时才弹出学校窗口。密码仅保存在本机 Windows 凭据管理器。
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
          <div style={{ fontSize: 'var(--md-sys-typescale-body-small-size)', color: 'var(--md-sys-color-on-surface-variant)' }}>
            {detailLine}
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
      </div>

      {credStatus?.saved || canLogOut ? (
        <div className="uc-account-section uc-account-management" aria-label="凭据和会话管理" role="group">
          {confirmAction ? (
            <div className="uc-surface-card" style={{ padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 8 }}>
              <span style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
                {confirmAction === 'forget'
                  ? '确定删除本机 Windows 凭据管理器中保存的学号与密码？'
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
                  退出登录
                </MdButton>
              ) : null}
            </div>
          )}
        </div>
      ) : null}
    </MdDialog>
  );
}
