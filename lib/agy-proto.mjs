// Shared zero-dependency Antigravity model aliases, protobuf wire decoder,
// and streaming SQLite conversations/*.db reader (used by both NativeIndexer and agy-db-worker).
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export const AGY_MODEL_ALIASES = new Map([
  ['model_placeholder_m26', 'claude-opus-4-6'],
  ['model_placeholder_m35', 'claude-sonnet-4-6'],
  ['model_placeholder_m16', 'gemini-3.1-pro'],
  ['model_placeholder_m36', 'gemini-3.1-pro'],
  ['model_placeholder_m37', 'gemini-3.1-pro'],
  ['gemini-pro-default', 'gemini-3.1-pro'],
  ['gemini-pro-agent', 'gemini-3.1-pro'],
  ['model_placeholder_m18', 'gemini-3-flash-preview'],
  ['model_placeholder_m47', 'gemini-3-flash-preview'],
  ['model_placeholder_m84', 'gemini-3-flash-preview'],
  ['model_placeholder_m132', 'gemini-3.5-flash-high'],
  ['model_placeholder_m133', 'gemini-3.5-flash-high'],
  ['gemini-3-flash-agent', 'gemini-3.5-flash-high'],
  ['gemini-3-flash-b', 'gemini-3.5-flash-high'],
  ['gemini-3-flash-a', 'gemini-3.5-flash-high'],
  ['model_placeholder_m187', 'gemini-3.5-flash-extra-low'],
  ['model_placeholder_m20', 'gemini-3.5-flash-medium'],
  ['gemini-3.5-flash-low', 'gemini-3.5-flash-medium'],
  ['gemini-flash-worker-agy', 'gemini-4-hydrogen'],
  ['model_placeholder_m669', 'gemini-4-hydrogen'],
  ['gemini-pro-orchestrator-neon', 'gemini-4-neon'],
  ['model_placeholder_m532', 'gemini-4-neon'],
  ['model_placeholder_m533', 'gemini-4-neon'],
  ['model_placeholder_m534', 'gemini-4-neon'],
  ['model_placeholder_m535', 'gemini-4-neon'],
  ['model_placeholder_m537', 'gemini-4-neon'],
  ['gemini-pro-orchestrator-g1-pro', 'gemini-4-argon'],
  ['gemini-pro-orchestrator-argon', 'gemini-4-argon'],
  ['model_placeholder_m668', 'gemini-4-argon'],
  ['model_placeholder_m681', 'gemini-4-argon'],
  ['gemini-pro-orchestrator', 'gemini-4-carbon'],
  ['model_placeholder_m667', 'gemini-4-carbon'],
]);

export const AGY_DISPLAY_LABELS = new Map([
  ['Gemini 3.5 Flash (Low)', 'gemini-3.5-flash-extra-low'],
  ['Gemini 3.5 Flash (Medium)', 'gemini-3.5-flash-medium'],
  ['Gemini 3.5 Flash (High)', 'gemini-3.5-flash-high'],
]);

const n = v => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);

export function canonAgyModel(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  return s.replace(/(?<!-tiered)-(minimal|low|medium|high|xhigh)$/i, '');
}

export function isAgyRoutingLabel(raw) {
  return String(raw || '').trim().toLowerCase() === 'gemini-default';
}

export function resolveAgyModelAlias(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const mapped = AGY_MODEL_ALIASES.get(s.toLowerCase()) || s;
  return canonAgyModel(mapped) || mapped;
}

/** Compact 64-bit FNV-1a base36 digest (~12 chars) for deduplication ring buffers in state_json. */
export function compactHashId(str) {
  const s = String(str || '');
  if (s.length <= 13) return s;
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < s.length; i++) {
    h ^= BigInt(s.charCodeAt(i));
    h = BigInt.asUintN(64, h * 0x100000001b3n);
  }
  return h.toString(36);
}

const normWs = raw => (typeof raw === 'string' && raw
  ? raw.replace(/\\/g, '/').replace(/\/+$/, '').replace(/^[a-z]:(?=\/|$)/, m => m.toUpperCase())
  : '');

const decodeUri = uri => {
  if (typeof uri !== 'string' || !uri.startsWith('file://')) return '';
  try { return fileURLToPath(uri); } catch { return ''; }
};

function localDateHour(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  return {
    date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
    hour: `${String(d.getHours()).padStart(2, '0')}:00`,
  };
}

function readProtoVarint(buf, st) {
  let res = 0n;
  let shift = 0n;
  while (st.pos < buf.length) {
    const b = buf[st.pos++];
    res |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return res;
    shift += 7n;
    if (shift >= 64n) return null;
  }
  return null;
}

function iterProtoFields(buf, fn) {
  if (!buf || !buf.length) return;
  const st = { pos: 0 };
  while (st.pos < buf.length) {
    const tag = readProtoVarint(buf, st);
    if (tag === null) break;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (wire === 0) {
      const v = readProtoVarint(buf, st);
      if (v === null) break;
      if (fn(field, 0, v) === false) break;
    } else if (wire === 1) {
      if (st.pos + 8 > buf.length) break;
      const v = buf.subarray(st.pos, st.pos + 8);
      st.pos += 8;
      if (fn(field, 1, v) === false) break;
    } else if (wire === 2) {
      const lb = readProtoVarint(buf, st);
      if (lb === null) break;
      const len = Number(lb);
      if (!Number.isSafeInteger(len) || len < 0 || st.pos + len > buf.length) break;
      const v = buf.subarray(st.pos, st.pos + len);
      st.pos += len;
      if (fn(field, 2, v) === false) break;
    } else if (wire === 5) {
      if (st.pos + 4 > buf.length) break;
      st.pos += 4;
    } else {
      break;
    }
  }
}

export function protoMessageField(buf, targetField) {
  let out = null;
  iterProtoFields(buf, (f, wt, v) => {
    if (f === targetField && wt === 2) { out = v; return false; }
  });
  return out;
}

export function protoVarintField(buf, targetField) {
  let out = null;
  iterProtoFields(buf, (f, wt, v) => {
    if (f === targetField && wt === 0) { out = v; return false; }
  });
  return out;
}

export function protoStringField(buf, targetField) {
  const b = protoMessageField(buf, targetField);
  if (!b || !b.length) return '';
  return Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('utf8');
}

export function protoTimestampMs(buf) {
  if (!buf || !buf.length) return 0;
  const sec = protoVarintField(buf, 1);
  if (sec === null || sec <= 0n || sec > 9_000_000_000_000n) return 0;
  const ns = protoVarintField(buf, 2) ?? 0n;
  if (ns < 0n || ns > 999_999_999n) return 0;
  const ms = Number(sec) * 1000 + Math.floor(Number(ns) / 1_000_000);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

export function protoDurationMs(buf) {
  if (!buf || !buf.length) return 0;
  const sec = protoVarintField(buf, 1);
  const ns = protoVarintField(buf, 2) ?? 0n;
  const sNum = (sec !== null && sec >= 0n && sec <= 86_400n) ? Number(sec) : 0;
  const nNum = (ns >= 0n && ns <= 999_999_999n) ? Number(ns) : 0;
  const ms = Math.round(sNum * 1000 + nNum / 1_000_000);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function safeVarintNum(v) {
  if (v === null || v === undefined || v <= 0n) return 0;
  return v > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(v);
}

/**
 * Decode one Antigravity conversations/*.db file using streaming `.iterate()` so
 * protobuf BLOBs are discarded immediately per row (zero full-table BLOB retention in RAM).
 */
export function decodeAntigravityDb(job) {
  const { fp, cid, effectiveSize, effectiveMtimeMs, curState, hasCur = Boolean(curState), summaryWs } = job;
  let db = null;
  try {
    db = new DatabaseSync(fp, { readOnly: true, timeout: 2000 });
    const hasGen = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gen_metadata'").get();
    if (!hasGen) {
      return { ok: true, fp, effectiveSize, effectiveMtimeMs, byteOffset: 0, state: { hasGen: false }, rows: [], replace: !hasCur, unchanged: false };
    }
    const maxRow = db.prepare('SELECT MAX(idx) AS maxIdx FROM gen_metadata').get();
    const maxIdx = (maxRow && maxRow.maxIdx !== null && maxRow.maxIdx !== undefined) ? Number(maxRow.maxIdx) : null;
    const prevLastGen = Number.isInteger(curState?.lastGenIdx) ? curState.lastGenIdx : null;
    const canResume = Boolean(prevLastGen !== null && maxIdx !== null && maxIdx >= prevLastGen);

    if (canResume && maxIdx === prevLastGen) {
      return { ok: true, fp, effectiveSize, effectiveMtimeMs, byteOffset: maxIdx, state: curState, rows: [], replace: false, unchanged: true };
    }
    if (maxIdx === null) {
      return { ok: true, fp, effectiveSize, effectiveMtimeMs, byteOffset: 0, state: { lastGenIdx: null, lastStepIdx: -1 }, rows: [], replace: !canResume, unchanged: false };
    }

    let ws = canResume ? String(curState.workspace || '') : '';
    let createdMs = canResume ? n(curState.createdMs) : 0;
    if (!canResume) {
      try {
        const mRow = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
        if (mRow?.data) {
          createdMs = protoTimestampMs(protoMessageField(mRow.data, 2));
          const folder = protoMessageField(mRow.data, 1);
          const uri = folder ? protoStringField(folder, 1) : '';
          if (uri) ws = normWs(decodeUri(uri) || '');
        }
      } catch { /* optional */ }
      if (!ws) ws = summaryWs || '';
    }

    // Stream gen_metadata via .iterate() and extract ONLY lightweight scalars (freeing each BLOB immediately!)
    const byDisplay = new Map();
    if (canResume && curState.byDisplay && typeof curState.byDisplay === 'object') {
      for (const [k, v] of Object.entries(curState.byDisplay)) byDisplay.set(k, v === null ? null : String(v));
    }
    const distinct = new Set(canResume && Array.isArray(curState.distinct) ? curState.distinct.map(String) : []);
    const unresolvedLabels = [];
    const extracted = [];
    let needsSteps = false;

    const genStmt = canResume
      ? db.prepare('SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx')
      : db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx');
    const genIter = canResume ? genStmt.iterate(prevLastGen) : genStmt.iterate();
    for (const r of genIter) {
      const cm = protoMessageField(r.data, 1);
      if (!cm) continue;

      const raw19 = protoStringField(cm, 19).trim();
      const raw21 = protoStringField(cm, 21).trim();
      if (!raw19 || isAgyRoutingLabel(raw19)) {
        if (raw21) unresolvedLabels.push(raw21);
      } else {
        distinct.add(raw19);
        if (raw21) {
          if (!byDisplay.has(raw21)) {
            byDisplay.set(raw21, raw19);
          } else {
            const ex = byDisplay.get(raw21);
            if (ex !== null && ex !== raw19) {
              const c1 = AGY_MODEL_ALIASES.get(ex.toLowerCase()) || ex;
              const c2 = AGY_MODEL_ALIASES.get(raw19.toLowerCase()) || raw19;
              if (c1 !== c2) byDisplay.set(raw21, null);
            }
          }
        }
      }

      const usage = protoMessageField(cm, 4);
      if (!usage) continue;
      const inp = safeVarintNum(protoVarintField(usage, 2));
      const totalOut = safeVarintNum(protoVarintField(usage, 3));
      const cw = safeVarintNum(protoVarintField(usage, 4));
      const cr = safeVarintNum(protoVarintField(usage, 5));
      const reas = safeVarintNum(protoVarintField(usage, 9));
      const respOut = safeVarintNum(protoVarintField(usage, 10));
      const out = respOut > 0 ? respOut : (totalOut > 0 ? Math.max(0, totalOut - reas) : 0);
      if (inp + out + cr + cw + reas <= 0) continue;

      const rid = protoStringField(usage, 11).trim();
      const gen9 = protoMessageField(cm, 9);
      const embeddedTs = gen9 ? protoTimestampMs(protoMessageField(gen9, 4)) : 0;
      if (!embeddedTs) needsSteps = true;
      // Native Antigravity protobuf timing: cm.f11 = exact TTFT (step.t6 - step.t1), cm.f12 = exact streaming decode duration (step.t7 - step.t6)
      const ttftMs = protoDurationMs(protoMessageField(cm, 11));
      const decodeMs = protoDurationMs(protoMessageField(cm, 12));

      extracted.push({
        idx: (r.idx !== null && r.idx !== undefined) ? Number(r.idx) : null,
        inp, out, cr, cw, reas, rid, embeddedTs, raw19, raw21, ttftMs, decodeMs,
      });
    }

    const stepByResp = new Map();
    const stepByIdx = new Map();
    let lastStepIdx = canResume && Number.isInteger(curState?.lastStepIdx) ? curState.lastStepIdx : -1;
    if (needsSteps) {
      try {
        const stepStmt = canResume
          ? db.prepare('SELECT idx, metadata FROM steps WHERE idx > ? AND step_type = 15 AND metadata IS NOT NULL ORDER BY idx')
          : db.prepare('SELECT idx, metadata FROM steps WHERE step_type = 15 AND metadata IS NOT NULL ORDER BY idx');
        const stepIter = canResume ? stepStmt.iterate(lastStepIdx) : stepStmt.iterate();
        for (const s of stepIter) {
          if (s.idx !== null && s.idx !== undefined && Number(s.idx) > lastStepIdx) lastStepIdx = Number(s.idx);
          const ts = protoTimestampMs(protoMessageField(s.metadata, 1));
          if (ts > 0) {
            const m9 = protoMessageField(s.metadata, 9);
            const rid = m9 ? protoStringField(m9, 11).trim() : '';
            if (rid) stepByResp.set(rid, ts);
            const m20 = protoMessageField(s.metadata, 20);
            const gi = m20 ? protoVarintField(m20, 3) : null;
            if (gi !== null) stepByIdx.set(Number(gi), ts);
          }
        }
      } catch { /* optional steps table */ }
    }

    const resolvedMap = {};
    for (const [k, v] of byDisplay.entries()) if (v !== null) resolvedMap[k] = v;
    const allUnresolvedOk = unresolvedLabels.every(l => Object.prototype.hasOwnProperty.call(resolvedMap, l));
    const soleModel = (distinct.size === 1 && allUnresolvedOk) ? [...distinct][0] : null;

    // Normalize both legacy raw seenIds and compact hashed seenIds cleanly
    const seenList = canResume && Array.isArray(curState?.seenIds)
      ? curState.seenIds.map(id => compactHashId(id))
      : [];
    const seenSet = new Set(seenList);
    const agg = new Map();

    for (const item of extracted) {
      if (item.rid) {
        const hk = compactHashId(item.rid);
        if (seenSet.has(hk)) continue;
        seenSet.add(hk);
        seenList.push(hk);
      }

      const evMs = item.embeddedTs
        || (item.rid ? stepByResp.get(item.rid) : 0)
        || (item.idx !== null ? stepByIdx.get(item.idx) : 0)
        || createdMs
        || effectiveMtimeMs;
      const dh = localDateHour(evMs);
      if (!dh) continue;

      let modelRaw = '';
      if (item.raw19 && !isAgyRoutingLabel(item.raw19)) modelRaw = item.raw19;
      else if (item.raw21 && Object.prototype.hasOwnProperty.call(resolvedMap, item.raw21)) modelRaw = resolvedMap[item.raw21];
      else if (!item.raw21 && soleModel) modelRaw = soleModel;
      else if (item.raw21 && AGY_DISPLAY_LABELS.has(item.raw21)) modelRaw = AGY_DISPLAY_LABELS.get(item.raw21);
      else modelRaw = item.raw19 || 'antigravity';

      const model = resolveAgyModelAlias(modelRaw) || 'antigravity';
      const key = `${dh.date}\0${dh.hour}\0${model}`;
      const row = agg.get(key) || {
        date: dh.date, hour: dh.hour, model, workspace: ws, sessionId: cid,
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0,
        genMs: 0, ttftMs: 0, timedTokens: 0, timedCalls: 0,
      };
      row.input += item.inp; row.output += item.out; row.cacheRead += item.cr;
      row.cacheWrite += item.cw; row.reasoning += item.reas;
      row.messages += 1;
      const genTok = item.out + item.reas;
      if (genTok >= 20 && item.decodeMs >= 200 && item.decodeMs <= 600_000 && genTok * 1000 <= item.decodeMs * 5000) {
        row.genMs += item.decodeMs;
        row.timedTokens += genTok;
        row.timedCalls += 1;
        if (item.ttftMs > 0 && item.ttftMs <= 300_000) row.ttftMs += item.ttftMs;
      }
      agg.set(key, row);
    }

    return {
      ok: true,
      fp,
      effectiveSize,
      effectiveMtimeMs,
      byteOffset: maxIdx,
      state: {
        lastGenIdx: maxIdx,
        lastStepIdx,
        workspace: ws,
        createdMs,
        byDisplay: resolvedMap,
        distinct: [...distinct],
        seenIds: seenList.slice(-200),
      },
      rows: [...agg.values()],
      replace: !canResume,
      unchanged: false,
    };
  } catch (err) {
    return { ok: false, fp, error: err?.message || String(err) };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}
