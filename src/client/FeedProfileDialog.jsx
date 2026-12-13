import React, { useCallback, useEffect, useState } from 'react';
import { campusApi } from './api.mjs';
import { CloseIcon } from './icons.jsx';
import { MdBadge, MdButton, MdChip, MdDialog, MdStatusBanner } from './ui.jsx';

const DEGREE_LABELS = Object.freeze({
  undergrad: '本科生',
  master: '硕士研究生',
  phd: '博士研究生'
});

const FOCUS_STAGE_OPTIONS = [
  { value: 'course_credits', label: '选课与学分' },
  { value: 'youth_credits', label: '二课五育' },
  { value: 'research_competition', label: '科研与竞赛' },
  { value: 'grad_admission', label: '升学与保研' },
  { value: 'abroad', label: '出国交流' },
  { value: 'career', label: '实习就业' }
];

function hasManualOverride(manual) {
  return Boolean(manual?.focusStages?.length);
}

export function FeedProfileDialog({
  open,
  onClose,
  localInterests = [],
  onUpdateInterests,
  onProfileChanged,
  onShowSnackbar
}) {
  const [profile, setProfile] = useState(null);
  const [tags, setTags] = useState(localInterests);
  const [newTag, setNewTag] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);
  const [confirmError, setConfirmError] = useState('');

  const loadProfile = useCallback(async () => {
    setErrorMsg('');
    try {
      const data = await campusApi('feed-profile');
      setProfile(data);
      setTags(data?.pinnedInterests ?? localInterests);
    } catch (err) {
      setErrorMsg(err.message);
    }
  }, [localInterests]);

  useEffect(() => {
    if (open) void loadProfile();
  }, [open, loadProfile]);

  const updateIdentity = async (payload, message) => {
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await campusApi('feed-profile-identity', payload);
      setProfile(res?.profile ?? null);
      onProfileChanged?.();
      if (message) onShowSnackbar?.({ message });
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setBusy(false);
    }
  };

  const persistTags = async (nextTags) => {
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await campusApi('feed-feedback', { action: 'set_interests', interests: nextTags });
      const saved = res?.pinnedInterests ?? nextTags;
      setTags(saved);
      onUpdateInterests?.(saved);
      onProfileChanged?.();
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleAddTag = (e) => {
    e.preventDefault();
    const cleaned = newTag.trim();
    if (!cleaned) return;
    if (!tags.some((t) => t.toLowerCase() === cleaned.toLowerCase())) {
      const next = [...tags, cleaned].slice(0, 24);
      setNewTag('');
      void persistTags(next);
    } else {
      setNewTag('');
    }
  };

  const handleUnmute = async (action, key, value) => {
    setBusy(true);
    setErrorMsg('');
    try {
      await campusApi('feed-feedback', { action, [key]: value });
      await loadProfile();
      onProfileChanged?.();
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleUndoTune = async (adjustmentId) => {
    setBusy(true);
    setErrorMsg('');
    try {
      await campusApi('feed-tune', { action: 'undo', adjustmentId });
      await loadProfile();
      onProfileChanged?.();
      onShowSnackbar?.({ message: '已撤销该话题微调' });
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setBusy(false);
    }
  };

  // Opening this confirmation is local only; the clearing RPC is sent by 清除 below.
  const handleResetRequest = () => {
    setConfirmError('');
    setConfirmResetOpen(true);
  };

  const handleResetConfirm = async () => {
    setBusy(true);
    setConfirmError('');
    try {
      const res = await campusApi('feed-feedback', { action: 'reset', confirm: true });
      setProfile(res?.profile ?? null);
      setTags([]);
      onUpdateInterests?.([]);
      onProfileChanged?.();
      setConfirmResetOpen(false);
      onShowSnackbar?.({ message: '已清除本地推荐偏好画像与识别到的身份' });
    } catch (err) {
      setConfirmError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleResumeAutoIdentity = async () => {
    await updateIdentity({ autoEnabled: true }, '已恢复自动识别身份');
  };

  const identity = profile?.identity;
  const manual = identity?.manual ?? { focusStages: [] };
  const auto = identity?.autoEnabled !== false ? identity?.auto : null;
  const sourceLabelOf = (id) => profile?.sourceLabels?.[id] ?? id;

  const toggleManualStage = (stage) => {
    const current = manual.focusStages ?? [];
    const next = current.includes(stage) ? current.filter((s) => s !== stage) : [...current, stage];
    void updateIdentity({ manual: { focusStages: next } });
  };

  const degreeText = auto?.degreeLevel ? (DEGREE_LABELS[auto.degreeLevel] ?? auto.degreeLevel) : '待教务自动读取';
  const gradeText = auto?.gradeYear ? `${auto.gradeYear} 级` : '待教务自动读取';
  const collegeMajorText = [
    auto?.colleges?.length ? auto.colleges.join('、') : '',
    auto?.major || '',
    auto?.hasMinor ? '含辅修/双学位' : ''
  ].filter(Boolean).join(' · ') || '待教务自动读取';
  const campusText = auto?.campusZones?.length
    ? auto.campusZones.map((z) => (z === 'gaoxin' ? '高新园区' : '本部（东/西/中/南/北）')).join(' / ')
    : '按课表自动判断';

  return (
    <MdDialog
      open={open}
      onClose={onClose}
      size="lg"
      title="兴趣偏好与本地推荐画像"
      footer={(
        <>
          <MdButton
            variant="text"
            disabled={busy}
            style={{ color: 'var(--md-sys-color-error)', marginInlineEnd: 'auto' }}
            onClick={handleResetRequest}
          >
            清除画像
          </MdButton>
          <MdButton variant="tonal" onClick={onClose}>完成</MdButton>
        </>
      )}
    >
      <p className="uc-muted" style={{ margin: 0 }}>
        所有校园身份与推荐特征均保存在本机，用于为你排序校园资讯与 NotifAI 通知，绝不外发。
      </p>

      {errorMsg ? <MdStatusBanner tone="error">{errorMsg}</MdStatusBanner> : null}

      {/* Section 1: Campus Identity */}
      <div className="uc-identity-card">
        <div className="uc-account-row uc-account-row--spread">
          <strong style={{ fontSize: 'var(--md-sys-typescale-title-small-size)' }}>我的校园身份</strong>
          {hasManualOverride(manual) ? (
            <MdButton
              variant="text"
              size="sm"
              disabled={busy}
              onClick={() => void updateIdentity({ resetManual: true }, '已清除当前关注阶段')}
            >
              清除关注阶段
            </MdButton>
          ) : null}
        </div>

        <div className="uc-switch-row">
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={identity?.autoEnabled !== false}
              disabled={busy}
              onChange={(e) => void updateIdentity({ autoEnabled: e.target.checked })}
            />
            <span>启用自动识别</span>
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={identity?.youthGapBoostEnabled !== false}
              disabled={busy}
              onChange={(e) => void updateIdentity({ youthGapBoostEnabled: e.target.checked })}
            />
            <span>二课五育补缺加权</span>
          </label>
        </div>

        {identity?.autoEnabled === false ? (
          <div className="uc-muted" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
            自动身份识别已暂停，可在下方重新启用。
          </div>
        ) : (
          <>
            <div className="uc-identity-grid">
              <div className="uc-field">
                <span className="uc-field-label">学历层次</span>
                <div className="uc-surface-card" style={{ padding: '8px 10px', fontSize: 'var(--md-sys-typescale-body-medium-size)' }}>
                  {degreeText}
                </div>
              </div>
              <div className="uc-field">
                <span className="uc-field-label">入学年份 / 年级</span>
                <div className="uc-surface-card" style={{ padding: '8px 10px', fontSize: 'var(--md-sys-typescale-body-medium-size)' }}>
                  {gradeText}
                </div>
              </div>
              <div className="uc-field">
                <span className="uc-field-label">学院 / 专业</span>
                <div className="uc-surface-card" style={{ padding: '8px 10px', fontSize: 'var(--md-sys-typescale-body-medium-size)' }}>
                  {collegeMajorText}
                </div>
              </div>
              <div className="uc-field">
                <span className="uc-field-label">常驻校区</span>
                <div className="uc-surface-card" style={{ padding: '8px 10px', fontSize: 'var(--md-sys-typescale-body-medium-size)' }}>
                  {campusText}
                </div>
              </div>
            </div>
            <div className="uc-muted" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
              {auto?.youthGapModules?.length ? `五育缺口：${auto.youthGapModules.join('、')} · ` : ''}
              {identity?.autoSources?.length ? `来源：${identity.autoSources.join('、')} · ` : ''}
              学历、年级与学院由教务系统自动读取，常驻校区按本学期课表自动判断，均仅保存脱敏标签于本机。
            </div>
          </>
        )}

        <div className="uc-field">
          <span className="uc-field-label">当前关注阶段</span>
          <div className="uc-chip-row">
            {FOCUS_STAGE_OPTIONS.map((stage) => (
              <MdChip
                key={stage.value}
                selected={manual.focusStages?.includes(stage.value)}
                disabled={busy}
                onClick={() => toggleManualStage(stage.value)}
              >
                {stage.label}
              </MdChip>
            ))}
          </div>
        </div>
      </div>

      {/* Section 2: Pinned Interests & Learned Topics */}
      <div className="uc-surface-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <strong style={{ fontSize: 'var(--md-sys-typescale-title-small-size)' }}>关注关键词</strong>
        <form onSubmit={handleAddTag} style={{ display: 'flex', gap: 8 }}>
          <input
            className="uc-input"
            placeholder="例如：Linux、人工智能、物理、志愿"
            maxLength={60}
            value={newTag}
            onChange={(e) => setNewTag(e.target.value)}
          />
          <MdButton type="submit" variant="filled" size="sm" disabled={busy || !newTag.trim()}>
            添加
          </MdButton>
        </form>
        <div className="uc-chip-row">
          {tags.length ? tags.map((tag) => (
            <button
              key={tag}
              type="button"
              className="uc-chip uc-chip--selected"
              title="点击移除"
              disabled={busy}
              onClick={() => void persistTags(tags.filter((x) => x !== tag))}
            >
              <span>{tag}</span>
              <CloseIcon size={13} />
            </button>
          )) : <span className="uc-muted">暂未固定兴趣词</span>}
        </div>
      </div>

      {profile ? (
        <div className="uc-surface-card--outlined uc-surface-card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong style={{ fontSize: 'var(--md-sys-typescale-title-small-size)' }}>本机学习画像</strong>
            <span className="uc-muted uc-tabular" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
              正反馈 {profile.stats?.totalPositive ?? 0} · 负反馈 {profile.stats?.totalNegative ?? 0}
            </span>
          </div>

          {profile.topics?.length ? (
            <div>
              <div className="uc-field-label" style={{ marginBottom: 6 }}>学到的话题与来源</div>
              <div className="uc-chip-row">
                {profile.topics.slice(0, 10).map((t) => (
                  <MdBadge key={t.id} tone="secondary">
                    {t.label}{t.sourceLabels?.length ? ` · ${t.sourceLabels.map(sourceLabelOf).join('、')}` : ''}
                  </MdBadge>
                ))}
              </div>
            </div>
          ) : null}

          {profile.topicAdjustments?.length ? (
            <div>
              <div className="uc-field-label" style={{ marginBottom: 6 }}>对话微调（点击撤销）</div>
              <div className="uc-chip-row">
                {profile.topicAdjustments.slice(0, 8).map((a) => (
                  <MdChip
                    key={a.id}
                    onClick={busy ? undefined : () => void handleUndoTune(a.id)}
                    title="撤销这项话题微调"
                  >
                    {`${a.directionLabel}「${a.label}」·${a.strengthLabel} · ${sourceLabelOf(a.sourceLabel)}`}
                  </MdChip>
                ))}
              </div>
            </div>
          ) : null}

          {profile.mutedSources?.length ? (
            <div>
              <div className="uc-field-label" style={{ marginBottom: 6 }}>已屏蔽来源（点击恢复）</div>
              <div className="uc-chip-row">
                {profile.mutedSources.map((s) => (
                  <MdChip key={s} onClick={() => void handleUnmute('unmute_source', 'source', s)}>
                    恢复 {sourceLabelOf(s)}
                  </MdChip>
                ))}
              </div>
            </div>
          ) : null}

          {profile.mutedTopics?.length ? (
            <div>
              <div className="uc-field-label" style={{ marginBottom: 6 }}>已屏蔽话题（点击恢复）</div>
              <div className="uc-chip-row">
                {profile.mutedTopics.map((t) => (
                  <MdChip key={t} onClick={() => void handleUnmute('unmute_topic', 'topic', t)}>
                    恢复 {t}
                  </MdChip>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {profile && !busy && profile.identity?.autoEnabled === false ? (
        <MdStatusBanner
          tone="info"
          action={(
            <MdButton variant="text" size="sm" onClick={() => void handleResumeAutoIdentity()}>
              恢复自动识别
            </MdButton>
          )}
        >
          已停止自动识别身份，推荐仅按固定兴趣词与关注阶段排序。
        </MdStatusBanner>
      ) : null}

      {/* Opening this confirmation is local only; the clearing RPC is sent by 清除 below. */}
      <MdDialog
        open={confirmResetOpen}
        onClose={() => { if (!busy) setConfirmResetOpen(false); }}
        closedBy={busy ? 'none' : 'any'}
        size="sm"
        title="清除画像与身份？"
        footer={(
          <>
            <MdButton
              buttonRef={(button) => button?.setAttribute('autofocus', '')}
              variant="text"
              disabled={busy}
              onClick={() => setConfirmResetOpen(false)}
            >
              取消
            </MdButton>
            <MdButton
              variant="filled"
              disabled={busy}
              style={{ background: 'var(--md-sys-color-error)' }}
              onClick={() => void handleResetConfirm()}
            >
              清除
            </MdButton>
          </>
        )}
      >
        <p style={{ margin: 0 }}>
          将清除本机的学习信号、固定兴趣词、关注阶段、屏蔽来源与话题，以及自动识别到的校园身份（年级、学院、校区等）。收藏与本地待办不受影响。
        </p>
        <p className="uc-muted" style={{ margin: 0 }}>
          清除后不再自动识别身份，可在本窗口中恢复。此操作无法撤销。
        </p>
        {confirmError ? <MdStatusBanner tone="error">{confirmError}</MdStatusBanner> : null}
      </MdDialog>
    </MdDialog>
  );
}
