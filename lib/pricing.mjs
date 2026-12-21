// Built-in published model pricing table (USD per 1M tokens) with optional
// read-only fallback to a locally cached tokscale pricing file when present.
// Models without known pricing report $0 (token counts remain exact).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const BUILTIN_PRICING = {
  // Anthropic Claude (USD / 1M tokens)
  'claude-3-5-sonnet': { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-3-5-haiku': { input: 0.8, output: 4.0, cacheRead: 0.08, cacheWrite: 1.0 },
  'claude-3-7-sonnet': { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-sonnet-4': { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-sonnet-4-5': { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-sonnet-4-6': { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-opus-4': { input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 },
  'claude-opus-4-1': { input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 },
  'claude-opus-4-5': { input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-6': { input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-haiku-4-5': { input: 1.0, output: 5.0, cacheRead: 0.1, cacheWrite: 1.25 },

  // OpenAI GPT / o-series / Codex
  'gpt-4o-mini': { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0.15 },
  'gpt-4o': { input: 2.5, output: 10.0, cacheRead: 1.25, cacheWrite: 2.5 },
  'gpt-4.1-nano': { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0.1 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0.4 },
  'gpt-4.1': { input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 2.0 },
  'gpt-5-nano': { input: 0.05, output: 0.4, cacheRead: 0.005, cacheWrite: 0.05 },
  'gpt-5-mini': { input: 0.25, output: 2.0, cacheRead: 0.025, cacheWrite: 0.25 },
  'gpt-5-codex': { input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 1.25 },
  'gpt-5': { input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 1.25 },
  'gpt-5.1-codex-mini': { input: 0.25, output: 2.0, cacheRead: 0.025, cacheWrite: 0.25 },
  'gpt-5.1-codex': { input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 1.25 },
  'gpt-5.1': { input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 1.25 },
  'gpt-5.2-codex': { input: 1.75, output: 14.0, cacheRead: 0.175, cacheWrite: 1.75 },
  'gpt-5.2': { input: 1.75, output: 14.0, cacheRead: 0.175, cacheWrite: 1.75 },
  'gpt-5.3-codex': { input: 1.75, output: 14.0, cacheRead: 0.175, cacheWrite: 1.75 },
  'gpt-5.4-mini': { input: 0.75, output: 4.5, cacheRead: 0.075, cacheWrite: 0.75 },
  'gpt-5.4': { input: 2.5, output: 15.0, cacheRead: 0.25, cacheWrite: 2.5 },
  'gpt-5.5': { input: 5.0, output: 30.0, cacheRead: 0.5, cacheWrite: 5.0 },
  'gpt-5.6-luna': { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25 },
  'gpt-5.6-terra': { input: 2.0, output: 12.0, cacheRead: 0.2, cacheWrite: 2.5 },
  'gpt-5.6-sol': { input: 5.0, output: 30.0, cacheRead: 0.5, cacheWrite: 6.25 },
  'gpt-6-luna': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  'gpt-6-sol': { input: 2.0, output: 10.0, cacheRead: 0.2, cacheWrite: 2.5 },
  'gpt-6-astra': { input: 10.0, output: 50.0, cacheRead: 1.0, cacheWrite: 12.5 },
  'gpt-6.1-terra': { input: 1.0, output: 5.0, cacheRead: 0.05, cacheWrite: 1.25 },
  'gpt-6.1-sol': { input: 2.0, output: 10.0, cacheRead: 0.1, cacheWrite: 2.5 },
  'gpt-6.2-sol': { input: 2.0, output: 10.0, cacheRead: 0.1, cacheWrite: 2.5 },
  'gpt-6.2-astra': { input: 8.0, output: 40.0, cacheRead: 0.4, cacheWrite: 10.0 },
  'gpt-6.3-astra': { input: 8.0, output: 40.0, cacheRead: 0.4, cacheWrite: 10.0 },
  'o3-mini': { input: 1.1, output: 4.4, cacheRead: 0.55, cacheWrite: 1.1 },
  'o3': { input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 2.0 },
  'o4-mini': { input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 1.1 },

  // Anthropic Claude 5.5
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  'claude-sonnet-5-5': { input: 2.0, output: 10.0, cacheRead: 0.1, cacheWrite: 2.5 },
  'claude-opus-5-5': { input: 4.0, output: 20.0, cacheRead: 0.2, cacheWrite: 5.0 },

  // Google Gemini
  'gemini-2.0-flash-lite': { input: 0.075, output: 0.3, cacheRead: 0.01875, cacheWrite: 0.075 },
  'gemini-2.0-flash': { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0.1 },
  'gemini-2.5-flash-lite': { input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0.1 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.3 },
  'gemini-2.5-pro': { input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 1.25 },
  'gemini-3-flash': { input: 0.5, output: 3.0, cacheRead: 0.05, cacheWrite: 0.5 },
  'gemini-3-pro': { input: 2.0, output: 12.0, cacheRead: 0.2, cacheWrite: 2.0 },
  'gemini-3.5-flash-lite': { input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0.1 },
  'gemini-3.8-flash': { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0.75 },
  'gemini-4-helium': { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 1.5 },
  'gemini-4-hydrogen': { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 1.5 },
  'gemini-4-neon': { input: 3.0, output: 15.0, cacheRead: 0.15, cacheWrite: 3.0 },
  'gemini-4-argon': { input: 4.0, output: 20.0, cacheRead: 0.2, cacheWrite: 4.0 },
  'gemini-4-carbon': { input: 4.0, output: 20.0, cacheRead: 0.2, cacheWrite: 4.0 },

  // DeepSeek
  'deepseek-reasoner': { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0.55 },
  'deepseek-r1': { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0.55 },
  'deepseek-chat': { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0.27 },
  'deepseek-v3': { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0.27 },
  'deepseek-v4.1-flash': { input: 0.05, output: 0.48, cacheRead: 0.018, cacheWrite: 0.05 },
  'deepseek-v4-flash': { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.0 },
  'deepseek-flash': { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.0 },
  'deepseek-v4-pro': { input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 0.0 },

  // Qwen / Moonshot Kimi / GLM / MiMo
  'qwen3-coder': { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0.3 },
  'qwen3-max': { input: 1.2, output: 6.0, cacheRead: 0.24, cacheWrite: 1.2 },
  'qwen4-max': { input: 1.425, output: 4.275, cacheRead: 0.0713, cacheWrite: 1.7813 },
  'kimi-k2': { input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0.6 },
  'kimi-for-coding': { input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0.6 },
  'glm-5.3-flash': { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0.15 },
  'glm-5.3': { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 1.4 },
  'mimo-v2.5-pro': { input: 1.0, output: 3.0, cacheRead: 0.2, cacheWrite: 1.0 },
  'mimo-v2.5': { input: 0.08, output: 0.16, cacheRead: 0.0016, cacheWrite: 0.08 },
};

const SORTED_BUILTIN_KEYS = Object.keys(BUILTIN_PRICING).sort((a, b) => b.length - a.length);
const FREE_RATE = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const FIRST_PARTY_PREFIXES = new Set([
  'openai', 'anthropic', 'google', 'gemini', 'deepseek', 'z-ai', 'qwen', 'moonshot', 'xiaomi',
]);

let cachedExternalPricing = undefined;
let cachedUserOverrides = undefined;
let pricingLookupMemo = new Map();

/** Clear cached external pricing & user override tables (used by tests and reloads). */
export function resetPricingCache() {
  cachedExternalPricing = undefined;
  cachedUserOverrides = undefined;
  pricingLookupMemo = new Map();
}

function toPerMillion(rawRate) {
  if (!Number.isFinite(rawRate) || rawRate < 0) return null;
  // LiteLLM / tokscale caches store USD per single token (e.g. 0.000003 for $3/1M).
  return rawRate < 0.01 ? rawRate * 1_000_000 : rawRate;
}

function parseRateEntry(v, { preferPerMillion = false } = {}) {
  if (!v || typeof v !== 'object') return null;
  const coerce = x => {
    if (!Number.isFinite(x) || x < 0) return null;
    if (preferPerMillion) return x;
    return toPerMillion(x);
  };
  const inp = coerce(v.input_cost_per_token ?? v.input);
  const outR = coerce(v.output_cost_per_token ?? v.output);
  if (inp === null && outR === null) return null;
  const crRaw = v.cache_read_input_token_cost ?? v.cacheRead;
  const cwRaw = v.cache_creation_input_token_cost ?? v.cacheWrite;
  const hasTokenField = v.input_cost_per_token !== undefined || v.output_cost_per_token !== undefined;
  const rateFn = hasTokenField ? toPerMillion : coerce;
  return {
    input: inp ?? 0,
    output: outR ?? 0,
    cacheRead: rateFn(crRaw) ?? (inp ?? 0) * 0.1,
    cacheWrite: rateFn(cwRaw) ?? (inp ?? 0) * 1.25,
  };
}

function rankPricingKey(rawKey) {
  const s = String(rawKey || '').trim().toLowerCase();
  const slash = s.indexOf('/');
  if (slash < 0) return 3; // exact unprefixed model key
  const prefix = s.slice(0, slash);
  if (FIRST_PARTY_PREFIXES.has(prefix)) return 2;
  return 1; // third-party reseller / proxy prefix
}

function loadUserOverrides() {
  if (cachedUserOverrides !== undefined) return cachedUserOverrides;
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const file = path.join(dshHome, 'tokscale-usage', 'pricing-overrides.json');
  const out = {};
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const data = raw?.data && typeof raw.data === 'object' ? raw.data : raw;
    if (data && typeof data === 'object') {
      for (const [k, v] of Object.entries(data)) {
        const entry = parseRateEntry(v, { preferPerMillion: true });
        if (!entry) continue;
        const rawLower = String(k || '').trim().toLowerCase();
        const norm = normalizeModelKey(k);
        if (rawLower) out[rawLower] = entry;
        if (norm) out[norm] = entry;
      }
    }
  } catch { /* optional user override file missing or invalid */ }
  cachedUserOverrides = Object.keys(out).length > 0 ? out : null;
  return cachedUserOverrides;
}

function loadExternalPricingCache() {
  if (cachedExternalPricing !== undefined) return cachedExternalPricing;
  const out = {};
  const ranks = {};
  const roots = [];
  if (process.env.TOKSCALE_CONFIG_DIR) roots.push(process.env.TOKSCALE_CONFIG_DIR);
  if (process.platform === 'win32' && process.env.APPDATA) {
    roots.push(path.join(process.env.APPDATA, 'tokscale'));
  }
  roots.push(path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'tokscale'));

  const relFiles = [
    path.join('cache', 'pricing-openrouter.json'),
    path.join('cache', 'pricing-litellm.json'),
    'pricing-cache.json',
  ];

  const seenFiles = new Set();
  for (const root of roots) {
    for (const rel of relFiles) {
      const file = path.join(root, rel);
      if (seenFiles.has(file)) continue;
      seenFiles.add(file);
      try {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        const data = raw?.data && typeof raw.data === 'object' ? raw.data : raw;
        if (!data || typeof data !== 'object') continue;
        for (const [k, v] of Object.entries(data)) {
          const rawLower = String(k || '').trim().toLowerCase();
          if (!rawLower || rawLower.includes(':batch')) continue;
          const entry = parseRateEntry(v);
          if (!entry) continue;
          const r = rankPricingKey(rawLower);
          const norm = normalizeModelKey(rawLower);
          if (norm && (ranks[norm] === undefined || r > ranks[norm])) {
            out[norm] = entry;
            ranks[norm] = r;
          }
          if (ranks[rawLower] === undefined || r > ranks[rawLower]) {
            out[rawLower] = entry;
            ranks[rawLower] = r;
          }
        }
      } catch { /* optional cache missing or unreadable */ }
    }
  }
  cachedExternalPricing = Object.keys(out).length > 0 ? out : null;
  return cachedExternalPricing;
}

/** Normalize provider-prefixed or effort-suffixed model identifiers for pricing lookup. */
export function normalizeModelKey(model) {
  let s = String(model || '').trim().toLowerCase();
  if (!s) return '';
  // Strip known or arbitrary provider prefix (`anthropic/claude-...`, `codex/gpt-...`, etc.)
  const slash = s.lastIndexOf('/');
  if (slash >= 0 && slash < s.length - 1) s = s.slice(slash + 1);
  // Strip trailing Antigravity effort suffix (`-minimal`, `-low`, `-medium`, `-high`, `-xhigh`) unless `-tiered-`
  s = s.replace(/(?<!-tiered)-(minimal|low|medium|high|xhigh)$/i, '');
  // Normalize dot-versioned Claude aliases (`claude-3.5-sonnet` -> `claude-3-5-sonnet`, `claude-sonnet-4.5` -> `claude-sonnet-4-5`)
  if (s.startsWith('claude-')) s = s.replace(/(\d)\.(\d)/g, '$1-$2');
  return s;
}

/** Look up USD-per-1M pricing for `model`; returns `null` when unknown. */
export function lookupModelPricing(model, extraTable = null) {
  if (!extraTable && typeof model === 'string' && pricingLookupMemo.has(model)) {
    return pricingLookupMemo.get(model);
  }
  const memoReturn = res => {
    if (!extraTable && typeof model === 'string') {
      if (pricingLookupMemo.size >= 2048) pricingLookupMemo.clear();
      pricingLookupMemo.set(model, res);
    }
    return res;
  };
  const key = normalizeModelKey(model);
  if (!key) return memoReturn(null);
  const rawLower = String(model || '').trim().toLowerCase();

  // 1. Explicit caller-provided table
  if (extraTable) {
    if (extraTable[key]) return extraTable[key];
    if (extraTable[rawLower]) return extraTable[rawLower];
  }

  // 2. User overrides ($DSH_HOME/tokscale-usage/pricing-overrides.json)
  if (!extraTable) {
    const overrides = loadUserOverrides();
    if (overrides) {
      if (overrides[key]) return memoReturn(overrides[key]);
      if (overrides[rawLower]) return memoReturn(overrides[rawLower]);
    }
  }

  // 3. Explicit free-tier variants never inherit paid base rates
  if (key.endsWith('-free') || key.endsWith(':free')) return memoReturn(FREE_RATE);

  // 4. Built-in exact match
  if (BUILTIN_PRICING[key]) return memoReturn(BUILTIN_PRICING[key]);

  // 5. External tokscale pricing caches (openrouter > litellm > pricing-cache)
  if (!extraTable) {
    const ext = loadExternalPricingCache();
    if (ext) {
      if (ext[key]) return memoReturn(ext[key]);
      if (ext[rawLower]) return memoReturn(ext[rawLower]);
    }
  }

  // 6. Built-in longest-prefix match
  for (const prefix of SORTED_BUILTIN_KEYS) {
    if (key === prefix || key.startsWith(`${prefix}-`) || key.startsWith(`${prefix}.`) || key.startsWith(`${prefix}:`)) {
      return memoReturn(BUILTIN_PRICING[prefix]);
    }
  }
  return memoReturn(null);
}

/** Estimate USD cost from token buckets; returns 0 for unknown model pricing. */
export function estimateModelCost(model, {
  input = 0,
  output = 0,
  cacheRead = 0,
  cacheWrite = 0,
  reasoning = 0,
} = {}, extraTable = null) {
  const p = lookupModelPricing(model, extraTable);
  if (!p) return 0;
  const n = v => (Number.isFinite(v) && v > 0 ? v : 0);
  const inp = n(input);
  const out = n(output) + n(reasoning);
  const cr = n(cacheRead);
  const cw = n(cacheWrite);
  const cost = (
    inp * p.input +
    out * p.output +
    cr * (p.cacheRead ?? p.input * 0.1) +
    cw * (p.cacheWrite ?? p.input * 1.25)
  ) / 1_000_000;
  return Number.isFinite(cost) && cost >= 0 ? cost : 0;
}
