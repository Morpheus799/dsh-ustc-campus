import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  campusApi,
  DAY_MS,
  faultOf,
  safeExternalUrl,
  shClock,
  shIsoDate,
  SNACKBAR_DURATION_MS,
  subscribeAgendaRefresh,
  triggerAgendaRefresh,
  writeStoredInterests
} from './api.mjs';
import { FeedProfileDialog } from './FeedProfileDialog.jsx';
import { FaultReportButton } from './FaultReportButton.jsx';
import {
  BookmarkIcon,
  ChevronDownIcon,
  CloseIcon,
  RefreshIcon,
  SearchIcon,
  TaskCheckIcon,
  ThumbDownIcon,
  ThumbUpIcon,
  TuneIcon
} from './icons.jsx';
import { NotifAiDetailDialog } from './NotifAiDetailDialog.jsx';
import {
  MdBadge,
  MdButton,
  MdChip,
  MdDialog,
  MdIconButton,
  MdSegmentedButton,
  MdStatusBanner,
  SafeLink
} from './ui.jsx';

const VIEW_OPTIONS = [
  { value: 'all', label: '全部通知' },
  { value: 'deadlines', label: '近期截止' },
  { value: 'saved', label: '我的收藏' }
];

const SORT_OPTIONS = [
  { value: 'recommended', label: '为你推荐' },
  { value: 'time', label: '按发布时间' },
  { value: 'deadline', label: '按截止日期' }
];

const DEADLINE_WINDOWS = [7, 30, 90];

const CONTENT_TYPE_OPTIONS = [
  { value: '', label: '全部文体' },
  { value: 'notice', label: '通知公告' },
  { value: 'news', label: '新闻' },
  { value: 'public_notice', label: '公示' },
  { value: 'other', label: '其他' }
];

const CONTENT_TYPE_LABELS = Object.freeze({
  notice: '通知公告',
  news: '新闻',
  public_notice: '公示',
  other: '其他'
});

const SOURCE_GROUP_ORDER = ['校级部门', '二级学院', '其他'];

function deadlineBadgeText(deadline, expired) {
  if (!deadline) return null;
  if (expired) return `已截止 · ${deadline}（日历日）`;
  const todayIso = shIsoDate(Date.now());
  const todayMs = Date.parse(`${todayIso}T00:00:00Z`);
  const dlMs = Date.parse(`${deadline}T00:00:00Z`);
  if (!Number.isFinite(todayMs) || !Number.isFinite(dlMs)) return `截止 ${deadline}（日历日）`;
  const days = Math.round((dlMs - todayMs) / DAY_MS);
  if (days === 0) return `今日截止 · ${deadline}（日历日）`;
  if (days === 1) return `明天截止 · ${deadline}（日历日）`;
  if (days > 1) return `剩 ${days} 天 · ${deadline}（日历日）`;
  return `已截止 · ${deadline}（日历日）`;
}

function formatSyncTime(ms) {
  if (!Number.isFinite(ms)) return '尚未同步';
  return `${shIsoDate(ms)} ${shClock(ms)}`;
}

function SearchableSourcePicker({ sources, value, onChange }) {
  const [open, setOpen] = useState(false);
  const [filterText, setFilterText] = useState('');
  const wrapRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false);
    };
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const selectedSource = useMemo(
    () => (sources ?? []).find((s) => s.id === value) ?? null,
    [sources, value]
  );

  const grouped = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    const filtered = (sources ?? []).filter((s) => {
      if (!q) return true;
      return (
        s.name?.toLowerCase().includes(q)
        || s.id?.toLowerCase().includes(q)
        || s.group?.toLowerCase().includes(q)
      );
    });
    const map = new Map();
    for (const grp of SOURCE_GROUP_ORDER) map.set(grp, []);
    for (const item of filtered) {
      const grp = SOURCE_GROUP_ORDER.includes(item.group) ? item.group : '其他';
      map.get(grp).push(item);
    }
    return SOURCE_GROUP_ORDER
      .map((grp) => ({ group: grp, items: map.get(grp) }))
      .filter((entry) => entry.items.length > 0);
  }, [sources, filterText]);

  return (
    <div className="uc-source-picker" ref={wrapRef}>
      <MdButton
        variant={value ? 'filled' : 'outlined'}
        size="sm"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span>{selectedSource ? `来源：${selectedSource.name}` : '全部来源'}</span>
        <ChevronDownIcon size={14} />
      </MdButton>
      {open ? (
        <div className="uc-source-popover" role="dialog" aria-label="筛选来源">
          <input
            type="search"
            className="uc-input"
            placeholder="快捷搜索来源名称…"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            autoFocus
          />
          <div className="uc-source-popover-list" role="listbox" aria-label="来源列表">
            <button
              type="button"
              role="option"
              aria-selected={!value}
              className="uc-source-option"
              onClick={() => {
                onChange('');
                setOpen(false);
              }}
            >
              <span>全部来源</span>
            </button>
            {grouped.length ? grouped.map((sec) => (
              <div key={sec.group}>
                <div className="uc-source-group-label">{sec.group}</div>
                {sec.items.map((src) => (
                  <button
                    key={src.id}
                    type="button"
                    role="option"
                    aria-selected={value === src.id}
                    className="uc-source-option"
                    onClick={() => {
                      onChange(src.id);
                      setOpen(false);
                    }}
                  >
                    <span>{src.name}</span>
                    <span className="uc-muted uc-tabular">{src.count}</span>
                  </button>
                ))}
              </div>
            )) : (
              <div className="uc-muted" style={{ padding: '12px 8px', textAlign: 'center' }}>
                未找到匹配来源
              </div>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function NotifAiTodoDialog({ draft, onClose, onSubmitted }) {
  const [title, setTitle] = useState('');
  const [date, setDate] = useState('');
  const [startTime, setStartTime] = useState('');
  const [endTime, setEndTime] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  useEffect(() => {
    if (!draft) return;
    setTitle(draft.title ?? '');
    setDate(draft.deadline ?? '');
    setStartTime('');
    setEndTime('');
    setNotes([
      `来源：${draft.source}（NotifAI）`,
      draft.aiSummary && `摘要：${draft.aiSummary}`,
      draft.originUrl && `官网原文：${draft.originUrl}`
    ].filter(Boolean).join('\n'));
    setErrorMsg('');
  }, [draft]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!draft) return;
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setErrorMsg('请输入待办标题');
      return;
    }
    if ((startTime || endTime) && !date) {
      setErrorMsg('填写起止时间前请先选择日期');
      return;
    }
    if (startTime && endTime && endTime <= startTime) {
      setErrorMsg('结束时间需晚于开始时间');
      return;
    }
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await campusApi('notifai-to-todo', {
        id: draft.id,
        title: trimmedTitle,
        date: date || null,
        startTime: startTime || null,
        endTime: endTime || null,
        notes: notes.trim()
      });
      onSubmitted?.(draft.id, res);
      onClose?.();
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <MdDialog
      open={Boolean(draft)}
      onClose={() => { if (!busy) onClose?.(); }}
      closedBy={busy ? 'none' : 'any'}
      title="加入本地待办"
      footer={(
        <>
          <MdButton variant="text" disabled={busy} onClick={onClose}>取消</MdButton>
          <MdButton variant="filled" disabled={busy} onClick={handleSubmit}>
            {busy ? '保存中…' : '确认加入待办'}
          </MdButton>
        </>
      )}
    >
      <form onSubmit={handleSubmit} className="uc-account-fields">
        {errorMsg ? <MdStatusBanner tone="error">{errorMsg}</MdStatusBanner> : null}
        <label className="uc-field">
          <span className="uc-field-label">待办标题</span>
          <input
            className="uc-input"
            value={title}
            maxLength={200}
            disabled={busy}
            onChange={(e) => setTitle(e.target.value)}
            required
          />
        </label>
        <div className="uc-identity-grid">
          <label className="uc-field">
            <span className="uc-field-label">截止日期（全天，可留空）</span>
            <input
              type="date"
              className="uc-input"
              value={date}
              disabled={busy}
              onChange={(e) => setDate(e.target.value)}
            />
          </label>
          <label className="uc-field">
            <span className="uc-field-label">开始时间（可选）</span>
            <input
              type="time"
              className="uc-input"
              value={startTime}
              disabled={busy}
              onChange={(e) => setStartTime(e.target.value)}
            />
          </label>
          <label className="uc-field">
            <span className="uc-field-label">结束时间（可选）</span>
            <input
              type="time"
              className="uc-input"
              value={endTime}
              disabled={busy}
              onChange={(e) => setEndTime(e.target.value)}
            />
          </label>
        </div>
        <label className="uc-field">
          <span className="uc-field-label">备注</span>
          <textarea
            className="uc-textarea"
            value={notes}
            maxLength={2000}
            disabled={busy}
            onChange={(e) => setNotes(e.target.value)}
          />
        </label>
      </form>
    </MdDialog>
  );
}

const NO_INTERESTS = [];
export function NotifAiView({ active, accountVersion, onShowSnackbar, onReportFault, localInterests=NO_INTERESTS, onInterestsChange }) {
  const [view, setView] = useState('all');
  const [sort, setSort] = useState('recommended');
  const [deadlineDays, setDeadlineDays] = useState(30);
  const [source, setSource] = useState('');
  const [category, setCategory] = useState('');
  const [contentType, setContentType] = useState('');
  const [keywordInput, setKeywordInput] = useState('');
  const [keyword, setKeyword] = useState('');
  const [page, setPage] = useState(1);

  const [listData, setListData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [errorFault, setErrorFault] = useState(null);
  const [syncFault, setSyncFault] = useState(null);

  const [detailNotice, setDetailNotice] = useState(null);
  const [todoDraft, setTodoDraft] = useState(null);
  const [profileOpen, setProfileOpen] = useState(false);
  const [dismissedIds, setDismissedIds] = useState(() => new Set());
  const [pendingBookmarks, setPendingBookmarks] = useState(() => new Set());
  const [pendingLikes, setPendingLikes] = useState(() => new Set());

  const bookmarkLockRef = useRef(new Set());
  const likeLockRef = useRef(new Set());
  const dislikeTimersRef = useRef(new Map());
  const listSeqRef = useRef(0);
  const listCtrlRef = useRef(null);
  const syncCtrlRef = useRef(null);
  const pendingSearchRecordRef = useRef(false);
  const [searchNonce, setSearchNonce] = useState(0);

  const buildQuery = useCallback((overrides = {}) => {
    const query = {
      view: overrides.view ?? view,
      sort: overrides.sort ?? sort,
      source: (overrides.source ?? source) || undefined,
      category: (overrides.category ?? category) || undefined,
      keyword: (overrides.keyword ?? keyword) || undefined,
      interests: overrides.interests ?? localInterests,
      page: overrides.page ?? page,
      pageSize: 20,
      recordSearch: overrides.recordSearch ?? false
    };
    const ct = overrides.contentType ?? contentType;
    if (ct) query.contentType = ct;
    if (query.view === 'deadlines') {
      query.deadlineDays = overrides.deadlineDays ?? deadlineDays;
    }
    return query;
  }, [view, sort, source, category, contentType, keyword, localInterests, page, deadlineDays]);

  const loadList = useCallback(async (overrides = {}) => {
    const seq = ++listSeqRef.current;
    listCtrlRef.current?.abort();
    const controller = new AbortController();
    listCtrlRef.current = controller;
    const recordSearch = overrides.recordSearch ?? pendingSearchRecordRef.current;
    pendingSearchRecordRef.current = false;
    setLoading(true);
    setErrorMsg('');
    setErrorFault(null);
    try {
      const data = await campusApi('notifai-list', buildQuery({ ...overrides, recordSearch }), controller.signal);
      if (controller.signal.aborted || seq !== listSeqRef.current) return;
      setListData(data);
      if (Number.isInteger(data?.page) && data.page >= 1 && data.page !== (overrides.page ?? page)) {
        setPage(data.page);
      }
    } catch (err) {
      if (controller.signal.aborted || seq !== listSeqRef.current) return;
      setErrorMsg(err.message);
      setErrorFault(faultOf(err));
    } finally {
      if (!controller.signal.aborted && seq === listSeqRef.current) setLoading(false);
    }
  }, [buildQuery, page]);

  const latestList = useRef(loadList);
  useEffect(() => { latestList.current = loadList; }, [loadList]);

  const runSync = useCallback(async (force = false) => {
    syncCtrlRef.current?.abort();
    const controller = new AbortController();
    syncCtrlRef.current = controller;
    setSyncing(true);
    try {
      const res = await campusApi('notifai-sync', { force }, controller.signal);
      if (controller.signal.aborted) return;
      await latestList.current({ recordSearch: false });
      if (controller.signal.aborted) return;
      setSyncFault(res?.sync?.cachedCount === 0 ? faultOf(res) : null);
      if (force) {
        onShowSnackbar?.({
          message: res?.sync?.state === 'degraded'
            ? 'NotifAI 同步未完全成功，已保留本机缓存'
            : `同步完成（新增 ${res?.syncedNew ?? 0} 条）`
        });
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      setSyncFault((prev) => faultOf(err) ?? prev);
      if (force) onShowSnackbar?.({ message: `同步失败：${err.message}` });
    } finally {
      if (!controller.signal.aborted) setSyncing(false);
    }
  }, [onShowSnackbar]);

  useEffect(() => () => {
    listCtrlRef.current?.abort();
    syncCtrlRef.current?.abort();
    for (const t of dislikeTimersRef.current.values()) clearTimeout(t);
    dislikeTimersRef.current.clear();
  }, []);

  useEffect(() => {
    void loadList();
  }, [loadList, accountVersion, searchNonce]);

  useEffect(() => {
    void runSync(false);
  }, [accountVersion]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => subscribeAgendaRefresh(() => {
    void loadList({ recordSearch: false });
  }), [loadList]);

  const handleViewChange = (nextView) => {
    setView(nextView);
    setPage(1);
    if (nextView === 'deadlines' && sort !== 'deadline') setSort('deadline');
    else if (nextView === 'all' && sort === 'deadline') setSort('recommended');
  };

  const handleSearchSubmit = (e) => {
    e.preventDefault();
    const cleaned = keywordInput.trim();
    pendingSearchRecordRef.current = Boolean(cleaned);
    setKeyword(cleaned);
    setPage(1);
    if (cleaned === keyword && page === 1) {
      setSearchNonce((n) => n + 1);
    }
  };

  const handleClearSearch = () => {
    setKeywordInput('');
    if (keyword) {
      setKeyword('');
      setPage(1);
    }
  };

  const handleOpenDetail = (item) => {
    if (!item?.id) return;
    campusApi('notifai-feedback', { action: 'open', id: item.id }).catch(() => {});
    setDetailNotice(item);
  };

  const handleBookmarkToggle = async (item) => {
    if (!item?.id || bookmarkLockRef.current.has(item.id)) return;
    bookmarkLockRef.current.add(item.id);
    setPendingBookmarks(new Set(bookmarkLockRef.current));
    const action = item.bookmarked ? 'remove' : 'save';
    try {
      const res = await campusApi('notifai-bookmark', { id: item.id, action });
      const nextBookmarked = Boolean(res?.bookmarked);
      setListData((prev) => {
        if (!prev) return prev;
        const nextItems = view === 'saved' && !nextBookmarked
          ? prev.items.filter((row) => row.id !== item.id)
          : prev.items.map((row) => (row.id === item.id ? {
            ...row,
            bookmarked: nextBookmarked,
            upstreamMissing: res?.item?.upstreamMissing ?? row.upstreamMissing
          } : row));
        return {
          ...prev,
          items: nextItems,
          total: view === 'saved' && !nextBookmarked ? Math.max(0, prev.total - 1) : prev.total,
          sync: prev.sync ? { ...prev.sync, bookmarkedCount: res?.bookmarkedCount ?? prev.sync.bookmarkedCount } : prev.sync
        };
      });
      setDetailNotice((prev) => (prev?.id === item.id ? { ...prev, bookmarked: nextBookmarked } : prev));
      if (view === 'saved' && !nextBookmarked) void latestList.current({recordSearch:false});
      onShowSnackbar?.({ message: nextBookmarked ? '已加入「我的收藏」' : '已取消收藏' });
    } catch (err) {
      onShowSnackbar?.({ message: `操作失败：${err.message}` });
    } finally {
      bookmarkLockRef.current.delete(item.id);
      setPendingBookmarks(new Set(bookmarkLockRef.current));
    }
  };

  const handleLike = async (item) => {
    if (!item?.id || likeLockRef.current.has(item.id)) return;
    likeLockRef.current.add(item.id);
    setPendingLikes(new Set(likeLockRef.current));
    try {
      await campusApi('notifai-feedback', { action: 'like', id: item.id });
      onShowSnackbar?.({ message: '已记录正反馈，后续为你优先推荐同类通知' });
    } catch (err) {
      onShowSnackbar?.({ message: `反馈失败：${err.message}` });
    } finally {
      likeLockRef.current.delete(item.id);
      setPendingLikes(new Set(likeLockRef.current));
    }
  };

  const handleDislike = (item) => {
    if (!item?.id) return;
    const prevTimer = dislikeTimersRef.current.get(item.id);
    if (prevTimer) clearTimeout(prevTimer);
    setDismissedIds((prev) => {
      const next = new Set(prev);
      next.add(item.id);
      return next;
    });
    const timer = setTimeout(() => {
      dislikeTimersRef.current.delete(item.id);
      campusApi('notifai-feedback', { action: 'dislike', id: item.id }).catch(() => {});
    }, SNACKBAR_DURATION_MS);
    dislikeTimersRef.current.set(item.id, timer);
    onShowSnackbar?.({
      message: '已减少此类通知推荐',
      actionLabel: '撤销',
      onAction: () => {
        const pending = dislikeTimersRef.current.get(item.id);
        if (pending) {
          clearTimeout(pending);
          dislikeTimersRef.current.delete(item.id);
        }
        setDismissedIds((prev) => {
          const next = new Set(prev);
          next.delete(item.id);
          return next;
        });
      }
    });
  };

  const handleTodoSubmitted = (noticeId, res) => {
    const todoId = res?.todoItem?.id ?? 'created';
    setListData((prev) => (prev ? {
      ...prev,
      items: prev.items.map((row) => (row.id === noticeId ? { ...row, todoItemId: todoId } : row))
    } : prev));
    setDetailNotice((prev) => (prev?.id === noticeId ? { ...prev, todoItemId: todoId } : prev));
    triggerAgendaRefresh();
    onShowSnackbar?.({ message: res?.status === 'exists' ? '该通知已在本地待办中' : '已加入本地待办' });
  };

  const sync = listData?.sync;
  const visibleItems = useMemo(
    () => (listData?.items ?? []).filter((item) => !dismissedIds.has(item.id)),
    [listData, dismissedIds]
  );
  const total = listData?.total ?? 0;
  const totalPages = listData?.totalPages ?? 0;

  return (
    <div className="uc-page-container" aria-hidden={!active || undefined}>
      {/* Top Bar */}
      <div className="uc-feed-toolbar">
        <div className="uc-chip-row">
          <MdSegmentedButton options={VIEW_OPTIONS} value={view} onChange={handleViewChange} ariaLabel="NotifAI 视图" />
          <div className="uc-chip-row" role="group" aria-label="排序方式">
            {SORT_OPTIONS.map((opt) => (
              <MdChip
                key={opt.value}
                selected={sort === opt.value}
                onClick={() => { setSort(opt.value); setPage(1); }}
              >
                {opt.label}
              </MdChip>
            ))}
          </div>
        </div>

        <div className="uc-chip-row">
          <MdButton variant="outlined" size="sm" icon={<TuneIcon size={16} />} onClick={() => setProfileOpen(true)}>
            兴趣画像
          </MdButton>
          <MdButton
            variant="tonal"
            size="sm"
            disabled={syncing}
            icon={<RefreshIcon size={16} className={syncing ? 'uc-icon-spin' : ''} />}
            onClick={() => void runSync(true)}
          >
            {syncing ? '同步中…' : '刷新'}
          </MdButton>
        </div>
      </div>

      {/* Status Strip */}
      <div className="uc-notifai-status-bar">
        <span>数据源：NotifAI（独立项目）</span>
        <span className="uc-tabular">
          {sync ? `已缓存 ${sync.cachedCount} 条 · 收藏 ${sync.bookmarkedCount} 条 · 上次同步 ${formatSyncTime(sync.lastSyncAt)}` : '正在读取本机缓存…'}
        </span>
      </div>

      {(sync?.state === 'degraded' || sync?.state === 'error') && sync.cachedCount > 0 ? (
        <MdStatusBanner tone="warning">
          上游暂时异常，暂用本机缓存{sync.upstreamError ? `（${sync.upstreamError}）` : ''}
        </MdStatusBanner>
      ) : null}

      {(sync?.state === 'degraded' || sync?.state === 'error') && sync.cachedCount === 0 ? (
        <MdStatusBanner
          tone="error"
          action={(
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <MdButton variant="text" size="sm" disabled={syncing} onClick={() => void runSync(true)}>
                重试
              </MdButton>
              <FaultReportButton
                fault={syncFault ?? (sync?.state === 'error' || sync?.state === 'degraded' ? { category: 'degraded', code: 'notifai_cold_sync_failed', reportable: true } : null)}
                tool="desktop_notifai"
                onReportFault={onReportFault}
              />
            </div>
          )}
        >
          暂时无法连接 NotifAI，请检查网络后重试{sync.upstreamError ? `（${sync.upstreamError}）` : ''}
        </MdStatusBanner>
      ) : null}

      {errorMsg ? (
        <MdStatusBanner
          tone="error"
          action={<FaultReportButton fault={errorFault} tool="desktop_notifai" onReportFault={onReportFault} />}
        >
          {errorMsg}
        </MdStatusBanner>
      ) : null}

      {/* Filters */}
      <div className="uc-feed-filters">
        <form onSubmit={handleSearchSubmit} className="uc-search-bar" style={{ minWidth: 260 }}>
          <input
            type="search"
            aria-label="搜索 NotifAI 通知"
            placeholder="搜索标题、摘要、来源、受众及已阅读正文"
            maxLength={200}
            value={keywordInput}
            onChange={(e) => setKeywordInput(e.target.value)}
          />
          {keywordInput ? (
            <MdIconButton label="清除搜索" onClick={handleClearSearch} style={{ width: 28, height: 28 }}>
              <CloseIcon size={15} />
            </MdIconButton>
          ) : null}
          <MdIconButton type="submit" label="搜索" style={{ width: 30, height: 30 }}>
            <SearchIcon size={17} />
          </MdIconButton>
        </form>

        <SearchableSourcePicker
          sources={listData?.sources ?? []}
          value={source}
          onChange={(next) => { setSource(next); setPage(1); }}
        />

        <select
          className="uc-select"
          aria-label="按分类筛选"
          style={{ width: 'auto', minWidth: 136 }}
          value={category}
          onChange={(e) => { setCategory(e.target.value); setPage(1); }}
        >
          <option value="">全部分类</option>
          {(listData?.categories ?? []).map((cat) => (
            <option key={cat.key} value={cat.key}>{cat.name}（{cat.count}）</option>
          ))}
        </select>

        <select
          className="uc-select"
          aria-label="按文体筛选"
          style={{ width: 'auto', minWidth: 112 }}
          value={contentType}
          onChange={(e) => { setContentType(e.target.value); setPage(1); }}
        >
          {CONTENT_TYPE_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </select>
      </div>

      {view === 'deadlines' ? (
        <div className="uc-chip-row">
          <span className="uc-field-label">截止窗口：</span>
          {DEADLINE_WINDOWS.map((d) => (
            <MdChip key={d} selected={deadlineDays === d} onClick={() => { setDeadlineDays(d); setPage(1); }}>
              未来 {d} 天
            </MdChip>
          ))}
        </div>
      ) : null}

      {loading && !listData ? (
        <div className="uc-tool-progress" aria-label="加载通知中">
          <div className="uc-tool-progress-bar" />
        </div>
      ) : null}

      {/* List */}
      <div className="uc-feed-list">
        {visibleItems.length ? visibleItems.map((item) => {
          const dlText = deadlineBadgeText(item.deadline, item.expired);
          const officialHref = safeExternalUrl(item.originUrl);
          return (
            <article key={item.id} className="uc-feed-card">
              <div className="uc-feed-card-top">
                <div className="uc-chip-row">
                  <MdBadge tone="primary">{item.source}</MdBadge>
                  {item.contentType ? (
                    <MdBadge tone="neutral">{CONTENT_TYPE_LABELS[item.contentType] ?? item.contentType}</MdBadge>
                  ) : null}
                  {item.targetAudience ? <MdBadge tone="secondary">面向：{item.targetAudience}</MdBadge> : null}
                  {item.bookmarked ? <MdBadge tone="success">已收藏</MdBadge> : null}
                  {item.todoItemId ? <MdBadge tone="success">已加待办</MdBadge> : null}
                  {item.upstreamMissing ? <MdBadge tone="warning">原通知已下线</MdBadge> : null}
                </div>
                <span className="uc-feed-meta uc-tabular">
                  {item.publishDate ? `发布日期：${item.publishDate}` : '发布日期未注明'}
                </span>
              </div>

              <h3 className="uc-feed-card-title">
                <button
                  type="button"
                  className="uc-link"
                  style={{ border: 0, background: 'transparent', padding: 0, textAlign: 'start', font: 'inherit', cursor: 'pointer' }}
                  onClick={() => handleOpenDetail(item)}
                >
                  {item.title}
                </button>
              </h3>

              {dlText ? (
                <div>
                  <MdBadge tone={item.expired ? 'neutral' : 'warning'}>{dlText}</MdBadge>
                </div>
              ) : null}

              {item.aiSummary ? (
                <p className="uc-feed-summary">{item.aiSummary}</p>
              ) : null}

              {item.reason ? (
                <div className="uc-feed-reason">{item.reason}</div>
              ) : null}

              <div className="uc-feed-actions">
                <MdButton variant="tonal" size="sm" onClick={() => handleOpenDetail(item)}>
                  阅读正文
                </MdButton>
                <MdButton
                  variant={item.bookmarked ? 'filled' : 'outlined'}
                  size="sm"
                  disabled={pendingBookmarks.has(item.id)}
                  icon={<BookmarkIcon size={15} filled={Boolean(item.bookmarked)} />}
                  onClick={() => void handleBookmarkToggle(item)}
                >
                  {item.bookmarked ? '已收藏' : '收藏'}
                </MdButton>
                <MdButton
                  variant={item.todoItemId ? 'outlined' : 'tonal'}
                  size="sm"
                  icon={<TaskCheckIcon size={15} />}
                  onClick={() => setTodoDraft(item)}
                >
                  {item.todoItemId ? '已加待办' : '加入待办'}
                </MdButton>
                <MdIconButton
                  label="有用"
                  disabled={pendingLikes.has(item.id)}
                  onClick={() => void handleLike(item)}
                >
                  <ThumbUpIcon size={16} />
                </MdIconButton>
                <MdIconButton label="不感兴趣" onClick={() => handleDislike(item)}>
                  <ThumbDownIcon size={16} />
                </MdIconButton>
                {officialHref ? (
                  <SafeLink href={officialHref} className="uc-link" style={{ marginInlineStart: 'auto' }}>
                    官网原文
                  </SafeLink>
                ) : null}
              </div>
            </article>
          );
        }) : !loading ? (
          <div className="uc-empty-state">
            <span>{view === 'saved' ? '暂无收藏的通知' : '当前筛选下没有匹配的通知'}</span>
          </div>
        ) : null}
      </div>

      {/* Pagination: never render 1 / 0 when total === 0 */}
      {total > 0 && totalPages > 1 ? (
        <div className="uc-pagination">
          <MdButton
            variant="outlined"
            size="sm"
            disabled={page <= 1 || loading}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
          >
            上一页
          </MdButton>
          <span className="uc-muted uc-tabular">{page} / {totalPages}（共 {total} 条）</span>
          <MdButton
            variant="outlined"
            size="sm"
            disabled={!listData?.hasMore || loading}
            onClick={() => setPage((p) => p + 1)}
          >
            下一页
          </MdButton>
        </div>
      ) : null}

      <NotifAiDetailDialog
        open={Boolean(detailNotice)}
        notice={detailNotice}
        onClose={() => setDetailNotice(null)}
        onBookmarkToggle={handleBookmarkToggle}
        onOpenTodo={(item) => setTodoDraft(item)}
        bookmarkBusy={Boolean(detailNotice && pendingBookmarks.has(detailNotice.id))}
        onReportFault={onReportFault}
      />

      <NotifAiTodoDialog
        draft={todoDraft}
        onClose={() => setTodoDraft(null)}
        onSubmitted={handleTodoSubmitted}
      />

      <FeedProfileDialog
        open={profileOpen}
        onClose={() => setProfileOpen(false)}
        localInterests={localInterests}
        onUpdateInterests={onInterestsChange}
        onProfileChanged={() => void loadList({ recordSearch: false })}
        onShowSnackbar={onShowSnackbar}
      />
    </div>
  );
}
