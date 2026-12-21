import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { apply } from '../index.mjs';
import { buildArgs, extractPerformance } from '../lib/tokscale.mjs';
import {
  Store, sliceGraphReport, buildHeatmap, buildCalendarDays, computePeriodDelta, deriveHourlyWindow, mergeHourlySupplement, attachThroughput, todayDateLocal, shiftDateLocal, resolveDateWindow,
} from '../lib/store.mjs';
import { collectTaskUsage } from '../lib/tasks.mjs';
import { parseSnapshot } from '../lib/tui-cache.mjs';

const workRoot = fileURLToPath(new URL('./.work/v3-analytics/', import.meta.url));
fs.mkdirSync(workRoot, { recursive: true });
const quiet = { info() {}, warn() {}, error() {} };

function makeHome() {
  const dir = fs.mkdtempSync(path.join(workRoot, 'home-'));
  process.env.DSH_HOME = dir;
  process.env.CODEX_HOME = path.join(dir, '.codex');
  process.env.TOKSCALE_CONFIG_DIR = dir;
  return dir;
}

test('TUI snapshot replaces stale days, reconciles model totals and respects scope without scanning', async t => {
  const dir = makeHome();
  const today = todayDateLocal(), yesterday = shiftDateLocal(today, -1);
  const store = new Store({}, quiet, { runView: () => assert.fail('unexpected scan') });
  t.after(() => store.dispose());
  store.setScope({ enabledClients: ['antigravity', 'codex', 'dsh'] });
  const row = (name, input, messages) => [name, { tokens: { input }, models: [
    ['model', { provider: 'local', tokens: { input }, cost: 0, messages }],
  ] }];
  const daily = [
    { date: today, tokens: { input: 1100302088 }, messageCount: 4350, sourceBreakdown: [
      row('antigravity-extension', 904056565, 3199), row('codex', 195912088, 1149), row('dsh', 333435, 2)] },
    { date: yesterday, tokens: { input: 123 }, messageCount: 2, sourceBreakdown: [row('codex', 100, 1), row('zcode', 23, 1)] },
  ];
  const timestamp = Date.now() - 1000;
  const cache = { schemaVersion: 11, timestamp, enabledClients: ['antigravity-extension','antigravity-cli','codex','dsh','zcode'],
    reportScope: { since: null, until: null, year: null }, includeSynthetic: false, data: { daily, totalTokens: 1100302211, undatedTokens: 0 } };
  fs.mkdirSync(path.join(dir, 'cache'));
  assert.equal(parseSnapshot({ ...cache, reportScope: { since: today } }, ['codex']), null);
  assert.equal(parseSnapshot(cache, ['claude']), null);
  assert.equal(parseSnapshot({ ...cache, data: { ...cache.data, totalTokens: 1 } }, ['codex']), null);
  fs.writeFileSync(path.join(dir, 'cache', 'tui-data-cache.json'), JSON.stringify(cache));
  store._base.graph60d = { contributions: [today,yesterday].map(date => ({ date, clients: [
    { client: 'antigravity-extension', modelId: 'old', tokens: { input: 381879499 }, messages: 1400 },
  ] })) };
  store._base.clientScan.antigravity = { error: 'timeout', errorAt: timestamp - 1 };
  const q = await store.query({ includeRich: true, cacheOnly: true, range: 'today' });
  assert.equal(q.metrics.totalTokens, 1100302088);
  assert.equal(q.metrics.messages, 4350);
  assert.equal(q.meta.completeness.complete, true);
  assert.equal(q.calendarDays.find(x => x.date === yesterday).tokens, 100);
  assert.equal((await store.buildRichDashboardPayload({ client: 'codex' })).metrics.totalTokens, 195912088);
});

test('rollover reopens an unfinished day, not older reconciled history, including after restart', async t => {
  makeHome();
  const today = todayDateLocal(), yesterday = shiftDateLocal(today, -1), older = shiftDateLocal(today, -2);
  const calls = [];
  const daily = (date, input) => ({ date, clients: [{ client: 'codex', modelId: 'test', tokens: { input }, messages: 1 }] });
  const store = new Store({}, quiet, { runView: async o => {
    if (o.sub !== 'graph') return { data: { entries: [] } };
    calls.push(o.since);
    return { data: { contributions: [daily(older, 3), daily(yesterday, 120), daily(today, 7)] } };
  } });
  t.after(() => store.dispose());
  store.setScope({ enabledClients: ['codex'] });
  Object.assign(store._base, {
    graph60d: { contributions: [daily(older, 999), daily(yesterday, 50)] }, graphCoversAll: true,
    tuiAt: Date.parse(yesterday + 'T12:00:00'), tuiClients: ['codex'],
    clientScan: { codex: { through: yesterday, okAt: Date.parse(yesterday + 'T12:00:00') } },
  });
  await store.startProgressiveRefresh({ range: 'today' });
  assert.equal(calls[0], yesterday);
  const reopened = new Store({}, quiet);
  t.after(() => reopened.dispose());
  const result = await reopened.buildRichDashboardPayload({ range: 'days3' });
  assert.equal(result.metrics.totalTokens, 1126);
  assert.equal(result.periodDelta.spanDays, 3);
});

test('a timed out extension remains incomplete even with cached tokens and successful CLI', async t => {
  makeHome();
  const today = todayDateLocal();
  const store = new Store({}, quiet, { runView: async opts => {
    if (opts.client === 'antigravity-extension') throw Error('tokscale timed out after 95000ms');
    return { data: { contributions: [], entries: [] } };
  } });
  t.after(() => store.dispose());
  store.setScope({ enabledClients: ['antigravity'] });
  store._base.graph60d = { contributions: [{ date: today, clients: [
    { client: 'antigravity-extension', tokens: { input: 123 }, modelId: 'old', messages: 1 },
  ] }] };
  await store.startProgressiveRefresh();
  const reopened = new Store({}, quiet);
  t.after(() => reopened.dispose());
  const q = await reopened.buildRichDashboardPayload({});
  assert.equal(q.metrics.totalTokens, 123);
  assert.deepEqual(q.meta.completeness.missingClients, ['antigravity']);
  assert.equal(q.meta.stale, true);
  assert.equal(q.periodDelta.unavailable, 'scan-incomplete');
  assert.equal(reopened._base.clientScan['antigravity-extension'].error, 'timeout');
  assert.ok(reopened._base.clientScan['antigravity-cli'].okAt);
});

test('buildArgs supports graph (no --json) and time-metrics (--json)', () => {
  assert.deepEqual(
    buildArgs({ sub: 'graph', client: 'dsh,codex', since: '2026-11-01', until: '2026-11-18' }),
    ['graph', '-c', 'dsh,codex', '--no-spinner', '--since', '2026-11-01', '--until', '2026-11-18'],
  );
  assert.deepEqual(
    buildArgs({ sub: 'time-metrics', client: 'dsh', range: 'today' }),
    ['time-metrics', '-c', 'dsh', '--json', '--no-spinner', '--today'],
  );
  assert.deepEqual(
    buildArgs({ client: 'dsh', range: 'month', groupBy: 'workspace,model' }),
    ['-c', 'dsh', '--json', '--no-spinner', '--group-by', 'workspace,model', '--merge-worktrees', '--month'],
  );
});

test('sliceGraphReport preserves reasoning across daily buckets and client/model filters', () => {
  const graph = {
    contributions: [
      {
        date: '2026-11-16', intensity: 2,
        totals: { tokens: 150, cost: 0.3, messages: 3 },
        tokenBreakdown: { input: 50, output: 20, cacheRead: 70, cacheWrite: 0, reasoning: 10 },
        clients: [
          { client: 'codex', modelId: 'gpt-6.2-sol', providerId: 'openai', tokens: { input: 50, output: 20, cacheRead: 70, cacheWrite: 0, reasoning: 10 }, cost: 0.3, messages: 3 },
        ],
      },
      {
        date: '2026-11-18', intensity: 4,
        totals: { tokens: 400, cost: 0.7, messages: 8 },
        tokenBreakdown: { input: 100, output: 40, cacheRead: 240, cacheWrite: 0, reasoning: 20 },
        clients: [
          { client: 'codex', modelId: 'gpt-6.2-sol', providerId: 'openai', tokens: { input: 40, output: 20, cacheRead: 120, cacheWrite: 0, reasoning: 20 }, cost: 0.5, messages: 4 },
          { client: 'dsh', modelId: 'codex/gpt-6.1-terra', providerId: 'magpie', tokens: { input: 60, output: 20, cacheRead: 120, cacheWrite: 0, reasoning: 0 }, cost: 0.2, messages: 4 },
        ],
      },
    ],
  };

  const all = sliceGraphReport(graph, { sinceDate: '2026-11-16', untilDate: '2026-11-18', client: 'all', model: 'all' });
  assert.equal(all.daily.length, 2);
  assert.equal(all.daily[0].reasoning, 10);
  assert.equal(all.daily[1].reasoning, 20);
  assert.equal(all.report.totalInput, 150);
  assert.equal(all.report.entries.length, 2);

  const codexOnly = sliceGraphReport(graph, { sinceDate: '2026-11-18', untilDate: '2026-11-18', client: 'codex', model: 'gpt-6.2-sol' });
  assert.equal(codexOnly.daily.length, 1);
  assert.equal(codexOnly.daily[0].totalTokens, 200);
  assert.equal(codexOnly.daily[0].reasoning, 20);
  assert.equal(codexOnly.report.totalMessages, 4);
});

test('buildHeatmap produces 56-day grid ending today and deriveHourlyWindow aggregates 24h profile', () => {
  const today = todayDateLocal();
  const cells = buildHeatmap({ contributions: [{ date: today, totals: { tokens: 500, cost: 1, messages: 2 }, intensity: 3 }] }, 8);
  assert.equal(cells.length, 56);
  assert.equal(cells.at(-1).date, today);
  assert.equal(cells.at(-1).intensity, 3);

  const hourly = {
    entries: [
      { hour: `${today} 09:00`, clients: ['dsh'], models: ['m1'], input: 10, output: 5, cacheRead: 85, messageCount: 2, turnCount: 1, cost: 0.1 },
      { hour: `${today} 09:00`, clients: ['antigravity-extension'], models: ['m3'], input: 30, output: 10, cacheRead: 160, messageCount: 4, turnCount: 2, cost: 0.3 },
      { hour: `${today} 14:00`, clients: ['codex'], models: ['m2'], input: 20, output: 10, cacheRead: 70, messageCount: 3, turnCount: 2, cost: 0.2 },
    ],
  };
  const dshHourly = deriveHourlyWindow(hourly, { sinceDate: today, untilDate: today, client: 'dsh' });
  assert.equal(dshHourly.length, 1);
  assert.equal(dshHourly[0].hour, '09:00');
  assert.equal(dshHourly[0].turns, 1);
  assert.deepEqual(dshHourly[0].byClient, { dsh: 100 });

  const allHourly = deriveHourlyWindow(hourly, { sinceDate: today, untilDate: today, pad24: true });
  assert.equal(allHourly.length, 24);
  const h09 = allHourly.find(b => b.hour === '09:00');
  const h14 = allHourly.find(b => b.hour === '14:00');
  const h03 = allHourly.find(b => b.hour === '03:00');
  assert.equal(h09.totalTokens, 300);
  assert.deepEqual(h09.byClient, { dsh: 100, antigravity: 200 });
  assert.deepEqual(h14.byClient, { codex: 100 });
  assert.deepEqual(h03.byClient, {});
});

test('extractPerformance and attachThroughput combine tokscale performance and dsh-context timing', () => {
  const perf = extractPerformance({ performance: { msPer1KTokens: 200, totalDurationMs: 2000, timedTokens: 10000, sampleCount: 5, tokenCoverage: 0.9 } });
  assert.equal(perf.tokensPerSec, 5000);
  assert.equal(perf.source, 'tokscale');

  const summary = {
    entries: [
      { client: 'codex', model: 'gpt-6.2-sol', input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 1, performance: { msPer1KTokens: 500, totalDurationMs: 1000, timedTokens: 2000, sampleCount: 2, tokenCoverage: 0.8 } },
      { client: 'dsh', model: 'codex/gpt-6.1-terra', input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    ],
  };
  const dshTp = {
    'codex/gpt-6.1-terra': { client: 'dsh', model: 'codex/gpt-6.1-terra', tokensPerSec: 120, avgTtftMs: 1500, totalDurationMs: 1000, timedTokens: 120, sampleCount: 4, source: 'dsh-context' },
  };
  const { summary: out, throughputSummary } = attachThroughput(summary, dshTp);
  assert.equal(out.entries[0].throughput.source, 'tokscale');
  assert.equal(out.entries[1].throughput.source, 'dsh-context');
  assert.equal(out.entries[1].throughput.tokensPerSec, 120);
  assert.ok(throughputSummary.avgTokensPerSec > 0);
  assert.equal(throughputSummary.avgTtftMs, 1500);
});

test('collectTaskUsage reads DSH overview-cache and Codex recent JSONL within date bounds', async () => {
  const home = makeHome();
  const today = todayDateLocal();
  const [y, m, d] = today.split('-');

  // Seed DSH overview cache
  const dshDir = path.join(home, 'storages', 'dsh-context');
  fs.mkdirSync(dshDir, { recursive: true });
  fs.writeFileSync(path.join(dshDir, 'overview-cache.v1.json'), JSON.stringify({
    sessions: [{
      session: {
        id: 's1', title: 'Optimize tokscale plugin', cwd: 'D:/workspace/dsh-tokscale-usage',
        updatedAt: Date.now(),
        timeline: { model: 'codex/gpt-6.2-sol', total: 5000, turns: 3, timing: { wallMs: 10000, ttftMs: 3000, genMs: 5000, calls: 3, speedTokens: 500, speedMs: 5000 } },
        activity: { days: { [today]: { tokens: 12000, requests: 3, turns: 2, toolCalls: 4, toolsMs: 1200, wallMs: 10000, cost: { magpie: { 'codex/gpt-6.2-sol': { peak: { uncached: 1000, cacheRead: 10500, cacheWrite: 0, output: 500 } } } } } } },
      },
    }],
  }));

  // Seed Codex session index + today's JSONL
  const codexRoot = path.join(home, '.codex');
  const codexDay = path.join(codexRoot, 'sessions', y, m, d);
  fs.mkdirSync(codexDay, { recursive: true });
  fs.writeFileSync(path.join(codexRoot, 'session_index.jsonl'), JSON.stringify({ id: 'codex-1', thread_name: 'Audit shader', updated_at: new Date().toISOString() }) + '\n');
  fs.writeFileSync(path.join(codexDay, 'rollout-codex-1.jsonl'), [
    JSON.stringify({ type: 'session_meta', payload: { id: 'codex-1', cwd: 'D:/repo/app', model: 'gpt-6.2-sol' } }),
    JSON.stringify({ type: 'event_msg', timestamp: new Date().toISOString(), payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 2000, cached_input_tokens: 18000, cache_write_input_tokens: 0, output_tokens: 400, reasoning_output_tokens: 100, total_tokens: 20500 } } } }),
  ].join('\n'));

  const res = await collectTaskUsage({ client: 'all', sinceDate: today, untilDate: today });
  assert.equal(res.tasks.length, 2);
  assert.equal(res.tasks[0].client, 'codex');
  assert.equal(res.tasks[0].title, 'Audit shader');
  assert.equal(res.tasks[1].client, 'dsh');
  assert.equal(res.tasks[1].outputTps, 100);
  assert.equal(res.modelThroughput['codex/gpt-6.2-sol'].tokensPerSec, 100);
});

test('progressive refresh runs fast clients first, then heavy clients, and builds sliceable rich dashboard payload', async t => {
  const home = makeHome();
  const today = todayDateLocal();
  const order = [];
  const store = new Store({ client: 'all', home, tokscaleBin: process.execPath }, quiet, {
    runView: async ({ sub, client }) => {
      order.push(`${sub || 'models'}:${client}`);
      if (sub === 'graph') {
        const isHeavy = client === 'codex' || client === 'antigravity-extension';
        const rows = isHeavy
          ? [{ client, modelId: 'gpt-6.2-sol', providerId: 'openai', tokens: { input: 30, output: 10, cacheRead: 50, cacheWrite: 0, reasoning: 5 }, cost: 0.4, messages: 2 }]
          : [{ client: 'dsh', modelId: 'codex/gpt-6.1-terra', providerId: 'magpie', tokens: { input: 20, output: 5, cacheRead: 40, cacheWrite: 0, reasoning: 0 }, cost: 0.1, messages: 1 }];
        return { data: { summary: { clients: rows.map(r => r.client) }, contributions: [{ date: today, intensity: 3, clients: rows }] } };
      }
      if (sub === 'hourly') return { data: { entries: [{ hour: `${today} 10:00`, clients: ['dsh'], models: ['codex/gpt-6.1-terra'], input: 20, output: 5, cacheRead: 40, messageCount: 1, turnCount: 1, cost: 0.1 }] } };
      if (sub === 'time-metrics') return { data: { metrics: { total_active_time_ms: 60000, max_concurrent_sessions: 3, session_count: 5 } } };
      return { data: { entries: [{ client: client === 'codex' ? 'codex' : 'dsh', model: 'gpt-6.2-sol', input: 30, output: 10, cacheRead: 50, reasoning: 5, messageCount: 2, cost: 0.4, performance: { msPer1KTokens: 250, totalDurationMs: 1000, timedTokens: 4000, sampleCount: 2, tokenCoverage: 0.9 } }] } };
    },
  });
  t.after(() => store.dispose());

  const status = await store.startProgressiveRefresh({ range: 'today', client: 'all' });
  assert.equal(status.active, false);
  assert.ok(order[0].startsWith('graph:') && !order[0].includes('codex'), 'fast clients execute before heavy clients');
  assert.ok(order.some(x => x === 'graph:codex'));

  const payload = await store.buildRichDashboardPayload({ client: 'all', model: 'all', range: 'today' });
  assert.ok(payload.metrics.totalTokens > 0);
  assert.equal(payload.daily.length, 1);
  assert.equal(payload.daily[0].reasoning > 0, true);
  assert.equal(payload.hourly.length, 24);
  assert.equal(payload.hourly.find(h => h.hour === '10:00').totalTokens, 65);
  assert.equal(payload.heatmap.length, 56);
  assert.equal(payload.timeMetrics.session_count, 5);
  assert.ok(payload.throughputSummary.avgTokensPerSec > 0);

  // Instant slice by client without re-scanning
  const codexSlice = await store.query({ client: 'codex', model: 'all', range: 'today', includeRich: true });
  assert.equal(codexSlice.meta.derivedFromBase, true);
  assert.equal(codexSlice.metrics.entries.every(e => e.client === 'codex'), true);

  // Full-history range='all' retains full daily trends when graphCoversAll is populated
  const allRange = await store.query({ client: 'all', model: 'all', range: 'all', includeRich: true });
  assert.equal(allRange.meta.trendsAvailable, true);
  assert.equal(allRange.meta.trendScope, 'all');
  assert.ok(allRange.daily.length >= 1);
  assert.ok(allRange.daily[0].byClient && allRange.daily[0].byClient.codex > 0, 'preserves per-agent daily breakdown');
});

test('computePeriodDelta, client-filtered heatmap, and DSH executionProfile work end-to-end', async () => {
  const home = makeHome();
  const today = todayDateLocal();
  const yest = shiftDateLocal(today, -1);
  const graph = {
    contributions: [
      { date: yest, intensity: 2, clients: [{ client: 'dsh', modelId: 'm1', tokens: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, cost: 1, messages: 1 }] },
      { date: today, intensity: 4, clients: [
        { client: 'dsh', modelId: 'm1', tokens: { input: 150, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, cost: 1.5, messages: 2 },
        { client: 'codex', modelId: 'm2', tokens: { input: 250, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, cost: 2.5, messages: 3 },
      ] },
    ],
  };
  const delta = computePeriodDelta(graph, { sinceDate: today, untilDate: today, client: 'dsh', curTokens: 150, curCost: 1.5, curMessages: 2 });
  assert.equal(delta.prevTokens, 100);
  assert.ok(Math.abs(delta.tokenDeltaPct - 0.5) < 1e-6);

  const dshHeat = buildHeatmap(graph, 8, new Date(), { client: 'dsh' });
  assert.equal(dshHeat.at(-1).tokens, 150);
  const codexHeat = buildHeatmap(graph, 8, new Date(), { client: 'codex' });
  assert.equal(codexHeat.at(-1).tokens, 250);
  assert.equal(codexHeat.at(-2).tokens, 0);

  const dshDir = path.join(home, 'storages', 'dsh-context');
  fs.mkdirSync(dshDir, { recursive: true });
  fs.writeFileSync(path.join(dshDir, 'overview-cache.v1.json'), JSON.stringify({
    sessions: [{
      session: {
        id: 'sub-1', title: 'Subagent worker', cwd: 'D:/workspace/Talkanything', parentSession: 'main-1', origin: 'subagent',
        updatedAt: Date.now(),
        timeline: {
          current: 64000, contextWindow: 128000, total: 9000, turns: 4, steps: 10, model: 'm1',
          generatedAnswerTokens: 600, generatedReasoning: 300, generatedCallTokens: 100,
          timing: { wallMs: 8000, ttftMs: 1200, reasoningMs: 2000, textMs: 1500, toolArgMs: 800, toolsMs: 2500, calls: 4, toolCalls: 6, speedTokens: 1000, speedMs: 4300, tools: { ops_bash: { calls: 4, ms: 2000 }, edit: { calls: 2, ms: 500 } } },
        },
        activity: { days: { [today]: { tokens: 9000, requests: 4, turns: 4, toolCalls: 6, toolsMs: 2500, wallMs: 8000 } } },
      },
    }],
  }));
  const res = await collectTaskUsage({ client: 'dsh', sinceDate: today, untilDate: today });
  assert.equal(res.tasks[0].isSubagent, true);
  assert.equal(res.tasks[0].workspaceLabel, 'Talkanything');
  assert.equal(res.executionProfile.sessionOrigins.subagentCount, 1);
  assert.equal(res.executionProfile.topTools[0].name, 'ops_bash');
  assert.equal(res.executionProfile.outputBreakdown.answerTokens, 600);
});

test('custom harness scope persists, trims 58-engine noise, and filters progressive refresh, rich payload, and queries', async t => {
  makeHome();
  const today = todayDateLocal();
  const seenClients = [];
  const store = new Store({ client: 'all', tokscaleBin: process.execPath }, quiet, {
    runView: async ({ sub, client }) => {
      seenClients.push(`${sub || 'report'}:${client}`);
      if (sub === 'graph') {
        const rows = [
          { client: 'dsh', modelId: 'm-dsh', providerId: 'magpie', tokens: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, cost: 0.2, messages: 2 },
          { client: 'codex', modelId: 'm-cdx', providerId: 'openai', tokens: { input: 200, output: 40, cacheRead: 0, cacheWrite: 0, reasoning: 10 }, cost: 0.5, messages: 3 },
          { client: 'opencode', modelId: 'm-open', providerId: 'x', tokens: { input: 900, output: 90, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, cost: 9.0, messages: 9 },
        ].filter(r => client.split(',').includes(r.client));
        return { data: { summary: { clients: rows.map(r => r.client) }, contributions: [{ date: today, intensity: 3, clients: rows }] } };
      }
      if (sub === 'hourly' || sub === 'time-metrics') return { data: { entries: [] } };
      const rows = [
        { client: 'dsh', model: 'm-dsh', input: 100, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, messageCount: 2, cost: 0.2 },
        { client: 'codex', model: 'm-cdx', input: 200, output: 40, cacheRead: 0, cacheWrite: 0, reasoning: 10, messageCount: 3, cost: 0.5 },
      ].filter(r => client === 'all' || client.split(',').includes(r.client));
      return { data: { entries: rows, totalInput: rows.reduce((s, r) => s + r.input, 0), totalOutput: rows.reduce((s, r) => s + r.output, 0), totalCacheRead: 0, totalCacheWrite: 0, totalMessages: 5, totalCost: 0.7 } };
    },
  });
  t.after(() => store.dispose());

  // Seed multi-client base including opencode, then lock scope strictly to ['dsh', 'codex']
  await store.startProgressiveRefresh({ range: 'today', client: 'all' });
  const scope = store.setScope({ mode: 'custom', enabledClients: ['dsh', 'codex'] });
  assert.equal(scope.mode, 'custom');
  assert.deepEqual(scope.enabledClients, ['dsh', 'codex']);

  // Reloaded store picks up persisted scope.json
  const reopened = new Store({ client: 'all', tokscaleBin: process.execPath }, quiet, { runView: store._runView });
  t.after(() => reopened.dispose());
  assert.deepEqual(reopened.getScope().enabledClients, ['dsh', 'codex']);
  assert.deepEqual(reopened.scopedCatalogClients(['9router', 'amp', 'codex', 'dsh', 'zed']), ['dsh', 'codex']);

  // Rich payload immediately excludes opencode (990 tokens) from totals, daily bars, and sources
  const rich = await reopened.buildRichDashboardPayload({ client: 'all', model: 'all', range: 'today' });
  assert.equal(rich.metrics.totalTokens, 370);
  assert.deepEqual(rich.sources.map(s => s.name), ['codex', 'dsh']);
  assert.equal(rich.daily[0].byClient.opencode, undefined);

  // Direct refresh query only passes -c dsh,codex instead of all 58 clients
  seenClients.length = 0;
  const fresh = await reopened.query({ client: 'all', range: 'today', refresh: true });
  assert.ok(seenClients.some(x => x === 'report:dsh,codex'), 'expected scoped -c dsh,codex, got ' + seenClients.join(', '));
  assert.deepEqual(fresh.sources.map(s => s.name), ['codex', 'dsh']);
});

test('antigravity-extension and antigravity-cli unify under canonical antigravity without legacy RPC double-counting', async t => {
  makeHome();
  const today = todayDateLocal();
  const seen = [];
  const store = new Store({ client: 'all', tokscaleBin: process.execPath }, quiet, {
    runView: async ({ sub, client }) => {
      seen.push(`${sub || 'report'}:${client}`);
      const list = client.split(',');
      if (sub === 'graph') {
        const rows = [];
        if (list.includes('antigravity-cli')) {
          rows.push({ client: 'antigravity-cli', modelId: 'gemini-4-carbon', providerId: 'google', tokens: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, cost: 0.1, messages: 1 });
        }
        if (list.includes('antigravity-extension')) {
          rows.push({ client: 'antigravity-extension', modelId: 'gemini-4-carbon', providerId: 'google', tokens: { input: 300, output: 40, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, cost: 0.6, messages: 4 });
        }
        // Simulate stale legacy RPC row already sitting on same day to ensure deduplication
        return { data: { summary: { clients: rows.map(r => r.client) }, contributions: [{ date: today, intensity: 3, clients: rows }] } };
      }
      return { data: { entries: [] } };
    },
  });
  t.after(() => store.dispose());

  // Legacy 3-variant scope migrates cleanly to single ['antigravity', 'codex']
  const saved = store.setScope({ mode: 'custom', enabledClients: ['antigravity-extension', 'antigravity-cli', 'antigravity', 'codex'] });
  assert.deepEqual(saved.enabledClients, ['antigravity', 'codex']);

  await store.startProgressiveRefresh({ range: 'today', client: 'all' });
  // Inject a legacy RPC `antigravity` row into graph60d alongside `antigravity-extension` to verify no double-counting
  store._base.graph60d.contributions[0].clients.push({
    client: 'antigravity', modelId: 'gemini-4-carbon', providerId: 'google',
    tokens: { input: 9999, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, cost: 99, messages: 99,
  });

  const payload = await store.buildRichDashboardPayload({ client: 'all', model: 'all', range: 'today' });
  // 60 (cli) + 340 (ext) = 400, legacy 9999 skipped!
  assert.equal(payload.metrics.totalTokens, 400);
  assert.deepEqual(payload.sources.map(s => s.name), ['antigravity', 'codex']);
  assert.equal(payload.metrics.entries.length, 1);
  assert.equal(payload.metrics.entries[0].client, 'antigravity');
  assert.equal(payload.daily[0].byClient.antigravity, 400);
  assert.equal(payload.daily[0].byClient['antigravity-extension'], undefined);

  const agyOnly = await store.buildRichDashboardPayload({ client: 'antigravity', model: 'all', range: 'today' });
  assert.equal(agyOnly.metrics.totalTokens, 400);

  // Verify `days3` (last 3 days inclusive) window & buildArgs translation
  const win3 = resolveDateWindow('days3', null, null, new Date(2026, 10, 20));
  assert.deepEqual(win3, { sinceDate: '2026-11-18', untilDate: '2026-11-20' });
  const args3 = buildArgs({ client: 'dsh', range: 'days3' });
  assert.ok(args3.includes('--since') && args3.includes('--until'), 'days3 translates to --since/--until');
});

test('v0.7.0: parses >20KB Codex subagent session_meta, deduplicates inclusive cached/reasoning tokens, and protects periodDelta on timeout', async t => {
  const home = makeHome();
  const today = todayDateLocal();
  const yest = shiftDateLocal(today, -1);
  const [y, m, d] = today.split('-');

  const codexDay = path.join(home, '.codex', 'sessions', y, m, d);
  fs.mkdirSync(codexDay, { recursive: true });
  const hugeInstructions = 'X'.repeat(24000);
  const uuid = '01a1fbe3-7413-7602-b907-c879f1476d50';
  fs.writeFileSync(path.join(codexDay, `rollout-${today}T10-15-50-${uuid}.jsonl`), [
    JSON.stringify({
      type: 'session_meta',
      payload: {
        id: uuid,
        cwd: 'D:/MODXS/CODING/Circuit',
        model: 'gpt-6.2-astra',
        instructions: hugeInstructions,
        source: { subagent: { thread_spawn: { agent_nickname: 'DRC-Checker' } } },
      },
    }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Verify PCB trace clearance on layer 2' } }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: new Date().toISOString(),
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 21980588,
            cached_input_tokens: 21773952,
            cache_write_input_tokens: 0,
            output_tokens: 28818,
            reasoning_output_tokens: 6305,
            total_tokens: 22009406,
          },
        },
      },
    }),
  ].join('\n'));

  const taskRes = await collectTaskUsage({ client: 'codex', sinceDate: today, untilDate: today, home });
  assert.equal(taskRes.tasks.length, 1);
  const tk = taskRes.tasks[0];
  assert.equal(tk.id, uuid);
  assert.equal(tk.isSubagent, true);
  assert.equal(tk.workspaceLabel, 'Circuit');
  assert.equal(tk.title, 'Verify PCB trace clearance on layer 2');
  // Uncached input = 21980588 - 21773952 = 206636; pure output = 28818 - 6305 = 22513
  assert.equal(tk.input, 206636);
  assert.equal(tk.cacheRead, 21773952);
  assert.equal(tk.output, 22513);
  assert.equal(tk.reasoning, 6305);
  assert.equal(tk.input + tk.cacheRead + tk.output + tk.reasoning, 22009406);

  // Verify Store timeout withholds fake -100% periodDelta and attaches session-log fallback
  const store = new Store({ client: 'all', home, tokscaleBin: process.execPath }, quiet, {
    runView: async () => ({ data: { entries: [] } }),
  });
  t.after(() => store.dispose());
  store.setScope({ mode: 'custom', enabledClients: ['codex'] });
  store._base.graph60d = {
    contributions: [{
      date: yest,
      intensity: 4,
      clients: [{ client: 'codex', modelId: 'gpt-6.2-astra', providerId: 'openai', tokens: { input: 1000, output: 200, cacheRead: 9000, cacheWrite: 0, reasoning: 0 }, cost: 5.0, messages: 10 }],
    }],
  };
  store._base.graph60dAt = Date.now();
  store._progress.errors.codex = 'tokscale timed out after 95000ms';

  const rich = await store.buildRichDashboardPayload({ client: 'all', model: 'all', range: 'today' });
  assert.equal(rich.metrics.totalTokens, 0);
  assert.equal(rich.periodDelta.unavailable, 'scan-incomplete');
  assert.deepEqual(rich.periodDelta.missingClients, ['codex']);
  assert.equal(rich.fallback.totalTokens, 22009406);
  assert.equal(rich.fallback.sessionCount, 1);
  assert.equal(rich.workspaces[0].label, 'Circuit');
});

test('v0.8.0: attributes Antigravity sessions via tokscale client,session,model + conversation_summaries.db SQLite metadata', async t => {
  const home = makeHome();
  const today = todayDateLocal();
  const yest = shiftDateLocal(today, -1);

  assert.deepEqual(
    buildArgs({ client: 'antigravity-extension,antigravity-cli', range: 'today', groupBy: 'client,session,model' }),
    ['-c', 'antigravity-extension,antigravity-cli', '--json', '--no-spinner', '--group-by', 'client,session,model', '--today'],
  );

  // Create real temporary SQLite conversation_summaries.db
  const agyDir = path.join(home, '.gemini', 'antigravity');
  fs.mkdirSync(agyDir, { recursive: true });
  const dbPath = path.join(agyDir, 'conversation_summaries.db');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      step_count INTEGER,
      last_modified_time TEXT,
      workspace_uris TEXT,
      parent_conversation_id TEXT,
      nesting_depth INTEGER,
      agent_name TEXT
    );
  `);
  const wsUri = process.platform === 'win32' ? 'file:///d%3A/MODXS/CODING/Talkanything' : 'file:///workspace/Talkanything';
  const nowIso = new Date().toISOString();
  const yestIso = new Date(Date.now() - 86400000).toISOString();
  const ins = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  ins.run('agy-main-1', 'Optimize Bento Grid & Antigravity Tasks', '', 38, nowIso, JSON.stringify([wsUri]), null, 0, '');
  ins.run('agy-sub-1', '', '<USER_REQUEST>Audit SQLite schema</USER_REQUEST>', 9, yestIso, JSON.stringify([wsUri]), 'agy-main-1', 1, 'Codebase Researcher');
  db.close();

  const agySessions = {
    todayDate: today,
    todayAt: Date.now(),
    todayEntries: [
      { client: 'antigravity-extension', sessionId: 'agy-main-1', model: 'gemini-4-carbon', input: 10000, output: 4000, cacheRead: 86000, cacheWrite: 0, reasoning: 2000, messageCount: 6, cost: 1.75 },
      { client: 'antigravity-cli', sessionId: 'agy-main-1', model: 'gemini-4-argon', input: 2000, output: 500, cacheRead: 5500, cacheWrite: 0, reasoning: 0, messageCount: 2, cost: 0.25 },
      // Legacy duplicate row should be ignored when antigravity-extension is present
      { client: 'antigravity', sessionId: 'agy-main-1', model: 'gemini-4-carbon', input: 999999, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messageCount: 99, cost: 99 },
    ],
    monthAt: Date.now(),
    monthEntries: [
      { client: 'antigravity-extension', sessionId: 'agy-main-1', model: 'gemini-4-carbon', input: 10000, output: 4000, cacheRead: 86000, cacheWrite: 0, reasoning: 2000, messageCount: 6, cost: 1.75 },
      { client: 'antigravity-extension', sessionId: 'agy-sub-1', model: 'gemini-4-argon', input: 3000, output: 1000, cacheRead: 6000, cacheWrite: 0, reasoning: 500, messageCount: 3, cost: 0.40 },
    ],
  };

  // Today window uses exact todayEntries and merges multi-model rows per session
  const todayRes = await collectTaskUsage({ client: 'antigravity', sinceDate: today, untilDate: today, agySessions, home });
  assert.equal(todayRes.tasks.length, 1);
  assert.equal(todayRes.tasks[0].id, 'agy-main-1');
  assert.equal(todayRes.tasks[0].title, 'Optimize Bento Grid & Antigravity Tasks');
  assert.equal(todayRes.tasks[0].workspaceLabel, 'Talkanything');
  assert.equal(todayRes.tasks[0].totalTokens, 110000);
  assert.equal(todayRes.tasks[0].cost, 2.0);
  assert.equal(todayRes.tasks[0].steps, 38);
  assert.equal(todayRes.tasks[0].model, 'gemini-4-carbon +1');
  assert.equal(todayRes.taskWorkspaces[0].label, 'Talkanything');
  assert.equal(todayRes.taskWorkspaces[0].cost, 2.0);

  // Multi-day window uses monthEntries filtered by last_modified_time and flags subagent
  const multiRes = await collectTaskUsage({ client: 'all', sinceDate: yest, untilDate: today, agySessions, home });
  assert.equal(multiRes.tasks.length, 2);
  const sub = multiRes.tasks.find(x => x.id === 'agy-sub-1');
  assert.ok(sub);
  assert.equal(sub.isSubagent, true);
  assert.equal(sub.title, 'Audit SQLite schema');
});

test('extractPerformance strips cached/input prompt tokens from tokscale timedTokens so Codex tok/s reflects real output generation speed', () => {
  const codexEntry = {
    client: 'codex',
    model: 'codex-auto-review',
    input: 1_542_168,
    output: 3_124,
    cacheRead: 5_068_672,
    cacheWrite: 0,
    reasoning: 2_324,
    performance: {
      msPer1KTokens: 38.0048,
      totalDurationMs: 246_599,
      timedTokens: 6_488_629, // raw tokscale included 6.61M prompt+cache tokens -> bogus 26.3K t/s!
      sampleCount: 55,
      tokenCoverage: 0.980705344,
    },
  };
  const norm = extractPerformance(codexEntry);
  assert.ok(norm);
  // Real output+reasoning = (3124 + 2324) * 0.980705 / 246.599s ≈ 21.67 tok/s
  assert.ok(norm.tokensPerSec > 20 && norm.tokensPerSec < 25, `expected ~21.7 tok/s, got ${norm.tokensPerSec}`);
  assert.equal(norm.outputNormalized, true);
});

test('v1.0.0: extracts Antigravity model & task throughput and intraday hourly buckets from transcript.jsonl step timings', async () => {
  const home = makeHome();
  const today = todayDateLocal();
  const logDir = path.join(home, '.gemini', 'antigravity', 'brain', 'agy-speed-1', '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const baseMs = new Date(`${today}T10:15:00`).getTime();
  const steps = [
    { step_index: 1, type: 'USER_INPUT', created_at: new Date(baseMs).toISOString() },
    // PLANNER_RESPONSE starts at +0s, tool GENERIC dispatched at +10s with 600 output tokens -> 60.0 tok/s
    { step_index: 2, type: 'PLANNER_RESPONSE', created_at: new Date(baseMs).toISOString(), model: 'gemini-4-carbon-medium', input_tokens: 2000, cache_read_tokens: 40000, output_tokens: 600 },
    { step_index: 3, type: 'GENERIC', created_at: new Date(baseMs + 10_000).toISOString() },
    // Direct text response finishing 5s after GENERIC with 250 output tokens -> 50.0 tok/s
    { step_index: 4, type: 'PLANNER_RESPONSE', created_at: new Date(baseMs + 15_000).toISOString(), model: 'gemini-4-carbon-medium', input_tokens: 1500, cache_read_tokens: 42000, output_tokens: 250 },
  ];
  fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), steps.map(s => JSON.stringify(s)).join('\n') + '\n');

  const agySessions = {
    todayDate: today,
    todayAt: Date.now(),
    todayEntries: [
      { client: 'antigravity-extension', sessionId: 'agy-speed-1', model: 'gemini-4-carbon', input: 3500, output: 850, cacheRead: 82000, cacheWrite: 0, reasoning: 0, messageCount: 2, cost: 0.42 },
    ],
  };

  const res = await collectTaskUsage({ client: 'all', sinceDate: today, untilDate: today, agySessions, home });
  assert.equal(res.tasks.length, 1);
  // 850 tokens / 15s = 56.67 tok/s
  assert.ok(res.tasks[0].outputTps > 55 && res.tasks[0].outputTps < 58, `expected ~56.7 tok/s, got ${res.tasks[0].outputTps}`);
  assert.ok(res.modelThroughput['antigravity\0gemini-4-carbon'], 'maps effort-suffixed gemini-4-carbon-medium onto canonical tokscale gemini-4-carbon');

  const { summary, throughputSummary } = attachThroughput({
    totalTokens: 86350,
    entries: [{ client: 'antigravity', model: 'gemini-4-carbon', input: 3500, output: 850, cacheRead: 82000, cacheWrite: 0, reasoning: 0, cost: 0.42, performance: { totalDurationMs: 0, timedTokens: 0 } }],
  }, res.modelThroughput);
  assert.ok(summary.entries[0].throughput.tokensPerSec > 55);
  assert.equal(summary.entries[0].throughput.source, 'agy-transcript');
  assert.ok(throughputSummary.avgTokensPerSec > 55);

  // Intraday hourly supplement populates 24h buckets when fastCsv hourly lacked antigravity, without double-counting covered clients
  const mergedHourly = mergeHourlySupplement({ entries: [] }, res.intradayHourly);
  const hourly24 = deriveHourlyWindow(mergedHourly, { sinceDate: today, untilDate: today, pad24: true });
  assert.equal(hourly24.length, 24);
  assert.equal(hourly24.find(h => h.hour === '10:00').totalTokens, 86350);
});

test('today-first optimization narrows warm graph scans on range=today to since=today when yesterday is cached', async (t) => {
  fs.mkdirSync(workRoot, { recursive: true });
  const tmpHome = fs.mkdtempSync(path.join(workRoot, 'todayfirst-'));
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(tmpHome, 'dsh');
  t.after(() => {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  const today = todayDateLocal();
  const yesterday = shiftDateLocal(today, -1);
  const seenGraphCalls = [];

  const runner = async (opts) => {
    if (opts.sub === 'graph') {
      seenGraphCalls.push({ client: opts.client, since: opts.since, until: opts.until, range: opts.range });
      return {
        data: {
          meta: { range: 'custom' },
          summary: { clients: [opts.client] },
          contributions: [{
            date: today,
            totals: { tokens: 100, cost: 0.1, messages: 1 },
            tokenBreakdown: { input: 60, output: 40, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
            clients: [{ client: opts.client === 'antigravity-extension' ? 'antigravity-extension' : 'dsh', modelId: 'm1', tokens: { input: 60, output: 40, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, cost: 0.1, messages: 1 }],
          }],
        },
        args: [],
      };
    }
    if (opts.sub === 'hourly') return { data: { entries: [] }, args: [] };
    if (opts.sub === 'time-metrics') return { data: { metrics: { session_count: 1 } }, args: [] };
    return { data: { entries: [] }, args: [] };
  };

  const store = new Store({ client: 'all', tokscaleBin: process.execPath }, quiet, { runView: runner });
  t.after(() => store.dispose());
  store.setScope({ mode: 'custom', enabledClients: ['dsh', 'antigravity'] });
  store._base.graphCoversAll = true;
  store._base.graph60d = {
    meta: {},
    contributions: [
      { date: yesterday, totals: { tokens: 50, cost: 0.05, messages: 1 }, tokenBreakdown: { input: 30, output: 20 }, clients: [] },
    ],
  };

  await store.startProgressiveRefresh({ range: 'today', client: 'all' });
  const agyCall = seenGraphCalls.find(c => c.client === 'antigravity-extension');
  assert.ok(agyCall, 'antigravity-extension graph call ran');
  assert.equal(agyCall.since, today);
  assert.equal(agyCall.until, today);
});

test('buildCalendarDays retains full-history daily totals beyond the 56-day heatmap window', () => {
  const oldDate = '2026-08-05';
  const today = todayDateLocal();
  const cal = buildCalendarDays({
    contributions: [
      { date: oldDate, totals: { tokens: 12_000_000, cost: 2.5, messages: 8 }, tokenBreakdown: { input: 2_000_000, output: 500_000, cacheRead: 9_500_000 }, clients: [] },
      { date: today, totals: { tokens: 24_000_000, cost: 5.0, messages: 16 }, tokenBreakdown: { input: 4_000_000, output: 1_000_000, cacheRead: 19_000_000 }, clients: [] },
    ],
  });
  assert.equal(cal.length, 2);
  assert.equal(cal[0].date, oldDate);
  assert.equal(cal[0].tokens, 12_000_000);
  assert.equal(cal[0].intensity, 3);
  assert.equal(cal[1].date, today);
  assert.equal(cal[1].intensity, 4);
});

test('progressiveRefresh while viewing a cached historical single day still syncs through today without 14-day rescan', async (t) => {
  const today = todayDateLocal();
  const yesterday = shiftDateLocal(today, -1);
  const seenGraphCalls = [];

  const runner = async (opts) => {
    if (opts.sub === 'graph') {
      seenGraphCalls.push({ client: opts.client, since: opts.since, until: opts.until, range: opts.range });
      return {
        data: {
          meta: { range: 'custom' },
          summary: { clients: [opts.client] },
          contributions: [{
            date: today,
            totals: { tokens: 120, cost: 0.12, messages: 2 },
            tokenBreakdown: { input: 80, output: 40, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
            clients: [{ client: opts.client === 'antigravity-extension' ? 'antigravity-extension' : 'dsh', modelId: 'm1', tokens: { input: 80, output: 40, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, cost: 0.12, messages: 2 }],
          }],
        },
        args: [],
      };
    }
    if (opts.sub === 'hourly') return { data: { entries: [] }, args: [] };
    if (opts.sub === 'time-metrics') return { data: { metrics: { session_count: 1 } }, args: [] };
    return { data: { entries: [] }, args: [] };
  };

  const store = new Store({ client: 'all', tokscaleBin: process.execPath }, quiet, { runView: runner });
  t.after(() => store.dispose());
  store.setScope({ mode: 'custom', enabledClients: ['dsh', 'antigravity'] });
  store._base.graphCoversAll = true;
  store._base.graph60d = {
    meta: {},
    contributions: [
      { date: yesterday, totals: { tokens: 50, cost: 0.05, messages: 1 }, tokenBreakdown: { input: 30, output: 20 }, clients: [] },
    ],
  };

  await store.startProgressiveRefresh({ range: 'custom', since: yesterday, until: yesterday, client: 'all' });
  const agyCall = seenGraphCalls.find(c => c.client === 'antigravity-extension');
  assert.ok(agyCall, 'antigravity-extension graph call ran');
  assert.equal(agyCall.since, today);
  assert.equal(agyCall.until, today);
  assert.equal(store._base.clientScan?.antigravity?.through, today);
  assert.equal(store._base.clientScan?.dsh?.through, today);
});

test('B1: _syncBaseFromDiskIfNewerAsync throttles redundant disk reads and merges external updates asynchronously', async t => {
  const dir = makeHome();
  const basePath = path.join(dir, 'tokscale-usage', 'base-v3.json');
  const store = new Store({ client: 'all', tokscaleBin: process.execPath }, quiet);
  t.after(() => store.dispose());

  store._base.graph60dAt = 1000;
  store._persistBase();
  const initialRev = store._progress.revision;

  // First async sync sees unchanged mtime -> no revision bump
  await store._syncBaseFromDiskIfNewerAsync({ minIntervalMs: 0 });
  assert.equal(store._progress.revision, initialRev);

  // External process writes a newer base-v3.json
  const extBase = { ...store._base, graph60dAt: 5000, observedClients: ['dsh', 'codex'] };
  await fs.promises.writeFile(basePath, JSON.stringify(extBase));
  const futureTime = new Date(Date.now() + 5000);
  await fs.promises.utimes(basePath, futureTime, futureTime);

  // Within 2000ms throttle window, skips disk stat/read
  await store._syncBaseFromDiskIfNewerAsync({ minIntervalMs: 2000 });
  assert.equal(store._base.graph60dAt, 1000, 'throttled within minIntervalMs');

  // Once throttle window passes (minIntervalMs=0), merges newer external base asynchronously
  await store._syncBaseFromDiskIfNewerAsync({ minIntervalMs: 0 });
  assert.equal(store._base.graph60dAt, 5000, 'merges newer external disk base asynchronously');
  assert.equal(store._progress.revision, initialRev + 1, 'increments revision on external merge');
});

test('background auto-refresh triggers when stale/missing, skips when fresh or busy, and stops on dispose', async t => {
  makeHome();
  let todayScans = 0;
  const today = todayDateLocal();
  const runner = async opts => {
    if (opts.sub === 'graph') {
      todayScans++;
      return {
        data: {
          meta: {},
          summary: { clients: opts.client.split(',') },
          contributions: [
            {
              date: today,
              totals: { tokens: 100, cost: 0.1, messages: 1 },
              clients: [{ client: opts.client.split(',')[0], modelId: 'm1', tokens: { input: 80, output: 20 }, cost: 0.1, messages: 1 }],
            },
          ],
        },
        args: [],
      };
    }
    if (opts.sub === 'hourly') return { data: { entries: [] }, args: [] };
    if (opts.sub === 'time-metrics') return { data: { metrics: { session_count: 1 } }, args: [] };
    return { data: { entries: [] }, args: [] };
  };

  const store = new Store({ client: 'all', tokscaleBin: process.execPath }, quiet, { runView: runner });
  t.after(() => store.dispose());
  store.setScope({ mode: 'custom', enabledClients: ['dsh'] });

  // 1. Missing today scan -> triggers startProgressiveRefresh({ range: 'today' })
  const r1 = store.maybeBackgroundRefresh({ minGapMs: 300000 });
  assert.deepEqual(r1, { started: true, reason: 'triggered' });

  // 2. While active -> skips as busy
  const r2 = store.maybeBackgroundRefresh({ minGapMs: 300000 });
  assert.deepEqual(r2, { started: false, reason: 'busy' });

  await store._progressivePromise;
  assert.equal(todayScans, 1);

  // 3. Immediately after completion (< minGapMs) -> skips as fresh
  const r3 = store.maybeBackgroundRefresh({ minGapMs: 300000 });
  assert.deepEqual(r3, { started: false, reason: 'fresh' });

  // 4. Scheduler fires startup/interval and stops cleanly on dispose
  store._base.clientScan.dsh.okAt = Date.now() - 10000;
  store.startBackgroundScheduler({ intervalMs: 50, startupDelayMs: 20, minGapMs: 1 });
  await new Promise(r => setTimeout(r, 90));
  assert.ok(todayScans >= 2, `expected background scheduler to trigger >= 2 scans, got ${todayScans}`);

  const countBeforeDispose = todayScans;
  store.dispose();
  await new Promise(r => setTimeout(r, 80));
  assert.equal(todayScans, countBeforeDispose, 'no further scans after dispose');
});

test('autoRefresh toggle persists in scope.json, pauses/resumes background scheduler, and respects disabled state', async t => {
  const dir = makeHome();
  let todayScans = 0;
  const today = todayDateLocal();
  const runner = async opts => {
    if (opts.sub === 'graph') {
      todayScans++;
      return {
        data: {
          meta: {},
          summary: { clients: opts.client.split(',') },
          contributions: [{ date: today, totals: { tokens: 50, cost: 0.05, messages: 1 }, clients: [{ client: 'dsh', modelId: 'm1', tokens: { input: 50 }, cost: 0.05, messages: 1 }] }],
        },
        args: [],
      };
    }
    return opts.sub === 'time-metrics' ? { data: { metrics: { session_count: 1 } }, args: [] } : { data: { entries: [] }, args: [] };
  };

  const store = new Store({ client: 'all', tokscaleBin: process.execPath }, quiet, { runView: runner });
  t.after(() => store.dispose());
  store.setScope({ mode: 'custom', enabledClients: ['dsh'] });
  assert.equal(store.getScope().autoRefresh, true);

  store.startBackgroundScheduler({ intervalMs: 60, startupDelayMs: 30, minGapMs: 1 });
  const offScope = store.setScope({ autoRefresh: false });
  assert.equal(offScope.autoRefresh, false);
  assert.deepEqual(offScope.enabledClients, ['dsh']);
  assert.deepEqual(store.maybeBackgroundRefresh({ minGapMs: 1 }), { started: false, reason: 'disabled' });
  await new Promise(r => setTimeout(r, 90));
  assert.equal(todayScans, 0, 'scheduler stops while autoRefresh=false');

  // Persisted across restart
  const store2 = new Store({ client: 'all', tokscaleBin: process.execPath }, quiet, { runView: runner });
  t.after(() => store2.dispose());
  assert.equal(store2.getScope().autoRefresh, false);

  // Re-enabling resumes stored background scheduler
  const onScope = store.setScope({ autoRefresh: true });
  assert.equal(onScope.autoRefresh, true);
  await new Promise(r => setTimeout(r, 80));
  assert.ok(todayScans >= 1, 're-enabling autoRefresh resumes scheduler');
});

test('autoRefreshPolicy persists across restart, pauses background timer in visible mode, and rejects invalid policies', async t => {
  makeHome();
  let todayScans = 0;
  const today = todayDateLocal();
  const runner = async opts => {
    if (opts.sub === 'graph') {
      todayScans++;
      return {
        data: {
          meta: {},
          summary: { clients: opts.client.split(',') },
          contributions: [{ date: today, totals: { tokens: 20, cost: 0.02, messages: 1 }, clients: [{ client: 'dsh', modelId: 'm1', tokens: { input: 20 }, cost: 0.02, messages: 1 }] }],
        },
        args: [],
      };
    }
    return opts.sub === 'time-metrics' ? { data: { metrics: { session_count: 1 } }, args: [] } : { data: { entries: [] }, args: [] };
  };

  const store = new Store({ client: 'all', tokscaleBin: process.execPath }, quiet, { runView: runner });
  t.after(() => store.dispose());
  store.setScope({ mode: 'custom', enabledClients: ['dsh'] });
  assert.equal(store.getScope().autoRefreshPolicy, 'balanced');

  assert.throws(() => store.setScope({ autoRefreshPolicy: 'turbo' }), /invalid autoRefreshPolicy/);

  const ecoScope = store.setScope({ autoRefreshPolicy: 'eco' });
  assert.equal(ecoScope.autoRefreshPolicy, 'eco');

  // Persisted across restart
  const store2 = new Store({ client: 'all', tokscaleBin: process.execPath }, quiet, { runView: runner });
  t.after(() => store2.dispose());
  assert.equal(store2.getScope().autoRefreshPolicy, 'eco');

  // Visible policy disables background scheduler and skips maybeBackgroundRefresh
  store.startBackgroundScheduler({ intervalMs: 40, startupDelayMs: 15, minGapMs: 1 });
  const visibleScope = store.setScope({ autoRefreshPolicy: 'visible' });
  assert.equal(visibleScope.autoRefreshPolicy, 'visible');
  assert.deepEqual(store.maybeBackgroundRefresh({ minGapMs: 1 }), { started: false, reason: 'visible-only' });
  await new Promise(r => setTimeout(r, 90));
  assert.equal(todayScans, 0, 'visible policy pauses background scheduler');

  // Switching back to fast resumes stored scheduler
  const fastScope = store.setScope({ autoRefreshPolicy: 'fast' });
  assert.equal(fastScope.autoRefreshPolicy, 'fast');
  await new Promise(r => setTimeout(r, 80));
  assert.ok(todayScans >= 1, 'fast policy resumes background scheduler');
});

test('POST /tokscale-usage/sources supports partial autoRefresh and autoRefreshPolicy updates without resetting enabledClients', async t => {
  makeHome();
  const routes = [];
  const effects = [];
  const ctx = {
    logger: () => quiet,
    webServer: { register: r => { routes.push(r); return () => {}; } },
    effect: fn => { effects.push(fn); },
  };
  const { store } = apply(ctx, { tokscaleBin: process.execPath, scanTimeoutMs: 5000, bgRefreshIntervalMs: 0 });
  t.after(() => {
    for (const ef of effects) { try { ef()?.(); } catch { /* ignore */ } }
    store.dispose();
  });

  store.setScope({ mode: 'custom', enabledClients: ['dsh', 'codex'] });
  const sourcesRoute = routes.find(r => r.path === '/tokscale-usage/sources');
  assert.ok(sourcesRoute, '/tokscale-usage/sources route should be registered');

  const postSources = body => new Promise(resolve => {
    const req = Readable.from([JSON.stringify(body)]);
    req.method = 'POST';
    req.url = '/tokscale-usage/sources';
    req.headers = { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' };
    let statusCode = 0;
    let rawBody = '';
    const res = {
      writeHead(code) { statusCode = code; },
      end(chunk) {
        if (chunk) rawBody += String(chunk);
        resolve({ statusCode, body: rawBody ? JSON.parse(rawBody) : null });
      },
    };
    void sourcesRoute.handler(req, res);
  });

  const offRes = await postSources({ autoRefresh: false });
  assert.equal(offRes.statusCode, 200);
  assert.equal(offRes.body.scope.autoRefresh, false);
  assert.deepEqual(offRes.body.scope.enabledClients, ['dsh', 'codex']);

  const fastRes = await postSources({ autoRefresh: true, autoRefreshPolicy: 'fast' });
  assert.equal(fastRes.statusCode, 200);
  assert.equal(fastRes.body.scope.autoRefresh, true);
  assert.equal(fastRes.body.scope.autoRefreshPolicy, 'fast');
  assert.deepEqual(fastRes.body.scope.enabledClients, ['dsh', 'codex']);

  const badRes = await postSources({ autoRefreshPolicy: 'invalid' });
  assert.equal(badRes.statusCode, 400);
  assert.match(badRes.body.error, /invalid autoRefreshPolicy/);
});

test('midnight rollover and policy stale TTL do not falsely pause periodDelta on recent scans', async t => {
  makeHome();
  const today = todayDateLocal();
  const yest = shiftDateLocal(today, -1);
  const store = new Store({ client: 'all', tokscaleBin: process.execPath }, quiet, { runView: async () => ({ data: { entries: [] } }) });
  t.after(() => store.dispose());
  store.setScope({ mode: 'custom', enabledClients: ['dsh'], autoRefreshPolicy: 'balanced' });
  const day = (date, tok) => ({ date, intensity: 2, clients: [{ client: 'dsh', modelId: 'm1', tokens: { input: tok }, cost: 0.5, messages: 1 }] });
  store._base.graph60d = {
    contributions: [
      day(shiftDateLocal(today, -8), 100),
      day(shiftDateLocal(today, -2), 150),
      day(yest, 200),
      day(today, 50),
    ],
  };
  store._base.graph60dAt = Date.now();

  // Case 1: 5m ago pre-midnight scan (through=yesterday)
  store._base.clientScan = { dsh: { okAt: Date.now() - 5 * 60 * 1000, through: yest, error: null } };
  const weekPayload = await store.buildRichDashboardPayload({ client: 'all', model: 'all', range: 'week' });
  assert.equal(weekPayload.meta.completeness.complete, true, 'recent pre-midnight scan keeps multi-day completeness');
  assert.equal(weekPayload.meta.stale, true, 'still marks stale so background refresh triggers');
  assert.equal(weekPayload.periodDelta.unavailable, undefined, 'periodDelta remains available on multi-day view');

  const yestPayload = await store.buildRichDashboardPayload({ client: 'all', model: 'all', range: 'yesterday' });
  assert.equal(yestPayload.meta.completeness.complete, true);
  assert.equal(yestPayload.meta.stale, false, 'historical completed day is not stale');

  // Exact today before midnight-rollover scan still protects against fake -100% delta
  const todayRollover = await store.buildRichDashboardPayload({ client: 'all', model: 'all', range: 'today' });
  assert.equal(todayRollover.meta.completeness.complete, false);
  assert.equal(todayRollover.periodDelta.unavailable, 'scan-incomplete');

  // Case 2: 12m ago scan with through=today under balanced (15m bgMs -> 30m TTL) is NOT stale!
  store._base.clientScan = { dsh: { okAt: Date.now() - 12 * 60 * 1000, through: today, error: null } };
  store._richCache.clear();
  const todayFresh = await store.buildRichDashboardPayload({ client: 'all', model: 'all', range: 'today' });
  assert.equal(todayFresh.meta.completeness.complete, true, '12m-old scan is fresh under balanced policy TTL');
  assert.equal(todayFresh.meta.stale, false);
  assert.equal(todayFresh.periodDelta.unavailable, undefined);
});

test('Codex streaming delta parser isolates multi-day totals, dedupes heartbeats, and distributes true hourly buckets', async () => {
  const home = makeHome();
  const today = todayDateLocal();
  const yest = shiftDateLocal(today, -1);
  const [yy, ym, yd] = yest.split('-');
  const dir = path.join(home, '.codex', 'sessions', yy, ym, yd);
  fs.mkdirSync(dir, { recursive: true });
  const sid = '01a1beef-1111-2222-3333-444455556666';
  const y22 = new Date(`${yest}T22:00:00`).toISOString();
  const t09 = new Date(`${today}T09:15:00`).toISOString();
  const t14 = new Date(`${today}T14:20:00`).toISOString();
  const t14dup = new Date(`${today}T14:21:00`).toISOString();
  const t23 = new Date(`${today}T23:50:00`).toISOString();

  const ev = (ts, totalIn, totalOut, totalCache, totalReas = 0) => JSON.stringify({
    timestamp: ts,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: totalIn + totalCache,
          cached_input_tokens: totalCache,
          cache_write_input_tokens: 0,
          output_tokens: totalOut + totalReas,
          reasoning_output_tokens: totalReas,
          total_tokens: totalIn + totalCache + totalOut + totalReas,
        },
      },
    },
  });

  const lines = [
    JSON.stringify({ timestamp: y22, type: 'session_meta', payload: { id: sid, cwd: 'D:/work/Alpha', model: 'gpt-6.2-astra' } }),
    // Yesterday cumulative baseline = 500,000,000
    ev(y22, 1_000_000, 100_000, 498_900_000, 0),
    // Today 09:00 delta = +100,000 (90k cache, 9k in, 1k out)
    ev(t09, 1_009_000, 101_000, 498_990_000, 0),
    // Today 14:00 delta = +200,000 (180k cache, 18k in, 2k out)
    ev(t14, 1_027_000, 103_000, 499_170_000, 0),
    // Duplicate heartbeat at 14:21 (same total_token_usage -> must be skipped!)
    ev(t14dup, 1_027_000, 103_000, 499_170_000, 0),
    // Today 23:00 delta = +50,000 (45k cache, 4k in, 1k out)
    ev(t23, 1_031_000, 104_000, 499_215_000, 0),
  ];
  fs.writeFileSync(path.join(dir, `rollout-${yest}T22-00-00-${sid}.jsonl`), lines.join('\n') + '\n');

  const res = await collectTaskUsage({ client: 'codex', sinceDate: today, untilDate: today, home });
  assert.equal(res.tasks.length, 1);
  assert.equal(res.tasks[0].totalTokens, 350_000, 'excludes yesterday 500M baseline');
  assert.equal(res.taskWorkspaces[0].totalTokens, 350_000, 'workspace reflects only today delta');

  const hourly24 = deriveHourlyWindow(mergeHourlySupplement({ entries: [] }, res.intradayHourly), { sinceDate: today, untilDate: today, pad24: true });
  assert.equal(hourly24.find(h => h.hour === '09:00').totalTokens, 100_000);
  assert.equal(hourly24.find(h => h.hour === '14:00').totalTokens, 200_000);
  assert.equal(hourly24.find(h => h.hour === '23:00').totalTokens, 50_000);
  assert.equal(hourly24.find(h => h.hour === '22:00').totalTokens, 0, 'yesterday 22:00 excluded from today hourly');
});

test('Antigravity native full-transcript parser works without agySessions, preserves >256KB early hours, and isolates dates', async () => {
  const home = makeHome();
  const today = todayDateLocal();
  const yest = shiftDateLocal(today, -1);
  const agyDir = path.join(home, '.gemini', 'antigravity');
  const logDir = path.join(agyDir, 'brain', 'agy-native-1', '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });

  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(agyDir, 'conversation_summaries.db'));
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      step_count INTEGER,
      last_modified_time TEXT,
      workspace_uris TEXT,
      parent_conversation_id TEXT,
      nesting_depth INTEGER,
      agent_name TEXT
    );
  `);
  const wsUri = process.platform === 'win32' ? 'file:///d%3A/MODXS/CODING/NativeProj' : 'file:///workspace/NativeProj';
  const t22Ms = new Date(`${today}T22:10:00`).getTime();
  db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'agy-native-1', 'Long Native Session', '', 12, new Date(t22Ms).toISOString(), JSON.stringify([wsUri]), null, 0, '',
  );
  db.close();

  const y20Ms = new Date(`${yest}T20:00:00`).getTime();
  const t08Ms = new Date(`${today}T08:05:00`).getTime();
  const bigPad = 'P'.repeat(280_000); // > 256KB tail truncation threshold!
  const steps = [
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: new Date(y20Ms).toISOString(), model: 'gemini-4-neon-high', input_tokens: 1000, cache_read_tokens: 9000, output_tokens: 500 },
    { step_index: 2, type: 'PLANNER_RESPONSE', created_at: new Date(t08Ms).toISOString(), model: 'gemini-4-neon-high', input_tokens: 2000, cache_read_tokens: 18000, output_tokens: 400 },
    { step_index: 3, type: 'GENERIC', created_at: new Date(t08Ms + 5000).toISOString(), content: bigPad },
    { step_index: 4, type: 'PLANNER_RESPONSE', created_at: new Date(t22Ms).toISOString(), model: 'gemini-4-neon-high', input_tokens: 3000, cache_read_tokens: 27000, output_tokens: 600 },
  ];
  fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), steps.map(s => JSON.stringify(s)).join('\n') + '\n');

  // agySessions intentionally null -> proves zero dependency on tokscale session CLI
  const res = await collectTaskUsage({ client: 'antigravity', sinceDate: today, untilDate: today, agySessions: null, home });
  assert.equal(res.tasks.length, 1);
  assert.equal(res.tasks[0].id, 'agy-native-1');
  assert.equal(res.tasks[0].workspaceLabel, 'NativeProj');
  assert.equal(res.tasks[0].totalTokens, 51_000, 'sums only today 08:00 (20.4k) + 22:00 (30.6k), excluding yesterday 10.5k');
  assert.equal(res.taskWorkspaces[0].totalTokens, 51_000);

  const hourly24 = deriveHourlyWindow(mergeHourlySupplement({ entries: [] }, res.intradayHourly), { sinceDate: today, untilDate: today, pad24: true });
  assert.equal(hourly24.find(h => h.hour === '08:00').totalTokens, 20_400, 'early 08:00 step preserved past >256KB tool output');
  assert.equal(hourly24.find(h => h.hour === '22:00').totalTokens, 30_600);
  assert.equal(hourly24.find(h => h.hour === '20:00').totalTokens, 0, 'yesterday 20:00 excluded from today');
});

test('Store automatically backfills coverageFloor when index-v1.sqlite was migrated despite warm base-v3.json', async t => {
  const home = makeHome();
  const today = todayDateLocal();
  const yest = shiftDateLocal(today, -1);
  const [yy, mm, dd] = today.split('-');
  const tsYest = new Date(`${yest}T14:00:00`).toISOString();
  const tsToday = new Date(`${today}T09:00:00`).toISOString();

  // Seed real Codex session data spanning yesterday and today
  const codexDir = path.join(home, '.codex', 'sessions', yy, mm, dd);
  fs.mkdirSync(codexDir, { recursive: true });
  const id = '33333333-3333-4333-8333-333333333333';
  fs.writeFileSync(path.join(codexDir, `rollout-${yy}-${mm}-${dd}T08-00-00-${id}.jsonl`), [
    JSON.stringify({ type: 'session_meta', payload: { id, cwd: 'D:/work/HealProj' } }),
    JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.3-astra' } }),
    JSON.stringify({ timestamp: tsYest, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 5000, cached_input_tokens: 0, output_tokens: 500, total_tokens: 5500 }, last_token_usage: { input_tokens: 5000, cached_input_tokens: 0, output_tokens: 500, total_tokens: 5500 } } } }),
    JSON.stringify({ timestamp: tsToday, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 6000, cached_input_tokens: 0, output_tokens: 600, total_tokens: 6600 }, last_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, total_tokens: 1100 } } } }),
  ].join('\n') + '\n');

  // Seed a warm base-v3.json with STALE/CORRUPTED yesterday tokens, while SQLite has no synced_since yet
  const cacheDir = path.join(home, 'tokscale-usage');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, 'base-v3.json'), JSON.stringify({
    graphCoversAll: true,
    graph60dAt: Date.now(),
    graph60d: {
      meta: {},
      contributions: [
        { date: yest, totals: { tokens: 123, cost: 0, messages: 1 }, intensity: 1, tokenBreakdown: { input: 123, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, clients: [{ client: 'codex', modelId: 'gpt-6.3-astra', tokens: { input: 123, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, cost: 0, messages: 1 }] },
      ],
    },
    clientScan: { codex: { okAt: Date.now(), through: today, error: null } },
    observedClients: ['codex'],
    perClientModels: {},
  }));

  const store = new Store({ client: 'all', home, tokscaleBin: process.execPath }, quiet, {
    useNativeIndexer: true,
    runView: async () => { throw new Error('must not spawn tokscale'); },
  });
  t.after(() => store.dispose());
  store.setScope({ mode: 'custom', enabledClients: ['codex'] });

  await store.startProgressiveRefresh({ range: 'today' });

  const richYest = await store.buildRichDashboardPayload({ client: 'codex', model: 'all', range: 'yesterday' });
  assert.equal(richYest.metrics.totalTokens, 5_500, 'stale yesterday healed by automatic backfill even on range=today');
  const richToday = await store.buildRichDashboardPayload({ client: 'codex', model: 'all', range: 'today' });
  assert.equal(richToday.metrics.totalTokens, 1_100);
});

test('buildRichDashboardPayload serves native tasks/workspaces/hourly from SQLite and skips unobserved non-native CLI hints in default mode', async t => {
  const home = makeHome();
  const today = todayDateLocal();
  const yest = shiftDateLocal(today, -1);
  const [yy, mm, dd] = today.split('-');
  const tsYest = new Date(`${yest}T15:00:00`).toISOString();
  const tsToday = new Date(`${today}T11:00:00`).toISOString();

  // Seed Codex session + session_index.jsonl title
  const codexDir = path.join(home, '.codex', 'sessions', yy, mm, dd);
  fs.mkdirSync(codexDir, { recursive: true });
  const sid = '55555555-5555-4555-8555-555555555555';
  const rolloutPath = path.join(codexDir, `rollout-${yy}-${mm}-${dd}T11-00-00-${sid}.jsonl`);
  fs.writeFileSync(rolloutPath, [
    JSON.stringify({ type: 'session_meta', payload: { id: sid, cwd: 'D:/work/SqliteTasks' } }),
    JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.3-astra' } }),
    JSON.stringify({ timestamp: tsYest, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 2000, cached_input_tokens: 0, output_tokens: 200, total_tokens: 2200 }, last_token_usage: { input_tokens: 2000, cached_input_tokens: 0, output_tokens: 200, total_tokens: 2200 } } } }),
    JSON.stringify({ timestamp: tsToday, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 3000, cached_input_tokens: 0, output_tokens: 300, total_tokens: 3300 }, last_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, total_tokens: 1100 } } } }),
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(home, '.codex', 'session_index.jsonl'), JSON.stringify({ id: sid, thread_name: 'Fast SQLite Task Title', updated_at: tsToday }) + '\n');

  let cliSpawns = 0;
  const store = new Store({ client: 'all', home, tokscaleBin: process.execPath }, quiet, {
    useNativeIndexer: true,
    runView: async () => { cliSpawns++; throw new Error('default mode must skip speculative non-native CLI hints'); },
  });
  t.after(() => store.dispose());

  // Default mode: must complete with 0 external tokscale CLI spawns (e.g. skips unobserved zcode)
  await store.startProgressiveRefresh({ range: 'week' });
  assert.equal(cliSpawns, 0, 'zero external tokscale CLI spawns in default mode when no non-native client is observed');

  // Remove the raw rollout file to prove buildRichDashboardPayload reads tasks & multi-day hourly strictly from SQLite!
  fs.unlinkSync(rolloutPath);

  const richWeek = await store.buildRichDashboardPayload({ client: 'all', model: 'all', range: 'week' });
  assert.equal(richWeek.tasks.length, 1);
  assert.equal(richWeek.tasks[0].id, sid);
  assert.equal(richWeek.tasks[0].title, 'Fast SQLite Task Title');
  assert.equal(richWeek.tasks[0].totalTokens, 3_300);
  assert.equal(richWeek.workspaces[0].label, 'SqliteTasks');
  assert.equal(richWeek.workspaces[0].totalTokens, 3_300);
  assert.equal(richWeek.hourly.find(h => h.hour === '15:00')?.totalTokens, 2_200, 'multi-day hourly read from SQLite despite slim base-v3.json');
  assert.equal(richWeek.hourly.find(h => h.hour === '11:00')?.totalTokens, 1_100);
});

test('base-v3.json persists compact graph60d without redundant totals/zero fields/native workspaces, clears agySessions on native sync, and rehydrates losslessly', async t => {
  const home = makeHome();
  const today = todayDateLocal();
  const [yy, mm, dd] = today.split('-');
  const tsToday = new Date(`${today}T10:30:00`).toISOString();

  const codexDir = path.join(home, '.codex', 'sessions', yy, mm, dd);
  fs.mkdirSync(codexDir, { recursive: true });
  const sid = '77777777-7777-4777-8777-777777777777';
  fs.writeFileSync(path.join(codexDir, `rollout-${yy}-${mm}-${dd}T10-00-00-${sid}.jsonl`), [
    JSON.stringify({ type: 'session_meta', payload: { id: sid, cwd: 'D:/work/CompactBase' } }),
    JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.3-astra' } }),
    JSON.stringify({ timestamp: tsToday, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 4000, cached_input_tokens: 0, output_tokens: 500, total_tokens: 4500 }, last_token_usage: { input_tokens: 4000, cached_input_tokens: 0, output_tokens: 500, total_tokens: 4500 } } } }),
  ].join('\n') + '\n');

  const store1 = new Store({ client: 'all', home, tokscaleBin: process.execPath }, quiet, {
    useNativeIndexer: true,
    runView: async () => { throw new Error('must not spawn tokscale'); },
  });
  store1._base.agySessions = { todayDate: today, todayAt: Date.now(), todayEntries: [{ sessionId: 'stale-cli' }] };
  store1.setScope({ mode: 'custom', enabledClients: ['codex', 'antigravity'] });
  await store1.startProgressiveRefresh({ range: 'month' });

  // Verify persisted base-v3.json is compacted on disk
  const basePath = path.join(store1.dir, 'base-v3.json');
  const rawDisk = JSON.parse(fs.readFileSync(basePath, 'utf8'));
  assert.equal(rawDisk.agySessions, null, 'native antigravity sync clears stale agySessions');
  assert.deepEqual(rawDisk.workspaceEntries, [], 'native workspaces are not duplicated in base-v3.json');
  const d0 = rawDisk.graph60d.contributions[0];
  assert.equal(d0.totals, undefined, 'persisted day omits derivable totals');
  assert.equal(d0.tokenBreakdown, undefined, 'persisted day omits derivable tokenBreakdown');
  assert.equal(d0.clients[0].providerId, undefined, 'persisted client omits empty providerId');
  assert.equal(d0.clients[0].tokens.cacheWrite, undefined, 'persisted tokens omit zero fields');

  // Dispose must release in-memory caches cleanly
  store1.dispose();
  assert.equal(store1._richCache.size, 0);
  assert.equal(store1._queries.size, 0);

  // Reloading from compacted base-v3.json rehydrates full in-memory structure and serves month workspaces from SQLite
  const store2 = new Store({ client: 'all', home, tokscaleBin: process.execPath }, quiet, {
    useNativeIndexer: true,
    runView: async () => { throw new Error('must not spawn tokscale'); },
  });
  t.after(() => store2.dispose());
  assert.equal(store2._base.graph60d.contributions[0].totals.tokens, 4500, 'rehydrates totals from compact disk graph60d');
  const richMonth = await store2.buildRichDashboardPayload({ client: 'all', model: 'all', range: 'month' });
  assert.equal(richMonth.metrics.totalTokens, 4500);
  assert.equal(richMonth.workspaces[0]?.label, 'CompactBase', 'serves month workspaces from SQLite');
});


