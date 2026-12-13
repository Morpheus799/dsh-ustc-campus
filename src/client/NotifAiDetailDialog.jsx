import React, { useEffect, useRef, useState } from 'react';
import { campusApi, faultOf, safeExternalUrl } from './api.mjs';
import { BookmarkIcon, DownloadIcon, RefreshIcon, TaskCheckIcon } from './icons.jsx';
import { FaultReportButton } from './FaultReportButton.jsx';
import { SafeMarkdown } from './SafeMarkdown.jsx';
import { MdBadge, MdButton, MdDialog, MdStatusBanner, SafeLink } from './ui.jsx';

const CONTENT_TYPE_LABELS = Object.freeze({
  notice: '通知公告',
  news: '新闻',
  public_notice: '公示',
  other: '其他'
});

export function NotifAiDetailDialog({
  open,
  notice,
  onClose,
  onBookmarkToggle,
  onOpenTodo,
  bookmarkBusy = false,
  onReportFault
}) {
  const [detail, setDetail] = useState(null);
  const [loading, setLoading] = useState(false);
  const [upstreamError, setUpstreamError] = useState('');
  const [detailFault, setDetailFault] = useState(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const loadedIdRef = useRef(null);
  const noticeId = notice?.id ?? null;

  useEffect(() => {
    if (!open || !notice) {
      setDetail(null);
      setLoading(false);
      setUpstreamError('');
      setDetailFault(null);
      setReloadNonce(0);
      loadedIdRef.current = null;
      return;
    }
    if (loadedIdRef.current && loadedIdRef.current !== notice.id) {
      loadedIdRef.current = null;
      setReloadNonce(0);
    }
    setDetail((prev) => (prev?.id === notice.id
      ? {
        ...prev,
        ...notice,
        contentLoaded: Boolean(prev.contentLoaded || notice.contentLoaded),
        cleanContent: notice.cleanContent ?? prev.cleanContent
      }
      : notice));
  }, [open, notice]);

  useEffect(() => {
    if (!open || !noticeId) return undefined;
    setUpstreamError('');
    setDetailFault(null);
    if ((notice?.upstreamMissing && !notice.contentLoaded) ||
        (reloadNonce === 0 && (typeof notice?.cleanContent === 'string' || loadedIdRef.current === noticeId))) {
      setLoading(false);
      return undefined;
    }

    const controller = new AbortController();
    setLoading(true);
    campusApi('notifai-detail', { id: noticeId, ...(reloadNonce > 0 ? { refresh: true } : {}) }, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        if (res?.item) {
          if (res.item.contentLoaded) loadedIdRef.current = noticeId;
          setDetail(res.item);
        }
        if (res?.upstreamError) setUpstreamError(res.upstreamError);
        setDetailFault(!res?.item?.contentLoaded ? faultOf(res) : null);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setUpstreamError(err.message);
        setDetailFault(faultOf(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [open, noticeId, notice?.contentLoaded, notice?.upstreamMissing, reloadNonce]);

  const item = detail?.id === noticeId ? detail : notice;
  const officialHref = safeExternalUrl(item?.originUrl);

  return (
    <MdDialog
      open={open}
      onClose={onClose}
      size="lg"
      title={item?.title ?? '通知详情'}
      footer={(
        <>
          {officialHref ? (
            <SafeLink href={officialHref} className="uc-btn uc-btn--outlined uc-btn--sm">
              查看官网原文
            </SafeLink>
          ) : null}
          {item ? (
            <>
              <MdButton
                variant={item.bookmarked ? 'filled' : 'tonal'}
                size="sm"
                disabled={bookmarkBusy}
                icon={<BookmarkIcon size={15} filled={Boolean(item.bookmarked)} />}
                onClick={() => onBookmarkToggle?.(item)}
              >
                {item.bookmarked ? '已收藏' : '收藏'}
              </MdButton>
              <MdButton
                variant={item.todoItemId ? 'outlined' : 'tonal'}
                size="sm"
                icon={<TaskCheckIcon size={15} />}
                onClick={() => onOpenTodo?.(item)}
              >
                {item.todoItemId ? '已加待办' : '加入待办'}
              </MdButton>
            </>
          ) : null}
          <MdButton variant="tonal" size="sm" onClick={onClose}>关闭</MdButton>
        </>
      )}
    >
      {item ? (
        <>
          <div className="uc-chip-row">
            <MdBadge tone="primary">{item.source}</MdBadge>
            {item.sourceGroup ? <MdBadge tone="neutral">{item.sourceGroup}</MdBadge> : null}
            {item.contentType ? (
              <MdBadge tone="neutral">{CONTENT_TYPE_LABELS[item.contentType] ?? item.contentType}</MdBadge>
            ) : null}
            {item.targetAudience ? <MdBadge tone="secondary">面向：{item.targetAudience}</MdBadge> : null}
            {item.publishDate ? <MdBadge tone="neutral">发布日期：{item.publishDate}</MdBadge> : null}
            {item.deadline ? (
              <MdBadge tone={item.expired ? 'neutral' : 'warning'}>
                {item.expired ? `已截止（${item.deadline} 日历日）` : `截止日期：${item.deadline}（日历日）`}
              </MdBadge>
            ) : null}
          </div>

          {item.aiSummary ? (
            <div className="uc-surface-card" style={{ padding: '12px 14px' }}>
              <div className="uc-field-label" style={{ marginBottom: 4 }}>AI 摘要（本机展示）</div>
              <p style={{ margin: 0 }}>{item.aiSummary}</p>
            </div>
          ) : null}

          {item.upstreamMissing && !item.contentLoaded ? (
            <MdStatusBanner tone="warning">
              原通知已从上游下线，本机未缓存正文。
            </MdStatusBanner>
          ) : null}

          {item.upstreamMissing && item.contentLoaded ? (
            <MdStatusBanner tone="info">
              原通知已从上游下线，当前展示本机缓存快照。
            </MdStatusBanner>
          ) : null}

          {upstreamError ? (
            <MdStatusBanner
              tone="warning"
              action={(
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <MdButton
                    variant="text"
                    size="sm"
                    icon={<RefreshIcon size={14} />}
                    onClick={() => setReloadNonce((n) => n + 1)}
                  >
                    重试
                  </MdButton>
                  {!item.contentLoaded ? (
                    <FaultReportButton fault={detailFault} tool="desktop_notifai" onReportFault={onReportFault} />
                  ) : null}
                </div>
              )}
            >
              正文加载受限：{upstreamError}
            </MdStatusBanner>
          ) : null}

          {loading ? (
            <div className="uc-tool-progress" aria-label="正在加载正文">
              <div className="uc-tool-progress-bar" />
            </div>
          ) : null}

          {item.contentLoaded && typeof item.cleanContent === 'string' ? (
            item.cleanContent ? (
              <SafeMarkdown content={item.cleanContent} />
            ) : (
              <p className="uc-muted" style={{ margin: 0 }}>该通知暂无额外正文内容。</p>
            )
          ) : null}

          {item.attachments?.length ? (
            <div className="uc-surface-card uc-surface-card--outlined" style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 6 }}>
              <strong style={{ fontSize: 'var(--md-sys-typescale-title-small-size)' }}>
                附件链接（{item.attachments.length}）
              </strong>
              {item.attachments.map((att, idx) => (
                <SafeLink key={`${att.url}-${idx}`} href={att.url} className="uc-link">
                  <DownloadIcon size={14} />
                  <span>{att.name || '下载附件'}</span>
                </SafeLink>
              ))}
            </div>
          ) : null}
        </>
      ) : null}
    </MdDialog>
  );
}
