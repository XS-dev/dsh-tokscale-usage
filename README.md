# dsh-tokscale-usage

English | [中文](README.zh.md)

Local multi-agent token usage and telemetry dashboard for DeepSeek Harness (DSH), powered by a **built-in persistent SQLite incremental indexer** (`node:sqlite`, zero external CLI spawns for 21 major harnesses) with a built-in model pricing table and automatic fallback to [@tokscale/cli](https://github.com/junhoyeo/tokscale) for 35+ long-tail clients.

`@tokscale/cli` is declared as a direct package dependency with prebuilt platform binaries (`win32`, `darwin`, `linux` on `x64` and `arm64`, without `postinstall` build scripts). Installing this plugin automatically provides fallback support for long-tail clients without requiring global CLI installation or `PATH` configuration.

## Supported Harnesses & Engine Matrix

| Harness | ID | Engine | Local Storage | Mode |
|---|---|---|---|---|
| **DeepSeek Harness** | `dsh` | **Native (SQLite)** | `~/.dsh/storages/dsh-context/overview-cache.{v3,v1}` | Mtime-cached JSON snapshot |
| **OpenAI Codex** | `codex` | **Native (SQLite)** | `~/.codex/sessions/YYYY/MM/DD/*.jsonl` | Incremental byte-offset delta + binary seek |
| **Antigravity** | `antigravity` | **Native (SQLite)** | `~/.gemini/antigravity/{conversations/*.db,conversation_summaries.db,brain/*/logs/transcript.jsonl}` | Streaming protobuf SQLite (with exact TTFT/decode timing) + transcript fallback |
| **Claude Code** | `claude` | **Native (SQLite)** | `~/.claude/projects/**/*.jsonl` | Incremental byte-offset + `message.id` dedupe |
| **Gemini CLI** | `gemini` | **Native (SQLite)** | `~/.gemini/tmp/*/chats/*.json` | Mtime-cached JSON snapshot |
| **OpenCode** | `opencode` | **Native (SQLite)** | `opencode*.db` / `storage/message/**/*.json` | Read-only SQLite + JSON snapshot |
| **Cline** | `cline` | **Native (SQLite)** | `Code/globalStorage/saoudrizwan.claude-dev/tasks/*/ui_messages.json` | Mtime-cached JSON snapshot |
| **Roo Code** | `roocode` | **Native (SQLite)** | `Code/globalStorage/rooveterinaryinc.roo-cline/tasks/*/ui_messages.json` | Mtime-cached JSON snapshot |
| **Kilo Code** | `kilocode` | **Native (SQLite)** | `Code/globalStorage/kilocode.kilo-code/tasks/*/ui_messages.json` | Mtime-cached JSON snapshot |
| **Qwen Code CLI** | `qwen` | **Native (SQLite)** | `~/.qwen/{tmp/*/chats/*.json,projects/**/*.jsonl}` | Snapshot + incremental JSONL |
| **Pi Agent** | `pi` | **Native (SQLite)** | `~/.pi/agent/sessions/**/*.jsonl` | Incremental byte-offset JSONL |
| **Oh My Pi** | `omp` | **Native (SQLite)** | `~/.omp/agent/sessions/**/*.jsonl` | Incremental byte-offset JSONL |
| **GitHub Copilot** | `copilot` | **Native (SQLite)** | `~/.copilot/{session-store.db,otel/*.jsonl}` | Read-only SQLite + incremental OTEL JSONL |
| **Factory Droid** | `droid` | **Native (SQLite)** | `~/.factory/sessions/**/*.settings.json` | Mtime-cached JSON snapshot |
| **Kimi CLI / Kimi Code** | `kimi` | **Native (SQLite)** | `~/.kimi/sessions/*/*/wire.jsonl` / `~/.kimi-code/sessions/*/*/agents/*/wire.jsonl` | Incremental byte-offset JSONL |
| **OpenClaw** | `openclaw` | **Native (SQLite)** | `~/.openclaw/agents/*/{agent/openclaw-agent.sqlite,sessions/*.jsonl}` | SQLite (with zstd) + JSONL dedupe |
| **Kilo CLI** | `kilo` | **Native (SQLite)** | `kilo*.db` | Read-only SQLite (OpenCode schema) |
| **Block Goose** | `goose` | **Native (SQLite)** | `sessions.db` | Read-only SQLite (`usage_ledger` + remainder) |
| **Cursor IDE (cache)** | `cursor` | **Native (SQLite)** | `~/.config/tokscale/cursor-cache/usage*.{json,csv}` | Read-only `tokscale`-synced cache (JSON > CSV) |
| **Amp / Sourcegraph** | `amp` | **Native (SQLite)** | `~/.config/tokscale/amp-cache/threads/*.json` / `~/.local/share/amp/threads/*.json` | Read-only `tokscale`-synced / legacy thread JSON |
| **LM Studio** | `lmstudio` | **Native (SQLite)** | `~/.lmstudio/server-logs/**/*.log` | Incremental chunked server log parser |
| **35+ other clients** | `trae`, `zed`, `kiro`, `warp`, ... | `@tokscale/cli` fallback | Managed by `tokscale` | On-demand CLI subprocess |

> Native harnesses persist byte-offset cursors and unified hourly aggregations in `$DSH_HOME/tokscale-usage/index-v1.sqlite` (WAL mode), keeping KPI totals, trends, 24h intraday curves, calendars, and workspace attribution reconciled from one source. Cost estimates use the built-in 2026 pricing table (`lib/pricing.mjs`, including `-free` / `:free` zero-cost handling), automatically fall back to local `tokscale/cache/pricing-{openrouter,litellm}.json` caches when present, and honor custom user overrides in `$DSH_HOME/tokscale-usage/pricing-overrides.json`; models without known pricing report `$0`.

## Install

- **From DSH Plugin Market (`dshmarket` / DSH Discover):** search `dsh-tokscale-usage` and click Install.
- **From CLI (`dsh web` or custom profile):**

```sh
dsh plugin --profile <profile> add https://github.com/XS-dev/dsh-tokscale-usage/releases/download/v1.3.2/dsh-tokscale-usage-1.3.2.tgz
```

## Features

- **Sidebar Panel (`Usage insights / 用量洞察`) — Precision Telemetry DLS v1.0**:
  - **Calibrated Light & Dark Cool-Mineral Themes**: dedicated Cool Alabaster (Light) and Deep Obsidian Slate (Dark) palettes with automatic DSH host theme synchronization and a 1-click `◐ Auto / ☀ Light / ☾ Dark` switcher, paired with a fixed non-bleeding top command dock.
  - **Configurable Harness Scope (`⚙ Harnesses / 常用范围`)**: choose and persist which local agent harnesses are queried and listed (`~/.dsh/tokscale-usage/scope.json`), avoiding scans across unused clients.
  - **Configurable Auto-Refresh (`⟳ Auto / 自动保鲜`)**: single-click toggles auto-refresh on/off, and double-click opens the 4-tier policy menu (`Fast`, `Balanced`, `Eco`, `Visible Only`) persisted in `scope.json` to drive visible foreground sync and low-frequency background scheduling.
  - **Unified Antigravity Accounting, Throughput & Task Attribution**: folds `antigravity-extension` (Desktop IDE) and `antigravity-cli` (`agy` CLI) under a single `antigravity` identifier, computes real output generation speed (`tok/s`) from local `transcript.jsonl` step timings alongside prompt-stripped Codex output throughput, and enriches session-level `tokscale --group-by client,session,model` usage with local `conversation_summaries.db` titles, workspace paths, step counts, and subagent tags.
  - **Global Two-Stage Inspection, Back Stack & One-Click Today Home**: hover to preview, **single-click** any chart datum to pin/lock inspection readouts without mutating global filters, and **double-click** to jump/filter globally (with a 20-step `← Back` / `Alt+←` filter history stack plus a 1-click `⌂ Today` / `Alt+Home` home button and clickable title to reset directly to today).
  - **Pure-SVG Multi-Ring, Trend Granularity & Monthly Usage Calendar**: Hero KPI jumpers, smooth non-bar 24-hour intraday spline curve on single-day windows, multi-day stacked Agent bars with `Day / Week / Month` trend granularity, adaptive zoomed cache-hit Y-axis, and synchronized Spend Sub-Lane; interactive full-history Monthly Usage Calendar (`UsageCalendarCard`) with 1-click day jump, prev/next day stepping, and native date picker alongside Monday-aligned 8-week activity heatmap; semantic token composition, Ring-family comparisons (`Agent` donut, `Model` donut/radial gauges, `Workspace` dual master rings + per-project concentric rings, and `Task usage` overview rings + per-task `54×54` concentric dual rings), and collision-free quadrant efficiency bubble map.
- **Slash Command**: `/tokscale` outputs a monthly text summary with token buckets, cache hit rate, estimated cost, and top tasks.
- **Agent Tool**: `tokscale_usage` queries local token usage filtered by `range` (`today`, `yesterday`, `days3`, `week`, `month`, `all`, `custom`), `client`, `model`, `since`, `until`, and `refresh`.

## Notes & Limitations

- **Cost is an estimate**, calculated by `tokscale` pricing tables rather than billing APIs. Models without known pricing report `$0`.
- **Read-only**: the plugin never modifies or moves session transcripts. Cached reports and scope settings are stored under `$DSH_HOME/tokscale-usage` (or `~/.dsh/tokscale-usage`).
- **Incremental scanning**: once initial history is cached, routine refreshes scan a rolling 14-day window and merge into the persisted daily graph; full-history rescans run only on cold cache, `All` range refreshes, or explicit full discovery.

## Development & Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for local DSH symlink setup, architecture guardrails, and Pull Request workflow.

```sh
npm test
```

### Optional Rust Parallel Cold-Scanner

If `rustc` / `cargo` is installed locally, you can build the optional zero-dependency multi-threaded Codex cold-scanner binary for faster initial full scans (no `postinstall` script; automatically falls back to pure Node.js when not built):

```sh
npm run build:native
```

## License

MIT
