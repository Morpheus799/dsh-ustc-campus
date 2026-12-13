import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  campusApi,
  faultOf,
  FEED_CATEGORY_LABELS,
  shClock,
  shIsoDate,
  SNACKBAR_DURATION_MS,
  triggerAgendaRefresh,
  writeStoredInterests
} from './api.mjs';
import { FeedProfileDialog } from './FeedProfileDialog.jsx';
import { FaultReportButton } from './FaultReportButton.jsx';
import {
  BookmarkIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  PlusIcon,
  RefreshIcon,
  RssIcon,
  SearchIcon,
  SparkleIcon,
  ThumbDownIcon,
  ThumbUpIcon,
  TrashIcon,
  TuneIcon
} from './icons.jsx';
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
import { YouthActivities } from './YouthActivities.jsx';
import { YouthDetailDialog } from './YouthDetailDialog.jsx';

const PAGE_SIZE = 20;

function YouthQuotaBadges({ item }) {
  const enrollment = item?.enrollment;
  if (!enrollment || typeof enrollment !== 'object') return null;
  const series = enrollment.series === true;
  const unlimited = enrollment.unlimited === true || enrollment.capacity === 0;
  const capacity = Number.isSafeInteger(enrollment.capacity) && enrollment.capacity > 0
    ? enrollment.capacity
    : null;
  const enrolled = Number.isSafeInteger(enrollment.enrolledCount) && enrollment.enrolledCount >= 0
    ? enrollment.enrolledCount
    : null;
  const remaining = Number.isSafeInteger(enrollment.remainingSlots) && enrollment.remainingSlots >= 0
    ? enrollment.remainingSlots
    : null;
  const unit = enrollment.unit === 'team' ? ' 队' : ' 人';
  if (!series && !unlimited && capacity === null && enrolled === null && remaining === null) return null;
  return (
    <>
      {series ? <MdBadge tone="neutral">名额看子场次</MdBadge> : null}
      {!series && unlimited ? <MdBadge tone="neutral">名额不限</MdBadge> : null}
      {!series && !unlimited && capacity !== null && enrolled === null ? (
        <MdBadge tone="neutral" className="uc-tabular">上限 {capacity}{unit} · 余量待核实</MdBadge>
      ) : null}
      {!series && enrolled !== null ? (
        <MdBadge tone={remaining === 0 ? 'error' : 'neutral'} className="uc-tabular">
          {capacity !== null ? `已报名 ${enrolled}/${capacity}${unit}` : `已报名 ${enrolled}${unit}`}
        </MdBadge>
      ) : null}
      {!series && remaining !== null ? (
        <MdBadge tone={remaining === 0 ? 'error' : 'success'} className="uc-tabular">
          {remaining === 0 ? '已满' : `余 ${remaining}${unit}`}
        </MdBadge>
      ) : null}
      {enrollment.carried === true ? (
        <MdBadge tone="warning" className="uc-tabular">
          {Number.isFinite(enrollment.verifiedAt)
            ? `沿用 ${shIsoDate(enrollment.verifiedAt).slice(5)} ${shClock(enrollment.verifiedAt)} 的报名数`
            : '沿用上次报名数'}
        </MdBadge>
      ) : null}
    </>
  );
}

function buildPageNumbers(current, total) {
  if (total <= 7) {
    return Array.from({ length: total }, (_, i) => i + 1);
  }
  const pages = new Set([1, total, current - 1, current, current + 1]);
  if (current <= 3) {
    pages.add(2);
    pages.add(3);
    pages.add(4);
  }
  if (current >= total - 2) {
    pages.add(total - 3);
    pages.add(total - 2);
    pages.add(total - 1);
  }
  const sorted = Array.from(pages).filter((p) => p >= 1 && p <= total).sort((a, b) => a - b);
  const result = [];
  for (let i = 0; i < sorted.length; i += 1) {
    if (i > 0 && sorted[i] - sorted[i - 1] > 1) result.push('…');
    result.push(sorted[i]);
  }
  return result;
}

const NO_INTERESTS = [];
export function FeedView({ active, accountVersion, onShowSnackbar, onReportFault, interests=NO_INTERESTS, onInterestsChange }) {
  const [intent, setIntent] = useState('all');
  const [sort, setSort] = useState('recommended');
  const [category, setCategory] = useState('');
  const [source, setSource] = useState('');
  const [keywordInput, setKeywordInput] = useState('');
  const [keyword, setKeyword] = useState('');
  const [page, setPage] = useState(1);

  const [feedData, setFeedData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [errorFault, setErrorFault] = useState(null);
  const [likedIds, setLikedIds] = useState(() => new Set());
  const [hiddenIds, setHiddenIds] = useState(() => new Set());
  const [savingIds, setSavingIds] = useState(() => new Set());
  const [likingIds, setLikingIds] = useState(() => new Set());
  const [showSourcesSummary, setShowSourcesSummary] = useState(false);
  const [youthFetchedAt, setYouthFetchedAt] = useState(null);

  const [profileOpen, setProfileOpen] = useState(false);
  const [customOpen, setCustomOpen] = useState(false);
  const [youthActivity, setYouthActivity] = useState(null);
  const [youthResults, setYouthResults] = useState(() => new Map());
  const [youthRegistered, setYouthRegistered] = useState(() => new Map());
  const [youthRevision, setYouthRevision] = useState(0);

  const containerRef = useRef(null);
  const seqRef = useRef(0);
  const feedCtrlRef = useRef(null);
  const syncCtrlRef = useRef(null);
  const savingLockRef = useRef(new Set());
  const likingLockRef = useRef(new Set());
  const prevAccountRef = useRef(accountVersion);
  const pendingDislikesRef = useRef(new Map());
  const pendingSearchRecordRef = useRef(false);

  const buildQueryArgs = useCallback(() => ({
    source: source || undefined,
    category: category || undefined,
    intent: intent === 'all' ? undefined : intent,
    keyword: keyword.trim() || undefined,
    sort,
    interests,
    page,
    pageSize: PAGE_SIZE
  }), [source, category, intent, keyword, sort, interests, page]);

  const latestArgsRef = useRef(null);
  latestArgsRef.current = buildQueryArgs();

  const loadFeed = useCallback(async () => {
    const seq = ++seqRef.current;
    feedCtrlRef.current?.abort();
    const controller = new AbortController();
    feedCtrlRef.current = controller;
    const recordSearch = pendingSearchRecordRef.current;
    pendingSearchRecordRef.current = false;
    const args = recordSearch ? { ...buildQueryArgs(), recordSearch: true } : buildQueryArgs();
    setLoading(true);
    setErrorMsg('');
    setErrorFault(null);
    try {
      const data = await campusApi('feed', args, controller.signal);
      if (controller.signal.aborted || seq !== seqRef.current) return;
      setFeedData(data);
      if (Number.isInteger(data?.page) && data.page >= 1 && data.page !== args.page) {
        setPage(data.page);
      }
    } catch (err) {
      if (!controller.signal.aborted && seq === seqRef.current) {
        setErrorMsg(err.message);
        setErrorFault(faultOf(err));
      }
    } finally {
      if (!controller.signal.aborted && seq === seqRef.current) setLoading(false);
    }
  }, [buildQueryArgs]);
  const latestFeed = useRef(loadFeed);
  useEffect(() => { latestFeed.current = loadFeed; }, [loadFeed]);

  const syncFeed = useCallback(async (force = false) => {
    syncCtrlRef.current?.abort();
    const controller = new AbortController();
    syncCtrlRef.current = controller;
    const startArgs = latestArgsRef.current;
    const startKey = JSON.stringify(startArgs);
    setRefreshing(true);
    if (force) {
      setErrorMsg('');
      setErrorFault(null);
    }
    try {
      const data = await campusApi('refresh', { force, ...startArgs }, controller.signal);
      if (controller.signal.aborted) return;
      const currentKey = JSON.stringify(latestArgsRef.current);
      if (currentKey === startKey) {
        seqRef.current += 1;
        setFeedData(data);
        setLoading(false);
        if (Number.isInteger(data?.page) && data.page >= 1 && data.page !== startArgs.page) {
          setPage(data.page);
        }
      } else {
        await latestFeed.current();
      }
    } catch (err) {
      if (!controller.signal.aborted && force) {
        setErrorMsg(err.message);
        setErrorFault(faultOf(err));
      }
    } finally {
      if (!controller.signal.aborted) setRefreshing(false);
    }
  }, []);

  // Reset the view and drop the previous account's cached youth state.
  useEffect(() => {
    if (prevAccountRef.current !== accountVersion) {
      prevAccountRef.current = accountVersion;
      setPage(1);
      setYouthFetchedAt(null);
      setYouthActivity(null);
      setYouthResults(new Map());
      setYouthRegistered(new Map());
    }
  }, [accountVersion]);

  // Query whenever filters, page, or account change
  useEffect(() => {
    void loadFeed();
  }, [loadFeed, accountVersion]);

  // Initial background sync + 10 min polling while visible
  useEffect(() => {
    void syncFeed(false);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => {
      if (!document.hidden) void syncFeed(false);
    }, 10 * 60_000);
    return () => clearInterval(timer);
  }, [active, syncFeed]);

  // Flush pending dislikes and abort requests on unmount
  useEffect(() => () => {
    feedCtrlRef.current?.abort();
    syncCtrlRef.current?.abort();
    for (const [id, entry] of pendingDislikesRef.current.entries()) {
      clearTimeout(entry.timer);
      void campusApi('feed-feedback', { action: 'dislike', itemId: id, item: entry.item }).catch(() => {});
    }
    pendingDislikesRef.current.clear();
  }, []);

  const availableSources = useMemo(
    () => feedData?.availableSources ?? feedData?.sources ?? [],
    [feedData?.availableSources, feedData?.sources]
  );

  const sourceLabelMap = useMemo(() => {
    const map = new Map();
    for (const s of [...availableSources, ...(feedData?.sources ?? [])]) {
      map.set(s.id, s.label);
    }
    return map;
  }, [availableSources, feedData?.sources]);

  const sourceOptions = useMemo(() => {
    if (!source || availableSources.some((s) => s.id === source)) return availableSources;
    return [...availableSources, { id: source, label: sourceLabelMap.get(source) ?? source }];
  }, [availableSources, source, sourceLabelMap]);

  useEffect(() => {
    const fetchedAt = availableSources.find((s) => s.id === 'youth-enrolling')?.fetchedAt;
    if (Number.isFinite(fetchedAt)) setYouthFetchedAt(fetchedAt);
  }, [availableSources]);

  const visibleItems = useMemo(
    () => (feedData?.items ?? []).filter((item) => !hiddenIds.has(item.id)),
    [feedData?.items, hiddenIds]
  );

  const handleSaveToggle = async (item) => {
    if (!item?.id || savingLockRef.current.has(item.id)) return;
    savingLockRef.current.add(item.id);
    setSavingIds(new Set(savingLockRef.current));
    const action = item.saved ? 'remove' : 'save';
    try {
      await campusApi('save', { id: item.id, action });
      setFeedData((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          items: prev.items.map((x) => (x.id === item.id ? { ...x, saved: action === 'save' } : x))
        };
      });
      triggerAgendaRefresh();
      onShowSnackbar?.({ message: action === 'save' ? '已收藏到本地日程（未自动报名）' : '已从本地日程取消收藏' });
    } catch (err) {
      onShowSnackbar?.({ message: err.message });
    } finally {
      savingLockRef.current.delete(item.id);
      setSavingIds(new Set(savingLockRef.current));
    }
  };

  const handleLike = async (item) => {
    if (!item?.id || likingLockRef.current.has(item.id)) return;
    likingLockRef.current.add(item.id);
    setLikingIds(new Set(likingLockRef.current));
    try {
      await campusApi('feed-feedback', { action: 'like', itemId: item.id, item });
      setLikedIds((prev) => {
        const next = new Set(prev);
        next.add(item.id);
        return next;
      });
      onShowSnackbar?.({ message: '已记录「有用」，将优化后续推荐' });
    } catch (err) {
      onShowSnackbar?.({ message: err.message });
    } finally {
      likingLockRef.current.delete(item.id);
      setLikingIds(new Set(likingLockRef.current));
    }
  };

  const handleDislike = (item) => {
    setHiddenIds((prev) => {
      const next = new Set(prev);
      next.add(item.id);
      return next;
    });
    const existing = pendingDislikesRef.current.get(item.id);
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      pendingDislikesRef.current.delete(item.id);
      void campusApi('feed-feedback', { action: 'dislike', itemId: item.id, item }).catch(() => {});
    }, SNACKBAR_DURATION_MS);
    pendingDislikesRef.current.set(item.id, { timer, item });

    onShowSnackbar?.({
      message: '已收起该条资讯，将减少类似推荐',
      actionLabel: '撤销',
      onAction: () => {
        const entry = pendingDislikesRef.current.get(item.id);
        if (entry) {
          clearTimeout(entry.timer);
          pendingDislikesRef.current.delete(item.id);
        }
        setHiddenIds((prev) => {
          const next = new Set(prev);
          next.delete(item.id);
          return next;
        });
      }
    });
  };

  const handleOpenItem = (item) => {
    void campusApi('feed-feedback', { action: 'open', itemId: item.id, item }).catch(() => {});
  };

  const handleYouthVerified = () => {
    setYouthRevision(value => value + 1);
    triggerAgendaRefresh();
    void syncFeed(true);
  };

  const rememberYouthResult = (id, result) => {
    if (prevAccountRef.current !== accountVersion) return;
    if (result?.state === 'verified') setYouthRegistered(previous => new Map(previous).set(id, result.action === 'enroll'));
    setYouthResults(previous => {
      const updated = new Map(previous);
      if (result) updated.set(id, result);
      else updated.delete(id);
      return updated;
    });
  };

  const closeYouthActivity = () => {
    if (youthActivity) setYouthResults(previous => {
      if (![...previous.values()].some(result => result.state === 'ready')) return previous;
      return new Map([...previous].filter(([, result]) => result.state !== 'ready'));
    });
    setYouthActivity(null);
  };

  const handleInterestsChanged = (nextList) => {
    onInterestsChange?.(nextList);
    setPage(1);
  };

  const totalCount = feedData?.total ?? visibleItems.length;
  const safeTotalPages = Math.max(1, feedData?.totalPages ?? 1);
  const currentPage = Math.min(safeTotalPages, Math.max(1, feedData?.page ?? page));

  const goToPage = (nextPage) => {
    const target = Math.min(safeTotalPages, Math.max(1, nextPage));
    if (target === currentPage) return;
    setPage(target);
    const reduceMotion = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    const behavior = reduceMotion ? 'auto' : 'smooth';
    const scroller = containerRef.current?.closest('.uc-scroll-area');
    if (scroller && typeof scroller.scrollTo === 'function') {
      scroller.scrollTo({ top: 0, behavior });
    } else {
      containerRef.current?.scrollIntoView?.({ behavior, block: 'start' });
    }
  };

  const failedSourcesCount = (feedData?.sources ?? []).filter((s) => s.error).length;

  return (
    <div ref={containerRef} className="uc-page-container uc-page-container--narrow">
      {youthFetchedAt ? (
        <div className="uc-muted uc-tabular" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
          青春科大二课缓存更新于 {shIsoDate(youthFetchedAt)} {shClock(youthFetchedAt)}
        </div>
      ) : null}

      {/* Controls & Filters */}
      <div className="uc-surface-card uc-feed-controls">
        <div className="uc-feed-bar-top">
          <MdSegmentedButton
            ariaLabel="内容意图筛选"
            value={intent}
            onChange={(nextIntent) => {
              setIntent(nextIntent);
              setPage(1);
            }}
            options={[
              { value: 'all', label: '全部' },
              { value: 'activity', label: '活动' },
              { value: 'notice', label: '通知' }
            ]}
          />

          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
            <YouthActivities key={accountVersion} onOpenDetail={setYouthActivity} revision={youthRevision} />
            <MdButton variant="tonal" size="sm" icon={<TuneIcon size={16} />} onClick={() => setProfileOpen(true)}>
              兴趣画像
            </MdButton>
            <MdButton variant="tonal" size="sm" icon={<RssIcon size={16} />} onClick={() => setCustomOpen(true)}>
              自定义订阅
            </MdButton>
            <MdButton
              variant="outlined"
              size="sm"
              icon={<RefreshIcon size={16} />}
              disabled={refreshing}
              onClick={() => void syncFeed(true)}
            >
              {refreshing ? '刷新中…' : '刷新'}
            </MdButton>
          </div>
        </div>

        {/* Search + Sort + Category + Source */}
        <form
          className="uc-feed-filter-row"
          onSubmit={(e) => {
            e.preventDefault();
            const submitted = keywordInput.trim();
            if (submitted !== keyword || page !== 1) {
              pendingSearchRecordRef.current = Boolean(submitted);
              setKeyword(submitted);
              setPage(1);
            }
          }}
        >
          <div className="uc-search-bar">
            <input
              type="search"
              aria-label="搜索资讯"
              placeholder="搜索资讯标题、地点或组织方…"
              maxLength={160}
              value={keywordInput}
              onChange={(e) => {
                setKeywordInput(e.target.value);
                if (!e.target.value && keyword) {
                  setKeyword('');
                  setPage(1);
                }
              }}
            />
            {keywordInput ? (
              <MdIconButton
                label="清除搜索"
                onClick={() => {
                  setKeywordInput('');
                  setKeyword('');
                  setPage(1);
                }}
                style={{ width: 28, height: 28 }}
              >
                <CloseIcon size={15} />
              </MdIconButton>
            ) : null}
            <MdIconButton type="submit" label="搜索" style={{ width: 30, height: 30 }}>
              <SearchIcon size={17} />
            </MdIconButton>
          </div>

          <MdChip
            selected={sort === 'recommended'}
            onClick={() => {
              setSort((s) => (s === 'recommended' ? 'time' : 'recommended'));
              setPage(1);
            }}
          >
            {sort === 'recommended' ? '为你推荐' : '按时间排序'}
          </MdChip>

          <select
            aria-label="按分类筛选"
            className="uc-select"
            style={{ width: 'auto', minWidth: 136 }}
            value={category}
            onChange={(e) => {
              setCategory(e.target.value);
              setPage(1);
            }}
          >
            <option value="">全部分类</option>
            {Object.entries(FEED_CATEGORY_LABELS).map(([id, label]) => (
              <option key={id} value={id}>{label}</option>
            ))}
          </select>

          <select
            aria-label="按来源筛选"
            className="uc-select"
            style={{ width: 'auto', minWidth: 148, maxWidth: 220 }}
            value={source}
            onChange={(e) => {
              setSource(e.target.value);
              setPage(1);
            }}
          >
            <option value="">全部来源</option>
            {sourceOptions.map((s) => (
              <option key={s.id} value={s.id}>{s.label}</option>
            ))}
          </select>
        </form>

        {/* Interests Quick Display + Source Status */}
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div className="uc-chip-row">
            {interests.length ? interests.map((tag) => (
              <MdBadge key={tag} tone="primary">#{tag}</MdBadge>
            )) : (
              <span className="uc-muted" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
                推荐已结合课表方向与本地偏好；点击「兴趣画像」可自定义关注词
              </span>
            )}
          </div>
          <button
            type="button"
            className="uc-tool-raw-toggle"
            onClick={() => setShowSourcesSummary((v) => !v)}
          >
            <span className="uc-tabular">
              共 {totalCount} 条 · {(feedData?.sources ?? []).length} 个来源
              {failedSourcesCount ? `（${failedSourcesCount} 个暂异常）` : ''}
            </span>
          </button>
        </div>

        {showSourcesSummary && feedData?.sources?.length ? (
          <div className="uc-surface-card--outlined uc-surface-card" style={{ padding: 12, fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 6 }}>
              {feedData.sources.map((s) => (
                <div key={s.id} className="uc-tabular" style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.label}</span>
                  <span className="uc-muted" style={{ flex: 'none' }}>
                    {s.error ? '异常 · ' : ''}{s.fetchedAt != null ? `${shIsoDate(s.fetchedAt).slice(5)} ${shClock(s.fetchedAt)}` : '待更新'}
                  </span>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>

      {errorMsg ? (
        <MdStatusBanner
          tone="error"
          action={<FaultReportButton fault={errorFault} tool="desktop_feed" onReportFault={onReportFault} />}
        >
          {errorMsg}
        </MdStatusBanner>
      ) : null}

      {!errorMsg && faultOf(feedData) ? (
        <MdStatusBanner
          tone="error"
          action={<FaultReportButton fault={faultOf(feedData)} tool="desktop_feed" onReportFault={onReportFault} />}
        >
          校园资讯来源暂时不可用，请检查网络或稍后重试。
        </MdStatusBanner>
      ) : null}

      {/* Feed Stream */}
      {loading && !feedData ? (
        <div className="uc-surface-card">
          <div className="uc-tool-progress"><div className="uc-tool-progress-bar" /></div>
          <p className="uc-muted" style={{ marginTop: 10, marginBottom: 0 }}>正在加载校园资讯与活动…</p>
        </div>
      ) : null}

      {!loading && visibleItems.length === 0 ? (
        <div className="uc-surface-card uc-empty-state">
          <span>当前筛选条件下没有匹配的资讯或活动</span>
          {(keyword || category || source || intent !== 'all') ? (
            <MdButton
              variant="tonal"
              size="sm"
              onClick={() => {
                setIntent('all');
                setCategory('');
                setSource('');
                setKeywordInput('');
                setKeyword('');
                setPage(1);
              }}
            >
              重置筛选条件
            </MdButton>
          ) : null}
        </div>
      ) : (
        <div className="uc-feed-list">
          {visibleItems.map((item) => {
            const isYouth = item.source === 'youth-enrolling' || item.secondClassroom;
            const youthItemId = item.source === 'youth-enrolling' ? youthItemIdOf(item) : null;
            const series = item.enrollment?.series === true;
            const registration = youthResults.get(youthItemId);
            const registered = youthRegistered.get(youthItemId) ?? item.registered;
            const pending = ['uncertain', 'busy', 'executing', 'processing'].includes(registration?.state) && registration.planId;
            const canSave = !series && Number.isFinite(item.start) && Boolean(item.date) && item.intent === 'activity';
            const liked = likedIds.has(item.id);
            const sourceLabel = sourceLabelMap.get(item.source) ?? item.source;

            return (
              <article key={item.id} className="uc-feed-card">
                <div className="uc-feed-card-top">
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0, flex: 1 }}>
                    <div className="uc-chip-row">
                      <MdBadge tone={isYouth ? 'tertiary' : item.intent === 'activity' ? 'primary' : 'neutral'}>
                        {sourceLabel}
                      </MdBadge>
                      {isYouth ? <MdBadge tone="tertiary">第二课堂</MdBadge> : null}
                      {registered === true ? <MdBadge tone="success">已报名</MdBadge> : null}
                      {item.hours != null ? <MdBadge tone="secondary" className="uc-tabular">{item.hours} 学时</MdBadge> : null}
                      {isYouth ? <YouthQuotaBadges item={item} /> : null}
                      {!series && item.past && item.start != null ? <MdBadge tone="neutral">已结束</MdBadge> : null}
                    </div>

                    <h3 className="uc-feed-card-title">
                      {youthItemId ? (
                        <button
                          type="button"
                          className="uc-feed-title-btn"
                          onClick={() => {
                            handleOpenItem(item);
                            setYouthActivity({ id: youthItemId, title: item.title });
                          }}
                        >
                          {item.title}
                        </button>
                      ) : (
                        <SafeLink href={item.source === 'youth-enrolling' ? null : item.url} onClick={() => handleOpenItem(item)}>
                          {item.title}
                        </SafeLink>
                      )}
                    </h3>
                  </div>
                </div>

                <div className="uc-feed-meta uc-tabular">
                  {series ? <span>查看场次</span> : <>
                    <span>
                      {item.start != null || item.intent === 'activity'
                        ? `活动时间：${item.date ?? '未注明'}`
                        : `发布日期：${item.date ?? '未注明'}`}
                    </span>
                    {item.time ? <span>{item.time}</span> : null}
                  </>}
                  {item.publishDate && <span>发布于 {item.publishDate}</span>}
                  {item.location ? <span>地点：{item.location}</span> : null}
                  {item.organizer ? <span>主办：{item.organizer}</span> : null}
                </div>

                {!series && item.reason ? (
                  <div className="uc-feed-reason">
                    <SparkleIcon size={14} />
                    <span>{item.reason}</span>
                    {Array.isArray(item.alsoIn) && item.alsoIn.length ? (
                      <span className="uc-muted">· 同步见于 {item.alsoIn.join('、')}</span>
                    ) : null}
                  </div>
                ) : null}

                <div className="uc-feed-actions">
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {canSave ? (
                      <MdButton
                        variant={item.saved ? 'filled' : 'tonal'}
                        size="sm"
                        disabled={savingIds.has(item.id)}
                        icon={<BookmarkIcon size={15} filled={Boolean(item.saved)} />}
                        onClick={() => void handleSaveToggle(item)}
                      >
                        {item.saved ? '已收藏到日程' : '收藏到日程'}
                      </MdButton>
                    ) : null}
                    {youthItemId && (series || pending || registered === true || !item.past) && (
                      <MdButton variant="tonal" size="sm" onClick={() => setYouthActivity({ id: youthItemId, title: item.title,
                        initialAction: series || pending ? null : registered === true ? 'cancel' : 'enroll' })}>
                        {series ? '选择报名场次' : pending ? '核对状态' : registered === true ? '取消报名' : '报名'}
                      </MdButton>
                    )}
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <MdButton
                      variant={liked ? 'tonal' : 'text'}
                      size="sm"
                      disabled={likingIds.has(item.id)}
                      icon={<ThumbUpIcon size={15} />}
                      onClick={() => void handleLike(item)}
                    >
                      {liked ? '已赞' : '有用'}
                    </MdButton>
                    <MdButton
                      variant="text"
                      size="sm"
                      icon={<ThumbDownIcon size={15} />}
                      onClick={() => handleDislike(item)}
                    >
                      不感兴趣
                    </MdButton>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {totalCount > 0 ? (
        <nav className="uc-pagination" aria-label="资讯分页">
          <span className="uc-pagination-info uc-muted uc-tabular">
            共 {totalCount} 条 · 第 {currentPage} / {safeTotalPages} 页
          </span>
          <div className="uc-pagination-controls">
            <MdButton
              variant="outlined"
              size="sm"
              icon={<ChevronLeftIcon size={15} />}
              disabled={currentPage <= 1 || loading}
              onClick={() => goToPage(currentPage - 1)}
            >
              上一页
            </MdButton>
            {buildPageNumbers(currentPage, safeTotalPages).map((entry, idx) => (
              entry === '…' ? (
                <span key={`ellipsis-${idx}`} className="uc-page-ellipsis" aria-hidden="true">…</span>
              ) : (
                <button
                  key={entry}
                  type="button"
                  className="uc-page-btn uc-tabular"
                  aria-current={entry === currentPage ? 'page' : undefined}
                  aria-label={`第 ${entry} 页`}
                  disabled={loading}
                  onClick={() => goToPage(entry)}
                >
                  {entry}
                </button>
              )
            ))}
            <MdButton
              variant="outlined"
              size="sm"
              disabled={currentPage >= safeTotalPages || loading}
              onClick={() => goToPage(currentPage + 1)}
            >
              <span>下一页</span>
              <ChevronRightIcon size={15} />
            </MdButton>
          </div>
        </nav>
      ) : null}

      {youthActivity && <YouthDetailDialog key={`${accountVersion}:${youthActivity.id}`} activity={youthActivity}
        actionResults={youthResults} registeredById={youthRegistered} onActionResult={rememberYouthResult}
        onClose={closeYouthActivity} onVerified={handleYouthVerified} />}

      {/* Recommender Profile Dialog */}
      <FeedProfileDialog
        open={profileOpen}
        onClose={() => setProfileOpen(false)}
        localInterests={interests}
        onUpdateInterests={handleInterestsChanged}
        onProfileChanged={() => void loadFeed()}
        onShowSnackbar={onShowSnackbar}
      />

      {/* Custom Feeds Dialog */}
      <CustomFeedsDialog
        open={customOpen}
        onClose={() => setCustomOpen(false)}
        onChanged={() => void loadFeed()}
        onReportFault={onReportFault}
      />
    </div>
  );
}

function CustomFeedsDialog({ open, onClose, onChanged, onReportFault }) {
  const [subs, setSubs] = useState([]);
  const [label, setLabel] = useState('');
  const [url, setUrl] = useState('');
  const [format, setFormat] = useState('auto');
  const [defaultIntent, setDefaultIntent] = useState('auto');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState(null);

  const loadList = useCallback(async (signal) => {
    setLoading(true);
    setError(null);
    try {
      const list = await campusApi('feed-custom-list', {}, signal);
      if (!signal?.aborted) setSubs(Array.isArray(list) ? list : []);
    } catch (err) {
      if (!signal?.aborted) setError(err);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) {
      setConfirmRemoveId(null);
      return undefined;
    }
    const controller = new AbortController();
    void loadList(controller.signal);
    return () => controller.abort();
  }, [open, loadList]);

  const handleAdd = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await campusApi('feed-custom-add', {
        label: label.trim(),
        url: url.trim(),
        format,
        defaultIntent
      });
      setSubs(Array.isArray(res?.subscriptions) ? res.subscriptions : []);
      setLabel('');
      setUrl('');
      onChanged?.();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async (id) => {
    setBusy(true);
    setError(null);
    try {
      const res = await campusApi('feed-custom-remove', { id });
      setSubs(Array.isArray(res?.subscriptions) ? res.subscriptions : []);
      setConfirmRemoveId(null);
      onChanged?.();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <MdDialog
      open={open}
      onClose={() => { if (!busy) onClose(); }}
      closedBy={busy ? 'none' : 'any'}
      title="自定义 RSS / Atom / JSON 订阅源"
      footer={<MdButton variant="tonal" disabled={busy} onClick={onClose}>关闭</MdButton>}
    >
      <form onSubmit={handleAdd} className="uc-surface-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <strong style={{ fontSize: 'var(--md-sys-typescale-title-small-size)' }}>添加公开订阅源（仅限 https://）</strong>
        <label className="uc-field">
          <span className="uc-field-label">名称</span>
          <input
            className="uc-input"
            required
            maxLength={80}
            placeholder="例如：LUG 博客 / 学院活动源"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
        </label>
        <label className="uc-field">
          <span className="uc-field-label">订阅地址</span>
          <input
            className="uc-input"
            type="url"
            required
            maxLength={500}
            placeholder="https://example.org/feed.xml"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
        </label>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <label className="uc-field">
            <span className="uc-field-label">格式</span>
            <select className="uc-select" value={format} onChange={(e) => setFormat(e.target.value)}>
              <option value="auto">自动识别</option>
              <option value="xml">RSS / Atom XML</option>
              <option value="json">静态 JSON</option>
            </select>
          </label>
          <label className="uc-field">
            <span className="uc-field-label">默认归类</span>
            <select className="uc-select" value={defaultIntent} onChange={(e) => setDefaultIntent(e.target.value)}>
              <option value="auto">自动</option>
              <option value="activity">活动</option>
              <option value="notice">通知</option>
            </select>
          </label>
        </div>
        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <MdButton type="submit" variant="filled" size="sm" icon={<PlusIcon size={15} />} disabled={busy}>
            添加订阅
          </MdButton>
        </div>
      </form>

      {error ? (
        <MdStatusBanner
          tone="error"
          action={<FaultReportButton fault={faultOf(error)} tool="desktop_feed" onReportFault={onReportFault} />}
        >
          {error.message}
        </MdStatusBanner>
      ) : null}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <strong style={{ fontSize: 'var(--md-sys-typescale-title-small-size)' }}>
          已订阅源（{subs.length}/15）
        </strong>
        {loading ? <p className="uc-muted">正在加载…</p> : null}
        {!loading && subs.length === 0 ? (
          <p className="uc-muted" style={{ margin: 0 }}>暂未添加自定义订阅源。</p>
        ) : (
          subs.map((sub) => (
            <div key={sub.id} className="uc-tool-item">
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ fontWeight: 600 }}>{sub.label}</div>
                <div className="uc-muted" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)', overflowWrap: 'anywhere' }}>
                  {sub.url}
                </div>
                <div className="uc-muted uc-tabular" style={{ fontSize: 'var(--md-sys-typescale-label-small-size)', marginTop: 2 }}>
                  {sub.itemCount ?? 0} 条 · {sub.error ? `抓取失败：${sub.error}` : sub.fetchedAt ? `更新于 ${shIsoDate(sub.fetchedAt)} ${shClock(sub.fetchedAt)}` : '待抓取'}
                </div>
              </div>
              {confirmRemoveId === sub.id ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 'none' }}>
                  <MdButton variant="text" size="sm" disabled={busy} onClick={() => setConfirmRemoveId(null)}>
                    取消
                  </MdButton>
                  <MdButton variant="danger" size="sm" disabled={busy} onClick={() => void handleRemove(sub.id)}>
                    确认移除
                  </MdButton>
                </div>
              ) : (
                <MdIconButton
                  label={`移除 ${sub.label}`}
                  disabled={busy}
                  onClick={() => setConfirmRemoveId(sub.id)}
                >
                  <TrashIcon size={16} />
                </MdIconButton>
              )}
            </div>
          ))
        )}
      </div>
    </MdDialog>
  );
}

function youthItemIdOf(item) {
  if (typeof item?.youthItemId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(item.youthItemId)) {
    return item.youthItemId;
  }
  const match = /^youth-enrolling:([A-Za-z0-9_-]{1,128})$/.exec(String(item?.id ?? ''));
  return match ? match[1] : null;
}

