import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildArgs, resolveTokscaleBin, prepareCodexWindowEnv, prepareAntigravityWindowHome } from '../lib/tokscale.mjs';
import { loadCodexTasks } from '../lib/tasks.mjs';
import { metrics, deriveDaily, deriveTodayHourly, todayDateLocal } from '../lib/store.mjs';
import { formatSummary, fmtInt, fmtPct } from '../lib/views.mjs';

test('buildArgs: default report month', () => {
  assert.deepEqual(buildArgs({ range: 'month' }), ['-c', 'dsh', '--json', '--no-spinner', '--group-by', 'client,provider,model', '--month']);
});
test('buildArgs: today / yesterday / week / year', () => {
  assert.deepEqual(buildArgs({ range: 'today' }), ['-c', 'dsh', '--json', '--no-spinner', '--group-by', 'client,provider,model', '--today']);
  assert.deepEqual(buildArgs({ range: 'yesterday' }), ['-c', 'dsh', '--json', '--no-spinner', '--group-by', 'client,provider,model', '--yesterday']);
  assert.deepEqual(buildArgs({ range: 'week' }), ['-c', 'dsh', '--json', '--no-spinner', '--group-by', 'client,provider,model', '--week']);
  const y = buildArgs({ range: 'year' });
  assert.equal(y[y.length - 2], '--year');
});
test('buildArgs: all => no date filter', () => {
  assert.deepEqual(buildArgs({ range: 'all' }), ['-c', 'dsh', '--json', '--no-spinner', '--group-by', 'client,provider,model']);
});
test('buildArgs: subcommand + custom client + since/until + home', () => {
  assert.deepEqual(
    buildArgs({ sub: 'hourly', client: 'dsh', since: '2026-11-01', until: '2026-11-17', home: '/fixture/.dsh' }),
    ['hourly', '-c', 'dsh', '--json', '--no-spinner', '--since', '2026-11-01', '--until', '2026-11-17', '--home', '/fixture/.dsh'],
  );
});
test('buildArgs: since overrides range flag', () => {
  const a = buildArgs({ range: 'month', since: '2026-11-01' });
  assert.ok(!a.includes('--month'));
  assert.ok(a.includes('--since'));
});

test('resolveTokscaleBin: explicit config wins', () => {
  const b = resolveTokscaleBin({ tokscaleBin: 'X:/tokscale.exe' });
  assert.equal(b.kind, 'file');
  assert.equal(b.path, 'X:/tokscale.exe');
  assert.equal(b.source, 'config');
});

const report = {
  groupBy: 'client,model',
  entries: [
    { client: 'dsh', model: 'qoder-cn/qmodel_latest', provider: 'magpie', input: 1000, output: 200, cacheRead: 8000, cacheWrite: 0, reasoning: 0, messageCount: 10, cost: 0 },
    { client: 'dsh', model: 'group/ds', provider: 'magpie', input: 100, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, messageCount: 2, cost: 0.5 },
  ],
  totalInput: 1100, totalOutput: 220, totalCacheRead: 8000, totalCacheWrite: 0,
  totalMessages: 12, totalCost: 0.5, processingTimeMs: 30000,
};

test('metrics: totals + cache-hit rate', () => {
  const m = metrics(report);
  assert.equal(m.input, 1100);
  assert.equal(m.output, 220);
  assert.equal(m.cacheRead, 8000);
  assert.equal(m.messages, 12);
  assert.equal(m.cost, 0.5);
  assert.equal(m.totalTokens, 1100 + 220 + 8000);
  assert.ok(Math.abs(m.cacheHitRate - 8000 / 9100) < 1e-9);
  assert.equal(m.entries.length, 2);
});
test('metrics: null-safe', () => {
  assert.equal(metrics(null), null);
  assert.equal(metrics(undefined), null);
  const z = metrics({});
  assert.equal(z.input, null);
  assert.equal(z.reasoning, null);
  assert.equal(z.totalTokens, null);
  assert.equal(z.cacheHitRate, null);
  assert.equal(z.cost, null);
  assert.equal(z.messages, null);
  assert.equal(z.processingTimeMs, null);
  assert.equal(metrics({ ...report, totalCacheRead: undefined }).cacheHitRate, null);
  assert.equal(metrics({ ...report, totalInput: NaN }).totalTokens, null);
  assert.equal(metrics({ ...report, entries: [{ reasoning: 1 }, {}] }).reasoning, null);
  assert.equal(metrics({ ...report, totalInput: 0, totalCacheRead: 0 }).cacheHitRate, 0);
});

const hourly = {
  entries: [
    { hour: '2026-11-16 23:00', input: 10, output: 1, cacheRead: 5, cacheWrite: 0, messageCount: 1, turnCount: 1, cost: 0 },
    { hour: '2026-11-17 09:00', input: 100, output: 10, cacheRead: 50, cacheWrite: 0, messageCount: 2, turnCount: 2, cost: 0.1 },
    { hour: '2026-11-17 19:00', input: 200, output: 20, cacheRead: 80, cacheWrite: 0, messageCount: 3, turnCount: 3, cost: 0.2 },
    { hour: 'bad-hour', input: 999, output: 999, cacheRead: 999, messageCount: 999 },
  ],
};
test('deriveDaily: aggregates hourly into sorted day buckets, skips malformed', () => {
  const d = deriveDaily(hourly);
  assert.equal(d.length, 2);
  assert.equal(d[0].date, '2026-11-16');
  assert.equal(d[1].date, '2026-11-17');
  assert.equal(d[1].input, 300);
  assert.equal(d[1].output, 30);
  assert.equal(d[1].cacheRead, 130);
  assert.equal(d[1].messages, 5);
  assert.ok(Math.abs(d[1].cost - 0.3) < 1e-9);
});
test('deriveTodayHourly: filters to today, HH:MM labels, sorted', () => {
  const h = deriveTodayHourly(hourly, '2026-11-17');
  assert.equal(h.length, 2);
  assert.equal(h[0].hour, '09:00');
  assert.equal(h[1].hour, '19:00');
  assert.equal(h[1].input, 200);
  assert.equal(h[1].turns, 3);
});
test('todayDateLocal: YYYY-MM-DD', () => {
  assert.match(todayDateLocal(new Date(2026, 10, 17)), /^2026-11-17$/);
});

test('formatSummary: contains totals, cache-hit, per-model, cost note', () => {
  const s = formatSummary({ report, range: 'month', cached: true, updatedAt: Date.now() }, metrics(report));
  assert.match(s, /DSH token usage — month/);
  assert.match(s, /engine: tokscale/);
  assert.match(s, /Cache hit rate/);
  assert.match(s, /qoder-cn\/qmodel_latest/);
  assert.match(s, /Per model/);
  assert.match(s, /\(cached\)/);
});
test('formatSummary: zero-cost note when cost is 0', () => {
  const zero = { ...report, totalCost: 0 };
  const s = formatSummary({ report: zero, range: 'today' }, metrics(zero));
  assert.match(s, /cost is 0/);
});
test('formatSummary: no data', () => {
  assert.match(formatSummary({ report: null, range: 'month' }, null), /No usage data/);
});

test('fmtInt / fmtPct', () => {
  assert.equal(fmtInt(950), '950');
  assert.equal(fmtInt(1500), '1.5K');
  assert.equal(fmtInt(2_500_000), '2.50M');
  assert.equal(fmtPct(0.879), '87.9%');
});

test('prepareCodexWindowEnv: stages resumed old-folder Codex threads by mtime and skips untouched archives', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-win-test-'));
  try {
    const codexHome = path.join(tmpRoot, '.codex');
    const oldDir = path.join(codexHome, 'sessions', '2026', '06', '09');
    const decDir = path.join(codexHome, 'sessions', '2026', '12', '05');
    const archDir = path.join(codexHome, 'archived_sessions');
    fs.mkdirSync(oldDir, { recursive: true });
    fs.mkdirSync(decDir, { recursive: true });
    fs.mkdirSync(archDir, { recursive: true });

    // Create >25 archived files (stale mtime) to trigger bounded windowing
    const oldTime = new Date('2026-06-09T12:00:00Z');
    const dec05Time = new Date('2026-12-05T12:00:00Z');
    const dec11Time = new Date('2026-12-11T14:00:00Z');
    for (let i = 0; i < 28; i++) {
      const af = path.join(archDir, `rollout-2026-06-01T00-00-00-${i}.jsonl`);
      fs.writeFileSync(af, '{}\n');
      fs.utimesSync(af, oldTime, oldTime);
    }

    const resumedFile = path.join(oldDir, 'rollout-2026-06-09T17-27-36-resumed.jsonl');
    const untouchedOld = path.join(oldDir, 'rollout-2026-06-09T10-00-00-old.jsonl');
    const dec05File = path.join(decDir, 'rollout-2026-12-05T18-00-00-prev.jsonl');
    fs.writeFileSync(resumedFile, '{"type":"session_meta"}\n');
    fs.writeFileSync(untouchedOld, '{"type":"session_meta"}\n');
    fs.writeFileSync(dec05File, '{"type":"session_meta"}\n');
    fs.utimesSync(resumedFile, dec11Time, dec11Time);
    fs.utimesSync(untouchedOld, oldTime, oldTime);
    fs.utimesSync(dec05File, dec05Time, dec05Time);

    const env = prepareCodexWindowEnv({ client: 'codex', since: '2026-12-11', until: '2026-12-11', home: tmpRoot });
    assert.ok(env && env.CODEX_HOME, 'expected bounded CODEX_HOME window');
    assert.equal(fs.existsSync(path.join(env.CODEX_HOME, 'sessions', '2026', '06', '09', 'rollout-2026-06-09T17-27-36-resumed.jsonl')), true);
    assert.equal(fs.existsSync(path.join(env.CODEX_HOME, 'sessions', '2026', '06', '09', 'rollout-2026-06-09T10-00-00-old.jsonl')), false);
    assert.equal(fs.existsSync(path.join(env.CODEX_HOME, 'sessions', '2026', '12', '05', 'rollout-2026-12-05T18-00-00-prev.jsonl')), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('prepareAntigravityWindowHome: stages active DBs by max(db, non-empty wal) and skips 0-byte startup WAL touches', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-win-test-'));
  try {
    const convDir = path.join(tmpRoot, '.gemini', 'antigravity', 'conversations');
    fs.mkdirSync(convDir, { recursive: true });

    const oldTime = new Date('2026-11-15T12:00:00Z');
    const dec18Time = new Date('2026-12-18T14:00:00Z');

    // >25 historical DBs with 0-byte WAL touched on Dec 18 must NOT be pulled into Dec 18 window
    for (let i = 0; i < 26; i++) {
      const id = `old-zero-wal-${i}`;
      const dbFile = path.join(convDir, `${id}.db`);
      const walFile = path.join(convDir, `${id}.db-wal`);
      fs.writeFileSync(dbFile, 'old-db');
      fs.writeFileSync(walFile, '');
      fs.utimesSync(dbFile, oldTime, oldTime);
      fs.utimesSync(walFile, dec18Time, dec18Time);
    }

    // One old .db with non-empty Dec 18 .db-wal + .db-shm MUST be included with all companion files
    const activeId = 'active-wal-session';
    const actDb = path.join(convDir, `${activeId}.db`);
    const actWal = path.join(convDir, `${activeId}.db-wal`);
    const actShm = path.join(convDir, `${activeId}.db-shm`);
    fs.writeFileSync(actDb, 'active-db');
    fs.writeFileSync(actWal, 'non-empty-wal-bytes');
    fs.writeFileSync(actShm, 'shm');
    fs.utimesSync(actDb, oldTime, oldTime);
    fs.utimesSync(actWal, dec18Time, dec18Time);
    fs.utimesSync(actShm, dec18Time, dec18Time);

    const stageHome = prepareAntigravityWindowHome({ client: 'antigravity-extension', since: '2026-12-18', until: '2026-12-18', home: tmpRoot });
    assert.ok(stageHome, 'expected bounded Antigravity stageHome');
    const stageConv = path.join(stageHome, '.gemini', 'antigravity', 'conversations');
    assert.equal(fs.existsSync(path.join(stageConv, `${activeId}.db`)), true);
    assert.equal(fs.existsSync(path.join(stageConv, `${activeId}.db-wal`)), true);
    assert.equal(fs.existsSync(path.join(stageConv, `${activeId}.db-shm`)), true);
    assert.equal(fs.existsSync(path.join(stageConv, 'old-zero-wal-0.db')), false);

    // Mixed clients or range='all' must return undefined so non-AGY stores are never redirected
    assert.equal(prepareAntigravityWindowHome({ client: 'dsh,antigravity-extension', since: '2026-12-18', until: '2026-12-18', home: tmpRoot }), undefined);
    assert.equal(prepareAntigravityWindowHome({ client: 'antigravity-extension', range: 'all', home: tmpRoot }), undefined);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('loadCodexTasks: finds resumed old-folder threads and prefers latest tail model', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-tasks-test-'));
  try {
    const oldDir = path.join(tmpRoot, 'sessions', '2026', '11', '17');
    fs.mkdirSync(oldDir, { recursive: true });
    const rollout = path.join(oldDir, 'rollout-2026-11-17T19-36-24-01a1e94b-3b4c-71a2-a72c-9082853a2502.jsonl');
    const lines = [
      JSON.stringify({ timestamp: '2026-11-17T11:36:24.000Z', type: 'session_meta', payload: { id: '01a1e94b-3b4c-71a2-a72c-9082853a2502', cwd: 'D:/work/demo', model: 'gpt-6-luna' } }),
      JSON.stringify({ timestamp: '2026-12-11T14:00:00.000Z', type: 'turn_context', payload: { model: 'gpt-6.2-astra' } }),
      JSON.stringify({ timestamp: '2026-12-11T14:05:37.222Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 232436, cached_input_tokens: 232192, cache_write_input_tokens: 0, output_tokens: 349, reasoning_output_tokens: 308, total_tokens: 232785 } } } }),
    ];
    fs.writeFileSync(rollout, lines.join('\n') + '\n');
    // Stale session_index.jsonl (frozen at 2026-12-04) must not clobber fresh 2026-12-11 rollout activity
    fs.writeFileSync(
      path.join(tmpRoot, 'session_index.jsonl'),
      JSON.stringify({ id: '01a1e94b-3b4c-71a2-a72c-9082853a2502', thread_name: 'Astra-前仿3', updated_at: '2026-12-04T12:00:00.000Z' }) + '\n',
    );
    const dec11Time = new Date('2026-12-11T14:05:37Z');
    fs.utimesSync(rollout, dec11Time, dec11Time);

    const tasks = await loadCodexTasks({ codexHome: tmpRoot, sinceDate: '2026-12-11', untilDate: '2026-12-11' });
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].id, '01a1e94b-3b4c-71a2-a72c-9082853a2502');
    assert.equal(tasks[0].title, 'Astra-前仿3');
    assert.equal(tasks[0].model, 'gpt-6.2-astra');
    assert.equal(tasks[0].totalTokens, 232785);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});