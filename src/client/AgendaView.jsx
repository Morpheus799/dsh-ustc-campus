import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  assignCourseSlot,
  courseIdentity,
  layoutWeek
} from '../week-layout.mjs';
import {
  campusApi,
  DAY_MS,
  faultOf,
  formatWeekRange,
  KIND_LABELS,
  mondayOf,
  shClock,
  shCurrentMinutes,
  shIsoDate,
  subscribeAgendaRefresh,
  utcDateIso
} from './api.mjs';
import { FaultReportButton } from './FaultReportButton.jsx';
import { agendaDiagnostic } from '../faults.mjs';
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  CheckIcon,
  MoreVertIcon,
  NoteIcon,
  PlusIcon,
  RefreshIcon,
  TaskCheckIcon,
  TrashIcon,
  UploadIcon
} from './icons.jsx';
import {
  MdBadge,
  MdButton,
  MdDialog,
  MdIconButton,
  MdMenu,
  MdSegmentedButton,
  MdStatusBanner,
  SafeLink
} from './ui.jsx';

const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

function formatWhen(item) {
  if (!item) return '';
  if (item.kind === 'assignment') return item.time ? `${item.time} 截止` : '截止时间未知';
  if (item.kind === 'task' && item.date) {
    if (item.allDay) return '当天截止（未指定时间）';
    if (item.start != null && !(item.end > item.start)) return `${shClock(item.start)} 截止`;
    if (item.start == null && item.startTime && !item.endTime) return `${item.startTime} 截止`;
  }
  if (item.allDay) return '全天';
  if (item.start == null) {
    if (item.time) return item.time;
    if (item.startTime) return [item.startTime, item.endTime].filter(Boolean).join('–');
    return '未指定时段';
  }
  const st = shClock(item.start);
  return item.end > item.start ? `${st}–${shClock(item.end)}` : st;
}

function assignmentDueMs(item) {
  const due = Date.parse(item?.dueAt ?? '');
  return Number.isFinite(due) ? due : Infinity;
}

function isAssignmentOverdue(item, nowMs) {
  return assignmentDueMs(item) < nowMs;
}

function orderAssignments(items) {
  return [...items].sort(
    (a, b) => assignmentDueMs(a) - assignmentDueMs(b) || String(a.id).localeCompare(String(b.id))
  );
}

const COMPLETED_AT_FORMAT = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23'
});

function formatCompletedAt(ms) {
  return Number.isFinite(ms) ? COMPLETED_AT_FORMAT.format(ms) : '';
}

function clockMinutes(value) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value ?? ''));
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

// A local task is due at its clock time, at the end of its date when only a
// date is set, or never when it has no date at all.
function taskDueMs(item) {
  if (!item?.date) return Infinity;
  const midnight = Date.parse(`${item.date}T00:00:00+08:00`);
  if (!Number.isFinite(midnight)) return Infinity;
  const minutes = clockMinutes(item.startTime);
  if (minutes !== null) return midnight + minutes * 60_000;
  if (!item.allDay && Number.isFinite(item.start)) return item.start;
  return midnight + DAY_MS - 1;
}

function compareArchiveRows(a, b) {
  if (a.at !== b.at) {
    if (a.at === null) return 1;
    if (b.at === null) return -1;
    return b.at - a.at;
  }
  if (a.due !== b.due) {
    if (a.due === Infinity) return 1;
    if (b.due === Infinity) return -1;
    return b.due - a.due;
  }
  return String(a.item.title ?? '').localeCompare(String(b.item.title ?? ''), 'zh-CN')
    || String(a.item.id ?? '').localeCompare(String(b.item.id ?? ''));
}

function pinnedBlocks(day, pin) {
  const blocks = [];
  for (const block of day.timed) {
    if (block.pin !== pin) continue;
    if (block.members) {
      for (const member of block.members) blocks.push({ ...member, pin });
    } else {
      blocks.push(block);
    }
  }
  return blocks;
}

// A one-line marker is only needed while its real block is outside the visible
// part of the column. Reaching that edge reveals the full item and drops the
// marker, so the pinned row never duplicates what is already on screen.
function pinVisible(block, pin, view) {
  if (view.top === null || view.bottom === null) return false;
  if (block.point !== undefined) {
    return pin === 'early' ? block.point < view.top : block.point > view.bottom;
  }
  return pin === 'early' ? block.through <= view.top : block.from >= view.bottom;
}

const SIDE_CARDS = [
  { label: '待办', icon: TaskCheckIcon, kind: 'task' },
  { label: '已完成', icon: CheckIcon },
  { label: '便笺', icon: NoteIcon, kind: 'note' }
];

export function AgendaView({
  active,
  accountVersion,
  schoolStatus,
  onOpenSchoolDialog,
  onWatchPending,
  onSchoolStateHint,
  onShowSnackbar,
  onReportFault,
  focusTarget,
  onFocusHandled
}) {
  const [week, setWeek] = useState(() => mondayOf());
  const [agenda, setAgenda] = useState(null);
  const [loading, setLoading] = useState(false);
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [errorFault, setErrorFault] = useState(null);
  const [narrowPane, setNarrowPane] = useState('calendar');
  const [sideCard, setSideCard] = useState(0);
  const [nowMinutes, setNowMinutes] = useState(() => shCurrentMinutes());
  const [calendarSize, setCalendarSize] = useState({ height: 0, head: 0 });
  const [pinView, setPinView] = useState({ top: null, bottom: null });
  const [demoBusy, setDemoBusy] = useState(false);

  // Dialog states
  const [detailTarget, setDetailTarget] = useState(null); // { item, date, removedView? }
  const [confirmRemove, setConfirmRemove] = useState(null); // { item, date }
  const [editorState, setEditorState] = useState(null); // { item?, kind, date, startTime, endTime, title, location, notes, done }
  const [importOpen, setImportOpen] = useState(false);
  const [trashOpen, setTrashOpen] = useState(false);
  const [stackDialog, setStackDialog] = useState(null); // { items, date }

  const seqRef = useRef(0);
  const refreshSeqRef = useRef(0);
  const flightRef = useRef(null);
  const swrPollsRef = useRef(0);
  const courseSlotsRef = useRef({ version: accountVersion, slots: new Map(), taken: new Set() });
  const calendarRef = useRef(null);
  const weekHeadRef = useRef(null);
  const calendarPosition = useRef(null);
  const schoolStateHintRef = useRef(onSchoolStateHint);
  schoolStateHintRef.current = onSchoolStateHint;
  const weekRef = useRef(week);
  weekRef.current = week;
  const onShowSnackbarRef = useRef(onShowSnackbar);
  onShowSnackbarRef.current = onShowSnackbar;
  const onFocusHandledRef = useRef(onFocusHandled);
  onFocusHandledRef.current = onFocusHandled;
  const lastFocusNonceRef = useRef(null);

  const loadAgenda = useCallback(async (refresh = false, overrideWeek = null, { silent = false, replace = false } = {}) => {
    const targetWeek = overrideWeek ?? week;
    const key = `${accountVersion}:${targetWeek}`;
    if (!replace && flightRef.current?.key === key && (!refresh || flightRef.current.refresh)) {
      return flightRef.current.promise;
    }
    const id = ++seqRef.current;
    const refreshId = refresh ? ++refreshSeqRef.current : 0;
    if (refresh) setManualRefreshing(true);
    if (!silent) {
      setLoading(true);
      setErrorMsg('');
      setErrorFault(null);
    }
    const promise = campusApi('agenda', {
      from: utcDateIso(targetWeek),
      through: utcDateIso(targetWeek + 6 * DAY_MS),
      refresh
    }).then((data) => {
      if (id === seqRef.current) {
        setAgenda(data);
        if (data?.accountState === 'pending') onWatchPending?.();
        if (data?.accountState) schoolStateHintRef.current?.(data.accountState);
      }
      return data;
    }).catch((err) => {
      if (id === seqRef.current && !silent) {
        setErrorMsg(err.message);
        setErrorFault(faultOf(err));
      }
      return null;
    }).finally(() => {
      if (flightRef.current?.promise === promise) flightRef.current = null;
      if (refresh && refreshId === refreshSeqRef.current) setManualRefreshing(false);
      if (id === seqRef.current) setLoading(false);
    });
    flightRef.current = { key, refresh, promise };
    return promise;
  }, [week, accountVersion, onWatchPending]);
  const currentAgendaLoader = useRef(loadAgenda);
  currentAgendaLoader.current = loadAgenda;

  // The desktop renderer can mount before the plugin's local route is ready.
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let timer;
    let remaining = 3;
    const load = async () => {
      if (await loadAgenda(false) || cancelled || remaining-- === 0) return;
      timer = setTimeout(load, 1000);
    };
    void load();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [active, loadAgenda]);

  // Bounded silent SWR re-fetch while background sync is in flight
  useEffect(() => {
    swrPollsRef.current = 0;
  }, [week, accountVersion]);

  useEffect(() => {
    if (!active || !agenda?.stale || !agenda?.syncing) {
      if (!agenda?.syncing) swrPollsRef.current = 0;
      return;
    }
    if (swrPollsRef.current >= 10) return;
    const timer = setTimeout(() => {
      swrPollsRef.current += 1;
      void loadAgenda(false, week, { silent: true });
    }, 1800);
    return () => clearTimeout(timer);
  }, [active, agenda, week, loadAgenda]);

  // 5-min periodic refresh & focus/visibility refresh when visible
  useEffect(() => {
    if (!active) return;
    const onFocusOrVisible = () => {
      if (!document.hidden) void loadAgenda(false);
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    const timer = setInterval(() => {
      if (!document.hidden) void loadAgenda(false);
    }, 5 * 60_000);
    return () => {
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
      clearInterval(timer);
    };
  }, [active, loadAgenda]);

  // Subscribe to external agenda refresh signals (e.g., feed save, in-chat card toggle)
  useEffect(() => subscribeAgendaRefresh(() => {
    void currentAgendaLoader.current(false, null, { replace: true });
  }), []);

  // Update Beijing current-time indicator every 60s
  useEffect(() => {
    const timer = setInterval(() => setNowMinutes(shCurrentMinutes()), 60_000);
    return () => clearInterval(timer);
  }, []);

  // Handle deep-link / in-chat card focusTarget ({ id, date, removed })
  useEffect(() => {
    if (!focusTarget) return undefined;
    if (focusTarget._nonce && lastFocusNonceRef.current === focusTarget._nonce) return undefined;
    lastFocusNonceRef.current = focusTarget._nonce ?? null;
    let cancelled = false;
    (async () => {
      try {
        let targetDate = focusTarget.date;
        let item = null;
        if (focusTarget.id) {
          if (focusTarget.removed || focusTarget.id.startsWith('per_')) {
            const res = await campusApi('item-find', { id: focusTarget.id });
            item = (focusTarget.removed ? res.hidden : res.items)?.[0] ?? null;
          } else if (targetDate) {
            const res = await campusApi('agenda-local', {
              from: targetDate,
              through: targetDate
            });
            item = res.entries?.find((x) => x.id === focusTarget.id) ?? null;
          }
          if (cancelled) return;
          if (item?.date) targetDate = item.date;
        }
        const currentWeek = weekRef.current;
        const nextWeek = targetDate ? mondayOf(targetDate) : currentWeek;
        if (targetDate && nextWeek !== currentWeek) setWeek(nextWeek);
        await currentAgendaLoader.current(false, nextWeek, { replace: true });
        if (cancelled) return;
        if (item && focusTarget.removed) {
          setDetailTarget({ item, date: targetDate, removedView: true });
        } else if (item) {
          setDetailTarget({
            item: item.id?.startsWith('per_') ? { ...item, personal: true } : item,
            date: targetDate
          });
        } else if (focusTarget.id) {
          onShowSnackbarRef.current?.({
            message: focusTarget.removed ? '此事项已恢复或不存在' : '此本地事项已移除或不存在'
          });
        }
      } catch (err) {
        if (!cancelled) onShowSnackbarRef.current?.({ message: err.message });
      } finally {
        if (!cancelled) onFocusHandledRef.current?.();
      }
    })();
    return () => { cancelled = true; };
  }, [focusTarget]);

  const openEditor = useCallback((item, suggestedDate, suggestedTime, suggestedKind = 'event') => {
    setEditorState({
      item: item ?? null,
      kind: item?.kind ?? suggestedKind,
      title: item?.title ?? '',
      date: item?.date ?? suggestedDate ?? '',
      startTime: item?.startTime ?? (item?.start != null && !item.allDay ? shClock(item.start) : suggestedTime ?? ''),
      endTime: item?.endTime ?? (item?.end > item?.start && !item.allDay ? shClock(item.end) : ''),
      location: item?.location ?? '',
      notes: item?.notes ?? '',
      done: Boolean(item?.done)
    });
  }, []);

  const handleToggleTask = async (taskItem) => {
    const nextDone = !taskItem.done;
    const completedAt = Date.now();
    const withDone = (list, done, at) => (list ?? []).map((x) => {
      if (x.id !== taskItem.id) return x;
      if (!done) {
        const { completedAt: _removed, ...rest } = x;
        return { ...rest, done: false };
      }
      return { ...x, done: true, ...(Number.isFinite(at) ? { completedAt: at } : {}) };
    });
    // Optimistic update
    setAgenda((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        localTasks: withDone(prev.localTasks, nextDone, completedAt),
        entries: withDone(prev.entries, nextDone, completedAt)
      };
    });
    try {
      await campusApi('item-mutate', { action: 'update', id: taskItem.id, done: nextDone });
      void loadAgenda(false, null, { replace: true });
    } catch (err) {
      // Rollback
      setAgenda((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          localTasks: withDone(prev.localTasks, !nextDone, taskItem.completedAt),
          entries: withDone(prev.entries, !nextDone, taskItem.completedAt)
        };
      });
      onShowSnackbar?.({ message: err.message });
    }
  };

  const handleToggleAssignment = async (assignment, done) => {
    const nextDone = done ?? !assignment.done;
    if (!nextDone && assignment.doneReason === 'submitted') {
      onShowSnackbar?.({ message: '该作业已在 Blackboard 提交，不能撤销' });
      return;
    }
    setAgenda((prev) => {
      const board = prev?.assignments;
      if (!board) return prev;
      if (nextDone) {
        const open = (board.open ?? []).filter((x) => x.id !== assignment.id);
        const completed = [
          { ...assignment, done: true, doneReason: 'local', completedAt: Date.now() },
          ...(board.completed ?? [])
        ];
        return { ...prev, assignments: { ...board, open, completed } };
      }
      const { done: _done, doneReason: _reason, completedAt: _at, ...openItem } = assignment;
      const completed = (board.completed ?? []).filter((x) => x.id !== assignment.id);
      const open = orderAssignments([openItem, ...(board.open ?? [])]);
      return { ...prev, assignments: { ...board, open, completed } };
    });
    try {
      await campusApi('bb-todo', {
        action: nextDone ? 'complete' : 'uncomplete',
        id: assignment.id
      });
      if (nextDone) {
        onShowSnackbar?.({
          message: `已标记完成「${assignment.title}」`,
          actionLabel: '撤销',
          onAction: () => void handleToggleAssignment(assignment, false)
        });
      }
      void loadAgenda(false, null, { replace: true });
    } catch (err) {
      onShowSnackbar?.({ message: err.message });
      void loadAgenda(false, null, { replace: true });
    }
  };
  const toggleDemoAgenda = async () => {
    setDemoBusy(true);
    setErrorMsg('');
    setErrorFault(null);
    try {
      await campusApi('demo-agenda', { enabled: !demoVisible });
      await currentAgendaLoader.current(false, null, { replace: true });
    } catch (err) {
      setErrorMsg(err.message);
      setErrorFault(faultOf(err));
    } finally {
      setDemoBusy(false);
    }
  };

  const demoAvailable = agenda?.demoAvailable && (!schoolStatus || schoolStatus.state === 'signed_out');
  const demoVisible = demoAvailable && agenda.demoActive;
  const entries = useMemo(() => !agenda?.demoActive || demoVisible
    ? agenda?.entries : agenda.entries.filter(item => !item.demo), [agenda?.entries, agenda?.demoActive, demoVisible]);

  const todayIso = shIsoDate(Date.now());
  const currentMonday = mondayOf();
  const weekLayout = useMemo(
    () => layoutWeek(week, entries ?? [], agenda?.assignments?.open ?? []),
    [week, entries, agenda?.assignments?.open]
  );

  // Course identity -> palette slot survives week switches and is cleared when
  // the account changes. Allocation walks identities in a stable order so the
  // colors do not depend on render or upstream ordering.
  const courseSlots = useMemo(() => {
    const cache = courseSlotsRef.current;
    if (cache.version !== accountVersion) {
      cache.version = accountVersion;
      cache.slots = new Map();
      cache.taken = new Set();
    }
    const identities = new Set();
    for (const day of weekLayout.days) {
      for (const block of day.timed) {
        for (const item of block.members ? block.members.map((member) => member.item) : [block.item]) {
          if (item?.kind === 'course') identities.add(courseIdentity(item));
        }
      }
    }
    for (const identity of [...identities].sort()) {
      if (cache.slots.has(identity)) continue;
      const slot = assignCourseSlot(identity, cache.taken);
      cache.slots.set(identity, slot);
      cache.taken.add(slot);
    }
    return cache.slots;
  }, [weekLayout, accountVersion]);

  const courseColor = (item) => (
    item?.kind === 'course' ? courseSlots.get(courseIdentity(item)) : undefined
  );

  const localTasks = agenda?.localTasks;
  const openTasks = useMemo(() => [
    ...(localTasks ?? []).filter(item => !item.done),
    ...(entries ?? []).filter(item => item.kind === 'task' && !item.done && !item.personal)
  ], [entries, localTasks]);
  const openNotes = useMemo(
    () => (agenda?.unscheduled ?? []).filter((x) => x.kind === 'note'),
    [agenda?.unscheduled]
  );
  const openAssignments = useMemo(
    () => agenda?.assignments?.open ?? [],
    [agenda?.assignments]
  );
  const completedAssignments = useMemo(
    () => agenda?.assignments?.completed ?? [],
    [agenda?.assignments]
  );
  const completedTasks = useMemo(() => (localTasks ?? []).filter(item => item.done), [localTasks]);
  const openTodoRows = useMemo(() => {
    const rows = [
      ...openAssignments.map((item) => ({ type: 'assignment', item, due: assignmentDueMs(item) })),
      ...openTasks.map((item) => ({ type: 'task', item, due: taskDueMs(item) }))
    ];
    rows.sort((a, b) => (a.due === b.due ? 0 : a.due === Infinity ? 1 : b.due === Infinity ? -1 : a.due - b.due)
      || String(a.item.title ?? '').localeCompare(String(b.item.title ?? ''), 'zh-CN'));
    return rows;
  }, [openAssignments, openTasks]);
  const archiveRows = useMemo(() => {
    const rows = completedTasks.map((item) => ({
      type: 'task',
      item,
      at: Number.isFinite(item.completedAt) ? item.completedAt : null,
      due: taskDueMs(item)
    }));
    for (const item of completedAssignments) {
      const at = item.doneReason === 'submitted'
        ? (Number.isFinite(item.submittedAtMs) ? item.submittedAtMs : null)
        : (Number.isFinite(item.completedAt) ? item.completedAt : null);
      rows.push({ type: 'assignment', item, at, due: assignmentDueMs(item) });
    }
    rows.sort(compareArchiveRows);
    return rows;
  }, [completedTasks, completedAssignments]);

  const renderPinChip = (block, pin) => {
    const item = block.item;
    if (!item) return null;
    const deadline = block.point !== undefined;
    const clock = deadline
      ? (item.kind === 'assignment' ? item.time : item.start != null ? shClock(item.start) : item.time)
      : (item.start != null ? shClock(item.start) : item.time);
    const label = deadline
      ? [clock && `${clock} 截止`, item.title].filter(Boolean).join(' · ')
      : item.title;
    const itemDate = item.date ?? (item.start != null ? shIsoDate(item.start) : undefined);
    return (
      <button
        key={`${pin}-${item.id}`}
        type="button"
        className="uc-event-block uc-pin-chip"
        data-kind={item.kind}
        data-done={item.done ? 'true' : undefined}
        data-course-color={courseColor(item)}
        data-deadline={deadline || undefined}
        title={[label, deadline ? item.courseTitle : clock, item.location].filter(Boolean).join(' · ')}
        aria-label={[label, itemDate, item.courseTitle].filter(Boolean).join(' · ')}
        onClick={(event) => {
          event.stopPropagation();
          setDetailTarget({ item, date: itemDate });
        }}
      >
        <span className="uc-event-title">{label}</span>
      </button>
    );
  };

  const syncChips = useMemo(() => {
    if (!agenda) return [];
    const chips = [];
    const has = (t) => (agenda.imported ?? []).some((x) => x.kind === t);
    if (!has('course') && !agenda.school) chips.push({ tone: 'neutral', text: '尚未导入课表' });
    if (!demoVisible && !has('exam') && (!agenda.exams || agenda.exams.state === 'not_connected')) {
      chips.push({ tone: 'neutral', text: '尚未导入考试' });
    }
    if (agenda.youth?.state === 'ok') {
      const inWeek = (agenda.entries ?? []).filter((e) => e.id?.startsWith('youth_')).length;
      chips.push({
        tone: 'tertiary',
        text: `本周二课：核对 ${agenda.youth.verifiedCount} 项，显示 ${inWeek} 项${agenda.youth.complete ? '' : '（部分）'}`
      });
    } else if (agenda.youth?.state === 'failure') {
      chips.push({ tone: 'warning', text: '二课同步失败，请稍后刷新' });
    }
    const assignments = agenda.faults?.some(f=>f.source === 'assignments') ? null : agenda.assignments;
    if (assignments?.connection === 'not_connected' && agenda.accountState === 'connected' && !agenda.syncing) {
      chips.push({tone:'warning', text:'Blackboard 未连接，请从学号登录入口完成 BB 验证'});
    } else if (assignments?.state === 'ok' || assignments?.state === 'partial') {
      const count = assignments.open?.length ?? 0;
      chips.push({ tone: assignments.complete ? 'secondary' : 'warning',
        text: `本学期 Blackboard 作业待办：${count} 项${assignments.complete ? '' : '（部分）'}` });
    } else if (assignments?.state === 'unavailable' || (assignments?.state === 'not_connected' && agenda.accountState === 'connected' && !agenda.syncing)) {
      chips.push({ tone: 'warning', text: '暂时无法同步本学期 BB 作业，请稍后刷新' });
    }
    const reservations = agenda.faults?.some(f=>f.source === 'west' || f.source === 'hs') ? null : agenda.reservations;
    if (reservations?.count) {
      const count = agenda.entries.filter(entry => entry.kind === 'reservation').length;
      chips.push({ tone: reservations.complete ? 'tertiary' : 'warning',
        text: `本周图书馆预约：${count} 项${reservations.complete ? '' : '（部分）'}` });
    } else if (reservations && !reservations.complete && !agenda.syncing && agenda.accountState === 'connected') {
      chips.push({ tone: 'warning', text: '图书馆预约未同步完整，请稍后刷新' });
    }
    if (agenda.truncated) {
      chips.push({ tone: 'warning', text: '部分日程未完整展开' });
    }
    return chips;
  }, [agenda, demoVisible]);

  const schoolAlert = useMemo(() => {
    const st = schoolStatus?.state ?? agenda?.accountState;
    if (st === 'pending') {
      const otpFailed = schoolStatus?.reason === 'otp_failed';
      const mfa = schoolStatus?.reason === 'mfa' || otpFailed;
      return {
        tone: otpFailed ? 'error' : mfa ? 'warning' : 'info',
        text: otpFailed
          ? '自动提交动态口令未通过，请打开学校浏览器完成验证或核对动态口令。'
          : mfa
            ? '学校账号需要二次验证（尚未导入动态口令），请在学校浏览器完成验证。'
            : '正在后台登录学校账号并同步日程…',
        actionLabel: mfa ? '处理验证' : '查看状态'
      };
    }
    if (st === 'expired') {
      return { tone: 'warning', text: agenda?.stale
        ? '正在显示本机缓存。学校登录已失效，重新登录后可刷新日程。'
        : '学校登录已失效，重新登录后可恢复日程同步。', actionLabel: '重新登录' };
    }
    if (st === 'signed_out') {
      return { tone: 'info', text: demoVisible
        ? '正在显示示例课表与待办。登录后换成本人校务日程，本地事项不变。'
        : '登录学校账号后自动同步课表、考试、已报名二课、图书馆预约和 Blackboard 作业待办。', actionLabel: '登录学校账号' };
    }
    return null;
  }, [agenda?.accountState, agenda?.stale, schoolStatus, demoVisible]);

  const { start, end, defaultStart, defaultEnd } = weekLayout;
  const viewHeight = calendarSize.height - calendarSize.head;
  const scale = viewHeight > 0 ? viewHeight / (defaultEnd - defaultStart) : 1;
  const timelineHeight = (end - start) * scale;
  const readyWeek = agenda?.from === utcDateIso(week) && agenda?.through === utcDateIso(week + 6 * DAY_MS);
  const hourTicks = useMemo(() => {
    const ticks = [];
    for (let minute = Math.ceil(start / 60) * 60; minute <= end; minute += 60) ticks.push(minute);
    return ticks;
  }, [start, end]);

  useLayoutEffect(() => {
    const shell = calendarRef.current, header = weekHeadRef.current;
    const measure = () => {
      if (!shell.clientHeight) return;
      const height = shell.clientHeight, head = header.getBoundingClientRect().height;
      setCalendarSize(previous => previous.height === height && previous.head === head ? previous : { height, head });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(shell);
    observer.observe(header);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => { calendarPosition.current = null; }, [week, accountVersion]);

  useLayoutEffect(() => {
    const shell = calendarRef.current;
    if (!readyWeek || viewHeight <= 0 || !shell.clientHeight) return;
    const previous = calendarPosition.current;
    const keep = previous?.week === week && previous.accountVersion === accountVersion;
    shell.scrollTop = Math.max(0, ((keep ? previous.top : defaultStart) - start) * scale);

    const update = () => {
      const raw = start + shell.scrollTop / scale;
      // Chromium rounds scroll offsets to device pixels. Snap only the subpixel error at the default window.
      const top = Math.abs(raw - defaultStart) * scale < 0.75 ? defaultStart : raw;
      const bottom = top + defaultEnd - defaultStart;
      calendarPosition.current = { week, accountVersion, top };
      setPinView(previous => previous.top === top && previous.bottom === bottom ? previous : { top, bottom });
    };
    update();
    let frame;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = undefined; update(); });
    };
    shell.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      shell.removeEventListener('scroll', onScroll);
      cancelAnimationFrame(frame);
    };
  }, [readyWeek, week, accountVersion, start, end, defaultStart, defaultEnd, scale, viewHeight, narrowPane]);

  const position = minute => (minute - start) * scale;
  const clockLabel = minute => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

  const currentCard = SIDE_CARDS[sideCard];
  const SideIcon = currentCard.icon;
  const sideCounts = [openTodoRows.length, archiveRows.length, openNotes.length];
  const sideCount = sideCounts[sideCard];

  return (
    <div className="uc-page-container">
      {/* Top Action & Week Navigation Toolbar */}
      <div className="uc-agenda-toolbar">
        <div className="uc-agenda-toolbar-group">
          <MdMenu
            align="start"
            label="新建事项"
            trigger={(btnProps) => (
              <MdButton variant="filled" icon={<PlusIcon size={17} />} {...btnProps}>
                新建
              </MdButton>
            )}
            items={[
              {
                key: 'new-event',
                label: '新建活动',
                onSelect: () => openEditor(null, shIsoDate(Date.now()), '09:00', 'event')
              },
              {
                key: 'new-task',
                label: '新建待办',
                onSelect: () => openEditor(null, '', '', 'task')
              },
              {
                key: 'new-note',
                label: '新建便笺',
                onSelect: () => openEditor(null, '', '', 'note')
              }
            ]}
          />

          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <MdIconButton label="上一周" onClick={() => setWeek((w) => w - 7 * DAY_MS)}>
              <ChevronLeftIcon size={18} />
            </MdIconButton>
            <MdButton
              variant="outlined"
              size="sm"
              disabled={week === currentMonday}
              onClick={() => setWeek(currentMonday)}
            >
              本周
            </MdButton>
            <MdIconButton label="下一周" onClick={() => setWeek((w) => w + 7 * DAY_MS)}>
              <ChevronRightIcon size={18} />
            </MdIconButton>
          </div>

          <span className="uc-week-range-label uc-tabular">{formatWeekRange(week)}</span>
        </div>

        <div className="uc-agenda-toolbar-group">
          <MdIconButton
            label={(manualRefreshing || agenda?.syncing) ? '正在同步日程…' : '刷新日程'}
            disabled={manualRefreshing}
            onClick={() => void loadAgenda(true)}
          >
            <span
              className={(manualRefreshing || agenda?.syncing) ? 'uc-icon-spin' : undefined}
              style={{ display: 'inline-flex' }}
            >
              <RefreshIcon size={18} />
            </span>
          </MdIconButton>

          <MdMenu
            label="日程更多选项"
            trigger={(btnProps) => (
              <MdIconButton label="更多选项" {...btnProps}>
                <MoreVertIcon size={18} />
              </MdIconButton>
            )}
            items={[
              {
                key: 'import',
                icon: <UploadIcon size={16} />,
                label: '导入 .ics 日历',
                onSelect: () => setImportOpen(true)
              },
              ...(demoAvailable ? [{
                key: 'demo',
                icon: <UploadIcon size={16} />,
                label: demoVisible ? '移除示例课表与待办' : '导入示例课表与待办',
                disabled: demoBusy,
                onSelect: () => void toggleDemoAgenda()
              }] : []),
              {
                key: 'trash',
                icon: <TrashIcon size={16} />,
                label: '已移除事项回收站',
                onSelect: () => setTrashOpen(true)
              },
              { divider: true },
              {
                key: 'youth-portal',
                label: '查看青春科大本人报名',
                href: 'https://young.ustc.edu.cn/login'
              }
            ]}
          />
        </div>
      </div>

      {/* Sync Banners & Status Chips */}
      {errorMsg ? (
        <MdStatusBanner
          tone="error"
          action={<FaultReportButton fault={errorFault} tool="desktop_agenda" onReportFault={onReportFault} />}
        >
          日程接口：{errorMsg} {errorFault && <code>{agendaDiagnostic(errorFault).code}</code>}
        </MdStatusBanner>
      ) : null}
      {!errorMsg && (agenda?.faults ?? (faultOf(agenda) ? [agenda.fault] : [])).map(fault => {
        const {source,label,code,message} = agendaDiagnostic(fault);
        const cachedAt = agenda.freshness?.[source]?.at;
        return (
          <MdStatusBanner key={source + code} tone="warning"
            action={<FaultReportButton fault={fault} tool="desktop_agenda" onReportFault={onReportFault} />}>
            <strong>{label}</strong>：{message}
            {cachedAt ? ' 上次同步：' + shIsoDate(cachedAt) + ' ' + shClock(cachedAt) + '。' : ''}
            {' '}<code>{code}</code>
          </MdStatusBanner>
        );
      })}
      {schoolAlert ? (
        <MdStatusBanner
          tone={schoolAlert.tone}
          action={(
            <MdButton variant="tonal" size="sm" onClick={onOpenSchoolDialog}>
              {schoolAlert.actionLabel}
            </MdButton>
          )}
        >
          {schoolAlert.text}
        </MdStatusBanner>
      ) : null}

      {(agenda || loading) ? (
        <div className="uc-chip-row">
          <MdBadge tone="primary">
            <span className="uc-tabular">
              {agenda ? `${agenda.from} 至 ${agenda.through} · ${entries?.length ?? 0} 项` : '正在加载日程…'}
            </span>
          </MdBadge>
          {agenda?.freshness && agenda.accountState === 'connected' && (
            <details className="uc-muted uc-tabular">
              <summary>同步时间</summary>
              {Object.entries({school:'课表',exams:'考试',youth:'二课',assignments:'BB 作业',west:'西区图书馆',hs:'高新图书馆'}).map(([key,label]) => {
                const source = agenda.freshness[key];
                if (!source) return null;
                return <div key={key}>{label}：{source.at ? shIsoDate(source.at) + ' ' + shClock(source.at) : '尚未完整同步'}{source.at && source.stale ? '（旧缓存）' : ''}</div>;
              })}
            </details>
          )}
          {syncChips.map((c, i) => (
            <MdBadge key={i} tone={c.tone}>{c.text}</MdBadge>
          ))}
          {(agenda?.warnings ?? []).slice(0, 2).map((w, i) => (
            <MdBadge key={`w-${i}`} tone="warning">{w}</MdBadge>
          ))}
        </div>
      ) : null}

      {/* Narrow Screen Pane Switcher */}
      <div className="uc-mobile-pane-switch">
        <MdSegmentedButton
          ariaLabel="日程子视图"
          value={narrowPane}
          onChange={setNarrowPane}
          options={[
            { value: 'calendar', label: '周历时间轴' },
            { value: 'side', label: '待办 · 已完成 · 便笺' }
          ]}
        />
      </div>

      {/* Supporting-Pane Dual Column Layout */}
      <div className="uc-agenda-panes">
        {/* Left Main Pane: Weekly Timeline */}
        <section
          ref={calendarRef}
          aria-label="每周时间轴"
          style={{ '--uc-week-head-height': `${calendarSize.head}px` }}
          className={`uc-calendar-shell ${narrowPane !== 'calendar' ? 'uc-pane--hidden-narrow' : ''}`.trim()}
        >
          <div className="uc-week-grid">
            <div className="uc-week-sticky" ref={weekHeadRef}>
              <div className="uc-week-row">
                <div className="uc-week-corner uc-tabular">GMT+8</div>
                {weekLayout.days.map((day, idx) => (
                  <div
                    key={day.date}
                    className="uc-week-day-head"
                    data-today={String(day.date === todayIso)}
                  >
                    <span className="uc-week-day-name">{WEEKDAYS[idx]}</span>
                    <span className="uc-week-day-num uc-tabular">{day.date.slice(-2).replace(/^0/, '')}</span>
                  </div>
                ))}
              </div>
              <div className="uc-week-row uc-allday-row">
                <div className="uc-week-corner">全天</div>
                {weekLayout.days.map((day) => (
                  <div key={`allday-${day.date}`} className="uc-allday-cell">
                    {day.untimed.map((item) => {
                      const itemDate = item.start == null ? item.date : shIsoDate(item.start);
                      return (
                        <button
                          key={item.id}
                          type="button"
                          className="uc-event-block"
                          data-kind={item.kind}
                          data-course-color={courseColor(item)}
                          data-done={item.done ? 'true' : undefined}
                          title={[item.title, item.location].filter(Boolean).join(' · ')}
                          onClick={() => setDetailTarget({ item, date: itemDate })}
                        >
                          <span className="uc-event-title">{item.title}</span>
                          {item.kind === 'task' && !item.done ? <span className="uc-event-meta">当天截止</span> : null}
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>

            <div className="uc-week-row" style={{ height: timelineHeight }}>
              <div className="uc-ruler">
                {hourTicks.map(minute => (
                  <span key={minute} className="uc-ruler-tick uc-tabular" data-minute={minute}
                    data-edge={minute === start ? 'start' : minute === end ? 'end' : undefined}
                    style={{ top: position(minute) }}>
                    {clockLabel(minute)}
                  </span>
                ))}
              </div>

              {weekLayout.days.map((day) => {
                const isToday = day.date === todayIso;
                const showNowLine = isToday && nowMinutes >= weekLayout.start && nowMinutes <= weekLayout.end;
                const earlyPins = pinnedBlocks(day, 'early').filter((block) => pinVisible(block, 'early', pinView));
                const latePins = pinnedBlocks(day, 'late').filter((block) => pinVisible(block, 'late', pinView));
                return (
                  <div
                    key={`track-${day.date}`}
                    className="uc-track"
                    data-today={String(isToday)}
                    style={{ '--uc-hour-size': `${60 * scale}px`, '--uc-hour-offset': `${(Math.ceil(start / 60) * 60 - start) * scale}px` }}
                    onClick={(event) => {
                      if (event.target !== event.currentTarget) return;
                      const rect = event.currentTarget.getBoundingClientRect();
                      const offsetY = Math.max(0, event.clientY - rect.top);
                      const minute = Math.min(23 * 60 + 45, Math.floor((start + offsetY / scale) / 15) * 15);
                      openEditor(null, day.date, clockLabel(minute), 'event');
                    }}
                  >
                    {showNowLine ? (
                      <div className="uc-now-line" style={{ top: position(nowMinutes) }} />
                    ) : null}
                    {earlyPins.length ? (
                      <div className="uc-pin-layer uc-pin-layer--early">
                        <div className="uc-pin-stack uc-pin-stack--early">
                          {earlyPins.map((block) => renderPinChip(block, 'early'))}
                        </div>
                      </div>
                    ) : null}
                    {latePins.length ? (
                      <div className="uc-pin-layer uc-pin-layer--late" style={{ top: Math.min(position(pinView.bottom), timelineHeight) }}>
                        <div className="uc-pin-stack uc-pin-stack--late">
                          {latePins.map((block) => renderPinChip(block, 'late'))}
                        </div>
                      </div>
                    ) : null}

                    {day.timed.map((block) => {
                      if (block.pin && pinVisible(block, block.pin, pinView)) return null;
                      const geometry = {
                        top: position(block.from),
                        insetInlineStart: `${(block.lane / block.lanes) * 100}%`,
                        width: `calc(${100 / block.lanes}% - 3px)`
                      };
                      if (block.members) {
                        const shellHeight = (block.through - block.from) * scale;
                        const stackStyle = { ...geometry, height: shellHeight };
                        const titles = block.members.map((member) => member.item.title);
                        if (block.compact || shellHeight / block.members.length < 24) {
                          return (
                            <button
                              key={block.stackKey}
                              type="button"
                              className="uc-event-block uc-event-stack"
                              data-kind="course"
                              data-stack="compact"
                              title={`叠课 ${titles.length} 门 · ${titles.join(' / ')}`}
                              aria-label={`叠课 ${titles.length} 门，查看这些课程`}
                              style={stackStyle}
                              onClick={(e) => {
                                e.stopPropagation();
                                setStackDialog({ items: block.members.map((member) => member.item) });
                              }}
                            >
                              <span className="uc-event-title">叠课 {titles.length} 门</span>
                            </button>
                          );
                        }
                        const rowHeight = shellHeight / block.members.length;
                        return (
                          <div key={block.stackKey} className="uc-event-stack" data-stack="list" style={stackStyle}>
                            {block.members.map((member) => {
                              const item = member.item;
                              const clock = [shClock(item.start), item.end > item.start ? shClock(item.end) : null]
                                .filter(Boolean).join('–');
                              const meta = [clock, item.location].filter(Boolean).join(' · ');
                              return (
                                <button
                                  key={`${item.id}-${member.stackIndex}`}
                                  type="button"
                                  className="uc-event-block uc-event-block--stacked"
                                  data-kind="course"
                                  data-done={item.done ? 'true' : undefined}
                                  data-course-color={courseColor(item)}
                                  title={[item.title, meta].filter(Boolean).join(' · ')}
                                  aria-label={[item.title, meta].filter(Boolean).join('，')}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setDetailTarget({
                                      item,
                                      date: item.start == null ? item.date : shIsoDate(item.start)
                                    });
                                  }}
                                >
                                  <span className="uc-event-title">{item.title}</span>
                                  {rowHeight >= 40 && meta ? (
                                    <span className="uc-event-meta uc-tabular">{meta}</span>
                                  ) : null}
                                </button>
                              );
                            })}
                          </div>
                        );
                      }
                      const item = block.item;
                      const itemDate = item.date ?? shIsoDate(item.start);
                      const clock = item.kind === 'assignment' ? item.time : shClock(item.start);
                      const deadline = block.point !== undefined;
                      const itemLabel = deadline ? `${clock} 截止 · ${item.title}` : item.title;
                      return (
                        <button
                          key={`${item.id}-${block.from}`}
                          type="button"
                          className="uc-event-block"
                          data-kind={item.kind}
                          data-done={item.done ? 'true' : undefined}
                          data-course-color={courseColor(item)}
                          data-deadline={deadline || undefined}
                          aria-label={deadline ? [itemLabel, itemDate, item.courseTitle].filter(Boolean).join(' · ') : undefined}
                          title={[itemLabel, deadline ? item.courseTitle : clock, item.location].filter(Boolean).join(' · ')}
                          style={{ ...geometry, height: (block.visualEnd - block.from) * scale,
                            ...(deadline && { '--uc-deadline-marker': `${(block.point - block.from) * scale}px` }) }}
                          onClick={(e) => {
                            e.stopPropagation();
                            setDetailTarget({ item, date: itemDate });
                          }}
                        >
                          <span className="uc-event-title">{itemLabel}</span>
                          {!deadline ? <span className="uc-event-meta uc-tabular">
                            {[clock, item.location].filter(Boolean).join(' · ')}
                          </span> : null}
                        </button>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          </div>
        </section>

        <aside className={`uc-agenda-deck ${narrowPane !== 'side' ? 'uc-pane--hidden-narrow' : ''}`}>
          <div className="uc-agenda-deck-tabs" role="tablist" aria-label="右侧面板切换">
            {SIDE_CARDS.map((card, idx) => (
              <button
                key={card.label}
                type="button"
                role="tab"
                aria-selected={sideCard === idx}
                className="uc-agenda-deck-tab uc-tabular"
                onClick={() => setSideCard(idx)}
              >
                <span>{card.label}</span>
                <span className="uc-agenda-deck-tab-count">{sideCounts[idx]}</span>
              </button>
            ))}
          </div>
          <section className="uc-surface-card uc-agenda-deck-front" aria-label="待办、已完成与便笺">
            <div className="uc-pane-header">
              <h2>
                <span className="uc-agenda-deck-heading">
                  <SideIcon size={18} />
                  <span>{currentCard.label}</span>
                  <MdBadge tone="secondary">{sideCount}</MdBadge>
                </span>
              </h2>
              {currentCard.kind && (
                <MdIconButton label={`新建${currentCard.label}`} onClick={() => openEditor(null, '', '', currentCard.kind)}>
                  <PlusIcon size={17} />
                </MdIconButton>
              )}
            </div>
            <div key={sideCard} className="uc-agenda-deck-body" role="group" aria-label={`${currentCard.label}列表`}>
            {sideCard === 0 && (openTodoRows.length ? (
              <ul className="uc-task-list">
                {openTodoRows.map(({ type, item }) => type === 'assignment' ? (() => {
                  const overdue = isAssignmentOverdue(item, Date.now());
                  return (
                    <li key={`assignment-${item.id}`} className="uc-task-row" data-overdue={overdue ? 'true' : undefined}>
                      <input
                        type="checkbox"
                        className="uc-task-check"
                        checked={false}
                        aria-label={`完成 Blackboard 作业 ${item.title}`}
                        onChange={() => void handleToggleAssignment(item, true)}
                      />
                      <div className="uc-task-body">
                        <button
                          type="button"
                          className="uc-task-title-btn"
                          onClick={() => setDetailTarget({ item, date: item.date })}
                        >
                          {item.title}
                        </button>
                        <div className="uc-muted uc-tabular" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)', marginTop: 2 }}>
                          {[item.courseTitle, `${item.date} ${item.time} 截止`].filter(Boolean).join(' · ')}
                        </div>
                      </div>
                      <MdBadge tone={overdue ? 'error' : item.status === 'unknown' ? 'warning' : 'secondary'}>
                        {overdue && '已逾期 · '}{item.status === 'draft_present' ? '已有草稿' : item.status === 'not_submitted' ? '待提交' : '提交待核对'}
                      </MdBadge>
                    </li>
                  );
                })() : (
                  <li key={`task-${item.id}`} className="uc-task-row">
                    {item.demo ? <MdBadge tone="neutral">示例</MdBadge> : (
                      <input
                        type="checkbox"
                        className="uc-task-check"
                        checked={false}
                        aria-label={`完成 ${item.title}`}
                        onChange={() => void handleToggleTask(item)}
                      />
                    )}
                    <div className="uc-task-body">
                      <button
                        type="button"
                        className="uc-task-title-btn"
                        onClick={() => setDetailTarget({ item, date: item.date })}
                      >
                        {item.title}
                      </button>
                      {item.date || item.notes ? (
                        <div className="uc-muted" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)', marginTop: 2 }}>
                          {[item.date && `${item.date} · ${formatWhen(item)}`, item.notes].filter(Boolean).join(' · ')}
                        </div>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="uc-muted uc-agenda-deck-empty">
                {agenda?.assignments?.complete && !agenda.faults?.some(f => f.source === 'assignments')
                  ? '没有未完成的待办或已同步的 Blackboard 作业。'
                  : agenda?.accountState === 'connected' ? '暂无本地待办，Blackboard 作业尚未完整核对。' : '暂无本地待办。'}
              </p>
            ))}
            {sideCard === 1 && (archiveRows.length ? (
                <ul className="uc-task-list">
                  {archiveRows.map(({ type, item, at }) => {
                    const submitted = type === 'assignment' && item.doneReason === 'submitted';
                    const localAssignment = type === 'assignment' && !submitted;
                    const completion = submitted
                      ? (item.submittedAt ? `提交于 ${item.submittedAt}` : '校方确认已提交')
                      : Number.isFinite(at) ? `完成于 ${formatCompletedAt(at)}` : '完成时间未知';
                    const meta = type === 'assignment'
                      ? [item.courseTitle, `${item.date} ${item.time} 截止`, completion]
                      : [item.date && `${item.date} · ${formatWhen(item)}`, item.notes, completion];
                    return (
                      <li key={`${type}-${item.id}`} className="uc-task-row" data-archived="true">
                        {type === 'task' ? (
                          <input
                            type="checkbox"
                            className="uc-task-check"
                            checked
                            aria-label={`取消完成 ${item.title}`}
                            onChange={() => void handleToggleTask(item)}
                          />
                        ) : (
                          <input
                            type="checkbox"
                            className="uc-task-check"
                            checked
                            disabled={submitted}
                            readOnly={submitted}
                            aria-label={submitted ? `${item.title} 已在 Blackboard 提交` : `取消完成 ${item.title}`}
                            onChange={submitted ? undefined : () => void handleToggleAssignment(item, false)}
                          />
                        )}
                        <div className="uc-task-body">
                          <button
                            type="button"
                            className="uc-task-title-btn"
                            data-done="true"
                            onClick={() => setDetailTarget({ item, date: item.date })}
                          >
                            {item.title}
                          </button>
                          <div className="uc-muted uc-tabular" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)', marginTop: 2 }}>
                            {meta.filter(Boolean).join(' · ')}
                          </div>
                        </div>
                        {submitted ? <MdBadge tone="success">校方已提交</MdBadge>
                          : localAssignment ? <MdBadge tone="secondary">本地完成</MdBadge> : null}
                      </li>
                    );
                  })}
                </ul>
            ) : <p className="uc-muted uc-agenda-deck-empty">还没有已完成的待办。</p>)}
            {sideCard === 2 && (openNotes.length ? (
              <div className="uc-notes-grid">
                {openNotes.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="uc-keep-note"
                    onClick={() => setDetailTarget({ item, date: item.date })}
                  >
                    <span className="uc-keep-note-title">{item.title}</span>
                    {item.notes ? <span className="uc-keep-note-preview">{item.notes}</span> : null}
                  </button>
                ))}
              </div>
            ) : (
              <p className="uc-muted uc-agenda-deck-empty">还没有便笺，点右上角 + 随手记一条。</p>
            ))}
            </div>
          </section>
          <span className="uc-a11y-only" role="status">{currentCard.label}，{sideCount} 项</span>
        </aside>
      </div>

      {/* Detail Dialog */}
      <ItemDetailDialog
        target={detailTarget?.item?.demo && !demoVisible ? null : detailTarget}
        onClose={() => setDetailTarget(null)}
        onEdit={(item) => {
          setDetailTarget(null);
          openEditor(item);
        }}
        onRequestRemove={(item, date) => {
          setDetailTarget(null);
          setConfirmRemove({ item, date });
        }}
      />

      {/* Confirm Remove Dialog */}
      <RemoveConfirmDialog
        target={confirmRemove}
        onClose={() => setConfirmRemove(null)}
        onRemoved={() => {
          setConfirmRemove(null);
          void loadAgenda(false, null, { replace: true });
        }}
      />

      {/* Create / Edit Dialog */}
      <ItemEditorDialog
        state={editorState}
        onClose={() => setEditorState(null)}
        onSaved={() => {
          setEditorState(null);
          void loadAgenda(false, null, { replace: true });
        }}
      />

      {/* ICS Import & Sources Dialog */}
      <IcsImportDialog
        open={importOpen}
        onClose={() => setImportOpen(false)}
        imported={agenda?.imported ?? []}
        onImported={() => void loadAgenda(false, null, { replace: true })}
      />

      {/* Trash / Hidden Items Dialog */}
      <TrashDialog
        open={trashOpen}
        onClose={() => setTrashOpen(false)}
        onRestored={() => void loadAgenda(false, null, { replace: true })}
      />

      <MdDialog
        open={Boolean(stackDialog) && (demoVisible || !stackDialog.items.some(item => item.demo))}
        onClose={() => setStackDialog(null)}
        title={stackDialog ? `同一时段 ${stackDialog.items.length} 门课程` : '叠课'}
      >
        {stackDialog ? (
          <ul className="uc-stack-dialog" role="list">
            {stackDialog.items.map((item) => {
              const when = formatWhen(item);
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    className="uc-event-block"
                    data-kind="course"
                    data-course-color={courseColor(item)}
                    onClick={() => {
                      setStackDialog(null);
                      setDetailTarget({
                        item,
                        date: item.start == null ? item.date : shIsoDate(item.start)
                      });
                    }}
                  >
                    <span className="uc-event-title">{item.title}</span>
                    <span className="uc-event-meta uc-tabular">
                      {[when, item.location].filter(Boolean).join(' · ')}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        ) : null}
      </MdDialog>
    </div>
  );
}

function ItemDetailDialog({ target, onClose, onEdit, onRequestRemove }) {
  const item = target?.item;
  const date = target?.date;
  const removedView = Boolean(target?.removedView);
  const when = formatWhen(item);
  const submitted = item?.doneReason === 'submitted';
  const completedLabel = Number.isFinite(item?.completedAt) ? `完成于 ${formatCompletedAt(item.completedAt)}`
    : item?.done ? '完成时间未知' : '';

  return (
    <MdDialog
      open={Boolean(item)}
      onClose={onClose}
      size="sm"
      title={item?.title ?? '事项详情'}
      footer={item ? (
        removedView ? (
          <MdButton variant="tonal" onClick={onClose}>关闭</MdButton>
        ) : (
          <>
            {item.kind === 'assignment' || item.demo ? null : (
              <MdButton
                variant="text"
                style={{ color: 'var(--md-sys-color-error)', marginInlineEnd: 'auto' }}
                onClick={() => onRequestRemove(item, date)}
              >
                {item.school ? '隐藏这一次' : '移除'}
              </MdButton>
            )}
            {item.personal ? (
              <MdButton variant="outlined" onClick={() => onEdit(item)}>
                编辑
              </MdButton>
            ) : null}
            <MdButton variant="tonal" onClick={onClose}>关闭</MdButton>
          </>
        )
      ) : null}
    >
      {item ? (
        removedView ? (
          <p className="uc-muted" style={{ margin: 0 }}>
            已从本地日历移除。学校或原始导入文件未更改。
          </p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="uc-chip-row">
              <MdBadge tone="primary">{KIND_LABELS[item.kind] ?? '事项'}</MdBadge>
              {item.source ? <MdBadge tone="neutral">{item.source}</MdBadge> : null}
              {item.done ? <MdBadge tone="success">{submitted ? '校方已提交' : '已完成'}</MdBadge> : null}
            </div>
            {date || when ? (
              <div className="uc-tabular" style={{ fontSize: 'var(--md-sys-typescale-body-medium-size)' }}>
                {[date, when].filter(Boolean).join(' · ')}
              </div>
            ) : null}
            {item.done ? (
              <div className="uc-muted uc-tabular">
                {submitted
                  ? (item.submittedAt ? `提交时间：${item.submittedAt}` : '校方已确认提交，不能在此撤销')
                  : completedLabel}
              </div>
            ) : null}
            {item.courseTitle ? <div className="uc-muted">课程：{item.courseTitle}</div> : null}
            {item.location ? (
              <div className="uc-muted">地点：{item.location}</div>
            ) : null}
            {item.notes ? (
              <div className="uc-surface-card" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                {item.notes}
              </div>
            ) : null}
            {item.url ? (
              <div>
                <SafeLink href={item.url}>{item.kind === 'assignment' ? '打开 Blackboard' : '查看来源详情'}</SafeLink>
              </div>
            ) : null}
          </div>
        )
      ) : null}
    </MdDialog>
  );
}

function RemoveConfirmDialog({ target, onClose, onRemoved }) {
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  useEffect(() => {
    setErrorMsg('');
  }, [target]);

  const confirm = async () => {
    if (!target?.item) return;
    setBusy(true);
    setErrorMsg('');
    try {
      if (target.item.saved) {
        await campusApi('save', { id: target.item.id, action: 'remove' });
      } else {
        await campusApi('item-mutate', { action: 'remove', id: target.item.id, date: target.date });
      }
      onRemoved?.();
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <MdDialog
      open={Boolean(target)}
      onClose={() => { if (!busy) onClose?.(); }}
      closedBy={busy ? 'none' : 'any'}
      size="sm"
      title={target?.item?.personal ? '移除事项' : '从本地日历移除'}
      footer={(
        <>
          <MdButton variant="text" disabled={busy} onClick={onClose}>取消</MdButton>
          <MdButton variant="filled" className="uc-btn--danger" disabled={busy} onClick={confirm}>
            确认移除
          </MdButton>
        </>
      )}
    >
      <p style={{ margin: 0 }}>
        确定移除「{target?.item?.title}」？不会修改学校系统或原始导入文件。
      </p>
      {errorMsg ? <MdStatusBanner tone="error">{errorMsg}</MdStatusBanner> : null}
    </MdDialog>
  );
}

function ItemEditorDialog({ state, onClose, onSaved }) {
  const formId = useId();
  const [form, setForm] = useState(() => state ?? {});
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  useEffect(() => {
    if (state) {
      setForm(state);
      setErrorMsg('');
    }
  }, [state]);

  const isNote = form.kind === 'note';

  const handleSubmit = async (event) => {
    event.preventDefault();
    const trimmedTitle = (form.title ?? '').trim();
    if (!trimmedTitle) {
      setErrorMsg('请输入标题');
      return;
    }
    if (form.kind === 'event' && !form.date) {
      setErrorMsg('活动需要填写日期');
      return;
    }
    if (!isNote && (form.startTime || form.endTime) && !form.date) {
      setErrorMsg('填写时间前请先选择日期');
      return;
    }
    if (!isNote && form.startTime && form.endTime && form.endTime <= form.startTime) {
      setErrorMsg('结束时间需晚于开始时间');
      return;
    }
    setBusy(true);
    setErrorMsg('');
    try {
      await campusApi('item-mutate', {
        action: form.item ? 'update' : 'create',
        id: form.item?.id,
        kind: form.kind,
        title: trimmedTitle,
        date: isNote ? '' : form.date,
        startTime: isNote ? '' : form.startTime,
        endTime: isNote ? '' : form.endTime,
        location: isNote ? '' : form.location,
        notes: form.notes,
        done: Boolean(form.done)
      });
      onSaved?.();
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <MdDialog
      open={Boolean(state)}
      onClose={() => { if (!busy) onClose?.(); }}
      closedBy={busy ? 'none' : 'any'}
      title={state?.item ? '编辑事项' : '新建事项'}
      footer={(
        <>
          <MdButton variant="text" disabled={busy} onClick={onClose}>取消</MdButton>
          <MdButton type="submit" form={formId} variant="filled" disabled={busy}>
            {busy ? '保存中…' : '保存'}
          </MdButton>
        </>
      )}
    >
      <form id={formId} onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="uc-field">
          <span className="uc-field-label">类型</span>
          <MdSegmentedButton
            ariaLabel="事项类型"
            value={form.kind ?? 'event'}
            onChange={(kind) => setForm((f) => ({ ...f, kind }))}
            options={[
              { value: 'event', label: '活动' },
              { value: 'task', label: '待办' },
              { value: 'note', label: '便笺' }
            ]}
          />
        </div>

        <label className="uc-field">
          <span className="uc-field-label">标题</span>
          <input
            className="uc-input"
            required
            autoFocus
            disabled={busy}
            value={form.title ?? ''}
            onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
          />
        </label>

        {!isNote ? (
          <>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 10 }}>
              <label className="uc-field">
                <span className="uc-field-label">
                  {form.kind === 'task' ? '日期（待办可留空）' : '日期'}
                </span>
                <input
                  type="date"
                  className="uc-input"
                  disabled={busy}
                  value={form.date ?? ''}
                  onChange={(e) => setForm((f) => ({ ...f, date: e.target.value }))}
                />
              </label>
              <label className="uc-field">
                <span className="uc-field-label">{form.kind === 'task' ? '时间（只填此项时为截止）' : '开始时间'}</span>
                <input
                  type="time"
                  className="uc-input"
                  disabled={busy}
                  value={form.startTime ?? ''}
                  onChange={(e) => setForm((f) => ({ ...f, startTime: e.target.value }))}
                />
              </label>
              <label className="uc-field">
                <span className="uc-field-label">结束时间</span>
                <input
                  type="time"
                  className="uc-input"
                  disabled={busy}
                  value={form.endTime ?? ''}
                  onChange={(e) => setForm((f) => ({ ...f, endTime: e.target.value }))}
                />
              </label>
            </div>

            <label className="uc-field">
              <span className="uc-field-label">地点</span>
              <input
                className="uc-input"
                disabled={busy}
                value={form.location ?? ''}
                onChange={(e) => setForm((f) => ({ ...f, location: e.target.value }))}
              />
            </label>
          </>
        ) : null}

        <label className="uc-field">
          <span className="uc-field-label">备注</span>
          <textarea
            className="uc-textarea"
            value={form.notes ?? ''}
            onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))}
          />
        </label>

        {form.kind === 'task' || form.done ? (
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={Boolean(form.done)}
              onChange={(e) => setForm((f) => ({ ...f, done: e.target.checked }))}
            />
            <span>已完成</span>
          </label>
        ) : null}

        {errorMsg ? <MdStatusBanner tone="error">{errorMsg}</MdStatusBanner> : null}
      </form>
    </MdDialog>
  );
}

function IcsImportDialog({ open, onClose, imported, onImported }) {
  const [kind, setKind] = useState('course');
  const [sourceName, setSourceName] = useState('');
  const [status, setStatus] = useState('');
  const [statusTone, setStatusTone] = useState('info');
  const [busy, setBusy] = useState(false);
  const [confirmForgetId, setConfirmForgetId] = useState(null);
  const fileRef = useRef(null);

  useEffect(() => {
    if (!open) {
      setStatus('');
      setConfirmForgetId(null);
    }
  }, [open]);

  const handleImport = async (event) => {
    event.preventDefault();
    const selected = fileRef.current?.files?.[0];
    if (!selected) {
      setStatusTone('error');
      setStatus('请先选择一个 .ics 日历文件');
      return;
    }
    if (selected.size > 1024 * 1024) {
      setStatusTone('error');
      setStatus('ICS 文件最大 1 MiB');
      return;
    }
    setBusy(true);
    setStatus('');
    try {
      const text = await selected.text();
      const result = await campusApi('import', {
        kind,
        source: sourceName.trim() || selected.name,
        text
      });
      setStatusTone('success');
      setStatus([`已导入：${result.label}（${result.seriesCount} 组）`, ...(result.warnings ?? [])].join('；'));
      setSourceName('');
      if (fileRef.current) fileRef.current.value = '';
      onImported?.();
    } catch (err) {
      setStatusTone('error');
      setStatus(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleForget = async (id) => {
    setBusy(true);
    try {
      const result = await campusApi('forget', { id });
      setStatusTone('info');
      setStatus(`已移除导入来源：${result.label}`);
      setConfirmForgetId(null);
      onImported?.();
    } catch (err) {
      setStatusTone('error');
      setStatus(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <MdDialog
      open={open}
      onClose={() => { if (!busy) onClose?.(); }}
      closedBy={busy ? 'none' : 'any'}
      title="导入 .ics 日历"
      footer={<MdButton variant="tonal" disabled={busy} onClick={onClose}>完成</MdButton>}
    >
      <form onSubmit={handleImport} className="uc-surface-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <strong style={{ fontSize: 'var(--md-sys-typescale-title-small-size)' }}>导入本地 ICS 文件</strong>
        <p className="uc-muted" style={{ margin: 0, fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
          导入的本地 .ics 课程与考试将与官方自动同步课表并存显示，不会覆盖学校数据。
        </p>
        <div style={{ display: 'grid', gridTemplateColumns: '120px minmax(0, 1fr)', gap: 10 }}>
          <label className="uc-field">
            <span className="uc-field-label">类型</span>
            <select className="uc-select" value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="course">课程</option>
              <option value="exam">考试</option>
            </select>
          </label>
          <label className="uc-field">
            <span className="uc-field-label">来源名称（同名覆盖）</span>
            <input
              className="uc-input"
              maxLength={160}
              placeholder="例如：2026 秋课表"
              value={sourceName}
              onChange={(e) => setSourceName(e.target.value)}
            />
          </label>
        </div>
        <label className="uc-field">
          <span className="uc-field-label">选择 .ics 文件（最大 1 MiB）</span>
          <input ref={fileRef} type="file" accept=".ics,text/calendar" className="uc-input" style={{ padding: 6 }} />
        </label>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'flex-end' }}>
          <MdButton type="submit" variant="filled" size="sm" disabled={busy}>
            导入文件
          </MdButton>
        </div>
      </form>

      {status ? <MdStatusBanner tone={statusTone}>{status}</MdStatusBanner> : null}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <strong style={{ fontSize: 'var(--md-sys-typescale-title-small-size)' }}>
          已导入来源（{imported.length}）
        </strong>
        {imported.length ? imported.map((src) => (
          <div key={src.id} className="uc-tool-item">
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 500 }}>
                {KIND_LABELS[src.kind] ?? src.kind} · {src.label}
              </div>
              {src.truncated ? (
                <div className="uc-muted" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
                  未完整展开
                </div>
              ) : null}
            </div>
            {confirmForgetId === src.id ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 'none' }}>
                <MdButton variant="text" size="sm" disabled={busy} onClick={() => setConfirmForgetId(null)}>
                  取消
                </MdButton>
                <MdButton variant="filled" size="sm" className="uc-btn--danger" disabled={busy} onClick={() => handleForget(src.id)}>
                  确认移除
                </MdButton>
              </div>
            ) : (
              <MdButton variant="text" size="sm" disabled={busy} onClick={() => setConfirmForgetId(src.id)}>
                移除
              </MdButton>
            )}
          </div>
        )) : (
          <p className="uc-muted" style={{ margin: 0 }}>尚未导入任何本地 ICS 来源。</p>
        )}
      </div>
    </MdDialog>
  );
}

function TrashDialog({ open, onClose, onRestored }) {
  const [hiddenItems, setHiddenItems] = useState([]);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [restoringIds, setRestoringIds] = useState(() => new Set());
  const restoreLockRef = useRef(new Set());

  const loadTrash = useCallback(async () => {
    setLoading(true);
    setErrorMsg('');
    try {
      const res = await campusApi('item-find');
      setHiddenItems(res.hidden ?? []);
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) void loadTrash();
  }, [open, loadTrash]);

  const restore = async (id) => {
    if (!id || restoreLockRef.current.has(id)) return;
    restoreLockRef.current.add(id);
    setRestoringIds(new Set(restoreLockRef.current));
    try {
      await campusApi('item-mutate', { action: 'restore', id });
      setHiddenItems((prev) => prev.filter((x) => x.id !== id));
      onRestored?.();
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      restoreLockRef.current.delete(id);
      setRestoringIds(new Set(restoreLockRef.current));
    }
  };

  return (
    <MdDialog
      open={open}
      onClose={onClose}
      title="已移除事项回收站"
      footer={<MdButton variant="tonal" onClick={onClose}>关闭</MdButton>}
    >
      {errorMsg ? <MdStatusBanner tone="error">{errorMsg}</MdStatusBanner> : null}
      {loading ? <p className="uc-muted">正在加载…</p> : null}
      {!loading && hiddenItems.length === 0 ? (
        <div className="uc-empty-state">
          <TrashIcon size={28} />
          <span>没有已移除或已隐藏的事项</span>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {hiddenItems.map((item) => {
            const restoring = restoringIds.has(item.id);
            return (
              <div key={item.id} className="uc-tool-item">
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 500 }}>{item.title}</div>
                  <div className="uc-muted uc-tabular" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
                    {[KIND_LABELS[item.kind] ?? item.kind, item.date].filter(Boolean).join(' · ')}
                  </div>
                </div>
                <MdButton variant="tonal" size="sm" disabled={restoring} onClick={() => void restore(item.id)}>
                  {restoring ? '恢复中…' : '恢复'}
                </MdButton>
              </div>
            );
          })}
        </div>
      )}
    </MdDialog>
  );
}
