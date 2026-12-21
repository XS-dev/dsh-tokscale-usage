import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { normalizeModelKey, lookupModelPricing, estimateModelCost, resetPricingCache } from '../lib/pricing.mjs';
import { NativeIndexer, NATIVE_HARNESSES, NATIVE_HARNESS_INFO, resolveFastScanBin } from '../lib/native-indexer.mjs';
import { Store, todayDateLocal } from '../lib/store.mjs';
import { loadDshTasks, loadCodexTasks, canonAntigravityModel } from '../lib/tasks.mjs';
import { shiftDateLocal } from '../lib/store.mjs';

const workRoot = fileURLToPath(new URL('./.work/native-indexer/', import.meta.url));
fs.mkdirSync(workRoot, { recursive: true });
const quiet = { info() {}, warn() {}, error() {} };

function makeTempEnv() {
  const dir = fs.mkdtempSync(path.join(workRoot, 'case-'));
  const home = path.join(dir, 'home');
  const cacheDir = path.join(dir, 'cache');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  return { dir, home, cacheDir };
}

function seedAllTenHarnesses(home, today) {
  const [yy, mm, dd] = today.split('-');
  const ts10 = new Date(`${today}T10:15:00`).toISOString();
  const ms11 = new Date(`${today}T11:20:00`).getTime();

  // 1. DSH (overview-cache.v3 shard)
  const dshV3 = path.join(home, '.dsh', 'storages', 'dsh-context', 'overview-cache.v3');
  fs.mkdirSync(dshV3, { recursive: true });
  fs.writeFileSync(path.join(dshV3, 'shard-00.json'), JSON.stringify({
    format: 3,
    savedAt: ms11,
    sessions: [{
      materialization: {
        facts: { id: 'dsh-s1', createdAt: ms11, cwd: 'D:\\work\\DshProj', origin: 'main' },
        title: 'DSH Native V3 Test',
        values: {
          sessionListMetadata: { blank: false },
          contextTimeline: { model: 'claude-sonnet-4-6', generatedReasoning: 200, generatedAnswerTokens: 800, contextWindow: 200000, current: { total: 5000 }, counts: { turns: 2, steps: 5 }, timing: { speedTokens: 1000, speedMs: 10000, ttftMs: 1000, calls: 2, toolCalls: 1 } },
          contextActivity: { days: { [today]: { tokens: 10_000, requests: 2, cost: { anthropic: { 'claude-sonnet-4-6': { peak: { uncached: 1000, cacheRead: 8000, cacheWrite: 200, output: 600 } } } } } } },
        },
      },
      identity: { mtimeMs: ms11 },
    }],
  }));

  // 2. Codex (incremental JSONL with duplicate heartbeat)
  const codexDir = path.join(home, '.codex', 'sessions', yy, mm, dd);
  fs.mkdirSync(codexDir, { recursive: true });
  const codexSid = '01a1aaaa-0000-1111-2222-333344445555';
  const codexFile = path.join(codexDir, `rollout-${today}T10-00-00-${codexSid}.jsonl`);
  fs.writeFileSync(codexFile, [
    JSON.stringify({ timestamp: ts10, type: 'session_meta', payload: { id: codexSid, cwd: 'D:/work/CodexProj', model: 'gpt-5.2-codex' } }),
    JSON.stringify({ timestamp: ts10, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 10000, cached_input_tokens: 8000, cache_write_input_tokens: 0, output_tokens: 500, reasoning_output_tokens: 100, total_tokens: 10500 } } } }),
    // Duplicate heartbeat must be ignored
    JSON.stringify({ timestamp: ts10, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 10000, cached_input_tokens: 8000, cache_write_input_tokens: 0, output_tokens: 500, reasoning_output_tokens: 100, total_tokens: 10500 } } } }),
  ].join('\n') + '\n');

  // 3. Antigravity (conversation_summaries.db + transcript.jsonl)
  const agyDir = path.join(home, '.gemini', 'antigravity');
  const agyLog = path.join(agyDir, 'brain', 'agy-1', '.system_generated', 'logs');
  fs.mkdirSync(agyLog, { recursive: true });
  const agyDb = new DatabaseSync(path.join(agyDir, 'conversation_summaries.db'));
  agyDb.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, last_modified_time TEXT, workspace_uris TEXT)');
  agyDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)').run(
    'agy-1', ts10, JSON.stringify([process.platform === 'win32' ? 'file:///d%3A/work/AgyProj' : 'file:///work/AgyProj']),
  );
  agyDb.close();
  fs.writeFileSync(path.join(agyLog, 'transcript.jsonl'), [
    JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: ts10, model: 'gemini-2.5-pro-high', input_tokens: 1000, cache_read_tokens: 4000, output_tokens: 500 }),
  ].join('\n') + '\n');

  // 4. Claude Code (streaming duplicate message.id chunks -> keep max delta only)
  const claudeDir = path.join(home, '.claude', 'projects', 'proj-a');
  fs.mkdirSync(claudeDir, { recursive: true });
  const claudeFile = path.join(claudeDir, 'sess-claude-1.jsonl');
  fs.writeFileSync(claudeFile, [
    JSON.stringify({ timestamp: ts10, cwd: 'D:/work/ClaudeProj', sessionId: 'sess-claude-1', message: { id: 'msg_1', model: 'claude-sonnet-4-6', usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 2000, cache_creation_input_tokens: 0 } } }),
    JSON.stringify({ timestamp: ts10, cwd: 'D:/work/ClaudeProj', sessionId: 'sess-claude-1', message: { id: 'msg_1', model: 'claude-sonnet-4-6', usage: { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 2000, cache_creation_input_tokens: 0, output_tokens_details: { thinking_tokens: 100 } } } }),
  ].join('\n') + '\n');

  // 5. Gemini CLI chat JSON
  const gemDir = path.join(home, '.gemini', 'tmp', 'proj-g', 'chats');
  fs.mkdirSync(gemDir, { recursive: true });
  fs.writeFileSync(path.join(gemDir, 'session-g1.json'), JSON.stringify({
    sessionId: 'g-1',
    cwd: 'D:/work/GemProj',
    messages: [{ timestamp: ts10, model: 'gemini-2.5-flash', tokens: { input: 2000, output: 300, cached: 1000, thoughts: 50 } }],
  }));

  // 6. Qwen chat JSON
  const qwenDir = path.join(home, '.qwen', 'tmp', 'proj-q', 'chats');
  fs.mkdirSync(qwenDir, { recursive: true });
  fs.writeFileSync(path.join(qwenDir, 'session-q1.json'), JSON.stringify({
    sessionId: 'q-1',
    cwd: 'D:/work/QwenProj',
    messages: [{ timestamp: ts10, model: 'qwen3-coder', tokens: { input: 1500, output: 400, cached: 500 } }],
  }));

  // 7. OpenCode SQLite DB
  const ocDir = path.join(home, '.local', 'share', 'opencode');
  fs.mkdirSync(ocDir, { recursive: true });
  const ocDb = new DatabaseSync(path.join(ocDir, 'opencode.db'));
  ocDb.exec('CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT); CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);');
  ocDb.prepare('INSERT INTO session VALUES (?, ?)').run('oc-s1', 'D:/work/OcProj');
  ocDb.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(
    'oc-m1', 'oc-s1', ms11,
    JSON.stringify({ modelID: 'deepseek-chat', time: { created: ms11 }, tokens: { input: 1000, output: 250, reasoning: 50, cache: { read: 500, write: 0 } } }),
  );
  ocDb.close();

  // 8, 9, 10. Cline, Roo Code, Kilo Code (VS Code globalStorage ui_messages.json)
  const gsRoot = path.join(home, 'AppData', 'Roaming', 'Code', 'User', 'globalStorage');
  for (const [extId, model, tokIn] of [
    ['saoudrizwan.claude-dev', 'claude-sonnet-4-5', 1100],
    ['rooveterinaryinc.roo-cline', 'claude-opus-4-6', 1200],
    ['kilocode.kilo-code', 'gpt-4o', 1300],
  ]) {
    const td = path.join(gsRoot, extId, 'tasks', `task-${extId}`);
    fs.mkdirSync(td, { recursive: true });
    fs.writeFileSync(path.join(td, 'task_metadata.json'), JSON.stringify({ model_usage: [{ model_id: model }], cwd: `D:/work/${extId}` }));
    fs.writeFileSync(path.join(td, 'ui_messages.json'), JSON.stringify([
      { type: 'say', say: 'api_req_started', ts: ms11, text: JSON.stringify({ tokensIn: tokIn, tokensOut: 200, cacheReads: 300, cacheWrites: 50, cost: 0.05 }) },
    ]));
  }

  return { codexFile, claudeFile, ts10 };
}

function seedBatchTwoHarnesses(home, today) {
  const ts10 = new Date(`${today}T10:15:00`).toISOString();
  const ms11 = new Date(`${today}T11:20:00`).getTime();

  // 11. Pi Agent (header + model_change + assistant usage with cost.total + ignored reasoning)
  const piDir = path.join(home, '.pi', 'agent', 'sessions', 'proj-pi');
  fs.mkdirSync(piDir, { recursive: true });
  const piFile = path.join(piDir, 'sess-pi-1.jsonl');
  fs.writeFileSync(piFile, [
    JSON.stringify({ type: 'session', id: 'pi-s1', cwd: 'D:/work/PiProj', timestamp: ts10 }),
    JSON.stringify({ type: 'model_change', modelId: 'claude-sonnet-4-6' }),
    JSON.stringify({
      type: 'message',
      timestamp: ts10,
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        usage: { input: 1000, output: 200, cacheRead: 500, cacheWrite: 100, reasoning: 999, cost: { total: 0.12 } },
      },
    }),
  ].join('\n') + '\n');

  // 12. Oh My Pi (OMP)
  const ompDir = path.join(home, '.omp', 'agent', 'sessions', 'proj-omp');
  fs.mkdirSync(ompDir, { recursive: true });
  fs.writeFileSync(path.join(ompDir, 'sess-omp-1.jsonl'), [
    JSON.stringify({ type: 'session', id: 'omp-s1', cwd: 'D:/work/OmpProj', timestamp: ts10 }),
    JSON.stringify({
      type: 'message',
      timestamp: ts10,
      message: { role: 'assistant', model: 'gpt-4o', usage: { input: 600, output: 150, cacheRead: 250, cacheWrite: 0 } },
    }),
  ].join('\n') + '\n');

  // 13. GitHub Copilot (session-store.db + otel JSONL)
  const copilotDir = path.join(home, '.copilot');
  const copilotOtelDir = path.join(copilotDir, 'otel');
  fs.mkdirSync(copilotOtelDir, { recursive: true });
  const cpDb = new DatabaseSync(path.join(copilotDir, 'session-store.db'));
  cpDb.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, created_at TEXT);
    CREATE TABLE assistant_usage_events (
      id INTEGER PRIMARY KEY, session_id TEXT, model TEXT, copilot_usage_model TEXT,
      input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
      reasoning_tokens INTEGER, total_nano_aiu INTEGER, created_at TEXT
    );
  `);
  cpDb.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run('cp-s1', 'D:/work/CopilotProj', ts10);
  // input_tokens includes cache_read (400) + cache_write (100) -> net input = 500; sum = 500+400+100+200+50 = 1250
  cpDb.prepare('INSERT INTO assistant_usage_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    1, 'cp-s1', 'gpt-4o', 'gpt-4o', 1000, 200, 400, 100, 50, 5_000_000_000, ts10,
  );
  cpDb.close();
  fs.writeFileSync(path.join(copilotOtelDir, 'copilot.jsonl'), [
    JSON.stringify({
      resourceSpans: [{
        scopeSpans: [{
          spans: [{
            startTimeUnixNano: String(ms11 * 1_000_000),
            attributes: [
              { key: 'gen_ai.response.model', value: { stringValue: 'claude-sonnet-4-5' } },
              { key: 'gen_ai.usage.input_tokens', value: { intValue: 300 } },
              { key: 'gen_ai.usage.output_tokens', value: { intValue: 100 } },
              { key: 'gen_ai.usage.cache_read.input_tokens', value: { intValue: 50 } },
            ],
          }],
        }],
      }],
    }),
  ].join('\n') + '\n');

  // 14. Factory Droid (*.settings.json with custom:Claude-Sonnet-4.5-[Anthropic] normalization)
  const droidDir = path.join(home, '.factory', 'sessions', 'grp-d');
  fs.mkdirSync(droidDir, { recursive: true });
  fs.writeFileSync(path.join(droidDir, 'sess-droid-1.settings.json'), JSON.stringify({
    model: 'custom:Claude-Sonnet-4.5-[Anthropic]',
    providerLockTimestamp: ts10,
    tokenUsage: { inputTokens: 800, outputTokens: 200, cacheReadTokens: 300, cacheCreationTokens: 100, thinkingTokens: 50 },
  }));

  // 15. Kimi CLI (config.json + StatusUpdate) + Kimi Code (usage.record)
  const kimiCliDir = path.join(home, '.kimi', 'sessions', 'g1', 's1');
  fs.mkdirSync(kimiCliDir, { recursive: true });
  fs.writeFileSync(path.join(home, '.kimi', 'config.json'), JSON.stringify({ model: 'kimi-for-coding' }));
  fs.writeFileSync(path.join(kimiCliDir, 'wire.jsonl'), [
    JSON.stringify({
      timestamp: ms11 / 1000,
      message: { type: 'StatusUpdate', payload: { token_usage: { input_other: 700, output: 200, input_cache_read: 100, input_cache_creation: 50 } } },
    }),
  ].join('\n') + '\n');
  const kimiCodeDir = path.join(home, '.kimi-code', 'sessions', 'w1', 's2', 'agents', 'main');
  fs.mkdirSync(kimiCodeDir, { recursive: true });
  fs.writeFileSync(path.join(kimiCodeDir, 'wire.jsonl'), [
    JSON.stringify({
      type: 'usage.record',
      timestamp: ts10,
      model: 'kimi-k2',
      payload: { tokenUsage: { inputOther: 400, output: 100, inputCacheRead: 50, inputCacheCreation: 0 } },
    }),
  ].join('\n') + '\n');

  // 16. OpenClaw (SQLite + JSONL with overlapping event id that MUST be deduped)
  const ocAgentDbDir = path.join(home, '.openclaw', 'agents', 'main', 'agent');
  const ocAgentSessDir = path.join(home, '.openclaw', 'agents', 'main', 'sessions');
  const ocCodexHomeDir = path.join(ocAgentSessDir, 'codex-home', 'sessions');
  fs.mkdirSync(ocAgentDbDir, { recursive: true });
  fs.mkdirSync(ocCodexHomeDir, { recursive: true });
  const clawDb = new DatabaseSync(path.join(ocAgentDbDir, 'openclaw-agent.sqlite'));
  clawDb.exec(`
    CREATE TABLE sessions (session_id TEXT PRIMARY KEY, model_provider TEXT, model TEXT);
    CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, event_json TEXT, created_at TEXT);
  `);
  clawDb.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run('claw-s1', 'anthropic', 'claude-sonnet-4-6');
  const dupEvent = {
    type: 'message',
    id: 'evt-dup-1',
    message: { role: 'assistant', timestamp: ms11, model: 'claude-sonnet-4-6', usage: { input: 500, output: 100, cacheRead: 200, cacheWrite: 0 } },
  };
  clawDb.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, ?)').run('claw-s1', 1, JSON.stringify(dupEvent), ts10);
  clawDb.close();
  fs.writeFileSync(path.join(ocAgentSessDir, 'claw-s1.jsonl'), [
    JSON.stringify(dupEvent), // MUST be deduped against SQLite
    JSON.stringify({
      type: 'message',
      id: 'evt-only-jsonl',
      message: { role: 'assistant', timestamp: ms11, model: 'claude-sonnet-4-6', usage: { input: 300, output: 100, cacheRead: 0, cacheWrite: 0 } },
    }),
    // Artifact message MUST be ignored
    JSON.stringify({
      type: 'message',
      id: 'evt-artifact',
      message: { role: 'assistant', api: 'openclaw-transcript', model: 'delivery-mirror', timestamp: ms11, usage: { input: 9999, output: 0 } },
    }),
  ].join('\n') + '\n');
  // Nested codex-home JSONL MUST be skipped
  fs.writeFileSync(path.join(ocCodexHomeDir, 'rollout-skip.jsonl'), JSON.stringify({
    type: 'message',
    id: 'evt-skip-codex',
    message: { role: 'assistant', timestamp: ms11, model: 'gpt-5', usage: { input: 8888, output: 0 } },
  }) + '\n');

  // 17. Kilo CLI (kilo.db using OpenCode schema)
  const kiloDir = path.join(home, '.local', 'share', 'kilo');
  fs.mkdirSync(kiloDir, { recursive: true });
  const kiloDb = new DatabaseSync(path.join(kiloDir, 'kilo.db'));
  kiloDb.exec('CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT); CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);');
  kiloDb.prepare('INSERT INTO session VALUES (?, ?)').run('kilo-s1', 'D:/work/KiloProj');
  kiloDb.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(
    'kilo-m1', 'kilo-s1', ms11,
    JSON.stringify({ modelID: 'deepseek-chat', time: { created: ms11 }, tokens: { input: 900, output: 200, reasoning: 0, cache: { read: 100, write: 0 } } }),
  );
  kiloDb.close();

  // 18. Block Goose (sessions.db with usage_ledger + uncovered remainder)
  const gooseDir = path.join(home, '.local', 'share', 'goose', 'sessions');
  fs.mkdirSync(gooseDir, { recursive: true });
  const gDb = new DatabaseSync(path.join(gooseDir, 'sessions.db'));
  gDb.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, model_config_json TEXT, created_at TEXT,
      total_tokens INTEGER, input_tokens INTEGER, output_tokens INTEGER,
      accumulated_total_tokens INTEGER, accumulated_input_tokens INTEGER, accumulated_output_tokens INTEGER
    );
    CREATE TABLE usage_ledger (
      id INTEGER PRIMARY KEY, session_id TEXT, created_timestamp INTEGER, model TEXT,
      input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER, cost_source TEXT
    );
  `);
  gDb.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'g-s1', JSON.stringify({ model_name: 'gpt-4o' }), ts10, 1000, 700, 300, 1000, 700, 300,
  );
  // Dated ledger covers 400 in + 100 out = 500; remainder should be 300 in + 200 out = 500 -> total 1000
  gDb.prepare('INSERT INTO usage_ledger VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    1, 'g-s1', Math.floor(ms11 / 1000), 'gpt-4o', 400, 100, 500, 'provider',
  );
  gDb.close();

  // 19. Cursor cache (usage.json wins over usage.csv; usage.legacy.csv adds legacy account)
  const cursorDir = path.join(home, '.config', 'tokscale', 'cursor-cache');
  fs.mkdirSync(cursorDir, { recursive: true });
  fs.writeFileSync(path.join(cursorDir, 'usage.json'), JSON.stringify({
    usageEventsDisplay: [{
      conversationId: 'cur-conv-1',
      timestamp: String(ms11),
      model: 'claude-sonnet-4-5',
      chargedCents: 25,
      tokenUsage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 300, cacheWriteTokens: 100 },
    }],
  }));
  // Same stem `usage.csv` MUST be skipped because `usage.json` exists
  fs.writeFileSync(path.join(cursorDir, 'usage.csv'), [
    'Date,Model,Input (w/ Cache Write),Input (w/o Cache Write),Cache Read,Output Tokens,Total Tokens,Cost',
    `${ts10},claude-sonnet-4-5,0,99999,0,0,99999,1.00`,
  ].join('\n'));
  // Distinct stem `usage.legacy.csv` SHOULD be included
  fs.writeFileSync(path.join(cursorDir, 'usage.legacy.csv'), [
    'Date,Kind,Model,Max Mode,Input (w/ Cache Write),Input (w/o Cache Write),Cache Read,Output Tokens,Total Tokens,Cost',
    `${ts10},Included,gpt-4o,No,50,200,100,50,400,$0.02`,
  ].join('\n'));

  // 20. Amp thread JSON (usageLedger.events)
  const ampDir = path.join(home, '.config', 'tokscale', 'amp-cache', 'threads');
  fs.mkdirSync(ampDir, { recursive: true });
  fs.writeFileSync(path.join(ampDir, 't-1.json'), JSON.stringify({
    id: 'amp-t1',
    created: ms11,
    usageLedger: {
      events: [{
        timestamp: ts10,
        model: 'claude-sonnet-4-5',
        credits: 0.04,
        tokens: { input: 600, output: 150, cacheReadInputTokens: 200, cacheCreationInputTokens: 50 },
      }],
    },
  }));

  // 21. LM Studio pretty-printed multi-line server log
  const lmDir = path.join(home, '.lmstudio', 'server-logs', today.slice(0, 7));
  fs.mkdirSync(lmDir, { recursive: true });
  const localTs = `${today} 10:30:00`;
  fs.writeFileSync(path.join(lmDir, 'server.log'), [
    `[${localTs}] [INFO] Response payload:`,
    '{',
    '  "id": "chatcmpl-123",',
    '  "model": "qwen3-coder",',
    '  "usage": {',
    '    "prompt_tokens": 1000,',
    '    "completion_tokens": 300,',
    '    "prompt_tokens_details": {',
    '      "cached_tokens": 200',
    '    },',
    '    "completion_tokens_details": {',
    '      "reasoning_tokens": 50',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n'));

  return { piFile };
}

test('pricing.mjs normalizes model keys, estimates published costs, handles 2026 & -free models, and loads user overrides', t => {
  assert.equal(normalizeModelKey('anthropic/claude-sonnet-4.6'), 'claude-sonnet-4-6');
  assert.equal(normalizeModelKey('gemini-2.5-pro-high'), 'gemini-2.5-pro');
  assert.ok(lookupModelPricing('gpt-5.2-codex'));
  assert.ok(lookupModelPricing('deepseek/deepseek-reasoner'));
  assert.ok(lookupModelPricing('qwen3-coder'));
  assert.equal(lookupModelPricing('my-custom-private-model-xyz'), null);
  assert.equal(estimateModelCost('my-custom-private-model-xyz', { input: 1_000_000, output: 1_000_000 }), 0);

  // claude-sonnet-4-6: $3/1M in, $15/1M out, $0.3/1M cacheRead, $3.75/1M cacheWrite
  const c = estimateModelCost('claude-sonnet-4-6', { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 });
  assert.ok(Math.abs(c - 22.05) < 0.0001, `expected 22.05, got ${c}`);

  // 2026 model rates & exact match precedence over legacy prefix (`gpt-5.6-sol` != `gpt-5`)
  const assertRate = (model, inp, out) => {
    const p = lookupModelPricing(model);
    assert.ok(p, `expected pricing for ${model}`);
    assert.equal(p.input, inp, `${model} input rate`);
    assert.equal(p.output, out, `${model} output rate`);
  };
  assertRate('gpt-6.3-astra', 8.0, 40.0);
  assertRate('codex/gpt-6.2-astra', 8.0, 40.0);
  assertRate('gpt-5.6-sol', 5.0, 30.0);
  assertRate('gemini-4-neon', 3.0, 15.0);
  assertRate('gemini-4-carbon', 4.0, 20.0);
  assertRate('gemini-4-hydrogen-tiered-high', 1.5, 7.5);
  assertRate('claude-opus-5-5', 4.0, 20.0);
  assertRate('deepseek-v4-flash', 0.3, 1.2);
  assertRate('glm-5.3', 1.4, 4.4);
  assertRate('qwen4-max', 1.425, 4.275);

  // Explicit free-tier variants must stay $0 and never inherit paid base rates
  assert.equal(estimateModelCost('deepseek-v4-flash-free', { input: 1_000_000, output: 1_000_000 }), 0);
  assert.equal(estimateModelCost('mimo-v2.5-free', { input: 1_000_000, output: 1_000_000 }), 0);

  // User pricing-overrides.json under DSH_HOME takes precedence over built-ins and prices custom models
  const { cacheDir } = makeTempEnv();
  const prevDsh = process.env.DSH_HOME;
  const overrideDir = path.join(cacheDir, 'tokscale-usage');
  fs.mkdirSync(overrideDir, { recursive: true });
  fs.writeFileSync(path.join(overrideDir, 'pricing-overrides.json'), JSON.stringify({
    'my-custom-private-model-xyz': { input: 2.0, output: 8.0, cacheRead: 0.2, cacheWrite: 2.5 },
    'gpt-6.3-astra': { input: 9.0, output: 45.0 },
  }));
  process.env.DSH_HOME = cacheDir;
  resetPricingCache();
  t.after(() => {
    if (prevDsh === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDsh;
    resetPricingCache();
  });
  assertRate('my-custom-private-model-xyz', 2.0, 8.0);
  assertRate('gpt-6.3-astra', 9.0, 45.0);
});

test('Rust parallel scanner matches pure-JS Codex parser identically across cold scan and incremental resume', async t => {
  const fastBin = resolveFastScanBin();
  if (!fastBin) {
    t.skip('dsh-fast-scan binary not built');
    return;
  }
  const { home, cacheDir } = makeTempEnv();
  const rustDir = path.join(cacheDir, 'rust');
  const jsDir = path.join(cacheDir, 'js');
  fs.mkdirSync(rustDir, { recursive: true });
  fs.mkdirSync(jsDir, { recursive: true });
  const today = todayDateLocal();
  const [yy, mm, dd] = today.split('-');
  const ts10 = new Date(`${today}T10:15:00`).toISOString();
  const ts11 = new Date(`${today}T11:30:00`).toISOString();
  const ts12 = new Date(`${today}T12:45:00`).toISOString();

  const codexDir = path.join(home, '.codex', 'sessions', yy, mm, dd);
  fs.mkdirSync(codexDir, { recursive: true });
  const sid = '01a1bbbb-0000-1111-2222-333344445555';
  const codexFile = path.join(codexDir, `rollout-${today}T10-00-00-${sid}.jsonl`);
  fs.writeFileSync(codexFile, [
    JSON.stringify({ timestamp: ts10, type: 'session_meta', payload: { id: sid, cwd: 'D:\\work\\ParityProj', model: 'gpt-6.2-astra' } }),
    JSON.stringify({ timestamp: ts10, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 10000, cached_input_tokens: 8000, cache_write_input_tokens: 0, output_tokens: 500, reasoning_output_tokens: 100, total_tokens: 10500 } } } }),
    // Duplicate heartbeat must be skipped by both engines
    JSON.stringify({ timestamp: ts10, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 10000, cached_input_tokens: 8000, cache_write_input_tokens: 0, output_tokens: 500, reasoning_output_tokens: 100, total_tokens: 10500 } } } }),
    // Model switch via turn_context
    JSON.stringify({ timestamp: ts11, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } }),
    JSON.stringify({ timestamp: ts11, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 15000, cached_input_tokens: 11000, cache_write_input_tokens: 0, output_tokens: 900, reasoning_output_tokens: 200, total_tokens: 15900 } } } }),
  ].join('\n') + '\n');

  const idxRust = new NativeIndexer({ dir: rustDir, home, log: quiet, useRustScanner: true });
  const idxJs = new NativeIndexer({ dir: jsDir, home, log: quiet, useRustScanner: false });
  t.after(() => { idxRust.dispose(); idxJs.dispose(); });

  await idxRust.sync({ clients: ['codex'], sinceDate: today, untilDate: today });
  await idxJs.sync({ clients: ['codex'], sinceDate: today, untilDate: today });

  assert.deepEqual(idxRust.queryGraph({ sinceDate: today, untilDate: today }), idxJs.queryGraph({ sinceDate: today, untilDate: today }));
  assert.deepEqual(idxRust.queryHourly({ sinceDate: today, untilDate: today }), idxJs.queryHourly({ sinceDate: today, untilDate: today }));
  assert.deepEqual(idxRust.queryWorkspaces({ sinceDate: today, untilDate: today }), idxJs.queryWorkspaces({ sinceDate: today, untilDate: today }));

  // Incremental append + restart parity
  fs.appendFileSync(codexFile, JSON.stringify({
    timestamp: ts12,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: { input_tokens: 18000, cached_input_tokens: 13000, cache_write_input_tokens: 0, output_tokens: 1200, reasoning_output_tokens: 250, total_tokens: 19200 } },
    },
  }) + '\n');
  idxRust.dispose();
  idxJs.dispose();

  const idxRust2 = new NativeIndexer({ dir: rustDir, home, log: quiet, useRustScanner: true });
  const idxJs2 = new NativeIndexer({ dir: jsDir, home, log: quiet, useRustScanner: false });
  t.after(() => { idxRust2.dispose(); idxJs2.dispose(); });
  await idxRust2.sync({ clients: ['codex'], sinceDate: today, untilDate: today });
  await idxJs2.sync({ clients: ['codex'], sinceDate: today, untilDate: today });

  assert.deepEqual(idxRust2.queryGraph({ sinceDate: today, untilDate: today }), idxJs2.queryGraph({ sinceDate: today, untilDate: today }));
  assert.deepEqual(idxRust2.queryHourly({ sinceDate: today, untilDate: today }), idxJs2.queryHourly({ sinceDate: today, untilDate: today }));
  assert.deepEqual(idxRust2.queryWorkspaces({ sinceDate: today, untilDate: today }), idxJs2.queryWorkspaces({ sinceDate: today, untilDate: today }));
});

test('forked Codex rollout with last_token_usage=0 does not dump parent cumulative total onto gpt-6-luna', async t => {
  const { home, cacheDir } = makeTempEnv();
  const today = todayDateLocal();
  const [yy, mm, dd] = today.split('-');
  const ts10 = new Date(`${today}T00:33:33`).toISOString();
  const ts11 = new Date(`${today}T00:44:57`).toISOString();
  const ts12 = new Date(`${today}T00:46:00`).toISOString();

  const codexDir = path.join(home, '.codex', 'sessions', yy, mm, dd);
  fs.mkdirSync(codexDir, { recursive: true });
  const parentSid = '01a26ffe-688a-7a83-bd3f-3ea83ab7e0af';
  const forkSid = '01a28f26-ca61-7a92-aa96-8e0633bd3a71';
  const forkFile = path.join(codexDir, `rollout-${today}T00-33-33-${parentSid}_${forkSid}.jsonl`);
  fs.writeFileSync(forkFile, [
    JSON.stringify({ timestamp: ts10, type: 'session_meta', payload: { id: parentSid, forked_from_id: '01a240e3-c37c-77f3-8e06-8463466ed2ae', cwd: 'D:\\work\\ForkProj' } }),
    JSON.stringify({ timestamp: ts11, type: 'turn_context', payload: { model: 'gpt-6-luna' } }),
    // Inherited parent cumulative total with zero last_token_usage must only seed baseline!
    JSON.stringify({
      timestamp: ts11,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 716_591_040, cached_input_tokens: 709_852_049, cache_write_input_tokens: 0, output_tokens: 1_156_616, reasoning_output_tokens: 232_812, total_tokens: 717_747_656 },
          last_token_usage: { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 },
        },
      },
    }),
    // Subsequent real turn on gpt-6.3-astra (+200,000 delta)
    JSON.stringify({ timestamp: ts12, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } }),
    JSON.stringify({
      timestamp: ts12,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 716_781_040, cached_input_tokens: 710_002_049, cache_write_input_tokens: 0, output_tokens: 1_166_616, reasoning_output_tokens: 232_812, total_tokens: 717_947_656 },
          last_token_usage: { input_tokens: 190_000, cached_input_tokens: 150_000, cache_write_input_tokens: 0, output_tokens: 10_000, reasoning_output_tokens: 0, total_tokens: 200_000 },
        },
      },
    }),
  ].join('\n') + '\n');

  const checkIndexer = async useRustScanner => {
    const dir = path.join(cacheDir, useRustScanner ? 'fork-rust' : 'fork-js');
    fs.mkdirSync(dir, { recursive: true });
    const idx = new NativeIndexer({ dir, home, log: quiet, useRustScanner });
    t.after(() => idx.dispose());
    await idx.sync({ clients: ['codex'], sinceDate: today, untilDate: today });
    const rows = idx.queryGraph({ clients: ['codex'], sinceDate: today, untilDate: today }).contributions[0]?.clients || [];
    const byModel = new Map();
    for (const r of rows) {
      const tk = r.tokens;
      byModel.set(r.modelId, (byModel.get(r.modelId) || 0) + tk.input + tk.output + tk.cacheRead + tk.cacheWrite + tk.reasoning);
    }
    assert.equal(byModel.get('gpt-6-luna') || 0, 0, `useRust=${useRustScanner}: luna must stay 0`);
    assert.equal(byModel.get('gpt-6.3-astra'), 200_000, `useRust=${useRustScanner}: only +200k delta attributed to astra`);
  };

  await checkIndexer(false);
  if (resolveFastScanBin()) await checkIndexer(true);

  const taskRes = await loadCodexTasks({ codexHome: path.join(home, '.codex'), sinceDate: today, untilDate: today });
  const taskList = Array.isArray(taskRes) ? taskRes : (taskRes?.tasks || []);
  assert.equal(taskList.length, 1);
  assert.equal(taskList[0].totalTokens, 200_000, 'loadCodexTasks must only count +200k delta');
});

test('effort suffix -xhigh canonicalizes consistently across pricing, indexer, and tasks', () => {
  assert.equal(normalizeModelKey('gemini-4-neon-xhigh'), 'gemini-4-neon');
  assert.equal(canonAntigravityModel('gemini-4-neon-xhigh'), 'gemini-4-neon');
  const p = lookupModelPricing('gemini-4-neon-xhigh');
  assert.ok(p);
  assert.equal(p.input, 3.0);
  assert.equal(p.output, 15.0);
  // Keep -tiered-high intact
  assert.equal(canonAntigravityModel('gemini-4-hydrogen-tiered-high'), 'gemini-4-hydrogen-tiered-high');
});

test('range expansion re-scans earlier days (scannedSinceMs) and recovers pre-seek Codex turn_context model', async t => {
  const { home, cacheDir } = makeTempEnv();
  const today = todayDateLocal();
  const yest = shiftDateLocal(today, -1);
  const [yy, mm, dd] = yest.split('-');
  const tsYest = new Date(`${yest}T14:00:00`).toISOString();
  const tsToday = new Date(`${today}T09:30:00`).toISOString();

  // Build a >650 KiB Codex rollout: session_meta (no model), early turn_context (gpt-6.2-sol),
  // yesterday token_count, >600 KiB filler lines, then today token_count with NO new turn_context.
  const codexDir = path.join(home, '.codex', 'sessions', yy, mm, dd);
  fs.mkdirSync(codexDir, { recursive: true });
  const sid = '01a2cccc-0000-1111-2222-333344445555';
  const codexFile = path.join(codexDir, `rollout-${yest}T14-00-00-${sid}.jsonl`);
  const filler = JSON.stringify({ timestamp: tsYest, type: 'event_msg', payload: { type: 'note', text: 'x'.repeat(1800) } });
  const lines = [
    JSON.stringify({ timestamp: tsYest, type: 'session_meta', payload: { id: sid, cwd: 'D:\\work\\SeekProj' } }),
    JSON.stringify({ timestamp: tsYest, type: 'turn_context', payload: { model: 'gpt-6.2-sol' } }),
    JSON.stringify({
      timestamp: tsYest,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 10000, cached_input_tokens: 6000, cache_write_input_tokens: 0, output_tokens: 500, reasoning_output_tokens: 0, total_tokens: 10500 },
          last_token_usage: { input_tokens: 10000, cached_input_tokens: 6000, cache_write_input_tokens: 0, output_tokens: 500, reasoning_output_tokens: 0, total_tokens: 10500 },
        },
      },
    }),
  ];
  for (let i = 0; i < 360; i++) lines.push(filler);
  lines.push(JSON.stringify({
    timestamp: tsToday,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { input_tokens: 15000, cached_input_tokens: 9000, cache_write_input_tokens: 0, output_tokens: 900, reasoning_output_tokens: 0, total_tokens: 15900 },
        last_token_usage: { input_tokens: 5000, cached_input_tokens: 3000, cache_write_input_tokens: 0, output_tokens: 400, reasoning_output_tokens: 0, total_tokens: 5400 },
      },
    },
  }));
  fs.writeFileSync(codexFile, lines.join('\n') + '\n');

  const verifySeekAndExpand = async useRustScanner => {
    const dir = path.join(cacheDir, useRustScanner ? 'seek-rust' : 'seek-js');
    fs.mkdirSync(dir, { recursive: true });
    const idx = new NativeIndexer({ dir, home, log: quiet, useRustScanner });
    t.after(() => idx.dispose());

    // 1. Sync today only (binary seek jumps past early turn_context & yesterday!)
    await idx.sync({ clients: ['codex'], sinceDate: today, untilDate: today });
    const gToday = idx.queryGraph({ clients: ['codex'], sinceDate: today, untilDate: today });
    const todayClients = gToday.contributions[0]?.clients || [];
    assert.equal(todayClients.length, 1);
    assert.equal(todayClients[0].modelId, 'gpt-6.2-sol', `useRust=${useRustScanner}: post-seek model must recover gpt-6.2-sol`);
    assert.equal(gToday.contributions[0].totals.tokens, 5_400);

    // 2. Now expand window to yesterday..today (file mtime/size unchanged!)
    await idx.sync({ clients: ['codex'], sinceDate: yest, untilDate: today });
    const gBoth = idx.queryGraph({ clients: ['codex'], sinceDate: yest, untilDate: today });
    const yestDay = gBoth.contributions.find(d => d.date === yest);
    const todayDay = gBoth.contributions.find(d => d.date === today);
    assert.ok(yestDay, `useRust=${useRustScanner}: expanded scan must recover yesterday`);
    assert.equal(yestDay.totals.tokens, 10_500);
    assert.equal(todayDay.totals.tokens, 5_400);
  };

  await verifySeekAndExpand(false);
  if (resolveFastScanBin()) await verifySeekAndExpand(true);

  // Also test Antigravity range-expansion scannedSinceMs
  const agyDir = path.join(home, '.gemini', 'antigravity');
  const agyLog = path.join(agyDir, 'brain', 'agy-exp', '.system_generated', 'logs');
  fs.mkdirSync(agyLog, { recursive: true });
  const agyDb = new DatabaseSync(path.join(agyDir, 'conversation_summaries.db'));
  agyDb.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, last_modified_time TEXT, workspace_uris TEXT)');
  agyDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)').run('agy-exp', tsToday, '[]');
  agyDb.close();
  const agyLines = [
    JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: tsYest, model: 'gemini-4-neon-xhigh', input_tokens: 1000, cache_read_tokens: 2000, output_tokens: 300 }),
  ];
  const agyFiller = JSON.stringify({ type: 'TOOL_OUTPUT', created_at: tsYest, content: 'y'.repeat(1800) });
  for (let i = 0; i < 360; i++) agyLines.push(agyFiller);
  agyLines.push(JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: tsToday, model: 'gemini-4-neon-xhigh', input_tokens: 500, cache_read_tokens: 1000, output_tokens: 200 }));
  fs.writeFileSync(path.join(agyLog, 'transcript.jsonl'), agyLines.join('\n') + '\n');

  const agyIdx = new NativeIndexer({ dir: path.join(cacheDir, 'agy-exp'), home, log: quiet });
  t.after(() => agyIdx.dispose());
  await agyIdx.sync({ clients: ['antigravity'], sinceDate: today, untilDate: today });
  const ag1 = agyIdx.queryGraph({ clients: ['antigravity'], sinceDate: today, untilDate: today });
  assert.equal(ag1.contributions[0].clients[0].modelId, 'gemini-4-neon', '-xhigh canonicalized');
  assert.equal(ag1.contributions[0].totals.tokens, 1_700);
  await agyIdx.sync({ clients: ['antigravity'], sinceDate: yest, untilDate: today });
  const ag2 = agyIdx.queryGraph({ clients: ['antigravity'], sinceDate: yest, untilDate: today });
  assert.equal(ag2.contributions.find(d => d.date === yest)?.totals.tokens, 3_300);
  assert.equal(ag2.contributions.find(d => d.date === today)?.totals.tokens, 1_700);
});

test('Claude Code oversized >128KB JSONL line preserves usage instead of dropping it', async t => {
  const { home, cacheDir } = makeTempEnv();
  const today = todayDateLocal();
  const ts10 = new Date(`${today}T10:00:00`).toISOString();
  const claudeDir = path.join(home, '.claude', 'projects', 'proj-big');
  fs.mkdirSync(claudeDir, { recursive: true });
  const bigLine = JSON.stringify({
    timestamp: ts10,
    cwd: 'D:/work/BigClaude',
    sessionId: 'sess-big-1',
    message: {
      id: 'msg_big_1',
      model: 'claude-opus-5-5',
      content: 'z'.repeat(160_000),
      usage: { input_tokens: 1200, output_tokens: 400, cache_read_input_tokens: 5000, cache_creation_input_tokens: 300, output_tokens_details: { thinking_tokens: 100 } },
    },
  });
  assert.ok(Buffer.byteLength(bigLine, 'utf8') > 131_072);
  fs.writeFileSync(path.join(claudeDir, 'sess-big-1.jsonl'), bigLine + '\n');

  const idx = new NativeIndexer({ dir: cacheDir, home, log: quiet });
  t.after(() => idx.dispose());
  await idx.sync({ clients: ['claude'], sinceDate: today, untilDate: today });
  const g = idx.queryGraph({ clients: ['claude'], sinceDate: today, untilDate: today });
  assert.equal(g.contributions[0]?.totals.tokens, 7_000);
  assert.equal(g.contributions[0]?.clients[0]?.modelId, 'claude-opus-5-5');
});

test('NativeIndexer indexes all 21 harnesses natively with persistent SQLite cursor resume across restarts', async t => {
  const { home, cacheDir } = makeTempEnv();
  const today = todayDateLocal();
  const { codexFile, claudeFile, ts10 } = seedAllTenHarnesses(home, today);
  const { piFile } = seedBatchTwoHarnesses(home, today);
  assert.equal(NATIVE_HARNESSES.size, 21);
  assert.equal(NATIVE_HARNESS_INFO.length, 21);

  const idx1 = new NativeIndexer({ dir: cacheDir, home, log: quiet });
  t.after(() => idx1.dispose());
  const r1 = await idx1.sync({ clients: [...NATIVE_HARNESSES], sinceDate: today, untilDate: today });
  assert.deepEqual(r1.errors, {});

  const graph1 = idx1.queryGraph({ sinceDate: today, untilDate: today });
  const foundClients = new Set(graph1.summary.clients);
  for (const h of NATIVE_HARNESSES) {
    assert.ok(foundClients.has(h), `expected native client ${h} in queryGraph summary`);
  }

  const byClient = new Map();
  const costByClient = new Map();
  const modelsByClient = new Map();
  for (const row of graph1.contributions[0].clients) {
    const tk = row.tokens;
    const sum = tk.input + tk.output + tk.cacheRead + tk.cacheWrite + tk.reasoning;
    byClient.set(row.client, (byClient.get(row.client) || 0) + sum);
    costByClient.set(row.client, (costByClient.get(row.client) || 0) + row.cost);
    modelsByClient.set(row.client, row.modelId);
  }
  assert.equal(byClient.get('dsh'), 10_000);
  assert.equal(byClient.get('codex'), 10_500, 'duplicate codex heartbeat skipped');
  assert.equal(byClient.get('antigravity'), 5_500);
  assert.equal(byClient.get('claude'), 3_600, 'claude streaming message.id deduped to max (1000+500+2000+100)');
  assert.equal(byClient.get('gemini'), 3_350);
  assert.equal(byClient.get('qwen'), 2_400);
  assert.equal(byClient.get('opencode'), 1_800);
  assert.equal(byClient.get('cline'), 1_650);
  assert.equal(byClient.get('roocode'), 1_750);
  assert.equal(byClient.get('kilocode'), 1_850);
  // Batch 2 assertions
  assert.equal(byClient.get('pi'), 1_800, 'pi reasoning deliberately omitted per pi.rs');
  assert.ok(Math.abs(costByClient.get('pi') - 0.12) < 1e-6, 'pi uses authoritative cost.total');
  assert.equal(byClient.get('omp'), 1_000);
  assert.equal(byClient.get('copilot'), 1_250 + 450, 'copilot session-store.db + otel JSONL');
  assert.equal(byClient.get('droid'), 1_450);
  assert.equal(modelsByClient.get('droid'), 'claude-sonnet-4-5', 'droid custom model normalized');
  assert.equal(byClient.get('kimi'), 1_050 + 550, 'kimi CLI StatusUpdate + kimi-code usage.record');
  assert.equal(byClient.get('openclaw'), 800 + 400, 'openclaw SQLite+JSONL deduped, artifacts & codex-home skipped');
  assert.equal(byClient.get('kilo'), 1_200);
  assert.equal(byClient.get('goose'), 1_000, 'goose ledger + uncovered remainder without double count');
  assert.equal(byClient.get('cursor'), 1_600 + 400, 'cursor usage.json preferred over usage.csv, legacy stem kept');
  assert.equal(byClient.get('amp'), 1_000);
  assert.equal(byClient.get('lmstudio'), 1_300, 'lmstudio net prompt/out + cached + reasoning = 1300');
  idx1.dispose();

  // Append incremental events to Codex, Claude, and Pi, reopen a brand-new NativeIndexer (simulating DSH restart)
  const ts12 = new Date(`${today}T12:15:00`).toISOString();
  fs.appendFileSync(codexFile, JSON.stringify({
    timestamp: ts12,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: { input_tokens: 12000, cached_input_tokens: 9000, cache_write_input_tokens: 0, output_tokens: 700, reasoning_output_tokens: 100, total_tokens: 12700 } },
    },
  }) + '\n');
  fs.appendFileSync(claudeFile, JSON.stringify({
    timestamp: ts12,
    cwd: 'D:/work/ClaudeProj',
    sessionId: 'sess-claude-1',
    message: { id: 'msg_2', model: 'claude-sonnet-4-6', usage: { input_tokens: 400, output_tokens: 100, cache_read_input_tokens: 500, cache_creation_input_tokens: 0 } },
  }) + '\n');
  fs.appendFileSync(piFile, JSON.stringify({
    type: 'message',
    timestamp: ts12,
    message: { role: 'assistant', usage: { input: 200, output: 100, cacheRead: 100, cacheWrite: 0, cost: { total: 0.03 } } },
  }) + '\n');

  const idx2 = new NativeIndexer({ dir: cacheDir, home, log: quiet });
  t.after(() => idx2.dispose());
  const r2 = await idx2.sync({ clients: ['codex', 'claude', 'pi'], sinceDate: today, untilDate: today });
  assert.deepEqual(r2.errors, {});
  assert.equal(r2.stats.codex.filesUpdated, 1);
  assert.equal(r2.stats.claude.filesUpdated, 1);
  assert.equal(r2.stats.pi.filesUpdated, 1);

  const graph2 = idx2.queryGraph({ clients: ['codex', 'claude', 'pi'], sinceDate: today, untilDate: today });
  const tot2 = new Map();
  for (const row of graph2.contributions[0].clients) {
    const tk = row.tokens;
    tot2.set(row.client, (tot2.get(row.client) || 0) + tk.input + tk.output + tk.cacheRead + tk.cacheWrite + tk.reasoning);
  }
  assert.equal(tot2.get('codex'), 12_700, 'only +2200 delta added on restart');
  assert.equal(tot2.get('claude'), 4_600, 'only +1000 delta added on restart');
  assert.equal(tot2.get('pi'), 2_200, 'only +400 delta added on restart');
  assert.ok(ts10);
});

test('Store hybrid mode uses 0 tokscale CLI calls for native harnesses and falls back for non-native clients', async t => {
  const { home, cacheDir } = makeTempEnv();
  const prevDsh = process.env.DSH_HOME;
  process.env.DSH_HOME = cacheDir;
  t.after(() => {
    if (prevDsh === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDsh;
  });
  const today = todayDateLocal();
  seedAllTenHarnesses(home, today);

  const cliCalls = [];
  const store = new Store({ client: 'all', home, tokscaleBin: process.execPath }, quiet, {
    useNativeIndexer: true,
    runView: async opts => {
      cliCalls.push(opts);
      if (opts.sub === 'graph') {
        return {
          data: {
            summary: { clients: ['trae'] },
            contributions: [{ date: today, clients: [{ client: 'trae', modelId: 'trae-fast', tokens: { input: 777 }, cost: 0.01, messages: 1 }] }],
          },
        };
      }
      return { data: { entries: [] } };
    },
  });
  t.after(() => store.dispose());

  // 1. All-native scope -> zero external CLI spawns
  store.setScope({ mode: 'custom', enabledClients: ['dsh', 'codex', 'claude', 'antigravity'] });
  await store.startProgressiveRefresh({ range: 'today' });
  assert.equal(cliCalls.length, 0, 'native harnesses must never spawn tokscale CLI');

  const rich = await store.buildRichDashboardPayload({ client: 'all', model: 'all', range: 'today' });
  assert.equal(rich.metrics.totalTokens, 10_000 + 10_500 + 3_600 + 5_500);
  assert.equal(rich.meta.completeness.complete, true);

  // 2. Mixed scope (native dsh + fallback trae) -> trae triggers runView, dsh does not
  store.setScope({ mode: 'custom', enabledClients: ['dsh', 'trae'] });
  await store.startProgressiveRefresh({ range: 'today' });
  assert.ok(cliCalls.length > 0, 'non-native trae falls back to tokscale CLI');
  assert.ok(cliCalls.every(c => !String(c.client || '').includes('dsh')), 'native dsh never sent to tokscale CLI');
});

test('loadDshTasks supports overview-cache.v3 shards natively', async () => {
  const { home } = makeTempEnv();
  const today = todayDateLocal();
  seedAllTenHarnesses(home, today);
  const res = await loadDshTasks({ dshHome: path.join(home, '.dsh'), sinceDate: today, untilDate: today });
  assert.equal(res.tasks.length, 1);
  assert.equal(res.tasks[0].id, 'dsh-s1');
  assert.equal(res.tasks[0].title, 'DSH Native V3 Test');
  assert.equal(res.tasks[0].totalTokens, 10_000);
  assert.equal(res.tasks[0].outputTps, 100);
});

// Tiny protobuf encoders for Antigravity conversations/*.db unit tests
function pbVarint(value) {
  let v = BigInt(value);
  const out = [];
  while (true) {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v !== 0n) b |= 0x80;
    out.push(b);
    if (v === 0n) break;
  }
  return Buffer.from(out);
}
function pbTagVarint(field, val) {
  return Buffer.concat([pbVarint(BigInt(field) << 3n), pbVarint(val)]);
}
function pbTagLen(field, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  return Buffer.concat([pbVarint((BigInt(field) << 3n) | 2n), pbVarint(buf.length), buf]);
}
function pbTimestamp(ms) {
  const sec = Math.floor(ms / 1000);
  const ns = (ms % 1000) * 1_000_000;
  return Buffer.concat([pbTagVarint(1, sec), pbTagVarint(2, ns)]);
}
function pbGenMetadata({ inp, totOut = 0, cw = 0, cr = 0, reas = 0, respOut = 0, rid = '', model = '', display = '', tsMs = 0 }) {
  const usageParts = [pbTagVarint(1, 1532)];
  if (inp) usageParts.push(pbTagVarint(2, inp));
  if (totOut) usageParts.push(pbTagVarint(3, totOut));
  if (cw) usageParts.push(pbTagVarint(4, cw));
  if (cr) usageParts.push(pbTagVarint(5, cr));
  if (reas) usageParts.push(pbTagVarint(9, reas));
  if (respOut) usageParts.push(pbTagVarint(10, respOut));
  if (rid) usageParts.push(pbTagLen(11, rid));
  const cmParts = [pbTagLen(4, Buffer.concat(usageParts))];
  if (tsMs) cmParts.push(pbTagLen(9, pbTagLen(4, pbTimestamp(tsMs))));
  if (model) cmParts.push(pbTagLen(19, model));
  if (display) cmParts.push(pbTagLen(21, display));
  return pbTagLen(1, Buffer.concat(cmParts));
}
function initAgyConvDb(dbPath, { wsUri, createdMs, gens, steps = [] }) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER DEFAULT 0);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);
  `);
  const metaBlob = Buffer.concat([
    ...(wsUri ? [pbTagLen(1, pbTagLen(1, wsUri))] : []),
    ...(createdMs ? [pbTagLen(2, pbTimestamp(createdMs))] : []),
  ]);
  db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run('main', metaBlob);
  const insG = db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)');
  for (const [idx, blob] of gens) insG.run(idx, blob);
  const insS = db.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)');
  for (const [idx, stype, blob] of steps) insS.run(idx, stype, blob);
  db.close();
}

test('Antigravity conversations/*.db decodes protobuf reasoning/cacheWrite, aliases, dedup, CLI DBs, and incremental PK resume', async t => {
  const { home, cacheDir } = makeTempEnv();
  const today = todayDateLocal();
  const t10 = new Date(`${today}T10:00:00`).getTime();
  const t11 = new Date(`${today}T11:00:00`).getTime();
  const t12 = new Date(`${today}T12:00:00`).getTime();
  const wsUri = process.platform === 'win32' ? 'file:///d%3A/work/AgyProto' : 'file:///work/AgyProto';

  const extDbPath = path.join(home, '.gemini', 'antigravity', 'conversations', 'conv-proto-1.db');
  const cliDbPath = path.join(home, '.gemini', 'antigravity-cli', 'conversations', 'conv-cli-1.db');

  initAgyConvDb(extDbPath, {
    wsUri,
    createdMs: t10,
    gens: [
      // Row 0: orchestrator alias + reasoning + cacheWrite + respOut (totalOutput=500 = 150+350)
      [0, pbGenMetadata({ inp: 1000, totOut: 500, cw: 200, cr: 3000, reas: 150, respOut: 350, rid: 'rid-1', model: 'gemini-pro-orchestrator-neon', display: 'Orchestrator (Neon)' })],
      // Row 1: duplicate responseId -> must be ignored
      [1, pbGenMetadata({ inp: 9999, totOut: 9999, rid: 'rid-1', model: 'gemini-pro-orchestrator-neon', display: 'Orchestrator (Neon)', tsMs: t10 })],
      // Row 2: missing #19 -> recovered via #21 display label from row 0
      [2, pbGenMetadata({ inp: 500, totOut: 250, cr: 1000, reas: 50, respOut: 200, rid: 'rid-2', display: 'Orchestrator (Neon)', tsMs: t11 })],
    ],
    steps: [
      // Step timestamp for row 0 (no #9.#4 in gen_metadata)
      [5, 15, Buffer.concat([pbTagLen(1, pbTimestamp(t10)), pbTagLen(9, pbTagLen(11, 'rid-1'))])],
    ],
  });

  // Also write a legacy transcript.jsonl for the SAME cid to confirm zero double-counting
  const dupLogDir = path.join(home, '.gemini', 'antigravity', 'brain', 'conv-proto-1', '.system_generated', 'logs');
  fs.mkdirSync(dupLogDir, { recursive: true });
  fs.writeFileSync(path.join(dupLogDir, 'transcript.jsonl'), JSON.stringify({
    type: 'PLANNER_RESPONSE', created_at: new Date(t10).toISOString(), model: 'gemini-4-neon', input_tokens: 77777, cache_read_tokens: 0, output_tokens: 0,
  }) + '\n');

  // Legacy transcript-only conversation (no .db) must still be picked up
  const legLogDir = path.join(home, '.gemini', 'antigravity', 'brain', 'conv-legacy-1', '.system_generated', 'logs');
  fs.mkdirSync(legLogDir, { recursive: true });
  fs.writeFileSync(path.join(legLogDir, 'transcript.jsonl'), JSON.stringify({
    type: 'PLANNER_RESPONSE', created_at: new Date(t10).toISOString(), model: 'gemini-4-carbon-high', input_tokens: 100, cache_read_tokens: 200, output_tokens: 50,
  }) + '\n');

  // Antigravity CLI DB
  initAgyConvDb(cliDbPath, {
    createdMs: t11,
    gens: [
      [0, pbGenMetadata({ inp: 300, totOut: 100, reas: 20, respOut: 80, rid: 'cli-rid-1', model: 'gemini-flash-worker-agy', tsMs: t11 })],
    ],
  });

  const idx = new NativeIndexer({ dir: cacheDir, home, log: quiet });
  t.after(() => idx.dispose());
  const r1 = await idx.sync({ clients: ['antigravity'], sinceDate: today, untilDate: today });
  assert.deepEqual(r1.errors, {});
  assert.equal(idx.getSyncedSince('antigravity'), today);

  const g1 = idx.queryGraph({ clients: ['antigravity'], sinceDate: today, untilDate: today });
  const day1 = g1.contributions[0];
  // row0: 1000+350+3000+200+150=4700, row2: 500+200+1000+50=1750, cli: 300+80+20=400, legacy: 350 -> 7200
  assert.equal(day1.totals.tokens, 7_200);
  assert.equal(day1.tokenBreakdown.reasoning, 220);
  assert.equal(day1.tokenBreakdown.cacheWrite, 200);
  const neon = day1.clients.find(c => c.modelId === 'gemini-4-neon');
  assert.ok(neon, 'orchestrator alias resolved to gemini-4-neon');
  assert.equal(neon.tokens.input + neon.tokens.output + neon.tokens.cacheRead + neon.tokens.cacheWrite + neon.tokens.reasoning, 6_450);
  assert.ok(day1.clients.some(c => c.modelId === 'gemini-4-hydrogen'), 'cli worker alias resolved to gemini-4-hydrogen');
  assert.ok(day1.clients.some(c => c.modelId === 'gemini-4-carbon'), 'legacy transcript fallback included');

  const ws1 = idx.queryWorkspaces({ clients: ['antigravity'], sinceDate: today, untilDate: today });
  assert.equal(ws1[0]?.workspaceLabel, 'AgyProto');

  // Append a new generation row (incremental PK resume) and verify old rows aren't double-counted
  const db = new DatabaseSync(extDbPath);
  db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)').run(
    3, pbGenMetadata({ inp: 400, totOut: 100, reas: 25, respOut: 75, rid: 'rid-3', display: 'Orchestrator (Neon)' }),
  );
  db.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)').run(
    9, 15, Buffer.concat([pbTagLen(1, pbTimestamp(t12)), pbTagLen(9, pbTagLen(11, 'rid-3'))]),
  );
  db.close();

  const r2 = await idx.sync({ clients: ['antigravity'], sinceDate: today, untilDate: today });
  assert.deepEqual(r2.errors, {});
  assert.equal(r2.stats.antigravity.filesUpdated, 1, 'only modified ext DB re-scanned incrementally');

  const g2 = idx.queryGraph({ clients: ['antigravity'], sinceDate: today, untilDate: today });
  assert.equal(g2.contributions[0].totals.tokens, 7_700, 'only +500 new gen appended');
  assert.equal(g2.contributions[0].tokenBreakdown.reasoning, 245);

  // Inject a stale legacy transcript.jsonl cursor/row for conv-proto-1 (simulating concurrent old-process write) and verify self-healing purge
  const stalePath = path.join(dupLogDir, 'transcript.jsonl');
  idx._commitFile(stalePath, 'antigravity', 100, Date.now(), 100, { fullScanned: true }, [{
    date: today, hour: '10:00', model: 'gemini-4-neon', workspace: '', sessionId: 'conv-proto-1',
    input: 55555, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 1, cost: 0,
  }], { replace: true });
  await idx.sync({ clients: ['antigravity'], sinceDate: today, untilDate: today });
  const g3 = idx.queryGraph({ clients: ['antigravity'], sinceDate: today, untilDate: today });
  assert.equal(g3.contributions[0].totals.tokens, 7_700, 'stale covered transcript.jsonl rows auto-purged');
});

test('Codex supports .jsonl.zst archived_sessions, >120 files without cap, and filters seek backoff pre-window rows', async t => {
  const { home, cacheDir } = makeTempEnv();
  const today = todayDateLocal();
  const yest = shiftDateLocal(today, -1);
  const [yy, mm, dd] = today.split('-');
  const tsToday = new Date(`${today}T10:00:00`).toISOString();
  const tsYest = new Date(`${yest}T23:55:00`).toISOString();

  // 1. 125 plain .jsonl files (exceeds old 120-file cap)
  const sessDir = path.join(home, '.codex', 'sessions', yy, mm, dd);
  fs.mkdirSync(sessDir, { recursive: true });
  for (let i = 0; i < 125; i++) {
    const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    const fp = path.join(sessDir, `rollout-${yy}-${mm}-${dd}T10-00-00-${id}.jsonl`);
    fs.writeFileSync(fp, [
      JSON.stringify({ type: 'session_meta', payload: { id, cwd: 'D:/work/ManyCodex' } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.3-astra' } }),
      JSON.stringify({ timestamp: tsToday, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0, total_tokens: 110 } } } }),
    ].join('\n') + '\n');
  }

  // 2. Compressed .jsonl.zst in archived_sessions
  if (typeof zlib.zstdCompressSync === 'function') {
    const archDir = path.join(home, '.codex', 'archived_sessions');
    fs.mkdirSync(archDir, { recursive: true });
    const archId = '11111111-1111-4111-8111-111111111111';
    const rawArch = [
      JSON.stringify({ type: 'session_meta', payload: { id: archId, cwd: 'D:/work/ArchCodex' } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.2-sol' } }),
      JSON.stringify({ timestamp: tsToday, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 50, reasoning_output_tokens: 10, total_tokens: 1050 } } } }),
    ].join('\n') + '\n';
    fs.writeFileSync(
      path.join(archDir, `rollout-${yy}-${mm}-${dd}T09-00-00-${archId}.jsonl.zst`),
      zlib.zstdCompressSync(Buffer.from(rawArch, 'utf8')),
    );
  }

  const idxAll = new NativeIndexer({ dir: path.join(cacheDir, 'many'), home, log: quiet });
  t.after(() => idxAll.dispose());
  await idxAll.sync({ clients: ['codex'], sinceDate: today, untilDate: today });
  const gAll = idxAll.queryGraph({ clients: ['codex'], sinceDate: today, untilDate: today });
  const expected = 125 * 110 + (typeof zlib.zstdCompressSync === 'function' ? 1050 : 0);
  assert.equal(gAll.contributions[0]?.totals.tokens, expected, 'all 125 jsonl + archived .jsonl.zst indexed');

  // 3. Backoff-zone filter: seeked cold scan for `today` must NOT emit partial rows for `yesterday`
  const { home: h2, cacheDir: c2 } = makeTempEnv();
  const bigDir = path.join(h2, '.codex', 'sessions', yy, mm, dd);
  fs.mkdirSync(bigDir, { recursive: true });
  const filler = JSON.stringify({ timestamp: tsYest, type: 'response_item', payload: { type: 'message', text: 'x'.repeat(1800) } });
  const lines = [
    JSON.stringify({ type: 'session_meta', payload: { id: 'seek-backoff-1', cwd: 'D:/work/SeekBackoff' } }),
    JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.3-astra' } }),
  ];
  // Pad > 600KB before yesterday's token_count so binary seek lands right before it (within 256KB backoff!)
  for (let i = 0; i < 360; i++) lines.push(filler);
  lines.push(JSON.stringify({
    timestamp: tsYest, type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 9000, cached_input_tokens: 0, output_tokens: 500, total_tokens: 9500 }, last_token_usage: { input_tokens: 9000, cached_input_tokens: 0, output_tokens: 500, total_tokens: 9500 } } },
  }));
  lines.push(JSON.stringify({
    timestamp: tsToday, type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 10000, cached_input_tokens: 0, output_tokens: 600, total_tokens: 10600 }, last_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, total_tokens: 1100 } } },
  }));
  fs.writeFileSync(path.join(bigDir, `rollout-${yy}-${mm}-${dd}T01-00-00-22222222-2222-4222-8222-222222222222.jsonl`), lines.join('\n') + '\n');

  for (const useRust of (resolveFastScanBin() ? [false, true] : [false])) {
    const idxB = new NativeIndexer({ dir: path.join(c2, useRust ? 'rust' : 'js'), home: h2, log: quiet, useRustScanner: useRust });
    t.after(() => idxB.dispose());
    await idxB.sync({ clients: ['codex'], sinceDate: today, untilDate: today });
    const gB = idxB.queryGraph({ clients: ['codex'] });
    assert.equal(gB.contributions.find(d => d.date === yest), undefined, `useRust=${useRust}: backoff zone must not emit partial yesterday row`);
    assert.equal(gB.contributions.find(d => d.date === today)?.totals.tokens, 1_100, `useRust=${useRust}: exact today delta preserved`);
  }
});

test('Parallel worker pools (Codex >=6 .zst & Antigravity >=5 .db), querySessions, LM Studio O(N) guard, pricing memo, and SQLite rowid resume', async t => {
  const { home, cacheDir } = makeTempEnv();
  const today = todayDateLocal();
  const [yy, mm, dd] = today.split('-');
  const ts10 = new Date(`${today}T10:15:00`).toISOString();
  const sec10 = Math.floor(Date.parse(ts10) / 1000);

  // 1. Codex >=6 .jsonl.zst files (triggers lib/zst-worker.mjs pool)
  if (typeof zlib.zstdCompressSync === 'function') {
    const archDir = path.join(home, '.codex', 'archived_sessions');
    fs.mkdirSync(archDir, { recursive: true });
    for (let i = 0; i < 6; i++) {
      const sid = `44444444-4444-4444-8444-${String(i).padStart(12, '0')}`;
      const body = [
        JSON.stringify({ type: 'session_meta', payload: { id: sid, cwd: `D:/work/ZstPool${i % 2}` } }),
        JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.3-astra' } }),
        JSON.stringify({ timestamp: ts10, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 400, cached_input_tokens: 100, output_tokens: 50, reasoning_output_tokens: 10, total_tokens: 450 } } } }),
      ].join('\n') + '\n';
      fs.writeFileSync(
        path.join(archDir, `rollout-${yy}-${mm}-${dd}T10-00-0${i}-${sid}.jsonl.zst`),
        zlib.zstdCompressSync(Buffer.from(body, 'utf8')),
      );
    }
  }

  // 2. Antigravity >=5 conversations/*.db files (triggers lib/agy-db-worker.mjs pool + lazy steps skip)
  const convDir = path.join(home, '.gemini', 'antigravity', 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const pbVarint = v => {
    let n = BigInt(v);
    const out = [];
    do { let b = Number(n & 0x7fn); n >>= 7n; if (n > 0n) b |= 0x80; out.push(b); } while (n > 0n);
    return Buffer.from(out);
  };
  const pbTag = (f, wt) => pbVarint((BigInt(f) << 3n) | BigInt(wt));
  const pbU = (f, v) => Buffer.concat([pbTag(f, 0), pbVarint(v)]);
  const pbB = (f, b) => Buffer.concat([pbTag(f, 2), pbVarint(b.length), b]);
  const pbS = (f, s) => pbB(f, Buffer.from(s, 'utf8'));

  for (let i = 0; i < 5; i++) {
    const dbFile = path.join(convDir, `agy-pool-${i}.db`);
    const adb = new DatabaseSync(dbFile);
    adb.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE trajectory_metadata_blob (id INTEGER PRIMARY KEY, data BLOB);
    `);
    const uri = process.platform === 'win32' ? `file:///d%3A/work/AgyPool${i % 2}` : `/work/AgyPool${i % 2}`;
    adb.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (1, ?)').run(
      Buffer.concat([pbB(1, pbS(1, uri)), pbB(2, pbU(1, sec10))]),
    );
    const usage = Buffer.concat([pbU(2, 1000), pbU(3, 200), pbU(5, 500), pbS(11, `resp-pool-${i}`)]);
    const gen9 = pbB(4, pbU(1, sec10));
    const cm = Buffer.concat([pbB(4, usage), pbB(9, gen9), pbS(19, 'gemini-4-neon')]);
    adb.prepare('INSERT INTO gen_metadata (idx, data) VALUES (0, ?)').run(pbB(1, cm));
    adb.close();
  }

  // 3. LM Studio log with unclosed 100KB `"usage": { ...` followed by valid usage (must finish in O(N))
  const lmDir = path.join(home, '.lmstudio', 'server-logs');
  fs.mkdirSync(lmDir, { recursive: true });
  const lmLog = `[${today} 10:15:00] "model": "qwen2.5-coder" "usage": { ${'a'.repeat(100_000)}\n[${today} 10:16:00] "usage": {"prompt_tokens": 300, "completion_tokens": 50}\n`;
  fs.writeFileSync(path.join(lmDir, 'server.log'), lmLog, 'utf8');

  // 4. Copilot SQLite DB for incremental rowid resume
  const copDir = path.join(home, '.copilot');
  fs.mkdirSync(copDir, { recursive: true });
  const copDbPath = path.join(copDir, 'session-store.db');
  const copDb = new DatabaseSync(copDbPath);
  copDb.exec(`
    CREATE TABLE assistant_usage_events (
      id INTEGER PRIMARY KEY, session_id TEXT, model TEXT, copilot_usage_model TEXT,
      input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
      reasoning_tokens INTEGER, total_nano_aiu INTEGER, created_at TEXT
    );
  `);
  copDb.prepare('INSERT INTO assistant_usage_events VALUES (1, ?, ?, ?, 100, 20, 0, 0, 0, 0, ?)').run('cop-s1', 'gpt-4.1', 'gpt-4.1', ts10);
  copDb.close();

  const idx = new NativeIndexer({ dir: cacheDir, home, log: quiet });
  t.after(() => idx.dispose());

  const tLm = Date.now();
  await idx.sync({ clients: ['codex', 'antigravity', 'lmstudio', 'copilot'], sinceDate: today, untilDate: today });
  assert.ok(Date.now() - tLm < 5000, 'worker pools + LM Studio O(N) guard finish quickly');

  if (typeof zlib.zstdCompressSync === 'function') {
    const gCodex = idx.queryGraph({ clients: ['codex'], sinceDate: today, untilDate: today });
    assert.equal(gCodex.contributions[0]?.totals.tokens, 6 * 450, 'all 6 .zst files decoded in parallel pool');
  }
  const gAgy = idx.queryGraph({ clients: ['antigravity'], sinceDate: today, untilDate: today });
  assert.equal(gAgy.contributions[0]?.totals.tokens, 5 * 1700, 'all 5 antigravity DBs decoded in parallel pool without steps table');
  const gLm = idx.queryGraph({ clients: ['lmstudio'], sinceDate: today, untilDate: today });
  assert.equal(gLm.contributions[0]?.totals.tokens, 350, 'LM Studio skipped unclosed brace and parsed valid usage');

  // querySessions verification
  const sessions = idx.querySessions({ clients: ['antigravity'], sinceDate: today, untilDate: today });
  assert.equal(sessions.length, 5);
  assert.equal(sessions[0].totalTokens, 1700);
  assert.equal(sessions[0].primaryModel, 'gemini-4-neon');

  // Copilot incremental rowid resume (append row 2 -> total becomes 120 + 230 = 350, no double-count!)
  const copDb2 = new DatabaseSync(copDbPath);
  copDb2.prepare('INSERT INTO assistant_usage_events VALUES (2, ?, ?, ?, 200, 30, 0, 0, 0, 0, ?)').run('cop-s1', 'gpt-4.1', 'gpt-4.1', ts10);
  copDb2.close();
  const futureTime = new Date(Date.now() + 5000);
  fs.utimesSync(copDbPath, futureTime, futureTime);
  await idx.sync({ clients: ['copilot'], sinceDate: today, untilDate: today });
  const gCop = idx.queryGraph({ clients: ['copilot'], sinceDate: today, untilDate: today });
  assert.equal(gCop.contributions[0]?.totals.tokens, 350, 'copilot incremental rowid resume appends only new row');

  // Pricing lookup memoization & resetPricingCache
  resetPricingCache();
  const p1 = lookupModelPricing('gpt-6.3-astra');
  const p2 = lookupModelPricing('gpt-6.3-astra');
  assert.strictEqual(p1, p2, 'lookupModelPricing returns memoized reference');
  resetPricingCache();
  const p3 = lookupModelPricing('gpt-6.3-astra');
  assert.deepEqual(p1, p3);
});

test('SQLite v1 -> v2 in-place migration preserves all rows/cursors losslessly, normalizes file_id/ws_id, enables incremental auto_vacuum, and compacts state_json', async t => {
  const { home, cacheDir } = makeTempEnv();
  const dbPath = path.join(cacheDir, 'index-v1.sqlite');
  const today = todayDateLocal();

  // Seed authentic legacy v1 SQLite database (auto_vacuum=0, repeated file_path & workspace strings, long seenIds/seenKeys)
  const v1 = new DatabaseSync(dbPath);
  v1.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE file_cursors (
      file_path TEXT PRIMARY KEY,
      client TEXT NOT NULL,
      size INTEGER NOT NULL,
      mtime_ms REAL NOT NULL,
      byte_offset INTEGER NOT NULL DEFAULT 0,
      state_json TEXT
    );
    CREATE TABLE usage_hourly (
      file_path TEXT NOT NULL,
      date TEXT NOT NULL,
      hour TEXT NOT NULL,
      client TEXT NOT NULL,
      model TEXT NOT NULL,
      workspace TEXT NOT NULL DEFAULT '',
      session_id TEXT NOT NULL DEFAULT '',
      input INTEGER NOT NULL DEFAULT 0,
      output INTEGER NOT NULL DEFAULT 0,
      cache_read INTEGER NOT NULL DEFAULT 0,
      cache_write INTEGER NOT NULL DEFAULT 0,
      reasoning INTEGER NOT NULL DEFAULT 0,
      messages INTEGER NOT NULL DEFAULT 0,
      cost REAL NOT NULL DEFAULT 0,
      PRIMARY KEY (file_path, date, hour, client, model, workspace, session_id)
    );
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
  `);
  const longSeenId = 'response_uuid_very_long_identifier_1234567890abcdef_extra';
  const longSeenKey = 'openclaw-evt-99999999-aaaa-bbbb-cccc:2026-12-20T10:00:00.000Z:1200:300';
  v1.prepare('INSERT INTO meta VALUES (?, ?)').run('codex_parser_version', '4');
  v1.prepare('INSERT INTO meta VALUES (?, ?)').run('antigravity_parser_version', '3');
  v1.prepare('INSERT INTO meta VALUES (?, ?)').run('opencode_parser_version', '2');
  v1.prepare('INSERT INTO meta VALUES (?, ?)').run('synced_since:antigravity', 'ALL');
  v1.prepare('INSERT INTO meta VALUES (?, ?)').run('synced_since:codex', 'ALL');

  const fpAgy = 'C:/Users/Test/.gemini/antigravity/conversations/conv-v1.db';
  const fpCodex = 'C:/Users/Test/.codex/sessions/2026/12/20/rollout-v1.jsonl';
  v1.prepare('INSERT INTO file_cursors VALUES (?, ?, ?, ?, ?, ?)').run(
    fpAgy, 'antigravity', 4096, 1700000000000, 10,
    JSON.stringify({ lastGenIdx: 10, workspace: 'D:/Work/ProjA', seenIds: [longSeenId] }),
  );
  v1.prepare('INSERT INTO file_cursors VALUES (?, ?, ?, ?, ?, ?)').run(
    fpCodex, 'codex', 2048, 1700000000000, 2048,
    JSON.stringify({ sessionId: 'sid-c1', cwd: 'D:/Work/ProjA', seenKeys: [longSeenKey] }),
  );
  v1.prepare('INSERT INTO usage_hourly VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    fpAgy, today, '10:00', 'antigravity', 'gemini-4-neon', 'D:/Work/ProjA', 'conv-v1', 1000, 200, 3000, 100, 50, 3, 1.25,
  );
  v1.prepare('INSERT INTO usage_hourly VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    fpCodex, today, '11:00', 'codex', 'gpt-6.3-astra', 'D:/Work/ProjA', 'sid-c1', 500, 100, 1500, 0, 25, 2, 0.75,
  );
  v1.close();

  // Open with NativeIndexer -> triggers lossless in-place v1 -> v2 migration
  const idx = new NativeIndexer({ dir: cacheDir, home, log: quiet });
  t.after(() => idx.dispose());

  assert.equal(idx.getSyncedSince('antigravity'), 'ALL');
  assert.equal(idx.getSyncedSince('codex'), 'ALL');

  const graph = idx.queryGraph({ sinceDate: today, untilDate: today });
  assert.equal(graph.contributions.length, 1);
  assert.equal(graph.contributions[0].totals.tokens, 4350 + 2125, 'preserves 100% of tokens across v1 -> v2 migration');

  const ws = idx.queryWorkspaces({ sinceDate: today, untilDate: today });
  assert.equal(ws.length, 2, 'preserves normalized workspaces');
  assert.equal(ws[0].workspaceKey, 'D:/Work/ProjA');

  const sess = idx.querySessions({ sinceDate: today, untilDate: today });
  assert.equal(sess.length, 2);
  assert.equal(sess[0].workspace, 'D:/Work/ProjA');

  // Inspect migrated physical schema directly (v1 -> v2 -> v3 with timing columns)
  const db = idx._ensureDb();
  assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value, '3');
  assert.equal(Number(db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum), 2, 'auto_vacuum upgraded to INCREMENTAL (2)');
  const uCols = db.prepare('PRAGMA table_info(usage_hourly)').all().map(c => c.name);
  assert.ok(uCols.includes('file_id') && uCols.includes('ws_id') && !uCols.includes('file_path') && !uCols.includes('workspace'));
  assert.ok(uCols.includes('gen_ms') && uCols.includes('ttft_ms') && uCols.includes('timed_tokens') && uCols.includes('timed_calls'));
  const agyCur = idx._getCursor(fpAgy);
  assert.ok(agyCur && Number.isInteger(agyCur.fileId));
  assert.ok(agyCur.state.seenIds[0].length <= 13 && agyCur.state.seenIds[0] !== longSeenId, 'compacts long seenIds via 64-bit base36 hash');
  const codexCur = idx._getCursor(fpCodex);
  assert.ok(codexCur.state.seenKeys[0].length <= 13 && codexCur.state.seenKeys[0] !== longSeenKey, 'compacts long seenKeys via 64-bit base36 hash');

  // Checkpoint WAL + incremental vacuum should succeed cleanly
  idx.checkpointWal(true);
});

test('SQLite schema v3 extracts native timing (Codex, Antigravity proto f11/f12, OpenCode, DSH) and feeds throughput + timeMetrics', async t => {
  const { home, cacheDir } = makeTempEnv();
  const today = todayDateLocal();
  const yesterday = shiftDateLocal(today, -1);
  const [yy, mm, dd] = today.split('-');

  // 1. Codex rollout with turn_context + token_usage_record + 25s local tool delay before token_count (5s API, 500 gen tok = 100 tok/s, NOT 500/30s = 16.7 tok/s!)
  const codexDir = path.join(home, '.codex', 'sessions', yy, mm, dd);
  fs.mkdirSync(codexDir, { recursive: true });
  const tStart = new Date(`${today}T10:00:00.000Z`).toISOString();
  const tApiDone = new Date(`${today}T10:00:05.000Z`).toISOString();
  const tAfterTool = new Date(`${today}T10:00:30.000Z`).toISOString();
  const codexSid = '01a2bbbb-1111-2222-3333-444455556666';
  fs.writeFileSync(path.join(codexDir, `rollout-${today}T10-00-00-${codexSid}.jsonl`), [
    JSON.stringify({ timestamp: tStart, type: 'session_meta', payload: { id: codexSid, cwd: 'D:/work/PerfProj', model: 'gpt-6.3-astra' } }),
    JSON.stringify({ timestamp: tStart, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } }),
    JSON.stringify({ timestamp: tApiDone, type: 'token_usage_record', payload: { model: 'gpt-6.3-astra', usage: { output_tokens: 500, reasoning_output_tokens: 200 } } }),
    JSON.stringify({ timestamp: tAfterTool, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 4000, cached_input_tokens: 3000, cache_write_input_tokens: 0, output_tokens: 500, reasoning_output_tokens: 200, total_tokens: 4500 } } } }),
  ].join('\n') + '\n');

  // 2. Antigravity conversations/*.db with protobuf cm.f11 (TTFT = 2.0s) and cm.f12 (decode = 4.0s, 800 gen tokens = 200 tok/s)
  const encVarint = v => {
    let x = BigInt(v);
    const out = [];
    while (x >= 0x80n) { out.push(Number((x & 0x7fn) | 0x80n)); x >>= 7n; }
    out.push(Number(x));
    return Buffer.from(out);
  };
  const encFieldVarint = (f, v) => Buffer.concat([encVarint((f << 3) | 0), encVarint(v)]);
  const encFieldBytes = (f, buf) => Buffer.concat([encVarint((f << 3) | 2), encVarint(buf.length), buf]);
  const encDur = (sec, ns = 0) => Buffer.concat([encFieldVarint(1, sec), ...(ns ? [encFieldVarint(2, ns)] : [])]);
  const evSec = Math.floor(Date.parse(`${today}T10:05:00Z`) / 1000);
  const usageBuf = Buffer.concat([
    encFieldVarint(2, 5000),  // input
    encFieldVarint(3, 800),   // totalOut
    encFieldVarint(5, 20000), // cacheRead
    encFieldVarint(9, 300),   // reasoning
    encFieldVarint(10, 500),  // respOut
    encFieldBytes(11, Buffer.from('resp-timing-1')),
  ]);
  const gen9Buf = encFieldBytes(4, encDur(evSec, 0));
  const cmBuf = Buffer.concat([
    encFieldBytes(4, usageBuf),
    encFieldBytes(9, gen9Buf),
    encFieldBytes(11, encDur(2, 0)), // exact TTFT = 2000ms
    encFieldBytes(12, encDur(4, 0)), // exact decode = 4000ms -> 800 / 4s = 200 tok/s
    encFieldBytes(19, Buffer.from('gemini-4-carbon')),
  ]);
  const rowBlob = encFieldBytes(1, cmBuf);
  const agyConvDir = path.join(home, '.gemini', 'antigravity', 'conversations');
  fs.mkdirSync(agyConvDir, { recursive: true });
  const agyDb = new DatabaseSync(path.join(agyConvDir, 'agy-timed-1.db'));
  agyDb.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)');
  agyDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, rowBlob);
  agyDb.close();

  // 3. OpenCode message with time.created -> time.completed (2.5s for 250 tokens = 100 tok/s)
  const ocDir = path.join(home, '.local', 'share', 'opencode');
  fs.mkdirSync(ocDir, { recursive: true });
  const ocStart = Date.parse(`${today}T10:10:00.000Z`);
  const ocDb = new DatabaseSync(path.join(ocDir, 'opencode.db'));
  ocDb.exec('CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT); CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);');
  ocDb.prepare('INSERT INTO session VALUES (?, ?)').run('oc-t1', 'D:/work/OcPerf');
  ocDb.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(
    'oc-m1', 'oc-t1', ocStart,
    JSON.stringify({ modelID: 'deepseek-chat', time: { created: ocStart, completed: ocStart + 2500 }, tokens: { input: 1000, output: 200, reasoning: 50, cache: { read: 500, write: 0 } } }),
  );
  ocDb.close();

  // 4. Multi-day DSH session: yesterday's daily summary MUST NOT fabricate a synthetic '12:00' hourly bucket
  const dshV3 = path.join(home, '.dsh', 'storages', 'dsh-context', 'overview-cache.v3');
  fs.mkdirSync(dshV3, { recursive: true });
  const msToday = Date.parse(`${today}T14:20:00`);
  fs.writeFileSync(path.join(dshV3, 'shard-00.json'), JSON.stringify({
    format: 3,
    savedAt: msToday,
    sessions: [{
      materialization: {
        facts: { id: 'dsh-multi-1', createdAt: msToday, cwd: 'D:\\work\\DshMulti', origin: 'main' },
        title: 'Multi-day DSH',
        values: {
          sessionListMetadata: { blank: false },
          contextTimeline: { model: 'deepseek-v4', generatedReasoning: 0, timing: { speedTokens: 1000, speedMs: 10000, ttftMs: 1200, calls: 2 } },
          contextActivity: {
            days: {
              [yesterday]: { tokens: 5000, requests: 1, cost: { deepseek: { 'deepseek-v4': { peak: { uncached: 4000, cacheRead: 0, cacheWrite: 0, output: 1000 } } } } },
              [today]: { tokens: 5000, requests: 1, cost: { deepseek: { 'deepseek-v4': { peak: { uncached: 4000, cacheRead: 0, cacheWrite: 0, output: 1000 } } } } },
            },
          },
        },
      },
      identity: { mtimeMs: msToday },
    }],
  }));

  const idx = new NativeIndexer({ dir: cacheDir, home, log: quiet });
  t.after(() => idx.dispose());
  await idx.sync({ clients: ['codex', 'antigravity', 'opencode', 'dsh'], fullHistory: true });

  const tp = idx.queryThroughput({ clients: ['codex', 'antigravity', 'opencode', 'dsh'], sinceDate: today, untilDate: today });
  assert.ok(Math.abs(tp['codex\0gpt-6.3-astra'].tokensPerSec - 100) < 0.5, 'Codex native throughput = 100 tok/s');
  assert.ok(Math.abs(tp['antigravity\0gemini-4-carbon'].tokensPerSec - 200) < 0.5, 'Antigravity cm.f12 decode throughput = 200 tok/s');
  assert.equal(tp['antigravity\0gemini-4-carbon'].avgTtftMs, 2000, 'Antigravity cm.f11 TTFT = 2000ms');
  assert.ok(Math.abs(tp['opencode\0deepseek-chat'].tokensPerSec - 100) < 0.5, 'OpenCode t_completed - t_created throughput = 100 tok/s');
  assert.ok(Math.abs(tp['dsh\0deepseek-v4'].tokensPerSec - 100) < 0.5, 'DSH native throughput = 100 tok/s');

  // Verify querySessions exposes timing for TaskStream
  const sessions = idx.querySessions({ clients: ['antigravity', 'codex'], sinceDate: today, untilDate: today });
  const agySess = sessions.find(s => s.client === 'antigravity');
  assert.equal(agySess.genMs, 4000);
  assert.equal(agySess.ttftMs, 2000);
  assert.equal(agySess.timedTokens, 800);

  // Verify queryTimeMetrics returns real non-zero active time & session count
  const tm = idx.queryTimeMetrics({ clients: ['codex', 'antigravity', 'opencode', 'dsh'], sinceDate: today, untilDate: today });
  assert.ok(tm && tm.session_count >= 4, 'queryTimeMetrics counts distinct active sessions');
  assert.ok(tm.total_active_time_ms >= 5000 + 6000 + 2500, 'queryTimeMetrics sums real active generation + TTFT ms');
  assert.ok(tm.max_concurrent_sessions >= 1);

  // Verify DSH yesterday daily-only row is in queryGraph but excluded from synthetic 12:00 queryHourly!
  const dshYestHourly = idx.queryHourly({ clients: ['dsh'], sinceDate: yesterday, untilDate: yesterday });
  assert.equal(dshYestHourly.entries.length, 0, 'multi-day DSH past day omits synthetic 12:00 hourly bucket');
  const dshTodayHourly = idx.queryHourly({ clients: ['dsh'], sinceDate: today, untilDate: today });
  assert.equal(dshTodayHourly.entries.length, 1, 'DSH session with matching today mtime records its real hour');
  assert.ok(dshTodayHourly.entries[0].hour.endsWith(' 14:00'), 'records actual local hour 14:00 instead of hardcoded 12:00');
});
