import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ensureCampusStyles } from '../material.mjs';
import {
  campusApi,
  getNavOrder,
  readStoredInterests, writeStoredInterests,
  getResolvedTheme,
  getThemePalette,
  getThemePreference,
  saveNavOrder,
  SNACKBAR_DURATION_MS,
  subscribeCampusResult,
  subscribeTheme,
  takePendingCampusResult
} from './api.mjs';
import { AgendaView } from './AgendaView.jsx';
import { AppearanceSettings } from './AppearanceSettings.jsx';
import { BbUploadDialog, LibraryBookingDialog } from './DeepLinkDialogs.jsx';
import { FeedView } from './FeedView.jsx';
import {
  CalendarIcon,
  NewspaperIcon,
  NotifAiIcon,
  ServicesIcon
} from './icons.jsx';
import { NotifAiView } from './NotifAiView.jsx';
import { PluginInfoDrawer } from './PluginInfoDrawer.jsx';
import { AccountStatusPill, SchoolAccountDialog } from './SchoolAccountDialog.jsx';
import { ServicesView } from './ServicesView.jsx';
import { MdSnackbar } from './ui.jsx';
import { WorkbenchNav } from './WorkbenchNav.jsx';

const NAV_ITEMS = {
  agenda: { label: '日程', subtitle: '北京时间 · 周历与待办', icon: CalendarIcon },
  feed: { label: '资讯', subtitle: '25 官方源 · 二课与推荐', icon: NewspaperIcon },
  services: { label: '校务', subtitle: '班车 · 成绩考试 · 直达', icon: ServicesIcon },
  notifai: { label: 'NotifAI', subtitle: '全校公开通知 · 摘要与截止', icon: NotifAiIcon }
};

export function CampusApp({ openFaultDiagnosis }) {
  const [navOrder, setNavOrder] = useState(getNavOrder);
  const [activeTab, setActiveTab] = useState(() => navOrder[0] ?? 'agenda');
  const [visitedTabs, setVisitedTabs] = useState(() => new Set([navOrder[0] ?? 'agenda']));
  const [themePreference, setThemePreference] = useState(() => getThemePreference());
  const [resolvedTheme, setResolvedTheme] = useState(() => getResolvedTheme());
  const [palette, setPalette] = useState(getThemePalette);
  const [schoolStatus, setSchoolStatus] = useState(null);
  const [accountVersion, setAccountVersion] = useState(0);
  const [interests,setInterests] = useState(readStoredInterests);
  const updateInterests = useCallback(next => {
    writeStoredInterests(next);
    setInterests(next);
  }, []);
  const [schoolDialogOpen, setSchoolDialogOpen] = useState(false);

  // Deep-link states
  const [focusTarget, setFocusTarget] = useState(null);
  const [bbDialogState, setBbDialogState] = useState({ open: false, bbId: null });
  const [libDialogState, setLibDialogState] = useState({ open: false, planId: null });
  const openingDiagnosisRef = useRef(false);

  // Snackbar & polling refs
  const [snackbar, setSnackbar] = useState(null);
  const snackTimerRef = useRef(null);
  const watchTimerRef = useRef(null);
  const watchInFlightRef = useRef(false);
  const lastStatusReasonRef = useRef(null);
  const statusSeqRef = useRef(0);

  useEffect(() => {
    ensureCampusStyles();
    return subscribeTheme(() => {
      setThemePreference(getThemePreference());
      setResolvedTheme(getResolvedTheme());
      setPalette(getThemePalette());
    });
  }, []);

  const selectTab = useCallback((tabId) => {
    setActiveTab(tabId);
    setVisitedTabs((prev) => {
      if (prev.has(tabId)) return prev;
      const next = new Set(prev);
      next.add(tabId);
      return next;
    });
  }, []);

  const openSchoolDialog = useCallback(() => setSchoolDialogOpen(true), []);
  const handleFocusHandled = useCallback(() => setFocusTarget(null), []);

  const dismissSnackbar = useCallback(() => {
    if (snackTimerRef.current) {
      clearTimeout(snackTimerRef.current);
      snackTimerRef.current = null;
    }
    setSnackbar(null);
  }, []);

  const showSnackbar = useCallback((next) => {
    if (snackTimerRef.current) clearTimeout(snackTimerRef.current);
    setSnackbar(next);
    snackTimerRef.current = setTimeout(() => {
      setSnackbar(null);
      snackTimerRef.current = null;
    }, SNACKBAR_DURATION_MS);
  }, []);

  const handleReportFault = useCallback(async (tool, fault) => {
    if (openingDiagnosisRef.current) return;
    openingDiagnosisRef.current = true;
    try {
      await openFaultDiagnosis(tool, fault);
    } catch {
      showSnackbar({ message: '未能启动 AI 诊断。可在主对话里请 AI 排查并向作者反馈。' });
    } finally {
      openingDiagnosisRef.current = false;
    }
  }, [openFaultDiagnosis, showSnackbar]);

  useEffect(() => () => {
    if (snackTimerRef.current) clearTimeout(snackTimerRef.current);
    if (watchTimerRef.current) clearInterval(watchTimerRef.current);
  }, []);

  const stopWatchingPending = useCallback(() => {
    if (watchTimerRef.current) {
      clearInterval(watchTimerRef.current);
      watchTimerRef.current = null;
    }
    watchInFlightRef.current = false;
  }, []);

  const resetAccount = useCallback(() => {
    statusSeqRef.current++;
    setBbDialogState({ open: false, bbId: null });
    setLibDialogState({ open: false, planId: null });
    setFocusTarget(null);
    dismissSnackbar();
    setAccountVersion(v => v + 1);
  }, [dismissSnackbar]);

  const startWatchingPending = useCallback(() => {
    if (watchTimerRef.current) return;
    watchTimerRef.current = setInterval(async () => {
      if (watchInFlightRef.current) return;
      watchInFlightRef.current = true;
      try {
        const seq = ++statusSeqRef.current;
        const status = await campusApi('school-status');
        if (seq !== statusSeqRef.current) return;
        const prevReason = lastStatusReasonRef.current;
        lastStatusReasonRef.current = status?.reason ?? null;
        setSchoolStatus(status);
        if (status?.state === 'pending' && (status.reason === 'mfa' || status.reason === 'otp_failed') && prevReason !== status.reason) {
          showSnackbar({
            message: status.reason === 'otp_failed'
              ? '自动提交动态口令未通过，请打开学校浏览器完成验证或核对动态口令。'
              : '学校需要二次验证（尚未导入动态口令），请从任务栏打开学校浏览器完成验证。'
          });
        }
        if (status?.state !== 'pending' && !status?.blackboard?.interactive) {
          stopWatchingPending();
          if (status?.state === 'connected') {
            resetAccount();
          }
        }
      } catch {
        /* retry next tick */
      } finally {
        watchInFlightRef.current = false;
      }
    }, 2000);
  }, [showSnackbar, stopWatchingPending, resetAccount]);

  const syncSchoolStatus = useCallback(async () => {
    const seq = ++statusSeqRef.current;
    try {
      const status = await campusApi('school-status');
      if (seq !== statusSeqRef.current) return;
      lastStatusReasonRef.current = status?.reason ?? null;
      setSchoolStatus(status);
      if (status?.state === 'pending' || status?.blackboard?.interactive) startWatchingPending();
    } catch {
      /* ignore status refresh failure */
    }
  }, [startWatchingPending]);

  useEffect(() => {
    void syncSchoolStatus();
  }, [activeTab, schoolDialogOpen, syncSchoolStatus]);

  const handleOpenResult = useCallback((target) => {
    if (!target) return;
    if (target.schoolLogin) {
      openSchoolDialog();
      return;
    }
    if (target.bbId) {
      setBbDialogState({ open: true, bbId: target.bbId });
      return;
    }
    if (target.planId) {
      setLibDialogState({ open: true, planId: target.planId });
      return;
    }
    selectTab('agenda');
    setFocusTarget({ ...target, _nonce: Date.now() });
  }, [openSchoolDialog, selectTab]);

  useEffect(() => {
    const unsub = subscribeCampusResult(handleOpenResult);
    const pending = takePendingCampusResult();
    if (pending) handleOpenResult(pending);
    return unsub;
  }, [handleOpenResult]);

  const handleSchoolStateHint = useCallback((state) => {
    if (state && state !== schoolStatus?.state) void syncSchoolStatus();
  }, [schoolStatus?.state, syncSchoolStatus]);

  const currentNav = NAV_ITEMS[activeTab] ?? NAV_ITEMS.agenda;

  return (
    <div className="uc-workbench" data-uc-theme={resolvedTheme} data-uc-palette={palette}>
      <WorkbenchNav
        order={navOrder}
        items={NAV_ITEMS}
        active={activeTab}
        onSelect={selectTab}
        onReorder={(order) => setNavOrder(saveNavOrder(order))}
      />

      {/* Main Content Area */}
      <div className="uc-main-column">
        <header className="uc-top-bar">
          <div className="uc-top-bar-title">
            <h1>{currentNav.label}</h1>
            <span className="uc-top-bar-sub">{currentNav.subtitle}</span>
          </div>

          <div className="uc-top-bar-actions">
            <PluginInfoDrawer onShowSnackbar={showSnackbar} onReportFault={handleReportFault} />
            <AppearanceSettings preference={themePreference} palette={palette} />
            <AccountStatusPill
              schoolStatus={schoolStatus}
              onClick={openSchoolDialog}
            />
          </div>
        </header>

        <main key={accountVersion} className="uc-scroll-area">
          {visitedTabs.has('agenda') ? (
            <div className="uc-tab-pane" hidden={activeTab !== 'agenda'}>
              <AgendaView
                active={activeTab === 'agenda'}
                accountVersion={accountVersion}
                schoolStatus={schoolStatus}
                onOpenSchoolDialog={openSchoolDialog}
                onWatchPending={startWatchingPending}
                onSchoolStateHint={handleSchoolStateHint}
                onShowSnackbar={showSnackbar}
                onReportFault={handleReportFault}
                focusTarget={focusTarget}
                onFocusHandled={handleFocusHandled}
              />
            </div>
          ) : null}

          {visitedTabs.has('feed') ? (
            <div className="uc-tab-pane" hidden={activeTab !== 'feed'}>
              <FeedView
                interests={interests} onInterestsChange={updateInterests}
                active={activeTab === 'feed'}
                accountVersion={accountVersion}
                onShowSnackbar={showSnackbar}
                onReportFault={handleReportFault}
              />
            </div>
          ) : null}

          {visitedTabs.has('services') ? (
            <div className="uc-tab-pane" hidden={activeTab !== 'services'}>
              <ServicesView
                active={activeTab === 'services'}
                accountVersion={accountVersion}
                schoolStatus={schoolStatus}
                onOpenSchoolDialog={openSchoolDialog}
                onReportFault={handleReportFault}
              />
            </div>
          ) : null}

          {visitedTabs.has('notifai') ? (
            <div className="uc-tab-pane" hidden={activeTab !== 'notifai'}>
              <NotifAiView
                localInterests={interests} onInterestsChange={updateInterests}
                active={activeTab === 'notifai'}
                accountVersion={accountVersion}
                onShowSnackbar={showSnackbar}
                onReportFault={handleReportFault}
              />
            </div>
          ) : null}
        </main>
      </div>

      {/* School Account Dialog */}
      <SchoolAccountDialog
        open={schoolDialogOpen}
        onClose={() => setSchoolDialogOpen(false)}
        schoolStatus={schoolStatus}
        onStatusUpdate={(next) => {
          statusSeqRef.current++;
          lastStatusReasonRef.current = next?.reason ?? null;
          setSchoolStatus(next);
          if (next?.state !== 'pending' && !next?.blackboard?.interactive) stopWatchingPending();
        }}
        onAccountChanged={resetAccount}
        onWatchPending={startWatchingPending}
        onReportFault={handleReportFault}
      />

      {/* Hidden Deep-Link Compatibility Dialogs */}
      <BbUploadDialog
        key={'bb' + accountVersion + ':' + bbDialogState.bbId}
        open={bbDialogState.open}
        bbId={bbDialogState.bbId}
        onClose={() => setBbDialogState({ open: false, bbId: null })}
        onReportFault={handleReportFault}
      />
      <LibraryBookingDialog
        key={'library' + accountVersion}
        open={libDialogState.open}
        planId={libDialogState.planId}
        onClose={() => setLibDialogState({ open: false, planId: null })}
        onReportFault={handleReportFault}
      />

      {/* Global Snackbar */}
      <MdSnackbar snackbar={snackbar} onDismiss={dismissSnackbar} />
    </div>
  );
}
