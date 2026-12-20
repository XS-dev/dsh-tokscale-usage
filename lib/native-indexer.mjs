// Pure Node.js (22+ `node:sqlite`) persistent incremental usage indexer.
// Covers 21 major AI coding harnesses natively with zero external CLI spawns:
//   dsh, codex, antigravity, claude, gemini, opencode, cline, roocode, kilocode, qwen,
//   pi, omp, copilot, droid, kimi, openclaw, kilo, goose, cursor, amp, lmstudio
// All other long-tail harnesses continue to fall back seamlessly to @tokscale/cli.
import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';
import { estimateModelCost } from './pricing.mjs';

const FAST_SCAN_EXE = process.platform === 'win32' ? 'dsh-fast-scan.exe' : 'dsh-fast-scan';
const FAST_SCAN_MAX_STDOUT = 32 * 1024 * 1024;

/** Locate optional compiled Rust parallel cold-scanner binary; returns null when unavailable. */
export function resolveFastScanBin() {
  const override = process.env.DSH_FAST_SCAN_BIN;
  if (override) {
    try {
      if (fsSync.statSync(override).isFile()) return override;
    } catch { /* fall through */ }
    return null;
  }
  try {
    const candidate = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..', 'native', 'fast-scan', 'target', 'release', FAST_SCAN_EXE,
    );
    if (fsSync.statSync(candidate).isFile()) return candidate;
  } catch { /* not built */ }
  return null;
}

function runRustCodexScanner(binPath, jobs, { timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(binPath, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      reject(new Error(`fast-scan spawn failed: ${e.message}`));
      return;
    }
    const outChunks = [];
    let outLen = 0;
    let stderr = '';
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish(new Error(`fast-scan timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.on('error', e => finish(new Error(`fast-scan error: ${e.message}`)));
    child.stdout.on('data', d => {
      outLen += d.length;
      if (outLen > FAST_SCAN_MAX_STDOUT) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        finish(new Error('fast-scan stdout exceeded 32 MiB'));
        return;
      }
      outChunks.push(d);
    });
    child.stderr.on('data', d => { if (stderr.length < 4096) stderr += d; });
    child.on('close', code => {
      if (code !== 0) {
        finish(new Error(`fast-scan exited ${code}: ${stderr.trim().slice(0, 300)}`));
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(outChunks).toString('utf8'));
        finish(null, Array.isArray(parsed) ? parsed : []);
      } catch (e) {
        finish(new Error(`fast-scan invalid JSON: ${e.message}`));
      }
    });
    try {
      child.stdin.end(JSON.stringify(jobs));
    } catch (e) {
      finish(new Error(`fast-scan stdin failed: ${e.message}`));
    }
  });
}

export const NATIVE_HARNESSES = new Set([
  'dsh',
  'codex',
  'antigravity',
  'claude',
  'gemini',
  'opencode',
  'cline',
  'roocode',
  'kilocode',
  'qwen',
  'pi',
  'omp',
  'copilot',
  'droid',
  'kimi',
  'openclaw',
  'kilo',
  'goose',
  'cursor',
  'amp',
  'lmstudio',
]);

export const NATIVE_HARNESS_INFO = [
  { id: 'dsh', name: 'DeepSeek Harness', storage: '~/.dsh/storages/dsh-context/overview-cache.{v3,v1}', mode: 'snapshot-json' },
  { id: 'codex', name: 'OpenAI Codex', storage: '~/.codex/sessions/YYYY/MM/DD/*.jsonl', mode: 'incremental-jsonl' },
  { id: 'antigravity', name: 'Antigravity', storage: '~/.gemini/antigravity/{conversation_summaries.db,brain/*/logs/transcript.jsonl}', mode: 'incremental-jsonl' },
  { id: 'claude', name: 'Claude Code', storage: '~/.claude/projects/**/*.jsonl', mode: 'incremental-jsonl' },
  { id: 'gemini', name: 'Gemini CLI', storage: '~/.gemini/tmp/*/chats/*.json', mode: 'snapshot-json' },
  { id: 'opencode', name: 'OpenCode', storage: 'opencode.db / storage/message/**/*.json', mode: 'sqlite' },
  { id: 'cline', name: 'Cline', storage: 'Code/globalStorage/saoudrizwan.claude-dev/tasks/*/ui_messages.json', mode: 'snapshot-json' },
  { id: 'roocode', name: 'Roo Code', storage: 'Code/globalStorage/rooveterinaryinc.roo-cline/tasks/*/ui_messages.json', mode: 'snapshot-json' },
  { id: 'kilocode', name: 'Kilo Code', storage: 'Code/globalStorage/kilocode.kilo-code/tasks/*/ui_messages.json', mode: 'snapshot-json' },
  { id: 'qwen', name: 'Qwen Code CLI', storage: '~/.qwen/{tmp/*/chats/*.json,projects/**/*.jsonl}', mode: 'snapshot-json' },
  { id: 'pi', name: 'Pi Agent', storage: '~/.pi/agent/sessions/**/*.jsonl', mode: 'incremental-jsonl' },
  { id: 'omp', name: 'Oh My Pi', storage: '~/.omp/agent/sessions/**/*.jsonl', mode: 'incremental-jsonl' },
  { id: 'copilot', name: 'GitHub Copilot', storage: '~/.copilot/{session-store.db,otel/*.jsonl}', mode: 'sqlite+jsonl' },
  { id: 'droid', name: 'Factory Droid', storage: '~/.factory/sessions/**/*.settings.json', mode: 'snapshot-json' },
  { id: 'kimi', name: 'Kimi CLI / Kimi Code', storage: '~/.kimi/sessions/*/*/wire.jsonl / ~/.kimi-code/sessions/*/*/agents/*/wire.jsonl', mode: 'incremental-jsonl' },
  { id: 'openclaw', name: 'OpenClaw', storage: '~/.openclaw/agents/*/{agent/openclaw-agent.sqlite,sessions/*.jsonl}', mode: 'sqlite+jsonl' },
  { id: 'kilo', name: 'Kilo CLI', storage: 'kilo.db', mode: 'sqlite' },
  { id: 'goose', name: 'Block Goose', storage: 'sessions.db', mode: 'sqlite' },
  { id: 'cursor', name: 'Cursor IDE cache', storage: '~/.config/tokscale/cursor-cache/usage*.{json,csv}', mode: 'snapshot-json' },
  { id: 'amp', name: 'Amp / Sourcegraph', storage: '~/.config/tokscale/amp-cache/threads/*.json / ~/.local/share/amp/threads/*.json', mode: 'snapshot-json' },
  { id: 'lmstudio', name: 'LM Studio', storage: '~/.lmstudio/server-logs/**/*.log', mode: 'incremental-log' },
];

const STREAM_CHUNK_BYTES = 262144;
const SEEK_THRESHOLD_BYTES = 512 * 1024;
const SEEK_BACKOFF_BYTES = 262144;
const HEAD_KEEP_BYTES = 8192;
const TAIL_KEEP_BYTES = 8192;
const MAX_CLAUDE_SEEN_IDS = 400;

const NEEDLE_TOKEN_COUNT = Buffer.from('"token_count"');
const NEEDLE_TURN_CONTEXT = Buffer.from('"turn_context"');
const NEEDLE_PLANNER = Buffer.from('"PLANNER_RESPONSE"');
const NEEDLE_USAGE = Buffer.from('"usage"');
const NEEDLE_MODEL_CHANGE = Buffer.from('"model_change"');
const NEEDLE_MODEL_SNAPSHOT = Buffer.from('"model-snapshot"');
const NEEDLE_TOKEN_USAGE = Buffer.from('token_usage');
const NEEDLE_USAGE_RECORD = Buffer.from('usage.record');
const NEEDLE_INPUT_OTHER = Buffer.from('inputOther');
const NEEDLE_INPUT_OTHER_SNAKE = Buffer.from('input_other');
const NEEDLE_GEN_AI_USAGE = Buffer.from('gen_ai.usage.');

const MAX_OPENCLAW_SEEN_KEYS = 2000;
const LMSTUDIO_CHUNK_BYTES = 262144;
const LMSTUDIO_OVERLAP_BYTES = 16384;

const CODEX_TS_RE = /"timestamp"\s*:\s*"([^"]+)"/;
const AGY_TS_RE = /"created_at"\s*:\s*"([^"]+)"/;
const ROLLOUT_RE = /^rollout-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-\d{2}-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_[0-9a-f-]{36})?$/i;

const n = v => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);
const nf = v => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);

function canonAgyModel(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  return s.replace(/(?<!-tiered)-(minimal|low|medium|high|xhigh)$/i, '');
}

function normWorkspace(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw.replace(/\\/g, '/').replace(/\/+$/, '').replace(/^[a-z]:(?=\/|$)/, m => m.toUpperCase());
}

function decodeFileUri(uri) {
  if (typeof uri !== 'string' || !uri.startsWith('file://')) return '';
  try { return fileURLToPath(uri); } catch { return ''; }
}

function parseTsMs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val > 1e12 ? val : val * 1000;
  if (typeof val === 'string' && val.trim()) {
    const asNum = Number(val);
    if (Number.isFinite(asNum) && asNum > 0) return asNum > 1e12 ? asNum : asNum * 1000;
    const ms = Date.parse(val);
    if (!Number.isNaN(ms)) return ms;
  }
  return 0;
}

function localDateHour(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const hour = `${String(d.getHours()).padStart(2, '0')}:00`;
  return { date, hour };
}

function pickStr(text, key) {
  const m = text.match(new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`));
  if (!m) return '';
  try { return JSON.parse(`"${m[1]}"`); } catch { return m[1]; }
}

function pickNum(text, key) {
  const m = text.match(new RegExp(`"${key}"\\s*:\\s*(\\d+)`));
  return m ? Number(m[1]) : 0;
}

function normalizeDroidModel(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (s.toLowerCase().startsWith('custom:')) s = s.slice(7);
  s = s.replace(/\[[^\]]*\]/g, '').replace(/-+$/, '').toLowerCase().replace(/\./g, '-').replace(/-+/g, '-');
  return s;
}

function parseGooseModel(jsonStr) {
  if (!jsonStr || typeof jsonStr !== 'string') return '';
  try {
    const obj = JSON.parse(jsonStr);
    const name = typeof obj?.model_name === 'string' ? obj.model_name.trim() : '';
    return name;
  } catch { return ''; }
}

function parseCsvLine(line) {
  const fields = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') { cur += '"'; i++; }
        else inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  fields.push(cur.trim());
  return fields;
}

function extractOtelAttrs(rawAttrs) {
  const out = Object.create(null);
  if (!rawAttrs) return out;
  if (Array.isArray(rawAttrs)) {
    for (const item of rawAttrs) {
      const k = item?.key;
      const v = item?.value;
      if (typeof k !== 'string' || !v || typeof v !== 'object') continue;
      if (v.intValue !== undefined) out[k] = Number(v.intValue);
      else if (v.doubleValue !== undefined) out[k] = Number(v.doubleValue);
      else if (v.stringValue !== undefined) out[k] = v.stringValue;
      else if (v.boolValue !== undefined) out[k] = v.boolValue;
    }
  } else if (typeof rawAttrs === 'object') {
    for (const [k, v] of Object.entries(rawAttrs)) out[k] = v;
  }
  return out;
}

function parseOtelTsMs(val) {
  if (val === undefined || val === null || val === '') return 0;
  if (typeof val === 'number' && Number.isFinite(val)) {
    if (val > 1e15) return Math.floor(val / 1e6); // nanoseconds
    if (val > 1e12) return val; // milliseconds
    return val * 1000; // seconds
  }
  if (typeof val === 'string') {
    const num = Number(val);
    if (Number.isFinite(num) && num > 0) {
      if (num > 1e15) return Math.floor(num / 1e6);
      if (num > 1e12) return num;
      return num * 1000;
    }
    const ms = Date.parse(val);
    if (!Number.isNaN(ms)) return ms;
  }
  return 0;
}

function extractBalancedJsonObject(text, openBraceIdx) {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = openBraceIdx; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return { json: text.slice(openBraceIdx, i + 1), endIdx: i + 1 };
    }
  }
  return null;
}

function normalizeCodexUsage(usage) {
  const rawIn = n(usage?.input_tokens);
  const cacheRead = n(usage?.cached_input_tokens);
  const cacheWrite = n(usage?.cache_write_input_tokens);
  const rawOut = n(usage?.output_tokens);
  const reasoning = n(usage?.reasoning_output_tokens);
  const rawTotal = n(usage?.total_tokens) || (rawIn + cacheRead + cacheWrite + rawOut + reasoning);
  const inclusive = Math.abs((rawIn + rawOut + cacheWrite) - rawTotal) <= 4;
  const input = inclusive && rawIn >= cacheRead ? Math.max(0, rawIn - cacheRead) : rawIn;
  const output = inclusive && rawOut >= reasoning ? Math.max(0, rawOut - reasoning) : rawOut;
  return {
    input, output, cacheRead, cacheWrite, reasoning,
    totalTokens: input + output + cacheRead + cacheWrite + reasoning,
  };
}

function sameUsage(a, b) {
  return Boolean(
    a && b &&
    a.totalTokens === b.totalTokens &&
    a.input === b.input &&
    a.output === b.output &&
    a.cacheRead === b.cacheRead &&
    a.cacheWrite === b.cacheWrite &&
    a.reasoning === b.reasoning,
  );
}

async function seekJsonlTimestampOffset(fh, fileSize, targetMs, tsRegex) {
  if (!Number.isFinite(targetMs) || targetMs <= 0 || fileSize <= SEEK_THRESHOLD_BYTES) return 0;
  const probe = Buffer.allocUnsafe(16384);
  const readProbeTs = async offset => {
    let pos = offset;
    for (let step = 0; step < 5 && pos < fileSize; step++) {
      const len = Math.min(probe.length, fileSize - pos);
      const { bytesRead } = await fh.read(probe, 0, len, pos);
      if (bytesRead <= 0) return null;
      let start = 0;
      if (pos > 0) {
        const nl = probe.subarray(0, bytesRead).indexOf(0x0a);
        if (nl < 0) { pos += 65536; continue; }
        start = nl + 1;
      }
      const m = probe.subarray(start, bytesRead).toString('utf8').match(tsRegex);
      if (m) {
        const ms = Date.parse(m[1]);
        if (!Number.isNaN(ms)) return ms;
      }
      pos += 65536;
    }
    return null;
  };
  let lo = 0;
  let hi = fileSize;
  let iters = 0;
  while (hi - lo > STREAM_CHUNK_BYTES && iters++ < 18) {
    const mid = Math.floor((lo + hi) / 2);
    const ts = await readProbeTs(mid);
    if (ts === null) break;
    if (ts < targetMs) lo = mid;
    else hi = mid;
  }
  return Math.max(0, lo - SEEK_BACKOFF_BYTES);
}

async function streamFilteredJsonl(fh, fileSize, startOffset, {
  needles = [],
  maxLineBytes = 65536,
  skipPartialFirst = false,
  onLine,
  onOversizedLine,
} = {}) {
  let pos = Math.max(0, startOffset);
  let lastCompleteEnd = pos;
  let skipFirst = skipPartialFirst;
  const chunk = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_BYTES, Math.max(1, fileSize - pos)));

  let lineParts = [];
  let lineLen = 0;
  let oversized = false;
  let headBuf = null;
  let tailBuf = Buffer.alloc(0);

  const resetLine = () => {
    lineParts = []; lineLen = 0; oversized = false; headBuf = null; tailBuf = Buffer.alloc(0);
  };
  const appendTail = seg => {
    if (seg.length >= TAIL_KEEP_BYTES) tailBuf = Buffer.from(seg.subarray(seg.length - TAIL_KEEP_BYTES));
    else if (tailBuf.length + seg.length <= TAIL_KEEP_BYTES) tailBuf = tailBuf.length ? Buffer.concat([tailBuf, seg]) : Buffer.from(seg);
    else tailBuf = Buffer.concat([tailBuf.subarray(tailBuf.length - (TAIL_KEEP_BYTES - seg.length)), seg]);
  };
  const appendSeg = seg => {
    if (!seg.length) return;
    if (oversized) { appendTail(seg); return; }
    if (lineLen + seg.length <= maxLineBytes) {
      lineParts.push(Buffer.from(seg));
      lineLen += seg.length;
    } else {
      oversized = true;
      if (lineParts.length) {
        const joined = Buffer.concat(lineParts);
        const need = Math.max(0, HEAD_KEEP_BYTES - joined.length);
        headBuf = need > 0 ? Buffer.concat([joined, seg.subarray(0, need)]) : joined.subarray(0, HEAD_KEEP_BYTES);
      } else {
        headBuf = Buffer.from(seg.subarray(0, Math.min(HEAD_KEEP_BYTES, seg.length)));
      }
      lineParts = []; lineLen = 0;
      appendTail(seg);
    }
  };
  const emitBuf = buf => {
    if (!buf.length) return true;
    if (needles.length && !needles.some(nb => buf.includes(nb))) return true;
    return onLine ? onLine(buf.toString('utf8')) !== false : true;
  };
  const emitOver = () => {
    if (!onOversizedLine || !headBuf) return true;
    if (needles.length && !needles.some(nb => headBuf.includes(nb) || tailBuf.includes(nb))) return true;
    return onOversizedLine(headBuf.toString('utf8'), tailBuf.toString('utf8')) !== false;
  };
  const flush = () => {
    const ok = oversized ? emitOver() : (lineParts.length ? emitBuf(lineParts.length === 1 ? lineParts[0] : Buffer.concat(lineParts)) : true);
    resetLine();
    return ok;
  };

  while (pos < fileSize) {
    const readStart = pos;
    const toRead = Math.min(chunk.length, fileSize - pos);
    const { bytesRead } = await fh.read(chunk, 0, toRead, pos);
    if (bytesRead <= 0) break;
    pos += bytesRead;

    let cursor = 0;
    if (skipFirst) {
      const nl = chunk.subarray(0, bytesRead).indexOf(0x0a);
      if (nl < 0) continue;
      cursor = nl + 1;
      lastCompleteEnd = readStart + nl + 1;
      skipFirst = false;
    }

    while (cursor < bytesRead) {
      const nl = chunk.subarray(cursor, bytesRead).indexOf(0x0a);
      if (nl < 0) {
        appendSeg(chunk.subarray(cursor, bytesRead));
        break;
      }
      const lineEnd = cursor + nl;
      const seg = chunk.subarray(cursor, lineEnd);
      if (!oversized && lineParts.length === 0) {
        if (seg.length > maxLineBytes) {
          if (onOversizedLine) {
            const h = seg.subarray(0, HEAD_KEEP_BYTES);
            const t = seg.subarray(Math.max(0, seg.length - TAIL_KEEP_BYTES));
            if (!needles.length || needles.some(nb => h.includes(nb) || t.includes(nb))) {
              if (onOversizedLine(h.toString('utf8'), t.toString('utf8')) === false) return readStart + lineEnd + 1;
            }
          }
        } else if (!emitBuf(seg)) {
          return readStart + lineEnd + 1;
        }
      } else {
        appendSeg(seg);
        if (!flush()) return readStart + lineEnd + 1;
      }
      lastCompleteEnd = readStart + lineEnd + 1;
      cursor = lineEnd + 1;
    }
  }

  // Handle EOF line without trailing newline only if it looks like complete JSON.
  if (!skipFirst && (oversized || lineParts.length)) {
    const ok = (() => {
      if (oversized) return flush();
      const buf = lineParts.length === 1 ? lineParts[0] : Buffer.concat(lineParts);
      const s = buf.toString('utf8').trim();
      if (!s) return true;
      try {
        JSON.parse(s);
        return emitBuf(buf);
      } catch {
        return false; // incomplete trailing write: retry on next sync
      }
    })();
    if (ok) lastCompleteEnd = pos;
  }
  return lastCompleteEnd;
}

async function walkFiles(rootDir, matchFn, { maxFiles = 500, minMtimeMs = 0, maxDepth = 6 } = {}) {
  const out = [];
  const walk = async (dir, depth) => {
    if (depth > maxDepth) return;
    let ents;
    try { ents = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === 'node_modules' || ent.name === '.git') continue;
        await walk(full, depth + 1);
      } else if (ent.isFile() && matchFn(ent.name, full)) {
        try {
          const st = await fs.stat(full);
          if (minMtimeMs > 0 && st.mtimeMs < minMtimeMs) continue;
          out.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
        } catch { /* skip unreadable */ }
      }
    }
  };
  await walk(rootDir, 0);
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return maxFiles > 0 ? out.slice(0, maxFiles) : out;
}

function resolveRoots({ home, env = process.env }) {
  const explicit = typeof home === 'string' && home.length > 0;
  const root = explicit
    ? home
    : (process.platform === 'win32' && env.HOME && path.isAbsolute(env.HOME) ? env.HOME : os.homedir());
  const pick = (envName, fallback) => (!explicit && typeof env[envName] === 'string' && env[envName].trim()) ? env[envName] : fallback;

  const appData = explicit
    ? path.join(root, 'AppData', 'Roaming')
    : (env.APPDATA || path.join(root, 'AppData', 'Roaming'));
  const xdgData = explicit
    ? path.join(root, '.local', 'share')
    : (env.XDG_DATA_HOME || path.join(root, '.local', 'share'));
  const xdgConfig = explicit
    ? path.join(root, '.config')
    : (env.XDG_CONFIG_HOME || path.join(root, '.config'));
  const macAppSupport = path.join(root, 'Library', 'Application Support');

  const editorConfigRoots = [
    path.join(appData, 'Code', 'User', 'globalStorage'),
    path.join(appData, 'Code - Insiders', 'User', 'globalStorage'),
    path.join(appData, 'Cursor', 'User', 'globalStorage'),
    path.join(appData, 'Windsurf', 'User', 'globalStorage'),
    path.join(xdgConfig, 'Code', 'User', 'globalStorage'),
    path.join(xdgConfig, 'Code - Insiders', 'User', 'globalStorage'),
    path.join(xdgConfig, 'Cursor', 'User', 'globalStorage'),
    path.join(root, '.vscode-server', 'data', 'User', 'globalStorage'),
    path.join(macAppSupport, 'Code', 'User', 'globalStorage'),
    path.join(macAppSupport, 'Cursor', 'User', 'globalStorage'),
  ];

  const tokscaleConfigDirs = [...new Set([
    ...(!explicit && typeof env.TOKSCALE_CONFIG_DIR === 'string' && env.TOKSCALE_CONFIG_DIR.trim() ? [env.TOKSCALE_CONFIG_DIR.trim()] : []),
    path.join(xdgConfig, 'tokscale'),
    path.join(appData, 'tokscale'),
    path.join(root, '.config', 'tokscale'),
  ])];

  return {
    root,
    dshHome: pick('DSH_HOME', path.join(root, '.dsh')),
    codexHome: pick('CODEX_HOME', path.join(root, '.codex')),
    claudeDir: pick('CLAUDE_CONFIG_DIR', path.join(root, '.claude')),
    geminiHome: pick('GEMINI_CLI_HOME', path.join(root, '.gemini')),
    qwenHome: path.join(root, '.qwen'),
    agyRoot: path.join(root, '.gemini', 'antigravity'),
    opencodeDirs: [...new Set([
      path.join(xdgData, 'opencode'),
      path.join(appData, 'opencode'),
      path.join(root, '.local', 'share', 'opencode'),
    ])],
    editorConfigRoots: [...new Set(editorConfigRoots)],
    piSessionsDir: path.join(root, '.pi', 'agent', 'sessions'),
    ompSessionsDir: path.join(root, '.omp', 'agent', 'sessions'),
    copilotHome: pick('COPILOT_HOME', path.join(root, '.copilot')),
    factorySessionsDir: path.join(root, '.factory', 'sessions'),
    kimiCliSessionsDir: path.join(root, '.kimi', 'sessions'),
    kimiCodeSessionsDir: path.join(root, '.kimi-code', 'sessions'),
    openclawAgentRoots: [
      path.join(root, '.openclaw', 'agents'),
      path.join(root, '.clawdbot', 'agents'),
      path.join(root, '.moltbot', 'agents'),
      path.join(root, '.moldbot', 'agents'),
    ],
    kiloDirs: [...new Set([
      path.join(xdgData, 'kilo'),
      path.join(appData, 'kilo'),
      path.join(root, '.local', 'share', 'kilo'),
    ])],
    gooseDbPaths: [...new Set([
      ...(!explicit && typeof env.GOOSE_PATH_ROOT === 'string' && env.GOOSE_PATH_ROOT.trim()
        ? [path.join(env.GOOSE_PATH_ROOT.trim(), 'data', 'sessions', 'sessions.db')]
        : []),
      path.join(xdgData, 'goose', 'sessions', 'sessions.db'),
      path.join(xdgData, 'Block', 'goose', 'sessions', 'sessions.db'),
      path.join(appData, 'Block', 'goose', 'data', 'sessions', 'sessions.db'),
      path.join(macAppSupport, 'goose', 'sessions', 'sessions.db'),
      path.join(root, '.local', 'share', 'goose', 'sessions', 'sessions.db'),
    ])],
    tokscaleConfigDirs,
    ampThreadDirs: [...new Set([
      ...tokscaleConfigDirs.map(d => path.join(d, 'amp-cache', 'threads')),
      path.join(xdgData, 'amp', 'threads'),
      path.join(root, '.local', 'share', 'amp', 'threads'),
    ])],
    lmstudioLogDirs: [...new Set([
      ...(!explicit && typeof env.LM_STUDIO_HOME === 'string' && env.LM_STUDIO_HOME.trim()
        ? [path.join(env.LM_STUDIO_HOME.trim(), 'server-logs')]
        : []),
      path.join(root, '.lmstudio', 'server-logs'),
      path.join(root, '.cache', 'lm-studio', 'server-logs'),
    ])],
  };
}

export class NativeIndexer {
  constructor({ dir, home, env = process.env, log = console, useRustScanner = true } = {}) {
    this.dir = dir;
    this.home = home;
    this.env = env;
    this.log = log;
    this.useRustScanner = Boolean(useRustScanner);
    this.dbPath = path.join(dir, 'index-v1.sqlite');
    this._db = null;
  }

  _ensureDb() {
    if (this._db) return this._db;
    fsSync.mkdirSync(this.dir, { recursive: true });
    const db = new DatabaseSync(this.dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS file_cursors (
        file_path TEXT PRIMARY KEY,
        client TEXT NOT NULL,
        size INTEGER NOT NULL,
        mtime_ms REAL NOT NULL,
        byte_offset INTEGER NOT NULL DEFAULT 0,
        state_json TEXT
      );
      CREATE TABLE IF NOT EXISTS usage_hourly (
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
      CREATE INDEX IF NOT EXISTS idx_usage_date_client ON usage_hourly(date, client);
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT
      );
    `);
    const migrateClient = (metaKey, targetVer, clientName) => {
      const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(metaKey);
      if (row?.value !== targetVer) {
        db.prepare('DELETE FROM file_cursors WHERE client = ?').run(clientName);
        db.prepare('DELETE FROM usage_hourly WHERE client = ?').run(clientName);
        db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(metaKey, targetVer);
      }
    };
    migrateClient('codex_parser_version', '3', 'codex');
    migrateClient('antigravity_parser_version', '2', 'antigravity');
    migrateClient('opencode_parser_version', '2', 'opencode');
    this._db = db;
    this._stmtGetCursor = db.prepare('SELECT size, mtime_ms, byte_offset, state_json FROM file_cursors WHERE file_path = ?');
    this._stmtSetCursor = db.prepare(`
      INSERT INTO file_cursors (file_path, client, size, mtime_ms, byte_offset, state_json)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(file_path) DO UPDATE SET
        client = excluded.client,
        size = excluded.size,
        mtime_ms = excluded.mtime_ms,
        byte_offset = excluded.byte_offset,
        state_json = excluded.state_json
    `);
    this._stmtDeleteFile = db.prepare('DELETE FROM usage_hourly WHERE file_path = ?');
    this._stmtUpsertRow = db.prepare(`
      INSERT INTO usage_hourly (file_path, date, hour, client, model, workspace, session_id, input, output, cache_read, cache_write, reasoning, messages, cost)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(file_path, date, hour, client, model, workspace, session_id) DO UPDATE SET
        input = input + excluded.input,
        output = output + excluded.output,
        cache_read = cache_read + excluded.cache_read,
        cache_write = cache_write + excluded.cache_write,
        reasoning = reasoning + excluded.reasoning,
        messages = messages + excluded.messages,
        cost = cost + excluded.cost
    `);
    return db;
  }

  _withTx(fn) {
    const db = this._ensureDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      const res = fn(db);
      db.exec('COMMIT');
      return res;
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
  }

  _getCursor(filePath) {
    this._ensureDb();
    const row = this._stmtGetCursor.get(filePath);
    if (!row) return null;
    let state = null;
    if (row.state_json) {
      try { state = JSON.parse(row.state_json); } catch { state = null; }
    }
    return { size: row.size, mtimeMs: row.mtime_ms, byteOffset: row.byte_offset, state };
  }

  _commitFile(filePath, client, size, mtimeMs, byteOffset, stateObj, rows, { replace = false } = {}) {
    this._withTx(() => {
      if (replace) this._stmtDeleteFile.run(filePath);
      for (const r of rows) {
        this._stmtUpsertRow.run(
          filePath, r.date, r.hour, client, r.model, r.workspace || '', r.sessionId || '',
          r.input, r.output, r.cacheRead, r.cacheWrite, r.reasoning, r.messages, r.cost,
        );
      }
      this._stmtSetCursor.run(filePath, client, size, mtimeMs, byteOffset, stateObj ? JSON.stringify(stateObj) : null);
    });
  }

  async sync({ clients = [...NATIVE_HARNESSES], sinceDate = null, untilDate = null, fullHistory = false } = {}) {
    this._ensureDb();
    const roots = resolveRoots({ home: this.home, env: this.env });
    const sinceMs = (!fullHistory && sinceDate) ? Date.parse(`${sinceDate}T00:00:00`) : 0;
    const minMtimeMs = (sinceMs && !Number.isNaN(sinceMs)) ? sinceMs - 86400000 : 0;
    const wanted = [...new Set(clients.filter(c => NATIVE_HARNESSES.has(c)))];
    const stats = {};
    const errors = {};

    for (const c of wanted) {
      const t0 = Date.now();
      try {
        let count = 0;
        if (c === 'dsh') count = await this._syncDsh(roots);
        else if (c === 'codex') count = await this._syncCodex(roots, { sinceDate, untilDate, minMtimeMs, fullHistory });
        else if (c === 'antigravity') count = await this._syncAntigravity(roots, { sinceDate, minMtimeMs, fullHistory });
        else if (c === 'claude') count = await this._syncClaudeLike('claude', path.join(roots.claudeDir, 'projects'), { minMtimeMs, fullHistory });
        else if (c === 'gemini') count = await this._syncGeminiChats('gemini', path.join(roots.geminiHome, 'tmp'), { minMtimeMs, fullHistory });
        else if (c === 'qwen') {
          count += await this._syncGeminiChats('qwen', path.join(roots.qwenHome, 'tmp'), { minMtimeMs, fullHistory });
          count += await this._syncClaudeLike('qwen', path.join(roots.qwenHome, 'projects'), { minMtimeMs, fullHistory });
        } else if (c === 'opencode') count = await this._syncOpenCodeSchema('opencode', roots.opencodeDirs, /^opencode.*\.db$/i, { includeLegacyMessages: true, minMtimeMs, fullHistory });
        else if (c === 'kilo') count = await this._syncOpenCodeSchema('kilo', roots.kiloDirs, /^kilo.*\.db$/i, { includeLegacyMessages: false, minMtimeMs, fullHistory });
        else if (c === 'cline') count = await this._syncClineFamily('cline', 'saoudrizwan.claude-dev', roots, { extraTaskDirs: [path.join(roots.root, '.cline', 'data', 'sessions')], minMtimeMs, fullHistory });
        else if (c === 'roocode') count = await this._syncClineFamily('roocode', 'rooveterinaryinc.roo-cline', roots, { minMtimeMs, fullHistory });
        else if (c === 'kilocode') count = await this._syncClineFamily('kilocode', 'kilocode.kilo-code', roots, { minMtimeMs, fullHistory });
        else if (c === 'pi') count = await this._syncPiFormat('pi', roots.piSessionsDir, { minMtimeMs, fullHistory });
        else if (c === 'omp') count = await this._syncPiFormat('omp', roots.ompSessionsDir, { minMtimeMs, fullHistory });
        else if (c === 'copilot') count = await this._syncCopilot(roots, { minMtimeMs, fullHistory });
        else if (c === 'droid') count = await this._syncDroid(roots, { minMtimeMs, fullHistory });
        else if (c === 'kimi') count = await this._syncKimi(roots, { minMtimeMs, fullHistory });
        else if (c === 'openclaw') count = await this._syncOpenClaw(roots, { minMtimeMs, fullHistory });
        else if (c === 'goose') count = await this._syncGoose(roots);
        else if (c === 'cursor') count = await this._syncCursor(roots);
        else if (c === 'amp') count = await this._syncAmp(roots, { minMtimeMs, fullHistory });
        else if (c === 'lmstudio') count = await this._syncLmStudio(roots, { minMtimeMs, fullHistory });
        stats[c] = { filesUpdated: count, durationMs: Date.now() - t0 };
      } catch (e) {
        errors[c] = e?.message || String(e);
        this.log.warn?.(`native-indexer ${c} sync failed: ${errors[c]}`);
      }
    }
    return { stats, errors };
  }

  // --- 1. DeepSeek Harness (overview-cache.v3 shards + v1 fallback) ---------
  async _syncDsh(roots) {
    const ctxDir = path.join(roots.dshHome, 'storages', 'dsh-context');
    const v3Dir = path.join(ctxDir, 'overview-cache.v3');
    const v1File = path.join(ctxDir, 'overview-cache.v1.json');
    let files = [];
    try {
      const ents = await fs.readdir(v3Dir, { withFileTypes: true });
      for (const e of ents) {
        if (e.isFile() && /^shard-\d+\.json$/.test(e.name)) {
          const fp = path.join(v3Dir, e.name);
          const st = await fs.stat(fp);
          files.push({ path: fp, size: st.size, mtimeMs: st.mtimeMs, version: 3 });
        }
      }
    } catch { /* no v3 shards */ }

    if (files.length === 0) {
      try {
        const st = await fs.stat(v1File);
        files.push({ path: v1File, size: st.size, mtimeMs: st.mtimeMs, version: 1 });
      } catch { return 0; }
    }

    let updated = 0;
    for (const f of files) {
      const cur = this._getCursor(f.path);
      if (cur && cur.size === f.size && cur.mtimeMs === f.mtimeMs) continue;
      let raw;
      try { raw = JSON.parse(await fs.readFile(f.path, 'utf8')); } catch { continue; }
      const agg = new Map();
      const items = Array.isArray(raw?.sessions) ? raw.sessions : [];
      for (const item of items) {
        const mat = f.version === 3 ? item?.materialization : null;
        const facts = mat?.facts || item?.session || {};
        if (item?.session?.blank || mat?.values?.sessionListMetadata?.blank) continue;
        const sid = String(facts.id || '');
        const ws = normWorkspace(facts.cwd || '');
        const tl = f.version === 3 ? (mat?.values?.contextTimeline || {}) : (facts.timeline || {});
        const days = f.version === 3 ? (mat?.values?.contextActivity?.days || {}) : (facts.activity?.days || {});
        const totalReas = n(tl.generatedReasoning);
        const totalTokAll = Object.values(days).reduce((s, d) => s + n(d?.tokens), 0);

        for (const [day, dStat] of Object.entries(days)) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
          const reqs = Math.max(1, n(dStat?.requests));
          const dayTok = n(dStat?.tokens);
          const ratio = totalTokAll > 0 ? Math.min(1, dayTok / totalTokAll) : 0;
          const costObj = dStat?.cost;
          let addedModel = false;
          if (costObj && typeof costObj === 'object') {
            for (const models of Object.values(costObj)) {
              if (!models || typeof models !== 'object') continue;
              for (const [mName, tiers] of Object.entries(models)) {
                let inp = 0, out = 0, cr = 0, cw = 0;
                for (const bucket of Object.values(tiers || {})) {
                  inp += n(bucket?.uncached);
                  cr += n(bucket?.cacheRead);
                  cw += n(bucket?.cacheWrite);
                  out += n(bucket?.output);
                }
                const reas = Math.round(totalReas * ratio);
                if (inp + out + cr + cw + reas <= 0) continue;
                addedModel = true;
                const key = `${day}\0${mName}\0${ws}\0${sid}`;
                const prev = agg.get(key) || { date: day, hour: '12:00', model: mName, workspace: ws, sessionId: sid, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0 };
                prev.input += inp; prev.output += out; prev.cacheRead += cr; prev.cacheWrite += cw; prev.reasoning += reas;
                prev.messages += reqs;
                prev.cost += estimateModelCost(mName, { input: inp, output: out, cacheRead: cr, cacheWrite: cw, reasoning: reas });
                agg.set(key, prev);
              }
            }
          }
          if (!addedModel && dayTok > 0) {
            const mName = String(tl.model || 'dsh');
            const key = `${day}\0${mName}\0${ws}\0${sid}`;
            const prev = agg.get(key) || { date: day, hour: '12:00', model: mName, workspace: ws, sessionId: sid, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0 };
            prev.input += dayTok; prev.messages += reqs;
            agg.set(key, prev);
          }
        }
      }
      this._commitFile(f.path, 'dsh', f.size, f.mtimeMs, f.size, { version: f.version }, [...agg.values()], { replace: true });
      updated++;
    }
    return updated;
  }

  async _findLastTurnContextModelBefore(fh, startOffset) {
    if (!startOffset || startOffset <= 0) return '';
    const blockBytes = 262144;
    const maxBlocks = 4;
    const buf = Buffer.allocUnsafe(Math.min(blockBytes, startOffset));
    let end = startOffset;
    for (let i = 0; i < maxBlocks && end > 0; i++) {
      const begin = Math.max(0, end - blockBytes);
      const len = end - begin;
      const { bytesRead } = await fh.read(buf, 0, len, begin);
      if (bytesRead <= 0) break;
      const chunk = buf.subarray(0, bytesRead);
      const idx = chunk.lastIndexOf(NEEDLE_TURN_CONTEXT);
      if (idx >= 0) {
        const lineStart = chunk.lastIndexOf(0x0a, idx) + 1;
        const nlAfter = chunk.indexOf(0x0a, idx);
        const lineEnd = nlAfter >= 0 ? nlAfter : bytesRead;
        const line = chunk.subarray(lineStart, lineEnd).toString('utf8').trim();
        try {
          const obj = JSON.parse(line);
          if (obj?.type === 'turn_context') {
            const m = obj?.payload?.model || obj?.payload?.model_name;
            if (typeof m === 'string' && m.trim()) return m.trim();
          }
        } catch {
          const m = pickStr(line, 'model') || pickStr(line, 'model_name');
          if (m && m.trim()) return m.trim();
        }
      }
      end = begin > 0 ? Math.min(end - 1, begin + 64) : 0;
    }
    return '';
  }

  // --- 2. OpenAI Codex (persistent byte-offset delta scanner) ---------------
  async _syncCodex(roots, { sinceDate, minMtimeMs, fullHistory }) {
    const sessRoot = path.join(roots.codexHome, 'sessions');
    const files = await walkFiles(sessRoot, name => name.endsWith('.jsonl'), {
      maxFiles: fullHistory ? 0 : 120,
      minMtimeMs,
      maxDepth: 5,
    });
    const sinceMs = (!fullHistory && sinceDate) ? Date.parse(`${sinceDate}T00:00:00`) : 0;
    const dirtyEntries = [];
    for (const f of files) {
      const cur = this._getCursor(f.path);
      const needsEarlier = Boolean(
        cur && !cur.state?.fullScanned && (
          fullHistory || !sinceMs || (cur.state?.scannedSinceMs ?? Infinity) > sinceMs
        ),
      );
      if (cur && cur.size === f.size && cur.mtimeMs === f.mtimeMs && !needsEarlier) continue;
      const canResume = Boolean(cur && f.size >= cur.byteOffset && cur.byteOffset > 0 && !needsEarlier);
      const baseName = path.basename(f.path, '.jsonl');
      const fm = baseName.match(ROLLOUT_RE);
      const fallbackDate = fm ? `${fm[1]}-${fm[2]}-${fm[3]}` : (localDateHour(f.mtimeMs)?.date || '');
      const fullScannedInit = Boolean(fullHistory || !sinceMs || f.size <= SEEK_THRESHOLD_BYTES);
      const stState = canResume && cur.state ? { ...cur.state } : {
        sessionId: fm ? fm[6] : baseName,
        cwd: '',
        model: 'codex',
        prevTotal: null,
        forked: /_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(baseName),
        fullScanned: fullScannedInit,
        scannedSinceMs: fullScannedInit ? 0 : sinceMs,
      };
      dirtyEntries.push({ f, cur, canResume, fallbackDate, stState });
    }
    if (!dirtyEntries.length) return 0;

    // Fast path: optional multi-threaded Rust scanner binary (transparent fallback to pure JS)
    const fastBin = this.useRustScanner ? resolveFastScanBin() : null;
    if (fastBin) {
      try {
        const jobs = dirtyEntries.map(e => ({
          filePath: e.f.path,
          size: e.f.size,
          mtimeMs: Math.round(e.f.mtimeMs),
          byteOffset: e.canResume ? e.cur.byteOffset : 0,
          canResume: e.canResume,
          sinceMs: (!fullHistory && sinceMs) ? Math.round(sinceMs) : 0,
          fullHistory: Boolean(fullHistory),
          state: e.stState,
        }));
        const results = await runRustCodexScanner(fastBin, jobs);
        const byPath = new Map(results.map(r => [r.filePath, r]));
        if (dirtyEntries.every(e => byPath.has(e.f.path))) {
          for (const e of dirtyEntries) {
            const res = byPath.get(e.f.path);
            const outState = res.state || e.stState;
            const agg = new Map();
            for (const b of (Array.isArray(res.buckets) ? res.buckets : [])) {
              const dh = localDateHour(b.tsMs) || (e.fallbackDate ? { date: e.fallbackDate, hour: '00:00' } : null);
              if (!dh) continue;
              const activeModel = b.model || outState.model || 'codex';
              const key = `${dh.date}\0${dh.hour}\0${activeModel}`;
              const row = agg.get(key) || {
                date: dh.date, hour: dh.hour, model: activeModel, workspace: outState.cwd || '', sessionId: outState.sessionId || '',
                input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0,
              };
              const inp = n(b.input), out = n(b.output), cr = n(b.cacheRead), cw = n(b.cacheWrite), reas = n(b.reasoning);
              row.input += inp; row.output += out; row.cacheRead += cr; row.cacheWrite += cw; row.reasoning += reas;
              row.messages += n(b.messages);
              row.cost += estimateModelCost(activeModel, { input: inp, output: out, cacheRead: cr, cacheWrite: cw, reasoning: reas });
              agg.set(key, row);
            }
            this._commitFile(e.f.path, 'codex', e.f.size, e.f.mtimeMs, n(res.nextOffset), outState, [...agg.values()], { replace: !e.canResume });
          }
          return dirtyEntries.length;
        }
      } catch (err) {
        this.log.warn?.(`dsh-fast-scan failed, falling back to pure JS: ${err?.message || err}`);
      }
    }

    let updated = 0;
    for (const { f, cur, canResume, fallbackDate, stState } of dirtyEntries) {

      const fh = await fs.open(f.path, 'r');
      let nextOffset = canResume ? cur.byteOffset : 0;
      const agg = new Map();
      try {
        if (!canResume && !stState.cwd) {
          const hLen = Math.min(131072, f.size);
          if (hLen > 0) {
            const hBuf = Buffer.allocUnsafe(hLen);
            const { bytesRead } = await fh.read(hBuf, 0, hLen, 0);
            const headLines = hBuf.subarray(0, bytesRead).toString('utf8').split(/\r?\n/);
            const firstLine = headLines[0] || '';
            try {
              const meta = JSON.parse(firstLine)?.payload || {};
              if (meta.id) stState.sessionId = String(meta.id);
              if (meta.cwd) stState.cwd = normWorkspace(String(meta.cwd));
              if (meta.model) stState.model = String(meta.model);
              if (meta.forked_from_id) stState.forked = true;
            } catch {
              const idM = firstLine.match(/"id"\s*:\s*"([0-9a-f-]{36})"/i);
              if (idM) stState.sessionId = idM[1];
              const cwd = pickStr(firstLine, 'cwd');
              if (cwd) stState.cwd = normWorkspace(cwd);
              if (firstLine.includes('"forked_from_id"')) stState.forked = true;
            }
            if (stState.model === 'codex') {
              for (let i = 1; i < headLines.length; i++) {
                const hl = headLines[i];
                if (!hl || !hl.includes('"turn_context"')) continue;
                try {
                  const tc = JSON.parse(hl);
                  const m = tc?.payload?.model || tc?.payload?.model_name;
                  if (typeof m === 'string' && m.trim()) { stState.model = m.trim(); break; }
                } catch {
                  const m = pickStr(hl, 'model') || pickStr(hl, 'model_name');
                  if (m && m.trim()) { stState.model = m.trim(); break; }
                }
              }
            }
          }
        }

        const startOffset = canResume
          ? cur.byteOffset
          : (sinceMs && !fullHistory ? await seekJsonlTimestampOffset(fh, f.size, sinceMs, CODEX_TS_RE) : 0);
        if (startOffset === 0) {
          stState.fullScanned = true;
          stState.scannedSinceMs = 0;
        } else if (!canResume) {
          stState.fullScanned = false;
          stState.scannedSinceMs = sinceMs || 0;
          const prevModel = await this._findLastTurnContextModelBefore(fh, startOffset);
          if (prevModel) stState.model = prevModel;
        }

        nextOffset = await streamFilteredJsonl(fh, f.size, startOffset, {
          needles: [NEEDLE_TOKEN_COUNT, NEEDLE_TURN_CONTEXT],
          maxLineBytes: 65536,
          skipPartialFirst: !canResume && startOffset > 0,
          onLine(rawLine) {
            const line = rawLine.trim();
            if (!line) return true;
            let obj;
            try { obj = JSON.parse(line); } catch { return true; }
            if (obj?.type === 'turn_context') {
              const m = obj?.payload?.model || obj?.payload?.model_name;
              if (typeof m === 'string' && m) stState.model = m;
              return true;
            }
            if (obj?.payload?.type !== 'token_count') return true;
            const info = obj?.payload?.info;
            if (!info || typeof info !== 'object') return true;

            let delta = null;
            if (info.total_token_usage && typeof info.total_token_usage === 'object') {
              const curTotal = normalizeCodexUsage(info.total_token_usage);
              if (stState.prevTotal) {
                if (sameUsage(curTotal, stState.prevTotal)) return true;
                if (curTotal.totalTokens > stState.prevTotal.totalTokens) {
                  const input = Math.max(0, curTotal.input - stState.prevTotal.input);
                  const output = Math.max(0, curTotal.output - stState.prevTotal.output);
                  const cacheRead = Math.max(0, curTotal.cacheRead - stState.prevTotal.cacheRead);
                  const cacheWrite = Math.max(0, curTotal.cacheWrite - stState.prevTotal.cacheWrite);
                  const reasoning = Math.max(0, curTotal.reasoning - stState.prevTotal.reasoning);
                  delta = { input, output, cacheRead, cacheWrite, reasoning, totalTokens: input + output + cacheRead + cacheWrite + reasoning };
                } else if (info.last_token_usage && typeof info.last_token_usage === 'object') {
                  delta = normalizeCodexUsage(info.last_token_usage);
                } else if (curTotal.totalTokens < stState.prevTotal.totalTokens && !stState.forked) {
                  delta = curTotal;
                } else {
                  stState.prevTotal = curTotal;
                  return true;
                }
              } else {
                if (info.last_token_usage && typeof info.last_token_usage === 'object') {
                  const lastNorm = normalizeCodexUsage(info.last_token_usage);
                  stState.prevTotal = curTotal;
                  if (lastNorm.totalTokens <= 0) return true;
                  delta = lastNorm;
                } else if (startOffset === 0 && !stState.forked) {
                  delta = curTotal;
                  stState.prevTotal = curTotal;
                } else {
                  stState.prevTotal = curTotal;
                  return true;
                }
              }
              stState.prevTotal = curTotal;
            } else if (info.last_token_usage && typeof info.last_token_usage === 'object') {
              delta = normalizeCodexUsage(info.last_token_usage);
            }
            if (!delta || delta.totalTokens <= 0) return true;

            const evMs = parseTsMs(obj.timestamp) || f.mtimeMs;
            const dh = localDateHour(evMs) || (fallbackDate ? { date: fallbackDate, hour: '00:00' } : null);
            if (!dh) return true;

            const activeModel = stState.model || 'codex';
            const key = `${dh.date}\0${dh.hour}\0${activeModel}`;
            const row = agg.get(key) || {
              date: dh.date, hour: dh.hour, model: activeModel, workspace: stState.cwd, sessionId: stState.sessionId,
              input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0,
            };
            row.input += delta.input; row.output += delta.output; row.cacheRead += delta.cacheRead;
            row.cacheWrite += delta.cacheWrite; row.reasoning += delta.reasoning;
            row.messages += 1;
            row.cost += estimateModelCost(activeModel, delta);
            agg.set(key, row);
            return true;
          },
        });
      } finally {
        await fh.close();
      }
      this._commitFile(f.path, 'codex', f.size, f.mtimeMs, nextOffset, stState, [...agg.values()], { replace: !canResume });
      updated++;
    }
    return updated;
  }

  // --- 3. Antigravity (conversation_summaries.db + transcript.jsonl) --------
  async _syncAntigravity(roots, { sinceDate, minMtimeMs, fullHistory }) {
    const dbPath = path.join(roots.agyRoot, 'conversation_summaries.db');
    if (!fsSync.existsSync(dbPath)) return 0;
    const convs = [];
    let db = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const rows = db.prepare('SELECT conversation_id, last_modified_time, workspace_uris FROM conversation_summaries').all();
      for (const r of rows) {
        const cid = String(r?.conversation_id || '');
        if (!cid) continue;
        const mMs = parseTsMs(r.last_modified_time);
        if (minMtimeMs > 0 && mMs > 0 && mMs < minMtimeMs) continue;
        let ws = '';
        if (typeof r.workspace_uris === 'string' && r.workspace_uris.trim()) {
          try {
            const uris = JSON.parse(r.workspace_uris);
            if (Array.isArray(uris)) ws = normWorkspace(uris.map(decodeFileUri).find(Boolean) || '');
          } catch { /* ignore */ }
        }
        convs.push({ cid, ws, mMs });
      }
    } catch { return 0; }
    finally { try { db?.close(); } catch { /* ignore */ } }

    convs.sort((a, b) => b.mMs - a.mMs);
    const slice = fullHistory ? convs : convs.slice(0, 60);
    const sinceMs = (!fullHistory && sinceDate) ? Date.parse(`${sinceDate}T00:00:00`) : 0;
    let updated = 0;

    for (const c of slice) {
      const logFile = path.join(roots.agyRoot, 'brain', c.cid, '.system_generated', 'logs', 'transcript.jsonl');
      let st;
      try { st = await fs.stat(logFile); } catch { continue; }
      const cur = this._getCursor(logFile);
      const needsEarlier = Boolean(
        cur && !cur.state?.fullScanned && (
          fullHistory || !sinceMs || (cur.state?.scannedSinceMs ?? Infinity) > sinceMs
        ),
      );
      if (cur && cur.size === st.size && cur.mtimeMs === st.mtimeMs && !needsEarlier) continue;

      const canResume = Boolean(cur && st.size >= cur.byteOffset && cur.byteOffset > 0 && !needsEarlier);
      const agg = new Map();
      const handleObj = obj => {
        if (!obj || obj.type !== 'PLANNER_RESPONSE') return true;
        const evMs = parseTsMs(obj.created_at);
        const inp = n(obj.input_tokens), cr = n(obj.cache_read_tokens), out = n(obj.output_tokens);
        if (evMs <= 0 || inp + cr + out <= 0) return true;
        const dh = localDateHour(evMs);
        if (!dh) return true;
        const model = canonAgyModel(obj.model) || String(obj.model || 'antigravity');
        const key = `${dh.date}\0${dh.hour}\0${model}`;
        const row = agg.get(key) || {
          date: dh.date, hour: dh.hour, model, workspace: c.ws, sessionId: c.cid,
          input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0,
        };
        row.input += inp; row.output += out; row.cacheRead += cr;
        row.messages += 1;
        row.cost += estimateModelCost(model, { input: inp, output: out, cacheRead: cr });
        agg.set(key, row);
        return true;
      };

      const fh = await fs.open(logFile, 'r');
      let nextOffset = canResume ? cur.byteOffset : 0;
      let fullScanned = canResume ? Boolean(cur.state?.fullScanned) : Boolean(fullHistory || !sinceMs || st.size <= SEEK_THRESHOLD_BYTES);
      try {
        const startOffset = canResume
          ? cur.byteOffset
          : (sinceMs && !fullHistory ? await seekJsonlTimestampOffset(fh, st.size, sinceMs, AGY_TS_RE) : 0);
        if (startOffset === 0) fullScanned = true;
        nextOffset = await streamFilteredJsonl(fh, st.size, startOffset, {
          needles: [NEEDLE_PLANNER],
          maxLineBytes: 65536,
          skipPartialFirst: !canResume && startOffset > 0,
          onLine(rawLine) {
            try { return handleObj(JSON.parse(rawLine)); } catch { return true; }
          },
          onOversizedLine(headStr, tailStr) {
            const combo = `${headStr}\n${tailStr}`;
            const type = pickStr(headStr, 'type') || pickStr(tailStr, 'type');
            if (type !== 'PLANNER_RESPONSE') return true;
            return handleObj({
              type,
              created_at: pickStr(combo, 'created_at'),
              model: pickStr(combo, 'model'),
              input_tokens: pickNum(combo, 'input_tokens'),
              cache_read_tokens: pickNum(combo, 'cache_read_tokens'),
              output_tokens: pickNum(combo, 'output_tokens'),
            });
          },
        });
      } finally {
        await fh.close();
      }
      this._commitFile(logFile, 'antigravity', st.size, st.mtimeMs, nextOffset, {
        fullScanned,
        scannedSinceMs: fullScanned ? 0 : (sinceMs || 0),
      }, [...agg.values()], { replace: !canResume });
      updated++;
    }
    return updated;
  }

  // --- 4. Claude Code (and Qwen JSONL projects) -----------------------------
  async _syncClaudeLike(clientName, projectsDir, { minMtimeMs, fullHistory }) {
    const files = await walkFiles(projectsDir, name => name.endsWith('.jsonl'), {
      maxFiles: fullHistory ? 0 : 250,
      minMtimeMs,
      maxDepth: 5,
    });
    let updated = 0;

    for (const f of files) {
      const cur = this._getCursor(f.path);
      if (cur && cur.size === f.size && cur.mtimeMs === f.mtimeMs) continue;
      const canResume = Boolean(cur && f.size >= cur.byteOffset && cur.byteOffset > 0);
      const seenList = canResume && Array.isArray(cur.state?.seen) ? cur.state.seen : [];
      const seenMap = new Map(seenList);
      const fallbackSid = path.basename(f.path, '.jsonl');
      const agg = new Map();

      const ingestClaudeRecord = obj => {
        const msg = obj?.message;
        const usage = msg?.usage || obj?.usage;
        if (!usage || typeof usage !== 'object') return true;
        const inp = n(usage.input_tokens);
        const out = n(usage.output_tokens);
        const cr = n(usage.cache_read_input_tokens);
        const cw = n(usage.cache_creation_input_tokens);
        const reas = n(usage.output_tokens_details?.thinking_tokens);
        const tot = inp + out + cr + cw + reas;
        if (tot <= 0) return true;

        const dedupId = String(msg?.id || obj?.requestId || '');
        let dInp = inp, dOut = out, dCr = cr, dCw = cw, dReas = reas, isNewMsg = true;
        if (dedupId) {
          const prev = seenMap.get(dedupId);
          if (prev) {
            isNewMsg = false;
            dInp = Math.max(0, inp - prev[0]);
            dOut = Math.max(0, out - prev[1]);
            dCr = Math.max(0, cr - prev[2]);
            dCw = Math.max(0, cw - prev[3]);
            dReas = Math.max(0, reas - prev[4]);
            if (dInp + dOut + dCr + dCw + dReas <= 0) return true;
            seenMap.set(dedupId, [Math.max(inp, prev[0]), Math.max(out, prev[1]), Math.max(cr, prev[2]), Math.max(cw, prev[3]), Math.max(reas, prev[4])]);
          } else {
            seenMap.set(dedupId, [inp, out, cr, cw, reas]);
            if (seenMap.size > MAX_CLAUDE_SEEN_IDS) seenMap.delete(seenMap.keys().next().value);
          }
        }

        const evMs = parseTsMs(obj.timestamp) || f.mtimeMs;
        const dh = localDateHour(evMs);
        if (!dh) return true;
        const model = String(msg?.model || obj?.model || clientName);
        const ws = normWorkspace(obj?.cwd || '');
        const sid = String(obj?.sessionId || fallbackSid);
        const key = `${dh.date}\0${dh.hour}\0${model}\0${ws}\0${sid}`;
        const row = agg.get(key) || {
          date: dh.date, hour: dh.hour, model, workspace: ws, sessionId: sid,
          input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0,
        };
        row.input += dInp; row.output += dOut; row.cacheRead += dCr; row.cacheWrite += dCw; row.reasoning += dReas;
        if (isNewMsg) row.messages += 1;
        row.cost += estimateModelCost(model, { input: dInp, output: dOut, cacheRead: dCr, cacheWrite: dCw, reasoning: dReas });
        agg.set(key, row);
        return true;
      };

      const fh = await fs.open(f.path, 'r');
      let nextOffset = canResume ? cur.byteOffset : 0;
      try {
        nextOffset = await streamFilteredJsonl(fh, f.size, nextOffset, {
          needles: [NEEDLE_USAGE],
          maxLineBytes: 131072,
          onLine(rawLine) {
            let obj;
            try { obj = JSON.parse(rawLine); } catch { return true; }
            return ingestClaudeRecord(obj);
          },
          onOversizedLine(headStr, tailStr) {
            const combo = `${headStr}\n${tailStr}`;
            const inp = pickNum(combo, 'input_tokens');
            const out = pickNum(combo, 'output_tokens');
            const cr = pickNum(combo, 'cache_read_input_tokens');
            const cw = pickNum(combo, 'cache_creation_input_tokens');
            const reas = pickNum(combo, 'thinking_tokens');
            if (inp + out + cr + cw + reas <= 0) return true;
            return ingestClaudeRecord({
              timestamp: pickStr(combo, 'timestamp'),
              cwd: pickStr(headStr, 'cwd') || pickStr(tailStr, 'cwd'),
              sessionId: pickStr(headStr, 'sessionId') || pickStr(tailStr, 'sessionId'),
              requestId: pickStr(combo, 'requestId'),
              message: {
                id: pickStr(headStr, 'id') || pickStr(tailStr, 'id'),
                model: pickStr(combo, 'model'),
                usage: {
                  input_tokens: inp,
                  output_tokens: out,
                  cache_read_input_tokens: cr,
                  cache_creation_input_tokens: cw,
                  output_tokens_details: { thinking_tokens: reas },
                },
              },
            });
          },
        });
      } finally {
        await fh.close();
      }
      this._commitFile(f.path, clientName, f.size, f.mtimeMs, nextOffset, { seen: [...seenMap.entries()].slice(-MAX_CLAUDE_SEEN_IDS) }, [...agg.values()], { replace: !canResume });
      updated++;
    }
    return updated;
  }

  // --- 5 & 6. Gemini CLI / Qwen chat JSON files -----------------------------
  async _syncGeminiChats(clientName, tmpDir, { minMtimeMs, fullHistory }) {
    const files = await walkFiles(tmpDir, (name, full) => name.endsWith('.json') && full.includes(`${path.sep}chats${path.sep}`), {
      maxFiles: fullHistory ? 0 : 200,
      minMtimeMs,
      maxDepth: 5,
    });
    let updated = 0;

    for (const f of files) {
      const cur = this._getCursor(f.path);
      if (cur && cur.size === f.size && cur.mtimeMs === f.mtimeMs) continue;
      let raw;
      try { raw = JSON.parse(await fs.readFile(f.path, 'utf8')); } catch { continue; }
      const msgs = Array.isArray(raw?.messages) ? raw.messages : (Array.isArray(raw) ? raw : []);
      const sid = String(raw?.sessionId || path.basename(f.path, '.json'));
      const ws = normWorkspace(raw?.cwd || raw?.projectRoot || '');
      const agg = new Map();

      for (const m of msgs) {
        const tk = m?.tokens;
        if (!tk || typeof tk !== 'object') continue;
        const inp = n(tk.input ?? tk.input_tokens);
        const out = n(tk.output ?? tk.output_tokens);
        const cr = n(tk.cached ?? tk.cacheRead ?? tk.cache_read_input_tokens);
        const cw = n(tk.cacheWrite ?? tk.cache_creation_input_tokens);
        const reas = n(tk.thoughts ?? tk.reasoning ?? tk.reasoning_tokens);
        if (inp + out + cr + cw + reas <= 0) continue;
        const evMs = parseTsMs(m.timestamp ?? m.createdAt ?? raw?.lastUpdated ?? raw?.startTime) || f.mtimeMs;
        const dh = localDateHour(evMs);
        if (!dh) continue;
        const model = String(m.model || raw?.model || clientName);
        const key = `${dh.date}\0${dh.hour}\0${model}`;
        const row = agg.get(key) || {
          date: dh.date, hour: dh.hour, model, workspace: ws, sessionId: sid,
          input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0,
        };
        row.input += inp; row.output += out; row.cacheRead += cr; row.cacheWrite += cw; row.reasoning += reas;
        row.messages += 1;
        row.cost += estimateModelCost(model, { input: inp, output: out, cacheRead: cr, cacheWrite: cw, reasoning: reas });
        agg.set(key, row);
      }
      this._commitFile(f.path, clientName, f.size, f.mtimeMs, f.size, null, [...agg.values()], { replace: true });
      updated++;
    }
    return updated;
  }

  // --- 7 & 17. OpenCode / Kilo CLI (SQLite + legacy storage/message/*.json) -
  async _syncOpenCodeSchema(clientName, dirs, dbRegex, { includeLegacyMessages = false, minMtimeMs, fullHistory } = {}) {
    let updated = 0;
    const seenDbs = new Set();

    for (const dir of dirs) {
      let ents;
      try { ents = await fs.readdir(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of ents) {
        if (!e.isFile() || !dbRegex.test(e.name)) continue;
        const dbPath = path.join(dir, e.name);
        if (seenDbs.has(dbPath)) continue;
        seenDbs.add(dbPath);
        let st;
        try { st = await fs.stat(dbPath); } catch { continue; }
        let walMtime = 0;
        try { walMtime = (await fs.stat(`${dbPath}-wal`)).mtimeMs; } catch { /* none */ }
        const effMtime = Math.max(st.mtimeMs, walMtime);
        const cur = this._getCursor(dbPath);
        const needsEarlier = Boolean(
          cur && !cur.state?.fullScanned && (
            fullHistory || !minMtimeMs || (cur.state?.scannedSinceMs ?? Infinity) > minMtimeMs
          ),
        );
        if (cur && cur.size === st.size && cur.mtimeMs === effMtime && !needsEarlier) continue;

        const agg = new Map();
        let db = null;
        let fullScanned = Boolean(fullHistory || !minMtimeMs);
        try {
          db = new DatabaseSync(dbPath, { readOnly: true });
          const msgCols = new Set(db.prepare('PRAGMA table_info(message)').all().map(c => c.name));
          if (!msgCols.size) continue;
          const hasDataCol = msgCols.has('data');
          const hasSessId = msgCols.has('session_id');
          const hasTimeCreated = msgCols.has('time_created');
          if (!hasTimeCreated) fullScanned = true;
          const sessMap = new Map();
          try {
            const sCols = new Set(db.prepare('PRAGMA table_info(session)').all().map(c => c.name));
            if (sCols.has('id')) {
              const sRows = db.prepare(`SELECT id${sCols.has('directory') ? ', directory' : ''}${sCols.has('cwd') ? ', cwd' : ''} FROM session`).all();
              for (const sr of sRows) sessMap.set(String(sr.id), normWorkspace(sr.directory || sr.cwd || ''));
            }
          } catch { /* optional session table */ }

          const addParsed = (tk, modelRaw, tsVal, costVal, sidRaw, cwdRaw) => {
            if (!tk || typeof tk !== 'object') return;
            const inp = n(tk.input);
            const out = n(tk.output);
            const reas = n(tk.reasoning);
            const cr = n(tk.cache?.read ?? tk.cacheRead);
            const cw = n(tk.cache?.write ?? tk.cacheWrite);
            if (inp + out + cr + cw + reas <= 0) return;
            const evMs = parseTsMs(tsVal) || effMtime;
            const dh = localDateHour(evMs);
            if (!dh) return;
            const model = String(modelRaw || clientName);
            const sid = String(sidRaw || '');
            const ws = sessMap.get(sid) || normWorkspace(cwdRaw || '');
            const key = `${dh.date}\0${dh.hour}\0${model}\0${ws}\0${sid}`;
            const row = agg.get(key) || {
              date: dh.date, hour: dh.hour, model, workspace: ws, sessionId: sid,
              input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0,
            };
            row.input += inp; row.output += out; row.cacheRead += cr; row.cacheWrite += cw; row.reasoning += reas;
            row.messages += 1;
            row.cost += nf(costVal) || estimateModelCost(model, { input: inp, output: out, cacheRead: cr, cacheWrite: cw, reasoning: reas });
            agg.set(key, row);
          };

          if (hasDataCol) {
            let usedPushdown = false;
            try {
              const timeFilter = !fullScanned
                ? 'AND (time_created >= ? OR (time_created < 100000000000 AND time_created >= ?))'
                : '';
              const sql = `
                SELECT
                  ${hasSessId ? 'session_id' : 'NULL AS session_id'},
                  ${hasTimeCreated ? 'time_created' : 'NULL AS time_created'},
                  json_extract(data, '$.tokens') AS tk_json,
                  json_extract(data, '$.modelID') AS model_id,
                  json_extract(data, '$.model') AS model,
                  json_extract(data, '$.time.created') AS t_created,
                  json_extract(data, '$.time.completed') AS t_completed,
                  json_extract(data, '$.cost') AS cost,
                  json_extract(data, '$.path.cwd') AS cwd,
                  json_extract(data, '$.sessionID') AS d_sid
                FROM message
                WHERE json_extract(data, '$.tokens') IS NOT NULL
                ${timeFilter}
              `;
              const params = !fullScanned ? [minMtimeMs, Math.floor(minMtimeMs / 1000)] : [];
              const rows = db.prepare(sql).all(...params);
              usedPushdown = true;
              for (const r of rows) {
                let tk;
                try { tk = typeof r.tk_json === 'string' ? JSON.parse(r.tk_json) : null; } catch { continue; }
                addParsed(tk, r.model_id || r.model, r.t_created ?? r.t_completed ?? r.time_created, r.cost, r.session_id || r.d_sid, r.cwd);
              }
            } catch {
              usedPushdown = false;
            }
            if (!usedPushdown) {
              const rows = db.prepare(`SELECT data${hasSessId ? ', session_id' : ''}${hasTimeCreated ? ', time_created' : ''} FROM message`).all();
              for (const r of rows) {
                let d;
                try { d = JSON.parse(r.data); } catch { continue; }
                addParsed(d?.tokens, d?.modelID || d?.model, d?.time?.created ?? d?.time?.completed ?? r.time_created, d?.cost, r.session_id || d?.sessionID, d?.path?.cwd);
              }
              fullScanned = true;
            }
          }
        } catch { continue; }
        finally { try { db?.close(); } catch { /* ignore */ } }

        this._commitFile(dbPath, clientName, st.size, effMtime, st.size, {
          fullScanned,
          scannedSinceMs: fullScanned ? 0 : (minMtimeMs || 0),
        }, [...agg.values()], { replace: true });
        updated++;
      }

      if (!includeLegacyMessages) continue;
      // Legacy OpenCode JSON message directory
      const msgDir = path.join(dir, 'storage', 'message');
      const legacyFiles = await walkFiles(msgDir, name => name.endsWith('.json'), {
        maxFiles: fullHistory ? 0 : 400,
        minMtimeMs,
        maxDepth: 4,
      });
      for (const f of legacyFiles) {
        const cur = this._getCursor(f.path);
        if (cur && cur.size === f.size && cur.mtimeMs === f.mtimeMs) continue;
        let d;
        try { d = JSON.parse(await fs.readFile(f.path, 'utf8')); } catch { continue; }
        const tk = d?.tokens;
        if (!tk || typeof tk !== 'object') continue;
        const inp = n(tk.input), out = n(tk.output), reas = n(tk.reasoning);
        const cr = n(tk.cache?.read ?? tk.cacheRead), cw = n(tk.cache?.write ?? tk.cacheWrite);
        if (inp + out + cr + cw + reas <= 0) continue;
        const evMs = parseTsMs(d?.time?.created ?? d?.time?.completed) || f.mtimeMs;
        const dh = localDateHour(evMs);
        if (!dh) continue;
        const model = String(d.modelID || d.model || clientName);
        const ws = normWorkspace(d?.path?.cwd || '');
        const sid = String(d.sessionID || '');
        const cost = nf(d.cost) || estimateModelCost(model, { input: inp, output: out, cacheRead: cr, cacheWrite: cw, reasoning: reas });
        this._commitFile(f.path, clientName, f.size, f.mtimeMs, f.size, null, [{
          date: dh.date, hour: dh.hour, model, workspace: ws, sessionId: sid,
          input: inp, output: out, cacheRead: cr, cacheWrite: cw, reasoning: reas, messages: 1, cost,
        }], { replace: true });
        updated++;
      }
    }
    return updated;
  }

  // --- 8, 9 & 10. Cline / Roo Code / Kilo Code (VS Code globalStorage) -----
  async _syncClineFamily(clientName, extId, roots, { extraTaskDirs = [], minMtimeMs, fullHistory } = {}) {
    const taskRoots = [
      ...roots.editorConfigRoots.map(r => path.join(r, extId, 'tasks')),
      ...extraTaskDirs,
    ];
    let updated = 0;

    for (const tr of taskRoots) {
      let ents;
      try { ents = await fs.readdir(tr, { withFileTypes: true }); } catch { continue; }
      const taskDirs = [];
      for (const e of ents) {
        if (!e.isDirectory()) continue;
        const uiFile = path.join(tr, e.name, 'ui_messages.json');
        try {
          const st = await fs.stat(uiFile);
          if (minMtimeMs > 0 && st.mtimeMs < minMtimeMs) continue;
          taskDirs.push({ id: e.name, dir: path.join(tr, e.name), uiFile, size: st.size, mtimeMs: st.mtimeMs });
        } catch { /* no ui_messages.json */ }
      }
      taskDirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const slice = fullHistory ? taskDirs : taskDirs.slice(0, 150);

      for (const td of slice) {
        const cur = this._getCursor(td.uiFile);
        if (cur && cur.size === td.size && cur.mtimeMs === td.mtimeMs) continue;
        let msgs;
        try { msgs = JSON.parse(await fs.readFile(td.uiFile, 'utf8')); } catch { continue; }
        if (!Array.isArray(msgs)) continue;

        let defaultModel = clientName;
        let ws = '';
        try {
          const meta = JSON.parse(await fs.readFile(path.join(td.dir, 'task_metadata.json'), 'utf8'));
          if (meta?.model_usage?.[0]?.model_id) defaultModel = String(meta.model_usage[0].model_id);
          if (meta?.cwd) ws = normWorkspace(String(meta.cwd));
        } catch { /* optional metadata */ }

        const agg = new Map();
        for (const m of msgs) {
          if (m?.type !== 'say' || m?.say !== 'api_req_started' || typeof m?.text !== 'string') continue;
          let info;
          try { info = JSON.parse(m.text); } catch { continue; }
          const inp = n(info.tokensIn);
          const out = n(info.tokensOut);
          const cr = n(info.cacheReads);
          const cw = n(info.cacheWrites);
          if (inp + out + cr + cw <= 0) continue;
          const evMs = parseTsMs(m.ts ?? info.ts) || td.mtimeMs;
          const dh = localDateHour(evMs);
          if (!dh) continue;
          const model = String(info.model || defaultModel);
          const key = `${dh.date}\0${dh.hour}\0${model}`;
          const row = agg.get(key) || {
            date: dh.date, hour: dh.hour, model, workspace: ws, sessionId: td.id,
            input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0,
          };
          row.input += inp; row.output += out; row.cacheRead += cr; row.cacheWrite += cw;
          row.messages += 1;
          row.cost += nf(info.cost) || estimateModelCost(model, { input: inp, output: out, cacheRead: cr, cacheWrite: cw });
          agg.set(key, row);
        }
        this._commitFile(td.uiFile, clientName, td.size, td.mtimeMs, td.size, null, [...agg.values()], { replace: true });
        updated++;
      }
    }
    return updated;
  }

  // --- 11 & 12. Pi / Oh My Pi (incremental JSONL) ---------------------------
  async _syncPiFormat(clientName, sessionsDir, { minMtimeMs, fullHistory } = {}) {
    const files = await walkFiles(sessionsDir, name => name.endsWith('.jsonl'), {
      maxFiles: fullHistory ? 0 : 250,
      minMtimeMs,
      maxDepth: 6,
    });
    let updated = 0;

    for (const f of files) {
      const cur = this._getCursor(f.path);
      if (cur && cur.size === f.size && cur.mtimeMs === f.mtimeMs) continue;
      const canResume = Boolean(cur && f.size >= cur.byteOffset && cur.byteOffset > 0);
      const stState = canResume && cur.state ? { ...cur.state } : {
        sessionId: path.basename(f.path, '.jsonl'),
        cwd: '',
        model: clientName,
        headerTs: 0,
      };

      const fh = await fs.open(f.path, 'r');
      let nextOffset = canResume ? cur.byteOffset : 0;
      const agg = new Map();
      try {
        if (!canResume) {
          const hLen = Math.min(65536, f.size);
          if (hLen > 0) {
            const hBuf = Buffer.allocUnsafe(hLen);
            const { bytesRead } = await fh.read(hBuf, 0, hLen, 0);
            const headLines = hBuf.subarray(0, bytesRead).toString('utf8').split(/\r?\n/);
            for (const hl of headLines.slice(0, 5)) {
              const t = hl.trim();
              if (!t) continue;
              let ho;
              try { ho = JSON.parse(t); } catch { continue; }
              if (ho?.type === 'session') {
                if (ho.id) stState.sessionId = String(ho.id);
                if (ho.cwd) stState.cwd = normWorkspace(String(ho.cwd));
                if (ho.timestamp) stState.headerTs = parseTsMs(ho.timestamp);
                if (ho.modelId || ho.model) stState.model = String(ho.modelId || ho.model);
                break;
              }
            }
          }
        }

        nextOffset = await streamFilteredJsonl(fh, f.size, nextOffset, {
          needles: [NEEDLE_USAGE, NEEDLE_MODEL_CHANGE],
          maxLineBytes: 131072,
          onLine(rawLine) {
            const line = rawLine.trim();
            if (!line) return true;
            let obj;
            try { obj = JSON.parse(line); } catch { return true; }
            if (obj?.type === 'session') {
              if (obj.id) stState.sessionId = String(obj.id);
              if (obj.cwd) stState.cwd = normWorkspace(String(obj.cwd));
              if (obj.timestamp) stState.headerTs = parseTsMs(obj.timestamp);
              return true;
            }
            if (obj?.type === 'model_change') {
              const m = obj.modelId || obj.model;
              if (typeof m === 'string' && m.trim()) stState.model = m.trim();
              return true;
            }
            const u = (obj?.type === 'message' && obj?.message?.role === 'assistant' ? obj.message.usage : null) || obj?.usage;
            if (!u || typeof u !== 'object') return true;
            const inp = n(u.input);
            const out = n(u.output);
            const cr = n(u.cacheRead);
            const cw = n(u.cacheWrite);
            // Per upstream pi.rs, `reasoning` is deliberately NOT summed into TokenBreakdown::reasoning.
            if (inp + out + cr + cw <= 0) return true;

            const evMs = parseTsMs(obj?.message?.timestamp ?? obj?.timestamp ?? stState.headerTs) || f.mtimeMs;
            const dh = localDateHour(evMs);
            if (!dh) return true;
            const model = String(obj?.message?.model || obj?.model || stState.model || clientName);
            const key = `${dh.date}\0${dh.hour}\0${model}`;
            const row = agg.get(key) || {
              date: dh.date, hour: dh.hour, model, workspace: stState.cwd, sessionId: stState.sessionId,
              input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0,
            };
            row.input += inp; row.output += out; row.cacheRead += cr; row.cacheWrite += cw;
            row.messages += 1;
            const repCost = nf(u.cost?.total);
            row.cost += repCost > 0 ? repCost : estimateModelCost(model, { input: inp, output: out, cacheRead: cr, cacheWrite: cw });
            agg.set(key, row);
            return true;
          },
        });
      } finally {
        await fh.close();
      }
      this._commitFile(f.path, clientName, f.size, f.mtimeMs, nextOffset, stState, [...agg.values()], { replace: !canResume });
      updated++;
    }
    return updated;
  }

  // --- 13. GitHub Copilot (session-store.db + OTEL *.jsonl) -----------------
  async _syncCopilot(roots, { minMtimeMs, fullHistory } = {}) {
    let updated = 0;

    // Part A: Copilot CLI session-store.db
    const dbPath = path.join(roots.copilotHome, 'session-store.db');
    try {
      const st = await fs.stat(dbPath);
      let walMtime = 0;
      try { walMtime = (await fs.stat(`${dbPath}-wal`)).mtimeMs; } catch { /* none */ }
      const effMtime = Math.max(st.mtimeMs, walMtime);
      const cur = this._getCursor(dbPath);
      if (!cur || cur.size !== st.size || cur.mtimeMs !== effMtime) {
        const agg = new Map();
        let db = null;
        let queried = false;
        try {
          db = new DatabaseSync(dbPath, { readOnly: true });
          const evCols = new Set(db.prepare('PRAGMA table_info(assistant_usage_events)').all().map(c => c.name));
          if (evCols.size > 0) {
            queried = true;
            const hasSessions = db.prepare('PRAGMA table_info(sessions)').all().length > 0;
            const sql = hasSessions
              ? `SELECT e.id, e.session_id, e.model, e.copilot_usage_model,
                   e.input_tokens, e.output_tokens, e.cache_read_tokens, e.cache_write_tokens,
                   e.reasoning_tokens, e.total_nano_aiu, e.created_at,
                   s.cwd, s.created_at AS session_created_at
                 FROM assistant_usage_events e
                 LEFT JOIN sessions s ON s.id = e.session_id`
              : `SELECT e.id, e.session_id, e.model, e.copilot_usage_model,
                   e.input_tokens, e.output_tokens, e.cache_read_tokens, e.cache_write_tokens,
                   e.reasoning_tokens, e.total_nano_aiu, e.created_at,
                   NULL AS cwd, NULL AS session_created_at
                 FROM assistant_usage_events e`;
            for (const r of db.prepare(sql).all()) {
              const sid = String(r.session_id || '').trim();
              if (!sid) continue;
              const cr = n(r.cache_read_tokens);
              const cw = n(r.cache_write_tokens);
              const inp = Math.max(0, n(r.input_tokens) - cr - cw);
              const out = n(r.output_tokens);
              const reas = n(r.reasoning_tokens);
              if (inp + out + cr + cw + reas <= 0) continue;
              const evMs = parseTsMs(r.created_at ?? r.session_created_at) || effMtime;
              const dh = localDateHour(evMs);
              if (!dh) continue;
              const model = String(r.copilot_usage_model || r.model || 'copilot');
              const ws = normWorkspace(r.cwd || '');
              const key = `${dh.date}\0${dh.hour}\0${model}\0${ws}\0${sid}`;
              const row = agg.get(key) || {
                date: dh.date, hour: dh.hour, model, workspace: ws, sessionId: sid,
                input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0,
              };
              row.input += inp; row.output += out; row.cacheRead += cr; row.cacheWrite += cw; row.reasoning += reas;
              row.messages += 1;
              const nanoAiu = n(r.total_nano_aiu);
              row.cost += nanoAiu > 0
                ? nanoAiu / 1e11
                : estimateModelCost(model, { input: inp, output: out, cacheRead: cr, cacheWrite: cw, reasoning: reas });
              agg.set(key, row);
            }
          }
        } catch { /* ignore unreadable DB */ }
        finally { try { db?.close(); } catch { /* ignore */ } }
        if (queried) {
          this._commitFile(dbPath, 'copilot', st.size, effMtime, st.size, null, [...agg.values()], { replace: true });
          updated++;
        }
      }
    } catch { /* no session-store.db */ }

    // Part B: OTEL JSONL exports
    const otelDir = path.join(roots.copilotHome, 'otel');
    const otelFiles = await walkFiles(otelDir, name => name.endsWith('.jsonl'), {
      maxFiles: fullHistory ? 0 : 120,
      minMtimeMs,
      maxDepth: 3,
    });
    for (const f of otelFiles) {
      const cur = this._getCursor(f.path);
      if (cur && cur.size === f.size && cur.mtimeMs === f.mtimeMs) continue;
      const canResume = Boolean(cur && f.size >= cur.byteOffset && cur.byteOffset > 0);
      const fallbackSid = path.basename(f.path, '.jsonl');
      const agg = new Map();

      const recordSpan = (attrs, tsVal, fallbackModel) => {
        const inp = n(attrs['gen_ai.usage.input_tokens']);
        const out = n(attrs['gen_ai.usage.output_tokens']);
        const cr = n(attrs['gen_ai.usage.cache_read.input_tokens'] ?? attrs['gen_ai.usage.cache_read_input_tokens']);
        const cw = n(attrs['gen_ai.usage.cache_creation.input_tokens'] ?? attrs['gen_ai.usage.cache_write_input_tokens']);
        if (inp + out + cr + cw <= 0) return;
        const evMs = parseOtelTsMs(tsVal) || f.mtimeMs;
        const dh = localDateHour(evMs);
        if (!dh) return;
        const model = String(attrs['gen_ai.response.model'] || attrs['gen_ai.request.model'] || fallbackModel || 'copilot');
        const sid = String(attrs['gen_ai.conversation.id'] || attrs['copilot.session.id'] || attrs['session.id'] || fallbackSid);
        const ws = normWorkspace(String(attrs['workspace.path'] || attrs['cwd'] || ''));
        const key = `${dh.date}\0${dh.hour}\0${model}\0${ws}\0${sid}`;
        const row = agg.get(key) || {
          date: dh.date, hour: dh.hour, model, workspace: ws, sessionId: sid,
          input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0,
        };
        row.input += inp; row.output += out; row.cacheRead += cr; row.cacheWrite += cw;
        row.messages += 1;
        row.cost += estimateModelCost(model, { input: inp, output: out, cacheRead: cr, cacheWrite: cw });
        agg.set(key, row);
      };

      const fh = await fs.open(f.path, 'r');
      let nextOffset = canResume ? cur.byteOffset : 0;
      try {
        nextOffset = await streamFilteredJsonl(fh, f.size, nextOffset, {
          needles: [NEEDLE_GEN_AI_USAGE],
          maxLineBytes: 262144,
          onLine(rawLine) {
            const line = rawLine.trim();
            if (!line) return true;
            let obj;
            try { obj = JSON.parse(line); } catch { return true; }
            if (Array.isArray(obj?.resourceSpans)) {
              for (const rs of obj.resourceSpans) {
                for (const ss of (rs?.scopeSpans || [])) {
                  for (const sp of (ss?.spans || [])) {
                    recordSpan(extractOtelAttrs(sp?.attributes), sp?.startTimeUnixNano ?? sp?.endTimeUnixNano ?? sp?.timestamp, obj?.model);
                  }
                }
              }
            } else if (Array.isArray(obj?.resourceLogs)) {
              for (const rl of obj.resourceLogs) {
                for (const sl of (rl?.scopeLogs || [])) {
                  for (const lr of (sl?.logRecords || [])) {
                    recordSpan(extractOtelAttrs(lr?.attributes), lr?.timeUnixNano ?? lr?.observedTimeUnixNano ?? lr?.timestamp, obj?.model);
                  }
                }
              }
            } else {
              const attrs = extractOtelAttrs(obj?.attributes);
              recordSpan(attrs, obj?.startTimeUnixNano ?? obj?.timeUnixNano ?? obj?.timestamp, obj?.model);
            }
            return true;
          },
        });
      } finally {
        await fh.close();
      }
      this._commitFile(f.path, 'copilot', f.size, f.mtimeMs, nextOffset, null, [...agg.values()], { replace: !canResume });
      updated++;
    }
    return updated;
  }

  // --- 14. Factory Droid (*.settings.json) ----------------------------------
  async _syncDroid(roots, { minMtimeMs, fullHistory } = {}) {
    const files = await walkFiles(roots.factorySessionsDir, name => name.endsWith('.settings.json'), {
      maxFiles: fullHistory ? 0 : 250,
      minMtimeMs,
      maxDepth: 5,
    });
    let updated = 0;

    for (const f of files) {
      const cur = this._getCursor(f.path);
      if (cur && cur.size === f.size && cur.mtimeMs === f.mtimeMs) continue;
      let raw;
      try { raw = JSON.parse(await fs.readFile(f.path, 'utf8')); } catch { continue; }
      const u = raw?.tokenUsage;
      if (!u || typeof u !== 'object') {
        this._commitFile(f.path, 'droid', f.size, f.mtimeMs, f.size, null, [], { replace: true });
        continue;
      }
      const inp = n(u.inputTokens);
      const out = n(u.outputTokens);
      const cr = n(u.cacheReadTokens);
      const cw = n(u.cacheCreationTokens);
      const reas = n(u.thinkingTokens);
      if (inp + out + cr + cw + reas <= 0) continue;

      const rawModel = String(raw.model || '').trim();
      const normRaw = normalizeDroidModel(rawModel);
      const routed = normalizeDroidModel(raw.effectiveFactoryRouterModel?.modelId || '');
      const model = (normRaw && normRaw !== 'auto') ? normRaw : (routed || 'droid');
      const evMs = parseTsMs(raw.providerLockTimestamp) || f.mtimeMs;
      const dh = localDateHour(evMs);
      if (!dh) continue;
      const sid = path.basename(f.path).replace(/\.settings\.json$/i, '');
      const cost = estimateModelCost(model, { input: inp, output: out, cacheRead: cr, cacheWrite: cw, reasoning: reas });
      this._commitFile(f.path, 'droid', f.size, f.mtimeMs, f.size, null, [{
        date: dh.date, hour: dh.hour, model, workspace: '', sessionId: sid,
        input: inp, output: out, cacheRead: cr, cacheWrite: cw, reasoning: reas, messages: 1, cost,
      }], { replace: true });
      updated++;
    }
    return updated;
  }

  // --- 15. Kimi CLI / Kimi Code (wire.jsonl) --------------------------------
  async _syncKimi(roots, { minMtimeMs, fullHistory } = {}) {
    const cliFiles = await walkFiles(roots.kimiCliSessionsDir, name => name === 'wire.jsonl', {
      maxFiles: fullHistory ? 0 : 250,
      minMtimeMs,
      maxDepth: 6,
    });
    const codeFiles = await walkFiles(roots.kimiCodeSessionsDir, name => name === 'wire.jsonl', {
      maxFiles: fullHistory ? 0 : 250,
      minMtimeMs,
      maxDepth: 6,
    });
    const seenPaths = new Set();
    const allFiles = [];
    for (const f of [...cliFiles, ...codeFiles]) {
      if (seenPaths.has(f.path)) continue;
      seenPaths.add(f.path);
      allFiles.push(f);
    }

    const configModelCache = new Map();
    const getConfigModel = wirePath => {
      // <root>/sessions/GROUP_ID/SESSION_UUID/wire.jsonl -> <root>/config.json
      const cfgPath = path.join(path.dirname(path.dirname(path.dirname(path.dirname(wirePath)))), 'config.json');
      if (configModelCache.has(cfgPath)) return configModelCache.get(cfgPath);
      let m = 'kimi-for-coding';
      try {
        const cfg = JSON.parse(fsSync.readFileSync(cfgPath, 'utf8'));
        if (typeof cfg?.model === 'string' && cfg.model.trim()) m = cfg.model.trim();
      } catch { /* fallback default */ }
      configModelCache.set(cfgPath, m);
      return m;
    };

    let updated = 0;
    for (const f of allFiles) {
      const cur = this._getCursor(f.path);
      if (cur && cur.size === f.size && cur.mtimeMs === f.mtimeMs) continue;
      const canResume = Boolean(cur && f.size >= cur.byteOffset && cur.byteOffset > 0);
      const isKimiCode = path.basename(path.dirname(path.dirname(f.path))) === 'agents' || f.path.includes('.kimi-code');
      const defaultModel = isKimiCode ? 'kimi-for-coding' : getConfigModel(f.path);
      const sid = path.basename(path.dirname(f.path));
      const agg = new Map();

      const fh = await fs.open(f.path, 'r');
      let nextOffset = canResume ? cur.byteOffset : 0;
      try {
        nextOffset = await streamFilteredJsonl(fh, f.size, nextOffset, {
          needles: [NEEDLE_TOKEN_USAGE, NEEDLE_USAGE_RECORD, NEEDLE_INPUT_OTHER, NEEDLE_INPUT_OTHER_SNAKE],
          maxLineBytes: 131072,
          onLine(rawLine) {
            const line = rawLine.trim();
            if (!line) return true;
            let obj;
            try { obj = JSON.parse(line); } catch { return true; }
            let tu = null;
            if (obj?.message?.type === 'StatusUpdate') {
              tu = obj.message.payload?.token_usage || null;
            } else if (obj?.type === 'usage.record' || obj?.message?.type === 'usage.record') {
              const p = obj.payload || obj.message?.payload || {};
              tu = p.token_usage || p.tokenUsage || obj.tokenUsage || obj.token_usage || obj.usage || p || obj;
            }
            if (!tu || typeof tu !== 'object') return true;
            const inp = n(tu.input_other ?? tu.inputOther);
            const out = n(tu.output);
            const cr = n(tu.input_cache_read ?? tu.inputCacheRead);
            const cw = n(tu.input_cache_creation ?? tu.inputCacheCreation);
            if (inp + out + cr + cw <= 0) return true;

            const evMs = parseTsMs(obj.timestamp ?? obj.payload?.timestamp) || f.mtimeMs;
            const dh = localDateHour(evMs);
            if (!dh) return true;
            const model = String(obj.model || obj.payload?.model || obj.message?.payload?.model || defaultModel);
            const key = `${dh.date}\0${dh.hour}\0${model}`;
            const row = agg.get(key) || {
              date: dh.date, hour: dh.hour, model, workspace: '', sessionId: sid,
              input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0,
            };
            row.input += inp; row.output += out; row.cacheRead += cr; row.cacheWrite += cw;
            row.messages += 1;
            row.cost += estimateModelCost(model, { input: inp, output: out, cacheRead: cr, cacheWrite: cw });
            agg.set(key, row);
            return true;
          },
        });
      } finally {
        await fh.close();
      }
      this._commitFile(f.path, 'kimi', f.size, f.mtimeMs, nextOffset, null, [...agg.values()], { replace: !canResume });
      updated++;
    }
    return updated;
  }

  // --- 16. OpenClaw (SQLite transcript_events first, then sessions/*.jsonl) -
  async _syncOpenClaw(roots, { minMtimeMs, fullHistory } = {}) {
    let updated = 0;
    const seenEventKeys = new Set();

    const rememberKey = key => {
      seenEventKeys.add(key);
      if (seenEventKeys.size > MAX_OPENCLAW_SEEN_KEYS * 4) {
        seenEventKeys.delete(seenEventKeys.values().next().value);
      }
    };

    const ingestEvent = (obj, state, agg, fallbackTsMs, sessionId) => {
      if (!obj || typeof obj !== 'object') return;
      if (obj.type === 'model_change' || obj.type === 'model-snapshot') {
        const m = obj.modelId || obj.data?.modelId || obj.data?.model || obj.model;
        if (typeof m === 'string' && m.trim()) state.model = m.trim();
        return;
      }
      if (obj.type !== 'message') return;
      const msg = obj.message;
      if (!msg || typeof msg !== 'object') return;
      if (msg.api === 'openclaw-transcript' || msg.model === 'delivery-mirror' || msg.model === 'gateway-injected') return;
      const u = msg.usage;
      if (!u || typeof u !== 'object') return;
      const inp = n(u.input ?? u.inputTokens);
      const out = n(u.output ?? u.outputTokens);
      const cr = n(u.cacheRead ?? u.cacheReadTokens);
      const cw = n(u.cacheWrite ?? u.cacheWriteTokens);
      const reas = n(u.reasoning ?? u.reasoningTokens);
      if (inp + out + cr + cw + reas <= 0) return;

      if (obj.id) {
        const dedupKey = `${obj.id}:${msg.timestamp || ''}:${inp}:${out}`;
        if (seenEventKeys.has(dedupKey)) return;
        rememberKey(dedupKey);
        state.seenKeys?.push(dedupKey);
      }

      const evMs = parseTsMs(msg.timestamp ?? obj.timestamp) || fallbackTsMs;
      const dh = localDateHour(evMs);
      if (!dh) return;
      const model = String(msg.model || state.model || 'openclaw');
      const key = `${dh.date}\0${dh.hour}\0${model}\0${sessionId}`;
      const row = agg.get(key) || {
        date: dh.date, hour: dh.hour, model, workspace: '', sessionId,
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0,
      };
      row.input += inp; row.output += out; row.cacheRead += cr; row.cacheWrite += cw; row.reasoning += reas;
      row.messages += 1;
      const repCost = nf(u.cost?.total ?? u.cost);
      row.cost += repCost > 0 ? repCost : estimateModelCost(model, { input: inp, output: out, cacheRead: cr, cacheWrite: cw, reasoning: reas });
      agg.set(key, row);
    };

    for (const agentsRoot of roots.openclawAgentRoots) {
      let agentEnts;
      try { agentEnts = await fs.readdir(agentsRoot, { withFileTypes: true }); } catch { continue; }
      for (const agentEnt of agentEnts) {
        if (!agentEnt.isDirectory()) continue;
        const agentDir = path.join(agentsRoot, agentEnt.name);

        // Step A: Per-agent SQLite database FIRST so migrated events win dedup
        const dbPath = path.join(agentDir, 'agent', 'openclaw-agent.sqlite');
        try {
          const st = await fs.stat(dbPath);
          let walMtime = 0;
          try { walMtime = (await fs.stat(`${dbPath}-wal`)).mtimeMs; } catch { /* none */ }
          const effMtime = Math.max(st.mtimeMs, walMtime);
          const cur = this._getCursor(dbPath);
          if (cur && cur.size === st.size && cur.mtimeMs === effMtime) {
            if (Array.isArray(cur.state?.seenKeys)) {
              for (const k of cur.state.seenKeys) rememberKey(k);
            }
          } else {
            const agg = new Map();
            const seenKeys = [];
            let db = null;
            let ok = false;
            try {
              db = new DatabaseSync(dbPath, { readOnly: true });
              const cols = new Set(db.prepare('PRAGMA table_info(transcript_events)').all().map(c => c.name));
              if (cols.size > 0 && cols.has('event_json')) {
                ok = true;
                const hasZstd = cols.has('event_zstd');
                const hasCreatedAt = cols.has('created_at');
                const hasSeq = cols.has('seq');
                let sql = '';
                for (const [mCols, joinSql] of [
                  ['s.model_provider, s.model', 'LEFT JOIN session_windows s ON s.session_id = e.session_id'],
                  ['s.model_provider, s.model', 'LEFT JOIN sessions s ON s.session_id = e.session_id'],
                  ['NULL AS model_provider, NULL AS model', ''],
                ]) {
                  const candidate = `SELECT e.session_id, e.event_json, ${hasCreatedAt ? 'e.created_at' : 'NULL AS created_at'}, ${mCols}, ${hasZstd ? 'e.event_zstd' : 'NULL AS event_zstd'}
                    FROM transcript_events e ${joinSql}
                    WHERE e.event_json IS NULL
                       OR instr(e.event_json, '"usage"') > 0
                       OR instr(e.event_json, '"model_change"') > 0
                       OR instr(e.event_json, '"model-snapshot"') > 0
                    ORDER BY e.session_id${hasSeq ? ', e.seq' : ''}`;
                  try { db.prepare(candidate); sql = candidate; break; } catch { /* try next schema */ }
                }
                if (sql) {
                  const stateBySession = new Map();
                  for (const r of db.prepare(sql).all()) {
                    const sid = String(r.session_id || '');
                    let stObj = stateBySession.get(sid);
                    if (!stObj) {
                      stObj = { model: r.model ? String(r.model) : 'openclaw', seenKeys };
                      stateBySession.set(sid, stObj);
                    }
                    let jsonText = r.event_json;
                    if (!jsonText && r.event_zstd && typeof zlib.zstdDecompressSync === 'function') {
                      try { jsonText = zlib.zstdDecompressSync(r.event_zstd).toString('utf8'); } catch { continue; }
                    }
                    if (!jsonText) continue;
                    let obj;
                    try { obj = JSON.parse(jsonText); } catch { continue; }
                    ingestEvent(obj, stObj, agg, parseTsMs(r.created_at) || effMtime, sid);
                  }
                }
              }
            } catch { /* ignore unreadable db */ }
            finally { try { db?.close(); } catch { /* ignore */ } }
            if (ok) {
              this._commitFile(dbPath, 'openclaw', st.size, effMtime, st.size, { seenKeys: seenKeys.slice(-MAX_OPENCLAW_SEEN_KEYS) }, [...agg.values()], { replace: true });
              updated++;
            }
          }
        } catch { /* no sqlite db */ }

        // Step B: Legacy/archived JSONL transcripts under <agentDir>/sessions/ (skip codex-home)
        const sessDir = path.join(agentDir, 'sessions');
        const jsonlFiles = await walkFiles(
          sessDir,
          (name, full) => name.endsWith('.jsonl') && !full.includes(`${path.sep}codex-home${path.sep}`),
          { maxFiles: fullHistory ? 0 : 200, minMtimeMs, maxDepth: 3 },
        );
        for (const f of jsonlFiles) {
          const cur = this._getCursor(f.path);
          if (cur && cur.size === f.size && cur.mtimeMs === f.mtimeMs) continue;
          const canResume = Boolean(cur && f.size >= cur.byteOffset && cur.byteOffset > 0);
          const sid = path.basename(f.path, '.jsonl');
          const stState = canResume && cur.state?.model ? { model: cur.state.model } : { model: 'openclaw' };
          const agg = new Map();

          const fh = await fs.open(f.path, 'r');
          let nextOffset = canResume ? cur.byteOffset : 0;
          try {
            nextOffset = await streamFilteredJsonl(fh, f.size, nextOffset, {
              needles: [NEEDLE_USAGE, NEEDLE_MODEL_CHANGE, NEEDLE_MODEL_SNAPSHOT],
              maxLineBytes: 131072,
              onLine(rawLine) {
                const line = rawLine.trim();
                if (!line) return true;
                let obj;
                try { obj = JSON.parse(line); } catch { return true; }
                ingestEvent(obj, stState, agg, f.mtimeMs, sid);
                return true;
              },
            });
          } finally {
            await fh.close();
          }
          this._commitFile(f.path, 'openclaw', f.size, f.mtimeMs, nextOffset, { model: stState.model }, [...agg.values()], { replace: !canResume });
          updated++;
        }
      }
    }
    return updated;
  }

  // --- 18. Block Goose (sessions.db with usage_ledger + remainder) ----------
  async _syncGoose(roots) {
    let updated = 0;
    const seen = new Set();

    for (const dbPath of roots.gooseDbPaths) {
      if (seen.has(dbPath)) continue;
      seen.add(dbPath);
      let st;
      try { st = await fs.stat(dbPath); } catch { continue; }
      let walMtime = 0;
      try { walMtime = (await fs.stat(`${dbPath}-wal`)).mtimeMs; } catch { /* none */ }
      const effMtime = Math.max(st.mtimeMs, walMtime);
      const cur = this._getCursor(dbPath);
      if (cur && cur.size === st.size && cur.mtimeMs === effMtime) continue;

      const agg = new Map();
      const addRow = (evMs, model, sid, inp, out) => {
        if (inp + out <= 0) return;
        const dh = localDateHour(evMs || effMtime);
        if (!dh) return;
        const key = `${dh.date}\0${dh.hour}\0${model}\0${sid}`;
        const row = agg.get(key) || {
          date: dh.date, hour: dh.hour, model, workspace: '', sessionId: sid,
          input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0,
        };
        row.input += inp; row.output += out; row.messages += 1;
        row.cost += estimateModelCost(model, { input: inp, output: out });
        agg.set(key, row);
      };

      let db = null;
      let ok = false;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        const sCols = new Set(db.prepare('PRAGMA table_info(sessions)').all().map(c => c.name));
        if (!sCols.size || !sCols.has('model_config_json')) continue;
        ok = true;
        const ledgerDated = new Map();

        const lCols = new Set(db.prepare('PRAGMA table_info(usage_ledger)').all().map(c => c.name));
        if (lCols.size > 0) {
          const lRows = db.prepare(`
            SELECT l.session_id, l.created_timestamp, l.model,
                   l.input_tokens, l.output_tokens, l.total_tokens,
                   s.model_config_json, ${lCols.has('cost_source') ? 'l.cost_source' : 'NULL AS cost_source'}
            FROM usage_ledger l
            JOIN sessions s ON s.id = l.session_id
            WHERE s.model_config_json IS NOT NULL AND TRIM(s.model_config_json) != ''
          `).all();
          for (const r of lRows) {
            const cts = Number(r.created_timestamp || 0);
            if (!(cts > 0) || r.cost_source === 'carried_forward') continue;
            let inp = n(r.input_tokens);
            const out = n(r.output_tokens);
            const tot = n(r.total_tokens);
            if (inp + out === 0 && tot > 0) inp = tot;
            if (inp + out <= 0) continue;
            const sid = String(r.session_id || '');
            const model = String(r.model || '').trim() || parseGooseModel(r.model_config_json) || 'goose';
            addRow(parseTsMs(cts), model, sid, inp, out);
            const prev = ledgerDated.get(sid) || { inp: 0, out: 0, tot: 0 };
            prev.inp += inp; prev.out += out; prev.tot += tot || (inp + out);
            ledgerDated.set(sid, prev);
          }
        }

        const optCol = name => (sCols.has(name) ? name : `NULL AS ${name}`);
        const sRows = db.prepare(`
          SELECT id, model_config_json, created_at,
                 ${optCol('total_tokens')}, ${optCol('input_tokens')}, ${optCol('output_tokens')},
                 ${optCol('accumulated_total_tokens')}, ${optCol('accumulated_input_tokens')}, ${optCol('accumulated_output_tokens')}
          FROM sessions
          WHERE model_config_json IS NOT NULL AND TRIM(model_config_json) != ''
        `).all();
        for (const s of sRows) {
          const sid = String(s.id || '');
          const sIn = n(s.accumulated_input_tokens ?? s.input_tokens);
          const sOut = n(s.accumulated_output_tokens ?? s.output_tokens);
          const sTot = n(s.accumulated_total_tokens ?? s.total_tokens);
          const cov = ledgerDated.get(sid) || { inp: 0, out: 0, tot: 0 };
          let remIn = Math.max(0, sIn - cov.inp);
          const remOut = Math.max(0, sOut - cov.out);
          if (remIn + remOut === 0 && sTot > cov.tot) remIn = sTot - cov.tot;
          if (remIn + remOut <= 0) continue;
          const model = parseGooseModel(s.model_config_json) || 'goose';
          addRow(parseTsMs(s.created_at) || effMtime, model, sid, remIn, remOut);
        }
      } catch { continue; }
      finally { try { db?.close(); } catch { /* ignore */ } }

      if (ok) {
        this._commitFile(dbPath, 'goose', st.size, effMtime, st.size, null, [...agg.values()], { replace: true });
        updated++;
      }
    }
    return updated;
  }

  // --- 19. Cursor IDE cache (usage*.json preferred over legacy usage*.csv) --
  async _syncCursor(roots) {
    let updated = 0;
    for (const cfgDir of roots.tokscaleConfigDirs) {
      const cacheDir = path.join(cfgDir, 'cursor-cache');
      let ents;
      try { ents = await fs.readdir(cacheDir, { withFileTypes: true }); } catch { continue; }

      const jsonStems = new Set();
      const targets = [];
      for (const e of ents) {
        if (!e.isFile() || !e.name.startsWith('usage')) continue;
        if (e.name.endsWith('.json')) {
          jsonStems.add(e.name.slice(0, -5));
          targets.push({ name: e.name, path: path.join(cacheDir, e.name), kind: 'json' });
        }
      }
      for (const e of ents) {
        if (!e.isFile() || !e.name.startsWith('usage') || !e.name.endsWith('.csv')) continue;
        const stem = e.name.slice(0, -4);
        if (jsonStems.has(stem)) continue; // prefer JSON over legacy CSV for same account
        targets.push({ name: e.name, path: path.join(cacheDir, e.name), kind: 'csv' });
      }

      for (const t of targets) {
        let st;
        try { st = await fs.stat(t.path); } catch { continue; }
        const cur = this._getCursor(t.path);
        if (cur && cur.size === st.size && cur.mtimeMs === st.mtimeMs) continue;
        let text;
        try { text = await fs.readFile(t.path, 'utf8'); } catch { continue; }
        const agg = new Map();

        if (t.kind === 'json') {
          let raw;
          try { raw = JSON.parse(text); } catch { continue; }
          const events = Array.isArray(raw) ? raw : (Array.isArray(raw?.usageEventsDisplay) ? raw.usageEventsDisplay : (Array.isArray(raw?.events) ? raw.events : []));
          for (const ev of events) {
            const tu = ev?.tokenUsage || {};
            const inp = n(tu.inputTokens);
            const out = n(tu.outputTokens);
            const cr = n(tu.cacheReadTokens);
            const cw = n(tu.cacheWriteTokens);
            if (inp + out + cr + cw <= 0) continue;
            const model = String(ev?.model || '').trim() || 'cursor';
            const evMs = parseTsMs(ev?.timestamp) || st.mtimeMs;
            const dh = localDateHour(evMs);
            if (!dh) continue;
            const sid = String(ev?.conversationId || '');
            const cents = nf(ev?.chargedCents) || nf(tu.totalCents);
            const cost = cents > 0 ? cents / 100 : estimateModelCost(model, { input: inp, output: out, cacheRead: cr, cacheWrite: cw });
            const key = `${dh.date}\0${dh.hour}\0${model}\0${sid}`;
            const row = agg.get(key) || {
              date: dh.date, hour: dh.hour, model, workspace: '', sessionId: sid,
              input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0,
            };
            row.input += inp; row.output += out; row.cacheRead += cr; row.cacheWrite += cw;
            row.messages += 1; row.cost += cost;
            agg.set(key, row);
          }
        } else {
          const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
          if (lines.length < 2) continue;
          const headers = parseCsvLine(lines[0]).map(h => h.toLowerCase());
          const colIdx = names => headers.findIndex(h => names.some(nm => h === nm || h.includes(nm)));
          const iDate = colIdx(['date']);
          const iModel = colIdx(['model']);
          const iInNoCache = colIdx(['input (w/o cache write)']);
          const iInCache = colIdx(['input (w/ cache write)']);
          const iCacheRead = colIdx(['cache read']);
          const iOut = colIdx(['output tokens']);
          const iCost = headers.findIndex(h => h === 'cost');
          if (iDate < 0 || iModel < 0) continue;

          for (let li = 1; li < lines.length; li++) {
            const cols = parseCsvLine(lines[li]);
            const inp = iInNoCache >= 0 ? n(cols[iInNoCache]) : 0;
            const cw = iInCache >= 0 ? n(cols[iInCache]) : 0;
            const cr = iCacheRead >= 0 ? n(cols[iCacheRead]) : 0;
            const out = iOut >= 0 ? n(cols[iOut]) : 0;
            if (inp + out + cr + cw <= 0) continue;
            const model = String(cols[iModel] || '').trim() || 'cursor';
            const evMs = parseTsMs(cols[iDate]) || st.mtimeMs;
            const dh = localDateHour(evMs);
            if (!dh) continue;
            const rawCost = iCost >= 0 ? Number(String(cols[iCost] || '').replace(/[$,\s]/g, '')) : 0;
            const cost = Number.isFinite(rawCost) && rawCost > 0
              ? rawCost
              : estimateModelCost(model, { input: inp, output: out, cacheRead: cr, cacheWrite: cw });
            const key = `${dh.date}\0${dh.hour}\0${model}`;
            const row = agg.get(key) || {
              date: dh.date, hour: dh.hour, model, workspace: '', sessionId: t.name,
              input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0,
            };
            row.input += inp; row.output += out; row.cacheRead += cr; row.cacheWrite += cw;
            row.messages += 1; row.cost += cost;
            agg.set(key, row);
          }
        }

        this._commitFile(t.path, 'cursor', st.size, st.mtimeMs, st.size, null, [...agg.values()], { replace: true });
        updated++;
      }
    }
    return updated;
  }

  // --- 20. Amp / Sourcegraph (synced thread JSONs) --------------------------
  async _syncAmp(roots, { minMtimeMs, fullHistory } = {}) {
    let updated = 0;
    const seen = new Set();

    for (const dir of roots.ampThreadDirs) {
      const files = await walkFiles(dir, name => name.endsWith('.json'), {
        maxFiles: fullHistory ? 0 : 250,
        minMtimeMs,
        maxDepth: 3,
      });
      for (const f of files) {
        if (seen.has(f.path)) continue;
        seen.add(f.path);
        const cur = this._getCursor(f.path);
        if (cur && cur.size === f.size && cur.mtimeMs === f.mtimeMs) continue;
        let raw;
        try { raw = JSON.parse(await fs.readFile(f.path, 'utf8')); } catch { continue; }
        const sid = String(raw?.id || path.basename(f.path, '.json'));
        const createdMs = parseTsMs(raw?.created);
        const agg = new Map();

        const ledgerEvents = Array.isArray(raw?.usageLedger?.events) ? raw.usageLedger.events : [];
        if (ledgerEvents.length > 0) {
          for (const ev of ledgerEvents) {
            const t = ev?.tokens;
            if (!t || typeof t !== 'object') continue;
            const inp = n(t.input);
            const out = n(t.output);
            const cr = n(t.cacheReadInputTokens);
            const cw = n(t.cacheCreationInputTokens);
            if (inp + out + cr + cw <= 0) continue;
            const model = String(ev.model || 'amp');
            const evMs = parseTsMs(ev.timestamp) || createdMs || f.mtimeMs;
            const dh = localDateHour(evMs);
            if (!dh) continue;
            const credits = nf(ev.credits);
            const cost = credits > 0 ? credits : estimateModelCost(model, { input: inp, output: out, cacheRead: cr, cacheWrite: cw });
            const key = `${dh.date}\0${dh.hour}\0${model}`;
            const row = agg.get(key) || {
              date: dh.date, hour: dh.hour, model, workspace: '', sessionId: sid,
              input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0,
            };
            row.input += inp; row.output += out; row.cacheRead += cr; row.cacheWrite += cw;
            row.messages += 1; row.cost += cost;
            agg.set(key, row);
          }
        } else if (Array.isArray(raw?.messages)) {
          for (const m of raw.messages) {
            const u = m?.usage;
            if (!u || typeof u !== 'object') continue;
            const inp = n(u.inputTokens);
            const out = n(u.outputTokens);
            const cr = n(u.cacheReadInputTokens);
            const cw = n(u.cacheCreationInputTokens);
            if (inp + out + cr + cw <= 0) continue;
            const model = String(u.model || 'amp');
            const evMs = parseTsMs(u.timestamp) || createdMs || f.mtimeMs;
            const dh = localDateHour(evMs);
            if (!dh) continue;
            const credits = nf(u.credits);
            const cost = credits > 0 ? credits : estimateModelCost(model, { input: inp, output: out, cacheRead: cr, cacheWrite: cw });
            const key = `${dh.date}\0${dh.hour}\0${model}`;
            const row = agg.get(key) || {
              date: dh.date, hour: dh.hour, model, workspace: '', sessionId: sid,
              input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0,
            };
            row.input += inp; row.output += out; row.cacheRead += cr; row.cacheWrite += cw;
            row.messages += 1; row.cost += cost;
            agg.set(key, row);
          }
        }

        this._commitFile(f.path, 'amp', f.size, f.mtimeMs, f.size, null, [...agg.values()], { replace: true });
        updated++;
      }
    }
    return updated;
  }

  // --- 21. LM Studio (chunked server-logs/*.log with balanced JSON usage) ---
  async _syncLmStudio(roots, { minMtimeMs, fullHistory } = {}) {
    let updated = 0;
    const seen = new Set();
    const tsRe = /\[(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2})\]/g;
    const modelRe = /"model"\s*:\s*"([^"]+)"/g;

    for (const logDir of roots.lmstudioLogDirs) {
      const files = await walkFiles(logDir, name => name.endsWith('.log'), {
        maxFiles: fullHistory ? 0 : 120,
        minMtimeMs,
        maxDepth: 4,
      });
      for (const f of files) {
        if (seen.has(f.path)) continue;
        seen.add(f.path);
        const cur = this._getCursor(f.path);
        if (cur && cur.size === f.size && cur.mtimeMs === f.mtimeMs) continue;
        const canResume = Boolean(cur && f.size >= cur.byteOffset && cur.byteOffset > 0);
        const stState = canResume && cur.state ? { ...cur.state } : { lastModel: 'lmstudio', lastTsMs: 0 };
        const sid = `lmstudio:${path.basename(f.path, '.log')}`;
        const agg = new Map();

        const fh = await fs.open(f.path, 'r');
        let pos = canResume ? cur.byteOffset : 0;
        let nextOffset = pos;
        let carry = '';
        let carryBaseOffset = pos;
        try {
          const buf = Buffer.allocUnsafe(LMSTUDIO_CHUNK_BYTES);
          while (pos < f.size) {
            const toRead = Math.min(buf.length, f.size - pos);
            const { bytesRead } = await fh.read(buf, 0, toRead, pos);
            if (bytesRead <= 0) break;
            const chunkText = buf.subarray(0, bytesRead).toString('utf8');
            const text = carry + chunkText;
            const atEof = pos + bytesRead >= f.size;

            let cursor = 0;
            let consumed = 0;
            const scanMeta = slice => {
              let tm;
              tsRe.lastIndex = 0;
              while ((tm = tsRe.exec(slice)) !== null) {
                const ms = Date.parse(tm[1].replace(' ', 'T'));
                if (!Number.isNaN(ms)) stState.lastTsMs = ms;
              }
              let mm;
              modelRe.lastIndex = 0;
              while ((mm = modelRe.exec(slice)) !== null) {
                if (mm[1].trim()) stState.lastModel = mm[1].trim();
              }
            };
            while (true) {
              const idx = text.indexOf('"usage"', cursor);
              if (idx < 0) {
                if (atEof) {
                  consumed = text.length;
                } else {
                  const keep = Math.min(LMSTUDIO_OVERLAP_BYTES, text.length);
                  consumed = Math.max(cursor, text.length - keep);
                }
                scanMeta(text.slice(cursor, consumed));
                break;
              }
              const colon = text.indexOf(':', idx + 7);
              const brace = colon >= 0 ? text.indexOf('{', colon + 1) : -1;
              if (brace < 0 || brace - idx > 32) {
                scanMeta(text.slice(cursor, idx + 7));
                cursor = idx + 7;
                continue;
              }
              const extracted = extractBalancedJsonObject(text, brace);
              if (!extracted) {
                if (atEof) consumed = text.length;
                else consumed = Math.max(cursor, idx - 2048);
                scanMeta(text.slice(cursor, consumed));
                break;
              }

              // Track latest log timestamp and model preceding this usage object
              scanMeta(text.slice(cursor, idx));

              let u = null;
              try { u = JSON.parse(extracted.json); } catch { /* malformed */ }
              if (u && typeof u === 'object') {
                const prompt = n(u.prompt_tokens ?? u.promptTokens ?? u.input_tokens ?? u.inputTokens);
                const rawOut = n(u.completion_tokens ?? u.completionTokens ?? u.output_tokens ?? u.outputTokens);
                const cr = n(u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens ?? u.cached_tokens);
                const cw = n(u.prompt_tokens_details?.cache_creation_input_tokens ?? u.cache_creation_input_tokens);
                const reas = n(u.output_tokens_details?.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens ?? u.reasoning_tokens);
                const inp = prompt >= cr ? Math.max(0, prompt - cr) : prompt;
                const out = rawOut >= reas ? Math.max(0, rawOut - reas) : rawOut;
                if (inp + out + cr + cw + reas > 0) {
                  const dh = localDateHour(stState.lastTsMs || f.mtimeMs);
                  if (dh) {
                    const model = stState.lastModel || 'lmstudio';
                    const key = `${dh.date}\0${dh.hour}\0${model}`;
                    const row = agg.get(key) || {
                      date: dh.date, hour: dh.hour, model, workspace: '', sessionId: sid,
                      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0,
                    };
                    row.input += inp; row.output += out; row.cacheRead += cr; row.cacheWrite += cw; row.reasoning += reas;
                    row.messages += 1;
                    row.cost += estimateModelCost(model, { input: inp, output: out, cacheRead: cr, cacheWrite: cw, reasoning: reas });
                    agg.set(key, row);
                  }
                }
              }

              cursor = extracted.endIdx;
              consumed = extracted.endIdx;
            }

            if (consumed > 0) {
              const consumedBytes = Buffer.byteLength(text.slice(0, consumed), 'utf8');
              carryBaseOffset += consumedBytes;
              carry = text.slice(consumed);
              nextOffset = Math.min(f.size, carryBaseOffset);
            } else {
              carry = text;
            }
            pos += bytesRead;
          }
          nextOffset = f.size;
        } finally {
          await fh.close();
        }

        this._commitFile(f.path, 'lmstudio', f.size, f.mtimeMs, nextOffset, stState, [...agg.values()], { replace: !canResume });
        updated++;
      }
    }
    return updated;
  }

  _buildFilterSql({ clients = null, sinceDate = null, untilDate = null } = {}) {
    const conds = [];
    const params = [];
    if (Array.isArray(clients) && clients.length > 0) {
      conds.push(`client IN (${clients.map(() => '?').join(',')})`);
      params.push(...clients);
    }
    if (sinceDate) { conds.push('date >= ?'); params.push(sinceDate); }
    if (untilDate) { conds.push('date <= ?'); params.push(untilDate); }
    return { where: conds.length ? `WHERE ${conds.join(' AND ')}` : '', params };
  }

  queryGraph({ clients = null, sinceDate = null, untilDate = null } = {}) {
    const db = this._ensureDb();
    const { where, params } = this._buildFilterSql({ clients, sinceDate, untilDate });
    const rows = db.prepare(`
      SELECT date, client, model,
        SUM(input) AS input, SUM(output) AS output,
        SUM(cache_read) AS cache_read, SUM(cache_write) AS cache_write,
        SUM(reasoning) AS reasoning, SUM(messages) AS messages, SUM(cost) AS cost
      FROM usage_hourly
      ${where}
      GROUP BY date, client, model
      ORDER BY date ASC
    `).all(...params);

    const byDate = new Map();
    const clientSet = new Set();
    for (const r of rows) {
      const day = byDate.get(r.date) || {
        date: r.date,
        totals: { tokens: 0, cost: 0, messages: 0 },
        intensity: 0,
        tokenBreakdown: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        clients: [],
      };
      const tok = n(r.input) + n(r.output) + n(r.cache_read) + n(r.cache_write) + n(r.reasoning);
      day.tokenBreakdown.input += n(r.input);
      day.tokenBreakdown.output += n(r.output);
      day.tokenBreakdown.cacheRead += n(r.cache_read);
      day.tokenBreakdown.cacheWrite += n(r.cache_write);
      day.tokenBreakdown.reasoning += n(r.reasoning);
      day.totals.tokens += tok;
      day.totals.cost += nf(r.cost);
      day.totals.messages += n(r.messages);
      day.clients.push({
        client: r.client,
        modelId: r.model,
        providerId: '',
        tokens: {
          input: n(r.input),
          output: n(r.output),
          cacheRead: n(r.cache_read),
          cacheWrite: n(r.cache_write),
          reasoning: n(r.reasoning),
        },
        cost: nf(r.cost),
        messages: n(r.messages),
      });
      clientSet.add(r.client);
      byDate.set(r.date, day);
    }

    const contributions = [...byDate.values()];
    const maxTok = contributions.reduce((m, d) => Math.max(m, d.totals.tokens), 0);
    if (maxTok > 0) {
      for (const d of contributions) {
        const ratio = d.totals.tokens / maxTok;
        d.intensity = d.totals.tokens <= 0 ? 0 : ratio > 0.75 ? 4 : ratio > 0.45 ? 3 : ratio > 0.18 ? 2 : 1;
      }
    }

    return {
      meta: { engine: 'native-sqlite' },
      summary: { clients: [...clientSet] },
      contributions,
    };
  }

  queryHourly({ clients = null, sinceDate = null, untilDate = null } = {}) {
    const db = this._ensureDb();
    const { where, params } = this._buildFilterSql({ clients, sinceDate, untilDate });
    const rows = db.prepare(`
      SELECT date, hour, client, model,
        SUM(input) AS input, SUM(output) AS output,
        SUM(cache_read) AS cache_read, SUM(cache_write) AS cache_write,
        SUM(reasoning) AS reasoning, SUM(messages) AS messages, SUM(cost) AS cost
      FROM usage_hourly
      ${where}
      GROUP BY date, hour, client, model
      ORDER BY date ASC, hour ASC
    `).all(...params);
    return {
      entries: rows.map(r => ({
        hour: `${r.date} ${r.hour}`,
        clients: [r.client],
        models: [r.model],
        input: n(r.input),
        output: n(r.output),
        cacheRead: n(r.cache_read),
        cacheWrite: n(r.cache_write),
        reasoning: n(r.reasoning),
        messageCount: n(r.messages),
        turnCount: n(r.messages),
        cost: nf(r.cost),
      })),
    };
  }

  queryWorkspaces({ clients = null, sinceDate = null, untilDate = null } = {}) {
    const db = this._ensureDb();
    const { where, params } = this._buildFilterSql({ clients, sinceDate, untilDate });
    const rows = db.prepare(`
      SELECT workspace, client, model,
        SUM(input) AS input, SUM(output) AS output,
        SUM(cache_read) AS cache_read, SUM(cache_write) AS cache_write,
        SUM(reasoning) AS reasoning, SUM(messages) AS messages, SUM(cost) AS cost
      FROM usage_hourly
      ${where ? `${where} AND workspace != ''` : `WHERE workspace != ''`}
      GROUP BY workspace, client, model
    `).all(...params);
    return rows.map(r => ({
      workspaceKey: r.workspace,
      workspaceLabel: r.workspace.split('/').pop() || r.workspace,
      client: r.client,
      model: r.model,
      input: n(r.input),
      output: n(r.output),
      cacheRead: n(r.cache_read),
      cacheWrite: n(r.cache_write),
      reasoning: n(r.reasoning),
      messageCount: n(r.messages),
      cost: nf(r.cost),
    }));
  }

  queryClientModels({ client, sinceDate = null, untilDate = null } = {}) {
    const db = this._ensureDb();
    const { where, params } = this._buildFilterSql({ clients: [client], sinceDate, untilDate });
    const rows = db.prepare(`
      SELECT client, model,
        SUM(input) AS input, SUM(output) AS output,
        SUM(cache_read) AS cache_read, SUM(cache_write) AS cache_write,
        SUM(reasoning) AS reasoning, SUM(messages) AS messages, SUM(cost) AS cost
      FROM usage_hourly
      ${where}
      GROUP BY client, model
    `).all(...params);
    return rows.map(r => ({
      client: r.client,
      model: r.model,
      input: n(r.input),
      output: n(r.output),
      cacheRead: n(r.cache_read),
      cacheWrite: n(r.cache_write),
      reasoning: n(r.reasoning),
      messageCount: n(r.messages),
      cost: nf(r.cost),
    }));
  }

  dispose() {
    if (this._db) {
      try { this._db.close(); } catch { /* ignore */ }
      this._db = null;
    }
  }
}
