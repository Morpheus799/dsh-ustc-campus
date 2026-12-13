import React from 'react';
import { parseLocalResultLink } from './result-links.mjs';
import {
  clearPendingCampusResult,
  dispatchCampusResult,
  PANEL_ID,
  registerPanelSelector
} from './client/api.mjs';
import { CampusApp } from './client/CampusApp.jsx';
import { CampusCapIcon } from './client/icons.jsx';
import {
  CalendarToolCard,
  PlannerToolCard,
  ReceiptToolCard,
  ScheduleToolCard,
  ShuttleToolCard,
  withToolCardBoundary
} from './client/ToolCards.jsx';
import { openFaultDiagnosis } from './client/fault-diagnosis.mjs';

export const inject = ['slots', 'layout', 'sessions', 'uiWorkspace'];

const TOOL_VIEW_COMPONENTS = [
  ['mcp__ustc_campus__calendar_edit', withToolCardBoundary(CalendarToolCard)],
  ['mcp__ustc_campus__calendar_list', withToolCardBoundary(CalendarToolCard)],
  ['campus_save_event', withToolCardBoundary(CalendarToolCard)],
  ['mcp__ustc_campus__school_timetable', withToolCardBoundary(ScheduleToolCard)],
  ['mcp__ustc_campus__school_exams', withToolCardBoundary(ScheduleToolCard)],
  ['mcp__ustc_campus__campus_shuttle', withToolCardBoundary(ShuttleToolCard)],
  ['mcp__ustc_campus__campus_agenda', withToolCardBoundary(PlannerToolCard)],
  ['campus_submit_library_booking', withToolCardBoundary(ReceiptToolCard)],
  ['campus_submit_hs_library', withToolCardBoundary(ReceiptToolCard)],
  ['campus_submit_youth_action', withToolCardBoundary(ReceiptToolCard)]
];

function CampusIcon({ size }) {
  return React.createElement(CampusCapIcon, { size });
}

export function apply(ctx) {
  registerPanelSelector((panelId) => ctx.layout?.selectPanel?.(panelId));

  ctx.effect(() => {
    const openLocalLink = (event) => {
      if (event.type === 'auxclick' && event.button !== 1) return;
      const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
      const result = anchor && parseLocalResultLink(anchor.href);
      if (!result) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      dispatchCampusResult(result);
    };
    document.addEventListener('click', openLocalLink, true);
    document.addEventListener('auxclick', openLocalLink, true);
    return () => {
      document.removeEventListener('click', openLocalLink, true);
      document.removeEventListener('auxclick', openLocalLink, true);
      clearPendingCampusResult();
      registerPanelSelector(null);
    };
  });

  function CampusPanel(props) {
    return React.createElement(CampusApp, { ...props, openFaultDiagnosis: (tool, fault) => openFaultDiagnosis(ctx, tool, fault) });
  }
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, CampusPanel));
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: 25,
    label: () => '校园'
  }, CampusIcon));

  for (const [wireName, CardComponent] of TOOL_VIEW_COMPONENTS) {
    ctx.slots.inject('tool.call.toolview', () =>
      ctx.slots.register({ name: 'tool.call.toolview', key: wireName }, CardComponent)
    );
  }
}
