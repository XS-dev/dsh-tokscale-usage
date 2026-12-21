import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const code = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');

function setup(seed = []) {
  let definition, component;
  const effects = [], registrations = [];
  const rootStates = [...seed];
  const fiberStates = new Map();
  let activeArr = rootStates;
  let activeIdx = 0;

  function renderTree(node, callCounts = new Map()) {
    if (node == null || node === false || node === true) return null;
    if (Array.isArray(node)) return node.map(c => renderTree(c, callCounts));
    if (typeof node !== 'object') return node;
    if (typeof node.type === 'function') {
      const fn = node.type;
      const prevArr = activeArr, prevIdx = activeIdx;
      if (fn === component) {
        activeArr = rootStates;
      } else {
        const count = callCounts.get(fn) || 0;
        callCounts.set(fn, count + 1);
        const key = `${fn.name || 'anon'}:${count}`;
        if (!fiberStates.has(key)) fiberStates.set(key, []);
        activeArr = fiberStates.get(key);
      }
      activeIdx = 0;
      const out = fn({ ...(node.props || {}), children: node.children });
      activeArr = prevArr;
      activeIdx = prevIdx;
      return renderTree(out, callCounts);
    }
    return { ...node, children: (node.children || []).map(c => renderTree(c, callCounts)) };
  }

  const React = {
    Fragment: Symbol('fragment'),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState: initial => {
      const arr = activeArr, i = activeIdx++;
      if (!(i in arr)) arr[i] = typeof initial === 'function' ? initial() : initial;
      return [arr[i], v => { arr[i] = typeof v === 'function' ? v(arr[i]) : v; }];
    },
    useEffect(fn) { effects.push(fn); },
    useLayoutEffect(fn) { effects.push(fn); },
    useCallback: fn => fn,
    useMemo: fn => fn(),
    useRef: initial => {
      const arr = activeArr, i = activeIdx++;
      if (!(i in arr)) arr[i] = { current: initial };
      return arr[i];
    },
    memo: comp => comp,
  };
  new Function('window', 'navigator', code)({ __ModuleLoader__: { load: d => { definition = d; } } }, { language: 'en-US' });
  const plugin = definition.factory(name => { assert.equal(name, 'react'); return React; });
  plugin.apply({ slots: { inject: (_key, fn) => fn(), register: (opts, comp) => { registrations.push({ opts, comp }); if (opts.name === 'main') component = comp; } } });
  const render = () => renderTree({ type: component, props: {}, children: [] });
  return { render, states: rootStates, effects, registrations };
}

function nodes(node) {
  if (node == null || node === false) return [];
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (typeof node !== 'object') return [String(node)];
  return [node, ...nodes(node.children)];
}

test('native sidebar entry opens the matching central panel', () => {
  const { registrations } = setup();
  const sidebar = registrations.find(r => r.opts.name === 'sidebar.panellist');
  const main = registrations.find(r => r.opts.name === 'main');
  assert.equal(sidebar.opts.id, 'tokscale-usage');
  assert.equal(main.opts.key, sidebar.opts.id);
  assert.equal(sidebar.opts.label(), 'Usage insights');
  assert.equal(registrations.some(r => r.opts.name === 'settings.section'), false);
});

test('daily SVG chart never renders incompatible buckets and renders unified SVG bars when available', () => {
  const selection = { client: 'codex', model: 'example', range: 'month', since: '', until: '' };
  const data = {
    metrics: { input: 10, output: 2, reasoning: 3, cacheRead: 5, cacheWrite: 0, entries: [{ client: 'codex', model: 'example', input: 10, reasoning: 3 }] },
    daily: [{ date: '2099-01-01', totalTokens: 999 }],
    meta: { trendsAvailable: false },
  };
  const tree = nodes(setup([selection, selection, data, { clients: ['codex'], models: ['example'] }]).render());
  assert.ok(tree.includes('Trend data is unavailable for this selection.'));
  assert.ok(!tree.includes('Daily usage & spend trend'));
  assert.equal(tree.some(x => x && typeof x === 'object' && String(x.props?.title || '').includes('2099-01-01')), false);

  data.meta.trendsAvailable = true;
  const available = nodes(setup([selection, selection, data, { clients: ['codex'], models: ['example'] }]).render());
  assert.ok(available.includes('Daily usage & spend trend'));
  assert.ok(available.some(x => x && typeof x === 'object' && x.props?.title === '2099-01-01: 999'));
});

test('dashboard renders streamlined 2-select command bar, engine coverage diagnostics and reasoning', () => {
  const selection = { client: 'all', model: 'all', range: 'today', since: '', until: '' };
  const data = {
    metrics: { totalTokens: 23, input: 10, output: 3, reasoning: 2, cacheRead: 8, cacheWrite: 0, entries: [{ client: 'codex', model: 'example', reasoning: 2 }] },
    meta: { updatedAt: 1 },
    sources: [{ name: 'codex', observed: true }],
  };
  const probe = { candidates: [{ client: 'dsh', kind: 'sessions', status: 'directory-present', path: '/fixture' }] };
  const { render } = setup([selection, selection, data, { clients: ['codex'], models: ['example'] }, probe]);
  const all = nodes(render());
  const text = all.filter(x => typeof x === 'string').join(' ');
  for (const value of ['Total tokens', 'Reasoning', 'codex', 'example', 'directory-present', 'Engine coverage map']) {
    assert.ok(text.includes(value), value);
  }
  // Duplicate 3rd range <select> removed in favor of segmented range buttons
  assert.equal(all.filter(x => x && typeof x === 'object' && x.type === 'select').length, 2);
});

test('agent comparison groups model rows, includes reasoning, and renders pure SVG donut', () => {
  const selection = { client: 'all', model: 'all', range: 'today', since: '', until: '' };
  const data = {
    metrics: {
      totalTokens: 2_500_000_000, input: 1_500_000, output: 200_000, reasoning: 0, cacheRead: 2_498_300_000, cacheWrite: 0,
      entries: [
        { client: 'codex', model: 'gpt-x', input: 1_000_000, output: 100_000, reasoning: 0, cacheRead: 1_998_900_000, cacheWrite: 0, cost: 1.5 },
        { client: 'dsh', model: 'm-y', input: 500_000, output: 100_000, reasoning: 0, cacheRead: 499_400_000, cacheWrite: 0, cost: 0.5 },
      ],
    },
    meta: {},
  };
  const tree = nodes(setup([selection, selection, data, { clients: [], models: [] }]).render());
  const text = tree.filter(x => typeof x === 'string').join(' ');
  assert.ok(text.includes('2.50B'), 'KPI should format B');
  assert.ok(text.includes('1.50M'), 'Token composition should format M');
  const agentStart = tree.findIndex(x => x === 'Agent usage comparison');
  const modelStart = tree.findIndex(x => x === 'Model comparison');
  const bubbleStart = tree.findIndex(x => x === 'Model efficiency map');
  assert.ok(agentStart >= 0 && modelStart > agentStart && bubbleStart > modelStart);
  const agentSlice = tree.slice(agentStart, modelStart);
  const modelSlice = tree.slice(modelStart, bubbleStart);
  assert.ok(agentSlice.some(x => x?.type === 'circle' && x.props?.strokeDasharray), 'SVG circle arc donut rendered for agents');
  assert.ok(modelSlice.some(x => x?.type === 'circle' && x.props?.strokeDasharray), 'SVG circle arc donut also rendered for models');
});

test('heatmap pads lead cells so Monday..Sunday rows align accurately with calendar weekdays', () => {
  const selection = { client: 'all', model: 'all', range: 'today', since: '', until: '' };
  // 2026-11-18 is a Wednesday -> (getDay()=3 + 6) % 7 = 2 leading hidden cells (Mon, Tue)
  const data = {
    metrics: { totalTokens: 100, input: 80, output: 20, reasoning: 0, cacheRead: 0, cacheWrite: 0, entries: [{ client: 'codex', model: 'm1', input: 80, output: 20 }] },
    heatmap: [
      { date: '2026-11-18', tokens: 50, cost: 0.1, messages: 2, intensity: 2 },
      { date: '2026-11-19', tokens: 50, cost: 0.1, messages: 2, intensity: 2 },
    ],
    meta: {},
  };
  const tree = nodes(setup([selection, selection, data, { clients: [], models: [] }]).render());
  const grid = tree.find(n => n?.props?.className === 'tu-heat-grid');
  assert.ok(grid);
  const leadSpans = grid.children.filter(c => c?.type === 'span' && c.props?.style?.visibility === 'hidden');
  assert.equal(leadSpans.length, 2, 'Wednesday start pads 2 hidden cells for Monday & Tuesday');
  const dayButtons = grid.children.filter(c => c?.type === 'button');
  assert.equal(dayButtons.length, 2);
});

test('zero-token window with historical heatmap renders SmartEmptyCard action guide', () => {
  const selection = { client: 'all', model: 'all', range: 'today', since: '', until: '' };
  const data = {
    metrics: { totalTokens: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, entries: [] },
    heatmap: [{ date: '2026-11-19', tokens: 42000, cost: 1.25, messages: 8, intensity: 4 }],
    tasks: [],
    meta: {},
  };
  const text = nodes(setup([selection, selection, data, { clients: [], models: [] }]).render())
    .filter(x => typeof x === 'string')
    .join(' ');
  assert.ok(text.includes('No usage recorded in this time window'));
  assert.ok(text.includes('Inspect 2026-11-19'));
});

test('tasks render top six cards initially and expand on demand without raw tables', () => {
  const selection = { client: 'all', model: 'all', range: 'today', since: '', until: '' };
  const tasks = Array.from({ length: 10 }, (_, i) => ({
    client: 'dsh', id: `t-${i}`, title: `Task ${i}`, model: 'gpt-6.1-sol', totalTokens: 1000 - i * 10,
  }));
  const entries = [
    { client: 'dsh', model: 'gpt-6.1-sol', input: 500, output: 100, reasoning: 0, cacheRead: 400, cacheWrite: 0, cost: 1 },
    { client: 'codex', model: 'gpt-6.2-sol', input: 300, output: 50, reasoning: 0, cacheRead: 200, cacheWrite: 0, cost: 0.5 },
  ];
  const { render } = setup([selection, selection, { metrics: { totalTokens: 1550, input: 800, output: 150, reasoning: 0, cacheRead: 600, cacheWrite: 0, entries }, tasks }]);
  const first = nodes(render());
  assert.equal(first.some(node => node?.type === 'table'), false);
  assert.equal(first.filter(node => node?.props?.className === 'tu-task-card').length, 6);
  const expand = first.find(node => node?.type === 'button' && node.children.some(c => String(c).startsWith('Show more')));
  assert.ok(expand);
  expand.props.onClick();
  assert.equal(nodes(render()).filter(node => node?.props?.className === 'tu-task-card').length, 10);
});

test('cancel button aborts the active request', () => {
  let aborted = false;
  const selection = { client: 'all', model: 'all', range: 'today', since: '', until: '' };
  const { render, states } = setup([selection, selection, null, { clients: [], models: [] }, null, '', true, '', { current: 1, controller: { abort() { aborted = true; } } }]);
  const button = nodes(render()).find(x => x && typeof x === 'object' && x.type === 'button' && x.children.includes('Cancel query'));
  assert.ok(button);
  button.props.onClick();
  assert.equal(aborted, true);
  assert.equal(states[6], false);
});

test('supports family grouping, Agent × Model matrix tab, and Timing & tools tab', () => {
  const selection = { client: 'all', model: 'all', range: 'today', since: '', until: '' };
  const data = {
    metrics: {
      totalTokens: 3000, input: 1000, output: 500, reasoning: 0, cacheRead: 1500, cacheWrite: 0, cost: 1.2,
      entries: [
        { client: 'antigravity', model: 'g-carbon', input: 500, output: 200, reasoning: 0, cacheRead: 500, cacheWrite: 0, cost: 0.5 },
        { client: 'antigravity-extension', model: 'g-carbon', input: 300, output: 200, reasoning: 0, cacheRead: 500, cacheWrite: 0, cost: 0.4 },
        { client: 'dsh', model: 'd-flash', input: 200, output: 100, reasoning: 0, cacheRead: 500, cacheWrite: 0, cost: 0.3 },
      ],
    },
    workspaces: [{ workspaceKey: 'D:/workspace/TMP', label: 'TMP', totalTokens: 2000, cost: 0.8, taskCount: 3, clients: ['dsh'] }],
    executionProfile: {
      timingBreakdown: { ttftMs: 1000, reasoningMs: 2000, textMs: 1500, toolArgMs: 500, toolsMs: 1200, calls: 5, toolCalls: 8 },
      outputBreakdown: { answerTokens: 300, reasoningTokens: 150, toolCallTokens: 50 },
      topTools: [{ name: 'ops_bash', calls: 5, totalMs: 1000, avgMs: 200 }],
      sessionOrigins: { mainCount: 2, subagentCount: 1, mainTokens: 1500, subagentTokens: 500 },
    },
    periodDelta: { tokenDeltaPct: 0.25, costDeltaPct: -0.1, prevSince: '2026-11-19', prevUntil: '2026-11-19' },
    monthlyProjection: { projectedCost: 18.5, daysElapsed: 10, daysInMonth: 30 },
    meta: {},
  };
  const { render } = setup([selection, selection, data, { clients: [], models: [] }]);
  const first = nodes(render());
  const firstText = first.filter(x => typeof x === 'string').join(' ');
  assert.ok(firstText.includes('3 Agent'));
  assert.ok(firstText.includes('Workspace usage'));
  assert.ok(firstText.includes('▲ +25.0%'));
  assert.ok(firstText.includes('EOM est. $18.50'));

  const groupBtn = first.find(n => n?.type === 'button' && n.children.includes('Group family'));
  assert.ok(groupBtn);
  groupBtn.props.onClick();
  const second = nodes(render());
  assert.ok(second.filter(x => typeof x === 'string').join(' ').includes('2 Agent'));

  const matrixTab = second.find(n => n?.type === 'button' && n.children.includes('Matrix'));
  assert.ok(matrixTab);
  matrixTab.props.onClick();
  const matrixText = nodes(render()).filter(x => typeof x === 'string').join(' ');
  assert.ok(matrixText.includes('Agent × model matrix'));

  const execTab = nodes(render()).find(n => n?.type === 'button' && n.children.includes('Timing & tools'));
  assert.ok(execTab);
  execTab.props.onClick();
  const thirdText = nodes(render()).filter(x => typeof x === 'string').join(' ');
  assert.ok(thirdText.includes('Execution & tool telemetry'));
  assert.ok(thirdText.includes('ops_bash'));
});

test('harness scope configurator opens, toggles harnesses, and includes Last 3 days range', () => {
  const selection = { client: 'all', model: 'all', range: 'today', since: '', until: '' };
  const data = {
    metrics: { totalTokens: 100, input: 80, output: 20, reasoning: 0, cacheRead: 0, cacheWrite: 0, entries: [{ client: 'codex', model: 'm1', input: 80, output: 20 }] },
    sources: [{ name: 'codex', observed: true }, { name: 'dsh', observed: true }],
    meta: { updatedAt: 1, scope: { mode: 'custom', enabledClients: ['codex', 'dsh'], observedClients: ['codex', 'dsh'] } },
  };
  const { render } = setup([selection, selection, data, { clients: ['codex', 'dsh'], models: ['m1'] }]);
  const initial = nodes(render());
  assert.equal(initial.filter(x => x?.type === 'select').length, 2);
  const scopeBtn = initial.find(n => n?.type === 'button' && n.children.some(c => String(c).includes('Configure harnesses')));
  assert.ok(scopeBtn);
  scopeBtn.props.onClick();
  const opened = nodes(render());
  const openedText = opened.filter(x => typeof x === 'string').join(' ');
  assert.ok(openedText.includes('Configure harness query scope'));
  assert.ok(openedText.includes('Save scope'));
  assert.ok(openedText.includes('Last 3 days'));
});

test('v0.7.0: avoids host black C.brand, shows Δ pending & session-log fallback on incomplete scan, formats rollout titles, and uses single-col deep layout when <2 models', () => {
  assert.equal(code.includes('--dsw-alias-brand-primary'), false, 'must not bind active controls to near-black host brand var');
  assert.ok(code.includes('--tu-accent'), 'uses theme-adaptive oklab --tu-accent token');

  const selection = { client: 'all', model: 'all', range: 'today', since: '', until: '' };
  const data = {
    metrics: { totalTokens: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, entries: [] },
    periodDelta: { unavailable: 'scan-incomplete', missingClients: ['codex'] },
    fallback: { basis: 'session-cumulative', totalTokens: 48_500_000, sessionCount: 4, clients: ['codex'], entries: [] },
    workspaces: [{ workspaceKey: 'D:/MODXS/CODING/Circuit', label: 'Circuit', totalTokens: 48_500_000, cost: 0, taskCount: 4, clients: ['codex'] }],
    tasks: [{
      client: 'codex',
      id: '01a1fbe3-7413-7602-b907-c879f1476d50',
      title: 'rollout-2026-11-21T10-15-50-01a1fbe3-7413-7602-b907-c879f1476d50',
      isSubagent: true,
      model: 'gpt-6.2-astra',
      totalTokens: 22_009_406,
    }],
    meta: { completeness: { complete: false, missingClients: ['codex'], reasons: { codex: 'timeout' } } },
  };
  const all = nodes(setup([selection, selection, data, { clients: ['codex'], models: [] }]).render());
  const text = all.filter(x => typeof x === 'string').join(' ');
  assert.equal(text.includes('▼ 100.0%'), false, 'must never show fake -100% green drop when scan timed out');
  assert.ok(text.includes('Δ pending'), 'renders honest Δ pending badge');
  assert.ok(text.includes('codex (timeout)'), 'names stale source at top');
  assert.ok(text.includes('≈ 48.50M'), 'renders session-log fallback on hero token card');
  assert.ok(text.includes('Retry codex'), 'renders 1-click Retry codex button');
  assert.ok(text.includes('Subagent · 11-21 10:15 · 01a1fbe3'), 'prettifies raw rollout filename into clean subagent title');
  assert.ok(all.some(n => n?.props?.className === 'tu-deep-single'), 'uses full-width single column when bubble chart has <2 models');
});

test('v0.8.0: bento puzzle spans 5th token bucket across full row, filters TaskStream by engine including antigravity, and sorts by cost', () => {
  const selection = { client: 'all', model: 'all', range: 'today', since: '', until: '' };
  const data = {
    metrics: {
      totalTokens: 500_000, input: 100_000, output: 40_000, reasoning: 10_000, cacheRead: 350_000, cacheWrite: 0, cost: 3.5,
      entries: [
        { client: 'antigravity', model: 'gemini-4-carbon', input: 60_000, output: 20_000, reasoning: 10_000, cacheRead: 210_000, cacheWrite: 0, cost: 2.4 },
        { client: 'codex', model: 'gpt-6.2-astra', input: 40_000, output: 20_000, reasoning: 0, cacheRead: 140_000, cacheWrite: 0, cost: 1.1 },
      ],
    },
    tasks: [
      { client: 'codex', id: 'cdx-1', title: 'Codex Refactor', model: 'gpt-6.2-astra', totalTokens: 320_000, cost: 0.9 },
      { client: 'antigravity', id: 'agy-1', title: 'Antigravity Bento Upgrade', workspaceLabel: 'Talkanything', model: 'gemini-4-carbon', totalTokens: 180_000, cost: 2.6, steps: 24 },
    ],
    meta: {},
  };
  const { render } = setup([selection, selection, data, { clients: ['antigravity', 'codex'], models: [] }]);
  const first = nodes(render());
  const firstText = first.filter(x => typeof x === 'string').join(' ');
  assert.ok(firstText.includes('antigravity (1)'), 'renders per-engine task filter pill for antigravity');
  assert.ok(firstText.includes('codex (1)'), 'renders per-engine task filter pill for codex');
  assert.ok(firstText.includes('$2.60'), 'renders Antigravity task dollar cost');
  assert.ok(firstText.includes('24 steps'), 'renders Antigravity step count');

  // Verify 5th TokenComposition bucket spans full width ('1 / -1') so there is no orphan empty cell
  const fullSpanBucket = first.find(n => n?.type === 'div' && n.props?.style?.gridColumn === '1 / -1' && nodes(n).includes('Cache read'));
  assert.ok(fullSpanBucket, '5th token bucket (Cache read) spans full row in 2-col puzzle grid');

  // Sort by cost puts Antigravity ($2.60) ahead of Codex ($0.90)
  const costSortBtn = first.find(n => n?.type === 'button' && n.children.includes('By cost'));
  assert.ok(costSortBtn);
  costSortBtn.props.onClick();
  const afterSortCards = nodes(render()).filter(n => n?.props?.className === 'tu-task-card');
  assert.ok(nodes(afterSortCards[0]).includes('Antigravity Bento Upgrade'));

  // Clicking antigravity (1) filter shows only Antigravity tasks
  const agyFilterBtn = nodes(render()).find(n => n?.type === 'button' && nodes(n).join('').includes('antigravity (1)'));
  assert.ok(agyFilterBtn);
  agyFilterBtn.props.onClick();
  const filteredCards = nodes(render()).filter(n => n?.props?.className === 'tu-task-card');
  assert.equal(filteredCards.length, 1);
  assert.ok(nodes(filteredCards[0]).includes('Antigravity Bento Upgrade'));
});

test('v0.8.1: QuadrantBubbleMap locks single-row header without wrapping, formats crisp log10 ticks, solves label collisions, and renders floating tooltip on hover', () => {
  const selection = { client: 'all', model: 'all', range: 'today', since: '', until: '' };
  const data = {
    metrics: {
      totalTokens: 660_000_000, input: 40_000_000, output: 10_000_000, reasoning: 5_000_000, cacheRead: 605_000_000, cacheWrite: 0, cost: 265,
      entries: [
        { client: 'antigravity', model: 'gemini-4-carbon', input: 20_000_000, output: 5_000_000, reasoning: 3_000_000, cacheRead: 313_000_000, cacheWrite: 0, cost: 105.7, messageCount: 120 },
        { client: 'codex', model: 'gpt-6.2-astra', input: 18_000_000, output: 4_000_000, reasoning: 2_000_000, cacheRead: 271_000_000, cacheWrite: 0, cost: 156.4, messageCount: 180 },
        { client: 'antigravity', model: 'gemini-4-hydrogen-tiered-high', input: 2_000_000, output: 1_000_000, reasoning: 0, cacheRead: 9_700_000, cacheWrite: 0, cost: 2.38, messageCount: 25 },
      ],
    },
    meta: {},
  };
  const { render } = setup([selection, selection, data, { clients: ['antigravity', 'codex'], models: [] }]);
  const first = nodes(render());
  const text = first.filter(x => typeof x === 'string').join(' ');
  assert.ok(text.includes('Model efficiency map'));
  assert.ok(text.includes('Log tokens × median quadrants'));
  // Clean log10 axis ticks without .00M noise
  assert.ok(first.includes('10M') && first.includes('100M'), 'formats clean log10 ticks 10M / 100M');
  assert.equal(first.includes('100.00M'), false, 'avoids noisy 100.00M tick label');
  // Radial gradient & haloed labels
  assert.ok(first.some(n => n?.type === 'radialGradient'), 'renders luminous radialGradient defs for bubbles');
  assert.ok(first.some(n => n?.type === 'text' && n.props?.className === 'tu-svg-halo'), 'renders haloed SVG text labels');

  // Hovering a bubble opens floating .tu-tip without mutating the header subtitle
  const hydroGroup = first.find(n => n?.type === 'g' && typeof n.props?.onMouseEnter === 'function' && nodes(n).some(s => String(s).includes('gemini-4-hydrogen-tiered-high')));
  assert.ok(hydroGroup);
  hydroGroup.props.onMouseEnter();
  const afterHover = nodes(render());
  assert.ok(afterHover.includes('Log tokens × median quadrants'), 'header subtitle stays static on hover so Cost segmented control never wraps');
  const tip = afterHover.find(n => n?.type === 'div' && String(n.props?.className || '').includes('tu-tip'));
  assert.ok(tip && nodes(tip).includes('gemini-4-hydrogen-tiered-high'), 'renders floating tooltip card on bubble hover');
});

test('v0.9.0: renders multi-ring workspace overview + per-project concentric rings, deduplicates case-variant workspaces, auto-switches today to 24h intraday, and supports expandable cards & B1 collapse', () => {
  const selection = { client: 'all', model: 'all', range: 'today', since: '', until: '' };
  const data = {
    metrics: {
      totalTokens: 494_500_000, input: 18_000_000, output: 6_500_000, reasoning: 3_000_000, cacheRead: 467_000_000, cacheWrite: 0, cost: 128.6,
      entries: [
        { client: 'antigravity', model: 'gemini-4-carbon', input: 10_000_000, output: 3_500_000, reasoning: 2_000_000, cacheRead: 326_000_000, cacheWrite: 0, cost: 105.7, messageCount: 90 },
        { client: 'codex', model: 'gpt-6.2-astra', input: 8_000_000, output: 3_000_000, reasoning: 1_000_000, cacheRead: 141_000_000, cacheWrite: 0, cost: 22.9, messageCount: 60 },
      ],
    },
    daily: [{ date: '2026-11-21', totalTokens: 494_500_000, cost: 128.6 }],
    hourly: [
      { hour: '10:00', totalTokens: 120_000_000, cost: 31.2 },
      { hour: '14:00', totalTokens: 374_500_000, cost: 97.4 },
    ],
    workspaces: [
      { workspaceKey: 'D:/MODXS/CODING/Circuit', label: 'Circuit', totalTokens: 440_840_000, cost: 109.6, taskCount: 11, clients: ['antigravity', 'codex'] },
      { workspaceKey: 'D:/MODXS/CODING/Talkanything', label: 'Talkanything', totalTokens: 52_200_000, cost: 18.48, taskCount: 1, clients: ['antigravity'] },
      { workspaceKey: 'd:/modxs/coding/talkanything', label: 'Talkanything', totalTokens: 1_470_000, cost: 0.55, taskCount: 1, clients: ['dsh'] },
    ],
    tasks: [
      { client: 'antigravity', id: '11e0111e-aaaa', title: 'DAC与带隙-V2', cwd: 'D:/MODXS/CODING/Circuit', workspaceKey: 'D:/MODXS/CODING/Circuit', workspaceLabel: 'Circuit', model: 'gemini-4-carbon', totalTokens: 187_130_000, input: 4_000_000, cacheRead: 180_000_000, output: 2_000_000, reasoning: 1_130_000, cost: 43.85, steps: 2953 },
      { client: 'antigravity', id: '66974ba3-bbbb', title: '日常问题处理', cwd: 'D:/MODXS/CODING/Talkanything', workspaceKey: 'D:/MODXS/CODING/Talkanything', workspaceLabel: 'Talkanything', model: 'gemini-4-carbon', totalTokens: 52_200_000, input: 2_000_000, cacheRead: 49_000_000, output: 800_000, reasoning: 400_000, cost: 18.48, steps: 4678 },
      { client: 'dsh', id: 'dsh-cccc', title: 'DSH辅助会话', cwd: 'd:/modxs/coding/talkanything', workspaceKey: 'd:/modxs/coding/talkanything', workspaceLabel: 'Talkanything', model: 'gpt-6.2-astra', totalTokens: 1_470_000, input: 200_000, cacheRead: 1_200_000, output: 70_000, reasoning: 0, cost: 0.55, turns: 4 },
    ],
    sources: [{ name: 'antigravity', observed: true }, { name: 'codex', observed: true }],
    meta: { trendsAvailable: true, derivedFromBase: true },
  };
  const probe = { candidates: [{ client: 'dsh', kind: 'sessions', status: 'directory-present', path: '/fixture' }] };
  const { render } = setup([selection, selection, data, { clients: ['antigravity', 'codex'], models: ['gemini-4-carbon', 'gpt-6.2-astra'] }, probe]);

  const first = nodes(render());
  const text = first.filter(x => typeof x === 'string').join(' ');

  // 1. Auto-switches `today` to 24h intraday trend instead of a single lonely daily bar
  assert.ok(text.includes('24h intraday trend'), 'auto-switches single-day today view to 24h intraday trend');
  assert.ok(text.includes('@container studio'), 'uses container queries instead of viewport @media');

  // 2. Deduplicates case-variant Talkanything rows into a single 53.67M card & renders dual master rings + per-project concentric rings
  const wsCards = first.filter(n => n?.props?.className === 'tu-ws-row');
  assert.equal(wsCards.length, 2, 'merges 2 case-variant Talkanything workspace rows into 1');
  assert.ok(text.includes('53.67M'), 'sums merged Talkanything tokens (52.20M + 1.47M = 53.67M)');
  assert.ok(text.includes('Card concentric rings'), 'renders dual master rings + concentric ring legend');
  // Each workspace card contains its own 54x54 concentric SVG ring
  assert.ok(wsCards.every(card => nodes(card).some(c => c?.type === 'svg' && c.props?.width === 54)), 'every project card embeds a 54x54 concentric ring');

  // 3. Clicking a task card expands its inline token breakdown drawer
  const firstTaskCard = first.find(n => n?.props?.className === 'tu-task-card');
  assert.ok(firstTaskCard);
  firstTaskCard.props.onClick();
  const afterCardClick = nodes(render()).filter(x => typeof x === 'string').join(' ');
  assert.ok(afterCardClick.includes('ID: 11e0111e-aaaa'), 'expanding a task card reveals session ID and token breakdown');

  // 4. Bug B1 fix: clicking "Hide details" in SourcesDiagnostics collapses details even when sourceProbe is present
  const hideBtn = nodes(render()).find(n => n?.type === 'button' && n.children.includes('Hide details'));
  assert.ok(hideBtn);
  hideBtn.props.onClick();
  const afterHide = nodes(render());
  const diagCollapse = afterHide.filter(n => n?.props?.className === 'tu-collapse').at(-1);
  assert.equal(diagCollapse.props['data-open'], 'false', 'SourcesDiagnostics collapses cleanly when Hide details is clicked');
});

test('v1.0.0: enforces Precision Telemetry DLS tokens & dual Light/Dark palettes, docks top bar outside scroll stage, renders smooth non-bar single-day curves, uses click-to-pin / double-click-to-filter globally, and embeds concentric rings in TaskStream', () => {
  // 1. Design Lint: zero raw #hex outside STUDIO_CSS token block & zero non-DLS fontWeights (650/700/540)
  const lines = code.split('\n');
  const cssEndIdx = lines.findIndex((l, i) => i > 105 && l.trim() === '`;');
  assert.ok(cssEndIdx > 200, 'locates end of STUDIO_CSS');
  const jsLines = lines.slice(cssEndIdx + 1);
  const strayHex = jsLines.filter(l => /#[0-9a-fA-F]{3,8}\b/.test(l) && !l.includes('`#${') && !l.includes('url(#'));
  assert.equal(strayHex.length, 0, `expected 0 raw #hex outside STUDIO_CSS, got: ${strayHex.join(' | ')}`);
  const badWeights = lines.filter(l => /fontWeight:\s*(650|700|540)\b/.test(l));
  assert.equal(badWeights.length, 0, `expected strict 400/500/600 weights only, got: ${badWeights.join(' | ')}`);
  assert.ok(code.includes("[data-tokscale-usage][data-tu-theme='light']") && code.includes("[data-tokscale-usage][data-tu-theme='dark']"), 'defines dedicated Light & Dark cool-mineral palettes');
  assert.ok(code.includes('--tu-cool-1') && code.includes('--tu-cool-6'), 'defines 6-slot low-saturation cool mineral palette');

  // 2. Fixed Top Dock sits outside .tu-scroll-stage so scrolled cards never bleed above top bar
  const selection = { client: 'all', model: 'all', range: 'today', since: '', until: '' };
  const data = {
    metrics: {
      totalTokens: 300_000_000, input: 12_000_000, output: 5_000_000, reasoning: 2_000_000, cacheRead: 281_000_000, cacheWrite: 0, cost: 72.5,
      entries: [
        { client: 'antigravity', model: 'gemini-4-carbon', input: 7_000_000, output: 3_000_000, reasoning: 1_200_000, cacheRead: 180_000_000, cacheWrite: 0, cost: 48.5, messageCount: 64, throughput: { tokensPerSec: 56.0, source: 'agy-transcript', outputNormalized: true } },
        { client: 'codex', model: 'gpt-6.2-astra', input: 5_000_000, output: 2_000_000, reasoning: 800_000, cacheRead: 101_000_000, cacheWrite: 0, cost: 24.0, messageCount: 40, throughput: { tokensPerSec: 21.7, source: 'tokscale', outputNormalized: true } },
      ],
    },
    daily: [{ date: '2026-11-21', totalTokens: 300_000_000, cost: 72.5 }],
    hourly: [
      { hour: '09:00', totalTokens: 60_000_000, cost: 14.5 },
      { hour: '14:00', totalTokens: 160_000_000, cost: 38.0 },
      { hour: '19:00', totalTokens: 80_000_000, cost: 20.0 },
    ],
    heatmap: [
      { date: '2026-11-20', tokens: 120_000_000, cost: 28.0, messages: 30, intensity: 2 },
      { date: '2026-11-21', tokens: 300_000_000, cost: 72.5, messages: 74, intensity: 4 },
    ],
    workspaces: [
      { workspaceKey: 'D:/MODXS/CODING/Circuit', label: 'Circuit', totalTokens: 210_000_000, cost: 52.0, taskCount: 3, clients: ['antigravity', 'codex'] },
      { workspaceKey: 'D:/MODXS/CODING/Talkanything', label: 'Talkanything', totalTokens: 90_000_000, cost: 20.5, taskCount: 1, clients: ['antigravity'] },
    ],
    tasks: [
      { client: 'antigravity', id: 'agy-t1', title: 'Precision DLS Upgrade', cwd: 'D:/MODXS/CODING/Talkanything', workspaceKey: 'D:/MODXS/CODING/Talkanything', model: 'gemini-4-carbon', totalTokens: 90_000_000, cacheRead: 84_000_000, input: 4_000_000, output: 1_500_000, reasoning: 500_000, cost: 20.5, outputTps: 56.0, steps: 88 },
      { client: 'codex', id: 'cdx-t2', title: 'Circuit Verification', cwd: 'D:/MODXS/CODING/Circuit', workspaceKey: 'D:/MODXS/CODING/Circuit', model: 'gpt-6.2-astra', totalTokens: 210_000_000, cacheRead: 195_000_000, input: 10_000_000, output: 3_500_000, reasoning: 1_500_000, cost: 52.0, outputTps: 21.7, turns: 16 },
    ],
    meta: { trendsAvailable: true, derivedFromBase: true },
  };

  const { render, states } = setup([selection, selection, data, { clients: ['antigravity', 'codex'], models: ['gemini-4-carbon', 'gpt-6.2-astra'] }]);
  const rootTree = render();
  assert.equal(rootTree.type, 'main');
  const directChildren = rootTree.children.filter(Boolean);
  assert.equal(directChildren[1].props.className, 'tu-top-dock', 'command bar is a fixed top dock above scroll container');
  assert.equal(directChildren[2].props.className, 'tu-scroll-stage', 'scrollable stage sits strictly below top dock');

  const all = nodes(rootTree);
  const text = all.filter(x => typeof x === 'string').join(' ');

  // 3. Single-day `today` renders smooth cubic Bezier curve (`C `) and ZERO vertical bar rects
  assert.equal(all.some(n => n?.type === 'rect' && n.props?.className === 'tu-bar'), false, 'single-day view never uses vertical bar chart');
  assert.ok(all.some(n => n?.type === 'path' && String(n.props?.d || '').includes(' C ')), 'single-day 24h view renders smooth cubic spline curve');

  // 4. TaskStream renders Top Overview Dual Rings (72x72) + Per-Task 54x54 Concentric Dual Rings
  assert.ok(text.includes('Per-task concentric rings'), 'renders TaskStream overview ring legend');
  const taskCards = all.filter(n => n?.props?.className === 'tu-task-card');
  assert.equal(taskCards.length, 2);
  assert.ok(taskCards.every(card => nodes(card).some(c => c?.type === 'svg' && c.props?.width === 54)), 'every task card embeds a 54x54 concentric dual ring');
  assert.ok(text.includes('56.0 tok/s'), 'displays Antigravity task throughput');

  // 5. Global Click-to-Pin vs Double-Click-to-Filter: single-clicking a workspace card pins without filtering; double-clicking filters TaskStream
  const circuitWsBtn = all.find(n => n?.props?.className === 'tu-ws-row' && nodes(n).includes('Circuit'));
  assert.ok(circuitWsBtn);
  circuitWsBtn.props.onClick();
  // Single click did NOT narrow TaskStream (still 2 task cards)
  assert.equal(nodes(render()).filter(n => n?.props?.className === 'tu-task-card').length, 2, 'single click pins inspection without filtering tasks');
  // Double click applies workspace filter (narrows TaskStream to 1 Circuit card)
  circuitWsBtn.props.onDoubleClick();
  assert.equal(nodes(render()).filter(n => n?.props?.className === 'tu-task-card').length, 1, 'double click filters TaskStream by project');

  // Single-clicking a heatmap cell pins readout without mutating root `filters` (states[0]), whereas double-click drills to that day
  const heatCell = nodes(render()).find(n => n?.type === 'button' && String(n.props?.className || '').includes('tu-heat-cell') && String(n.props?.['aria-label'] || '').startsWith('2026-11-20'));
  assert.ok(heatCell);
  heatCell.props.onClick();
  assert.equal(states[0].range, 'today', 'single-clicking heatmap cell pins readout without jumping global date filter');
  assert.ok(nodes(render()).filter(x => typeof x === 'string').join(' ').includes('📌 2026-11-20'), 'single-click shows pinned date readout');

  // 6. Single-day custom window with NO hourly data still avoids a 1-bar histogram and renders Single-day usage profile
  const customSingleDay = { client: 'all', model: 'all', range: 'custom', since: '2026-10-05', until: '2026-10-05' };
  const singleDayNoHourly = { ...data, hourly: [], daily: [{ date: '2026-10-05', totalTokens: 45_000_000, cost: 9.2, byClient: { antigravity: 45_000_000 } }] };
  const noHourlyNodes = nodes(setup([customSingleDay, customSingleDay, singleDayNoHourly, { clients: ['antigravity'], models: [] }]).render());
  assert.equal(noHourlyNodes.some(n => n?.type === 'rect' && n.props?.className === 'tu-bar'), false, 'historical single day without hourly data also avoids 1-bar chart');
  assert.ok(noHourlyNodes.includes('Single-day usage profile'), 'renders Single-day usage profile ring view');
});

test('supports Day/Week/Month trend granularity aggregation and adaptive zoomed Cache % Y-axis', () => {
  const allSel = { client: 'all', model: 'all', range: 'all', since: '', until: '' };
  const multiDaily = [
    { date: '2026-10-28', totalTokens: 100_000_000, input: 4_000_000, cacheRead: 95_000_000, cacheWrite: 0, output: 1_000_000, cost: 12.0, byClient: { antigravity: 100_000_000 } },
    { date: '2026-10-29', totalTokens: 120_000_000, input: 3_600_000, cacheRead: 115_200_000, cacheWrite: 0, output: 1_200_000, cost: 14.0, byClient: { antigravity: 120_000_000 } },
    { date: '2026-11-04', totalTokens: 140_000_000, input: 5_600_000, cacheRead: 133_000_000, cacheWrite: 0, output: 1_400_000, cost: 16.0, byClient: { codex: 140_000_000 } },
    { date: '2026-11-05', totalTokens: 160_000_000, input: 4_800_000, cacheRead: 153_600_000, cacheWrite: 0, output: 1_600_000, cost: 18.0, byClient: { codex: 160_000_000 } },
    { date: '2026-11-12', totalTokens: 180_000_000, input: 7_200_000, cacheRead: 171_000_000, cacheWrite: 0, output: 1_800_000, cost: 20.0, byClient: { antigravity: 180_000_000 } },
  ];
  const allData = {
    metrics: { totalTokens: 700_000_000, input: 25_200_000, output: 7_000_000, reasoning: 0, cacheRead: 667_800_000, cacheWrite: 0, cost: 80.0, entries: [] },
    daily: multiDaily,
    hourly: [],
    heatmap: [],
    workspaces: [],
    tasks: [],
    meta: { trendsAvailable: true },
  };
  const { render } = setup([allSel, allSel, allData, { clients: ['antigravity', 'codex'], models: [] }]);

  // 1. Default Daily view shows Day / Week / Month granularity toggle
  const dayTree = nodes(render());
  const weekBtn = dayTree.find(n => n?.type === 'button' && n.children.includes('Week'));
  const monthBtn = dayTree.find(n => n?.type === 'button' && n.children.includes('Month'));
  assert.ok(weekBtn && monthBtn, 'renders Week and Month granularity buttons in multi-day view');

  // 2. Switch to Week -> aggregates into weekly buckets
  weekBtn.props.onClick();
  const weekText = nodes(render()).filter(x => typeof x === 'string').join(' ');
  assert.ok(weekText.includes('Weekly usage & spend trend'), 'switches title to Weekly usage & spend trend');

  // 3. Switch to Month -> aggregates into 2026-10 and 2026-11 buckets
  const monthBtn2 = nodes(render()).find(n => n?.type === 'button' && n.children.includes('Month'));
  monthBtn2.props.onClick();
  const monthText = nodes(render()).filter(x => typeof x === 'string').join(' ');
  assert.ok(monthText.includes('Monthly usage & spend trend'), 'switches title to Monthly usage & spend trend');
  assert.ok(monthText.includes('2026-10') && monthText.includes('2026-11'), 'renders YYYY-MM month labels on X-axis');

  // 4. Switch to Cache % -> adaptive zoomed Y-axis (not 0%..100%)
  const cacheBtn = nodes(render()).find(n => n?.type === 'button' && n.children.includes('Cache %'));
  assert.ok(cacheBtn);
  cacheBtn.props.onClick();
  const cacheTree = nodes(render());
  const yLabels = cacheTree
    .filter(n => n?.type === 'text' && String(n.props?.className || '').includes('tu-axis-text') && String(n.children[0] || '').endsWith('%'))
    .map(n => n.children[0]);
  assert.equal(yLabels.length, 5, 'renders 5 percentage Y-axis tick labels');
  assert.equal(yLabels.includes('0%'), false, `expected zoomed Y-axis above 0%, got: ${yLabels.join(', ')}`);
  assert.equal(yLabels.includes('100%'), false, `expected zoomed Y-axis below 100%, got: ${yLabels.join(', ')}`);
});

test('prefers today hourly log sum over multi-day session-cumulative fallback and suppresses fake -100% delta while syncing', () => {
  const todaySel = { client: 'all', model: 'all', range: 'today', since: '', until: '' };
  const data = {
    metrics: { totalTokens: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0, entries: [] },
    hourly: [
      { hour: '02:00', totalTokens: 107_400_000, cost: 8.5 },
      { hour: '12:00', totalTokens: 152_600_000, cost: 12.0 },
    ],
    periodDelta: { tokenDeltaPct: -1, costDeltaPct: -1 },
    fallback: { basis: 'session-cumulative', totalTokens: 3_060_000_000, sessionCount: 27, clients: ['antigravity', 'codex'], entries: [] },
    workspaces: [{ workspaceKey: 'D:/MODXS/CODING/Talkanything', label: 'Talkanything', totalTokens: 2_660_000_000, cost: 821.5, taskCount: 27, clients: ['antigravity', 'codex'] }],
    tasks: [],
    meta: { progress: { active: true, completed: 0, total: 5, currentClients: ['dsh', 'antigravity', 'claude'] } },
  };
  const all = nodes(setup([todaySel, todaySel, data, { clients: ['antigravity', 'codex'], models: [] }]).render());
  const text = all.filter(x => typeof x === 'string').join(' ');
  assert.ok(text.includes('≈ 260.00M'), 'hero token card uses today hourly log sum instead of 3.06B session cumulative');
  assert.ok(text.includes('≈ $20.5'), 'hero cost card uses today hourly log cost instead of $0.00');
  assert.equal(text.includes('▼ 100.0%'), false, 'suppresses fake -100.0% delta while scan is incomplete');
  assert.ok(text.includes('Δ pending'), 'shows Δ pending badge while scan is incomplete');
  assert.ok(text.includes('Session cumulative (not single-day)'), 'labels workspace leaderboard as session cumulative');
});

test('shows one-click Today home button next to Back and cleanly resets filters, workspaceFilter, and history', () => {
  const modifiedSel = { client: 'codex', model: 'gpt-6.2-astra', range: 'month', since: '', until: '' };
  const prevSel = { client: 'all', model: 'all', range: 'week', since: '', until: '' };
  const data = {
    metrics: { totalTokens: 1000, input: 800, output: 200, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0.1, entries: [{ client: 'codex', model: 'gpt-6.2-astra', input: 800, output: 200 }] },
    workspaces: [{ workspaceKey: 'D:/MODXS/CODING/Talkanything', label: 'Talkanything', totalTokens: 1000, cost: 0.1, taskCount: 1, clients: ['codex'] }],
    tasks: [{ client: 'codex', id: 't-1', title: 'Task', workspaceKey: 'D:/MODXS/CODING/Talkanything', totalTokens: 1000 }],
    meta: { derivedFromBase: true },
  };
  // Pre-seed states including navHistory (hook index depends on state order, so transition via click instead)
  const { render, states } = setup([{ client: 'all', model: 'all', range: 'today', since: '', until: '' }, { client: 'all', model: 'all', range: 'today', since: '', until: '' }, data, { clients: ['codex'], models: ['gpt-6.2-astra'] }]);

  // Initial Today view should NOT show Today/Reset pill
  const initNodes = nodes(render());
  assert.equal(initNodes.some(n => n?.type === 'button' && n.children.includes('⌂ Today')), false, 'hides Today button on clean initial view');

  // Switch range to This month (populates navHistory and changes range away from today)
  const monthBtn = initNodes.find(n => n?.type === 'button' && n.children.includes('This month'));
  assert.ok(monthBtn);
  monthBtn.props.onClick();

  const afterMonth = nodes(render());
  const backBtn = afterMonth.find(n => n?.type === 'button' && n.children.includes('← Back'));
  const todayBtn = afterMonth.find(n => n?.type === 'button' && n.children.includes('⌂ Today'));
  assert.ok(backBtn && todayBtn, 'renders both ← Back and ⌂ Today together after navigation');
  assert.equal(states[0].range, 'month');

  // Double-click workspace card to set workspaceFilter too
  const wsBtn = afterMonth.find(n => n?.props?.className === 'tu-ws-row');
  wsBtn.props.onDoubleClick();
  assert.ok(nodes(render()).filter(x => typeof x === 'string').join(' ').includes('Tasks project: Talkanything'));

  // Click ⌂ Today -> resets filters to today/all/all, clears workspaceFilter, and clears navHistory (neither Back nor Today remains)
  const todayBtn2 = nodes(render()).find(n => n?.type === 'button' && n.children.includes('⌂ Today'));
  todayBtn2.props.onClick();
  assert.deepEqual(states[0], { client: 'all', model: 'all', range: 'today', since: '', until: '' });

  const afterHome = nodes(render());
  assert.equal(afterHome.some(n => n?.type === 'button' && n.children.includes('← Back')), false, 'clears Back history on Today reset');
  assert.equal(afterHome.some(n => n?.type === 'button' && n.children.includes('⌂ Today')), false, 'hides Today button after returning home');
  assert.equal(afterHome.filter(x => typeof x === 'string').join(' ').includes('Tasks project: Talkanything'), false, 'clears workspace filter on Today reset');
});

test('renders UsageCalendarCard with monthly cells, month navigation, direct date input, and 1-click day jump', () => {
  const selection = { client: 'all', model: 'all', range: 'today', since: '', until: '' };
  const data = {
    metrics: { totalTokens: 50_000_000, input: 4_000_000, output: 1_000_000, reasoning: 0, cacheRead: 45_000_000, cacheWrite: 0, cost: 6.5, entries: [] },
    calendarDays: [
      { date: '2026-10-15', totalTokens: 20_000_000, tokens: 20_000_000, cost: 3.2, messages: 12, intensity: 2 },
      { date: '2026-11-12', totalTokens: 80_000_000, tokens: 80_000_000, cost: 11.4, messages: 34, intensity: 3 },
      { date: '2026-11-18', totalTokens: 120_000_000, tokens: 120_000_000, cost: 18.0, messages: 48, intensity: 4 },
    ],
    heatmap: [{ date: '2026-11-18', tokens: 120_000_000, cost: 18.0, messages: 48, intensity: 4 }],
    daily: [{ date: '2026-11-18', totalTokens: 120_000_000, cost: 18.0 }],
    meta: { trendsAvailable: true, sinceDate: '2026-11-18', untilDate: '2026-11-18' },
  };
  const { render, states } = setup([selection, selection, data, { clients: [], models: [] }]);
  const first = nodes(render());
  const text = first.filter(x => typeof x === 'string').join(' ');
  assert.ok(text.includes('Usage calendar'), 'renders Usage calendar card');
  assert.ok(text.includes('2026-11'), 'defaults calendar view to active month 2026-11');
  assert.ok(text.includes('80.00M') && text.includes('$11.4'), 'displays per-day token & cost on calendar cell');

  // 1-click on 2026-11-12 jumps directly to custom single day
  const calCell12 = first.find(n => n?.type === 'button' && String(n.props?.className || '').includes('tu-cal-cell') && String(n.props?.['aria-label'] || '').startsWith('2026-11-12'));
  assert.ok(calCell12);
  calCell12.props.onClick();
  assert.deepEqual(states[0], { client: 'all', model: 'all', range: 'custom', since: '2026-11-12', until: '2026-11-12' });

  // Clicking Previous month button switches calendar to 2026-10 and shows 2026-10-15 usage
  const prevMoBtn = nodes(render()).find(n => n?.type === 'button' && n.props?.['aria-label'] === 'Previous month');
  assert.ok(prevMoBtn);
  prevMoBtn.props.onClick();
  const octNodes = nodes(render());
  const octText = octNodes.filter(x => typeof x === 'string').join(' ');
  assert.ok(octText.includes('2026-10'), 'switches view to previous month 2026-10');
  assert.ok(octText.includes('20.00M') && octText.includes('$11.4') === false && octText.includes('$3.2'), 'shows historical October day tokens & cost beyond 56-day heatmap');
});

test('trend chart maps pointer coordinates accurately without double-subtracting padL and avoids overlapping x-axis ticks', () => {
  // Build 17 weekly buckets across 119 days (reproduces 17-bar weekly view where last two ticks previously overlapped)
  const daily = [];
  const start = Date.UTC(2026, 7, 17); // 2026-08-17 (Monday)
  for (let i = 0; i < 119; i++) {
    const dt = new Date(start + i * 86400_000).toISOString().slice(0, 10);
    daily.push({ date: dt, totalTokens: 1_000_000 + i * 1000, cost: 1.5, messages: 10, byClient: { codex: 1_000_000 } });
  }
  const selection = { client: 'all', model: 'all', range: 'all', since: '', until: '' };
  const data = {
    metrics: { totalTokens: 150_000_000, input: 100_000_000, output: 10_000_000, reasoning: 0, cacheRead: 40_000_000, cacheWrite: 0, cost: 180, entries: [{ client: 'codex', model: 'm1', input: 100_000_000, output: 10_000_000 }] },
    daily,
    meta: { trendsAvailable: true, derivedFromBase: true },
  };
  const { render } = setup([selection, selection, data, { clients: ['codex'], models: ['m1'] }]);

  // Switch granularity from Day -> Week
  const initNodes = nodes(render());
  const weekBtn = initNodes.find(n => n?.type === 'button' && n.children.includes('Week'));
  assert.ok(weekBtn, 'renders Week granularity toggle');
  weekBtn.props.onClick();

  const weekNodes = nodes(render());
  const hitRect = weekNodes.find(n => n?.type === 'rect' && typeof n.props?.onPointerMove === 'function');
  assert.ok(hitRect, 'renders pointer surface rect');

  // Simulate plot rect starting at screen left=152 (e.g. svg left=100 + padL=52) with rendered plot width=592 (W=660 - 52 - 16)
  const rectLeft = 152;
  const rectWidth = 592;
  const totalSlots = 17;
  const slotW = rectWidth / totalSlots;

  // Hovering on the leftmost slot (index 0, center = rectLeft + 0.5 * slotW) MUST select index 0 (not null from subtracting padL twice!)
  hitRect.props.onClick({
    clientX: rectLeft + 0.5 * slotW,
    currentTarget: { getBoundingClientRect: () => ({ left: rectLeft, width: rectWidth }) },
  });
  const afterFirst = nodes(render());
  const tipFirst = afterFirst.find(n => n?.props?.className === 'tu-tip');
  assert.ok(nodes(tipFirst).filter(x => typeof x === 'string').join(' ').includes('2026-08-17'), 'clicking slot 0 center pins slot 0 (2026-08-17)');

  // Hovering on slot 11 center MUST select slot 11 (2026-11-02 ~ 2026-11-08) AND crosshair x matches slot 11 center
  hitRect.props.onClick({
    clientX: rectLeft + (11 + 0.5) * slotW,
    currentTarget: { getBoundingClientRect: () => ({ left: rectLeft, width: rectWidth }) },
  });
  const afterSlot11 = nodes(render());
  const tip11 = afterSlot11.find(n => n?.props?.className === 'tu-tip');
  const crosshair11 = afterSlot11.find(n => n?.props?.className === 'tu-crosshair');
  assert.ok(nodes(tip11).filter(x => typeof x === 'string').join(' ').includes('2026-11-02'), 'clicking slot 11 center pins slot 11 (2026-11-02)');
  const expectedX = Math.round(52 + (11 + 0.5) * slotW);
  assert.equal(crosshair11.props.style.transform, `translate3d(${expectedX}px, 0, 0)`, 'crosshair aligns to exact center of slot 11');

  // Verify X-axis tick labels do not crowd/overlap near the right edge
  const svg = weekNodes.find(n => n?.type === 'svg' && String(n.props?.['aria-label'] || '').includes('trend'));
  const xTickTexts = nodes(svg).filter(n => n?.type === 'text' && n.props?.y === Number(svg.props.height) - 5);
  assert.ok(xTickTexts.length >= 2, 'renders x-axis tick labels');
  for (let i = 1; i < xTickTexts.length; i++) {
    const gap = Number(xTickTexts[i].props.x) - Number(xTickTexts[i - 1].props.x);
    assert.ok(gap >= 52, `x-axis ticks ${i - 1} and ${i} must be separated by >= 52px (got ${gap.toFixed(1)}px)`);
  }
});

test('U1+P1: deduplicates dark palette tokens, isolates below-the-fold sections, groups calendar controls, and separates active filter ribbon', () => {
  // Single-source DARK_PALETTE_VARS (no duplicated --tu-s0: #0b1018 dark palette copies)
  const darkCanvasMatches = code.match(/--tu-s0:\s*#0b1018/g) || [];
  assert.equal(darkCanvasMatches.length, 1, 'dark palette defined once in DARK_PALETTE_VARS');

  // Below-the-fold containment + fallback + visibility-aware polling
  assert.ok(code.includes('.tu-tri') && code.includes('contain-intrinsic-size: auto 320px'), 'applies content-visibility containment to below-fold .tu-tri');
  assert.ok(code.includes('.tu-cal-sec') && code.includes('@supports not (content-visibility: auto)'), 'applies containment fallback for .tu-cal-sec');
  assert.ok(code.includes("document.visibilityState === 'hidden'"), 'pauses 1.2s polling while tab is hidden');

  // Active filter ribbon renders ONLY when filters are active, keeping default top dock single-row
  const defaultSel = { client: 'all', model: 'all', range: 'today', since: '', until: '' };
  const data = {
    metrics: { totalTokens: 50_000, input: 40_000, output: 10_000, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0.2, entries: [] },
    calendarDays: [{ date: '2026-12-09', tokens: 50_000, cost: 0.2, messages: 1, intensity: 2 }],
    meta: { trendsAvailable: true, sinceDate: '2026-12-09', untilDate: '2026-12-09' },
  };
  const cleanNodes = nodes(setup([defaultSel, defaultSel, data, { clients: ['codex'], models: [] }]).render());
  assert.equal(cleanNodes.some(n => n?.props?.className === 'tu-filter-ribbon'), false, 'hides filter ribbon on clean default view');
  assert.ok(cleanNodes.some(n => n?.props?.className === 'tu-cal-cluster'), 'groups calendar header actions into compact clusters');

  const filteredSel = { client: 'codex', model: 'all', range: 'today', since: '', until: '' };
  const filteredNodes = nodes(setup([filteredSel, filteredSel, data, { clients: ['codex'], models: [] }]).render());
  assert.ok(filteredNodes.some(n => n?.props?.className === 'tu-filter-ribbon'), 'shows dedicated filter ribbon when a filter chip is active');
});

test('single-day view defaults to 24h smooth curve and switches cleanly to 24h Agent stacked, cumulative, and cache hit views', () => {
  const todaySel = { client: 'all', model: 'all', range: 'today', since: '', until: '' };
  const hourly = Array.from({ length: 24 }, (_, i) => {
    const hour = `${String(i).padStart(2, '0')}:00`;
    if (i === 9) {
      return { hour, input: 4_000_000, output: 2_000_000, cacheRead: 54_000_000, cacheWrite: 0, reasoning: 0, totalTokens: 60_000_000, cost: 14.5, byClient: { antigravity: 40_000_000, codex: 20_000_000 } };
    }
    if (i === 14) {
      return { hour, input: 10_000_000, output: 6_000_000, cacheRead: 144_000_000, cacheWrite: 0, reasoning: 0, totalTokens: 160_000_000, cost: 38.0, byClient: { antigravity: 100_000_000, codex: 60_000_000 } };
    }
    return { hour, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, cost: 0, byClient: {} };
  });
  const data = {
    metrics: {
      totalTokens: 220_000_000, input: 14_000_000, output: 8_000_000, reasoning: 0, cacheRead: 198_000_000, cacheWrite: 0, cost: 52.5, messages: 64,
      entries: [
        { client: 'antigravity', model: 'gemini-4-carbon', input: 9_000_000, output: 5_000_000, reasoning: 0, cacheRead: 126_000_000, cacheWrite: 0, cost: 34.0, messageCount: 40 },
        { client: 'codex', model: 'gpt-6.2-astra', input: 5_000_000, output: 3_000_000, reasoning: 0, cacheRead: 72_000_000, cacheWrite: 0, cost: 18.5, messageCount: 24 },
      ],
    },
    daily: [{ date: '2026-12-20', totalTokens: 220_000_000, cost: 52.5, byClient: { antigravity: 140_000_000, codex: 80_000_000 } }],
    hourly,
    heatmap: [],
    workspaces: [],
    tasks: [],
    meta: { trendsAvailable: true, derivedFromBase: true, sinceDate: '2026-12-20', untilDate: '2026-12-20' },
  };

  const { render } = setup([todaySel, todaySel, data, { clients: ['antigravity', 'codex'], models: [] }]);

  // 1. Default single-day renders smooth 24h curve AND shows mode switcher (Stacked / 24h / Cumulative / Cache %)
  const initialNodes = nodes(render());
  assert.equal(initialNodes.some(n => n?.type === 'rect' && String(n.props?.className || '').includes('tu-bar')), false, 'default single-day uses smooth 24h curve with zero vertical bars');
  const stackedBtn = initialNodes.find(n => n?.type === 'button' && n.children.includes('Stacked'));
  const hourlyBtn = initialNodes.find(n => n?.type === 'button' && n.children.includes('24h'));
  const cumBtn = initialNodes.find(n => n?.type === 'button' && n.children.includes('Cumulative'));
  const cacheBtn = initialNodes.find(n => n?.type === 'button' && n.children.includes('Cache %'));
  assert.ok(stackedBtn && hourlyBtn && cumBtn && cacheBtn, 'single-day view renders all 4 24h mode switcher buttons');

  // 2. Switch to Stacked -> renders 24h per-Agent stacked bars + Agent legend toggle
  stackedBtn.props.onClick();
  const stackedNodes = nodes(render());
  const stackedText = stackedNodes.filter(x => typeof x === 'string').join(' ');
  assert.ok(stackedText.includes('24h Agent stacked usage'), 'switches heading to 24h Agent stacked usage');
  const agyBars = stackedNodes.filter(n => n?.type === 'rect' && n.props?.['data-agent-tone'] === 'antigravity');
  const codexBars = stackedNodes.filter(n => n?.type === 'rect' && n.props?.['data-agent-tone'] === 'codex');
  assert.equal(agyBars.length, 2, 'renders antigravity stacked bar segments across active hours');
  assert.equal(codexBars.length, 2, 'renders codex stacked bar segments across active hours');

  // Interactive legend toggle hides codex series in 24h stacked view
  const codexLegendBtn = stackedNodes.find(n => n?.type === 'button' && n.props?.title === 'Click to toggle series visibility' && n.children.includes('codex'));
  assert.ok(codexLegendBtn, 'renders interactive Agent legend toggle in 24h stacked mode');
  codexLegendBtn.props.onClick();
  const afterHideNodes = nodes(render());
  assert.equal(afterHideNodes.filter(n => n?.type === 'rect' && n.props?.['data-agent-tone'] === 'codex').length, 0, 'hides codex segments when toggled off');
  assert.equal(afterHideNodes.filter(n => n?.type === 'rect' && n.props?.['data-agent-tone'] === 'antigravity').length, 2, 'keeps antigravity segments visible');

  // 3. Switch to Cumulative & Cache % -> both operate on 24h series without collapsing to Single-day usage profile
  const cumBtn2 = afterHideNodes.find(n => n?.type === 'button' && n.children.includes('Cumulative'));
  cumBtn2.props.onClick();
  const cumText = nodes(render()).filter(x => typeof x === 'string').join(' ');
  assert.ok(cumText.includes('24h cumulative spend'), 'switches to 24h cumulative spend');
  assert.equal(cumText.includes('Single-day usage profile'), false, 'never falls back to static ring when hourly data exists');

  const cacheBtn2 = nodes(render()).find(n => n?.type === 'button' && n.children.includes('Cache %'));
  cacheBtn2.props.onClick();
  const cacheNodes = nodes(render());
  const cacheText = cacheNodes.filter(x => typeof x === 'string').join(' ');
  assert.ok(cacheText.includes('24h cache hit rate'), 'switches to 24h cache hit rate');
  assert.equal(cacheNodes.filter(n => n?.type === 'circle' && n.props?.r === 2.5).length, 2, 'plots cache hit points strictly on active hours (ignores 22 zero-token sleeping hours)');

  // 4. Switch back to 24h -> restores smooth cubic spline curve with zero vertical bars
  const hourlyBtn2 = cacheNodes.find(n => n?.type === 'button' && n.children.includes('24h'));
  hourlyBtn2.props.onClick();
  const backNodes = nodes(render());
  assert.equal(backNodes.some(n => n?.type === 'rect' && String(n.props?.className || '').includes('tu-bar')), false, 'switching back to 24h removes stacked bars');
  assert.ok(backNodes.some(n => n?.type === 'path' && String(n.props?.d || '').includes(' C ')), 'restores smooth 24h spline curve');
});

test('health-audit P1/P2 UI guards: hides empty tok/s tabs, highlights Today/Yesterday on calendar, exposes TaskCard keyboard a11y, and adapts MA legend', () => {
  const yestSel = { client: 'all', model: 'all', range: 'yesterday', since: '', until: '' };
  const noTpData = {
    metrics: {
      totalTokens: 100_000, input: 10_000, output: 5_000, reasoning: 0, cacheRead: 85_000, cacheWrite: 0, cost: 1.5, messages: 4,
      entries: [{ client: 'codex', model: 'gpt-6.3-astra', input: 10_000, output: 5_000, reasoning: 0, cacheRead: 85_000, cacheWrite: 0, cost: 1.5, messageCount: 4 }],
    },
    daily: [{ date: '2026-12-19', totalTokens: 100_000, cost: 1.5, byClient: { codex: 100_000 } }],
    hourly: [],
    calendarDays: [{ date: '2026-12-19', tokens: 100_000, cost: 1.5, messages: 4, intensity: 3 }],
    heatmap: [{ date: '2026-12-19', tokens: 100_000, cost: 1.5, messages: 4, intensity: 3 }],
    workspaces: [],
    tasks: [{ client: 'codex', id: 't-1', title: 'Audit fix', cwd: 'D:/work/app', workspaceKey: 'D:/work/app', model: 'gpt-6.3-astra', totalTokens: 100_000, cost: 1.5, input: 10_000, output: 5_000, cacheRead: 85_000, outputTps: null }],
    meta: { trendsAvailable: true, derivedFromBase: true, sinceDate: '2026-12-19', untilDate: '2026-12-19' },
  };
  const noTpNodes = nodes(setup([yestSel, yestSel, noTpData, { clients: ['codex'], models: ['gpt-6.3-astra'] }]).render());
  assert.equal(noTpNodes.some(n => n?.type === 'button' && n.children.includes('tok/s')), false, 'hides ModelRanking tok/s tab when no model has throughput');
  assert.equal(noTpNodes.some(n => n?.type === 'button' && n.children.includes('By speed')), false, 'hides TaskStream By speed sort when no task has outputTps');
  const dateInput = noTpNodes.find(n => n?.type === 'input' && n.props?.type === 'date');
  assert.equal(dateInput?.props?.value, '2026-12-19', 'UsageCalendarCard highlights and binds Yesterday preset date');
  const taskCard = noTpNodes.find(n => n?.props?.className === 'tu-task-card');
  assert.equal(taskCard?.props?.role, 'button', 'TaskCard exposes keyboard button role');
  assert.equal(taskCard?.props?.tabIndex, 0, 'TaskCard is keyboard focusable');
  assert.equal(taskCard?.props?.['aria-expanded'], false, 'TaskCard exposes aria-expanded state');

  // With throughput present, both ModelRanking tok/s and TaskStream By speed appear
  const withTpData = {
    ...noTpData,
    metrics: {
      ...noTpData.metrics,
      entries: [{ ...noTpData.metrics.entries[0], throughput: { tokensPerSec: 120, timedTokens: 5000, totalDurationMs: 41666, outputNormalized: true, source: 'codex-native' } }],
    },
    tasks: [{ ...noTpData.tasks[0], outputTps: 120 }],
  };
  const withTpNodes = nodes(setup([yestSel, yestSel, withTpData, { clients: ['codex'], models: ['gpt-6.3-astra'] }]).render());
  assert.ok(withTpNodes.some(n => n?.type === 'button' && n.children.includes('tok/s')), 'shows ModelRanking tok/s tab when throughput exists');
  assert.ok(withTpNodes.some(n => n?.type === 'button' && n.children.includes('By speed')), 'shows TaskStream By speed sort when task throughput exists');
});






