import React, { useCallback, useEffect, useRef, useState } from 'react';
import { campusApi, campusUploadBb, faultOf, shIsoDate, triggerAgendaRefresh } from './api.mjs';
import { MdButton, MdDialog, MdStatusBanner, SafeLink } from './ui.jsx';
import { FaultReportButton } from './FaultReportButton.jsx';

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const RESULT_TONES = { submitted: 'success', uncertain: 'warning', stopped_before_write: 'info' };

export function BbUploadDialog({ open, bbId, onClose, onReportFault }) {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState(null);
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const ctrlRef = useRef(null);

  const loadRequest = useCallback(async (signal) => {
    setLoading(true);
    try {
      const all = await campusApi('bb-requests', {}, signal);
      if (signal?.aborted) return;
      setItems(all.filter((x) => x.id === bbId));
    } catch (err) {
      if (!signal?.aborted) setFailure({ message: err.message, fault: faultOf(err) });
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [bbId]);

  useEffect(() => {
    ctrlRef.current?.abort();
    if (!open) {
      setItems([]);
      setFailure(null);
      setResult(null);
      return undefined;
    }
    const controller = new AbortController();
    ctrlRef.current = controller;
    void loadRequest(controller.signal);
    return () => controller.abort();
  }, [open, loadRequest]);

  const handleSubmit = async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const files = Array.from(form.elements.namedItem('files')?.files ?? []);
    if (!files.length || files.length > 10 || files.reduce((sum, file) => sum + file.size, 0) > MAX_UPLOAD_BYTES) {
      setFailure({ message: '请选择 1–10 个附件，总计最多 50 MiB' });
      return;
    }
    const body = new FormData(form);
    setBusy(true);
    setFailure(null);
    try {
      const submitted = await campusUploadBb(body);
      setResult(submitted);
      if (submitted?.state === 'submitted') triggerAgendaRefresh();
    } catch (err) {
      setFailure({ message: err.message, fault: faultOf(err) });
    } finally {
      setBusy(false);
    }
  };

  // Only a request that never reached Blackboard may be sent again from here;
  // an uncertain outcome must not be retried, and a submitted one needs no form.
  const showForm = !result || result.state === 'stopped_before_write';

  return (
    <MdDialog
      open={open}
      onClose={() => { if (!busy) onClose?.(); }}
      closedBy={busy ? 'none' : 'any'}
      title="提交 Blackboard 作业"
      footer={<MdButton variant="tonal" disabled={busy} onClick={onClose}>关闭</MdButton>}
    >
      {failure ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <MdStatusBanner tone="error">{failure.message}</MdStatusBanner>
          <FaultReportButton fault={failure.fault} tool="desktop_bb_upload" onReportFault={onReportFault} />
        </div>
      ) : null}
      {loading || busy ? <div className="uc-tool-progress"><div className="uc-tool-progress-bar" /></div> : null}
      {!loading && !failure && items.length === 0 ? (
        <div className="uc-empty-state">
          <span>此作业请求已过期或不存在。</span>
        </div>
      ) : null}

      {items.map((item) => (
        <div key={item.id} className="uc-surface-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <strong style={{ fontSize: 'var(--md-sys-typescale-title-medium-size)' }}>
            {item.assignment?.title ?? '作业提交'}
          </strong>
          {item.assignment?.reviewUrl ? (
            <div>
              <SafeLink href={item.assignment.reviewUrl}>在 Blackboard 查看该作业与提交记录</SafeLink>
            </div>
          ) : null}

          {item.busy ? <MdStatusBanner tone="info">这份作业正在提交，请勿重复操作。</MdStatusBanner> : null}
          {result ? <div role="status"><MdStatusBanner tone={RESULT_TONES[result.state] ?? 'info'}>{result.message}</MdStatusBanner></div> : null}

          {!item.busy && showForm ? (
            <form
              method="post"
              action="/api/ustc-campus"
              encType="multipart/form-data"
              aria-label="提交 Blackboard 作业"
              onSubmit={handleSubmit}
              style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
            >
              <input type="hidden" name="id" value={item.id} />
              <label className="uc-field">
                <span className="uc-field-label">作业附件（必选，最多 10 个，总计 50 MiB）</span>
                <input type="file" name="files" required multiple className="uc-input" style={{ padding: 6 }} onChange={() => setFailure(null)} />
              </label>
              <label className="uc-field">
                <span className="uc-field-label">附言（可选）</span>
                <textarea name="comment" maxLength={10000} className="uc-textarea" />
              </label>
              <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                  <input type="checkbox" name="resubmit" />
                  <span>明确重交</span>
                </label>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                  <input type="checkbox" name="allowLate" />
                  <span>我接受迟交</span>
                </label>
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <MdButton type="submit" variant="filled" disabled={busy}>提交到 Blackboard</MdButton>
              </div>
            </form>
          ) : null}
        </div>
      ))}
    </MdDialog>
  );
}

export function LibraryBookingDialog({ open, planId, onClose, onReportFault }) {
  const [date, setDate] = useState(() => shIsoDate());
  const [categories, setCategories] = useState([]);
  const [kindId, setKindId] = useState('');
  const [statusMsg, setStatusMsg] = useState('');
  const [statusTone, setStatusTone] = useState('info');
  const [roomsResult, setRoomsResult] = useState(null);
  const [roomsPage, setRoomsPage] = useState(1);
  const [selectedRoom, setSelectedRoom] = useState(null);
  const [bookingView, setBookingView] = useState(null);
  const [officialRecords, setOfficialRecords] = useState(null);
  const [unresolvedList, setUnresolvedList] = useState(null);
  const [busy, setBusy] = useState(false);
  const beginRef = useRef(null);
  const endRef = useRef(null);
  const purposeRef = useRef(null);
  const participantsRef = useRef(null);
  const prepareFormRef = useRef(null);
  const ctrlRef = useRef(null);
  const actionSeqRef = useRef(0);

  const checkBooking = useCallback(async (targetPlanId, signal) => {
    const seq = ++actionSeqRef.current;
    setBusy(true);
    setStatusMsg('');
    try {
      const res = await campusApi('library-booking-status', { planId: targetPlanId }, signal);
      if (signal?.aborted || seq !== actionSeqRef.current) return;
      if (res.plan?.date) setDate(res.plan.date);
      setBookingView(res);
    } catch (err) {
      if (!signal?.aborted && seq === actionSeqRef.current) {
        setStatusTone('error');
        setStatusMsg(err.message);
      }
    } finally {
      if (!signal?.aborted && seq === actionSeqRef.current) setBusy(false);
    }
  }, []);

  useEffect(() => {
    ctrlRef.current?.abort();
    if (!open) {
      setRoomsResult(null);
      setRoomsPage(1);
      setSelectedRoom(null);
      setBookingView(null);
      setOfficialRecords(null);
      setUnresolvedList(null);
      setStatusMsg('');
      return undefined;
    }
    const controller = new AbortController();
    ctrlRef.current = controller;
    const today = shIsoDate();
    setDate(today);
    if (planId) void checkBooking(planId, controller.signal);
    (async () => {
      try {
        const res = await campusApi('library-space-categories', {}, controller.signal);
        if (controller.signal.aborted) return;
        const list = res.items ?? [];
        setCategories(list);
        if (list.length) setKindId(String(list[0].kindId));
        if (res.message) {
          setStatusTone('info');
          setStatusMsg(res.message);
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          setStatusTone('error');
          setStatusMsg(err.message);
        }
      }
    })();
    return () => controller.abort();
  }, [open, planId, checkBooking]);

  useEffect(() => {
    if (!selectedRoom || !prepareFormRef.current) return;
    const reduceMotion = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    prepareFormRef.current.scrollIntoView?.({
      behavior: reduceMotion ? 'auto' : 'smooth',
      block: 'nearest'
    });
  }, [selectedRoom]);

  const queryRooms = async (page = 1) => {
    if (!kindId) return;
    const seq = ++actionSeqRef.current;
    ctrlRef.current?.abort();
    const controller = new AbortController();
    ctrlRef.current = controller;
    setBusy(true);
    setSelectedRoom(null);
    setStatusMsg('');
    try {
      const res = await campusApi('library-space-availability', {
        date,
        kindId: Number(kindId),
        page,
        limit: 15
      }, controller.signal);
      if (controller.signal.aborted || seq !== actionSeqRef.current) return;
      setRoomsPage(page);
      setRoomsResult(res);
    } catch (err) {
      if (!controller.signal.aborted && seq === actionSeqRef.current) {
        setStatusTone('error');
        setStatusMsg(err.message);
      }
    } finally {
      if (!controller.signal.aborted && seq === actionSeqRef.current) setBusy(false);
    }
  };

  const prepareRoom = async (e) => {
    e.preventDefault();
    if (!selectedRoom) return;
    setBusy(true);
    setStatusMsg('');
    try {
      const res = await campusApi('library-booking-prepare', {
        kindId: selectedRoom.kindId,
        devId: selectedRoom.devId,
        begin: `${date} ${beginRef.current?.value ?? ''}`,
        end: `${date} ${endRef.current?.value ?? ''}`,
        title: purposeRef.current?.value ?? '',
        participants: (participantsRef.current?.value ?? '').split(/[\s,，]+/).filter(Boolean)
      });
      setBookingView(res);
      setSelectedRoom(null);
    } catch (err) {
      setStatusTone('error');
      setStatusMsg(err.message);
    } finally {
      setBusy(false);
    }
  };

  const loadOfficial = async () => {
    const seq = ++actionSeqRef.current;
    ctrlRef.current?.abort();
    const controller = new AbortController();
    ctrlRef.current = controller;
    setBusy(true);
    try {
      const res = await campusApi('library-booking-reservations', { date }, controller.signal);
      if (controller.signal.aborted || seq !== actionSeqRef.current) return;
      setOfficialRecords(res);
    } catch (err) {
      if (!controller.signal.aborted && seq === actionSeqRef.current) {
        setStatusTone('error');
        setStatusMsg(err.message);
      }
    } finally {
      if (!controller.signal.aborted && seq === actionSeqRef.current) setBusy(false);
    }
  };

  const loadUnresolved = async () => {
    const seq = ++actionSeqRef.current;
    ctrlRef.current?.abort();
    const controller = new AbortController();
    ctrlRef.current = controller;
    setBusy(true);
    try {
      const res = await campusApi('library-booking-unresolved', {}, controller.signal);
      if (controller.signal.aborted || seq !== actionSeqRef.current) return;
      setUnresolvedList(res);
    } catch (err) {
      if (!controller.signal.aborted && seq === actionSeqRef.current) {
        setStatusTone('error');
        setStatusMsg(err.message);
      }
    } finally {
      if (!controller.signal.aborted && seq === actionSeqRef.current) setBusy(false);
    }
  };

  return (
    <MdDialog
      open={open}
      onClose={() => { if (!busy) onClose?.(); }}
      closedBy={busy ? 'none' : 'any'}
      size="lg"
      title="西区图书馆学习空间预约"
      footer={<MdButton variant="tonal" disabled={busy} onClick={onClose}>关闭</MdButton>}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <SafeLink href="https://ic.lib.ustc.edu.cn/">官方预约系统</SafeLink>
        <div style={{ display: 'flex', gap: 8 }}>
          <MdButton variant="outlined" size="sm" disabled={busy} onClick={() => void loadOfficial()}>
            查询当日我的官方预约
          </MdButton>
          <MdButton variant="outlined" size="sm" disabled={busy} onClick={() => void loadUnresolved()}>
            待核实预约
          </MdButton>
        </div>
      </div>

      {statusMsg ? <MdStatusBanner tone={statusTone}>{statusMsg}</MdStatusBanner> : null}

      {/* Booking Status / Prepared Plan View */}
      {bookingView ? (
        <div className="uc-surface-card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <strong style={{ fontSize: 'var(--md-sys-typescale-title-small-size)' }}>
            {bookingView.message ?? '请核对预约状态'}
          </strong>
          {bookingView.plan ? (
            <div className="uc-muted uc-tabular" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
              <div>{bookingView.plan.resource?.devName} · {bookingView.plan.begin} 至 {bookingView.plan.end}</div>
              <div>用途：{bookingView.plan.purpose} · {bookingView.plan.people} 人</div>
              {bookingView.plan.participants?.length ? (
                <div>参与人：{bookingView.plan.participants.join('、')}</div>
              ) : null}
            </div>
          ) : null}
          {bookingView.reservation ? (
            <div style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
              官方记录编号：{bookingView.reservation.id} ·{' '}
              {typeof bookingView.reservation.status === 'number'
                ? `校方状态码 ${bookingView.reservation.status}`
                : (bookingView.reservation.status ?? '状态未公布')}
            </div>
          ) : null}
          {bookingView.review?.url ? (
            <div><SafeLink href={bookingView.review.url}>{bookingView.review.label}</SafeLink></div>
          ) : null}
          {bookingView.state === 'ready' ? (
            <MdStatusBanner tone="info">
              请回到对话说「提交西区研讨室预约 {bookingView.planId}」，并在对话中确认提交。
            </MdStatusBanner>
          ) : (bookingView.state === 'uncertain' || bookingView.state === 'busy') ? (
            <div>
              <MdButton variant="tonal" size="sm" disabled={busy} onClick={() => void checkBooking(bookingView.planId)}>
                核对预约状态
              </MdButton>
              <FaultReportButton fault={faultOf(bookingView)} tool="desktop_library_booking" onReportFault={onReportFault} />
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Search Availability */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void queryRooms(1);
        }}
        className="uc-surface-card--outlined uc-surface-card"
        style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', gap: 10 }}
      >
        <label className="uc-field" style={{ minWidth: 140 }}>
          <span className="uc-field-label">日期</span>
          <input type="date" className="uc-input" required value={date} onChange={(e) => setDate(e.target.value)} />
        </label>
        <label className="uc-field" style={{ flex: 1, minWidth: 160 }}>
          <span className="uc-field-label">空间分类</span>
          <select className="uc-select" required value={kindId} onChange={(e) => setKindId(e.target.value)}>
            {categories.map((c) => <option key={c.kindId} value={String(c.kindId)}>{c.kindName}</option>)}
          </select>
        </label>
        <MdButton type="submit" variant="filled" size="sm" disabled={busy || !categories.length}>
          查开放与占用
        </MdButton>
      </form>

      {/* Prepare Form for Selected Room */}
      {selectedRoom ? (
        <form
          key={selectedRoom.devId}
          ref={prepareFormRef}
          onSubmit={(e) => void prepareRoom(e)}
          className="uc-surface-card"
          style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
        >
          <strong>准备预约：{selectedRoom.devName}</strong>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <label className="uc-field">
              <span className="uc-field-label">开始时间</span>
              <input ref={beginRef} type="time" className="uc-input" required />
            </label>
            <label className="uc-field">
              <span className="uc-field-label">结束时间</span>
              <input ref={endRef} type="time" className="uc-input" required />
            </label>
          </div>
          <label className="uc-field">
            <span className="uc-field-label">用途</span>
            <input ref={purposeRef} className="uc-input" required maxLength={100} />
          </label>
          <label className="uc-field">
            <span className="uc-field-label">其他参加者学号（空格分隔；本人自动加入）</span>
            <input ref={participantsRef} className="uc-input" maxLength={1000} />
          </label>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <MdButton variant="text" size="sm" onClick={() => setSelectedRoom(null)}>取消</MdButton>
            <MdButton type="submit" variant="filled" size="sm" disabled={busy}>核对预约条件</MdButton>
          </div>
        </form>
      ) : null}

      {/* Rooms List */}
      {roomsResult ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div className="uc-muted" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
            {roomsResult.message ?? roomsResult.occupancyNote}
          </div>
          {(roomsResult.items ?? []).map((room) => (
            <div key={room.devId} className="uc-tool-item" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <div>
                  <strong>{room.devName}</strong>
                  <div className="uc-muted" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
                    {[room.labName, `${room.minUser ?? '?'}–${room.maxUser ?? '?'} 人`].filter(Boolean).join(' · ')}
                  </div>
                </div>
                <MdButton
                  variant="tonal"
                  size="sm"
                  onClick={() => setSelectedRoom({ ...room, kindId: Number(kindId) })}
                >
                  选择时段
                </MdButton>
              </div>
              {room.occupancyKnown ? (
                room.occupied?.length ? (
                  <div className="uc-muted uc-tabular" style={{ fontSize: 'var(--md-sys-typescale-label-small-size)' }}>
                    已占用：{room.occupied.map((x) => `${x.startTime ?? x.resvBeginTime ?? ''}–${x.endTime ?? x.resvEndTime ?? ''}`).join('、')}
                  </div>
                ) : (
                  <div className="uc-muted" style={{ fontSize: 'var(--md-sys-typescale-label-small-size)' }}>
                    未列出占用；仍需核对预约规则
                  </div>
                )
              ) : null}
            </div>
          ))}
          {(roomsPage > 1 || roomsResult.nextPage) ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <MdButton variant="outlined" size="sm" disabled={busy || roomsPage <= 1} onClick={() => void queryRooms(roomsPage - 1)}>
                上一页
              </MdButton>
              <span className="uc-muted uc-tabular">第 {roomsPage} 页</span>
              <MdButton variant="outlined" size="sm" disabled={busy || !roomsResult.nextPage} onClick={() => void queryRooms(roomsResult.nextPage)}>
                下一页
              </MdButton>
            </div>
          ) : null}
        </div>
      ) : null}

      {officialRecords ? (
        <div className="uc-surface-card--outlined uc-surface-card" style={{ gap: 6 }}>
          <strong>{officialRecords.message ?? `${officialRecords.date} 官方预约记录`}</strong>
          {officialRecords.review?.url ? <SafeLink href={officialRecords.review.url}>{officialRecords.review.label}</SafeLink> : null}
          {(officialRecords.items ?? []).map((x) => (
            <div key={x.id} className="uc-muted uc-tabular" style={{ fontSize: 'var(--md-sys-typescale-body-small-size)' }}>
              {[
                x.resources?.map((r) => [r.labName, r.devName || r.roomName].filter(Boolean).join(' ')).filter(Boolean).join('、'),
                x.begin,
                x.end,
                typeof x.status === 'number' ? `校方状态码 ${x.status}` : x.status,
                `记录编号 ${x.id}`
              ].filter(Boolean).join(' · ')}
            </div>
          ))}
        </div>
      ) : null}

      {unresolvedList ? (
        <div className="uc-surface-card--outlined uc-surface-card" style={{ gap: 8 }}>
          <strong>{unresolvedList.message ?? (unresolvedList.items?.length ? '待核实预约' : '没有待核实预约')}</strong>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {(unresolvedList.items ?? []).map((x) => (
              <MdButton key={x.planId} variant="outlined" size="sm" onClick={() => void checkBooking(x.planId)}>
                {x.resource?.devName || '学习空间'} · {x.begin} · 核对
              </MdButton>
            ))}
          </div>
        </div>
      ) : null}
    </MdDialog>
  );
}
