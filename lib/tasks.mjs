// Read-only local task & session telemetry collector with stat/mtime caching.
// Reads bounded metadata from DSH's context overview cache and recent Codex
// session logs to supply per-task token/cost attribution and DSH throughput
// metrics (tok/s, TTFT) without running expensive full-history LLM reports.
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonAgyModel } from './agy-proto.mjs';

export { canonAgyModel as canonAntigravityModel };

const n = v => (Number.isFinite(v) ? v : 0);

function dateFromEpochMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function inDateRange(dateStr, sinceDate, untilDate) {
  if (!dateStr) return !sinceDate && !untilDate;
  if (sinceDate && dateStr < sinceDate) return false;
  if (untilDate && dateStr > untilDate) return false;
  return true;
}

function enumerateRecentDates(sinceDate, untilDate, maxDays = 35) {
  const end = untilDate ? new Date(untilDate + 'T00:00:00') : new Date();
  // Include 1 extra lookback day when sinceDate is set so overnight sessions stay visible
  const rawStart = sinceDate
    ? new Date(new Date(sinceDate + 'T00:00:00').getTime() - 86400000)
    : new Date(end.getTime() - (maxDays - 1) * 86400000);
  if (Number.isNaN(end.getTime()) || Number.isNaN(rawStart.getTime())) return [];
  const floor = new Date(end.getTime() - (maxDays - 1) * 86400000);
  const cursor = rawStart > floor ? rawStart : floor;
  const dates = [];
  for (let t = cursor.getTime(); t <= end.getTime() && dates.length < maxDays; t += 86400000) {
    const d = new Date(t);
    dates.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
  }
  return dates.reverse(); // newest first
}

function normalizeWorkspace(cwd) {
  if (!cwd || typeof cwd !== 'string') return { workspaceKey: '', workspaceLabel: '' };
  const cleaned = cwd.replace(/\\/g, '/').replace(/\/+$/, '').replace(/^[a-z]:(?=\/|$)/, m => m.toUpperCase());
  const parts = cleaned.split('/').filter(Boolean);
  const label = parts[parts.length - 1] || cleaned;
  return { workspaceKey: cleaned, workspaceLabel: label };
}

// --- Mtime-keyed file caches to eliminate repeated disk I/O on filter clicks ---
const dshOverviewCache = new Map();   // filePath -> { sig, sessions }
const codexIndexCache = new Map();    // filePath -> { sig, titles }
const codexHeadCache = new Map();     // filePath -> { size, meta }
const codexRolloutCache = new Map();  // `${filePath}\0${since}\0${until}` -> { sig, parsed }
const agySummaryDbCache = new Map();  // dbPath -> { sig, byId }
const agyTranscriptCache = new Map(); // `${logFile}\0${since}\0${until}` -> { sig, parsed }
const taskQueryMemo = new Map();      // queryKey -> { at, promise }

/** Release all module-level file/query caches (used by Store.dispose() and tests). */
export function clearTaskCaches() {
  dshOverviewCache.clear();
  codexIndexCache.clear();
  codexHeadCache.clear();
  codexRolloutCache.clear();
  agySummaryDbCache.clear();
  agyTranscriptCache.clear();
  taskQueryMemo.clear();
}

function localDateHourFromMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const hh = `${String(d.getHours()).padStart(2, '0')}:00`;
  return { date: day, hour: hh, key: `${day} ${hh}` };
}

function compactDshTiming(timing) {
  if (!timing || typeof timing !== 'object') return null;
  return {
    calls: n(timing.calls),
    toolCalls: n(timing.toolCalls),
    toolsMs: n(timing.toolsMs),
    wallMs: n(timing.wallMs),
    speedTokens: n(timing.speedTokens),
    speedMs: n(timing.speedMs),
    genMs: n(timing.genMs),
    ttftMs: n(timing.ttftMs),
    reasoningMs: n(timing.reasoningMs),
    textMs: n(timing.textMs),
    toolArgMs: n(timing.toolArgMs),
    tools: (timing.tools && typeof timing.tools === 'object') ? timing.tools : null,
  };
}

function compactDshTimeline(ct) {
  if (!ct || typeof ct !== 'object') return {};
  return {
    model: ct.model || '',
    lastUser: ct.lastUser || '',
    total: n(ct.total),
    turns: n(ct.counts?.turns ?? ct.turns),
    steps: n(ct.counts?.steps ?? ct.steps),
    current: typeof ct.current === 'object' ? n(ct.current?.total) : n(ct.current),
    contextWindow: n(ct.contextWindow),
    generatedAnswerTokens: n(ct.generatedAnswerTokens),
    generatedReasoning: n(ct.generatedReasoning),
    generatedCallTokens: n(ct.generatedCallTokens),
    timing: compactDshTiming(ct.timing),
  };
}

function normalizeDshOverviewPayload(parsed, isV3) {
  const out = [];
  const items = Array.isArray(parsed?.sessions) ? parsed.sessions : [];
  if (isV3) {
    for (const item of items) {
      const mat = item?.materialization;
      if (!mat?.facts) continue;
      const vals = mat.values || {};
      if (vals.sessionListMetadata?.blank) continue;
      const facts = mat.facts;
      const ct = vals.contextTimeline || {};
      const days = vals.contextActivity?.days;
      out.push({
        session: {
          id: facts.id,
          title: mat.title || ct.lastUser || facts.id,
          cwd: facts.cwd || '',
          parentSession: facts.parentSession || null,
          origin: facts.origin || 'main',
          blank: false,
          updatedAt: n(item?.identity?.mtimeMs || parsed?.savedAt || facts.createdAt),
          timeline: compactDshTimeline(ct),
          activity: (days && typeof days === 'object') ? { days } : null,
        },
      });
    }
    return out;
  }
  for (const item of items) {
    const s = item?.session;
    if (!s || s.blank) continue;
    const days = s.activity?.days;
    out.push({
      session: {
        id: s.id,
        title: s.title || s.timeline?.lastUser || s.id,
        cwd: s.cwd || '',
        parentSession: s.parentSession || null,
        origin: s.origin || 'main',
        blank: false,
        updatedAt: n(s.updatedAt),
        timeline: compactDshTimeline(s.timeline),
        activity: (days && typeof days === 'object') ? { days } : null,
      },
    });
  }
  return out;
}

async function readDshOverviewNormalizedCached(filePath, isV3) {
  const st = await fs.stat(filePath);
  const sig = `${st.size}:${st.mtimeMs}:${isV3 ? 3 : 1}`;
  const hit = dshOverviewCache.get(filePath);
  if (hit && hit.sig === sig) return hit.sessions;
  const parsed = JSON.parse(await fs.readFile(filePath, 'utf8'));
  const sessions = normalizeDshOverviewPayload(parsed, isV3);
  dshOverviewCache.set(filePath, { sig, sessions });
  if (dshOverviewCache.size > 128) dshOverviewCache.delete(dshOverviewCache.keys().next().value);
  return sessions;
}

export async function readCodexIndexCached(filePath) {
  const st = await fs.stat(filePath);
  const sig = `${st.size}:${st.mtimeMs}`;
  const hit = codexIndexCache.get(filePath);
  if (hit && hit.sig === sig) return hit.titles;
  const titles = new Map();
  const idxRaw = await fs.readFile(filePath, 'utf8');
  for (const line of idxRaw.split(/\r?\n/)) {
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (obj?.id) titles.set(obj.id, { title: obj.thread_name || obj.id, updatedAt: Date.parse(obj.updated_at || '') || 0 });
    } catch { /* skip malformed line */ }
  }
  codexIndexCache.set(filePath, { sig, titles });
  if (codexIndexCache.size > 8) codexIndexCache.delete(codexIndexCache.keys().next().value);
  return titles;
}

async function loadDshSessionsNormalized(dshHome) {
  const ctxDir = path.join(dshHome, 'storages', 'dsh-context');
  const v3Dir = path.join(ctxDir, 'overview-cache.v3');
  try {
    const ents = await fs.readdir(v3Dir, { withFileTypes: true });
    const shards = ents.filter(e => e.isFile() && /^shard-\d+\.json$/.test(e.name)).map(e => path.join(v3Dir, e.name));
    if (shards.length > 0) {
      const chunks = await mapWithConcurrency(shards, 8, async fp => {
        try { return await readDshOverviewNormalizedCached(fp, true); } catch { return []; }
      });
      const normalized = [];
      for (const items of chunks) {
        if (items && items.length) {
          for (const item of items) normalized.push(item);
        }
      }
      if (normalized.length > 0) return normalized;
    }
  } catch { /* fallback to v1 */ }

  const v1File = path.join(ctxDir, 'overview-cache.v1.json');
  return readDshOverviewNormalizedCached(v1File, false);
}

/** Extract DSH session tasks, per-model decode throughput, and deep execution profile from dsh-context cache (v3 shards or v1). */
export async function loadDshTasks({ dshHome, sinceDate = null, untilDate = null, model = 'all' } = {}) {
  const emptyProfile = {
    timingBreakdown: { ttftMs: 0, reasoningMs: 0, textMs: 0, toolArgMs: 0, toolsMs: 0, wallMs: 0, calls: 0, toolCalls: 0 },
    outputBreakdown: { answerTokens: 0, reasoningTokens: 0, toolCallTokens: 0 },
    topTools: [],
    sessionOrigins: { mainCount: 0, subagentCount: 0, mainTokens: 0, subagentTokens: 0, avgContextRatio: null, peakContextRatio: null },
  };
  if (!dshHome) return { tasks: [], modelThroughput: new Map(), executionProfile: emptyProfile };
  let rows;
  try {
    rows = await loadDshSessionsNormalized(dshHome);
  } catch {
    return { tasks: [], modelThroughput: new Map(), executionProfile: emptyProfile };
  }
  const tasks = [];
  const modelAgg = new Map();
  const toolAgg = new Map();
  const tb = { ttftMs: 0, reasoningMs: 0, textMs: 0, toolArgMs: 0, toolsMs: 0, wallMs: 0, calls: 0, toolCalls: 0 };
  const ob = { answerTokens: 0, reasoningTokens: 0, toolCallTokens: 0 };
  let mainCount = 0, subagentCount = 0, mainTokens = 0, subagentTokens = 0;
  let ctxSum = 0, ctxN = 0, ctxPeak = 0;

  for (const item of rows) {
    const s = item?.session;
    if (!s || s.blank) continue;
    const tl = s.timeline || {};
    const timing = tl.timing || {};
    const daysObj = s.activity?.days;
    const matchedModels = new Set();
    if (tl.model) matchedModels.add(String(tl.model));

    let tokens = 0, allDaysTokens = 0, input = 0, output = 0, cacheRead = 0, cacheWrite = 0;
    let requests = 0, turns = 0, toolCalls = 0, toolsMs = 0, wallMs = 0, matched = false;

    if (daysObj && typeof daysObj === 'object' && Object.keys(daysObj).length > 0) {
      for (const [day, stats] of Object.entries(daysObj)) {
        const dayTok = n(stats?.tokens);
        allDaysTokens += dayTok;
        if (!inDateRange(day, sinceDate, untilDate)) continue;
        matched = true;
        tokens += dayTok;
        requests += n(stats?.requests);
        turns += n(stats?.turns);
        toolCalls += n(stats?.toolCalls);
        toolsMs += n(stats?.toolsMs);
        wallMs += n(stats?.wallMs);
        if (stats?.cost && typeof stats.cost === 'object') {
          for (const models of Object.values(stats.cost)) {
            if (!models || typeof models !== 'object') continue;
            for (const [modelName, tiers] of Object.entries(models)) {
              matchedModels.add(modelName);
              for (const bucket of Object.values(tiers || {})) {
                input += n(bucket?.uncached);
                cacheRead += n(bucket?.cacheRead);
                cacheWrite += n(bucket?.cacheWrite);
                output += n(bucket?.output);
              }
            }
          }
        }
      }
    } else {
      const updatedDay = dateFromEpochMs(s.updatedAt);
      if (inDateRange(updatedDay, sinceDate, untilDate)) {
        matched = true;
        tokens = n(tl.total);
        allDaysTokens = tokens;
        turns = n(tl.turns);
        requests = n(timing.calls);
        toolCalls = n(timing.toolCalls);
        toolsMs = n(timing.toolsMs);
        wallMs = n(timing.wallMs);
      }
    }

    if (!matched || (tokens <= 0 && requests <= 0)) continue;
    const modelLabel = tl.model || [...matchedModels][0] || '—';
    if (model && model !== 'all' && modelLabel !== model && !matchedModels.has(model)) continue;

    const totalTok = tokens || (input + output + cacheRead + cacheWrite);
    const ratio = allDaysTokens > 0 ? Math.min(1, Math.max(0.05, tokens / allDaysTokens)) : 1;

    const speedTokens = n(timing.speedTokens) || (n(tl.generatedAnswerTokens) + n(tl.generatedReasoning) + n(tl.generatedCallTokens));
    const speedMs = n(timing.speedMs) || n(timing.genMs);
    const ttftMs = n(timing.ttftMs);
    const calls = n(timing.calls) || requests;
    const outputTps = speedMs > 0 && speedTokens > 0 ? speedTokens / (speedMs / 1000) : null;
    const avgTtftMs = calls > 0 && ttftMs > 0 ? ttftMs / calls : null;

    if (tl.model && speedMs > 0 && speedTokens > 0) {
      const mKey = String(tl.model);
      const cur = modelAgg.get(mKey) || { model: mKey, client: 'dsh', speedTokens: 0, speedMs: 0, ttftMs: 0, calls: 0 };
      cur.speedTokens += speedTokens * ratio;
      cur.speedMs += speedMs * ratio;
      cur.ttftMs += ttftMs * ratio;
      cur.calls += calls * ratio;
      modelAgg.set(mKey, cur);
    }

    tb.ttftMs += n(timing.ttftMs) * ratio;
    tb.reasoningMs += n(timing.reasoningMs) * ratio;
    tb.textMs += n(timing.textMs) * ratio;
    tb.toolArgMs += n(timing.toolArgMs) * ratio;
    tb.toolsMs += (toolsMs || n(timing.toolsMs) * ratio);
    tb.wallMs += (wallMs || n(timing.wallMs) * ratio);
    tb.calls += requests || Math.round(n(timing.calls) * ratio);
    tb.toolCalls += toolCalls || Math.round(n(timing.toolCalls) * ratio);

    ob.answerTokens += Math.round(n(tl.generatedAnswerTokens) * ratio);
    ob.reasoningTokens += Math.round(n(tl.generatedReasoning) * ratio);
    ob.toolCallTokens += Math.round(n(tl.generatedCallTokens) * ratio);

    if (timing.tools && typeof timing.tools === 'object') {
      for (const [toolName, tStat] of Object.entries(timing.tools)) {
        const tc = Math.max(0, Math.round(n(tStat?.calls) * ratio));
        const tm = n(tStat?.ms) * ratio;
        if (tc <= 0 && tm <= 0) continue;
        const prev = toolAgg.get(toolName) || { name: toolName, calls: 0, totalMs: 0 };
        prev.calls += tc || 1;
        prev.totalMs += tm;
        toolAgg.set(toolName, prev);
      }
    }

    const isSubagent = Boolean(s.parentSession || (s.origin && s.origin !== 'main'));
    if (isSubagent) {
      subagentCount++;
      subagentTokens += totalTok;
    } else {
      mainCount++;
      mainTokens += totalTok;
    }

    const ctxWin = n(tl.contextWindow);
    const ctxCur = n(tl.current);
    const contextRatio = ctxWin > 0 && ctxCur > 0 ? Math.min(1, ctxCur / ctxWin) : null;
    if (contextRatio != null) {
      ctxSum += contextRatio;
      ctxN++;
      if (contextRatio > ctxPeak) ctxPeak = contextRatio;
    }

    const ws = normalizeWorkspace(s.cwd);
    tasks.push({
      id: String(s.id || ''),
      client: 'dsh',
      title: String(s.title || tl.lastUser || s.id || 'DSH Session'),
      cwd: s.cwd ? String(s.cwd) : '',
      workspaceKey: ws.workspaceKey,
      workspaceLabel: ws.workspaceLabel,
      origin: s.origin || 'main',
      isSubagent,
      parentId: s.parentSession || null,
      model: modelLabel,
      updatedAt: n(s.updatedAt),
      totalTokens: totalTok,
      input,
      output,
      cacheRead,
      cacheWrite,
      reasoning: Math.round(n(tl.generatedReasoning) * ratio),
      turns,
      steps: n(tl.steps),
      contextRatio,
      requests,
      toolCalls,
      wallMs,
      toolsMs,
      speedMs,
      speedTokens,
      outputTps,
      avgTtftMs,
    });
  }

  const modelThroughput = new Map();
  for (const [mKey, agg] of modelAgg) {
    modelThroughput.set(mKey, {
      client: 'dsh',
      model: mKey,
      tokensPerSec: agg.speedMs > 0 ? agg.speedTokens / (agg.speedMs / 1000) : null,
      msPer1KTokens: agg.speedTokens > 0 ? agg.speedMs / (agg.speedTokens / 1000) : null,
      avgTtftMs: agg.calls > 0 && agg.ttftMs > 0 ? agg.ttftMs / agg.calls : null,
      totalDurationMs: agg.speedMs,
      timedTokens: agg.speedTokens,
      sampleCount: Math.round(agg.calls),
      source: 'dsh-context',
    });
  }

  const topTools = [...toolAgg.values()]
    .map(t => ({ ...t, totalMs: Math.round(t.totalMs), avgMs: t.calls > 0 ? Math.round(t.totalMs / t.calls) : 0 }))
    .sort((a, b) => (b.totalMs - a.totalMs) || (b.calls - a.calls))
    .slice(0, 12);

  return {
    tasks,
    modelThroughput,
    executionProfile: {
      timingBreakdown: {
        ttftMs: Math.round(tb.ttftMs),
        reasoningMs: Math.round(tb.reasoningMs),
        textMs: Math.round(tb.textMs),
        toolArgMs: Math.round(tb.toolArgMs),
        toolsMs: Math.round(tb.toolsMs),
        wallMs: Math.round(tb.wallMs),
        calls: Math.round(tb.calls),
        toolCalls: Math.round(tb.toolCalls),
      },
      outputBreakdown: ob,
      topTools,
      sessionOrigins: {
        mainCount,
        subagentCount,
        mainTokens,
        subagentTokens,
        avgContextRatio: ctxN > 0 ? ctxSum / ctxN : null,
        peakContextRatio: ctxN > 0 ? ctxPeak : null,
      },
    },
  };
}

const STREAM_CHUNK_BYTES = 262144;
const SEEK_THRESHOLD_BYTES = 512 * 1024;
const SEEK_BACKOFF_BYTES = 262144;
const HEAD_KEEP_BYTES = 8192;
const TAIL_KEEP_BYTES = 8192;

const NEEDLE_TOKEN_COUNT = Buffer.from('"token_count"');
const NEEDLE_TURN_CONTEXT = Buffer.from('"turn_context"');
const NEEDLE_PLANNER = Buffer.from('"PLANNER_RESPONSE"');
const NEEDLE_GENERIC = Buffer.from('"GENERIC"');
const NEEDLE_USER_INPUT = Buffer.from('"USER_INPUT"');

const CODEX_TS_RE = /"timestamp"\s*:\s*"([^"]+)"/;
const AGY_TS_RE = /"created_at"\s*:\s*"([^"]+)"/;

async function mapWithConcurrency(items, limit, fn) {
  if (!items.length) return [];
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * O(log N) binary search to locate a byte offset slightly before `targetMs`
 * in an append-ordered JSONL file without scanning earlier gigabyte history.
 */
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
        if (nl < 0) {
          pos += 65536;
          continue;
        }
        start = nl + 1;
      }
      const text = probe.subarray(start, bytesRead).toString('utf8');
      const m = text.match(tsRegex);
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

/**
 * Zero-O(N^2) raw-Buffer JSONL streamer:
 * - Filters lines on raw Buffer via native C++ `includes()` before UTF-8 decoding.
 * - Caps buffered line memory at `maxLineBytes` (retains only head+tail for oversized lines).
 * - Returning `false` from `onLine` / `onOversizedLine` stops reading immediately.
 */
async function streamFilteredJsonlLines(fh, fileSize, startOffset, {
  needles = [],
  maxLineBytes = 65536,
  onLine,
  onOversizedLine,
} = {}) {
  let pos = Math.max(0, startOffset);
  let skipPartialFirstLine = startOffset > 0;
  const chunk = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_BYTES, Math.max(1, fileSize - pos)));

  let lineParts = [];
  let lineLen = 0;
  let oversized = false;
  let headBuf = null;
  let tailBuf = Buffer.alloc(0);

  const resetLine = () => {
    lineParts = [];
    lineLen = 0;
    oversized = false;
    headBuf = null;
    tailBuf = Buffer.alloc(0);
  };

  const appendOversizedTail = seg => {
    if (seg.length >= TAIL_KEEP_BYTES) {
      tailBuf = Buffer.from(seg.subarray(seg.length - TAIL_KEEP_BYTES));
    } else if (tailBuf.length + seg.length <= TAIL_KEEP_BYTES) {
      tailBuf = tailBuf.length > 0 ? Buffer.concat([tailBuf, seg]) : Buffer.from(seg);
    } else {
      const keepPrev = TAIL_KEEP_BYTES - seg.length;
      tailBuf = Buffer.concat([tailBuf.subarray(tailBuf.length - keepPrev), seg]);
    }
  };

  const promoteOversized = seg => {
    oversized = true;
    if (lineParts.length > 0) {
      const joined = Buffer.concat(lineParts);
      const needMore = Math.max(0, HEAD_KEEP_BYTES - joined.length);
      headBuf = needMore > 0 ? Buffer.concat([joined, seg.subarray(0, needMore)]) : joined.subarray(0, HEAD_KEEP_BYTES);
    } else {
      headBuf = Buffer.from(seg.subarray(0, Math.min(HEAD_KEEP_BYTES, seg.length)));
    }
    lineParts = [];
    lineLen = 0;
    appendOversizedTail(seg);
  };

  const appendSegment = seg => {
    if (seg.length === 0) return;
    if (oversized) {
      appendOversizedTail(seg);
    } else if (lineLen + seg.length <= maxLineBytes) {
      lineParts.push(Buffer.from(seg));
      lineLen += seg.length;
    } else {
      promoteOversized(seg);
    }
  };

  const emitBufferLine = buf => {
    if (buf.length === 0) return true;
    if (needles.length > 0 && !needles.some(nb => buf.includes(nb))) return true;
    return onLine ? onLine(buf.toString('utf8')) !== false : true;
  };

  const emitOversized = () => {
    if (!onOversizedLine || !headBuf) return true;
    if (needles.length > 0 && !needles.some(nb => headBuf.includes(nb) || tailBuf.includes(nb))) return true;
    return onOversizedLine(headBuf.toString('utf8'), tailBuf.toString('utf8')) !== false;
  };

  const flushLine = () => {
    let keepGoing = true;
    if (oversized) {
      keepGoing = emitOversized();
    } else if (lineParts.length > 0) {
      keepGoing = emitBufferLine(lineParts.length === 1 ? lineParts[0] : Buffer.concat(lineParts));
    }
    resetLine();
    return keepGoing;
  };

  while (pos < fileSize) {
    const toRead = Math.min(chunk.length, fileSize - pos);
    const { bytesRead } = await fh.read(chunk, 0, toRead, pos);
    if (bytesRead <= 0) break;
    pos += bytesRead;

    let cursor = 0;
    if (skipPartialFirstLine) {
      const nl = chunk.subarray(0, bytesRead).indexOf(0x0a);
      if (nl < 0) continue;
      cursor = nl + 1;
      skipPartialFirstLine = false;
    }

    while (cursor < bytesRead) {
      const nl = chunk.subarray(cursor, bytesRead).indexOf(0x0a);
      if (nl < 0) {
        appendSegment(chunk.subarray(cursor, bytesRead));
        break;
      }
      const lineEnd = cursor + nl;
      const seg = chunk.subarray(cursor, lineEnd);
      if (!oversized && lineParts.length === 0) {
        // Zero-copy fast path for complete lines inside the current chunk.
        if (seg.length > maxLineBytes) {
          if (onOversizedLine) {
            const h = seg.subarray(0, HEAD_KEEP_BYTES);
            const t = seg.subarray(Math.max(0, seg.length - TAIL_KEEP_BYTES));
            if (needles.length === 0 || needles.some(nb => h.includes(nb) || t.includes(nb))) {
              if (onOversizedLine(h.toString('utf8'), t.toString('utf8')) === false) return pos;
            }
          }
        } else if (!emitBufferLine(seg)) {
          return pos;
        }
      } else {
        appendSegment(seg);
        if (!flushLine()) return pos;
      }
      cursor = lineEnd + 1;
    }
  }

  if (!skipPartialFirstLine) flushLine();
  return pos;
}

function normalizeCodexUsage(usage) {
  const rawIn = n(usage?.input_tokens);
  const cacheRead = n(usage?.cached_input_tokens);
  const cacheWrite = n(usage?.cache_write_input_tokens);
  const rawOut = n(usage?.output_tokens);
  const reasoning = n(usage?.reasoning_output_tokens);
  const rawTotal = n(usage?.total_tokens) || (rawIn + cacheRead + cacheWrite + rawOut + reasoning);
  // Real Codex reports input_tokens inclusive of cached_input_tokens, and output_tokens inclusive of reasoning_output_tokens.
  const inclusiveAccounting = Math.abs((rawIn + rawOut + cacheWrite) - rawTotal) <= 4;
  const input = inclusiveAccounting && rawIn >= cacheRead ? Math.max(0, rawIn - cacheRead) : rawIn;
  const output = inclusiveAccounting && rawOut >= reasoning ? Math.max(0, rawOut - reasoning) : rawOut;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    reasoning,
    totalTokens: input + output + cacheRead + cacheWrite + reasoning,
  };
}

function isSameCodexUsage(a, b) {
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

const ROLLOUT_RE = /^rollout-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-\d{2}-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_[0-9a-f-]{36})?$/i;

function pickJsonStringField(rawText, key) {
  const m = rawText.match(new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`));
  if (!m) return '';
  try { return JSON.parse(`"${m[1]}"`); } catch { return m[1]; }
}

function extractFirstUserPrompt(text) {
  const m = text.match(/"type"\s*:\s*"user_message"\s*,\s*"message"\s*:\s*"((?:[^"\\]|\\.){2,360})/);
  if (m) {
    try {
      const clean = JSON.parse(`"${m[1]}"`).replace(/\s+/g, ' ').trim();
      if (clean) return clean.length > 76 ? clean.slice(0, 75) + '…' : clean;
    } catch { /* ignore */ }
  }
  return '';
}

async function parseCodexHeadCached(file, fh, st) {
  const cached = codexHeadCache.get(file);
  if (cached && cached.size <= st.size) return cached.meta;

  const baseName = path.basename(file, '.jsonl');
  const fm = baseName.match(ROLLOUT_RE);
  const meta = {
    sessionId: fm ? fm[6] : baseName,
    cwd: '',
    baseModel: 'codex',
    isSubagent: false,
    subRole: '',
    firstPrompt: '',
    forked: /_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(baseName),
    hhmm: fm ? `${fm[4]}:${fm[5]}` : '',
  };

  const headLen = Math.min(131072, st.size);
  if (headLen > 0) {
    const headBuf = Buffer.allocUnsafe(headLen);
    const { bytesRead } = await fh.read(headBuf, 0, headLen, 0);
    const headText = headBuf.subarray(0, bytesRead).toString('utf8');
    const headLines = headText.split(/\r?\n/);
    const firstLine = headLines[0] || '';
    try {
      const parsed = JSON.parse(firstLine);
      const p = parsed?.payload || {};
      meta.sessionId = p.id || p.session_id || meta.sessionId;
      if (p.cwd) meta.cwd = String(p.cwd);
      if (p.model) meta.baseModel = String(p.model);
      if (p.forked_from_id) meta.forked = true;
      if (p.source && typeof p.source === 'object' && p.source.subagent) {
        meta.isSubagent = true;
        const sp = p.source.subagent.thread_spawn || p.source.subagent;
        meta.subRole = sp?.agent_nickname || sp?.agent_role || (typeof sp?.other === 'string' ? sp.other : '');
      }
    } catch {
      const idMatch = firstLine.match(/"id"\s*:\s*"([0-9a-f-]{36})"/i);
      if (idMatch) meta.sessionId = idMatch[1];
      meta.cwd = pickJsonStringField(firstLine, 'cwd');
      meta.isSubagent = /"subagent"\s*:/.test(firstLine);
      if (firstLine.includes('"forked_from_id"')) meta.forked = true;
    }
    if (meta.baseModel === 'codex') {
      for (let i = 1; i < headLines.length; i++) {
        const hl = headLines[i];
        if (!hl || !hl.includes('"turn_context"')) continue;
        try {
          const tc = JSON.parse(hl);
          const m = tc?.payload?.model || tc?.payload?.model_name;
          if (typeof m === 'string' && m.trim()) { meta.baseModel = m.trim(); break; }
        } catch {
          const m = pickJsonStringField(hl, 'model') || pickJsonStringField(hl, 'model_name');
          if (m && m.trim()) { meta.baseModel = m.trim(); break; }
        }
      }
    }
    meta.firstPrompt = extractFirstUserPrompt(headText);
  }

  codexHeadCache.set(file, { size: st.size, meta });
  if (codexHeadCache.size > 300) codexHeadCache.delete(codexHeadCache.keys().next().value);
  return meta;
}

async function parseCodexRolloutCached(file, { dirDateFallback = '', sinceDate = null, untilDate = null } = {}) {
  const st = await fs.stat(file);
  const sig = `${st.size}:${st.mtimeMs}`;
  const cacheKey = `${file}\0${sinceDate || ''}\0${untilDate || ''}`;
  const hit = codexRolloutCache.get(cacheKey);
  if (hit && hit.sig === sig) return hit.parsed;

  const baseName = path.basename(file, '.jsonl');
  const fm = baseName.match(ROLLOUT_RE);
  const fallbackDate = dirDateFallback || (fm ? `${fm[1]}-${fm[2]}-${fm[3]}` : dateFromEpochMs(st.mtimeMs));
  const sinceMs = sinceDate ? Date.parse(`${sinceDate}T00:00:00`) : null;
  const untilEndMs = untilDate ? Date.parse(`${untilDate}T23:59:59.999`) : null;

  const fh = await fs.open(file, 'r');
  try {
    const head = await parseCodexHeadCached(file, fh, st);
    const startOffset = (sinceMs && !Number.isNaN(sinceMs))
      ? await seekJsonlTimestampOffset(fh, st.size, sinceMs, CODEX_TS_RE)
      : 0;

    let currentModel = head.baseModel || 'codex';
    if (startOffset > 0) {
      const blockBytes = 262144;
      const bBuf = Buffer.allocUnsafe(Math.min(blockBytes, startOffset));
      let end = startOffset;
      for (let i = 0; i < 4 && end > 0; i++) {
        const begin = Math.max(0, end - blockBytes);
        const { bytesRead } = await fh.read(bBuf, 0, end - begin, begin);
        if (bytesRead <= 0) break;
        const chunk = bBuf.subarray(0, bytesRead);
        const idx = chunk.lastIndexOf(NEEDLE_TURN_CONTEXT);
        if (idx >= 0) {
          const lineStart = chunk.lastIndexOf(0x0a, idx) + 1;
          const nlAfter = chunk.indexOf(0x0a, idx);
          const line = chunk.subarray(lineStart, nlAfter >= 0 ? nlAfter : bytesRead).toString('utf8').trim();
          try {
            const tc = JSON.parse(line);
            if (tc?.type === 'turn_context') {
              const m = tc?.payload?.model || tc?.payload?.model_name;
              if (typeof m === 'string' && m.trim()) { currentModel = m.trim(); break; }
            }
          } catch {
            const m = pickJsonStringField(line, 'model') || pickJsonStringField(line, 'model_name');
            if (m && m.trim()) { currentModel = m.trim(); break; }
          }
        }
        end = begin > 0 ? Math.min(end - 1, begin + 64) : 0;
      }
    }
    let updatedAt = st.mtimeMs;
    let prevTotal = null;
    const byDay = new Map();
    const byHourModel = new Map();

    await streamFilteredJsonlLines(fh, st.size, startOffset, {
      needles: [NEEDLE_TOKEN_COUNT, NEEDLE_TURN_CONTEXT],
      maxLineBytes: 65536,
      onLine(rawLine) {
        const line = rawLine.trim();
        if (!line) return true;
        let parsed;
        try { parsed = JSON.parse(line); } catch { return true; }

        if (parsed?.type === 'turn_context') {
          const m = parsed?.payload?.model || parsed?.payload?.model_name;
          if (typeof m === 'string' && m) currentModel = m;
          return true;
        }
        if (parsed?.payload?.type !== 'token_count') return true;
        const info = parsed?.payload?.info;
        if (!info || typeof info !== 'object') return true;

        const evMs = (parsed.timestamp ? Date.parse(parsed.timestamp) : 0) || st.mtimeMs;
        if (evMs > updatedAt) updatedAt = evMs;
        if (untilEndMs && !Number.isNaN(untilEndMs) && evMs > untilEndMs + 3600000) return false;

        let delta = null;
        if (info.total_token_usage && typeof info.total_token_usage === 'object') {
          const curTotal = normalizeCodexUsage(info.total_token_usage);
          if (prevTotal) {
            if (isSameCodexUsage(curTotal, prevTotal)) return true;
            if (curTotal.totalTokens > prevTotal.totalTokens) {
              const input = Math.max(0, curTotal.input - prevTotal.input);
              const output = Math.max(0, curTotal.output - prevTotal.output);
              const cacheRead = Math.max(0, curTotal.cacheRead - prevTotal.cacheRead);
              const cacheWrite = Math.max(0, curTotal.cacheWrite - prevTotal.cacheWrite);
              const reasoning = Math.max(0, curTotal.reasoning - prevTotal.reasoning);
              delta = {
                input, output, cacheRead, cacheWrite, reasoning,
                totalTokens: input + output + cacheRead + cacheWrite + reasoning,
              };
            } else if (info.last_token_usage && typeof info.last_token_usage === 'object') {
              delta = normalizeCodexUsage(info.last_token_usage);
            } else if (curTotal.totalTokens < prevTotal.totalTokens && !head.forked) {
              delta = curTotal;
            } else {
              prevTotal = curTotal;
              return true;
            }
          } else {
            if (info.last_token_usage && typeof info.last_token_usage === 'object') {
              const lastNorm = normalizeCodexUsage(info.last_token_usage);
              prevTotal = curTotal;
              if (lastNorm.totalTokens <= 0) return true;
              delta = lastNorm;
            } else if (startOffset === 0 && !head.forked) {
              delta = curTotal;
            } else {
              // Jumped into middle of large/forked rollout without prior baseline: record baseline only (never dump 500M+ cumulative).
              prevTotal = curTotal;
              return true;
            }
          }
          prevTotal = curTotal;
        } else if (info.last_token_usage && typeof info.last_token_usage === 'object') {
          delta = normalizeCodexUsage(info.last_token_usage);
        }
        if (!delta || delta.totalTokens <= 0) return true;

        const dh = localDateHourFromMs(evMs) || (fallbackDate ? { date: fallbackDate, hour: '00:00', key: `${fallbackDate} 00:00` } : null);
        if (!dh || !inDateRange(dh.date, sinceDate, untilDate)) return true;

        const dCur = byDay.get(dh.date) || {
          input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, turns: 0, lastAt: 0,
        };
        dCur.input += delta.input;
        dCur.output += delta.output;
        dCur.cacheRead += delta.cacheRead;
        dCur.cacheWrite += delta.cacheWrite;
        dCur.reasoning += delta.reasoning;
        dCur.totalTokens += delta.totalTokens;
        dCur.turns += 1;
        if (evMs > dCur.lastAt) dCur.lastAt = evMs;
        byDay.set(dh.date, dCur);

        const activeModel = currentModel || head.baseModel || 'codex';
        const hmKey = `${dh.key}\0${activeModel}`;
        const hCur = byHourModel.get(hmKey) || {
          hour: dh.key,
          date: dh.date,
          model: activeModel,
          input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, turns: 0,
        };
        hCur.input += delta.input;
        hCur.output += delta.output;
        hCur.cacheRead += delta.cacheRead;
        hCur.cacheWrite += delta.cacheWrite;
        hCur.reasoning += delta.reasoning;
        hCur.turns += 1;
        byHourModel.set(hmKey, hCur);
        return true;
      },
    });

    const parsedOut = {
      sessionId: head.sessionId,
      cwd: head.cwd,
      model: head.baseModel,
      currentModel,
      isSubagent: head.isSubagent,
      subRole: head.subRole,
      firstPrompt: head.firstPrompt,
      hhmm: head.hhmm,
      updatedAt,
      byDay,
      byHourModel,
    };
    codexRolloutCache.set(cacheKey, { sig, parsed: parsedOut });
    if (codexRolloutCache.size > 300) codexRolloutCache.delete(codexRolloutCache.keys().next().value);
    return parsedOut;
  } finally {
    await fh.close();
  }
}

/** Extract Codex thread deltas and hourly buckets directly from rollout JSONLs (incremental byte-offset cache). */
export async function loadCodexTasks({ codexHome, sinceDate = null, untilDate = null, maxFiles = 80 } = {}) {
  if (!codexHome) return [];
  let titles = new Map();
  try {
    titles = await readCodexIndexCached(path.join(codexHome, 'session_index.jsonl'));
  } catch { /* no session_index */ }

  const sinceMs = sinceDate ? Date.parse(sinceDate + 'T00:00:00') : null;
  const untilMs = untilDate ? Date.parse(untilDate + 'T00:00:00') : null;
  const mtimeFloorMs = (sinceMs && !Number.isNaN(sinceMs)) ? sinceMs - 86400000 : null;
  const folderCeilStr = (untilMs && !Number.isNaN(untilMs))
    ? dateFromEpochMs(untilMs + 86400000)
    : null;
  const folderFloorStr = (sinceMs && !Number.isNaN(sinceMs))
    ? dateFromEpochMs(sinceMs - 86400000)
    : null;

  const sessionsRoot = path.join(codexHome, 'sessions');
  const candidates = [];
  let years = [];
  try { years = await fs.readdir(sessionsRoot, { withFileTypes: true }); } catch { years = []; }
  for (const y of years) {
    if (!y.isDirectory() || !/^\d{4}$/.test(y.name)) continue;
    let months = [];
    try { months = await fs.readdir(path.join(sessionsRoot, y.name), { withFileTypes: true }); } catch { continue; }
    for (const m of months) {
      if (!m.isDirectory() || !/^\d{2}$/.test(m.name)) continue;
      let days = [];
      try { days = await fs.readdir(path.join(sessionsRoot, y.name, m.name), { withFileTypes: true }); } catch { continue; }
      for (const d of days) {
        if (!d.isDirectory() || !/^\d{2}$/.test(d.name)) continue;
        const dirDate = `${y.name}-${m.name}-${d.name}`;
        if (folderCeilStr && dirDate > folderCeilStr) continue;
        const dir = path.join(sessionsRoot, y.name, m.name, d.name);
        let names = [];
        try { names = await fs.readdir(dir); } catch { continue; }
        const inFolderWindow = (!folderFloorStr || dirDate >= folderFloorStr) && (!folderCeilStr || dirDate <= folderCeilStr);
        for (const name of names) {
          if (!name.endsWith('.jsonl')) continue;
          const file = path.join(dir, name);
          let st;
          try { st = await fs.stat(file); } catch { continue; }
          if (mtimeFloorMs !== null && !inFolderWindow && st.mtimeMs < mtimeFloorMs) continue;
          candidates.push({ file, dirDate, mtimeMs: st.mtimeMs });
        }
      }
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const files = candidates.slice(0, maxFiles);

  const tasks = [];
  const hourlyEntries = [];
  await mapWithConcurrency(files, 4, async ({ file, dirDate }) => {
    try {
      const rec = await parseCodexRolloutCached(file, { dirDateFallback: dirDate, sinceDate, untilDate });
      if (!rec || !rec.byDay.size) return;

      let input = 0, output = 0, cacheRead = 0, cacheWrite = 0, reasoning = 0, totalTokens = 0, turns = 0, lastAt = 0;
      for (const [day, dStat] of rec.byDay.entries()) {
        if (!inDateRange(day, sinceDate, untilDate)) continue;
        input += dStat.input;
        output += dStat.output;
        cacheRead += dStat.cacheRead;
        cacheWrite += dStat.cacheWrite;
        reasoning += dStat.reasoning;
        totalTokens += dStat.totalTokens;
        turns += dStat.turns;
        if (dStat.lastAt > lastAt) lastAt = dStat.lastAt;
      }
      if (totalTokens <= 0) return;

      for (const hRow of rec.byHourModel.values()) {
        if (!inDateRange(hRow.date, sinceDate, untilDate)) continue;
        hourlyEntries.push({
          hour: hRow.hour,
          clients: ['codex'],
          models: [hRow.model],
          input: hRow.input,
          output: hRow.output,
          cacheRead: hRow.cacheRead,
          cacheWrite: hRow.cacheWrite,
          reasoning: hRow.reasoning,
          messageCount: Math.max(1, hRow.turns),
          turnCount: Math.max(1, hRow.turns),
          cost: 0,
        });
      }

      const idxMeta = titles.get(rec.sessionId);
      const finalUpdatedAt = lastAt || Math.max(idxMeta?.updatedAt || 0, rec.updatedAt || 0);
      const ws = normalizeWorkspace(rec.cwd);
      const fallbackParts = [
        rec.isSubagent ? (rec.subRole ? `Subagent (${rec.subRole})` : 'Subagent') : 'Codex',
        ws.workspaceLabel || null,
        rec.hhmm || null,
        rec.sessionId.slice(0, 8),
      ].filter(Boolean);
      const title = idxMeta?.title || rec.firstPrompt || fallbackParts.join(' · ');

      tasks.push({
        id: rec.sessionId,
        client: 'codex',
        title,
        cwd: rec.cwd,
        workspaceKey: ws.workspaceKey,
        workspaceLabel: ws.workspaceLabel,
        origin: rec.isSubagent ? 'subagent' : 'main',
        isSubagent: rec.isSubagent,
        parentId: null,
        model: rec.currentModel || rec.model || 'codex',
        updatedAt: finalUpdatedAt,
        totalTokens,
        input,
        output,
        cacheRead,
        cacheWrite,
        reasoning,
        turns,
        steps: turns,
        contextRatio: null,
        requests: turns,
        toolCalls: 0,
        wallMs: 0,
        toolsMs: 0,
        speedMs: 0,
        speedTokens: 0,
        outputTps: null,
        avgTtftMs: null,
      });
    } catch { /* unreadable session file */ }
  });

  Object.defineProperty(tasks, 'hourlyEntries', { value: hourlyEntries, enumerable: false });
  return tasks;
}

function decodeWorkspaceUri(uri) {
  if (typeof uri !== 'string' || !uri.startsWith('file://')) return '';
  try { return fileURLToPath(uri); } catch { return ''; }
}

function parseTimestampMs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val > 1e12 ? val : val * 1000;
  }
  if (typeof val === 'string' && val.trim()) {
    const asNum = Number(val);
    if (Number.isFinite(asNum) && asNum > 0) return asNum > 1e12 ? asNum : asNum * 1000;
    const parsed = Date.parse(val);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

export async function readAntigravitySummariesCached(agyRoot) {
  const dbPath = path.join(agyRoot, 'conversation_summaries.db');
  let stMain;
  try { stMain = await fs.stat(dbPath); } catch { return new Map(); }
  let walMtime = 0;
  try { walMtime = (await fs.stat(`${dbPath}-wal`)).mtimeMs; } catch { /* ignore */ }
  const sig = `${stMain.size}:${stMain.mtimeMs}:${walMtime}`;
  const hit = agySummaryDbCache.get(dbPath);
  if (hit && hit.sig === sig) return hit.byId;

  const byId = new Map();
  let db = null;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(dbPath, { readOnly: true });
    const stmt = db.prepare(
      'SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth, agent_name FROM conversation_summaries',
    );
    for (const r of stmt.iterate()) {
      const cid = String(r?.conversation_id || '');
      if (!cid) continue;
      let cwd = '';
      if (typeof r.workspace_uris === 'string' && r.workspace_uris.trim()) {
        try {
          const uris = JSON.parse(r.workspace_uris);
          if (Array.isArray(uris)) cwd = uris.map(decodeWorkspaceUri).find(Boolean) || '';
        } catch { /* ignore */ }
      }
      let title = String(r.title || '').trim();
      if (!title && r.preview) {
        const firstLine = String(r.preview).replace(/<[^>]+>/g, ' ').split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
        title = firstLine.length > 72 ? `${firstLine.slice(0, 71)}…` : firstLine;
      }
      const isSubagent = Boolean(r.parent_conversation_id) || Number(r.nesting_depth || 0) > 0;
      const agentName = String(r.agent_name || '').trim();
      byId.set(cid, {
        title,
        cwd,
        steps: n(r.step_count),
        updatedAt: parseTimestampMs(r.last_modified_time),
        isSubagent,
        parentId: r.parent_conversation_id ? String(r.parent_conversation_id) : null,
        agentName,
      });
    }
  } catch { /* node:sqlite unavailable or DB busy */ }
  finally {
    try { db?.close(); } catch { /* ignore */ }
  }

  agySummaryDbCache.set(dbPath, { sig, byId });
  if (agySummaryDbCache.size > 6) agySummaryDbCache.delete(agySummaryDbCache.keys().next().value);
  return byId;
}

function extractOversizedNumber(text, key) {
  const m = text.match(new RegExp(`"${key}"\\s*:\\s*(\\d+)`));
  return m ? Number(m[1]) : 0;
}

function extractOversizedAgyStep(headStr, tailStr) {
  const combo = `${headStr}\n${tailStr}`;
  const type = pickJsonStringField(headStr, 'type') || pickJsonStringField(tailStr, 'type');
  if (!type) return null;
  return {
    type,
    created_at: pickJsonStringField(combo, 'created_at'),
    completed_at: pickJsonStringField(combo, 'completed_at'),
    model: pickJsonStringField(combo, 'model'),
    input_tokens: extractOversizedNumber(combo, 'input_tokens'),
    cache_read_tokens: extractOversizedNumber(combo, 'cache_read_tokens'),
    output_tokens: extractOversizedNumber(combo, 'output_tokens'),
  };
}

async function readAntigravityTranscriptTelemetryCached(agyRoot, conversationId, { sinceDate = null, untilDate = null } = {}) {
  const logFile = path.join(agyRoot, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  let st;
  try { st = await fs.stat(logFile); } catch { return null; }
  const sig = `${st.size}:${st.mtimeMs}`;
  const cacheKey = `${logFile}\0${sinceDate || ''}\0${untilDate || ''}`;
  const hit = agyTranscriptCache.get(cacheKey);
  if (hit && hit.sig === sig) return hit.parsed;

  const sinceMs = sinceDate ? Date.parse(`${sinceDate}T00:00:00`) : null;
  const untilEndMs = untilDate ? Date.parse(`${untilDate}T23:59:59.999`) : null;
  const byDay = new Map();
  const hourlyMap = new Map();

  // Online 2-step sliding-window throughput estimator (O(1) RAM — avoids retaining steps[] for all lines)
  let speedTokens = 0, speedMs = 0, sampleCount = 0;
  const tpByModel = new Map();
  let prevCreatedAtMs = 0;
  let pendingPlanner = null;

  const recordTp = (output, model, dtMs) => {
    if (dtMs < 250 || dtMs > 180000) return;
    const impliedTps = output / (dtMs / 1000);
    if (impliedTps < 1 || impliedTps > 600) return;
    speedTokens += output;
    speedMs += dtMs;
    sampleCount += 1;
    const cModel = canonAgyModel(model);
    const mNames = new Set([cModel, model].filter(Boolean));
    for (const mName of mNames) {
      const mCur = tpByModel.get(mName) || { tokens: 0, ms: 0, calls: 0 };
      mCur.tokens += output;
      mCur.ms += dtMs;
      mCur.calls += 1;
      tpByModel.set(mName, mCur);
    }
  };

  const flushPendingPlanner = nextStep => {
    if (!pendingPlanner) return;
    let dtMs = 0;
    if (nextStep && nextStep.type === 'GENERIC' && nextStep.createdAtMs > pendingPlanner.createdAtMs) {
      dtMs = nextStep.createdAtMs - pendingPlanner.createdAtMs;
    } else if (pendingPlanner.prevCreatedAtMs > 0 && pendingPlanner.createdAtMs > pendingPlanner.prevCreatedAtMs) {
      const cand = pendingPlanner.createdAtMs - pendingPlanner.prevCreatedAtMs;
      if (cand >= 400 && cand <= 120000) dtMs = cand;
    }
    if (dtMs > 0) recordTp(pendingPlanner.output, pendingPlanner.model, dtMs);
    pendingPlanner = null;
  };

  const handleAgyObj = obj => {
    if (!obj || typeof obj !== 'object') return true;
    const step = {
      type: String(obj.type || ''),
      createdAtMs: parseTimestampMs(obj.created_at),
      completedAtMs: parseTimestampMs(obj.completed_at),
      model: String(obj.model || ''),
      output: n(obj.output_tokens),
    };
    if (step.createdAtMs > 0 && untilEndMs && !Number.isNaN(untilEndMs) && step.createdAtMs > untilEndMs + 3600000) {
      return false;
    }

    flushPendingPlanner(step);
    if (step.type === 'PLANNER_RESPONSE' && step.output > 0 && step.createdAtMs > 0) {
      if (step.completedAtMs > step.createdAtMs) {
        recordTp(step.output, step.model, step.completedAtMs - step.createdAtMs);
      } else {
        pendingPlanner = { output: step.output, createdAtMs: step.createdAtMs, model: step.model, prevCreatedAtMs };
      }
    }
    prevCreatedAtMs = step.createdAtMs;

    if (step.type !== 'PLANNER_RESPONSE') return true;
    const input = n(obj.input_tokens);
    const cacheRead = n(obj.cache_read_tokens);
    const output = step.output;
    const tok = input + cacheRead + output;
    if (step.createdAtMs <= 0 || tok <= 0) return true;

    const dh = localDateHourFromMs(step.createdAtMs);
    if (!dh || !inDateRange(dh.date, sinceDate, untilDate)) return true;

    const cModel = canonAgyModel(step.model) || step.model || 'antigravity';
    const dCur = byDay.get(dh.date) || {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, messages: 0, lastAt: 0, byModel: new Map(),
    };
    dCur.input += input;
    dCur.output += output;
    dCur.cacheRead += cacheRead;
    dCur.totalTokens += tok;
    dCur.messages += 1;
    if (step.createdAtMs > dCur.lastAt) dCur.lastAt = step.createdAtMs;
    dCur.byModel.set(cModel, (dCur.byModel.get(cModel) || 0) + tok);
    byDay.set(dh.date, dCur);

    const hKey = `${dh.key}\0${cModel}`;
    const hCur = hourlyMap.get(hKey) || {
      hour: dh.key,
      date: dh.date,
      model: cModel,
      input: 0,
      output: 0,
      cacheRead: 0,
      messages: 0,
    };
    hCur.input += input;
    hCur.output += output;
    hCur.cacheRead += cacheRead;
    hCur.messages += 1;
    hourlyMap.set(hKey, hCur);
    return true;
  };

  const fh = await fs.open(logFile, 'r');
  try {
    const startOffset = (sinceMs && !Number.isNaN(sinceMs))
      ? await seekJsonlTimestampOffset(fh, st.size, sinceMs, AGY_TS_RE)
      : 0;
    await streamFilteredJsonlLines(fh, st.size, startOffset, {
      needles: [NEEDLE_PLANNER, NEEDLE_GENERIC, NEEDLE_USER_INPUT],
      maxLineBytes: 65536,
      onLine(rawLine) {
        const line = rawLine.trim();
        if (!line) return true;
        try { return handleAgyObj(JSON.parse(line)); } catch { return true; }
      },
      onOversizedLine(headStr, tailStr) {
        const obj = extractOversizedAgyStep(headStr, tailStr);
        return obj ? handleAgyObj(obj) : true;
      },
    });
  } finally {
    await fh.close();
  }

  flushPendingPlanner(null);
  const parsed = {
    mtimeMs: st.mtimeMs,
    byDay,
    hourly: [...hourlyMap.values()],
    speedTokens,
    speedMs,
    sampleCount,
    byModel: tpByModel,
  };
  agyTranscriptCache.set(cacheKey, { sig, parsed });
  if (agyTranscriptCache.size > 400) agyTranscriptCache.delete(agyTranscriptCache.keys().next().value);
  return parsed;
}

/** Combine local full-transcript Antigravity telemetry + conversation_summaries.db with optional tokscale session cost hints. */
export async function loadAntigravityTasks({ homeRoot, sinceDate = null, untilDate = null, model = 'all', agySessions = null } = {}) {
  const agyRoot = path.join(homeRoot, '.gemini', 'antigravity');
  const summaryById = await readAntigravitySummariesCached(agyRoot);

  const hasSessionsObj = Boolean(agySessions && typeof agySessions === 'object');
  const isExactToday = Boolean(hasSessionsObj && sinceDate && sinceDate === untilDate && sinceDate === agySessions.todayDate && Array.isArray(agySessions.todayEntries));
  const rawRows = !hasSessionsObj
    ? []
    : isExactToday
      ? agySessions.todayEntries
      : (Array.isArray(agySessions.monthEntries) ? agySessions.monthEntries : (Array.isArray(agySessions.todayEntries) ? agySessions.todayEntries : []));

  // Deduplicate legacy `antigravity` if `antigravity-extension` is present
  const hasExt = rawRows.some(r => r?.client === 'antigravity-extension');
  const bySession = new Map();

  for (const r of rawRows) {
    if (!r || (r.client === 'antigravity' && hasExt)) continue;
    const sid = String(r.sessionId || '').trim();
    if (!sid) continue;
    const rModel = String(r.model || '');
    if (model && model !== 'all' && rModel !== model) continue;

    const input = n(r.input);
    const output = n(r.output);
    const cacheRead = n(r.cacheRead);
    const cacheWrite = n(r.cacheWrite);
    const reasoning = n(r.reasoning);
    const rowTok = input + output + cacheRead + cacheWrite + reasoning;
    if (rowTok <= 0) continue;

    const cur = bySession.get(sid) || {
      id: sid,
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0,
      cost: 0, messages: 0, bestModel: rModel, bestModelTok: 0, modelSet: new Set(),
    };
    cur.input += input;
    cur.output += output;
    cur.cacheRead += cacheRead;
    cur.cacheWrite += cacheWrite;
    cur.reasoning += reasoning;
    cur.totalTokens += rowTok;
    cur.cost += n(r.cost);
    cur.messages += n(r.messageCount);
    if (rModel) cur.modelSet.add(rModel);
    if (rowTok > cur.bestModelTok) {
      cur.bestModelTok = rowTok;
      cur.bestModel = rModel;
    }
    bySession.set(sid, cur);
  }

  // Discover candidate sessions from both tokscale session hints and local conversation_summaries.db
  const sinceMs = sinceDate ? Date.parse(sinceDate + 'T00:00:00') : null;
  const floorMs = (sinceMs && !Number.isNaN(sinceMs)) ? sinceMs - 86400000 : 0;
  const candidateIds = new Set(bySession.keys());
  const localRecent = [...summaryById.entries()]
    .filter(([, meta]) => !floorMs || (meta.updatedAt || 0) >= floorMs)
    .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))
    .slice(0, 40);
  for (const [cid] of localRecent) candidateIds.add(cid);

  if (!candidateIds.size) return [];

  // Stream local transcripts with binary timestamp seek + zero-copy Buffer filtering
  const timingBySid = new Map();
  await mapWithConcurrency([...candidateIds], 6, async cid => {
    try {
      const tm = await readAntigravityTranscriptTelemetryCached(agyRoot, cid, { sinceDate, untilDate });
      if (tm) timingBySid.set(cid, tm);
    } catch { /* ignore unreadable transcript */ }
  });

  const agyModelAgg = new Map();
  const agyHourlyEntries = [];
  const tasks = [];

  for (const sid of candidateIds) {
    const agg = bySession.get(sid) || null;
    const meta = summaryById.get(sid) || null;
    const tm = timingBySid.get(sid) || null;
    const hasNativeDays = Boolean(tm && tm.byDay && tm.byDay.size > 0);

    let input = 0, output = 0, cacheRead = 0, cacheWrite = 0, reasoning = 0, windowTokens = 0, messages = 0, updatedAt = meta?.updatedAt || tm?.mtimeMs || 0;
    let cost = 0;
    let bestModel = agg?.bestModel || '';
    let bestModelTok = 0;
    const modelSet = new Set(agg?.modelSet ? [...agg.modelSet] : []);

    if (hasNativeDays) {
      const useModelFilter = Boolean(model && model !== 'all');
      if (useModelFilter) {
        for (const hRow of tm.hourly) {
          if (!inDateRange(hRow.date, sinceDate, untilDate)) continue;
          const hm = canonAgyModel(hRow.model);
          if (hm !== model && hRow.model !== model) continue;
          input += hRow.input;
          output += hRow.output;
          cacheRead += hRow.cacheRead;
          messages += hRow.messages;
          windowTokens += hRow.input + hRow.output + hRow.cacheRead;
          modelSet.add(hm || hRow.model);
        }
        bestModel = model;
        bestModelTok = windowTokens;
      } else {
        const modelTotals = new Map();
        for (const [day, dStat] of tm.byDay.entries()) {
          if (!inDateRange(day, sinceDate, untilDate)) continue;
          input += dStat.input;
          output += dStat.output;
          cacheRead += dStat.cacheRead;
          messages += dStat.messages;
          windowTokens += dStat.totalTokens;
          if (dStat.lastAt > updatedAt) updatedAt = dStat.lastAt;
          for (const [mName, mTok] of dStat.byModel.entries()) {
            const nextTok = (modelTotals.get(mName) || 0) + mTok;
            modelTotals.set(mName, nextTok);
            modelSet.add(mName);
            if (nextTok > bestModelTok) {
              bestModelTok = nextTok;
              bestModel = mName;
            }
          }
        }
      }
      if (windowTokens <= 0) continue;

      if (agg && agg.totalTokens > 0 && agg.cost > 0) {
        if (isExactToday && Math.abs(windowTokens - agg.totalTokens) / agg.totalTokens < 0.15) {
          cost = agg.cost;
        } else {
          cost = agg.cost * Math.min(1, windowTokens / agg.totalTokens);
        }
      }

      const unitRate = windowTokens > 0 && cost > 0 ? cost / windowTokens : (agg && agg.totalTokens > 0 && agg.cost > 0 ? agg.cost / agg.totalTokens : 0);
      for (const hRow of tm.hourly) {
        if (!inDateRange(hRow.date, sinceDate, untilDate)) continue;
        if (model && model !== 'all' && canonAgyModel(hRow.model) !== model && hRow.model !== model) continue;
        const hTok = hRow.input + hRow.output + hRow.cacheRead;
        agyHourlyEntries.push({
          hour: hRow.hour,
          clients: ['antigravity'],
          models: [hRow.model],
          input: hRow.input,
          output: hRow.output,
          cacheRead: hRow.cacheRead,
          cacheWrite: 0,
          reasoning: 0,
          messageCount: hRow.messages,
          turnCount: hRow.messages,
          cost: hTok * unitRate,
        });
      }
    } else {
      // Fallback when transcript.jsonl is absent (e.g. antigravity-cli or DB-only unit tests)
      if (!agg) continue;
      if (!isExactToday && (sinceDate || untilDate)) {
        const dayStr = dateFromEpochMs(updatedAt);
        if (!dayStr || !inDateRange(dayStr, sinceDate, untilDate)) continue;
      }
      input = agg.input;
      output = agg.output;
      cacheRead = agg.cacheRead;
      cacheWrite = agg.cacheWrite;
      reasoning = agg.reasoning;
      windowTokens = agg.totalTokens;
      cost = agg.cost;
      messages = agg.messages;
      bestModel = agg.bestModel;
      bestModelTok = agg.bestModelTok;
    }

    const speedTokens = tm?.speedTokens || 0;
    const speedMs = tm?.speedMs || 0;
    const outputTps = speedMs > 0 && speedTokens > 0 ? speedTokens / (speedMs / 1000) : null;

    if (tm?.byModel) {
      for (const [mName, stat] of tm.byModel.entries()) {
        const cur = agyModelAgg.get(mName) || { tokens: 0, ms: 0, calls: 0 };
        cur.tokens += stat.tokens;
        cur.ms += stat.ms;
        cur.calls += stat.calls;
        agyModelAgg.set(mName, cur);
      }
      if (bestModel && speedTokens > 0 && speedMs > 0 && !tm.byModel.has(bestModel) && bestModelTok >= windowTokens * 0.5) {
        const fbKey = `__fb\0${bestModel}`;
        const cur = agyModelAgg.get(fbKey) || { tokens: 0, ms: 0, calls: 0 };
        cur.tokens += speedTokens;
        cur.ms += speedMs;
        cur.calls += tm.sampleCount || 1;
        agyModelAgg.set(fbKey, cur);
      }
    }

    const cwd = meta?.cwd || '';
    const ws = normalizeWorkspace(cwd);
    const isSubagent = Boolean(meta?.isSubagent);
    const fallbackTitle = [
      isSubagent ? (meta?.agentName ? `Subagent (${meta.agentName})` : 'Subagent') : 'Antigravity',
      ws.workspaceLabel || null,
      sid.slice(0, 8),
    ].filter(Boolean).join(' · ');
    const modelDisplay = modelSet.size > 1 ? `${bestModel} +${modelSet.size - 1}` : (bestModel || 'antigravity');

    tasks.push({
      id: sid,
      client: 'antigravity',
      title: meta?.title || fallbackTitle,
      cwd,
      workspaceKey: ws.workspaceKey,
      workspaceLabel: ws.workspaceLabel,
      origin: isSubagent ? 'subagent' : 'main',
      isSubagent,
      parentId: meta?.parentId || null,
      model: modelDisplay,
      updatedAt,
      totalTokens: windowTokens,
      cost,
      input,
      output,
      cacheRead,
      cacheWrite,
      reasoning,
      turns: messages,
      steps: meta?.steps || 0,
      contextRatio: null,
      requests: messages,
      toolCalls: 0,
      wallMs: 0,
      toolsMs: 0,
      speedMs,
      speedTokens,
      outputTps,
      avgTtftMs: null,
    });
  }

  tasks.sort((a, b) => (b.totalTokens - a.totalTokens) || (b.updatedAt - a.updatedAt));

  const agyModelThroughput = new Map();
  for (const [rawKey, stat] of agyModelAgg.entries()) {
    if (rawKey.startsWith('__fb\0')) continue;
    if (!(stat.ms > 0 && stat.tokens > 0)) continue;
    const tpObj = {
      client: 'antigravity',
      model: rawKey,
      tokensPerSec: stat.tokens / (stat.ms / 1000),
      msPer1KTokens: stat.ms / (stat.tokens / 1000),
      avgTtftMs: null,
      totalDurationMs: stat.ms,
      timedTokens: stat.tokens,
      sampleCount: Math.round(stat.calls),
      outputNormalized: true,
      source: 'agy-transcript',
    };
    agyModelThroughput.set(`antigravity\0${rawKey}`, tpObj);
    agyModelThroughput.set(rawKey, tpObj);
  }
  for (const [rawKey, stat] of agyModelAgg.entries()) {
    if (!rawKey.startsWith('__fb\0') || !(stat.ms > 0 && stat.tokens > 0)) continue;
    const mKey = rawKey.slice(5);
    if (agyModelThroughput.has(`antigravity\0${mKey}`)) continue;
    const tpObj = {
      client: 'antigravity',
      model: mKey,
      tokensPerSec: stat.tokens / (stat.ms / 1000),
      msPer1KTokens: stat.ms / (stat.tokens / 1000),
      avgTtftMs: null,
      totalDurationMs: stat.ms,
      timedTokens: stat.tokens,
      sampleCount: Math.round(stat.calls),
      outputNormalized: true,
      source: 'agy-transcript',
    };
    agyModelThroughput.set(`antigravity\0${mKey}`, tpObj);
    agyModelThroughput.set(mKey, tpObj);
  }

  Object.defineProperty(tasks, 'modelThroughput', { value: agyModelThroughput, enumerable: false });
  Object.defineProperty(tasks, 'hourlyEntries', { value: agyHourlyEntries, enumerable: false });
  return tasks;
}

export function aggregateTaskWorkspaces(tasks) {
  const wsMap = new Map();
  const wsFold = k => (process.platform === 'win32' ? String(k).toLowerCase() : String(k));
  for (const tk of (Array.isArray(tasks) ? tasks : [])) {
    if (!tk.workspaceKey) continue;
    const mk = wsFold(tk.workspaceKey);
    const cur = wsMap.get(mk) || {
      workspaceKey: tk.workspaceKey,
      label: tk.workspaceLabel || tk.workspaceKey,
      totalTokens: 0,
      cost: 0,
      taskCount: 0,
      clients: new Set(),
      byClient: {},
      tokensByType: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    };
    // Align task's workspaceKey onto the canonical merged key so client-side filtering matches all merged sessions
    tk.workspaceKey = cur.workspaceKey;
    const tTok = n(tk.totalTokens);
    cur.totalTokens += tTok;
    cur.cost += n(tk.cost);
    cur.taskCount += 1;
    if (tk.client) {
      cur.clients.add(tk.client);
      cur.byClient[tk.client] = (cur.byClient[tk.client] || 0) + tTok;
    }
    cur.tokensByType.input += n(tk.input);
    cur.tokensByType.output += n(tk.output);
    cur.tokensByType.cacheRead += n(tk.cacheRead);
    cur.tokensByType.cacheWrite += n(tk.cacheWrite);
    cur.tokensByType.reasoning += n(tk.reasoning);
    wsMap.set(mk, cur);
  }
  return [...wsMap.values()]
    .map(w => ({ ...w, clients: [...w.clients] }))
    .sort((a, b) => b.totalTokens - a.totalTokens);
}

/**
 * Enrich pre-aggregated NativeIndexer SQLite session rows with titles/metadata
 * from tiny mtime-cached local indexes (`session_index.jsonl`, `conversation_summaries.db`),
 * completely eliminating raw gigabyte `.jsonl` / `transcript.jsonl` streaming on dashboard renders.
 */
export async function buildTasksFromSqliteSessions(sessionRows, { codexHome = null, agyRoot = null } = {}) {
  const rows = Array.isArray(sessionRows) ? sessionRows : [];
  if (!rows.length) return [];

  let needCodex = false;
  let needAgy = false;
  for (const r of rows) {
    if (r?.client === 'codex') needCodex = true;
    else if (r?.client === 'antigravity') needAgy = true;
    if (needCodex && needAgy) break;
  }

  const [codexTitles, agySummaries] = await Promise.all([
    needCodex && codexHome
      ? readCodexIndexCached(path.join(codexHome, 'session_index.jsonl')).catch(() => new Map())
      : Promise.resolve(new Map()),
    needAgy && agyRoot
      ? readAntigravitySummariesCached(agyRoot).catch(() => new Map())
      : Promise.resolve(new Map()),
  ]);

  const tasks = [];
  for (const r of rows) {
    const sid = String(r?.sessionId || '');
    const client = String(r?.client || '');
    if (!sid || !client) continue;
    const totalTokens = n(r.totalTokens);
    if (totalTokens <= 0) continue;

    let title = '';
    let cwd = String(r.workspace || '');
    let isSubagent = false;
    let parentId = null;
    let steps = 0;
    let updatedAt = n(r.lastUpdatedMs);

    if (client === 'codex') {
      const idxMeta = codexTitles.get(sid) || null;
      const ws = normalizeWorkspace(cwd);
      title = idxMeta?.title || (ws.workspaceLabel ? `Codex · ${ws.workspaceLabel} · ${sid.slice(0, 8)}` : `Codex · ${sid.slice(0, 8)}`);
      if (idxMeta?.updatedAt && idxMeta.updatedAt > updatedAt) updatedAt = idxMeta.updatedAt;
    } else if (client === 'antigravity') {
      const meta = agySummaries.get(sid) || null;
      if (!cwd && meta?.cwd) cwd = meta.cwd;
      const ws = normalizeWorkspace(cwd);
      isSubagent = Boolean(meta?.isSubagent);
      parentId = meta?.parentId || null;
      steps = n(meta?.steps);
      const fallbackTitle = [
        isSubagent ? (meta?.agentName ? `Subagent (${meta.agentName})` : 'Subagent') : 'Antigravity',
        ws.workspaceLabel || null,
        sid.slice(0, 8),
      ].filter(Boolean).join(' · ');
      title = meta?.title || fallbackTitle;
      if (meta?.updatedAt && meta.updatedAt > updatedAt) updatedAt = meta.updatedAt;
    } else {
      const ws = normalizeWorkspace(cwd);
      title = [client, ws.workspaceLabel || null, sid.slice(0, 10)].filter(Boolean).join(' · ');
    }

    const ws = normalizeWorkspace(cwd);
    const messages = n(r.messages);
    const genMs = n(r.genMs);
    const ttftMs = n(r.ttftMs);
    const timedTokens = n(r.timedTokens);
    const timedCalls = n(r.timedCalls);
    const outputTps = (genMs > 0 && timedTokens > 0) ? (timedTokens / (genMs / 1000)) : null;
    const avgTtftMs = (ttftMs > 0 && timedCalls > 0) ? (ttftMs / timedCalls) : null;
    tasks.push({
      id: sid,
      client,
      title,
      cwd,
      workspaceKey: ws.workspaceKey,
      workspaceLabel: ws.workspaceLabel,
      origin: isSubagent ? 'subagent' : 'main',
      isSubagent,
      parentId,
      model: String(r.model || r.primaryModel || client),
      updatedAt,
      totalTokens,
      cost: n(r.cost),
      input: n(r.input),
      output: n(r.output),
      cacheRead: n(r.cacheRead),
      cacheWrite: n(r.cacheWrite),
      reasoning: n(r.reasoning),
      turns: messages,
      steps,
      contextRatio: null,
      requests: messages,
      toolCalls: 0,
      wallMs: genMs + ttftMs,
      toolsMs: 0,
      speedMs: genMs,
      speedTokens: timedTokens,
      outputTps,
      avgTtftMs,
    });
  }
  tasks.sort((a, b) => (b.totalTokens - a.totalTokens) || (b.updatedAt - a.updatedAt));
  return tasks;
}

async function runCollectTaskUsage({ client = 'all', model = 'all', sinceDate = null, untilDate = null, allowedClients = null, agySessions = null, home, env = process.env } = {}) {
  const defaultHome = process.platform === 'win32' && env.HOME && path.isAbsolute(env.HOME) ? env.HOME : os.homedir();
  const root = typeof home === 'string' && home.length > 0 ? home : defaultHome;
  const resolveDir = (envName, sub) => (!home && typeof env[envName] === 'string' && env[envName].trim()) ? env[envName] : path.join(root, sub);
  const dshHome = resolveDir('DSH_HOME', '.dsh');
  const codexHome = resolveDir('CODEX_HOME', '.codex');

  const wantDsh = client === 'all' ? (!allowedClients || allowedClients.has('dsh')) : client === 'dsh';
  const isRealHomeDsh = !home && (!env.DSH_HOME || path.resolve(dshHome) === path.resolve(path.join(root, '.dsh')));
  const wantCodex = (client === 'all' ? (!allowedClients || allowedClients.has('codex')) : client === 'codex')
    && Boolean(home || env.CODEX_HOME || isRealHomeDsh);
  const wantAgy = (client === 'all' ? (!allowedClients || allowedClients.has('antigravity')) : client === 'antigravity')
    && Boolean(home || isRealHomeDsh || agySessions);

  const [dshRes, codexTasks, agyTasks] = await Promise.all([
    wantDsh ? loadDshTasks({ dshHome, sinceDate, untilDate, model }) : Promise.resolve({ tasks: [], modelThroughput: new Map(), executionProfile: null }),
    wantCodex ? loadCodexTasks({ codexHome, sinceDate, untilDate }) : Promise.resolve([]),
    wantAgy ? loadAntigravityTasks({ homeRoot: root, sinceDate, untilDate, model, agySessions }) : Promise.resolve([]),
  ]);

  let tasks = [...dshRes.tasks, ...codexTasks, ...agyTasks];
  if (model && model !== 'all') {
    tasks = tasks.filter(t => t.model === model || String(t.model || '').startsWith(model + ' '));
  }
  tasks.sort((a, b) => (b.totalTokens - a.totalTokens) || (b.updatedAt - a.updatedAt));

  // Merge DSH + Antigravity model throughput (keyed by `client\0model` and fallback `model`)
  const mergedThroughput = new Map();
  if (agyTasks?.modelThroughput instanceof Map) {
    for (const [k, v] of agyTasks.modelThroughput.entries()) mergedThroughput.set(k, v);
  }
  for (const [k, v] of dshRes.modelThroughput.entries()) {
    mergedThroughput.set(`dsh\0${k}`, v);
    if (!mergedThroughput.has(k)) mergedThroughput.set(k, v);
  }

  // Use true event-level hourly buckets from native Antigravity transcripts & Codex rollouts
  // (never dump cumulative Codex session totals into a single updatedAt hour!).
  const intradayHourly = [
    ...(agyTasks?.hourlyEntries || []),
    ...(codexTasks?.hourlyEntries || []),
  ];

  const taskWorkspaces = aggregateTaskWorkspaces(tasks);

  return {
    tasks: tasks.slice(0, 48),
    totalTasks: tasks.length,
    taskWorkspaces,
    executionProfile: dshRes.executionProfile || null,
    modelThroughput: Object.fromEntries(mergedThroughput),
    intradayHourly,
  };
}

/** Collect merged per-task usage with 1.5s in-flight/TTL deduplication. */
export async function collectTaskUsage(args = {}) {
  const useCustomEnv = args.env && args.env !== process.env;
  if (useCustomEnv) return runCollectTaskUsage(args);
  const agyStamp = args.agySessions ? `${args.agySessions.todayAt || 0}:${args.agySessions.monthAt || 0}` : '0';
  const key = JSON.stringify([
    args.client || 'all',
    args.model || 'all',
    args.sinceDate || '',
    args.untilDate || '',
    args.allowedClients ? [...args.allowedClients].sort() : null,
    args.home || process.env.DSH_HOME || '',
    process.env.CODEX_HOME || '',
    agyStamp,
  ]);
  const hit = taskQueryMemo.get(key);
  if (hit && Date.now() - hit.at < 1500) return hit.promise;
  const promise = runCollectTaskUsage(args);
  const entry = { at: Date.now(), promise };
  taskQueryMemo.set(key, entry);
  if (taskQueryMemo.size > 32) taskQueryMemo.delete(taskQueryMemo.keys().next().value);
  const evict = setTimeout(() => {
    if (taskQueryMemo.get(key) === entry) taskQueryMemo.delete(key);
  }, 1500);
  evict.unref?.();
  promise.catch(() => {
    if (taskQueryMemo.get(key) === entry) taskQueryMemo.delete(key);
  });
  return promise;
}
