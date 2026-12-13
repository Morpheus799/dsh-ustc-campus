/**
 * Read-only campus shuttle timetable for the public USTC bus service.
 *
 * Source (fixed, first-party):
 *   https://weixine.ustc.edu.cn/ustcqy/mobile/busTimetable
 *   category=校园班车, one of week[]=工作日 / week[]=节假日, startpoint=<campus>
 *
 * The page is linked from the university's public information page
 * (https://www.ustc.edu.cn/ggfw/xxcx.htm, "校园班车运行时刻表"), and the
 * 2026-08-30 revision is announced at
 * https://www.ustc.edu.cn/info/1029/25470.htm.  The announcement itself is an
 * image; this module only reads the machine-readable page above.
 *
 * Verified coverage on 2026-12-03:
 *   - category "校园班车" (`busTimetable`): 东区, 西区, 南区, 北区 (intermediate on east/south->west).
 *   - category "高新园区" (`busTimetable/xyy`): 东区 <-> 西区 <-> 先研院 <-> 高新园区 (工作日 & 双休节假日).
 *   - category "太湖路园区" (`busTimetable/thl`): 太湖路园区 <-> 东区 (周一至周六 & 周日).
 *   - 中区 (中校区) has no standalone stop; queries map to nearest 东区/西区 hub stops with explicit guidance.
 *   - 国金院 is not available on the mobile timetable selector.
 *
 * Only fixed official URLs are read. The last good timetable for each
 * (day type, origin) persists locally when the Host supplies a data directory.
 */

import { load } from 'cheerio';
import { join } from 'node:path';
import { createSnapshotCache } from './snapshot-cache.mjs';
import { CAMPUSES } from './campus-contract.mjs';

import { errorText, fetchText, sanitizeText } from './public-fetch.mjs';
import { classifyError, makeFault } from './faults.mjs';

export const TRANSIT_SOURCE = Object.freeze({
  id: 'ustc-campus-shuttle',
  label: '中国科学技术大学班车查询（校园班车 / 高新园区 / 太湖路园区）',
  baseUrl: 'https://weixine.ustc.edu.cn/ustcqy/mobile/busTimetable',
  gaoxinUrl: 'https://weixine.ustc.edu.cn/ustcqy/mobile/busTimetable/xyy',
  taihuUrl: 'https://weixine.ustc.edu.cn/ustcqy/mobile/busTimetable/thl',
  host: 'weixine.ustc.edu.cn',
  category: '校园班车',
  officialIndexUrl: 'https://www.ustc.edu.cn/ggfw/xxcx.htm',
  campuses: CAMPUSES,
  dayTypes: Object.freeze(['workday', 'holiday']),
  timeBasis: 'origin-departure',
  coverage:
    '覆盖校园班车（东区/西区/南区；北区仅部分方向中途站）、高新园区（东区/西区/先研院/高新园区）、太湖路园区（东区/太湖路园区），并提供中区就近东区/西区换乘建议；暂未接入国金院',
  calendarNote:
    '官方时刻表分为工作日与节假日两套（太湖路园区按周一至周六与周日分表），法定节假日、调休或寒暑假安排请以校方公告为准；weekdayHint 仅作星期参考',
  verifiedOn: '2026-12-03'
});

const SOURCE_HOSTS = [TRANSIT_SOURCE.host];
const FRESH_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_BYTES = 512 * 1024;
const MAX_CACHE_ENTRIES = 16;
const MAX_ROUTES = 24;
const MAX_STOPS = 8;
const MAX_DEPARTURES_PER_ROUTE = 200;
const MAX_TOTAL_DEPARTURES = 400;
const MAX_SCHEDULE_TEXT = 300;

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const SCHEDULE_DATE_PATTERN =
  /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*运行/;
const TIME_PATTERN = /^(\d{1,2}):(\d{2})(?:\s*(#))?$/;

// 国办发明电〔2025〕7号、〔2026〕10号；日期用通知正文，不推算农历。
const HOLIDAYS = {
  '2026': [['01-01', '01-03', '元旦'], ['02-15', '02-23', '春节'], ['04-04', '04-06', '清明节'],
    ['05-01', '05-05', '劳动节'], ['06-19', '06-21', '端午节'], ['09-25', '09-27', '中秋节'], ['10-01', '10-07', '国庆节']],
  '2027': [['01-01', '01-03', '元旦'], ['02-05', '02-13', '春节'], ['04-03', '04-05', '清明节'],
    ['05-01', '05-05', '劳动节'], ['06-09', '06-09', '端午节'], ['09-15', '09-15', '中秋节'], ['10-01', '10-07', '国庆节']]
};
const MAKEUP_WORKDAYS = new Set([
  '2026-01-04', '2026-02-14', '2026-02-28', '2026-05-09', '2026-09-20', '2026-10-10',
  '2027-01-31', '2027-02-14', '2027-05-08', '2027-09-26', '2027-10-09'
]);

function calendarDayType({ date, weekdayRuleDayType }) {
  const monthDay = date.slice(5);
  const holiday = HOLIDAYS[date.slice(0, 4)]?.find(([from, through]) => monthDay >= from && monthDay <= through);
  const isVacationMonth = ['01', '02', '07', '08'].includes(date.slice(5, 7));
  if (holiday) return { autoScheduleType: 'holiday', dayBadge: holiday[2], dayBasis: 'holiday_calendar', isVacationMonth };
  if (MAKEUP_WORKDAYS.has(date)) return { autoScheduleType: 'workday', dayBadge: '调休班', dayBasis: 'makeup_workday', isVacationMonth };
  return { autoScheduleType: weekdayRuleDayType, dayBadge: weekdayRuleDayType === 'holiday' ? '节假日' : '工作日',
    dayBasis: 'weekend_rule', isVacationMonth };
}
const WEEKDAY_LABELS = Object.freeze([
  '星期日',
  '星期一',
  '星期二',
  '星期三',
  '星期四',
  '星期五',
  '星期六'
]);

const CAMPUS_ALIASES = new Map([
  ['东区', '东区'],
  ['东校区', '东区'],
  ['西区', '西区'],
  ['西校区', '西区'],
  ['南区', '南区'],
  ['南校区', '南区'],
  ['北区', '北区'],
  ['北校区', '北区'],
  ['中区', '中区'],
  ['中校区', '中区'],
  ['高新园区', '高新园区'],
  ['高新校区', '高新园区'],
  ['高新', '高新园区'],
  ['先研院', '先研院'],
  ['先进技术研究院', '先研院'],
  ['太湖路园区', '太湖路园区'],
  ['太湖路校区', '太湖路园区'],
  ['太湖路', '太湖路园区']
]);

const GAOXIN_LINE_STOPS = new Set(['高新园区', '先研院']);
const TAIHU_LINE_STOP = '太湖路园区';
const MIDDLE_CAMPUS_NOTE = '中校区校内无独立班车站点（东侧经下穿隧道连东区、西侧经肥西路连西区、北侧经黄山路连北区），已按就近东区/西区站点查询。';

class SourceShapeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SourceShapeError';
    this.code = 'BAD_SOURCE';
  }
}

function nowValue(now) {
  try {
    const value = Number(now());
    if (Number.isFinite(value)) return value;
  } catch {
    /* fall through to the system clock */
  }
  return Date.now();
}

function isoFromEpoch(epoch) {
  return Number.isFinite(epoch) ? new Date(epoch).toISOString() : null;
}

function normalizeCampus(value) {
  if (typeof value !== 'string') return null;
  return CAMPUS_ALIASES.get(value.trim()) ?? null;
}

function calendarDate(value) {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return null;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const epoch = Date.UTC(year, month - 1, day);
  const check = new Date(epoch);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  const weekday = check.getUTCDay();
  return {
    date: value,
    weekday,
    weekdayLabel: WEEKDAY_LABELS[weekday],
    weekdayRuleDayType: weekday === 0 || weekday === 6 ? 'holiday' : 'workday'
  };
}

/** `undefined` means the caller supplied an unrecognised value; null means absent. */
function scheduleTypeFrom(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (text === 'workday' || text === '工作日') return 'workday';
  if (text === 'holiday' || text === '节假日') return 'holiday';
  return undefined;
}

function sourceUrl(dayType, fromCampus) {
  const url = new URL(TRANSIT_SOURCE.baseUrl);
  url.searchParams.set('category', TRANSIT_SOURCE.category);
  url.searchParams.append('week[]', dayType === 'holiday' ? '节假日' : '工作日');
  url.searchParams.set('startpoint', fromCampus);
  return url.href;
}

function normalizeStopHeader(raw) {
  const cleaned = sanitizeText(raw, 40).replace(/[-–—>\s]/g, '');
  return normalizeCampus(cleaned);
}

function extractScheduleDateFromText(text) {
  const match = SCHEDULE_DATE_PATTERN.exec(text);
  if (!match) {
    throw new SourceShapeError('官方时刻表页面未给出可解析的运行日期');
  }
  const month = String(Number(match[2])).padStart(2, '0');
  const day = String(Number(match[3])).padStart(2, '0');
  const scheduleDate = `${match[1]}-${month}-${day}`;
  if (!calendarDate(scheduleDate)) {
    throw new SourceShapeError('官方时刻表页面给出了无效的运行日期');
  }
  return scheduleDate;
}

function extractTableMatrix($, $table, colCount) {
  const rows = [];
  const spans = new Array(colCount).fill(null);
  $table.find('tr').each((_, tr) => {
    const $tr = $(tr);
    if ($tr.find('th').length > 0) return;
    const cells = $tr.children('td').toArray();
    if (cells.length === 0) return;
    const row = new Array(colCount).fill('');
    let cellIdx = 0;
    for (let col = 0; col < colCount; col += 1) {
      if (spans[col] && spans[col].remaining > 0) {
        row[col] = spans[col].text;
        spans[col].remaining -= 1;
        if (spans[col].remaining === 0) spans[col] = null;
        continue;
      }
      const td = cells[cellIdx++];
      if (!td) continue;
      const $td = $(td);
      const text = sanitizeText($td.text(), 60);
      row[col] = text;
      const rowspan = Number($td.attr('rowspan') || 1);
      if (Number.isInteger(rowspan) && rowspan > 1) {
        spans[col] = { text, remaining: rowspan - 1 };
      }
    }
    rows.push(row);
  });
  return rows;
}

const NOTE_TIME_PATTERN = /^(\d{1,2}):(\d{2})(?:\s*[（(]([^)）]+)[)）])?/;

function parseCellTimeWithNote(raw) {
  const text = sanitizeText(raw, 60).replace(/\s+/g, '');
  if (!text) return null;
  if (text.includes('即停即走')) return { kind: 'pass_through', text: '即停即走' };
  const direct = normaliseTime(text);
  if (direct) return { kind: 'time', ...direct, note: null };
  const match = NOTE_TIME_PATTERN.exec(text);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return {
    kind: 'time',
    time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    minutes: hour * 60 + minute,
    publicBus: false,
    note: match[3] || null
  };
}

function parseGaoxinPage(html) {
  if (typeof html !== 'string' || html.trim() === '') {
    throw new SourceShapeError('高新园区时刻表返回了空页面');
  }
  const $ = load(html);
  const tipText = sanitizeText($('.top_tip_div').first().text() || $('body').text(), MAX_SCHEDULE_TEXT);
  if (!tipText.includes('高新校区班车运行时刻表')) {
    throw new SourceShapeError('高新园区时刻表页面缺少标识');
  }
  const scheduleDate = extractScheduleDateFromText(tipText);
  const outer = $('.bus_table').first();
  if (outer.length === 0) {
    throw new SourceShapeError('高新园区时刻表页面缺少表格');
  }

  const sections = { workday: [], holiday: [] };
  const issues = [];
  let currentClass = null;

  outer.children('tbody').children('tr').each((_, tr) => {
    const $tr = $(tr);
    const nested = $tr.find('table');
    if (nested.length === 0) {
      const heading = sanitizeText($tr.text(), 80);
      if (heading.includes('工作日')) currentClass = 'workday';
      else if (heading.includes('节假日')) currentClass = 'holiday';
      return;
    }
    if (!currentClass) return;
    nested.each((__, tbl) => {
      const $tbl = $(tbl);
      const stops = $tbl.find('th').map((___, th) => normalizeStopHeader($(th).text())).get();
      if (stops.length < 2 || stops.some((stop) => !stop)) {
        issues.push('高新园区时刻表存在无法识别的站点表头');
        return;
      }
      const matrix = extractTableMatrix($, $tbl, stops.length);
      const parsedRows = [];
      for (const rawRow of matrix) {
        const parsedCells = rawRow.map(parseCellTimeWithNote);
        if (!parsedCells.some((cell) => cell?.kind === 'time')) continue;
        parsedRows.push(parsedCells);
      }
      sections[currentClass].push({ stops, rows: parsedRows });
    });
  });

  if (sections.workday.length === 0 && sections.holiday.length === 0) {
    throw new SourceShapeError('高新园区时刻表未解析出有效班次');
  }

  return {
    category: '高新园区',
    scheduleDate,
    scheduleText: tipText || null,
    sections,
    issues
  };
}

function parseTaihuPage(html) {
  if (typeof html !== 'string' || html.trim() === '') {
    throw new SourceShapeError('太湖路园区时刻表返回了空页面');
  }
  const $ = load(html);
  const tipText = sanitizeText($('.top_tip_div').first().text() || $('body').text(), MAX_SCHEDULE_TEXT);
  if (!tipText.includes('太湖路园区班车运行时刻表')) {
    throw new SourceShapeError('太湖路园区时刻表页面缺少标识');
  }
  const scheduleDate = extractScheduleDateFromText(tipText);
  const outer = $('.bus_table').first();
  if (outer.length === 0) {
    throw new SourceShapeError('太湖路园区时刻表页面缺少表格');
  }

  const sections = { mon_sat: [], sunday: [] };
  const issues = [];
  let currentSection = null;

  outer.children('tbody').children('tr').each((_, tr) => {
    const $tr = $(tr);
    const nested = $tr.find('table');
    if (nested.length === 0) {
      const heading = sanitizeText($tr.text(), 80);
      if (heading.includes('周一至周六')) currentSection = 'mon_sat';
      else if (heading.includes('周日')) currentSection = 'sunday';
      return;
    }
    if (!currentSection) return;
    nested.each((__, tbl) => {
      const $tbl = $(tbl);
      const stops = $tbl.find('th').map((___, th) => normalizeStopHeader($(th).text())).get();
      if (stops.length < 2 || stops.some((stop) => !stop)) {
        issues.push('太湖路园区时刻表存在无法识别的站点表头');
        return;
      }
      const matrix = extractTableMatrix($, $tbl, stops.length);
      const parsedRows = [];
      for (const rawRow of matrix) {
        const parsedCells = rawRow.map(parseCellTimeWithNote);
        if (!parsedCells.some((cell) => cell?.kind === 'time')) continue;
        parsedRows.push(parsedCells);
      }
      sections[currentSection].push({ stops, rows: parsedRows });
    });
  });

  if (sections.mon_sat.length === 0 && sections.sunday.length === 0) {
    throw new SourceShapeError('太湖路园区时刻表未解析出有效班次');
  }

  if (
    sections.sunday.length >= 2
    && sections.sunday.every((tbl) => tbl.stops.join('>') === '太湖路园区>东区')
  ) {
    issues.push('官方太湖路园区周日时刻表第二张子表表头也写为「太湖路园区->东区」（疑似官网排版错标，未自动改写），请结合官网原文核对');
  }

  return {
    category: '太湖路园区',
    scheduleDate,
    scheduleText: tipText || null,
    sections,
    issues
  };
}

function normaliseTime(raw) {
  const text = sanitizeText(raw, 40).replace(/\s+/g, '');
  const match = TIME_PATTERN.exec(text);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return {
    time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    minutes: hour * 60 + minute,
    publicBus: match[3] === '#'
  };
}

/**
 * Parse one server-rendered timetable page.  A page with an empty
 * `.transit-list` is a valid "no route" answer; a page missing the identity
 * markers or the schedule date is treated as an upstream shape change so the
 * caller can keep the previous good cache instead of reporting false empties.
 */
function parsePage(html, dayType) {
  if (typeof html !== 'string' || html.trim() === '') {
    throw new SourceShapeError('官方时刻表返回了空页面');
  }
  const $ = load(html);
  if ($('input[name="category"][value="校园班车"]').length === 0) {
    throw new SourceShapeError('官方时刻表页面缺少「校园班车」分类标记');
  }
  const expectedDayType = dayType === 'holiday' ? '节假日' : '工作日';
  const otherDayType = expectedDayType === '节假日' ? '工作日' : '节假日';
  const marker = (label) =>
    $('input[name="week[]"][type="radio"]')
      .filter((_, element) => $(element).attr('value') === label)
      .first();
  const isChecked = (selection) =>
    selection.length > 0 && selection.attr('checked') !== undefined;
  const requestedChecked = isChecked(marker(expectedDayType));
  const otherChecked = isChecked(marker(otherDayType));
  // The official holiday page currently marks both radios as checked.  Only
  // reject an unambiguous wrong class; never infer from absence of a marker.
  if (!requestedChecked && otherChecked) {
    throw new SourceShapeError('官方时刻表页面返回了未请求的日期类型');
  }
  const list = $('.transit-list').first();
  if (list.length === 0) {
    throw new SourceShapeError('官方时刻表页面缺少时刻表内容');
  }

  const scheduleText = sanitizeText($('#select_tip_msg').text(), MAX_SCHEDULE_TEXT);
  const scheduleMatch = SCHEDULE_DATE_PATTERN.exec(scheduleText);
  if (!scheduleMatch) {
    throw new SourceShapeError('官方时刻表页面未给出可解析的运行日期');
  }
  const month = String(Number(scheduleMatch[2])).padStart(2, '0');
  const day = String(Number(scheduleMatch[3])).padStart(2, '0');
  const scheduleDate = `${scheduleMatch[1]}-${month}-${day}`;
  if (!calendarDate(scheduleDate)) {
    throw new SourceShapeError('官方时刻表页面给出了无效的运行日期');
  }

  const routes = [];
  const seenRoutes = new Set();
  const issues = [];
  let rawRows = 0;
  let droppedRows = 0;
  let truncated = false;

  list.find('li').each((_, element) => {
    if (routes.length >= MAX_ROUTES) {
      truncated = true;
      return false;
    }
    rawRows += 1;
    const $row = $(element);
    const stops = $row
      .find('button')
      .map((__, button) => sanitizeText($(button).text(), 40))
      .get()
      .filter(Boolean)
      .slice(0, MAX_STOPS);
    if ($row.find('button').length > MAX_STOPS || stops.length < 2) {
      droppedRows += 1;
      return;
    }

    const departures = [];
    $row.find('p').each((__, paragraph) => {
      if (departures.length >= MAX_DEPARTURES_PER_ROUTE) {
        truncated = true;
        return false;
      }
      const value = normaliseTime($(paragraph).text());
      if (value) departures.push(value);
      return;
    });
    if (departures.length === 0) {
      droppedRows += 1;
      return;
    }
    departures.sort((left, right) => left.minutes - right.minutes);
    const times = departures.map((departure) => departure.time).join(',');
    const key = `${stops.join('>')}|${times}`;
    if (seenRoutes.has(key)) return;
    seenRoutes.add(key);
    routes.push({ stops, departures });
    return;
  });

  if (rawRows > 0 && routes.length === 0) {
    throw new SourceShapeError('官方时刻表页面有班次标记，但没有可解析的班次');
  }
  if (droppedRows > 0) {
    issues.push(`有 ${droppedRows} 条班次因缺少站点或时间被忽略`);
  }
  if (truncated) {
    issues.push('班次数量超过单次读取上限，已截断');
  }

  return {
    scheduleDate,
    scheduleText: scheduleText || null,
    routes,
    issues
  };
}

function emptySource(url, dayType, basis = 'class', category = TRANSIT_SOURCE.category) {
  return {
    id: TRANSIT_SOURCE.id,
    label: TRANSIT_SOURCE.label,
    url,
    category,
    dayType,
    scheduleDate: null,
    scheduleDateText: null,
    fetchedAt: null,
    fetchedAtIso: null,
    dayTypeBasis: basis,
    timeBasis: TRANSIT_SOURCE.timeBasis,
    officialIndexUrl: TRANSIT_SOURCE.officialIndexUrl,
    verifiedOn: TRANSIT_SOURCE.verifiedOn,
    coverage: TRANSIT_SOURCE.coverage,
    calendarNote: TRANSIT_SOURCE.calendarNote
  };
}

function sourceFromEntry(entry, basis = 'class') {
  return {
    id: TRANSIT_SOURCE.id,
    label: TRANSIT_SOURCE.label,
    url: entry.url,
    category: entry.category ?? TRANSIT_SOURCE.category,
    dayType: entry.dayType,
    scheduleDate: entry.scheduleDate,
    scheduleDateText: entry.scheduleText,
    fetchedAt: entry.fetchedAt,
    fetchedAtIso: isoFromEpoch(entry.fetchedAt),
    dayTypeBasis: basis,
    timeBasis: TRANSIT_SOURCE.timeBasis,
    officialIndexUrl: TRANSIT_SOURCE.officialIndexUrl,
    verifiedOn: TRANSIT_SOURCE.verifiedOn,
    coverage: TRANSIT_SOURCE.coverage,
    calendarNote: TRANSIT_SOURCE.calendarNote
  };
}

function result(fields) {
  return {
    state: 'unavailable',
    date: null,
    weekday: null,
    weekdayLabel: null,
    dayType: null,
    weekdayRuleDayType: null,
    weekdayHint: null,
    scheduleTypeBasis: null,
    fromCampus: null,
    toCampus: null,
    routes: [],
    departures: [],
    source: null,
    cached: false,
    stale: false,
    reason: null,
    errorCode: null,
    error: null,
    message: null,
    warnings: [],
    schedules: null,
    ...fields
  };
}

function invalid(reason, message, extra = {}) {
  return result({ state: 'invalid', reason, message, ...extra });
}

function selectRoutes(routes, fromCampus, toCampus) {
  const selected = [];
  for (const route of routes) {
    if (route.stops[0] !== fromCampus) continue;
    const toIndex = route.stops.indexOf(toCampus, 1);
    if (toIndex <= 0) continue;
    selected.push({
      id: route.stops.join('-'),
      stops: route.stops.slice(),
      destinationIsIntermediate: toIndex < route.stops.length - 1,
      departures: route.departures.map((departure) => ({ ...departure }))
    });
  }
  return selected;
}

function selectTableRoutes(tables, fromCampus, toCampus) {
  const selected = [];
  for (const table of tables) {
    const fromIdx = table.stops.indexOf(fromCampus);
    if (fromIdx < 0) continue;
    const toIdx = table.stops.indexOf(toCampus, fromIdx + 1);
    if (toIdx <= fromIdx) continue;
    let hasPassThroughOrigin = false;
    const departures = [];
    for (const row of table.rows) {
      const originCell = row[fromIdx];
      const firstTimed = row.find((cell) => cell?.kind === 'time');
      const stopTimes = {};
      for (let i = 0; i < table.stops.length; i += 1) {
        const c = row[i];
        if (!c) continue;
        stopTimes[table.stops[i]] = c.kind === 'pass_through'
          ? '即停即走'
          : (c.note ? `${c.time}(${c.note})` : c.time);
      }
      if (originCell?.kind === 'time') {
        departures.push({
          time: originCell.time,
          minutes: originCell.minutes,
          publicBus: false,
          ...(originCell.note ? { note: originCell.note } : {}),
          ...(originCell.note && /仅周六/.test(originCell.note) ? { saturdayOnly: true } : {}),
          stopTimes
        });
      } else if (originCell?.kind === 'pass_through' && firstTimed) {
        hasPassThroughOrigin = true;
        departures.push({
          time: firstTimed.time,
          minutes: firstTimed.minutes,
          publicBus: false,
          passThrough: true,
          note: `${fromCampus}为即停即走，时刻为始发站(${table.stops[0]})发车时间 ${firstTimed.time}`,
          stopTimes
        });
      }
    }
    departures.sort((left, right) => left.minutes - right.minutes);
    if (departures.length === 0) continue;
    selected.push({
      id: table.stops.join('-'),
      stops: table.stops.slice(),
      destinationIsIntermediate: toIdx < table.stops.length - 1,
      ...(hasPassThroughOrigin ? { originIsPassThrough: true } : {}),
      departures
    });
  }
  return selected;
}

function flattenDepartures(routes) {
  const departures = [];
  let truncated = false;
  for (const route of routes) {
    for (const departure of route.departures) {
      if (departures.length >= MAX_TOTAL_DEPARTURES) {
        truncated = true;
        break;
      }
      departures.push({
        time: departure.time,
        minutes: departure.minutes,
        publicBus: departure.publicBus,
        ...(departure.passThrough ? { passThrough: true } : {}),
        ...(departure.note ? { note: departure.note } : {}),
        ...(departure.saturdayOnly ? { saturdayOnly: true } : {}),
        ...(departure.stopTimes ? { stopTimes: departure.stopTimes } : {}),
        route: route.stops.join(' → '),
        stops: route.stops.slice(),
        destinationIsIntermediate: route.destinationIsIntermediate
      });
    }
    if (truncated) break;
  }
  departures.sort((left, right) => left.minutes - right.minutes);
  return departures;
}

/**
 * createCampusTransit({ fetch, now })
 *
 * `fetch` and `now` are injectable for tests.  The returned `read` takes
 * `{ fromCampus, toCampus, date, scheduleType }`:
 *
 *   - `date` is a Shanghai calendar date in `YYYY-MM-DD` form.
 *   - campuses are `东区`/`西区`/`南区`/`北区` (the `*校区` spellings are
 *     accepted as aliases).
 *   - `scheduleType` is `workday`/`工作日` or `holiday`/`节假日`.  It is
 *     required for an exact timetable: the official page has no dated
 *     holiday calendar, so a weekday alone is not treated as proof.
 *
 * Without `scheduleType` the result is `state:'needs_schedule_type'` with
 * both `schedules.workday` and `schedules.holiday`; the top-level
 * `routes`/`departures` stay empty.  `weekdayHint` is explicitly marked
 * non-exact.  With `scheduleType`, only that page is read and the result is
 * `ok`, `empty`, `invalid`, `unavailable` or `out_of_coverage`.
 *
 * Every call makes at most one bounded public request per requested class and
 * origin and keeps that page for ten minutes.  If a later refresh fails, the
 * last good page is returned with `cached:true`, `stale:true` and an
 * explanation.  With no good page the result is `state:'unavailable'`; the
 * module does not invent an empty timetable for a failed read.
 */
export function createCampusTransit(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const fetchImpl = typeof opts.fetch === 'function' ? opts.fetch : globalThis.fetch;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const cache = createSnapshotCache(opts.dir && join(opts.dir, 'transit-cache.json'), {
    now: () => nowValue(now), limit: MAX_CACHE_ENTRIES, retryMs: FRESH_MS
  });
  const failures = new Map();

  async function fetchSchedule(url, dayType, parser = 'campus') {
    const html = await fetchText(url, {
      fetch: fetchImpl,
      allowHosts: SOURCE_HOSTS,
      timeoutMs: FETCH_TIMEOUT_MS,
      maxBytes: MAX_BYTES
    });
    if (parser === 'gaoxin') {
      const parsed = parseGaoxinPage(html);
      return {
        url,
        category: parsed.category,
        dayType,
        scheduleDate: parsed.scheduleDate,
        scheduleText: parsed.scheduleText,
        sections: parsed.sections,
        issues: parsed.issues,
        fetchedAt: nowValue(now)
      };
    }
    if (parser === 'taihu') {
      const parsed = parseTaihuPage(html);
      return {
        url,
        category: parsed.category,
        dayType,
        scheduleDate: parsed.scheduleDate,
        scheduleText: parsed.scheduleText,
        sections: parsed.sections,
        issues: parsed.issues,
        fetchedAt: nowValue(now)
      };
    }
    const parsed = parsePage(html, dayType);
    return {
      url,
      category: TRANSIT_SOURCE.category,
      dayType,
      scheduleDate: parsed.scheduleDate,
      scheduleText: parsed.scheduleText,
      routes: parsed.routes,
      issues: parsed.issues,
      fetchedAt: nowValue(now)
    };
  }

  async function load(url, dayType, key, parser, force) {
    const cached = cache.get(key)?.value;
    if (cached && force) {
      try {
        const entry = await cache.refresh(key, () => fetchSchedule(url, dayType, parser), { force: true });
        failures.delete(key);
        return { entry, cached: false, stale: false, error: null };
      } catch (error) {
        failures.set(key, error);
        return { entry: cached, cached: true, stale: true, error };
      }
    }
    if (cached) {
      if (cache.due(key, FRESH_MS)) {
        cache.refresh(key, () => fetchSchedule(url, dayType, parser)).then(() => failures.delete(key), error => failures.set(key, error));
      }
      return { entry: cached, cached: true, stale: nowValue(now) - cached.fetchedAt >= FRESH_MS, error: failures.get(key) ?? null };
    }
    // With no usable snapshot, report the actual upstream error to this caller.
    const entry = await cache.refresh(key, () => fetchSchedule(url, dayType, parser), { force: true });
    return { entry, cached: false, stale: false, error: null };
  }

  function dedupeGaoxinRoutes(routes) {
    const seenTrips = new Set();
    const cleaned = [];
    for (const route of routes) {
      const uniqueDepartures = [];
      for (const dep of route.departures ?? []) {
        const key = dep.stopTimes ? JSON.stringify(dep.stopTimes) : `${dep.time}|${dep.minutes}`;
        if (seenTrips.has(key)) continue;
        seenTrips.add(key);
        uniqueDepartures.push(dep);
      }
      if (uniqueDepartures.length > 0) {
        cleaned.push({ ...route, departures: uniqueDepartures });
      }
    }
    return cleaned;
  }

  function buildSchedule({
    entry,
    cached,
    stale,
    error,
    parsedDate,
    fromCampus,
    toCampus,
    effectiveFrom = fromCampus,
    strategyKind = 'campus',
    explicit,
    selectedOverride = null,
    transferNotice = null,
    extraWarnings = []
  }) {
    const { date, weekday, weekdayLabel, weekdayRuleDayType } = parsedDate;
    const basis = explicit ? 'explicit' : 'class';
    const warnings = [];
    for (const issue of entry.issues) {
      warnings.push({ code: 'partial_parse', message: issue });
    }
    for (const w of extraWarnings) {
      warnings.push(w);
    }
    if (stale) {
      warnings.push({
        code: 'stale_cache',
        message: error
          ? `无法刷新官方时刻表，显示 ${isoFromEpoch(entry.fetchedAt)} 读取的缓存：${errorText(error)}`
          : '正在后台校对官方时刻表，暂显示上次成功缓存'
      });
    }

    const base = {
      date,
      weekday,
      weekdayLabel,
      dayType: entry.dayType,
      weekdayRuleDayType,
      weekdayHint: {
        dayType: weekdayRuleDayType,
        basis: 'weekday-rule',
        exact: false
      },
      scheduleTypeBasis: basis,
      fromCampus,
      toCampus,
      source: sourceFromEntry(entry, basis),
      cached,
      stale,
      errorCode: error?.code ?? null,
      error: error ? errorText(error) : null,
      warnings,
      ...(transferNotice ? { transferNotice } : {})
    };

    if (date < entry.scheduleDate) {
      return result({
        ...base,
        state: 'out_of_coverage',
        reason: 'before_schedule_date',
        message: `官方时刻表自 ${entry.scheduleDate} 起执行，暂不涵盖更早的 ${date}`
      });
    }

    const selected = selectedOverride ?? selectRoutes(entry.routes, fromCampus, toCampus);
    if (selected.length === 0) {
      if (strategyKind === 'taihu' && entry.dayType === 'holiday') {
        return result({
          ...base,
          state: 'empty',
          reason: 'no_route',
          message: '太湖路园区周日时刻表暂未解析到东区发往太湖路园区的班次（官网周日表表头疑似有误，请点击下方链接核对原表）'
        });
      }
      const routes = entry.routes ?? [];
      const originRoutes = routes.filter((route) => route.stops[0] === effectiveFrom);
      const reason = originRoutes.length === 0 ? 'no_origin_service' : 'no_route';
      return result({
        ...base,
        state: 'empty',
        reason,
        message:
          reason === 'no_origin_service'
            ? `官方时刻表没有以「${effectiveFrom}」为始发站的班次，中途站发车时刻未公布`
            : `官方时刻表中没有从「${effectiveFrom}」到「${toCampus}」的班次`
      });
    }

    return result({
      ...base,
      state: 'ok',
      routes: selected,
      departures: flattenDepartures(selected)
    });
  }

  function resolvePairStrategy(fromCampus, toCampus) {
    if (fromCampus === TAIHU_LINE_STOP || toCampus === TAIHU_LINE_STOP) {
      const other = fromCampus === TAIHU_LINE_STOP ? toCampus : fromCampus;
      if (other === '东区') {
        return { kind: 'taihu', legs: [[fromCampus, toCampus]], transferNotice: null };
      }
      if (other === '中区') {
        return {
          kind: 'taihu',
          legs: [fromCampus === '中区' ? ['东区', TAIHU_LINE_STOP] : [TAIHU_LINE_STOP, '东区']],
          transferNotice: MIDDLE_CAMPUS_NOTE
        };
      }
      return {
        kind: 'taihu',
        legs: [fromCampus === TAIHU_LINE_STOP ? [TAIHU_LINE_STOP, '东区'] : ['东区', TAIHU_LINE_STOP]],
        transferNotice: `太湖路园区班车仅往返「东区」；前往/离开「${other}」需在「东区」换乘其他线路（下面列出东区↔太湖路园区时刻）。`
      };
    }

    if (GAOXIN_LINE_STOPS.has(fromCampus) || GAOXIN_LINE_STOPS.has(toCampus)) {
      if ((fromCampus === '东区' || fromCampus === '西区' || GAOXIN_LINE_STOPS.has(fromCampus))
        && (toCampus === '东区' || toCampus === '西区' || GAOXIN_LINE_STOPS.has(toCampus))) {
        return { kind: 'gaoxin', legs: [[fromCampus, toCampus]], transferNotice: null };
      }
      if (fromCampus === '中区' || toCampus === '中区') {
        const target = fromCampus === '中区' ? toCampus : fromCampus;
        const legs = fromCampus === '中区'
          ? [['东区', target], ['西区', target]]
          : [[target, '东区'], [target, '西区']];
        return { kind: 'gaoxin', legs, transferNotice: MIDDLE_CAMPUS_NOTE };
      }
      const other = GAOXIN_LINE_STOPS.has(fromCampus) ? toCampus : fromCampus;
      const target = GAOXIN_LINE_STOPS.has(fromCampus) ? fromCampus : toCampus;
      const legs = GAOXIN_LINE_STOPS.has(fromCampus)
        ? [[target, '西区'], [target, '东区']]
        : [['东区', target], ['西区', target]];
      return {
        kind: 'gaoxin',
        legs,
        transferNotice: `高新园区班车仅往返东区、西区、先研院与高新园区；「${other}」需经东区或西区换乘（下面列出东区/西区↔${target}班次）。`
      };
    }

    if (fromCampus === '中区' || toCampus === '中区') {
      const other = fromCampus === '中区' ? toCampus : fromCampus;
      if (other === '东区' || other === '西区' || other === '北区') {
        return { kind: 'adjacent_walk', transferNotice: MIDDLE_CAMPUS_NOTE };
      }
      const legs = fromCampus === '中区'
        ? [['东区', other], ['西区', other]]
        : [[other, '东区'], [other, '西区']];
      return { kind: 'campus_multi', legs, transferNotice: MIDDLE_CAMPUS_NOTE };
    }

    return { kind: 'campus', legs: [[fromCampus, toCampus]], transferNotice: null };
  }

  async function evaluateStrategy(strategy, dayType, parsedDate, fromCampus, toCampus, explicit, force) {
    const basis = explicit ? 'explicit' : 'class';
    if (strategy.kind === 'gaoxin') {
      const url = TRANSIT_SOURCE.gaoxinUrl;
      const key = `gaoxin`;
      let loaded;
      try {
        loaded = await load(url, dayType, key, 'gaoxin', force);
      } catch (error) {
        return result({
          state: 'unavailable',
          date: parsedDate.date,
          weekday: parsedDate.weekday,
          weekdayLabel: parsedDate.weekdayLabel,
          dayType,
          weekdayRuleDayType: parsedDate.weekdayRuleDayType,
          weekdayHint: { dayType: parsedDate.weekdayRuleDayType, basis: 'weekday-rule', exact: false },
          scheduleTypeBasis: basis,
          fromCampus,
          toCampus,
          source: emptySource(url, dayType, basis, '高新园区'),
          reason: 'source_unavailable',
          errorCode: error?.code ?? 'UNKNOWN',
          error: errorText(error),
          fault: classifyError(error, 'upstream'),
          message: '官方高新园区班车时刻表暂时不可用，且没有可用的上次成功缓存'
        });
      }
      const tables = loaded.entry.sections[dayType] || [];
      const rawSelected = [];
      for (const [legFrom, legTo] of strategy.legs) {
        rawSelected.push(...selectTableRoutes(tables, legFrom, legTo));
      }
      const selected = dedupeGaoxinRoutes(rawSelected);
      return buildSchedule({
        ...loaded,
        entry: { ...loaded.entry, dayType },
        parsedDate,
        fromCampus,
        toCampus,
        effectiveFrom: strategy.legs[0][0],
        strategyKind: 'gaoxin',
        explicit,
        selectedOverride: selected,
        transferNotice: strategy.transferNotice
      });
    }

    if (strategy.kind === 'taihu') {
      const url = TRANSIT_SOURCE.taihuUrl;
      const key = `taihu`;
      let loaded;
      try {
        loaded = await load(url, dayType, key, 'taihu', force);
      } catch (error) {
        return result({
          state: 'unavailable',
          date: parsedDate.date,
          weekday: parsedDate.weekday,
          weekdayLabel: parsedDate.weekdayLabel,
          dayType,
          weekdayRuleDayType: parsedDate.weekdayRuleDayType,
          weekdayHint: { dayType: parsedDate.weekdayRuleDayType, basis: 'weekday-rule', exact: false },
          scheduleTypeBasis: basis,
          fromCampus,
          toCampus,
          source: emptySource(url, dayType, basis, '太湖路园区'),
          reason: 'source_unavailable',
          errorCode: error?.code ?? 'UNKNOWN',
          error: errorText(error),
          message: '官方太湖路园区班车时刻表暂时不可用，且没有可用的上次成功缓存'
        });
      }
      const sectionKey = dayType === 'holiday' ? 'sunday' : 'mon_sat';
      const tables = loaded.entry.sections[sectionKey] || [];
      const selected = [];
      for (const [legFrom, legTo] of strategy.legs) {
        selected.push(...selectTableRoutes(tables, legFrom, legTo));
      }
      const extraWarnings = [{
        code: 'taihu_section_mapping',
        message: dayType === 'holiday'
          ? '太湖路园区官网按「周一至周六」与「周日」分表；节假日类返回周日表，若为周六请同时核对周一至周六表中的「仅周六」班次'
          : '太湖路园区官网按「周一至周六」与「周日」分表；工作日类返回「周一至周六」表（含标注「仅周六」班次）'
      }];
      return buildSchedule({
        ...loaded,
        entry: { ...loaded.entry, dayType },
        parsedDate,
        fromCampus,
        toCampus,
        effectiveFrom: strategy.legs[0][0],
        strategyKind: 'taihu',
        explicit,
        selectedOverride: selected,
        transferNotice: strategy.transferNotice,
        extraWarnings
      });
    }

    if (strategy.kind === 'campus_multi') {
      const legResults = await Promise.all(strategy.legs.map(async ([legFrom, legTo]) => {
        const url = sourceUrl(dayType, legFrom);
        const key = `${dayType}|${legFrom}`;
        try {
          const loaded = await load(url, dayType, key, 'campus', force);
          return buildSchedule({ ...loaded, parsedDate, fromCampus: legFrom, toCampus: legTo, explicit });
        } catch (error) {
          return result({
            state: 'unavailable',
            date: parsedDate.date,
            weekday: parsedDate.weekday,
            weekdayLabel: parsedDate.weekdayLabel,
            dayType,
            weekdayRuleDayType: parsedDate.weekdayRuleDayType,
            weekdayHint: { dayType: parsedDate.weekdayRuleDayType, basis: 'weekday-rule', exact: false },
            scheduleTypeBasis: basis,
            fromCampus: legFrom,
            toCampus: legTo,
            source: emptySource(url, dayType, basis),
            reason: 'source_unavailable',
            errorCode: error?.code ?? 'UNKNOWN',
            error: errorText(error),
            fault: classifyError(error, 'upstream')
          });
        }
      }));
      const okLegs = legResults.filter((r) => r.state === 'ok');
      if (okLegs.length === 0) {
        const first = legResults[0];
        return result({ ...first, fromCampus, toCampus, transferNotice: strategy.transferNotice });
      }
      const routes = okLegs.flatMap((r) => r.routes);
      return result({
        ...okLegs[0],
        fromCampus,
        toCampus,
        routes,
        departures: flattenDepartures(routes),
        transferNotice: strategy.transferNotice
      });
    }

    const [legFrom, legTo] = strategy.legs[0];
    const url = sourceUrl(dayType, legFrom);
    const key = `${dayType}|${legFrom}`;
    let loaded;
    try {
      loaded = await load(url, dayType, key, 'campus', force);
    } catch (error) {
      return result({
        state: 'unavailable',
        date: parsedDate.date,
        weekday: parsedDate.weekday,
        weekdayLabel: parsedDate.weekdayLabel,
        dayType,
        weekdayRuleDayType: parsedDate.weekdayRuleDayType,
        weekdayHint: { dayType: parsedDate.weekdayRuleDayType, basis: 'weekday-rule', exact: false },
        scheduleTypeBasis: basis,
        fromCampus,
        toCampus,
        source: emptySource(url, dayType, basis),
        reason: 'source_unavailable',
        errorCode: error?.code ?? 'UNKNOWN',
        error: errorText(error),
        fault: classifyError(error, 'upstream'),
        message: '官方班车时刻表暂时不可用，且没有可用的上次成功缓存'
      });
    }
    return buildSchedule({
      ...loaded,
      parsedDate,
      fromCampus: legFrom,
      toCampus: legTo,
      explicit
    });
  }

  // The most recent requested endpoints, kept in memory only: a hint for the
  // resident-campus inference that never outlives the process or leaves a trace.
  const usage = [];
  function recordUsage(from, to) {
    const zones = [from, to].map(normalizeCampus).map(zone => zone === '高新园区' || zone === '先研院' || zone === '太湖路园区' ? 'gaoxin' : zone ? 'main' : null);
    for (const zone of zones) {
      if (!zone) continue;
      const existing = usage.find(row => row.zone === zone);
      if (existing) usage.splice(usage.indexOf(existing), 1);
      usage.push({ zone, at: nowValue(now) });
    }
    if (usage.length > 8) usage.splice(0, usage.length - 8);
  }

  // Zones a signed-out reader may be associated with. Only endpoints asked for
  // in this process count, so a shuttle lookup never becomes a stored profile.
  function campusZones() {
    return [...new Set(usage.map(row => row.zone))];
  }

  async function read(query = {}) {
    const parsedDate = calendarDate(query?.date);
    if (!parsedDate) {
      return invalid('invalid_date', '日期必须是有效的 YYYY-MM-DD 公历日期');
    }
    recordUsage(query?.fromCampus, query?.toCampus);
    const day = calendarDayType(parsedDate);
    const requested = scheduleTypeFrom(query?.scheduleType ?? query?.dayType);
    const manual = requested != null && requested !== day.autoScheduleType;
    const out = await readDate(query, parsedDate, requested, day.autoScheduleType);
    return { ...out, ...day, ...(manual ? { dayBasis: 'manual_override', dayBadge: requested === 'holiday' ? '节假日' : '工作日' } : {}) };
  }

  async function readDate(query, parsedDate, requested, autoScheduleType) {
    const { date, weekday, weekdayLabel, weekdayRuleDayType } = parsedDate;
    const weekdayHint = {
      dayType: weekdayRuleDayType,
      basis: 'weekday-rule',
      exact: false
    };
    const fromCampus = normalizeCampus(query?.fromCampus);
    const toCampus = normalizeCampus(query?.toCampus);
    if (!fromCampus || !toCampus) {
      return invalid(
        'invalid_campus',
        '校区必须是东区、西区、南区、北区、中区、高新园区、先研院或太湖路园区',
        {
          date,
          weekday,
          weekdayLabel,
          weekdayRuleDayType,
          weekdayHint,
          fromCampus,
          toCampus
        }
      );
    }
    if (fromCampus === toCampus) {
      return invalid('same_campus', '起点和终点不能是同一校区', {
        date,
        weekday,
        weekdayLabel,
        weekdayRuleDayType,
        weekdayHint,
        fromCampus,
        toCampus
      });
    }
    const selected = requested ?? (query.autoResolve === true ? autoScheduleType : null);
    if (requested === undefined) {
      return invalid(
        'invalid_schedule_type',
        'scheduleType 必须是 workday/工作日 或 holiday/节假日',
        {
          date,
          weekday,
          weekdayLabel,
          weekdayRuleDayType,
          weekdayHint,
          fromCampus,
          toCampus
        }
      );
    }

    const strategy = resolvePairStrategy(fromCampus, toCampus);
    if (strategy.kind === 'adjacent_walk') {
      return result({
        state: 'empty',
        date,
        weekday,
        weekdayLabel,
        dayType: selected,
        weekdayRuleDayType,
        weekdayHint,
        scheduleTypeBasis: requested ? 'explicit' : selected ? 'class' : 'unspecified',
        fromCampus,
        toCampus,
        source: emptySource(TRANSIT_SOURCE.baseUrl, selected, requested ? 'explicit' : selected ? 'class' : 'unspecified'),
        reason: 'adjacent_campus_walk',
        transferNotice: strategy.transferNotice,
        message: '中校区与东区/西区/北区相邻，可步行经通道直达，无需校车。'
      });
    }

    if (selected) {
      return evaluateStrategy(strategy, selected, parsedDate, fromCampus, toCampus, Boolean(requested), query.force === true);
    }

    const dayTypes = ['workday', 'holiday'];
    const evaluated = await Promise.all(
      dayTypes.map(async (dayType) => ({
        dayType,
        out: await evaluateStrategy(strategy, dayType, parsedDate, fromCampus, toCampus, false, query.force === true)
      }))
    );

    const schedules = {};
    for (const item of evaluated) {
      schedules[item.dayType] = item.out;
    }

    const states = dayTypes.map((dayType) => schedules[dayType].state);
    const common = {
      date,
      weekday,
      weekdayLabel,
      weekdayRuleDayType,
      weekdayHint,
      scheduleTypeBasis: 'unspecified',
      fromCampus,
      toCampus,
      schedules,
      ...(strategy.transferNotice ? { transferNotice: strategy.transferNotice } : {})
    };

    if (states.every((state) => state === 'unavailable')) {
      const sample = schedules.holiday?.error ? schedules.holiday : schedules.workday;
      return result({
        ...common,
        state: 'unavailable',
        reason: 'source_unavailable',
        errorCode: sample?.errorCode ?? 'SOURCE_UNAVAILABLE',
        error: sample?.error ?? null,
        fault: sample?.fault ?? makeFault('upstream', 'transit_source_unavailable'),
        message: '官方工作日和节假日时刻表均不可用，且没有可用的上次成功缓存'
      });
    }

    if (states.every((state) => state === 'out_of_coverage')) {
      const dates = [
        ...new Set(
          dayTypes
            .map((dayType) => schedules[dayType].source?.scheduleDate)
            .filter(Boolean)
        )
      ];
      return result({
        ...common,
        state: 'out_of_coverage',
        reason: 'before_schedule_date',
        message: `官方时刻表自 ${dates.join(' / ') || '较晚日期'} 起执行，暂不涵盖更早的 ${date}`
      });
    }

    return result({
      ...common,
      state: 'needs_schedule_type',
      reason: 'schedule_type_required',
      message:
        '官方页面提供工作日与节假日两套时刻表，请传入 scheduleType（workday/工作日 或 holiday/节假日）选择其中一类；下方同时返回两类候选时刻',
      warnings: [
        {
          code: 'schedule_type_required',
          message: '工作日与节假日需结合法定节假日、调休和寒暑假安排选择，星期仅供参考'
        }
      ]
    });
  }

  return { read, campusZones };
}
