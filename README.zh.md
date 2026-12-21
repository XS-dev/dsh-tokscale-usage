# dsh-tokscale-usage

[English](README.md) | 中文

面向 DeepSeek Harness（DSH）的本机多 Agent Token 用量与耗时洞察面板。内置基于 Node 22 `node:sqlite` 的 **持久化增量索引引擎** 与 **模型定价表**（覆盖 **21 大主力 Harness，日常刷新 0 次外部 `tokscale` CLI 调用**），并对剩余 35+ 个冷门客户端自动无缝回退至 [@tokscale/cli](https://github.com/junhoyeo/tokscale)。

插件已在依赖中内置 `@tokscale/cli`（官方多平台预编译原生二进制，覆盖 Windows / macOS / Linux 的 x64 与 ARM64，且无 `postinstall` 构建脚本）。安装后自动支持全量冷门客户端回退，**无需手动全局安装 `tokscale`，也不依赖终端 `PATH` 环境变量**。

## 支持的 Harness 与引擎矩阵

| Harness | 标识 | 执行引擎 | 本地数据路径 | 采集方式 |
|---|---|---|---|---|
| **DeepSeek Harness** | `dsh` | **内置原生 (SQLite)** | `~/.dsh/storages/dsh-context/overview-cache.{v3,v1}` | `mtime` 缓存快照解析（兼容 v3 分片与 v1） |
| **OpenAI Codex** | `codex` | **内置原生 (SQLite)** | `~/.codex/sessions/YYYY/MM/DD/*.jsonl` | 持久化字节偏移增量差分 + 二分定位 |
| **Antigravity** | `antigravity` | **内置原生 (SQLite)** | `~/.gemini/antigravity/{conversations/*.db,conversation_summaries.db,brain/*/logs/transcript.jsonl}` | 流式 Protobuf SQLite（含精确 TTFT/解码耗时）+ `transcript.jsonl` 回退 |
| **Claude Code** | `claude` | **内置原生 (SQLite)** | `~/.claude/projects/**/*.jsonl` | 字节偏移增量 + `message.id` 流式去重 |
| **Gemini CLI** | `gemini` | **内置原生 (SQLite)** | `~/.gemini/tmp/*/chats/*.json` | `mtime` 缓存快照解析 |
| **OpenCode** | `opencode` | **内置原生 (SQLite)** | `opencode*.db` / `storage/message/**/*.json` | 只读 SQLite + 旧版 JSON 快照 |
| **Cline** | `cline` | **内置原生 (SQLite)** | `Code/globalStorage/saoudrizwan.claude-dev/tasks/*/ui_messages.json` | `mtime` 缓存快照解析 |
| **Roo Code** | `roocode` | **内置原生 (SQLite)** | `Code/globalStorage/rooveterinaryinc.roo-cline/tasks/*/ui_messages.json` | `mtime` 缓存快照解析 |
| **Kilo Code** | `kilocode` | **内置原生 (SQLite)** | `Code/globalStorage/kilocode.kilo-code/tasks/*/ui_messages.json` | `mtime` 缓存快照解析 |
| **Qwen Code CLI** | `qwen` | **内置原生 (SQLite)** | `~/.qwen/{tmp/*/chats/*.json,projects/**/*.jsonl}` | 快照 + 增量 JSONL |
| **Pi Agent** | `pi` | **内置原生 (SQLite)** | `~/.pi/agent/sessions/**/*.jsonl` | 字节偏移增量 JSONL |
| **Oh My Pi** | `omp` | **内置原生 (SQLite)** | `~/.omp/agent/sessions/**/*.jsonl` | 字节偏移增量 JSONL |
| **GitHub Copilot** | `copilot` | **内置原生 (SQLite)** | `~/.copilot/{session-store.db,otel/*.jsonl}` | 只读 SQLite + 增量 OTEL JSONL |
| **Factory Droid** | `droid` | **内置原生 (SQLite)** | `~/.factory/sessions/**/*.settings.json` | `mtime` 缓存快照解析 |
| **Kimi CLI / Kimi Code** | `kimi` | **内置原生 (SQLite)** | `~/.kimi/sessions/*/*/wire.jsonl` / `~/.kimi-code/sessions/*/*/agents/*/wire.jsonl` | 字节偏移增量 JSONL |
| **OpenClaw** | `openclaw` | **内置原生 (SQLite)** | `~/.openclaw/agents/*/{agent/openclaw-agent.sqlite,sessions/*.jsonl}` | 只读 SQLite（兼容 zstd）+ JSONL 跨源去重 |
| **Kilo CLI** | `kilo` | **内置原生 (SQLite)** | `kilo*.db` | 只读 SQLite（OpenCode 同构 schema） |
| **Block Goose** | `goose` | **内置原生 (SQLite)** | `sessions.db` | 只读 SQLite（`usage_ledger` + 未覆盖余量） |
| **Cursor IDE（缓存）** | `cursor` | **内置原生 (SQLite)** | `~/.config/tokscale/cursor-cache/usage*.{json,csv}` | 只读 `tokscale` 同步缓存（JSON 优先于 CSV） |
| **Amp / Sourcegraph** | `amp` | **内置原生 (SQLite)** | `~/.config/tokscale/amp-cache/threads/*.json` / `~/.local/share/amp/threads/*.json` | 只读 `tokscale` 同步/旧版线程 JSON |
| **LM Studio** | `lmstudio` | **内置原生 (SQLite)** | `~/.lmstudio/server-logs/**/*.log` | 分块增量日志解析（多行 JSON 配平） |
| **其余 35+ 个客户端** | `trae`, `zed`, `kiro`, `warp` 等 | `@tokscale/cli` 回退 | 由 `tokscale` 引擎管理 | 仅在勾选时按需调用子进程 |

> 所有内置原生 Harness 共用同一张持久化增量表 `$DSH_HOME/tokscale-usage/index-v1.sqlite`（WAL 模式），KPI 总量、日/周/月趋势、24h 分时曲线、热力图、月历与项目工作区归因统一从该表聚合，天然口径一致；费用估算内置 2026 常用模型定价表（`lib/pricing.mjs`，自动识别 `-free` / `:free` 为 `$0`），自动读取本地 `tokscale/cache/pricing-{openrouter,litellm}.json` 缓存，并支持在 `$DSH_HOME/tokscale-usage/pricing-overrides.json` 中自定义覆盖单价，未知模型显示 `$0`。

## 安装

- **DSH 插件市场（`dshmarket` / DSH 发现页）**：搜索 `dsh-tokscale-usage` 一键安装。
- **命令行安装（`dsh web` 或指定 profile）**：

```sh
dsh plugin --profile <profile> add https://github.com/XS-dev/dsh-tokscale-usage/releases/download/v1.3.2/dsh-tokscale-usage-1.3.2.tgz
```

## 功能概览

- **左侧栏一级面板（「用量洞察」· 精密遥测设计语言 v1.0）**：
  - **双主题独立冷调矿物色板 & 独立固定顶栏**：分别校准冷调雪花石浅色（Light）与深曜石板深色（Dark）双套低饱和度冷调色板，自动实时跟随 DSH 宿主主题并提供 `◐ 自动 / ☀ 浅色 / ☾ 深色` 一键切换；顶栏与下方滚动舞台物理分离，滚动时绝无顶部内容透出。
  - **可持久化常用 Harness 范围（`⚙ 常用范围`）**：自定义勾选日常使用的客户端（保存于 `~/.dsh/tokscale-usage/scope.json`），过滤未安装的数十个无关客户端，加速日常刷新。
  - **可配置自动保鲜（`⟳ 自动保鲜`）**：单击一键开关自动保鲜，双击弹出 4 档保鲜策略（高频实时 / 均衡保鲜 / 低频节能 / 仅前台同步），持久化保存至 `scope.json`，联动前台可见同步与低频后台定时调度。
  - **Antigravity 与 Codex 真实生成吞吐校准 & 单会话归因**：统一合并 `antigravity-extension` 与 `antigravity-cli`，剥离缓存 Prompt 对吞吐的虚高干扰，并从本地 `transcript.jsonl` 步骤时序只读解算 Antigravity 各模型与各会话真实输出吞吐（`tok/s`）及分时曲线，结合 `conversation_summaries.db` 呈现真实任务标题、项目工作区、步数与费用。
  - **全局两段式交互、后退栈 & 一键回到今日**：全画布图表统一遵循「悬停实时预览 · **单击锁定悬停检视** · **双击触发全局筛选跳转**」，彻底告别误触跳页；配备 20 步筛选历史后退栈（`← 后退` / `Alt+←`）与 `⌂ 回到今日`（`Alt+Home` 及标题点击）一键直达当日初始视图。
  - **纯 SVG 全景环形图、日/周/月趋势 & 月度用量日历**：单日视角采用 24 小时平滑三次样条面积曲线（告别孤立单柱图），多日视角支持 `日 / 周 / 月` 趋势粒度、自适应缩放缓存率纵轴与同步下方伴随费用轨；新增全历史交互式月度「用量日历」卡片（支持单击跳转任意日期、前一天/后一天步进与日期选择器），搭配 8 周活动热力图、`Agent 对比`、`模型比较`、`项目工作区排行` 与 `任务用量详情` 多级同心环形图。
- **斜杠命令**：`/tokscale` 输出本月本机用量文本摘要。
- **Agent 工具**：`tokscale_usage` 支持按 `range`（`today`、`yesterday`、`days3`、`week`、`month`、`all`、`custom`）、`client`、`model`、`since`、`until`、`refresh` 查询本机用量。

## 说明与限制

- **估算费用非实际账单**：费用由 `tokscale` 内置模型单价估算，未收录定价的模型显示为 `$0`。
- **只读不侵入**：插件仅读取本地会话统计，不修改任何会话历史；缓存与范围配置保存在 `$DSH_HOME/tokscale-usage`（或 `~/.dsh/tokscale-usage`）。

## 协作开发与本地测试

详见 [CONTRIBUTING.md](CONTRIBUTING.md)（包含本地 DSH 软链接热重载配置、只读与零构建红线及 PR 流程）。

```sh
npm test
```

### 可选：Rust 多线程冷扫加速

本机若已安装 `rustc` / `cargo`，可手动编译零依赖多线程 Codex 冷扫加速二进制（不设 `postinstall`，未编译时自动无感回退纯 Node.js）：

```sh
npm run build:native
```

## 开源协议

MIT
