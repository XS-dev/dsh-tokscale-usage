import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export function configRoot() {
  return process.env.TOKSCALE_CONFIG_DIR || (process.platform === 'win32'
    ? path.join(process.env.APPDATA || '', 'tokscale')
    : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'tokscale'));
}

const buckets = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'];
function total(tokens) {
  if (!tokens || !buckets.every(k => tokens[k] === undefined ||
      (Number.isSafeInteger(tokens[k]) && tokens[k] >= 0))) return NaN;
  return buckets.reduce((n, k) => n + (tokens[k] ?? 0), 0);
}

// Accept only a complete local report. A filtered TUI launch must not erase history.
export function parseSnapshot(cache, required, now = Date.now()) {
  const { schemaVersion, timestamp, data, enabledClients, reportScope } = cache;
  if (schemaVersion !== 11 || !Number.isSafeInteger(timestamp) || timestamp <= 0 ||
      timestamp > now + 60000 || cache.includeSynthetic !== false ||
      !reportScope || Object.values(reportScope).some(v => v != null) ||
      !Array.isArray(enabledClients) || !required.every(k => enabledClients.includes(k)) ||
      !Array.isArray(data?.daily) || !data.daily.length) return null;
  const covered = new Set(enabledClients);
  const days = new Map();
  let sum = 0;
  for (const d of data.daily) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d.date) || days.has(d.date) || !Array.isArray(d.sourceBreakdown)) return null;
    const rows = [];
    let tokens = 0, messages = 0, cost = 0;
    for (const [client, source] of d.sourceBreakdown) {
      if (!covered.has(client) || !Array.isArray(source.models)) return null;
      let subtotal = 0;
      for (const [modelId, m] of source.models) {
        if (!modelId || !Number.isSafeInteger(m.messages) || m.messages < 0 || !Number.isFinite(m.cost)) return null;
        subtotal += total(m.tokens);
        cost += m.cost;
        messages += m.messages;
        rows.push({ client, modelId, providerId: m.provider, tokens: m.tokens, cost: m.cost, messages: m.messages,
          // Terminal already includes this row in the reconciled total, unlike a leftover legacy graph row.
          ...(client === 'antigravity' ? { tuiContribution: true } : {}) });
      }
      if (subtotal !== total(source.tokens)) return null;
      tokens += subtotal;
    }
    if (tokens !== total(d.tokens) || messages !== d.messageCount ||
        (d.cost != null && Math.abs(cost - d.cost) > 0.01)) return null;
    days.set(d.date, rows);
    sum += tokens;
  }
  if (sum + (data.undatedTokens ?? 0) !== data.totalTokens) return null;
  return { timestamp, covered, days };
}

export async function readSnapshot(required, previous) {
  const file = path.join(configRoot(), 'cache', 'tui-data-cache.json');
  try {
    const stat = await fs.stat(file);
    if (stat.size > 64 * 1024 * 1024 || stat.mtimeMs === previous) return null;
    const cache = JSON.parse(await fs.readFile(file, 'utf8'));
    return { mtime: stat.mtimeMs, snapshot: parseSnapshot(cache, required) };
  } catch {
    // Missing, mid-replacement or unsupported: keep the normal CLI path available.
    return null;
  }
}
