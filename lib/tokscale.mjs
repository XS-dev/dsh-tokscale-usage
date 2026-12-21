// tokscale engine adapter: locate the native binary, run it, parse JSON.
// The plugin talks to the real junhoyeo/tokscale CLI (Rust engine). It never
// re-implements session parsing; tokscale owns collection, fork/subagent
// deduplication, compaction handling and token definitions.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EXE_NAME = process.platform === 'win32' ? 'tokscale.exe' : 'tokscale';
const MAX_STDOUT = 64 * 1024 * 1024; // 64 MiB guard; reports are far smaller.

function safeRealpath(p) {
  try { return fs.realpathSync(p); } catch { return p; }
}

// Bounded depth-first search for the platform native binary under a package
// root. tokscale ships it inside @tokscale/cli-<platform>/bin/.
function searchExe(dir, depth) {
  if (depth > 6) return null;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) {
    if (e.isFile() && e.name === EXE_NAME) return path.join(dir, e.name);
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (e.name.startsWith('cli-') || e.name === '@tokscale' || e.name === 'node_modules' || e.name === 'bin') {
      const hit = searchExe(path.join(dir, e.name), depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

function nativeExeFromShim(realShim) {
  const dir = path.dirname(realShim);
  const roots = [
    path.join(dir, 'node_modules', 'tokscale'),
    path.join(dir, '..', 'tokscale'),
    path.join(dir, 'node_modules', '@tokscale'),
    path.join(dir, '..', '@tokscale'),
  ];
  for (const root of roots) {
    const hit = searchExe(root, 0);
    if (hit) return hit;
  }
  return null;
}

function resolveBundledTokscaleExe(baseUrl = import.meta.url) {
  try {
    const req = createRequire(baseUrl);
    for (const pkg of ['@tokscale/cli/package.json', 'tokscale/package.json']) {
      try {
        const pkgJson = safeRealpath(req.resolve(pkg));
        const pkgDir = path.dirname(pkgJson);
        const candidates = [
          pkgDir,
          path.resolve(pkgDir, '..'),
          path.resolve(pkgDir, '..', '..'),
          path.resolve(pkgDir, 'node_modules', '@tokscale'),
        ];
        for (const root of candidates) {
          const hit = searchExe(root, 0);
          if (hit) return hit;
        }
      } catch { /* try next */ }
    }
    const selfRoot = path.resolve(path.dirname(fileURLToPath(baseUrl)), '..', 'node_modules');
    const localHit = searchExe(selfRoot, 0);
    if (localHit) return localHit;
  } catch { /* ignore */ }
  return null;
}

const resolveBinMemo = new Map();

export function resetTokscaleBinCache() {
  resolveBinMemo.clear();
}

// Resolve how to invoke tokscale. Preference: explicit config / env override,
// bundled @tokscale/cli dependency (zero-install for DSH users), PATH shim, then shell fallback.
export function resolveTokscaleBin(config = {}) {
  const explicit = config.tokscaleBin || process.env.TOKSCALE_BIN;
  if (explicit) return { kind: 'file', path: explicit, source: 'config' };

  const memoKey = `${process.env.PATH || ''}\0${process.env.PATHEXT || ''}`;
  const hit = resolveBinMemo.get(memoKey);
  if (hit) return hit;

  const remember = res => {
    resolveBinMemo.set(memoKey, res);
    if (resolveBinMemo.size > 16) resolveBinMemo.delete(resolveBinMemo.keys().next().value);
    return res;
  };

  const bundled = resolveBundledTokscaleExe();
  if (bundled) return remember({ kind: 'file', path: bundled, source: 'bundled-dep' });

  const locator = process.platform === 'win32' ? 'where' : 'which';
  let candidates = [];
  try {
    candidates = execFileSync(locator, ['tokscale'], { encoding: 'utf8', timeout: 8000, windowsHide: true })
      .split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  } catch { /* not on PATH */ }

  for (const cand of candidates) {
    const real = safeRealpath(cand);
    if (real.toLowerCase().endsWith('.exe')) return remember({ kind: 'file', path: real, source: 'path-exe' });
    const exe = nativeExeFromShim(real);
    if (exe) return remember({ kind: 'file', path: exe, source: 'path-native' });
  }
  // Last resort: let the shell resolve the shim (tokscale.cmd on Windows).
  if (candidates.length) return remember({ kind: 'shell', command: 'tokscale', source: 'path-shell' });
  return remember({ kind: 'shell', command: 'tokscale', source: 'fallback-shell' });
}

// Explicit list avoids tokscale's persistent defaultClients silently narrowing an
// unfiltered query. Keep in sync with the supported CLI's --help client values.
export const ALL_CLIENTS = 'opencode,claude,codex,cursor,gemini,amp,droid,openclaw,pi,kimi,qwen,roocode,kilocode,mux,kilo,crush,hermes,copilot,goose,codebuff,antigravity,zed,kiro,trae,warp,cline,9router,gjc,grok,jcode,commandcode,micode,antigravity-cli,junie,zcode,opencodereview,codebuddy,workbuddy,devin-cli,devin-desktop,senpi,augment,kimchi,reasonix,prime-agent,freebuff,cherrystudio,dsh,mcode,fx,omp,lmstudio,unsloth,hindsight,micode-desktop,muse,antigravity-extension,synthetic';

// Clients whose local stores commonly scan in ~20s+ vs sub-second core clients.
export const HEAVY_CLIENTS = new Set(['codex', 'antigravity-extension', 'openclaw']);
export const FAST_CLIENT_HINTS = ['dsh', 'antigravity-cli', 'opencode', 'claude', 'antigravity', 'zcode', 'cline'];

/** Normalize engine performance block into output-generation throughput metrics. */
export function extractPerformance(entry) {
  const perf = entry?.performance;
  if (!perf || typeof perf !== 'object') return null;
  const totalDurationMs = Number.isFinite(perf.totalDurationMs) ? perf.totalDurationMs : 0;
  let timedTokens = Number.isFinite(perf.timedTokens) ? perf.timedTokens : 0;
  let msPer1KTokens = Number.isFinite(perf.msPer1KTokens) && perf.msPer1KTokens > 0 ? perf.msPer1KTokens : null;

  // tokscale's native `timedTokens` sums ALL tokens (input + cacheRead + cacheWrite + output + reasoning),
  // inflating high-cache harnesses like Codex (98%+ cacheRead) to 5,000–35,000+ tok/s.
  // Rescale `timedTokens` to generated tokens (`output + reasoning`) whenever real token buckets are present.
  if (!perf.outputNormalized) {
    const promptTok = (Number(entry?.input) || 0) + (Number(entry?.cacheRead) || 0) + (Number(entry?.cacheWrite) || 0);
    const genTok = (Number(entry?.output) || 0) + (Number(entry?.reasoning) || 0);
    const allTok = promptTok + genTok;
    if (promptTok > 0 && allTok > 0 && timedTokens > 0 && timedTokens <= allTok * 1.02 && timedTokens > genTok * 1.05) {
      if (genTok <= 0) return null;
      const cov = Number.isFinite(perf.tokenCoverage) && perf.tokenCoverage > 0 && perf.tokenCoverage <= 1
        ? perf.tokenCoverage
        : Math.min(1, timedTokens / allTok);
      timedTokens = Math.round(genTok * cov);
      msPer1KTokens = totalDurationMs > 0 && timedTokens > 0 ? totalDurationMs / (timedTokens / 1000) : null;
    }
  }

  const tokensPerSec = totalDurationMs > 0 && timedTokens > 0
    ? timedTokens / (totalDurationMs / 1000)
    : msPer1KTokens ? 1000 / (msPer1KTokens / 1000) : null;
  if (tokensPerSec === null && msPer1KTokens === null) return null;
  return {
    msPer1KTokens,
    tokensPerSec,
    totalDurationMs,
    timedTokens,
    avgTtftMs: Number.isFinite(perf.avgTtftMs) && perf.avgTtftMs > 0 ? perf.avgTtftMs : null,
    outputNormalized: true,
    sampleCount: Number.isFinite(perf.sampleCount) ? perf.sampleCount : 0,
    tokenCoverage: Number.isFinite(perf.tokenCoverage) ? perf.tokenCoverage : null,
    source: 'tokscale',
  };
}

// Build argv for a report view. `sub` is '' (default report), 'monthly', 'hourly', 'graph', or 'time-metrics'.
export function buildArgs({ sub = '', client = 'dsh', range = 'month', since, until, home, groupBy = 'client,provider,model' } = {}) {
  const args = [];
  if (sub) args.push(sub);
  const selected = client === 'all' ? ALL_CLIENTS : client;
  if (typeof selected !== 'string' || !selected.split(',').every(c => /^[a-z0-9][a-z0-9-]*$/.test(c))) throw new Error('invalid tokscale client');
  for (const date of [since, until]) {
    if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date)) throw new Error('invalid tokscale date');
  }
  if (since && until && since > until) throw new Error('invalid tokscale date range');
  if (!['today', 'yesterday', 'days3', 'week', 'month', 'year', 'all'].includes(range)) throw new Error('invalid tokscale range');
  if (!['', 'hourly', 'monthly', 'graph', 'time-metrics'].includes(sub)) throw new Error('invalid tokscale subcommand');
  if (!['client,provider,model', 'workspace,model', 'client,model', 'client,session,model'].includes(groupBy)) throw new Error('invalid tokscale groupBy');
  args.push('-c', selected);
  // `tokscale graph` always emits JSON and does not accept `--json`.
  if (sub !== 'graph') args.push('--json');
  args.push('--no-spinner');
  if (!sub) {
    args.push('--group-by', groupBy);
    if (groupBy === 'workspace,model') args.push('--merge-worktrees');
  }
  if (since) args.push('--since', since);
  if (until) args.push('--until', until);
  if (!since && !until) {
    if (range === 'today') args.push('--today');
    else if (range === 'yesterday') args.push('--yesterday');
    else if (range === 'days3') {
      const fmtLocal = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const now = new Date();
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2);
      args.push('--since', fmtLocal(start), '--until', fmtLocal(now));
    }
    else if (range === 'week') args.push('--week');
    else if (range === 'month') args.push('--month');
    else if (range === 'year') args.push('--year', String(new Date().getFullYear()));
    // range === 'all' => no date filter (full scan; slow).
  }
  if (home) args.push('--home', home);
  return args;
}

// Run tokscale and parse its JSON stdout. Rejects on non-zero exit, timeout,
// abort, oversized output or invalid JSON. stderr is captured for diagnostics.
export function runTokscaleJson(bin, args, { signal, timeoutMs = 180000, env } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    const opts = { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...(env ? { env } : {}) };
    // A shell fallback must not interpret user-supplied paths as commands.
    if (bin.kind !== 'file' && args.some(a => /[\s"'&|<>^%!?`$()\r\n]/.test(String(a)))) {
      reject(new Error('unsafe argument for tokscale shell fallback; configure a native binary'));
      return;
    }
    try {
      child = bin.kind === 'file'
        ? spawn(bin.path, args, opts)
        : spawn(bin.command, args, { ...opts, shell: true });
    } catch (e) {
      reject(new Error('tokscale spawn failed: ' + e.message));
      return;
    }
    const stdoutChunks = [];
    let stdoutBytes = 0;
    let stderr = '', settled = false, terminationError = null;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err) reject(err); else resolve(val);
    };
    const kill = () => { try { if (child.pid) child.kill('SIGKILL'); } catch { /* already gone */ } };
    // Attach immediately after finish/kill are defined: an 'error' event with no
    // listener is re-raised as uncaughtException (e.g. ENOENT landing after an
    // abort already settled). finish() is idempotent, so late events are safe.
    child.on('error', e => { finish(new Error('tokscale spawn failed: ' + e.message)); });
    const stop = error => { if (!terminationError) terminationError = error; kill(); };
    const timer = setTimeout(() => stop(new Error(`tokscale timed out after ${timeoutMs}ms`)), timeoutMs);
    const onAbort = () => stop(new Error('tokscale run aborted'));
    if (signal) {
      if (signal.aborted) onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout.on('data', d => {
      const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
      stdoutBytes += buf.length;
      if (stdoutBytes > MAX_STDOUT) {
        stop(new Error('tokscale stdout exceeded 64 MiB'));
        return;
      }
      stdoutChunks.push(buf);
    });
    child.stderr.on('data', d => { if (stderr.length < 8192) stderr += d; });
    child.on('exit', () => { /* drain late events */ });
    child.on('close', code => {
      if (terminationError) { finish(terminationError); return; }
      if (code !== 0) {
        finish(new Error(`tokscale exited ${code}: ${stderr.trim().slice(0, 500) || '(no stderr)'}`));
        return;
      }
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      try { finish(null, JSON.parse(stdout)); }
      catch (e) { finish(new Error(`tokscale returned invalid JSON: ${e.message}; head=${stdout.slice(0, 200)}`)); }
    });
  });
}

const supportedClients = new Map();
export function clientsForBin(bin) {
  if (bin.kind !== 'file') throw new Error('all-client queries require a native tokscale binary to discover supported clients');
  let fingerprint;
  try { const stat = fs.statSync(bin.path); fingerprint = `${bin.path}:${stat.size}:${stat.mtimeMs}`; }
  catch (e) { throw new Error('cannot inspect tokscale binary: ' + e.message); }
  if (supportedClients.has(fingerprint)) return supportedClients.get(fingerprint);
  let help;
  try { help = execFileSync(bin.path, ['--help'], { encoding: 'utf8', timeout: 8000, windowsHide: true }); }
  catch (e) { throw new Error('cannot discover tokscale clients: ' + e.message); }
  const match = help.match(/--client\s+<[^>]+>[\s\S]*?\[possible values:\s*([^\]]+)\]/);
  const clients = match?.[1].split(',').map(s => s.trim());
  if (!clients?.length || !clients.every(c => /^[a-z0-9][a-z0-9-]*$/.test(c))) throw new Error('cannot discover supported tokscale clients from --help');
  const result = clients.join(',');
  supportedClients.set(fingerprint, result);
  return result;
}

function listCodexSessionDayDirs(sessionsRoot) {
  const dirs = [];
  let years;
  try { years = fs.readdirSync(sessionsRoot, { withFileTypes: true }); } catch { return dirs; }
  for (const y of years) {
    if (!y.isDirectory() || !/^\d{4}$/.test(y.name)) continue;
    const yPath = path.join(sessionsRoot, y.name);
    let months;
    try { months = fs.readdirSync(yPath, { withFileTypes: true }); } catch { continue; }
    for (const m of months) {
      if (!m.isDirectory() || !/^\d{2}$/.test(m.name)) continue;
      const mPath = path.join(yPath, m.name);
      let days;
      try { days = fs.readdirSync(mPath, { withFileTypes: true }); } catch { continue; }
      for (const d of days) {
        if (!d.isDirectory() || !/^\d{2}$/.test(d.name)) continue;
        dirs.push({
          date: `${y.name}-${m.name}-${d.name}`,
          relDir: path.join(y.name, m.name, d.name),
          fullDir: path.join(mPath, d.name),
        });
      }
    }
  }
  return dirs;
}

function syncHardlinkDir(stageDir, desiredMap) {
  fs.mkdirSync(stageDir, { recursive: true });
  const prune = (curDir, relPrefix) => {
    let entries;
    try { entries = fs.readdirSync(curDir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(curDir, e.name);
      const rel = relPrefix ? path.join(relPrefix, e.name) : e.name;
      if (e.isDirectory()) {
        prune(full, rel);
        try { if (fs.readdirSync(full).length === 0) fs.rmdirSync(full); } catch { /* ignore */ }
      } else if (!desiredMap.has(rel)) {
        try { fs.unlinkSync(full); } catch { /* ignore */ }
      }
    }
  };
  prune(stageDir, '');

  for (const [rel, srcMeta] of desiredMap) {
    const dstFile = path.join(stageDir, rel);
    fs.mkdirSync(path.dirname(dstFile), { recursive: true });
    let keep = false;
    try {
      const dstStat = fs.statSync(dstFile);
      keep = (dstStat.ino && srcMeta.ino && dstStat.ino === srcMeta.ino)
        || (dstStat.size === srcMeta.size && Math.abs(dstStat.mtimeMs - srcMeta.mtimeMs) < 2);
    } catch { /* missing */ }
    if (keep) continue;
    try { fs.unlinkSync(dstFile); } catch { /* ignore */ }
    try { fs.linkSync(srcMeta.srcFile, dstFile); } catch { fs.copyFileSync(srcMeta.srcFile, dstFile); }
  }
}

const AGY_FAMILY_CLIENTS = new Set(['antigravity', 'antigravity-extension', 'antigravity-cli']);

function defaultHomeDir() {
  return process.platform === 'win32' && process.env.HOME && path.isAbsolute(process.env.HOME)
    ? process.env.HOME
    : os.homedir();
}

function resolveWindowBounds(viewOpts) {
  if (!viewOpts || viewOpts.range === 'all') return null;
  const fmtLocal = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const now = new Date();
  let sinceStr = viewOpts.since || null;
  let untilStr = viewOpts.until || null;
  if (!sinceStr && !untilStr) {
    if (viewOpts.range === 'today') { sinceStr = fmtLocal(now); untilStr = sinceStr; }
    else if (viewOpts.range === 'yesterday') { const y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1); sinceStr = fmtLocal(y); untilStr = sinceStr; }
    else if (viewOpts.range === 'days3') { sinceStr = fmtLocal(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2)); untilStr = fmtLocal(now); }
    else if (viewOpts.range === 'week') { sinceStr = fmtLocal(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6)); untilStr = fmtLocal(now); }
    else if (viewOpts.range === 'month') { sinceStr = `${fmtLocal(now).slice(0, 8)}01`; untilStr = fmtLocal(now); }
    else return null;
  }
  if (!sinceStr || !untilStr) return null;
  const sinceMs = Date.parse(sinceStr + 'T00:00:00');
  const untilMs = Date.parse(untilStr + 'T00:00:00');
  if (Number.isNaN(sinceMs) || Number.isNaN(untilMs) || (untilMs - sinceMs) > 75 * 86400000) return null;
  return { fmtLocal, sinceStr, untilStr, sinceMs, untilMs };
}

/**
 * Build a read-only same-volume hardlink window for bounded `codex` scans when
 * `~/.codex/archived_sessions` holds many or huge historical archives.
 * Selects every active rollout file whose mtime falls within the query window
 * (including long-lived/resumed threads stored in older YYYY/MM/DD folders)
 * without touching original Codex files.
 */
export function prepareCodexWindowEnv(viewOpts) {
  if (!viewOpts || viewOpts.range === 'all') return undefined;
  const clientSpec = String(viewOpts.client || '');
  const includesCodex = clientSpec === 'all' || clientSpec.split(',').map(s => s.trim()).includes('codex');
  if (!includesCodex) return undefined;
  const bounds = resolveWindowBounds(viewOpts);
  if (!bounds) return undefined;
  const { fmtLocal, sinceMs, untilMs } = bounds;

  try {
    const defaultHome = defaultHomeDir();
    const codexHome = (!viewOpts.home && process.env.CODEX_HOME) ? process.env.CODEX_HOME : path.join(viewOpts.home || defaultHome, '.codex');
    const archDir = path.join(codexHome, 'archived_sessions');
    let archEntries = [];
    try { archEntries = fs.readdirSync(archDir); } catch { archEntries = []; }
    let archHeavy = archEntries.length > 25;
    if (!archHeavy && archEntries.length > 0) {
      let archBytes = 0;
      for (const name of archEntries) {
        try {
          archBytes += fs.statSync(path.join(archDir, name)).size;
          if (archBytes > 64 * 1024 * 1024) { archHeavy = true; break; }
        } catch { /* ignore */ }
      }
    }
    if (!archHeavy) return undefined;

    const realSessions = fs.realpathSync(path.join(codexHome, 'sessions'));

    // 1-day padding handles UTC/local midnight crossover cleanly without pulling unrelated months.
    const mtimeFloorMs = sinceMs - 86400000;
    const folderFloorStr = fmtLocal(new Date(sinceMs - 86400000));
    const folderCeilStr = fmtLocal(new Date(untilMs + 86400000));

    const desiredSessions = new Map();
    for (const { date, relDir, fullDir } of listCodexSessionDayDirs(realSessions)) {
      if (date > folderCeilStr) continue;
      let names;
      try { names = fs.readdirSync(fullDir); } catch { continue; }
      const inFolderWindow = date >= folderFloorStr && date <= folderCeilStr;
      for (const fn of names) {
        if (!fn.endsWith('.jsonl')) continue;
        const srcFile = path.join(fullDir, fn);
        let st;
        try { st = fs.statSync(srcFile); } catch { continue; }
        if (!inFolderWindow && st.mtimeMs < mtimeFloorMs) continue;
        desiredSessions.set(path.join(relDir, fn), { srcFile, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino });
      }
    }

    // Also include recently-archived small/medium rollouts modified in the window,
    // while strictly excluding multi-hundred-MB historical archive blobs that stall tokscale.
    const MAX_ARCHIVED_FILE_BYTES = 256 * 1024 * 1024;
    const desiredArchived = new Map();
    let realArchived = null;
    try { realArchived = fs.realpathSync(archDir); } catch { realArchived = null; }
    if (realArchived) {
      for (const fn of archEntries) {
        if (!fn.endsWith('.jsonl')) continue;
        const srcFile = path.join(realArchived, fn);
        let st;
        try { st = fs.statSync(srcFile); } catch { continue; }
        if (st.mtimeMs < mtimeFloorMs || st.size > MAX_ARCHIVED_FILE_BYTES) continue;
        desiredArchived.set(fn, { srcFile, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino });
      }
    }

    const stageRoot = path.join(path.dirname(realSessions), '.tokscale-codex-window');
    syncHardlinkDir(path.join(stageRoot, 'sessions'), desiredSessions);
    const stageArchived = path.join(stageRoot, 'archived_sessions');
    if (desiredArchived.size > 0) {
      syncHardlinkDir(stageArchived, desiredArchived);
    } else {
      fs.rmSync(stageArchived, { recursive: true, force: true });
    }
    return { ...process.env, CODEX_HOME: stageRoot };
  } catch {
    return undefined;
  }
}

/**
 * Build a read-only same-volume hardlink `--home` window for bounded Antigravity scans
 * when `~/.gemini/antigravity/conversations` holds many or huge SQLite `.db` stores.
 * Uses `max(db.mtimeMs, non-empty wal.mtimeMs)` so 0-byte WAL files touched on startup
 * do not pull unrelated historical DBs into short query windows.
 */
export function prepareAntigravityWindowHome(viewOpts) {
  if (!viewOpts || viewOpts.range === 'all') return undefined;
  const clients = String(viewOpts.client || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!clients.length || !clients.every(c => AGY_FAMILY_CLIENTS.has(c)) || !clients.includes('antigravity-extension')) {
    return undefined;
  }
  const bounds = resolveWindowBounds(viewOpts);
  if (!bounds) return undefined;

  try {
    const baseHome = viewOpts.home || defaultHomeDir();
    const convDir = path.join(baseHome, '.gemini', 'antigravity', 'conversations');
    let entries;
    try { entries = fs.readdirSync(convDir); } catch { return undefined; }

    const dbNames = entries.filter(fn => fn.endsWith('.db'));
    let heavy = dbNames.length > 25;
    if (!heavy && dbNames.length > 0) {
      let totalBytes = 0;
      for (const fn of dbNames) {
        try {
          totalBytes += fs.statSync(path.join(convDir, fn)).size;
          if (totalBytes > 512 * 1024 * 1024) { heavy = true; break; }
        } catch { /* ignore */ }
      }
    }
    if (!heavy) return undefined;

    const realConvDir = fs.realpathSync(convDir);
    const mtimeFloorMs = bounds.sinceMs - 86400000;
    const desiredConv = new Map();
    for (const fn of dbNames) {
      const dbPath = path.join(realConvDir, fn);
      let dbStat;
      try { dbStat = fs.statSync(dbPath); } catch { continue; }
      let effMtime = dbStat.mtimeMs;

      const walName = `${fn}-wal`;
      const walPath = path.join(realConvDir, walName);
      let walStat = null;
      try {
        walStat = fs.statSync(walPath);
        if (walStat.size > 0 && walStat.mtimeMs > effMtime) {
          effMtime = walStat.mtimeMs;
        }
      } catch { walStat = null; }

      if (effMtime < mtimeFloorMs) continue;

      desiredConv.set(fn, { srcFile: dbPath, size: dbStat.size, mtimeMs: dbStat.mtimeMs, ino: dbStat.ino });
      if (walStat) {
        desiredConv.set(walName, { srcFile: walPath, size: walStat.size, mtimeMs: walStat.mtimeMs, ino: walStat.ino });
      }
      const shmName = `${fn}-shm`;
      const shmPath = path.join(realConvDir, shmName);
      try {
        const shmStat = fs.statSync(shmPath);
        desiredConv.set(shmName, { srcFile: shmPath, size: shmStat.size, mtimeMs: shmStat.mtimeMs, ino: shmStat.ino });
      } catch { /* optional shm */ }
    }

    const stageHome = path.join(path.dirname(realConvDir), '.tokscale-agy-window');
    syncHardlinkDir(path.join(stageHome, '.gemini', 'antigravity', 'conversations'), desiredConv);

    if (clients.includes('antigravity-cli')) {
      const cliConvDir = path.join(baseHome, '.gemini', 'antigravity-cli', 'conversations');
      const stageCliConv = path.join(stageHome, '.gemini', 'antigravity-cli', 'conversations');
      let realCliConv = null;
      try { realCliConv = fs.realpathSync(cliConvDir); } catch { realCliConv = null; }
      if (realCliConv) {
        const desiredCli = new Map();
        let cliFiles = [];
        try { cliFiles = fs.readdirSync(realCliConv); } catch { cliFiles = []; }
        for (const fn of cliFiles) {
          const srcFile = path.join(realCliConv, fn);
          let st;
          try { st = fs.statSync(srcFile); } catch { continue; }
          if (!st.isFile() || st.mtimeMs < mtimeFloorMs) continue;
          desiredCli.set(fn, { srcFile, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino });
        }
        if (desiredCli.size > 0) {
          syncHardlinkDir(stageCliConv, desiredCli);
        } else {
          fs.rmSync(stageCliConv, { recursive: true, force: true });
        }
      }
    }

    return stageHome;
  } catch {
    return undefined;
  }
}

async function mapAsyncBounded(items, limit, fn) {
  if (!items.length) return [];
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

async function listCodexSessionDayDirsAsync(sessionsRoot) {
  const dirs = [];
  let years;
  try { years = await fs.promises.readdir(sessionsRoot, { withFileTypes: true }); } catch { return dirs; }
  await mapAsyncBounded(years.filter(y => y.isDirectory() && /^\d{4}$/.test(y.name)), 8, async y => {
    const yPath = path.join(sessionsRoot, y.name);
    let months;
    try { months = await fs.promises.readdir(yPath, { withFileTypes: true }); } catch { return; }
    for (const m of months) {
      if (!m.isDirectory() || !/^\d{2}$/.test(m.name)) continue;
      const mPath = path.join(yPath, m.name);
      let days;
      try { days = await fs.promises.readdir(mPath, { withFileTypes: true }); } catch { continue; }
      for (const d of days) {
        if (!d.isDirectory() || !/^\d{2}$/.test(d.name)) continue;
        dirs.push({
          date: `${y.name}-${m.name}-${d.name}`,
          relDir: path.join(y.name, m.name, d.name),
          fullDir: path.join(mPath, d.name),
        });
      }
    }
  });
  return dirs;
}

async function syncHardlinkDirAsync(stageDir, desiredMap) {
  await fs.promises.mkdir(stageDir, { recursive: true });
  const prune = async (curDir, relPrefix) => {
    let entries;
    try { entries = await fs.promises.readdir(curDir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(curDir, e.name);
      const rel = relPrefix ? path.join(relPrefix, e.name) : e.name;
      if (e.isDirectory()) {
        await prune(full, rel);
        try { if ((await fs.promises.readdir(full)).length === 0) await fs.promises.rmdir(full); } catch { /* ignore */ }
      } else if (!desiredMap.has(rel)) {
        try { await fs.promises.unlink(full); } catch { /* ignore */ }
      }
    }
  };
  await prune(stageDir, '');

  const createdDirs = new Set();
  await mapAsyncBounded([...desiredMap.entries()], 16, async ([rel, srcMeta]) => {
    const dstFile = path.join(stageDir, rel);
    const parentDir = path.dirname(dstFile);
    if (!createdDirs.has(parentDir)) {
      createdDirs.add(parentDir);
      await fs.promises.mkdir(parentDir, { recursive: true });
    }
    let keep = false;
    try {
      const dstStat = await fs.promises.stat(dstFile);
      keep = (dstStat.ino && srcMeta.ino && dstStat.ino === srcMeta.ino)
        || (dstStat.size === srcMeta.size && Math.abs(dstStat.mtimeMs - srcMeta.mtimeMs) < 2);
    } catch { /* missing */ }
    if (keep) return;
    try { await fs.promises.unlink(dstFile); } catch { /* ignore */ }
    try { await fs.promises.link(srcMeta.srcFile, dstFile); } catch { await fs.promises.copyFile(srcMeta.srcFile, dstFile); }
  });
}

export async function prepareCodexWindowEnvAsync(viewOpts) {
  if (!viewOpts || viewOpts.range === 'all') return undefined;
  const clientSpec = String(viewOpts.client || '');
  const includesCodex = clientSpec === 'all' || clientSpec.split(',').map(s => s.trim()).includes('codex');
  if (!includesCodex) return undefined;
  const bounds = resolveWindowBounds(viewOpts);
  if (!bounds) return undefined;
  const { fmtLocal, sinceMs, untilMs } = bounds;

  try {
    const defaultHome = defaultHomeDir();
    const codexHome = (!viewOpts.home && process.env.CODEX_HOME) ? process.env.CODEX_HOME : path.join(viewOpts.home || defaultHome, '.codex');
    const archDir = path.join(codexHome, 'archived_sessions');
    let archEntries = [];
    try { archEntries = await fs.promises.readdir(archDir); } catch { archEntries = []; }
    let archHeavy = archEntries.length > 25;
    if (!archHeavy && archEntries.length > 0) {
      let archBytes = 0;
      for (const name of archEntries) {
        try {
          archBytes += (await fs.promises.stat(path.join(archDir, name))).size;
          if (archBytes > 64 * 1024 * 1024) { archHeavy = true; break; }
        } catch { /* ignore */ }
      }
    }
    if (!archHeavy) return undefined;

    const realSessions = await fs.promises.realpath(path.join(codexHome, 'sessions'));
    const mtimeFloorMs = sinceMs - 86400000;
    const folderFloorStr = fmtLocal(new Date(sinceMs - 86400000));
    const folderCeilStr = fmtLocal(new Date(untilMs + 86400000));

    const desiredSessions = new Map();
    const dayDirs = (await listCodexSessionDayDirsAsync(realSessions)).filter(d => d.date <= folderCeilStr);
    await mapAsyncBounded(dayDirs, 12, async ({ date, relDir, fullDir }) => {
      let names;
      try { names = await fs.promises.readdir(fullDir); } catch { return; }
      const inFolderWindow = date >= folderFloorStr && date <= folderCeilStr;
      for (const fn of names) {
        if (!fn.endsWith('.jsonl')) continue;
        const srcFile = path.join(fullDir, fn);
        let st;
        try { st = await fs.promises.stat(srcFile); } catch { continue; }
        if (!inFolderWindow && st.mtimeMs < mtimeFloorMs) continue;
        desiredSessions.set(path.join(relDir, fn), { srcFile, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino });
      }
    });

    const MAX_ARCHIVED_FILE_BYTES = 256 * 1024 * 1024;
    const desiredArchived = new Map();
    let realArchived = null;
    try { realArchived = await fs.promises.realpath(archDir); } catch { realArchived = null; }
    if (realArchived) {
      await mapAsyncBounded(archEntries.filter(fn => fn.endsWith('.jsonl')), 16, async fn => {
        const srcFile = path.join(realArchived, fn);
        let st;
        try { st = await fs.promises.stat(srcFile); } catch { return; }
        if (st.mtimeMs < mtimeFloorMs || st.size > MAX_ARCHIVED_FILE_BYTES) return;
        desiredArchived.set(fn, { srcFile, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino });
      });
    }

    const stageRoot = path.join(path.dirname(realSessions), '.tokscale-codex-window');
    await syncHardlinkDirAsync(path.join(stageRoot, 'sessions'), desiredSessions);
    const stageArchived = path.join(stageRoot, 'archived_sessions');
    if (desiredArchived.size > 0) {
      await syncHardlinkDirAsync(stageArchived, desiredArchived);
    } else {
      await fs.promises.rm(stageArchived, { recursive: true, force: true });
    }
    return { ...process.env, CODEX_HOME: stageRoot };
  } catch {
    return undefined;
  }
}

export async function prepareAntigravityWindowHomeAsync(viewOpts) {
  if (!viewOpts || viewOpts.range === 'all') return undefined;
  const clients = String(viewOpts.client || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!clients.length || !clients.every(c => AGY_FAMILY_CLIENTS.has(c)) || !clients.includes('antigravity-extension')) {
    return undefined;
  }
  const bounds = resolveWindowBounds(viewOpts);
  if (!bounds) return undefined;

  try {
    const baseHome = viewOpts.home || defaultHomeDir();
    const convDir = path.join(baseHome, '.gemini', 'antigravity', 'conversations');
    let entries;
    try { entries = await fs.promises.readdir(convDir); } catch { return undefined; }

    const dbNames = entries.filter(fn => fn.endsWith('.db'));
    let heavy = dbNames.length > 25;
    if (!heavy && dbNames.length > 0) {
      let totalBytes = 0;
      for (const fn of dbNames) {
        try {
          totalBytes += (await fs.promises.stat(path.join(convDir, fn))).size;
          if (totalBytes > 512 * 1024 * 1024) { heavy = true; break; }
        } catch { /* ignore */ }
      }
    }
    if (!heavy) return undefined;

    const realConvDir = await fs.promises.realpath(convDir);
    const mtimeFloorMs = bounds.sinceMs - 86400000;
    const desiredConv = new Map();
    await mapAsyncBounded(dbNames, 16, async fn => {
      const dbPath = path.join(realConvDir, fn);
      let dbStat;
      try { dbStat = await fs.promises.stat(dbPath); } catch { return; }
      let effMtime = dbStat.mtimeMs;
      const walName = `${fn}-wal`;
      const walPath = path.join(realConvDir, walName);
      let walStat = null;
      try {
        walStat = await fs.promises.stat(walPath);
        if (walStat.size > 0 && walStat.mtimeMs > effMtime) effMtime = walStat.mtimeMs;
      } catch { walStat = null; }
      if (effMtime < mtimeFloorMs) return;

      desiredConv.set(fn, { srcFile: dbPath, size: dbStat.size, mtimeMs: dbStat.mtimeMs, ino: dbStat.ino });
      if (walStat) desiredConv.set(walName, { srcFile: walPath, size: walStat.size, mtimeMs: walStat.mtimeMs, ino: walStat.ino });
      const shmName = `${fn}-shm`;
      const shmPath = path.join(realConvDir, shmName);
      try {
        const shmStat = await fs.promises.stat(shmPath);
        desiredConv.set(shmName, { srcFile: shmPath, size: shmStat.size, mtimeMs: shmStat.mtimeMs, ino: shmStat.ino });
      } catch { /* optional shm */ }
    });

    const stageHome = path.join(path.dirname(realConvDir), '.tokscale-agy-window');
    await syncHardlinkDirAsync(path.join(stageHome, '.gemini', 'antigravity', 'conversations'), desiredConv);

    if (clients.includes('antigravity-cli')) {
      const cliConvDir = path.join(baseHome, '.gemini', 'antigravity-cli', 'conversations');
      const stageCliConv = path.join(stageHome, '.gemini', 'antigravity-cli', 'conversations');
      let realCliConv = null;
      try { realCliConv = await fs.promises.realpath(cliConvDir); } catch { realCliConv = null; }
      if (realCliConv) {
        const desiredCli = new Map();
        let cliFiles = [];
        try { cliFiles = await fs.promises.readdir(realCliConv); } catch { cliFiles = []; }
        await mapAsyncBounded(cliFiles, 16, async fn => {
          const srcFile = path.join(realCliConv, fn);
          let st;
          try { st = await fs.promises.stat(srcFile); } catch { return; }
          if (!st.isFile() || st.mtimeMs < mtimeFloorMs) return;
          desiredCli.set(fn, { srcFile, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino });
        });
        if (desiredCli.size > 0) await syncHardlinkDirAsync(stageCliConv, desiredCli);
        else await fs.promises.rm(stageCliConv, { recursive: true, force: true });
      }
    }

    return stageHome;
  } catch {
    return undefined;
  }
}

// Convenience: resolve once, then run a view. Returns { data, bin, args, ms }.
export async function runView(viewOpts, { config = {}, signal, timeoutMs } = {}) {
  const bin = resolveTokscaleBin(config);
  const [agyStageHome, env] = viewOpts.home
    ? [undefined, undefined]
    : await Promise.all([
        prepareAntigravityWindowHomeAsync(viewOpts),
        prepareCodexWindowEnvAsync(viewOpts),
      ]);
  const effectiveOpts = agyStageHome ? { ...viewOpts, home: agyStageHome } : viewOpts;
  const args = buildArgs(effectiveOpts);
  if (effectiveOpts.client === 'all') args[args.indexOf('-c') + 1] = clientsForBin(bin);
  const started = Date.now();
  const data = await runTokscaleJson(bin, args, { signal, timeoutMs, env });
  return { data, bin, args, ms: Date.now() - started };
}