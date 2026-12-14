import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { build } from 'esbuild';

import { material } from '../src/material.mjs';
import {
  formatWeekRange,
  INTERESTS_STORAGE_KEY,
  isWeekendIso,
  mondayOf,
  readStoredInterests,
  safeExternalUrl,
  shIsoDate,
  writeStoredInterests
} from '../src/client/api.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

test('package.json declares dsh-client-ui-tool in dsh.client.inject', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const inject = pkg?.dsh?.client?.inject ?? [];
  assert.ok(inject.includes('@deepseek-ai/dsh-client-ui-layout'));
  assert.ok(inject.includes('@deepseek-ai/dsh-client-ui-sidebar'));
  assert.ok(inject.includes('@deepseek-ai/dsh-client-ui-tool'));
});

test('src/client files contain zero hardcoded hex/rgb/hsl colors and material.mjs scopes colors to tokens', () => {
  const clientDir = join(ROOT, 'src', 'client');
  const files = readdirSync(clientDir).filter((f) => f.endsWith('.mjs') || f.endsWith('.jsx'));
  assert.ok(files.length >= 7);
  for (const file of files) {
    const src = readFileSync(join(clientDir, file), 'utf8');
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(src), false, `${file} must not hardcode hex colors`);
    assert.equal(/\brgba?\s*\(/.test(src), false, `${file} must not hardcode rgb/rgba colors`);
    assert.equal(/\bhsla?\s*\(/.test(src), false, `${file} must not hardcode hsl/hsla colors`);
  }

  const resetMarker = material.indexOf('Reset & Utilities');
  assert.ok(resetMarker > 0);
  const componentCss = material.slice(resetMarker);
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(componentCss), false, 'component CSS must use --md-sys-color-* tokens');
  assert.equal(/\brgba?\s*\(/.test(componentCss), false, 'component CSS must not hardcode rgb/rgba');
  assert.ok(material.includes('dialog.uc-dialog:modal'), 'dialog modal scroll containment must exist');
  assert.ok(material.includes('overscroll-behavior: contain'), 'overscroll-behavior: contain must exist');
  assert.ok(material.includes('@starting-style'), 'top-layer @starting-style animation must exist');
  assert.ok(material.includes('transition-behavior: allow-discrete'), 'allow-discrete must exist');
});

test('dist/client.js bundles cleanly with react external only and registers all expected slots', () => {
  const bundle = readFileSync(join(ROOT, 'dist', 'client.js'), 'utf8');
  assert.equal(bundle.includes('react/jsx-runtime'), false, 'must not depend on react/jsx-runtime');
  assert.equal(bundle.includes('react/jsx-dev-runtime'), false, 'must not depend on react/jsx-dev-runtime');

  const requiredModules = new Set();
  const mockReact = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    Fragment: Symbol('Fragment'),
    Component: class Component { constructor(p) { this.props = p; } },
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useRef: (init) => ({ current: init }),
    useId: () => ':r0:'
  };

  let loadedModule = null;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(entry) {
          loadedModule = entry;
        }
      },
      addEventListener() {},
      removeEventListener() {}
    },
    document: {
      addEventListener() {},
      removeEventListener() {},
      head: null
    },
    URL,
    Element: class Element {},
    console
  };
  vm.runInNewContext(bundle, sandbox);
  assert.equal(loadedModule?.id, 'dsh-ustc-campus');

  const exports = loadedModule.factory((id) => {
    requiredModules.add(id);
    if (id === 'react') return mockReact;
    throw new Error(`Unexpected external require: ${id}`);
  });
  assert.deepEqual([...requiredModules], ['react']);
  assert.deepEqual(Array.from(exports.inject), ['slots', 'layout', 'sessions', 'uiWorkspace']);

  const registered = [];
  const effects = [];
  const ctx = {
    layout: { selectPanel() {} },
    effect(fn) {
      effects.push(fn);
    },
    slots: {
      inject(_slotName, factory) {
        factory();
      },
      register(meta, component) {
        registered.push({ meta, component });
      }
    }
  };
  exports.apply(ctx);

  const mainSlot = registered.find((r) => r.meta.name === 'main');
  assert.equal(mainSlot?.meta.key, 'ustc-campus');
  assert.equal(typeof mainSlot?.component, 'function');

  const sidebarSlot = registered.find((r) => r.meta.name === 'sidebar.panellist');
  assert.equal(sidebarSlot?.meta.id, 'ustc-campus');
  assert.equal(sidebarSlot?.meta.order, 25);
  assert.equal(sidebarSlot?.meta.label(), '校园');

  const toolViews = registered.filter((r) => r.meta.name === 'tool.call.toolview').map((r) => r.meta.key);
  const expectedTools = [
    'mcp__ustc_campus__calendar_edit',
    'mcp__ustc_campus__calendar_list',
    'campus_save_event',
    'mcp__ustc_campus__school_timetable',
    'mcp__ustc_campus__school_exams',
    'mcp__ustc_campus__campus_shuttle',
    'mcp__ustc_campus__campus_agenda',
    'campus_submit_library_booking',
    'campus_submit_hs_library',
    'campus_submit_youth_action'
  ];
  assert.deepEqual(toolViews, expectedTools);
});

test('navigation does not activate from a drag or its canceled release; independent Enter and Space still activate', async () => {
  const { outputFiles: [out] } = await build({ entryPoints: [join(ROOT, 'src/client/WorkbenchNav.jsx')],
    write: false, bundle: true, format: 'cjs', external: ['react'] });
  const mod = { exports: {} };
  const buttons = Array.from({ length: 3 }, (_, i) => ({
    getBoundingClientRect: () => ({ y: i * 50, height: 40 }), setPointerCapture() {}
  }));
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useRef: init => ({ current: init }), useId: () => 'hint', useLayoutEffect() {},
    useState: init => [init, () => {}]
  };
  vm.runInNewContext(`(function(module, require) {${out.text}})`, { document: {},
    getComputedStyle: () => ({ flexDirection: 'column' }) })(mod, () => react);
  const order = ['agenda', 'feed', 'services'];
  const selections = [], moves = [];
  const vnode = mod.exports.WorkbenchNav({ order, active: 'agenda',
    items: Object.fromEntries(order.map(id => [id, { label: id, icon() {} }])),
    onSelect: id => selections.push(id), onReorder: order => moves.push([...order]) });
  const list = vnode.children[2];
  list.props.ref.current = { children: buttons };
  const handlers = list.children[0][1].props;
  const event = { pointerId: 1, isPrimary: true, button: 0, clientY: 70, currentTarget: buttons[1] };
  const click = (detail, pointerId) => handlers.onClick({ detail, nativeEvent: { pointerId } });
  const start = () => {
    handlers.onPointerDown(event);
    handlers.onPointerMove({ ...event, clientY: 132 });
  };

  start();
  click(0, -1); // Enter while the pointer is still dragging.
  handlers.onPointerUp(event);
  click(1, 1);
  assert.deepEqual(moves, [['agenda', 'services', 'feed']]);
  assert.deepEqual(selections, []);
  click(0, -1); // A fresh Enter after release is deliberate activation.

  start();
  handlers.onKeyDown({ key: 'Escape', preventDefault() {} });
  handlers.onPointerUp(event);
  click(1, 1);
  assert.deepEqual(moves, [['agenda', 'services', 'feed']]);
  assert.deepEqual(selections, ['feed']);
  click(0, -1); // Space after cancellation still activates.
  handlers.onPointerDown(event);
  handlers.onPointerUp(event);
  click(1, 1);
  assert.deepEqual(selections, ['feed', 'feed', 'feed']);
});

test('parseToolCallProps defensively handles preparing, start, MCP content arrays, and malformed JSON', async () => {
  const { outputFiles: [out] } = await build({
    entryPoints: [join(ROOT, 'src', 'client', 'ToolCards.jsx')],
    write: false,
    bundle: true,
    platform: 'browser',
    format: 'cjs',
    target: 'chrome130',
    external: ['react'],
    jsx: 'transform',
    jsxFactory: 'React.createElement',
    jsxFragment: 'React.Fragment'
  });

  const mod = { exports: {} };
  const mockReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: Symbol('Fragment'),
    Component: class Component {}
  };
  vm.runInNewContext(
    `(function(module, exports, require){${out.text}})`,
    { URL, console }
  )(mod, mod.exports, () => mockReact);

  const { parseToolCallProps } = mod.exports;

  const prep = parseToolCallProps({
    callId: 'c1',
    toolName: 'mcp__ustc_campus__campus_shuttle',
    phase: 'preparing',
    block: { args: '{"fromCampus":"东区"}' }
  });
  assert.equal(prep.phase, 'preparing');
  assert.deepEqual({ ...prep.args }, { fromCampus: '东区' });
  assert.equal(prep.data, null);

  const mcpRes = parseToolCallProps({
    callId: 'c2',
    toolName: 'mcp__ustc_campus__school_timetable',
    phase: 'result',
    block: {
      content: [{ type: 'text', text: JSON.stringify({ state: 'ok', entries: [{ title: '数学分析', date: '2026-12-04' }] }) }]
    }
  });
  assert.equal(mcpRes.data?.state, 'ok');
  assert.equal(mcpRes.data?.entries?.length, 1);

  const badJson = parseToolCallProps({
    callId: 'c3',
    toolName: 'campus_submit_library_booking',
    phase: 'result',
    block: { result: '{broken json' }
  });
  assert.equal(badJson.data, null);
  assert.equal(badJson.rawText, '{broken json');
  assert.equal(badJson.isError, false);

  const errRes = parseToolCallProps({
    callId: 'c4',
    toolName: 'campus_submit_youth_action',
    phase: 'result',
    block: { isError: true, content: [{ type: 'text', text: '网络超时' }] }
  });
  assert.equal(errRes.isError, true);
  assert.equal(errRes.errorText, '网络超时');
});

test('date & url helpers format Asia/Shanghai dates and sanitize external URLs', () => {
  assert.equal(shIsoDate(Date.UTC(2026, 11, 4, 17, 30)), '2026-12-05'); // +8h crosses midnight
  assert.equal(mondayOf('2026-12-04'), Date.parse('2026-11-30T00:00:00Z'));
  assert.equal(isWeekendIso('2026-12-05'), true);
  assert.equal(isWeekendIso('2026-12-04'), false);
  assert.equal(formatWeekRange(Date.parse('2026-11-30T00:00:00Z')), '2026 年 11 月 30 日 – 12 月 6 日');
  assert.equal(safeExternalUrl('https://jw.ustc.edu.cn/for-std/course-table'), 'https://jw.ustc.edu.cn/for-std/course-table');
  assert.equal(safeExternalUrl('javascript:alert(1)'), null);
  assert.equal(safeExternalUrl('https://user:pass@example.com/'), null);

  const mem = new Map();
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); }
  };
  try {
    mem.set(INTERESTS_STORAGE_KEY, 'Linux，人工智能、物理');
    assert.deepEqual(readStoredInterests(), ['Linux', '人工智能', '物理']);
    writeStoredInterests(['大模型', ' 量子 ']);
    assert.equal(mem.get(INTERESTS_STORAGE_KEY), JSON.stringify(['大模型', '量子']));
    assert.deepEqual(readStoredInterests(), ['大模型', '量子']);
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }
});

function createHookRunner() {
  let hooks = {};
  let cursor = 0;
  let effects = [];
  const react = {
    Fragment: 'Fragment',
    Component: class Component { constructor(p) { this.props = p; } },
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    jsx: (type, props) => ({ type, props: props ?? {}, children: [].concat(props?.children ?? []) }),
    jsxs: (type, props) => ({ type, props: props ?? {}, children: [].concat(props?.children ?? []) }),
    useState: (init) => {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = { value: typeof init === 'function' ? init() : init };
      const cell = hooks[i];
      return [cell.value, (next) => { cell.value = typeof next === 'function' ? next(cell.value) : next; }];
    },
    useEffect: (fn) => { effects.push(fn); return () => {}; },
    useLayoutEffect: (fn) => { effects.push(fn); return () => {}; },
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useRef: (init) => {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = { current: init };
      return hooks[i];
    },
    useId: () => 'id'
  };
  const find = (node, predicate, found = []) => {
    if (Array.isArray(node)) { node.forEach((c) => find(c, predicate, found)); return found; }
    if (!node || typeof node !== 'object') return found;
    if (predicate(node)) found.push(node);
    find(node.children, predicate, found);
    find(node.props?.footer, predicate, found);
    find(node.props?.action, predicate, found);
    find(node.props?.badge, predicate, found);
    return found;
  };
  const textOf = (node) => {
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(textOf).join('');
    if (!node || typeof node !== 'object') return '';
    return [
      textOf(node.children),
      textOf(node.props?.footer),
      textOf(node.props?.action),
      textOf(node.props?.badge),
      typeof node.props?.content === 'string' ? node.props.content : ''
    ].join('');
  };
  return {
    react,
    mount: (Comp, props) => { hooks = {}; cursor = 0; effects = []; return Comp(props); },
    render: (Comp, props) => { cursor = 0; effects = []; return Comp(props); },
    flushEffects: async () => {
      const queue = effects.splice(0);
      for (const fn of queue) await fn();
    },
    find,
    textOf,
    settle: () => new Promise((resolve) => setTimeout(resolve, 0))
  };
}

async function bundleClientModule(entryRel, extraExport = '') {
  const full = join(ROOT, entryRel);
  const contents = extraExport ? `${readFileSync(full, 'utf8')}\n${extraExport}` : readFileSync(full, 'utf8');
  const { outputFiles: [out] } = await build({
    stdin: { contents, loader: 'jsx', resolveDir: dirname(full) },
    loader: { '.png': 'dataurl' },
    write: false,
    bundle: true,
    format: 'cjs',
    external: ['react'],
    jsx: 'automatic',
    logLevel: 'silent'
  });
  return out.text;
}

function runBundled(code, react, globals = {}) {
  const mod = { exports: {} };
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    AbortController,
    AbortSignal,
    URL,
    Element: class Element {},
    window: globals.window ?? {},
    document: globals.document ?? {},
    ...globals
  };
  vm.runInNewContext(`(function(module, exports, require) {${code}})`, sandbox)(
    mod,
    mod.exports,
    (id) => {
      if (id === 'react' || id === 'react/jsx-runtime') return react;
      throw new Error(`Unexpected require: ${id}`);
    }
  );
  return mod.exports;
}

test('material.mjs overrides MD3 primary tokens across all 8 palettes and removes dead classes', () => {
  for (const id of ['cobalt', 'paper', 'celadon', 'forest', 'matcha', 'clay', 'ink', 'slate']) {
    const start = material.indexOf(`[data-uc-palette="${id}"]`);
    assert.ok(start >= 0, `palette ${id} rule must exist`);
    const slice = material.slice(start, start + 1400);
    assert.ok(slice.includes('--md-sys-color-primary:'), `${id} must override --md-sys-color-primary`);
    assert.ok(slice.includes('--md-sys-color-primary-container:'), `${id} must override --md-sys-color-primary-container`);
    assert.ok(slice.includes('--md-sys-color-secondary-container:'), `${id} must override --md-sys-color-secondary-container`);
  }
  assert.ok(material.includes('.uc-snackbar-host[popover]'), 'snackbar popover top-layer styles must exist');
  assert.ok(material.includes('::-webkit-search-cancel-button'), 'native search cancel button must be hidden');
  assert.ok(material.includes('overflow-y: auto'), 'nav rail must allow vertical scroll');
  assert.ok(material.includes('data-stacked="true"'), 'stacked modal dialogs must suppress double backdrop');
  for (const dead of ['.uc-btn--danger-tonal', '.uc-icon-btn--filled', '.uc-surface-card--elevated', '.uc-divider']) {
    assert.equal(material.includes(dead), false, `dead CSS class ${dead} must be removed`);
  }
});

test('SafeMarkdown renders structured markdown without dangerouslySetInnerHTML and blocks unsafe URLs', async () => {
  const src = readFileSync(join(ROOT, 'src/client/SafeMarkdown.jsx'), 'utf8');
  assert.equal(src.includes('dangerouslySetInnerHTML'), false, 'SafeMarkdown must not use dangerouslySetInnerHTML');

  const runner = createHookRunner();
  const code = await bundleClientModule('src/client/SafeMarkdown.jsx');
  const { SafeMarkdown } = runBundled(code, runner.react);
  const tree = SafeMarkdown({
    content: [
      '# 一级标题',
      '',
      '普通 **加粗** 与 *斜体* 和 `code` 以及 <script>alert(1)</script>',
      '',
      '- [安全链接](https://jw.ustc.edu.cn/)',
      '- [危险链接](javascript:alert(1))',
      '',
      '> 引用段落',
      '',
      '| 列A | 列B |',
      '| --- | --- |',
      '| 1 | 2 |'
    ].join('\n')
  });

  const scripts = runner.find(tree, (n) => n.type === 'script');
  assert.equal(scripts.length, 0);
  const links = runner.find(tree, (n) => n.type === 'a');
  assert.equal(links.length, 1);
  assert.equal(links[0].props.href, 'https://jw.ustc.edu.cn/');
  const tables = runner.find(tree, (n) => n.type === 'table');
  assert.equal(tables.length, 1);
  assert.ok(runner.textOf(tree).includes('<script>alert(1)</script>'), 'raw HTML must render as escaped text');
});

test('NotifAiDetailDialog handles cached content, on-demand fetch, and upstreamMissing without content', async () => {
  const runner = createHookRunner();
  const code = await bundleClientModule('src/client/NotifAiDetailDialog.jsx');
  const calls = [];
  const fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        value: {
          item: {
            id: body.data.id,
            title: '选课通知',
            source: '教务处',
            contentLoaded: true,
            cleanContent: '## 正文\n请按时选课。',
            attachments: [{ name: '附件.pdf', url: 'https://www.teach.ustc.edu.cn/a.pdf' }]
          },
          fromCache: false,
          upstreamError: null
        }
      })
    };
  };
  const { NotifAiDetailDialog } = runBundled(code, runner.react, { fetch });

  // 1. On-demand fetch when contentLoaded === false
  let tree = runner.mount(NotifAiDetailDialog, {
    open: true,
    notice: { id: 'n1', title: '选课通知', source: '教务处', contentLoaded: false, upstreamMissing: false },
    onClose() {}
  });
  await runner.flushEffects();
  await runner.settle();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, 'notifai-detail');
  tree = runner.render(NotifAiDetailDialog, {
    open: true,
    notice: { id: 'n1', title: '选课通知', source: '教务处', contentLoaded: false, upstreamMissing: false },
    onClose() {}
  });
  assert.ok(runner.textOf(tree).includes('请按时选课。'));
  assert.ok(runner.textOf(tree).includes('附件.pdf'));

  // 1b. Updating bookmark prop on same notice preserves loaded cleanContent without refetching
  tree = runner.render(NotifAiDetailDialog, {
    open: true,
    notice: { id: 'n1', title: '选课通知', source: '教务处', contentLoaded: false, bookmarked: true, upstreamMissing: false },
    onClose() {}
  });
  await runner.flushEffects();
  tree = runner.render(NotifAiDetailDialog, {
    open: true,
    notice: { id: 'n1', title: '选课通知', source: '教务处', contentLoaded: false, bookmarked: true, upstreamMissing: false },
    onClose() {}
  });
  assert.equal(calls.length, 1);
  assert.ok(runner.textOf(tree).includes('请按时选课。'));
  assert.ok(runner.textOf(tree).includes('已收藏'));

  const cached = { open:true, notice:{ id:'cached', title:'选课通知', contentLoaded:true, upstreamMissing:true }, onClose(){} };
  runner.mount(NotifAiDetailDialog, cached);
  await runner.flushEffects();
  await runner.settle();
  assert.ok(runner.textOf(runner.render(NotifAiDetailDialog, cached)).includes('请按时选课。'));
  assert.deepEqual(calls.at(-1).data, {id:'cached'});

  // 2. upstreamMissing && !contentLoaded
  calls.length = 0;
  tree = runner.mount(NotifAiDetailDialog, {
    open: true,
    notice: { id: 'n2', title: '已下线通知', source: '教务处', contentLoaded: false, upstreamMissing: true },
    onClose() {}
  });
  await runner.flushEffects();
  assert.equal(calls.length, 0);
  assert.ok(runner.textOf(tree).includes('原通知已从上游下线，本机未缓存正文'));
});

test('NotifAiView patches bookmarks preserving score/reason, sends open feedback, distinguishes offline empty state, and omits empty contentType', async () => {
  const runner = createHookRunner();
  const code = await bundleClientModule('src/client/NotifAiView.jsx');
  const calls = [];
  const sampleItem = {
    id: 'n100',
    title: '2026 秋季选课指南',
    sourceId: 'teach',
    source: '教务处',
    sourceGroup: '校级部门',
    categories: ['course_selection'],
    contentType: 'notice',
    publishDate: '2026-12-07',
    deadline: '2026-12-20',
    aiSummary: '选课即将开始',
    targetAudience: '全体本科生',
    originUrl: 'https://www.teach.ustc.edu.cn/100',
    attachments: [],
    contentLoaded: false,
    bookmarked: false,
    todoItemId: null,
    upstreamMissing: false,
    expired: false,
    score: 0.92,
    reason: '匹配本科选课 · 近期截止'
  };
  let mockMode = 'normal';
  const fetch = async (_url, init) => {
    const { op, data } = JSON.parse(init.body);
    calls.push({ op, data });
    if (op === 'notifai-list') {
      if (mockMode === 'empty_error') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            value: {
              items: [],
              total: 0,
              page: 1,
              pageSize: 20,
              totalPages: 0,
              hasMore: false,
              sources: [],
              categories: [],
              sync: { state: 'error', lastSyncAt: null, cachedCount: 0, bookmarkedCount: 0, upcomingDeadlines7d: 0, retentionDays: 180, upstreamError: '连接超时' }
            }
          })
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          value: {
            items: [sampleItem],
            total: 1,
            page: 1,
            pageSize: 20,
            totalPages: 1,
            hasMore: false,
            sources: [{ id: 'teach', name: '教务处', group: '校级部门', count: 1 }],
            categories: [{ key: 'course_selection', name: '选课', count: 1 }],
            sync: { state: 'ok', lastSyncAt: Date.now(), cachedCount: 1, bookmarkedCount: 0, upcomingDeadlines7d: 1, retentionDays: 180, upstreamError: null }
          }
        })
      };
    }
    if (op === 'notifai-sync') {
      if (mockMode === 'empty_error') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            value: {
              sync: { state: 'error', lastSyncAt: null, cachedCount: 0, bookmarkedCount: 0, upstreamError: '连接超时' },
              syncedNew: 0,
              pruned: 0
            }
          })
        };
      }
      return { ok: true, status: 200, json: async () => ({ value: { sync: { state: 'ok', lastSyncAt: Date.now(), cachedCount: 1, bookmarkedCount: 0 }, syncedNew: 0, pruned: 0 } }) };
    }
    if (op === 'notifai-bookmark') {
      return { ok: true, status: 200, json: async () => ({ value: { id: data.id, bookmarked: true, bookmarkedCount: 1, item: { ...sampleItem, bookmarked: true } } }) };
    }
    return { ok: true, status: 200, json: async () => ({ value: { ok: true } }) };
  };
  const { NotifAiView } = runBundled(code, runner.react, { fetch });
  const baseProps = { active: true, accountVersion: 0, onShowSnackbar() {} };

  let tree = runner.mount(NotifAiView, baseProps);
  await runner.flushEffects();
  await runner.settle();
  const listCall = calls.find((c) => c.op === 'notifai-list');
  assert.equal(Object.hasOwn(listCall.data, 'contentType'), false, 'unselected contentType must be omitted');

  tree = runner.render(NotifAiView, baseProps);
  assert.ok(runner.textOf(tree).includes('匹配本科选课 · 近期截止'));
  assert.equal(runner.textOf(tree).includes('1 / 0'), false, 'must never render 1 / 0 pagination');

  // Open detail fires open feedback
  const readBtn = runner.find(tree, (n) => n.props?.onClick && runner.textOf(n) === '阅读正文')[0];
  readBtn.props.onClick();
  await runner.settle();
  assert.ok(calls.some((c) => c.op === 'notifai-feedback' && c.data.action === 'open' && c.data.id === 'n100'));

  // Bookmark patches bookmarked without losing score/reason
  const bmBtn = runner.find(tree, (n) => n.props?.onClick && runner.textOf(n) === '收藏')[0];
  bmBtn.props.onClick();
  await runner.settle();
  tree = runner.render(NotifAiView, baseProps);
  assert.ok(runner.textOf(tree).includes('匹配本科选课 · 近期截止'), 'reason must be preserved after bookmark patch');
  assert.ok(runner.textOf(tree).includes('已收藏'));

  // Cold-start error (cachedCount === 0)
  mockMode = 'empty_error';
  tree = runner.mount(NotifAiView, baseProps);
  await runner.flushEffects();
  await runner.settle();
  tree = runner.render(NotifAiView, baseProps);
  assert.ok(runner.textOf(tree).includes('暂时无法连接 NotifAI，请检查网络后重试'));
  assert.equal(runner.textOf(tree).includes('暂用本机缓存'), false);
});

test('资讯首屏渲染，自定义订阅只对运行故障提供报告入口', async () => {
  const pageRunner = createHookRunner();
  const dialogRunner = createHookRunner();
  const reports = [];
  let status = 200;
  const fetch = async () => ({ ok: status === 200, status, json: async () => status === 200
    ? { value: [] }
    : { error: status === 400 ? '订阅地址无效' : '无法读取订阅',
      ...(status === 500 ? { fault: { category: 'storage', reportable: true } } : {}) } });
  const code = await bundleClientModule('src/client/FeedView.jsx');
  const { FeedView } = runBundled(code, pageRunner.react, { fetch });
  const pageProps = { active: true, accountVersion: 0, onReportFault: (tool, fault) => reports.push([tool, fault.category]) };
  const page = pageRunner.mount(FeedView, pageProps);
  const findDialog = tree => pageRunner.find(tree, node => node.type?.name === 'CustomFeedsDialog')[0];
  const closed = findDialog(page);
  const { FeedView: DialogParent } = runBundled(code, dialogRunner.react, { fetch });
  const Dialog = findDialog(dialogRunner.mount(DialogParent, pageProps)).type;
  assert.match(dialogRunner.textOf(dialogRunner.mount(Dialog, closed.props)), /已订阅源/);
  pageRunner.find(page, node => node.props?.onClick && pageRunner.textOf(node) === '自定义订阅')[0].props.onClick();
  const openProps = findDialog(pageRunner.render(FeedView, pageProps)).props;

  const buttonRunner = createHookRunner();
  for (const nextStatus of [400, 500, 200]) {
    status = nextStatus;
    assert.equal(openProps.open, true);
    dialogRunner.mount(Dialog, openProps);
    await dialogRunner.flushEffects();
    await dialogRunner.settle();
    const tree = dialogRunner.render(Dialog, openProps);
    const marker = dialogRunner.find(tree, node => node.type?.name === 'FaultReportButton')[0];
    const button = marker && buttonRunner.mount(marker.type, marker.props);
    if (nextStatus === 500) {
      assert.match(dialogRunner.textOf(tree), /无法读取订阅/);
      assert.equal(buttonRunner.textOf(button), '报告问题');
      button.props.onClick();
    } else {
      assert.equal(button == null, true);
      if (nextStatus === 400) assert.match(dialogRunner.textOf(tree), /订阅地址无效/);
    }
  }
  assert.deepEqual(reports, [['desktop_feed', 'storage']]);
});

test('FeedProfileDialog displays read-only auto campus identity without manual selectors, toggles focusStages, shows Chinese sourceLabels, and requires confirmation before reset', async () => {
  const runner = createHookRunner();
  const code = await bundleClientModule('src/client/FeedView.jsx', 'export { FeedProfileDialog };');
  const calls = [];
  let autoEnabled = true;
  const fetch = async (_url, init) => {
    const { op, data } = JSON.parse(init.body);
    calls.push({ op, data });
    if (op === 'feed-profile-identity' && typeof data.autoEnabled === 'boolean') autoEnabled = data.autoEnabled;
    if (op === 'feed-feedback' && data.action === 'reset' && data.confirm === true) autoEnabled = false;
    const profile = {
      pinnedInterests: [],
      mutedSources: ['notifai:teach'],
      sourceLabels: { 'notifai:teach': 'NotifAI · 教务处' },
      identity: {
        autoEnabled,
        youthGapBoostEnabled: true,
        auto: autoEnabled ? { degreeLevel: 'undergrad', gradeYear: 2024, colleges: ['少年班学院'], major: null, hasMinor: false, campusZones: ['gaoxin'], focusStages: [], youthGapModules: ['美育'] } : null,
        manual: { degreeLevel: null, gradeYear: null, colleges: [], major: null, hasMinor: false, campusZones: [], focusStages: [] },
        effective: { degreeLevel: 'undergrad', gradeYear: 2024, colleges: ['少年班学院'], major: null, hasMinor: false, campusZones: ['gaoxin'], focusStages: [], youthGapModules: ['美育'] },
        autoSources: ['教务学籍信息']
      }
    };
    return { ok: true, status: 200, json: async () => ({ value: op === 'feed-profile' ? profile : { profile } }) };
  };
  const { FeedProfileDialog } = runBundled(code, runner.react, { fetch });
  const base = { open: true, localInterests: [], onClose() {}, onProfileChanged() {}, onShowSnackbar() {} };

  let tree = runner.mount(FeedProfileDialog, base);
  await runner.flushEffects();
  await runner.settle();
  tree = runner.render(FeedProfileDialog, base);
  const renderedText = runner.textOf(tree);
  assert.ok(renderedText.includes('NotifAI · 教务处'), 'muted source must show Chinese label');
  assert.equal(renderedText.includes('notifai:teach'), false, 'raw notifai:teach slug must not be exposed');
  assert.ok(renderedText.includes('本科生'), 'read-only degreeLevel must render');
  assert.ok(renderedText.includes('2024 级'), 'read-only gradeYear must render');
  assert.ok(renderedText.includes('少年班学院'), 'read-only college must render');
  assert.ok(renderedText.includes('高新园区'), 'read-only campus zone must render');
  assert.equal(runner.find(tree, (n) => n.type === 'select').length, 0, 'no manual select inputs for campus identity');
  assert.equal(runner.find(tree, (n) => n.props?.onClick && runner.textOf(n) === '高新园区').length, 0, 'no manual campus zone toggle button');
  assert.equal(runner.find(tree, (n) => runner.textOf(n) === '恢复自动识别').length, 0);

  // Focus stage click sends strict manual payload with focusStages only
  const stageChip = runner.find(tree, (n) => n.props?.onClick && runner.textOf(n) === '科研与竞赛')[0];
  stageChip.props.onClick();
  await runner.settle();
  const idCall = calls.find((c) => c.op === 'feed-profile-identity');
  assert.deepEqual(idCall.data.manual, { focusStages: ['research_competition'] });
  assert.equal(Object.hasOwn(idCall.data.manual, 'youthGapModules'), false);
  assert.equal(Object.hasOwn(idCall.data.manual, 'campusZones'), false);

  // Reset confirmation flow
  runner.find(tree, (n) => n.props?.onClick && runner.textOf(n) === '清除画像')[0].props.onClick();
  assert.equal(calls.filter((c) => c.op === 'feed-feedback').length, 0, 'opening confirmation sends no RPC');
  tree = runner.render(FeedProfileDialog, base);
  runner.find(tree, (n) => n.props?.onClick && runner.textOf(n) === '取消')[0].props.onClick();
  assert.equal(calls.filter((c) => c.op === 'feed-feedback').length, 0, 'cancel sends no RPC');

  runner.find(tree, (n) => n.props?.onClick && runner.textOf(n) === '清除画像')[0].props.onClick();
  tree = runner.render(FeedProfileDialog, base);
  runner.find(tree, (n) => n.props?.onClick && runner.textOf(n) === '清除')[0].props.onClick();
  await runner.settle();
  assert.deepEqual(calls.filter((c) => c.op === 'feed-feedback'), [{ op: 'feed-feedback', data: { action: 'reset', confirm: true } }]);

  tree = runner.render(FeedProfileDialog, base);
  assert.equal(runner.find(tree, (n) => runner.textOf(n) === '恢复自动识别').length, 1);
  runner.find(tree, (n) => n.props?.onClick && runner.textOf(n) === '恢复自动识别')[0].props.onClick();
  await runner.settle();
  assert.deepEqual(calls.at(-1), { op: 'feed-profile-identity', data: { autoEnabled: true } });
});

test('PluginInfoDrawer handles silent check badge, replacing disconnect polling, updated_hot reload, and fallback_manual', async () => {
  const runner = createHookRunner();
  const code = await bundleClientModule('src/client/PluginInfoDrawer.jsx');
  let reloaded = 0;
  let infoPolls = 0;
  const calls = [];
  const fetch = async (_url, init) => {
    const { op, data } = JSON.parse(init.body);
    calls.push({ op, data });
    if (op === 'plugin-info') {
      infoPolls++;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          value: {
            name: 'dsh-ustc-campus',
            version: infoPolls >= 2 ? '0.3.9' : '0.3.8',
            repositoryUrl: 'https://github.com/TwinJades/dsh-ustc-campus',
            releasesUrl: 'https://github.com/TwinJades/dsh-ustc-campus/releases',
            canSelfUpdate: true,
            updateJob: infoPolls >= 2 ? { state: 'updated_hot', toVersion: '0.3.9' } : null
          }
        })
      };
    }
    if (op === 'plugin-check-update') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          value: {
            currentVersion: '0.3.8',
            latestVersion: '0.3.9',
            hasUpdate: true,
            tgzAvailable: true,
            releaseUrl: 'https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.3.9'
          }
        })
      };
    }
    if (op === 'plugin-apply-update') {
      const err = new TypeError('Failed to fetch');
      throw err;
    }
    return { ok: true, status: 200, json: async () => ({ value: {} }) };
  };

  let scheduledReload = null;
  const customSetTimeout = (fn, ms) => {
    if (ms === 1000) {
      scheduledReload = fn;
      return 1;
    }
    return setTimeout(fn, 0);
  };

  const { PluginInfoDrawer } = runBundled(code, runner.react, {
    fetch,
    setTimeout: customSetTimeout,
    window: {
      location: { reload: () => { reloaded++; } },
      addEventListener() {},
      removeEventListener() {}
    }
  });

  let tree = runner.mount(PluginInfoDrawer, { onShowSnackbar() {} });
  await runner.flushEffects();
  await runner.settle();
  assert.ok(calls.some((c) => c.op === 'plugin-info' && Object.keys(c.data).length === 0), 'plugin-info must pass empty {}');
  assert.ok(calls.some((c) => c.op === 'plugin-check-update' && c.data.force === false));

  tree = runner.render(PluginInfoDrawer, { onShowSnackbar() {} });
  assert.equal(runner.find(tree, (n) => n.props?.className === 'uc-icon-badge-dot').length, 1, 'update badge dot must show');

  const applyBtn = runner.find(tree, (n) => n.props?.onClick && runner.textOf(n) === '立即更新')[0];
  await applyBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(infoPolls >= 2, 'disconnect during apply must poll plugin-info until updated_hot');
  scheduledReload?.();
  assert.equal(reloaded, 1, 'updated_hot must trigger window.location.reload()');
});

test('PluginInfoDrawer renders restart_required, fallback_manual copy path, and tgzAvailable false', async () => {
  const runner = createHookRunner();
  const code = await bundleClientModule('src/client/PluginInfoDrawer.jsx');
  let mode = 'restart_required';
  const copied = [];
  const fetch = async (_url, init) => {
    const { op } = JSON.parse(init.body);
    if (op === 'plugin-info') {
      return { ok: true, status: 200, json: async () => ({ value: { name: 'dsh-ustc-campus', version: '0.3.8', repositoryUrl: 'https://github.com/TwinJades/dsh-ustc-campus', releasesUrl: 'https://github.com/TwinJades/dsh-ustc-campus/releases', canSelfUpdate: true } }) };
    }
    if (op === 'plugin-check-update') {
      return { ok: true, status: 200, json: async () => ({ value: { currentVersion: '0.3.8', latestVersion: '0.3.9', hasUpdate: true, tgzAvailable: mode !== 'no_tgz', releaseUrl: 'https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.3.9' } }) };
    }
    if (op === 'plugin-apply-update') {
      if (mode === 'restart_required') {
        return { ok: true, status: 200, json: async () => ({ value: { state: 'restart_required', toVersion: '0.3.9', restartRequired: true, message: '请重启' } }) };
      }
      return { ok: true, status: 200, json: async () => ({ value: { state: 'fallback_manual', toVersion: '0.3.9', localTgzPath: 'C:\\tmp\\dsh-ustc-campus-0.3.9.tgz', message: '请手动安装' } }) };
    }
    return { ok: true, status: 200, json: async () => ({ value: {} }) };
  };
  const { PluginInfoDrawer } = runBundled(code, runner.react, {
    fetch,
    navigator: { clipboard: { writeText: async (text) => { copied.push(text); } } }
  });

  // 1. restart_required
  let tree = runner.mount(PluginInfoDrawer, { onShowSnackbar() {} });
  await runner.flushEffects();
  await runner.settle();
  tree = runner.render(PluginInfoDrawer, { onShowSnackbar() {} });
  runner.find(tree, (n) => n.props?.onClick && runner.textOf(n) === '立即更新')[0].props.onClick();
  await runner.settle();
  tree = runner.render(PluginInfoDrawer, { onShowSnackbar() {} });
  assert.ok(runner.textOf(tree).includes('新版 v0.3.9 已自动安装完成，重启 DSH 后生效'));

  // 2. fallback_manual with copy path
  mode = 'fallback_manual';
  tree = runner.mount(PluginInfoDrawer, { onShowSnackbar() {} });
  await runner.flushEffects();
  await runner.settle();
  tree = runner.render(PluginInfoDrawer, { onShowSnackbar() {} });
  runner.find(tree, (n) => n.props?.onClick && runner.textOf(n) === '立即更新')[0].props.onClick();
  await runner.settle();
  tree = runner.render(PluginInfoDrawer, { onShowSnackbar() {} });
  assert.ok(runner.textOf(tree).includes('C:\\tmp\\dsh-ustc-campus-0.3.9.tgz'));
  await runner.find(tree, (n) => n.props?.onClick && runner.textOf(n) === '一键复制路径')[0].props.onClick();
  assert.deepEqual(copied, ['C:\\tmp\\dsh-ustc-campus-0.3.9.tgz']);

  // 3. tgzAvailable === false hides apply button and warns
  mode = 'no_tgz';
  tree = runner.mount(PluginInfoDrawer, { onShowSnackbar() {} });
  await runner.flushEffects();
  await runner.settle();
  tree = runner.render(PluginInfoDrawer, { onShowSnackbar() {} });
  assert.equal(runner.find(tree, (n) => n.props?.onClick && runner.textOf(n) === '立即更新').length, 0);
  assert.ok(runner.textOf(tree).includes('暂未检测到'));
});

test('CampusApp keeps visited tabs mounted with hidden, supports notifai tab, and preserves blackboard & schoolLogin hooks', async () => {
  const runner = createHookRunner();
  const code = await bundleClientModule('src/client/CampusApp.jsx');
  const fetch = async (_url, init) => {
    const { op } = JSON.parse(init.body);
    if (op === 'school-status') {
      return { ok: true, status: 200, json: async () => ({ value: { state: 'connected', blackboard: { state: 'mfa', interactive: true, message: '需验证' } } }) };
    }
    return { ok: true, status: 200, json: async () => ({ value: {} }) };
  };
  const intervals = [];
  let disposed = false;
  const { CampusApp } = runBundled(code, runner.react, {
    fetch,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    window: { addEventListener() {}, removeEventListener() {} },
    document: { head: null, addEventListener() {}, removeEventListener() {} },
    setInterval: (fn, ms) => {
      if (disposed) return 0;
      const h = setInterval(fn, ms);
      intervals.push(h);
      return h;
    }
  });

  try {
    let tree = runner.mount(CampusApp, {});
    const nav = runner.find(tree, (n) => n.props?.items && n.props?.onSelect)[0];
    assert.ok(nav.props.items.notifai, 'NAV_ITEMS must include notifai');
    assert.equal(nav.props.items.notifai.label, 'NotifAI');

    // Switch to notifai, then agenda: both panes stay mounted with hidden toggling
    nav.props.onSelect('notifai');
    tree = runner.render(CampusApp, {});
    let panes = runner.find(tree, (n) => n.props?.className === 'uc-tab-pane');
    assert.equal(panes.length, 2);
    assert.equal(panes[0].props.hidden, true);
    assert.equal(panes[1].props.hidden, false);

    // blackboard.interactive starts watch interval after syncSchoolStatus resolves
    await runner.flushEffects();
    await runner.settle();
    assert.ok(intervals.length >= 1, 'blackboard.interactive must start pending watch interval');
    const campusSrc = readFileSync(join(ROOT, 'src/client/CampusApp.jsx'), 'utf8');
    assert.ok(campusSrc.includes('target.schoolLogin'));
    assert.ok(campusSrc.includes('status?.blackboard?.interactive'));
  } finally {
    disposed = true;
    for (const h of intervals) clearInterval(h);
  }
});

test('ui primitives (MdSnackbar, MdDialog, MdMenu) & existing views satisfy audit contracts', async () => {
  const runner = createHookRunner();
  const uiCode = await bundleClientModule('src/client/ui.jsx');
  const { MdSnackbar, MdDialog, MdMenu, MdStatusBanner } = runBundled(uiCode, runner.react);

  const errBanner = MdStatusBanner({ tone: 'error', children: '失败' });
  assert.equal(errBanner.props.role, 'alert');

  const emptySnack = MdSnackbar({ snackbar: null, onDismiss() {} });
  assert.equal(emptySnack.props.popover, 'manual');
  assert.equal(emptySnack.props['aria-live'], 'polite');

  let closeCount = 0;
  const lockedDialog = MdDialog({ open: true, closedBy: 'none', title: '确认', onClose: () => { closeCount++; }, children: 'hi' });
  assert.equal(runner.find(lockedDialog, (n) => n.props?.label === '关闭').length, 0, 'closedBy="none" must hide close X');
  assert.equal(closeCount, 0);

  const menuTree = runner.mount(MdMenu, {
    trigger: (p) => runner.react.jsx('button', p),
    items: [{ key: 'c1', label: '选项', checked: true }]
  });
  menuTree.children[0].props.onClick();
  const openMenu = runner.render(MdMenu, {
    trigger: (p) => runner.react.jsx('button', p),
    items: [{ key: 'c1', label: '选项', checked: true }]
  });
  const menuEl = runner.find(openMenu, (n) => n.props?.role === 'menu')[0];
  assert.equal(menuEl.props['aria-label'], undefined, 'aria-labelledby must not conflict with aria-label');
  const cbItem = runner.find(openMenu, (n) => n.props?.role === 'menuitemcheckbox')[0];
  assert.equal(cbItem.props['aria-checked'], true);

  // §4.5 static invariants
  const deepSrc = readFileSync(join(ROOT, 'src/client/DeepLinkDialogs.jsx'), 'utf8');
  assert.equal(deepSrc.includes('查询该日本人的官方预约'), false);
  assert.ok(deepSrc.includes('查询当日我的官方预约'));
  const schoolSrc = readFileSync(join(ROOT, 'src/client/SchoolAccountDialog.jsx'), 'utf8');
  assert.ok(schoolSrc.includes('SOURCE_URL'));
  assert.equal(schoolSrc.includes('https://jw.ustc.edu.cn/for-std/course-table'), false);

  // ShuttleToolCard multi-route chronological sort
  const tcCode = await bundleClientModule('src/client/ToolCards.jsx');
  const { ShuttleToolCard } = runBundled(tcCode, runner.react, {
    Date: class extends Date { static now() { return Date.UTC(2026,0,4,1); } }
  });
  const card = runner.mount(ShuttleToolCard, {
    phase: 'result', toolName:'mcp__ustc_campus__campus_shuttle',
    block: {result:{date:'2026-01-04',autoScheduleType:'workday',weekdayRuleDayType:'holiday',dayBadge:'调休班',
      schedules:{workday:{state:'ok',routes:[
        {stops:['东区','高新'],departures:[{time:'09:40'}]},
        {stops:['东区','中区','高新'],departures:[{time:'09:10'}]}
      ]},holiday:{state:'ok',routes:[{stops:['东区','高新'],departures:[{time:'09:05'}]}]}}
    }}
  });
  assert.match(runner.textOf(card),/下一班 09:10/);
  assert.match(card.props.subtitle,/调休班/);
});

test('plugin info opens a dismissible QQ group number panel before the GitHub link', async () => {
  const runner = createHookRunner();
  const code = await bundleClientModule('src/client/PluginInfoDrawer.jsx');
  const { PluginInfoDrawer } = runBundled(code, runner.react);
  let tree = runner.mount(PluginInfoDrawer, {});
  const links = runner.find(tree, n => n.props?.label === '查看 QQ 群号' || n.props?.title === '项目 GitHub 仓库');
  assert.equal(links[0]?.props.label, '查看 QQ 群号');
  assert.equal(links[1]?.props.title, '项目 GitHub 仓库');
  links[0].props.onClick();
  tree = runner.render(PluginInfoDrawer, {});
  const dialog = runner.find(tree, n => n.props?.title === 'QQ交流群')[0];
  assert.equal(dialog.props.open, true);
  assert.equal(runner.textOf(dialog.children), '群号：1139146562');
  dialog.props.onClose();
  tree = runner.render(PluginInfoDrawer, {});
  assert.equal(runner.find(tree, n => n.props?.title === 'QQ交流群')[0].props.open, false);
});

test('missing browser requires explicit download; failed downloads can be retried without credentials', async () => {
  const r = createHookRunner();
  const installs = [];
  const { SchoolAccountDialog } = runBundled(await bundleClientModule('src/client/SchoolAccountDialog.jsx'), r.react, {
    fetch: async (_, init) => {
      const { op, data } = JSON.parse(init.body);
      if (op === 'school-install-browser') installs.push(data);
      const value = op === 'school-credential-status' ? { available: false }
        : installs.length === 1 ? { ok: false, message: '下载失败' } : { ok: true };
      return { ok: true, status: 200, json: async () => ({ value }) };
    }
  });
  const props = { open: true, schoolStatus: { state: 'unavailable', reason: 'browser_missing' } };
  r.mount(SchoolAccountDialog, props);
  await r.flushEffects();
  await r.settle();
  const render = () => r.render(SchoolAccountDialog, props);
  const buttons = () => r.find(render(), n => n.props?.onClick && r.textOf(n) === '下载并安装专用 Chromium');
  assert.deepEqual(installs, []);
  assert.match(r.textOf(render()), /网页手动登录/);
  await buttons()[0].props.onClick();
  assert.match(r.textOf(render()), /下载失败/);
  await buttons()[0].props.onClick();
  assert.deepEqual(installs, [{ confirm: true }, { confirm: true }]);
  assert.equal(buttons().length, 0);
  assert.match(r.textOf(render()), /已安装/);
});

test('account dialog offers a retry after partial logout and clears it on success', async () => {
  const r = createHookRunner();
  let attempts = 0;
  const { SchoolAccountDialog } = runBundled(await bundleClientModule('src/client/SchoolAccountDialog.jsx'), r.react, {
    fetch: async (_, init) => {
      const value = JSON.parse(init.body).op === 'school-logout'
        ? { state: 'signed_out', reason: 'logout', credentialsRemoved: ++attempts === 2, cookiesCleared: true }
        : { saved: false, available: true };
      return { ok: true, status: 200, json: async () => ({ value }) };
    }
  });
  const props = { open: true, schoolStatus: { state: 'connected' }, onStatusUpdate: next => { props.schoolStatus = next; } };
  r.mount(SchoolAccountDialog, props);
  const button = label => r.find(r.render(SchoolAccountDialog, props), n => n.props?.onClick && r.textOf(n) === label)[0];
  for (const label of ['退出登录', '重试退出登录']) {
    button(label).props.onClick();
    button('确认退出登录').props.onClick();
    await r.settle();
  }
  assert.equal(button('重试退出登录'), undefined);
  assert.equal(attempts, 2);
});

test('reopening the drawer never replays completed updates or mislabels older releases', async () => {
  const code = await bundleClientModule('src/client/PluginInfoDrawer.jsx');
  for (const latestVersion of ['0.5.1', '0.5.2']) {
    const r = createHookRunner();
    const { PluginInfoDrawer } = runBundled(code, r.react, {
      fetch: async (_, init) => {
        const value = JSON.parse(init.body).op === 'plugin-info'
          ? { version: '0.5.2', updateJob: { state: 'updated_hot', toVersion: latestVersion } }
          : { currentVersion: '0.5.2', latestVersion, hasUpdate: false };
        return { ok: true, status: 200, json: async () => ({ value }) };
      }
    });
    r.mount(PluginInfoDrawer, {});
    await r.flushEffects();
    await r.settle();
    const text = r.textOf(r.render(PluginInfoDrawer, {}));
    assert.doesNotMatch(text, /正在刷新界面|立即更新/);
    assert.match(text, latestVersion === '0.5.1' ? /GitHub 最新发布版 v0.5.1，当前版本更高/ : /已是最新版本/);
  }
});

test('channel save failure keeps the previous offer; a later check failure does not undo a successful switch', async () => {
  const code = await bundleClientModule('src/client/PluginInfoDrawer.jsx');
  for (const betaEnabled of [false, true]) {
    const r = createHookRunner();
    let rejectSave = true;
    const { PluginInfoDrawer } = runBundled(code, r.react, {
      fetch: async (_, init) => {
        const { op, data } = JSON.parse(init.body);
        const success = value => ({ ok: true, status: 200, json: async () => ({ value }) });
        const failure = error => ({ ok: false, status: 500, json: async () => ({ error }) });
        if (op === 'plugin-info') return success({ version: '0.5.2', betaEnabled });
        if (op === 'plugin-set-beta') return rejectSave ? failure('设置未写入') : success({ version: '0.5.2', betaEnabled: data.enabled });
        if (data.force) return failure('无法读取新版本');
        return success({ latestVersion: betaEnabled ? '0.6.0-beta.1' : '0.5.3', hasUpdate: true, tgzAvailable: true });
      }
    });
    r.mount(PluginInfoDrawer, {});
    await r.flushEffects();
    await r.settle();
    const render = () => r.render(PluginInfoDrawer, {});
    const target = () => r.find(render(), n => n.props?.value === (betaEnabled ? 'stable' : 'beta'))[0];
    target().props.onChange();
    await r.settle();
    assert.equal(target().props.checked, false);
    const text = r.textOf(render());
    assert.ok(text.includes(`切换失败，仍使用${betaEnabled ? '尝鲜版' : '稳定版'}。设置未写入`));
    assert.ok(text.includes(betaEnabled ? 'v0.6.0-beta.1' : 'v0.5.3'));
    assert.match(text, /立即更新/);
    rejectSave = false;
    target().props.onChange();
    await r.settle();
    assert.equal(target().props.checked, true);
    assert.match(r.textOf(render()), /无法读取新版本/);
    assert.doesNotMatch(r.textOf(render()), /切换失败|立即更新/);
  }
});

test('leaving Beta discards a slow preview offer and preserves the installed version', async () => {
  const r = createHookRunner();
  const preview = Promise.withResolvers();
  const version = '0.6.0-beta.1';
  let betaEnabled = true;
  const { PluginInfoDrawer } = runBundled(await bundleClientModule('src/client/PluginInfoDrawer.jsx'), r.react, {
    fetch: async (_, init) => {
      const { op, data } = JSON.parse(init.body);
      if (op === 'plugin-set-beta') betaEnabled = data.enabled;
      const value = op !== 'plugin-check-update' ? { version, betaEnabled } : betaEnabled
        ? await preview.promise : { latestVersion: '0.5.2', hasUpdate: false };
      return { ok: true, status: 200, json: async () => ({ value }) };
    }
  });
  r.mount(PluginInfoDrawer, {});
  await r.flushEffects();
  await r.settle();
  const channel = value => r.find(r.render(PluginInfoDrawer, {}), n => n.props?.type === 'radio' && n.props.value === value)[0];
  assert.equal(channel('beta').props.checked, true);
  channel('stable').props.onChange();
  await r.settle();
  preview.resolve({ latestVersion: '0.6.0-beta.2', hasUpdate: true, tgzAvailable: true });
  await r.settle();
  assert.equal(channel('stable').props.checked, true);
  assert.equal(channel('beta').props.checked, false);
  const text = r.textOf(r.render(PluginInfoDrawer, {}));
  assert.match(text, /当前版本 v0\.6\.0-beta\.1/);
  assert.match(text, /v0\.5\.2，当前版本更高/);
  assert.doesNotMatch(text, /立即更新|beta\.2/);
});
test('managed drawer never asks for a release or shows self-update controls', async () => {
  const r = createHookRunner();
  const ops = [];
  const { PluginInfoDrawer } = runBundled(await bundleClientModule('src/client/PluginInfoDrawer.jsx'), r.react, {
    fetch: async (_, init) => {
      ops.push(JSON.parse(init.body).op);
      return { ok: true, status: 200, json: async () => ({ value: { version: '1.0.0', selfUpdate: false } }) };
    }
  });
  r.mount(PluginInfoDrawer, {});
  await r.flushEffects();
  await r.settle();
  const text = r.textOf(r.render(PluginInfoDrawer, {}));
  assert.match(text, /宿主统一更新/);
  assert.doesNotMatch(text, /检查更新|立即更新|更新通道|尝鲜版/);
  assert.deepEqual(ops, ['plugin-info']);
});

test('SchoolAccountDialog and PluginInfoDrawer surface reportable faults', async () => {
  const runner = createHookRunner();

  // 1. SchoolAccountDialog shows 报告问题 ONLY when schoolStatus.fault.reportable is true
  const schoolCode = await bundleClientModule('src/client/SchoolAccountDialog.jsx');
  const reported = [];
  const { SchoolAccountDialog } = runBundled(schoolCode, runner.react, {
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ value: { available: true, saved: false, enabled: false } }) })
  });

  for (const status of [
    { state: 'unavailable', reason: 'browser_profile_locked', message: '浏览器配置被占用', fault: { category: 'browser', code: 'browser_profile_locked', reportable: true } },
    { state: 'unavailable', reason: 'browser_missing', message: '未找到浏览器' },
    { state: 'signed_out' }
  ]) {
    const r = createHookRunner();
    const { SchoolAccountDialog: Dlg } = runBundled(schoolCode, r.react, {
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ value: { available: true, saved: false, enabled: false } }) })
    });
    const tree = r.mount(Dlg, {
      open: true,
      schoolStatus: status,
      onClose() {},
      onReportFault: (tool, fault) => reported.push({ tool, fault })
    });
    const btns = r.find(tree, (n) => n.type?.name === 'FaultReportButton' && n.props?.fault?.reportable === true);
    if (status.fault?.reportable) {
      assert.ok(btns.length >= 1);
      const renderedBtn = r.mount(btns[0].type, btns[0].props);
      const innerBtn = r.find(renderedBtn, (n) => n.props?.onClick && r.textOf(n) === '报告问题')[0];
      assert.ok(innerBtn);
      innerBtn.props.onClick();
    } else {
      assert.equal(btns.length, 0, JSON.stringify(status));
    }
  }
  assert.equal(reported.length, 1);
  assert.equal(reported[0].tool, 'desktop_school_login');

  const bbStatus = state => ({ state: 'connected', blackboard: { state, message: 'BB 后台诊断文字' } });
  for (const state of ['expired', 'pending', 'mfa']) {
    const tree = runner.mount(SchoolAccountDialog, { open: true, schoolStatus: bbStatus(state) });
    assert.doesNotMatch(runner.textOf(tree), /BB 后台诊断文字/);
    assert.equal(runner.textOf(tree).includes('打开 Blackboard 验证窗口'), state === 'mfa');
  }

  // 2. PluginInfoDrawer shows 报告问题 on check.fault / job.fault
  const drawerCode = await bundleClientModule('src/client/PluginInfoDrawer.jsx');
  const drawerReports = [];
  const dRunner = createHookRunner();
  const { PluginInfoDrawer } = runBundled(drawerCode, dRunner.react, {
    fetch: async (_u, init) => {
      const { op } = JSON.parse(init.body);
      if (op === 'plugin-info') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            value: {
              version: '0.4.1',
              updateJob: { state: 'failed', message: '下载失败', fault: { category: 'update', code: 'update_download_failed', reportable: true } }
            }
          })
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          value: {
            currentVersion: '0.4.1',
            error: '检查更新失败',
            fault: { category: 'update', code: 'update_check_failed', reportable: true }
          }
        })
      };
    }
  });
  let drawerTree = dRunner.mount(PluginInfoDrawer, { onReportFault: (tool, fault) => drawerReports.push({ tool, fault }) });
  await dRunner.flushEffects();
  await dRunner.settle();
  drawerTree = dRunner.render(PluginInfoDrawer, { onReportFault: (tool, fault) => drawerReports.push({ tool, fault }) });
  const drawerBtns = dRunner.find(drawerTree, (n) => n.type?.name === 'FaultReportButton' && n.props?.fault?.reportable === true);
  assert.ok(drawerBtns.length >= 1);
  const renderedDrawerBtn = dRunner.mount(drawerBtns[0].type, drawerBtns[0].props);
  const clickDrawerBtn = dRunner.find(renderedDrawerBtn, (n) => n.props?.onClick && dRunner.textOf(n) === '报告问题')[0];
  clickDrawerBtn.props.onClick();
  assert.equal(drawerReports[0].tool, 'desktop_updater');

});

// Tool cards nest function components, so a card is only readable after every
// component element in the tree has been invoked with its props.
function renderCardTree(runner, Component, props, rerender = false) {
  const expand = (node) => {
    if (Array.isArray(node)) return node.map(expand);
    if (!node || typeof node !== 'object') return node;
    if (typeof node.type === 'function') return expand(node.type({ ...node.props, children: node.children }));
    return { ...node, children: expand(node.children) };
  };
  return expand((rerender ? runner.render : runner.mount)(Component, props));
}

const CHECK_ICON_PATH = 'M5 12l5 5L20 7';

async function loadToolCards(runner) {
  const code = await bundleClientModule('src/client/ToolCards.jsx');
  return runBundled(code, runner.react, {
    window: { addEventListener() {}, removeEventListener() {} },
    document: { addEventListener() {}, removeEventListener() {} }
  });
}

test('the agenda card surfaces incomplete sources, paging, and empty or error states', async () => {
  const runner = createHookRunner();
  const { PlannerToolCard } = await loadToolCards(runner);
  const card = (tool, result, args = {}) => ({
    toolName: `mcp__ustc_campus__${tool}`,
    phase: 'result',
    block: { args: JSON.stringify(args), result }
  });
  const render = (props, rerender = false) => renderCardTree(runner, PlannerToolCard, props, rerender);
  const titleOf = (tree) => runner.textOf(runner.find(tree, (n) => n.props?.className === 'uc-tool-title')[0]);
  const fetchedAt = Date.UTC(2026, 11, 13, 4, 0); // 12-13 12:00 in Asia/Shanghai

  // 1. campus_agenda: incomplete sources, time/status per row, review link, paging and expand.
  const agendaItems = [{ title: '线性代数作业', kind: 'assignment', source: 'Blackboard', courseTitle: '线性代数', date: '2026-12-15', startTime: '23:59', status: '待提交' }];
  agendaItems.push(...Array.from({ length: 8 }, (_, i) => ({
    title: `课程 ${i + 1}`, kind: 'course', source: '教务课表', date: '2026-12-14', startTime: '08:00', endTime: '09:40', location: '一教'
  })));
  const agendaProps = card('campus_agenda', {
    state: 'partial', complete: false, from: '2026-12-14', through: '2026-12-20',
    message: '课表未完整核对，结果仅供参考。',
    sources: [
      { name: '课表', complete: false, fetchedAt },
      { name: '考试', complete: true, fetchedAt: null }
    ],
    items: agendaItems, total: 30, offset: 0, truncated: true, nextOffset: 25,
    review: { kind: 'local', label: '打开本地日历', url: 'https://ustc-campus.invalid/result?date=2026-12-14' }
  }, { from: '2026-12-14', through: '2026-12-20' });
  let tree = render(agendaProps);
  assert.equal(titleOf(tree), '综合日程');
  let text = runner.textOf(tree);
  assert.match(text, /课表未完整核对，结果仅供参考。/);
  assert.match(text, /课表未完整 · 12-13 12:00/);
  assert.doesNotMatch(text, /考试未完整/);
  assert.match(text, /2026-12-14 至 2026-12-20/);
  assert.match(text, /08:00–09:40 · 一教 · 教务课表/);
  assert.match(text, /截止 23:59 · Blackboard/);
  assert.match(text, /待提交/);
  assert.match(text, /打开本地日历/);
  assert.match(text, /显示第 1–9 项，共 30 项；其余 21 项未返回，可让 AI 从第 26 项继续查询/);
  assert.doesNotMatch(text, /课程 7/);
  runner.find(tree, (n) => n.type === 'button' && runner.textOf(n) === '查看全部 9 项')[0].props.onClick();
  tree = render(agendaProps, true);
  assert.match(runner.textOf(tree), /课程 8/);
  assert.match(runner.textOf(tree), /收起/);

  const secondPage = render(card('campus_agenda', {
    state: 'ok', complete: true, from: '2026-12-14', through: '2026-12-20',
    items: agendaItems.slice(0, 2), total: 30, offset: 25, truncated: false, nextOffset: null
  }));
  text = runner.textOf(secondPage);
  assert.match(text, /显示第 26–27 项，共 30 项/);
  assert.doesNotMatch(text, /未返回/);

  // 2. Unusable states, tool errors and the loading shell.
  const notConnected = render(card('campus_agenda', { state: 'not_connected', complete: false, message: '请先登录学校账号。' }));
  text = runner.textOf(notConnected);
  assert.equal(titleOf(notConnected), '综合日程');
  assert.match(text, /未登录/);
  assert.match(text, /请先登录学校账号。/);

  const invalid = render(card('campus_agenda', { state: 'invalid', message: '结束日期须不早于开始日期。' }));
  text = runner.textOf(invalid);
  assert.match(text, /参数有误/);
  assert.match(text, /结束日期须不早于开始日期。/);

  const unavailable = render(card('campus_agenda', { state: 'unavailable', complete: false }));
  assert.match(runner.textOf(unavailable), /暂时无法查询，请确认已登录学校账号后重试。/);

  const failed = render({
    toolName: 'mcp__ustc_campus__campus_agenda',
    phase: 'result',
    block: { isError: true, content: [{ type: 'text', text: '网络超时' }] }
  });
  text = runner.textOf(failed);
  assert.equal(titleOf(failed), '综合日程');
  assert.match(text, /异常/);
  assert.match(text, /网络超时/);

  const loading = render({ toolName: 'mcp__ustc_campus__campus_agenda', phase: 'preparing', block: { args: '{}' } });
  assert.equal(titleOf(loading), '正在汇总日程…');
  assert.equal(runner.find(loading, (n) => n.props?.role === 'progressbar').length, 1);
});

test('library and youth receipts keep their official details, and only a verified write gets a tick', async () => {
  const runner = createHookRunner();
  const { ReceiptToolCard } = await loadToolCards(runner);
  const render = (toolName, result) => renderCardTree(runner, ReceiptToolCard, {
    toolName: `mcp__ustc_campus__${toolName}`,
    phase: 'result',
    block: { result }
  });
  const titleOf = (tree) => runner.textOf(runner.find(tree, (n) => n.props?.className === 'uc-tool-title')[0]);
  const ticks = (tree) => runner.find(tree, (n) => n.props?.d === CHECK_ICON_PATH).length;

  const booked = render('campus_submit_library_booking', {
    state: 'verified', planId: 'p1', message: '预约已在官方记录中核实成功。',
    plan: { planId: 'p1', resource: { devName: '东区研讨室 201' }, begin: '2026-12-14 14:00', end: '2026-12-14 16:00' },
    reservation: { id: 'R-1001' },
    review: { kind: 'official_portal', label: '打开西区图书馆预约系统', url: 'https://ic.lib.ustc.edu.cn/' }
  });
  let text = runner.textOf(booked);
  assert.equal(titleOf(booked), '西区图书馆预约回执');
  assert.match(text, /已核验/);
  assert.match(text, /空间：东区研讨室 201/);
  assert.match(text, /时段：2026-12-14 14:00 – 2026-12-14 16:00/);
  assert.match(text, /官方记录编号：R-1001/);
  assert.match(text, /打开西区图书馆预约系统/);
  assert.equal(ticks(booked), 1);

  // An unverified write must not be presented as an official record.
  const enrolled = render('campus_submit_youth_action', {
    state: 'uncertain', planId: 'y1', message: '报名状态暂未核实，请先查询本人报名记录。',
    plan: { planId: 'y1', title: '新年音乐会', action: 'enroll', holdStart: '2026-12-18 19:00', enrollmentRatio: '1/20', unit: 'team' }
  });
  text = runner.textOf(enrolled);
  assert.equal(titleOf(enrolled), '第二课堂报名/取消回执');
  assert.match(text, /待核实/);
  assert.match(text, /活动：新年音乐会/);
  assert.match(text, /操作：报名二课/);
  assert.match(text, /时间：2026-12-18 19:00/);
  assert.match(text, /队数：1\/20/);
  assert.equal(ticks(enrolled), 0);
});

test('BB dialog shows only the linked assignment, submits the chosen files directly, and refreshes the agenda', async () => {
  const runner = createHookRunner();
  const code = await bundleClientModule('src/client/DeepLinkDialogs.jsx', 'export { subscribeAgendaRefresh } from "./api.mjs";');
  const bbId = '11111111-2222-3333-4444-555555555555';
  const assignment = {
    courseId: '_1_1', contentId: '_2_1', title: '实验报告',
    reviewUrl: 'https://www.bb.ustc.edu.cn/webapps/assignment/uploadAssignment?course_id=_1_1&content_id=_2_1&mode=view'
  };
  const file = { name: 'lab.pdf', size: 2048 };
  const form = {
    fields: [['id',bbId], ['files', file], ['comment', '老师好'], ['resubmit', 'on']],
    elements: { namedItem: (name) => (name === 'files' ? { files: [file] } : null) }
  };
  const jsonCalls = [];
  const uploads = [];
  let uploadResult = { state: 'submitted', message: '已提交到 Blackboard。', assignment };
  class FormDataStub {
    constructor(source) { this.fields = [...source.fields]; }
    set(name, value) { this.fields = this.fields.filter(([key]) => key !== name); this.fields.push([name, value]); }
    get(name) { return this.fields.find(([key]) => key === name)?.[1] ?? null; }
    getAll(name) { return this.fields.filter(([key]) => key === name).map(([, value]) => value); }
  }
  const fetch = async (_url, init) => {
    if (typeof init.body === 'string') {
      jsonCalls.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 200,
        json: async () => ({ value: [
          { id: 'other-request', assignment: { title: '另一份作业' }, busy: false },
          { id: bbId, assignment, busy: false }
        ] })
      };
    }
    uploads.push(init.body);
    return { ok: true, status: 200, json: async () => ({ value: uploadResult }) };
  };
  const { BbUploadDialog, subscribeAgendaRefresh } = runBundled(code, runner.react, {
    fetch,
    FormData: FormDataStub,
    window: { addEventListener() {}, removeEventListener() {} },
    document: { addEventListener() {}, removeEventListener() {} }
  });

  let refreshes = 0;
  const unsubscribe = subscribeAgendaRefresh(() => { refreshes += 1; });
  const openDialog = async (dialogProps) => {
    runner.mount(BbUploadDialog, dialogProps);
    await runner.flushEffects();
    await runner.settle();
    return runner.render(BbUploadDialog, dialogProps);
  };
  const submit = async (tree, dialogProps) => {
    runner.find(tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {}, currentTarget: form });
    await runner.settle();
    return runner.render(BbUploadDialog, dialogProps);
  };
  const forms = (tree) => runner.find(tree, (n) => n.type === 'form').length;
  const props = { open: true, bbId, onClose() {}, onReportFault() {} };

  try {
    let tree = await openDialog(props);
    let text = runner.textOf(tree);
    assert.deepEqual(jsonCalls.map((call) => call.op), ['bb-requests']);
    assert.match(text, /实验报告/);
    assert.doesNotMatch(text, /另一份作业/);
    assert.doesNotMatch(text, /冻结|核对|确认/);
    assert.equal(runner.find(tree, (n) => n.type === 'input' && n.props.name === 'files').length, 1);

    tree = await submit(tree, props);
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].get('id'), bbId);
    assert.deepEqual(uploads[0].getAll('files'), [file]);
    assert.equal(uploads[0].get('comment'), '老师好');
    assert.equal(uploads[0].get('resubmit'), 'on');
    assert.equal(uploads[0].get('allowLate'), null);
    text = runner.textOf(tree);
    assert.match(text, /已提交到 Blackboard。/);
    assert.equal(forms(tree), 0, 'a submitted request must not offer a second submission');
    assert.equal(refreshes, 1);
    assert.deepEqual(jsonCalls.map((call) => call.op), ['bb-requests'], 'the result must not be replaced by a reloaded list');

    uploadResult = { state: 'uncertain', message: '提交状态未核实，请到 Blackboard 查看，不要重复提交。', assignment };
    tree = await submit(await openDialog(props), props);
    assert.match(runner.textOf(tree), /不要重复提交/);
    assert.equal(forms(tree), 0, 'an uncertain submission must not be retried from the dialog');
    assert.equal(refreshes, 1);

    uploadResult = { state: 'stopped_before_write', message: '提交请求未发出。', assignment };
    tree = await submit(await openDialog(props), props);
    assert.match(runner.textOf(tree), /提交请求未发出。/);
    assert.equal(forms(tree), 1, 'nothing was written, so the files can be chosen again');
    assert.equal(refreshes, 1);

    tree = await openDialog({ ...props, bbId: 'expired-request' });
    assert.match(runner.textOf(tree), /此作业请求已过期或不存在。/);
    assert.equal(forms(tree), 0);
  } finally {
    unsubscribe();
  }
});

test('desktop diagnosis sends only allowed fault metadata to a fresh conversation', async () => {
  const { openFaultDiagnosis } = await import('../src/client/fault-diagnosis.mjs');
  const opened = [], messages = [];
  let nextId = 0, accept = true;
  const ctx = {
    sessions: {
      async create(options) {
        assert.equal(options, undefined, 'do not reuse an existing chat or draft');
        return `diagnosis-${++nextId}`;
      },
      using: async (id, _options, run) => run({ binding: { session: {
        async prompt(content, mode) {
          messages.push({ id, content, mode });
          return { ok: accept };
        }
      } } })
    },
    uiWorkspace: { openSession: id => opened.push(id) }
  };
  const fault = { reportable: true, category: 'uncertain', code: 'private_code', message: 'private_raw_error' };
  await openFaultDiagnosis(ctx, 'arbitrary_tool_with_user_data', fault);
  await openFaultDiagnosis(ctx, 'desktop_bb_upload', { ...fault, category: 'arbitrary_private_value' });
  await openFaultDiagnosis(ctx, 'desktop_bb_upload', { ...fault, reportable: false });
  await openFaultDiagnosis(ctx, 'desktop_bb_upload', fault);
  await openFaultDiagnosis(ctx, 'desktop_updater', { ...fault, category: 'update' });
  assert.deepEqual(opened, ['diagnosis-1', 'diagnosis-2']);
  assert.deepEqual(messages.map(item => [item.id, item.mode]), [['diagnosis-1', 'queue'], ['diagnosis-2', 'queue']]);
  const [{ type, text }] = messages[0].content;
  assert.equal(type, 'text');
  assert.match(text, /desktop_bb_upload.*uncertain/);
  assert.match(text, /核对官方记录，不要重交/);
  assert.match(text, /我同意后才可调用 campus_report_issue/);
  assert.doesNotMatch(text, /private_code|private_raw_error/);
  accept = false;
  await assert.rejects(openFaultDiagnosis(ctx, 'desktop_updater', { ...fault, category: 'update' }));
  assert.deepEqual(opened, ['diagnosis-1', 'diagnosis-2'], 'do not switch to an empty chat when the prompt is rejected');
});
