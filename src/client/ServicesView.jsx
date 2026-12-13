import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  addDaysIso,
  campusApi,
  CAMPUSES,
  faultOf,
  isWeekendIso,
  shCurrentMinutes,
  shIsoDate
} from './api.mjs';
import { FaultReportButton } from './FaultReportButton.jsx';
import {
  AccountIcon,
  BusIcon,
  CalendarIcon,
  RefreshIcon,
  SwapIcon
} from './icons.jsx';
import {
  MdBadge,
  MdButton,
  MdDialog,
  MdIconButton,
  MdStatusBanner,
  SafeLink
} from './ui.jsx';
import { TrainingPlanDialog } from './TrainingPlanDialog.jsx';

import gradesMark from './marks/grades.png';
import planMark from './marks/plan.png';
import mineMark from './marks/mine.png';
import reviewsMark from './marks/reviews.png';
import shelfMark from './marks/shelf.png';
import timetableMark from './marks/timetable.png';
import blackboardMark from './marks/blackboard.png';
import youthMark from './marks/youth.png';
import westMark from './marks/west.png';
import hightechMark from './marks/high-tech.png';
import officeMark from './marks/office.png';

const QUICK_LINKS = [
  { title: '我的科大', mark: mineMark, url: 'https://wdkd.feixu.site/' },
  { title: '评课社区', mark: reviewsMark, url: 'https://icourse.club/' },
  { title: '也西书架', mark: shelfMark, url: 'https://twinjades.github.io/USTC_Study_Materials_Navigation/' },
  { title: '教务课表', mark: timetableMark, url: 'https://jw.ustc.edu.cn/for-std/course-table' },
  { title: 'Blackboard', mark: blackboardMark, url: 'https://www.bb.ustc.edu.cn/' },
  { title: '青春科大', mark: youthMark, url: 'https://young.ustc.edu.cn/login/sc-wisdom-group-learning/' },
  { title: '西区图书馆', mark: westMark, url: 'https://ic.lib.ustc.edu.cn/' },
  { title: '高新图书馆', mark: hightechMark, url: 'https://hs.lib.ustc.edu.cn/' },
  { title: '教务指南', mark: officeMark, url: 'https://www.teach.ustc.edu.cn/service/svc-student/' }
];

function formatCountdown(diffMin) {
  if (diffMin <= 0) return '即将发车';
  if (diffMin < 60) return `${diffMin} 分钟后`;
  const h = Math.floor(diffMin / 60);
  const m = diffMin % 60;
  return m ? `${h} 小时 ${m} 分钟后` : `${h} 小时后`;
}

export function ServicesView({ active, accountVersion, schoolStatus, onOpenSchoolDialog, onReportFault }) {
  const [gradesOpen, setGradesOpen] = useState(false);
  const [planOpen, setPlanOpen] = useState(false);

  return (
    <div className="uc-page-container">
      <div className="uc-services-page">
        <div className="uc-services-grid">
          <div className="uc-services-main">
            <ShuttleSection active={active} onReportFault={onReportFault} />
            <PersonalAcademicsSection
              onOpenGrades={() => setGradesOpen(true)}
              onOpenPlan={() => setPlanOpen(true)}
            />
          </div>
          <div className="uc-services-aside">
            <ExamsSection
              active={active}
              accountVersion={accountVersion}
              schoolStatus={schoolStatus}
              onOpenSchoolDialog={onOpenSchoolDialog}
              onReportFault={onReportFault}
            />
          </div>
          <div className="uc-services-links">
            <ExternalLinksSection />
          </div>
        </div>
      </div>
      <GradesDialog
        open={gradesOpen}
        onClose={() => setGradesOpen(false)}
        accountVersion={accountVersion}
        schoolStatus={schoolStatus}
        onOpenSchoolDialog={() => {
          setGradesOpen(false);
          onOpenSchoolDialog?.();
        }}
        onReportFault={onReportFault}
      />
      <TrainingPlanDialog
        open={planOpen}
        onClose={() => setPlanOpen(false)}
        accountVersion={accountVersion}
        schoolStatus={schoolStatus}
        onOpenSchoolDialog={onOpenSchoolDialog}
      />
    </div>
  );
}

const fetchedTime = value => new Date(value).toLocaleString('zh-CN', {
  timeZone: 'Asia/Shanghai', month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false
});

function ShuttleSection({ active, onReportFault }) {
  const [fromCampus, setFromCampus] = useState('东区');
  const [toCampus, setToCampus] = useState('西区');
  const [date, setDate] = useState(() => shIsoDate());
  const [manualScheduleType, setManualScheduleType] = useState(null);
  const [result, setData] = useState(null);
  const selection = [fromCampus, toCampus, date, manualScheduleType].join('|');
  const data = result?.selection === selection ? result.value : null;
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [errorFault, setErrorFault] = useState(null);
  const [nowMin, setNowMin] = useState(() => shCurrentMinutes());
  const [selectedDep, setSelectedDep] = useState(null);

  const shuttleSeqRef = useRef(0);
  const shuttleCtrlRef = useRef(null);

  useEffect(() => {
    const t = setInterval(() => setNowMin(shCurrentMinutes()), 30_000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => () => {
    shuttleCtrlRef.current?.abort();
  }, []);

  const queryShuttle = useCallback(async (force = false) => {
    const seq = ++shuttleSeqRef.current;
    shuttleCtrlRef.current?.abort();
    setSelectedDep(null);
    setData(null);
    if (fromCampus === toCampus) {
      shuttleCtrlRef.current = null;
      setLoading(false);
      setErrorMsg('起点和终点不能是同一校区');
      setErrorFault(null);
      return;
    }
    const controller = new AbortController();
    shuttleCtrlRef.current = controller;
    setLoading(true);
    setErrorMsg('');
    setErrorFault(null);
    try {
      const res = await campusApi('campus-shuttle', {
        fromCampus,
        toCampus,
        date,
        force,
        ...(manualScheduleType ? { scheduleType: manualScheduleType } : {})
      }, controller.signal);
      if (controller.signal.aborted || seq !== shuttleSeqRef.current) return;
      setData({selection, value:res});
    } catch (err) {
      if (controller.signal.aborted || seq !== shuttleSeqRef.current) return;
      setErrorMsg(err.message);
      setErrorFault(faultOf(err));
    } finally {
      if (!controller.signal.aborted && seq === shuttleSeqRef.current) setLoading(false);
    }
  }, [fromCampus, toCampus, date, manualScheduleType]);

  useEffect(() => {
    if (active) void queryShuttle();
  }, [active, queryShuttle]);

  const isToday = date === shIsoDate();
  const nextDeparture = useMemo(() => {
    if (!isToday || !data?.departures?.length) return null;
    return data.departures.find((d) => d.minutes >= nowMin) ?? null;
  }, [isToday, data?.departures, nowMin]);

  const activeScheduleType = data?.dayType ?? manualScheduleType ?? data?.autoScheduleType
    ?? (isWeekendIso(date) ? 'holiday' : 'workday');
  const dayBadgeText = data?.dayBadge ?? (activeScheduleType === 'holiday' ? '节假日' : '工作日');
  const dayBadgeTone = data?.dayBasis === 'holiday_calendar'
    ? 'tertiary'
    : data?.dayBasis === 'makeup_workday'
      ? 'primary'
      : data?.dayBasis === 'manual_override'
        ? 'secondary'
        : 'neutral';

  const handleToggleSchedule = () => {
    const next = activeScheduleType === 'holiday' ? 'workday' : 'holiday';
    if (data?.autoScheduleType && next === data.autoScheduleType) {
      setManualScheduleType(null);
    } else {
      setManualScheduleType(next);
    }
  };

  const handleSwap = () => {
    setFromCampus(toCampus);
    setToCampus(fromCampus);
  };

  const transferNotice = data?.state === 'ok' && data?.transferNotice ? data.transferNotice : '';
  const showFooter = Boolean(transferNotice) || Boolean(data?.isVacationMonth);

  return (
    <section className="uc-surface-card" aria-label="校园班车速查">
      <div className="uc-section-head">
        <h2 className="uc-section-title">
          <BusIcon size={20} />
          <span>校园班车速查</span>
        </h2>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {data?.source?.url ? <SafeLink href={data.source.url}>官方时刻表</SafeLink> : null}
          <MdIconButton label="刷新班车时刻" disabled={loading} onClick={() => void queryShuttle(true)}>
            <RefreshIcon size={17} className={loading ? 'uc-icon-spin' : ''} />
          </MdIconButton>
        </div>
      </div>

      <div className="uc-shuttle-controls">
        <label className="uc-field" style={{ minWidth: 132 }}>
          <span className="uc-field-label">出发校区</span>
          <select className="uc-select" value={fromCampus} onChange={(e) => setFromCampus(e.target.value)}>
            {CAMPUSES.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </label>

        <MdIconButton label="对调起点和终点" variant="tonal" onClick={handleSwap}>
          <SwapIcon size={18} />
        </MdIconButton>

        <label className="uc-field" style={{ minWidth: 132 }}>
          <span className="uc-field-label">目的校区</span>
          <select className="uc-select" value={toCampus} onChange={(e) => setToCampus(e.target.value)}>
            {CAMPUSES.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </label>

        <div className="uc-field">
          <span className="uc-field-label">乘车日期</span>
          <div className="uc-shuttle-date-group">
            <input
              type="date"
              aria-label="乘车日期"
              className="uc-input"
              style={{ width: 146 }}
              value={date}
              onChange={(e) => {
                setDate(e.target.value);
                setManualScheduleType(null);
              }}
            />
            <MdBadge tone={dayBadgeTone}>{dayBadgeText}</MdBadge>
            <button
              type="button"
              className="uc-shuttle-switch-btn"
              disabled={loading}
              title={activeScheduleType === 'holiday' ? '手动切换为工作日时刻表' : '手动切换为节假日时刻表'}
              onClick={handleToggleSchedule}
            >
              {activeScheduleType === 'holiday' ? '切至工作日表' : '切至节假日表'}
            </button>
          </div>
        </div>
      </div>

      {errorMsg ? (
        <MdStatusBanner
          tone="error"
          action={<FaultReportButton fault={errorFault} tool="desktop_services" onReportFault={onReportFault} />}
        >
          {errorMsg}
        </MdStatusBanner>
      ) : null}

      {data?.source?.fetchedAt ? <small className="uc-muted">{data.stale ? '沿用缓存' : '时刻表读取于'} {fetchedTime(data.source.fetchedAt)}</small> : null}
      {data?.warnings?.map((w,i) => <MdStatusBanner key={i} tone="warning">{w.message ?? String(w)}</MdStatusBanner>)}
      {/* Next Departure Highlight */}
      {data?.state === 'ok' && isToday ? (
        <div className="uc-shuttle-next-card">
          <div>
            <div style={{ fontSize: 'var(--md-sys-typescale-label-medium-size)', opacity: 0.85 }}>
              {nextDeparture ? '最近可乘班次' : '今日班次状态'}
            </div>
            <div className="uc-shuttle-next-time uc-tabular">
              {nextDeparture ? nextDeparture.time : '今日已无后续班次'}
            </div>
            {nextDeparture ? (
              <div style={{ fontSize: 'var(--md-sys-typescale-body-small-size)', marginTop: 2 }}>
                {nextDeparture.route}
                {nextDeparture.publicBus ? ' · 公交/接驳车' : ''}
                {nextDeparture.note ? ` · ${nextDeparture.note}` : ''}
              </div>
            ) : null}
          </div>
          {nextDeparture ? (
            <MdBadge tone="primary" className="uc-tabular">
              {formatCountdown(nextDeparture.minutes - nowMin)}
            </MdBadge>
          ) : null}
        </div>
      ) : null}

      {loading && !data ? (
        <div className="uc-tool-progress"><div className="uc-tool-progress-bar" /></div>
      ) : null}

      {data && data.state !== 'ok' ? (
        <MdStatusBanner
          tone={data.state === 'unavailable' ? 'error' : 'info'}
          action={<FaultReportButton fault={faultOf(data)} tool="desktop_services" onReportFault={onReportFault} />}
        >
          {data.message ?? '暂无匹配班次'}
        </MdStatusBanner>
      ) : null}

      {data?.state === 'ok' && data.routes?.length ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {data.routes.map((route) => {
            const hasPublicBus = route.departures.some((d) => d.publicBus);
            const hasStopInfo = route.departures.some((d) => d.stopTimes || d.note || d.publicBus);
            return (
              <div key={route.id} className="uc-surface-card--outlined uc-surface-card" style={{ padding: 14 }}>
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 10 }}>
                  <strong style={{ fontSize: 'var(--md-sys-typescale-title-small-size)' }}>
                    {route.stops.join(' → ')}
                  </strong>
                  <div className="uc-chip-row">
                    {route.destinationIsIntermediate ? <MdBadge tone="neutral">经停到达</MdBadge> : null}
                    {route.originIsPassThrough ? <MdBadge tone="warning">始发站发车时刻</MdBadge> : null}
                    {hasPublicBus ? <MdBadge tone="secondary"># 公交/接驳车</MdBadge> : null}
                    <MdBadge tone="secondary" className="uc-tabular">{route.departures.length} 班</MdBadge>
                  </div>
                </div>
                <div className="uc-time-pills">
                  {route.departures.map((dep, idx) => {
                    const depKey = `${route.id}:${dep.time}:${idx}`;
                    const isPast = isToday && dep.minutes < nowMin;
                    const isNext = nextDeparture && dep.time === nextDeparture.time && route.stops.join(' → ') === nextDeparture.route;
                    const isSelected = selectedDep?.key === depKey;
                    const pillClass = [
                      'uc-time-pill uc-tabular',
                      isPast ? 'uc-time-pill--past' : '',
                      isNext ? 'uc-time-pill--next' : ''
                    ].filter(Boolean).join(' ');
                    const titleParts = [
                      dep.publicBus ? '# 公交/接驳车' : null,
                      dep.note,
                      dep.stopTimes ? Object.entries(dep.stopTimes).map(([k, v]) => `${k} ${v}`).join(' · ') : null
                    ].filter(Boolean);
                    return (
                      <button
                        key={depKey}
                        type="button"
                        className={pillClass}
                        style={{ border: isSelected ? '1px solid var(--md-sys-color-primary)' : undefined, cursor: hasStopInfo ? 'pointer' : 'default' }}
                        title={titleParts.join(' | ')}
                        aria-pressed={hasStopInfo ? isSelected : undefined}
                        onClick={() => {
                          if (!hasStopInfo) return;
                          setSelectedDep((prev) => (prev?.key === depKey ? null : { key: depKey, routeId: route.id, dep }));
                        }}
                      >
                        {dep.time}
                        {dep.publicBus ? ' · 公交' : ''}
                        {dep.saturdayOnly ? ' (仅周六)' : ''}
                      </button>
                    );
                  })}
                </div>
                {selectedDep && selectedDep.routeId === route.id ? (
                  <div className="uc-muted uc-tabular" style={{ marginTop: 8, fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
                    {[
                      `${selectedDep.dep.time} 班次`,
                      selectedDep.dep.publicBus ? '公交/接驳车' : '校内班车',
                      selectedDep.dep.note,
                      selectedDep.dep.stopTimes
                        ? `经停：${Object.entries(selectedDep.dep.stopTimes).map(([k, v]) => `${k} ${v}`).join(' · ')}`
                        : null
                    ].filter(Boolean).join(' · ')}
                  </div>
                ) : hasStopInfo ? (
                  <div className="uc-muted" style={{ marginTop: 6, fontSize: 'var(--md-sys-typescale-label-small-size)' }}>
                    点击车次可查看经停时刻与备注
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {showFooter ? (
        <div className="uc-shuttle-footer">
          <span className="uc-shuttle-note uc-muted">
            {transferNotice}
          </span>
          {data?.isVacationMonth ? (
            <span className="uc-shuttle-vacation uc-muted">寒暑假以公告为准</span>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function GradesDialog({ open, onClose, accountVersion, schoolStatus, onOpenSchoolDialog, onReportFault }) {
  const [termsData, setTermsData] = useState(null);
  const [semesterId, setSemesterId] = useState('0');
  const [trainTypeId, setTrainTypeId] = useState('');
  const [gradeData, setGradeData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [errorFault, setErrorFault] = useState(null);
  const [notConnected, setNotConnected] = useState(false);

  const isConnected = schoolStatus?.state === 'connected';
  const seqRef = useRef(0);
  const ctrlRef = useRef(null);
  const termsAccountRef = useRef(accountVersion);

  useEffect(() => () => {
    ctrlRef.current?.abort();
  }, []);

  const loadTermsAndGrades = useCallback(async (selSem = semesterId, selType = trainTypeId, { forceTerms = false } = {}) => {
    const seq = ++seqRef.current;
    ctrlRef.current?.abort();
    const controller = new AbortController();
    ctrlRef.current = controller;
    setLoading(true);
    setErrorMsg('');
    setErrorFault(null);
    setNotConnected(false);
    try {
      let currentTerms = (!forceTerms && termsAccountRef.current === accountVersion) ? termsData : null;
      if (!currentTerms) {
        currentTerms = await campusApi('grade-terms', {}, controller.signal);
        if (controller.signal.aborted || seq !== seqRef.current) return;
        termsAccountRef.current = accountVersion;
        setTermsData(currentTerms);
      }
      const effectiveType = selType || (currentTerms?.defaultTrainTypeId != null ? String(currentTerms.defaultTrainTypeId) : '');
      if (!selType && effectiveType) setTrainTypeId(effectiveType);

      const res = await campusApi('grade-read', {
        semesterId: Number(selSem) || 0,
        ...(effectiveType ? { trainTypeId: Number(effectiveType) } : {}),
        includeDetails: true
      }, controller.signal);
      if (controller.signal.aborted || seq !== seqRef.current) return;
      setGradeData(res);
    } catch (err) {
      if (controller.signal.aborted || seq !== seqRef.current) return;
      if (['SCHOOL_NOT_CONNECTED', 'not_connected', 'authentication_required'].includes(err.code)) {
        setNotConnected(true);
      } else {
        setErrorMsg(err.message);
        setErrorFault(faultOf(err));
      }
    } finally {
      if (!controller.signal.aborted && seq === seqRef.current) setLoading(false);
    }
  }, [accountVersion, termsData, semesterId, trainTypeId]);

  useEffect(() => {
    ctrlRef.current?.abort();
    setTermsData(null);
    setGradeData(null);
    setSemesterId('0');
    setTrainTypeId('');
  }, [accountVersion]);

  useEffect(() => {
    if (!open) {
      ctrlRef.current?.abort();
      return undefined;
    }
    if (!isConnected) {
      setNotConnected(true);
      return undefined;
    }
    const switchedAccount = termsAccountRef.current !== accountVersion;
    void loadTermsAndGrades(
      switchedAccount ? '0' : semesterId,
      switchedAccount ? '' : trainTypeId,
      { forceTerms: switchedAccount }
    );
    return () => ctrlRef.current?.abort();
  }, [open, isConnected, accountVersion]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleFilterChange = (nextSem, nextType) => {
    setSemesterId(nextSem);
    setTrainTypeId(nextType);
    if (isConnected) {
      void loadTermsAndGrades(nextSem, nextType);
    }
  };

  return (
    <MdDialog
      open={open}
      onClose={onClose}
      size="lg"
      title="成绩与绩点"
      footer={<MdButton variant="tonal" onClick={onClose}>关闭</MdButton>}
    >
      {notConnected || !isConnected ? (
        <div className="uc-empty-state">
          <AccountIcon size={28} />
          <span>登录学校账号后可查看总 GPA、学分汇总与各学期成绩</span>
          <MdButton variant="tonal" size="sm" onClick={onOpenSchoolDialog}>
            登录学校账号
          </MdButton>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
            <select
              aria-label="选择学期"
              className="uc-select"
              style={{ flex: 1, minWidth: 160 }}
              value={semesterId}
              onChange={(e) => handleFilterChange(e.target.value, trainTypeId)}
            >
              <option value="0">全部学期汇总</option>
              {(termsData?.semesters ?? []).map((s) => (
                <option key={s.id} value={String(s.id)}>{s.name}</option>
              ))}
            </select>

            {(termsData?.types?.length ?? 0) > 1 ? (
              <select
                aria-label="修读类型"
                className="uc-select"
                style={{ width: 'auto', minWidth: 120 }}
                value={trainTypeId}
                onChange={(e) => handleFilterChange(semesterId, e.target.value)}
              >
                {termsData.types.map((t) => (
                  <option key={t.id} value={String(t.id)}>{t.name}</option>
                ))}
              </select>
            ) : null}

            <SafeLink href="https://jw.ustc.edu.cn/for-std/grade/sheet">教务成绩单</SafeLink>
            <MdIconButton label="刷新成绩" disabled={loading} onClick={() => void loadTermsAndGrades(semesterId, trainTypeId, { forceTerms: true })}>
              <RefreshIcon size={17} className={loading ? 'uc-icon-spin' : ''} />
            </MdIconButton>
          </div>

          {errorMsg ? (
            <MdStatusBanner
              tone="error"
              action={<FaultReportButton fault={errorFault} tool="desktop_services" onReportFault={onReportFault} />}
            >
              {errorMsg}
            </MdStatusBanner>
          ) : null}
          {loading ? <div className="uc-tool-progress"><div className="uc-tool-progress-bar" /></div> : null}

          {gradeData?.overview ? (
            <div className="uc-kpi-grid">
              <div className="uc-kpi-card">
                <span className="uc-kpi-label">GPA</span>
                <span className="uc-kpi-value uc-tabular">{gradeData.overview.gpa ?? '—'}</span>
              </div>
              <div className="uc-kpi-card">
                <span className="uc-kpi-label">已通过学分</span>
                <span className="uc-kpi-value uc-tabular">{gradeData.overview.passedCredits ?? '—'}</span>
              </div>
              <div className="uc-kpi-card">
                <span className="uc-kpi-label">加权均分</span>
                <span className="uc-kpi-value uc-tabular">{gradeData.overview.weightedScore ?? '—'}</span>
              </div>
              <div className="uc-kpi-card">
                <span className="uc-kpi-label">课程数</span>
                <span className="uc-kpi-value uc-tabular">{gradeData.totalInScope ?? 0}</span>
              </div>
            </div>
          ) : null}

          {gradeData?.grades?.length ? (
            <div className="uc-table-wrap" style={{ maxHeight: 360, overflowY: 'auto' }}>
              <table className="uc-table">
                <thead>
                  <tr>
                    <th>课程</th>
                    <th>学分</th>
                    <th>成绩</th>
                    <th>绩点</th>
                  </tr>
                </thead>
                <tbody>
                  {gradeData.grades.map((g, i) => (
                    <tr key={`${g.courseCode}-${g.classCode}-${i}`}>
                      <td>
                        <div style={{ fontWeight: 500 }}>{g.courseName || g.courseCode}</div>
                        <div className="uc-muted" style={{ fontSize: 'var(--md-sys-typescale-label-small-size)' }}>
                          {g.semesterName}
                        </div>
                      </td>
                      <td className="uc-tabular">{g.credits ?? '—'}</td>
                      <td className="uc-tabular">{g.visible === false ? '未公开' : (g.score ?? '—')}</td>
                      <td className="uc-tabular">{g.visible === false ? '—' : (g.gradePoint ?? '—')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : !loading && gradeData ? (
            <p className="uc-muted" style={{ margin: 0 }}>当前所选学期暂无已公布成绩。</p>
          ) : null}
        </div>
      )}
    </MdDialog>
  );
}

function ExamsSection({ active, accountVersion, schoolStatus, onOpenSchoolDialog, onReportFault }) {
  const [examsData, setExamsData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [errorFault, setErrorFault] = useState(null);
  const [notConnected, setNotConnected] = useState(false);

  const isConnected = schoolStatus?.state === 'connected';
  const seqRef = useRef(0);
  const ctrlRef = useRef(null);

  useEffect(() => () => {
    ctrlRef.current?.abort();
  }, []);

  const loadExams = useCallback(async (force = false) => {
    const seq = ++seqRef.current;
    ctrlRef.current?.abort();
    const controller = new AbortController();
    ctrlRef.current = controller;
    const today = shIsoDate();
    setLoading(true);
    setErrorMsg('');
    setErrorFault(null);
    setNotConnected(false);
    try {
      const res = await campusApi('school-exams', {
        from: today,
        force,
        through: addDaysIso(today, 180)
      }, controller.signal);
      if (controller.signal.aborted || seq !== seqRef.current) return;
      setExamsData(res);
    } catch (err) {
      if (controller.signal.aborted || seq !== seqRef.current) return;
      if (['SCHOOL_NOT_CONNECTED', 'not_connected', 'authentication_required'].includes(err.code)) {
        setNotConnected(true);
      } else {
        setErrorMsg(err.message);
        setErrorFault(faultOf(err));
      }
    } finally {
      if (!controller.signal.aborted && seq === seqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    ctrlRef.current?.abort();
    setExamsData(null);
  }, [accountVersion]);

  useEffect(() => {
    if (!active) return;
    if (!isConnected) {
      setNotConnected(true);
      return;
    }
    void loadExams();
  }, [active, isConnected, accountVersion, loadExams]);

  return (
    <section className="uc-surface-card uc-exams-card" aria-label="近期考试安排">
      <div className="uc-section-head">
        <h2 className="uc-section-title">
          <CalendarIcon size={20} />
          <span>近期考试安排</span>
        </h2>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <SafeLink href="https://jw.ustc.edu.cn/for-std/exam-arrange">教务考试页</SafeLink>
          {isConnected ? (
            <MdIconButton label="刷新考试安排" disabled={loading} onClick={() => void loadExams(true)}>
              <RefreshIcon size={17} className={loading ? 'uc-icon-spin' : ''} />
            </MdIconButton>
          ) : null}
        </div>
      </div>

      {notConnected || !isConnected ? (
        <div className="uc-exams-body">
          <div className="uc-empty-state">
            <AccountIcon size={28} />
            <span>登录学校账号后可查看近期已公布的考试时间与考场号</span>
            <MdButton variant="tonal" size="sm" onClick={onOpenSchoolDialog}>
              登录学校账号
            </MdButton>
          </div>
        </div>
      ) : (
        <div className="uc-exams-body">
          {errorMsg ? (
            <MdStatusBanner
              tone="error"
              action={<FaultReportButton fault={errorFault} tool="desktop_services" onReportFault={onReportFault} />}
            >
              {errorMsg}
            </MdStatusBanner>
          ) : null}
          {loading ? <div className="uc-tool-progress"><div className="uc-tool-progress-bar" /></div> : null}

          {examsData?.checkedAt && <small className="uc-muted">{errorMsg ? '沿用缓存' : '查询于'} {fetchedTime(examsData.checkedAt)}</small>}
          {examsData?.warnings?.length ? (
            examsData.warnings.map((w, i) => (
              <MdStatusBanner key={i} tone="warning">{w}</MdStatusBanner>
            ))
          ) : null}

          {examsData && (!examsData.entries || examsData.entries.length === 0) ? (
            <div className="uc-empty-state">
              <span>未来 180 天内暂无已公布具体时间的考试安排</span>
            </div>
          ) : null}

          {examsData?.entries?.length ? (
            <div
              className="uc-exams-grid"
              role="list"
              aria-label="近期考试列表"
              tabIndex={0}
            >
              {examsData.entries.map((exam, idx) => (
                <div
                  key={`${exam.title}-${exam.date}-${idx}`}
                  className="uc-tool-item uc-exam-item"
                  role="listitem"
                >
                  <div className="uc-exam-main">
                    <div className="uc-exam-title-row">
                      <strong className="uc-exam-title">{exam.title}</strong>
                      {exam.examType ? <MdBadge tone="error">{exam.examType}</MdBadge> : null}
                    </div>
                    <div className="uc-muted uc-tabular uc-exam-meta">
                      {[
                        exam.date,
                        exam.startTime ? (exam.endTime ? `${exam.startTime}–${exam.endTime}` : exam.startTime) : null,
                        exam.location
                      ].filter(Boolean).join(' · ')}
                    </div>
                    {exam.note ? <div className="uc-muted uc-exam-note">{exam.note}</div> : null}
                  </div>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}

function QuickLinkContent({ title, mark }) {
  return (
    <>
      <span className="uc-quick-mark"><img width="40" height="40" src={mark} alt="" /></span>
      <span>{title}</span>
    </>
  );
}

function PersonalAcademicsSection({ onOpenGrades, onOpenPlan }) {
  return (
    <section className="uc-surface-card" aria-label="个人学业">
      <div className="uc-section-head">
        <h2 className="uc-section-title">个人学业</h2>
      </div>
      <div className="uc-quick-links">
        <button type="button" className="uc-quick-link-card" onClick={onOpenGrades} aria-haspopup="dialog">
          <QuickLinkContent title="成绩与绩点" mark={gradesMark} />
        </button>
        <button type="button" className="uc-quick-link-card" onClick={onOpenPlan} aria-haspopup="dialog">
          <QuickLinkContent title="培养方案进度" mark={planMark} />
        </button>
      </div>
    </section>
  );
}

function ExternalLinksSection() {
  return (
    <section className="uc-surface-card" aria-label="常用网站直达">
      <div className="uc-section-head">
        <h2 className="uc-section-title">常用网站直达</h2>
      </div>
      <div className="uc-quick-links">
        {QUICK_LINKS.map((item) => (
          <a
            key={item.url}
            href={item.url}
            target="_blank"
            rel="noopener noreferrer"
            className="uc-quick-link-card"
          >
            <QuickLinkContent title={item.title} mark={item.mark} />
          </a>
        ))}
      </div>
    </section>
  );
}
