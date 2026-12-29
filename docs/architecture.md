# Papr 系统架构与核心数据流

> **基准提交**：`941a59f`（`main` 分支）  
> **维护提示**：本文档中引用的 crate 结构、模块列表、IPC 命令数、默认端口、安全护栏参数与存储机制均已与主干源码逐项核实。后续如新增/删除 `crates/papr-core/src/` 公共模块、变更 `src-tauri/src/lib.rs` 注册的后台服务或调整关键并发/限流阈值，请同步更新本文档对应章节与目录索引表。

---

## 1. 总体架构概览与 7 个系统分层

Papr 采用**本地优先（Local-First）、单库多端协同**的架构设计。所有客户端——桌面阅读器、独立命令行工具 `papr-cli`、局域网移动 Web/PWA 与浏览器扩展——围绕同一份本地 SQLite 数据库（`papr.db`，WAL 模式）协同工作，无需外部中心服务器或强制账号体系。

按进程边界与职责划分，整个系统分为以下 **7 个分层**：

### 1.1 Tauri v2 桌面宿主（`src-tauri/src/`）

- **入口与状态容器**：`src-tauri/src/lib.rs` 与 `src-tauri/src/state.rs` 在应用启动阶段打开 `app_data_dir/papr.db`，构建单写多读的 `DbPool`（1 个写连接 + `READ_POOL_SIZE = 4` 个 `query_only` 读连接），初始化全局共享的 `AppState`（包含 `DbPool`、`reqwest::Client`、本地 RSSHub `EngineManager`、可选本地正文提取兜底引擎 `WebxtractEngineManager`、离线 `EmbeddingManager`、`MediaCache`、`podcast_cache_dir`、`scripts_dir` 及各类单飞互斥锁与未读计数防抖协调器 `UnreadSurfaceCoordinator`）。
- **IPC 命令注册**：`src-tauri/src/lib.rs` 通过 `tauri::generate_handler!` 统一注册 **316 个 Tauri IPC 命令**（较 `954cf2c` 基线的 299 个新增 17 个：PR #293 选择性 OPML 导入导出 3 个命令 `preview_opml`、`import_opml_selected`、`export_opml_selected`；PR #302/#304 进程内 TinyASR 3 个命令 `get_tinyasr_status`、`download_tinyasr_pack`、`delete_tinyasr_pack` 于 `src-tauri/src/tinyasr_commands.rs`；PR #303/#304 本地神经语音 NeuTTS Mini 1 10 个命令于 `src-tauri/src/local_tts_commands.rs`；PR #306 云端 TTS 模型/音色拉取命令 `fetch_cloud_tts_models`；并包含既有 `briefing_channel_commands.rs`、`wiki_commands.rs`、`triage_criteria_commands.rs`、`platform_auth.rs` 及 `server_lifecycle.rs` 命令），覆盖订阅/嵌套文件夹/画廊视图/单源高级 HTTP 抓取/选择性 OPML/文章读写、本地文档导入与网页剪藏、阅读会话统计、本地 Vault Wiki 编译审批、播客播放与进程内 TinyASR / NeuTTS Mini 1 本地语音及 OpenAI/Fish Audio 分离云端 TTS、AI 摘要/信息卡片/对话/四层分诊与自适应复投/去重与限流协调/简报引擎与 6 平台原生 IM 推送、云同步与 GReader 同步、诊断日志脱敏导出、FSRS 划线复习与预览撤销、自定义脚本、规则/话题/标签、MCP 服务与外发连接器。
- **深链缓冲与事件分发**：`handle_deep_links` 处理 `papr://subscribe?url=...`、`papr://clip?url=...` 与 `papr://briefing/...` 深链。针对冷启动时 Webview 尚未挂载监听器的场景，宿主将订阅 URL 与剪藏 URL 分别同步写入 `AppState` 缓冲并通过 `deep-link-subscribe` / `deep-link-clip` 事件推送，前端挂载后分别通过 `take_pending_deep_link` 与 `take_pending_clip_link` 消费，避免冷启动丢链。
- **后台与内嵌服务编排、诊断日志与关闭到托盘生命周期**：应用运行于 **Tauri 2.13.1** 与 **rustls 0.23.49** 底座（PR #280 升级）；启动时通过 `src-tauri/src/diagnostics.rs`（`init_logger` / `DiagnosticLogger`）注册脱敏诊断日志采集器；宿主在 `setup()` 中按配置拉起定时刷新调度器（`scheduler`，接入 `adaptive_refresh.rs` 自适应错峰调度）、后台向量索引器（`spawn_embedding_indexer`）、定时简报调度与投递（`briefing_scheduler` / `briefing_delivery` / `briefing_channels`，支持自定义 Webhook、RFC 2046 `multipart/alternative` HTML 邮件与 RFC 2047 主题编码，以及 Telegram/飞书/钉钉/Discord/Slack/Bark 六平台原生 IM 推送）、局域网移动 Web 服务（`web_server`）、本地 MCP Streamable HTTP 服务（`mcp_server`）、隔离原生子 Webview 桥（`yt_embed` / `platform_auth` / `page_view`）与系统托盘（`tray`）。当 `close_to_tray` 启用时，宿主拦截主窗口 `WindowEvent::CloseRequested` 隐藏至托盘而非退出，配合 `RunEvent::ExitRequested` 与 macOS `RunEvent::Reopen` 维持后台刷新与快速唤醒；在真正退出触发 `tauri::RunEvent::Exit` 时同步关闭 `web_server`、`mcp_server`、`yt_embed`，并异步调用 `engine.shutdown().await` 与 `webxtract.shutdown().await` 终止本地 RSSHub 与 `webxtract` 子进程，防止孤儿进程驻留端口。

### 1.2 React 19 桌面前端（`src/`）

- **技术栈、按需国际化与渲染入口**：基于 `React 19`、`TypeScript`、`Vite 7`、`Zustand`（客户端 UI 状态与排版偏好）、`TanStack Query`（`staleTime: 30_000`、`refetchOnWindowFocus: false`、`retry: 1` 的服务端状态缓存）与 `TanStack Virtual`（虚拟列表，覆盖文章流与 `HighlightsView` 高亮库），入口在 `src/main.tsx`；`src/i18n.ts` 通过 `LOCALE_LOADERS` 按需动态导入 `en` / `zh` / `ja` 语言包降低首屏体积；本地打包 `Inter Tight`、`Newsreader`、`JetBrains Mono`、`Atkinson Hyperlegible` 字体以消除跨平台字体差异与外链依赖。
- **视觉主题、双光学阅读模式与桌面交互增强**：在 3 套经典主题（`paper` / `frost` / `contrast`）之外提供 **5 套精选风格主题**（`ink-workbench`、`frosted-bento`、`broadsheet-print`、`botanical-study`、`obsidian-nocturne`，定义于 `src/themes.ts` 与 `src/themePresets.css`），并通过 `set_native_backing` 与 macOS `backing.rs` 同步原生窗口背景防闪烁；提供独立 **300 PPI Carta 墨水屏阅读模式**（`src/einkMode.ts`、`src/einkMode.css`、`EinkOverlay`）与**反射式液晶模式（Reflective LCD）**（`src/reflectiveLcd.ts`、`src/components/ReflectiveLcdOverlay.tsx`，含 `olive-stn` / `silver-fstn` / `el-backlit` 三面板，集成于 `EinkControlPopover` 并与 E-Ink 双向互斥）；支持订阅源信噪比高低双榜与一键降噪（`src/lib/feedSignalStats.ts`）、AI 聊天笔记策展与 Obsidian/Markdown 导出（`src/lib/aiChatActions.ts`）、`PlayerBar` 音量/静音持久化与 `0.5x`–`2.5x` 播放倍速控制（`src/player.ts`、`src/components/PlayerBar.tsx`）、桌面端**自定义键盘快捷键**（`src/lib/shortcuts.ts`，24 个动作、WCAG 2.1.4 三档单字符模式、`pref.shortcutOverrides`）与**自定义 CSS 实时注入**（`256 KiB` 上限、NUL 净化、`?safeCss=1` 安全恢复），并由 CI 门禁 `pnpm check:a11y-labels` 守护表单可访问标签与键盘可访问灯箱。
- **类型化 IPC 与流式通道**：`src/api.ts` 集中封装对 `src-tauri/src/commands.rs` 与 `src-tauri/src/wiki_commands.rs` 等宿主命令的 `invoke` 调用，并通过 `@tauri-apps/api/core` 的 `Channel` 接收后端流式进度帧（如 `RefreshProgress`、`AiEvent`、`DedupEvent`、`PodcastAsrProgressEvent`、`TranslateEvent`），同时监听 `feeds-updated`、`mobile-sync`、`deep-link-subscribe`、`deep-link-clip`、`youtube-auth-changed` 等宿主事件。

### 1.3 UI 无关核心库 `papr-core`（`crates/papr-core/src/`）

- **零 Tauri 依赖共享内核**：`crates/papr-core/src/lib.rs` 不依赖任何 Tauri 或桌面 GUI 组件，由桌面宿主（`src-tauri`）与命令行工具（`crates/papr-cli`）共同链接复用，确保两端的 SQLite Schema、抓取解析、清洗、检索与同步逻辑完全一致。
- **36 个公共模块分组**：

| 职责分组 | 公共模块（共 36 个） |
| --- | --- |
| 存储、模型、诊断、校验与错误 | `db`、`models`、`diagnostics`、`error`、`media_cache`、`net_guard` |
| 内容摄取、解析、清洗与动态导出 | `ingestion`（含 `local_doc.rs` 本地文档导入与 `newsletter.rs` 安全净化）、`extraction`（已拆分为 `academic.rs`、`discussions.rs`、`metadata.rs`、`mod.rs`、`site_rules.rs`、`streaming_ssr.rs`、`webxtract.rs`）、`sanitize`（含安全内嵌 SVG 与数学公式渲染）、`opml`、`folo`、`feed_export`（PR #301 标准 RSS 2.0 / JSON Feed 1.1 序列化） |
| 本地运行时与内嵌 HTTP 底座 | `bun_runtime`、`http_server` |
| 检索、智能视图、趋势、话题、分诊与去重 | `search`、`embeddings`、`saved_views`、`trends`、`topics`、`triage`、`dedup`、`dedup_eval` |
| AI、简报语音、知识库编译与间隔复习 | `ai`、`briefing_audio`（含子模块 `local_tts`：NeuTTS Mini 1 本地神经 TTS 引擎与 `CloudTtsProvider` 提供商拆分）、`fsrs`、`wiki_compile` |
| 播客与 YouTube | `podcast`、`podcast_asr`（含子模块 `tinyasr`：进程内 `dkaraush/tinyasr` 本地离线转写）、`podcast_downloads`、`youtube` |
| 多端同步 | `cloud_sync`、`sync` |
| MCP 与 Agent 辅助 | `mcp`、`mcp_setup`、`agent_helpers` |
| 桌面排版辅助 | `fonts`（纯 Rust `fontdb` 系统字体发现） |

### 1.4 独立命令行与 Agent 接口 `papr-cli`（`crates/papr-cli/src/`）

- **共享同一数据库**：`Cargo.toml` 将 `src-tauri`、`crates/papr-core`、`crates/papr-cli` 组织为统一 Cargo Workspace；`papr-cli` 默认定位桌面端数据目录（`com.thomas.papr`）下的 `papr.db`（也支持 `--db` 或 `PAPR_DB` 覆盖），直接链接 `papr-core` 执行读写与刷新。
- **面向 Agent 的 TOON 输出**：默认输出高 Token 效率的 [TOON](https://toonformat.dev) 格式（通过 `toon-format` 编解码，保留 `serde_json` `preserve_order` 字段顺序），对长正文应用截断预算（单篇 `READ_TRUNCATE = 1500`，批量 `BATCH_TRUNCATE = 600`，`--full` 可关闭），并提供结构化错误与退出码。
- **独立 MCP 服务入口**：`papr mcp` 子命令支持 `stdio`（默认）与 `http` 两种传输模式，默认 `--read-only`，显式传入 `--allow-writes` 后开放写入工具。

### 1.5 内嵌局域网移动 PWA 服务（`src-tauri/src/web_server.rs`、`src-tauri/mobile-web/`）

- **无构建编译期内嵌**：`index.html`、`styles.css`、`app.js`、`manifest.webmanifest` 及图标资产均在编译期通过 `include_str!` / `include_bytes!` 内嵌进桌面二进制，零外部构建流水线依赖。
- **默认端口、鉴权模型与动态订阅导出（PR #301）**：基于 `hyper 1` + `tokio` 监听局域网默认端口 **`14320`**（可通过 `web_server_port` 调整，需 `>= 1024`），最大并发连接上限 **`64`**（`MAX_CONNECTIONS`），请求头读取超时 `15s`、请求体超时 `30s`、JSON 请求体上限 `64 KiB`。配对时通过 10 分钟有效期（`PAIR_CODE_TTL = 600s`）的一次性配对码（`?pair=...`）换取持久会话令牌（`web_server_token`）；常规 `/api/*` 路由仅接受 Bearer / HttpOnly Cookie 并拒绝 URL 查询参数携带凭据，而动态 RSS 2.0 / JSON Feed 1.1 导出路由 `/feeds/topic/<id>.{xml,json}`、`/feeds/tag/<name|id>.{xml,json}` 与 `/feeds/starred.{xml,json}` 支持弱 ETag / `304 Not Modified` 协商并额外允许 `?token=` 查询参数以兼容外部 RSS 阅读器。
- **双向同步、手势分诊与 64 KiB 流式离线音频 Range 服务**：移动端发起的任何状态变更均直接操作桌面宿主共享的 `AppState`，并向桌面 Webview 广播 `mobile-sync` 事件触发即时刷新；列表视图支持左右滑动分诊与下拉刷新（含 `tabindex`/`aria-label` 无障碍点击降级，PR #277），阅读器采用二分查找 `findFirstCoveringSpan` 优化高亮包裹（PR #286）；同时 `web_server.rs` 提供独立回环媒体服务 `LocalMediaServerHandle`，通过 **64 KiB 分块异步流式 `AsyncFileRangeBody`**（`AUDIO_STREAM_CHUNK_BYTES = 64 * 1024`，PR #289）支持标准 HTTP Range 请求（`200`/`206`/`416`），以 O(1) 堆内存供桌面 `PlayerBar` 与移动浏览器流畅拖拽播放已缓存的离线播客。

### 1.6 MCP 双传输服务（`crates/papr-core/src/mcp/http.rs`、`src-tauri/src/mcp_server.rs`）

- **统一核心与双入口**：`papr-core::mcp` 实现完整的 JSON-RPC 2.0 调度器、只读/可写工具与资源处理器；`papr-core::mcp::http` 在此之上实现 MCP Streamable HTTP（`POST /mcp`、`GET /mcp` SSE、`DELETE /mcp`），默认绑定回环地址 **`127.0.0.1:14321`**，端点路径 **`/mcp`**。
- **桌面共享与安全护栏**：桌面宿主（`src-tauri/src/mcp_server.rs`）与 `papr-cli`（`papr mcp --transport http`）复用同一套 `papr_core::mcp::http` 实现；桌面内嵌实例通过 `bind_http` 同时共享宿主已加载的 `EmbeddingManager`（避免重复加载 ONNX 模型）与单写多读 **`DbPool`**（避免独立连接引发写锁竞争），并与 `web_server` 共用 `server_lifecycle.rs` 托管启停。HTTP 传输强制校验 `Host` 与 `Origin` 请求头以防止针对 localhost 的 DNS 重绑定攻击，并限制单请求体 `2 MiB`、最大并发连接 `64`、最大会话数 `128`。

### 1.7 零权限 MV3 浏览器扩展（`extension/`）

- **零主机权限嗅探**：`extension/manifest.json` 采用 Manifest V3，不申请任何 `permissions` 或 `host_permissions`，仅在 `http://*/*` 与 `https://*/*` 页面以 `document_idle` 注入 `src/detect.js` 与 `src/content.js` 探测 RSS/Atom/JSON Feed 以及 YouTube、Reddit、Mastodon 等站点订阅源。
- **深链交接（订阅与网页剪藏）**：扩展弹窗（`popup.html`）通过 `papr://subscribe?url=...` 唤起本地桌面应用预填添加源对话框，同时支持通过 `papr://clip?url=...` 一键剪藏当前 HTTP(S) 网页到稍后阅读，由桌面宿主 `handle_deep_links` 接管分发。

---

## 2. 核心架构与数据流示意图（5 张 Mermaid 图）

### 图 1：整体组件与分层架构图

```mermaid
flowchart TB
    subgraph Clients["多端接入层"]
        FE["React 19 桌面前端<br/>Zustand + TanStack Query + src/api.ts"]
        EXT["MV3 浏览器扩展<br/>extension/src/detect.js"]
        PWA["移动端 Web + PWA<br/>src-tauri/mobile-web/"]
        AGENT["外部 AI Agent / MCP 客户端<br/>Claude / Cursor / Codex"]
    end

    subgraph DesktopHost["Tauri v2 桌面宿主（src-tauri/src/ · Tauri 2.13.1 / rustls 0.23.49）"]
        IPC["316 个 IPC 命令 & Channel 流<br/>lib.rs + commands.rs + wiki_commands.rs + briefing_channel_commands.rs<br/>+ tinyasr_commands.rs + local_tts_commands.rs + triage_criteria_commands.rs + state.rs"]
        SCHED["后台调度、托盘与引擎托管<br/>scheduler(adaptive_refresh) / briefing_scheduler / delivery(SMTP + 6 平台 IM)<br/>/ translate / tray(close_to_tray)"]
        WEB["内嵌局域网服务（server_lifecycle）<br/>web_server.rs :14320（PWA 手势分诊 + /feeds/* 动态导出 + 64 KiB AsyncFileRangeBody）"]
        MCPD["内嵌 MCP HTTP 服务（server_lifecycle）<br/>mcp_server.rs 127.0.0.1:14321/mcp"]
        SUBWV["隔离原生子 Webview<br/>yt_embed / platform_auth / page_view"]
        INTEG["导出与集成连接器<br/>integrations.rs + briefing_channels.rs"]
    end

    subgraph CLI["独立命令行进程（crates/papr-cli/）"]
        PCLI["papr CLI（TOON 输出）<br/>papr mcp（stdio / http）"]
    end

    subgraph Core["UI 无关核心库（crates/papr-core/ · 36 个公共模块）"]
        DBPOOL["DbPool（1 写 + 4 读连接池）<br/>db.rs（最新 v55 + BEGIN IMMEDIATE 批量事务）+ FTS5 + diagnostics + net_guard"]
        ING["内容摄取、正文提取与动态导出（含 Stage 4a site_rules.rs）<br/>ingestion(local_doc/newsletter) / extraction/* / sanitize(SVG) / feed_export / bun_runtime"]
        AIENG["AI / 向量 / 去重 / 分诊 / 话题 / 智能视图 / 趋势 / Wiki<br/>ai / embeddings / dedup / triage / topics / saved_views / trends / wiki_compile"]
        SYNCENG["双同步引擎<br/>cloud_sync + sync（GReader）"]
        MCPCORE["MCP JSON-RPC 2.0 & HTTP 核心<br/>mcp/mod.rs + mcp/http.rs + http_server"]
        MEDIA["播客 / 内嵌 TinyASR / NeuTTS Mini 1 / 简报 WAV / FSRS<br/>podcast* / podcast_asr::tinyasr / briefing_audio::local_tts / fsrs"]
    end

    subgraph Storage["本地持久化存储（app_data_dir / app_cache_dir）"]
        SQLITE[("papr.db（SQLite WAL）")]
        FILES["models/ · scripts/ · media-cache/ · podcast-cache/ · rsshub-engine/ · webxtract-engine/"]
    end

    FE -->|"Tauri invoke / Channel / Event"| IPC
    EXT -->|"papr://subscribe · papr://clip 深链"| IPC
    PWA -->|"HTTP :14320 + Bearer/Cookie"| WEB
    AGENT -->|"Streamable HTTP :14321/mcp"| MCPD
    AGENT -->|"stdio / HTTP / Shell"| PCLI

    IPC --> SCHED
    IPC --> INTEG
    IPC --> SUBWV
    WEB -->|"共享 AppState + mobile-sync"| IPC
    MCPD -->|"共享 EmbeddingManager + DbPool"| MCPCORE

    IPC --> DBPOOL
    SCHED --> ING
    SCHED --> AIENG
    IPC --> SYNCENG
    IPC --> MEDIA
    PCLI --> DBPOOL
    PCLI --> ING
    PCLI --> MCPCORE

    DBPOOL --> SQLITE
    ING --> FILES
    AIENG --> FILES
    MEDIA --> FILES
```

---

### 图 2：内容摄取、定时刷新与自定义脚本管线

```mermaid
flowchart LR
    TRIG["触发入口<br/>定时轮询 / 手动刷新 / OPML 导入 / CLI refresh"] --> LOCK["scheduler::refresh_all<br/>单飞锁 AppState::refresh_lock<br/>MAINTENANCE_LAST_RUN_KEY 维护协调"]
    LOCK --> CORE["papr_core::ingestion::refresh::refresh_core<br/>按 RefreshScope（All/Due/Feed/Folder）筛选<br/>Due 模式接入 adaptive_refresh.rs 自适应错峰"]

    CORE --> RSS["RSS / Atom / JSON Feed<br/>sources.rs 实时 URL 归一化（Bluesky/GitHub/ArXiv/Bilibili/小宇宙）<br/>Semaphore 并发 + reqwest rustls + YouTube 多客户端字幕"]
    CORE --> IMAP["IMAP Newsletter<br/>90s 超时（NEWSLETTER_POLL_TIMEOUT_SECS）"]
    CORE --> HTML["HTML CSS 选择器抓源<br/>html_selector.rs"]
    CORE --> SOCIAL["内置社媒解析器<br/>X / 小红书（抖动限频 + Playwright 回退 + XhsCircuitBreaker 熔断）/ 快手"]
    CORE --> RSSHUB["本地 RSSHub 引擎<br/>EngineManager（Bun 子进程）"]
    CORE --> SCRIPT["自定义脚本源<br/>custom_script.rs"]

    subgraph Sandbox["自定义脚本沙箱护栏"]
        GATE["custom_scripts_enabled 开关<br/>默认 false"] --> CANON["scripts_dir 路径规范化<br/>拒绝 .. / 绝对路径 / 越界符号链接"]
        CANON --> EXEC["直调 PATH 解释器（无 shell）<br/>.py / .sh / .ps1 / .js / .rb<br/>超时 1-60s（默认 30s）杀进程组<br/>stdout ≤ 5 MiB · stderr ≤ 4 KiB"]
    end

    SCRIPT --> GATE
    EXEC --> PARSE["feed-rs 解析 + sanitize.rs 清洗<br/>安全内嵌 SVG 与数学公式渲染 · 规则改写后二次清洗"]
    RSS --> PARSE
    IMAP --> PARSE
    HTML --> PARSE
    SOCIAL --> PARSE
    RSSHUB --> PARSE

    PARSE --> UPSERT["分块事务入库 upsert_articles_chunk<br/>单篇 Savepoint 隔离 + 规则与 TopicBatchMatcher 匹配"]
    UPSERT --> DB[("papr.db")]
    UPSERT --> TAIL["桌面端后置管线<br/>节流 3s 推送 feeds-updated<br/>新文章通知 / Webhook / 托盘与角标更新"]
```

---

### 图 3：AI 向量索引、两阶段去重与定时简报管线

```mermaid
flowchart TB
    subgraph Embedding["离线向量索引（embeddings.rs + spawn_embedding_indexer）"]
        ENG["EmbeddingManager<br/>builtin: INT8 ONNX multilingual-e5-small 384维<br/>或 ollama: 分块批量 /api/embed（16条/批）<br/>HTTP 404 时自动回退 /api/embeddings"] --> BLOB[("SQLite BLOB<br/>article_embeddings")]
    end

    subgraph Triage["四层分诊与自适应重评（triage.rs + triage_criteria_commands.rs）"]
        TR4["底座规则 → 读者画像 → 文件夹覆盖 → 单源覆盖<br/>低分边界触发单篇自适应复投（最多 3 票）<br/>绝不自动删除或标已读"]
    end

    subgraph Dedup["两阶段 AI 去重合并与摘要保留（dedup_runner.rs + dedup.rs）"]
        S0["Stage 0：筛选未读候选<br/>默认 72h / 上限 100（10-1000 可配）<br/>提取图片清单（每簇 ≤ 16 张）"]
        S05["Stage 0.5：向量召回与按需补算<br/>内存向量 Z 值校准 + 单例剪枝<br/>无向量时回退词法分块（每批 ≤ 24 篇）"]
        S1["Stage 1 / 1.5：有界并发 LLM 聚类（每簇 2-8 篇）<br/>run_stage1_batches_concurrent（JoinSet + Semaphore(2)）<br/>截断/解析失败增额重试并二分拆批 · 共享 DedupRateLimitCoordinator"]
        S2["Stage 2：并发合成（并发 2 · 全文预算 28000 字）<br/>不完整触发紧凑重试 · 非 429 瞬态 1200ms 重试<br/>429 降级串行 1500ms/指数退避/连续 4 次熔断<br/>[IMG_k] 还原 figure + [k] 转为 papr://article/{id}"]
        S0 --> S05 --> S1 --> S2 --> DCOMMIT["原子提交 db::commit_dedup_cluster<br/>原文标已读 + 摘要手动/批量清理与自动保留策略"]
    end

    subgraph Briefing["定时简报调度与脱敏投递（briefing_scheduler.rs + briefing_delivery.rs + briefing_channels.rs）"]
        BSCHED["briefing_scheduler 单飞锁<br/>交互式 AI 对话优先让行"] --> SLOTS["计算到期与漏跑槽位<br/>最多回补 7 天（MAX_BACKFILL_DAYS = 7）<br/>按 3s 节流（BACKFILL_PACE_DELAY）"]
        SLOTS --> CLAIM["SQLite 幂等抢占<br/>(schedule_id, scheduled_date)"]
        CLAIM --> RUNB["ai_pipelines::run_briefing<br/>briefing_engine_config：均衡配额(3/8/24)+零丢弃兜底<br/>ProcessingProfile · BM25 历史检索 · 两阶段头中尾采样"]
        RUNB --> BSAVE["落盘简报 + 发送 briefings-updated 与桌面通知"]
        BSAVE --> DELIVER["事务外异步外发（dispatch_briefing_deliveries）<br/>自定义 Webhook（并发 4 / 15s）· 6 平台原生 IM（Telegram/飞书/钉钉/Discord/Slack/Bark）<br/>rustls TLS + AUTH PLAIN SMTP（RFC 2046 HTML + RFC 2047 主题）"]
    end

    BLOB -.->|"预热向量索引"| S05
    TR4 --> DB2[("papr.db")]
    DCOMMIT --> DB2
    BSAVE --> DB2
```

---

### 图 4：本地存储与云端增量同步链路

```mermaid
flowchart TB
    subgraph LocalDB["本地存储引擎（crates/papr-core/src/db.rs）"]
        POOL["DbPool（spawn_blocking 卸载）<br/>1 写连接（WAL / busy_timeout 5000ms）<br/>+ 4 读连接（query_only = true）"]
        MIG["追加式迁移 MIGRATIONS（最新 v55：<br/>v52 reading_sessions 表及索引 · v53 feeds.view_mode ·<br/>v54 articles.content_hash / cloud_sync 触发器重构 · v55 feeds.http_fetch_options）<br/>FTS5 全文索引 + 媒体缓存 media_cache"]
        POOL --> MIG --> SQLITE[("papr.db")]
    end

    subgraph CloudSync["通路 A：无服务器增量云同步（cloud_sync/）"]
        CSCONF["独立配置 cloud_sync_*<br/>不干扰 freshrss_*"] --> CSPROBE["HEAD 探测 v1/manifest.json ETag<br/>未变化则短路跳过"]
        CSPROBE -->|"有变化"| CSDIFF["对比 5 域 SHA-256 摘要<br/>subscriptions / article_state / highlights / tags / rules"]
        CSDIFF --> CSMERGE["按域差量拉取 JSONL<br/>CRDT / LWW + deleted Tombstone 合并"]
        CSMERGE --> CSTRANS{"双传输后端"}
        CSTRANS -->|"LocalFolderTransport"| FOLDER["iCloud / Dropbox / OneDrive / Syncthing<br/>临时文件 sync_all + 原子重命名"]
        CSTRANS -->|"WebDavTransport"| WEBDAV["RFC 4918 WebDAV<br/>默认 HTTPS + Basic Auth（局域网可选 HTTP）"]
    end

    subgraph GReader["通路 B：Google Reader API 兼容同步（sync.rs）"]
        GRLOGIN["ClientLogin 认证<br/>FreshRSS /api/greader.php<br/>Miniflux 根路径"] --> GRPUSH["推送 sync_queue 队列<br/>edit-tag（每批 ≤ 100 条）"]
        GRPUSH --> GRSUB["双向订阅收敛<br/>拉取远端 + 并发 4 推送本地源"]
        GRSUB --> GRSTATE["拉取 reading-list<br/>按 URL 对齐本地已读/星标状态"]
    end

    SQLITE <-->|"读写便携状态"| CSMERGE
    SQLITE <-->|"读写 sync_queue 与订阅/状态"| GRSTATE
```

---

### 图 5：局域网移动访问、MCP 接入与隔离原生子 Webview 链路

```mermaid
flowchart TB
    subgraph MobileLAN["局域网移动 PWA 与动态订阅导出（web_server.rs :14320）"]
        PHONE["手机浏览器 / iOS PWA"] -->|"1. ?pair=一次性码（600s TTL）"| PAIR["换取 web_server_token<br/>Bearer / Cookie 会话"]
        PAIR -->|"2. /api/*（并发 ≤ 64，拒绝 Query Token）"| MAPI["共享桌面 AppState 与 DbPool"]
        MAPI -->|"状态变更广播"| MSYNC["emit mobile-sync 事件 → 桌面 Webview 实时刷新"]
        EXTFEED["外部 RSS / JSON Feed 客户端"] -->|"/feeds/{topic,tag,starred}.{xml,json}<br/>允许 ?token= · 弱 ETag / 304 协商"| FEXP["feed_export.rs 序列化输出"]
        LMS["LocalMediaServerHandle<br/>64 KiB AsyncFileRangeBody 流式 HTTP Range"] -->|"O(1) 内存离线播客拖拽播放"| PBAR["桌面 PlayerBar（0.5x-2.5x 倍速 + 音量/静音持久化）"]
    end

    subgraph MCPLayer["MCP 双入口（mcp/http.rs + mcp_server.rs）"]
        CLIENT["Claude / Cursor / Windsurf / Agent"]
        CLIENT -->|"stdio（默认只读）"| CLIMCP["papr mcp（独立 CLI 进程）"]
        CLIENT -->|"Streamable HTTP 127.0.0.1:14321/mcp"| HTTPMCP["桌面内嵌 mcp_server.rs 或 CLI http 模式"]
        HTTPMCP --> GUARD["安全护栏<br/>Host / Origin 严格校验防 DNS 重绑定<br/>默认只读 · --allow-writes / 开关解锁写入"]
        CLIMCP --> MCORE["papr_core::mcp JSON-RPC 2.0 调度器"]
        GUARD --> MCORE
    end

    subgraph IsolatedWV["隔离原生子 Webview（yt_embed.rs + platform_auth.rs）"]
        READER["桌面阅读器（tauri://localhost）"] -->|"IPC: open/seek_youtube_view"| BRIDGE["本地回环 HTTP 重定向桥<br/>http://localhost:{port}/player/{id}<br/>严格 CSP + Referrer-Policy: origin"]
        BRIDGE -->|"顶层重定向规避 WebKit Error 153"| YTWV["独立子 Webview：yt-player / yt-signin / xhs-signin<br/>不在 capabilities/default.json 内<br/>零 Tauri IPC 权限 · 共享持久 Cookie"]
        YTWV -->|"登录态变化"| YTEVT["emit youtube-auth-changed / 读取会话供抓取联动"]
    end
```

---

## 3. 目录到模块索引表（基于提交 `941a59f`）

| 顶层 / 子目录 | 核心职责 | 代表文件 |
| --- | --- | --- |
| `src/` | React 19 桌面端入口、按需懒加载国际化（`LOCALE_LOADERS`）、全局状态、IPC 封装、8 套视觉主题、300 PPI 墨水屏与反射式液晶模式、自定义 CSS 与 `0.5x–2.5x` 倍速/音量播放控制 | `main.tsx`、`App.tsx`、`api.ts`、`i18n.ts`、`store.ts`、`themes.ts`、`themePresets.css`、`einkMode.ts`、`einkMode.css`、`reflectiveLcd.ts`、`player.ts`、`podcastAsr.ts`、`styles.css` |
| `src/components/` | 阅读器与脚注悬浮预览、排版预设、画廊视图（`ResizeObserver` 自适应列宽）、本地阅读统计与信噪比双榜弹窗、统一 OPML 选择性导入导出树弹窗、话题动态订阅导出弹窗、内嵌 TinyASR 与 NeuTTS Mini 1 本地语音设置面板、Vault Wiki 编译审批弹窗、文章 AI 信息卡片弹窗、AI 对话与笔记策展面板、6 平台原生 IM 渠道面板、诊断日志导出分区、平台认证横幅、四层分诊准则与分诊筛选抽屉、墨水屏与反射式液晶控制面板/光学叠加层、播放器栏、快捷键浮层、虚拟化高亮库、金句海报、自定义脚本指引、设置页、AI 简报与定时弹窗 | `OpmlTransferModal.tsx`、`ReaderFootnotePopover.tsx`、`TopicFeedExportPopover.tsx`、`TinyAsrSettingsPanel.tsx`、`LocalTtsSettingsPanel.tsx`、`ReaderTypographyPopover.tsx`、`TriageDrawer.tsx`、`WikiCompileDialog.tsx`、`ReadingAnalyticsDialog.tsx`、`ArticleList.tsx`、`ArticleGallery.css`、`ArticleInfoCardModal.tsx`、`AIChatPanel.tsx`、`BriefingChannelsPanel.tsx`、`DiagnosticExportSection.tsx`、`PlatformAuthBanner.tsx`、`TriageCriteriaDialog.tsx`、`EinkControlPopover.tsx`、`EinkOverlay.tsx`、`ReflectiveLcdOverlay.tsx`、`PlayerBar.tsx`、`ShortcutsOverlay.tsx`、`CustomFontPicker.tsx`、`AIBriefingView.tsx`、`BriefingScheduleModal.tsx`、`HighlightsView.tsx`、`QuotePosterModal.tsx`、`CustomScriptGuide.tsx` |
| `public/` | 首屏渲染前主题/密度/语言防闪烁启动脚本与静态资源 | `boot-theme.js` |
| `src/lib/` | 命令面板跨库知识检索、订阅源健康诊断与信噪比排行、阅读器排版预设与脚注解析、分诊抽屉筛选、话题屏蔽标签国际化、AI 聊天笔记策展与 Obsidian 导出、简报历史筛选与导出、视图模式、文章 AI 信息卡片渲染、离线二维码编码、嵌套文件夹树、AI 对话快捷提示词、诊断导出、离线 Canvas 渲染、A4 PDF/Markdown 导出、图片动作、URL 协议白名单校验、自定义快捷键注册表（WCAG 2.1.4）与平台工具 | `feedHealthDiagnostics.ts`、`triageDrawerFilter.ts`、`readerTypographyPresets.ts`、`readerFootnote.ts`、`topicMutedTagsI18n.ts`、`commandPaletteKnowledge.ts`、`feedSignalStats.ts`、`aiChatActions.ts`、`briefingActions.ts`、`viewMode.ts`、`articleInfoCard.ts`、`offlineQrCode.ts`、`folderTree.ts`、`aiQuickPrompts.ts`、`diagnostics.ts`、`shortcuts.ts`、`safeUrl.ts`、`quotePosterCanvas.ts`、`exportDocument.ts`、`imageActions.ts`、`overlay.ts`、`parsers.ts` |
| `src-tauri/src/` | Tauri v2（2.13.1）桌面宿主、316 个 IPC 命令（含 `tinyasr_commands.rs`、`local_tts_commands.rs`、`wiki_commands.rs`、`briefing_channel_commands.rs` 与 `fetch_cloud_tts_models`）、6 平台原生 IM 推送、脱敏诊断日志采集与导出、关闭到托盘生命周期、后台调度、Stage 1/1.5/2 并发去重、`/feeds/*` 动态导出与 64 KiB `AsyncFileRangeBody` 流式音频 Range、平台登录态窗口、免费翻译降级链、服务生命周期托管与导出连接器 | `lib.rs`、`state.rs`、`commands.rs`、`tinyasr_commands.rs`、`local_tts_commands.rs`、`wiki_commands.rs`、`briefing_channels.rs`、`briefing_channel_commands.rs`、`diagnostics.rs`、`triage_criteria_commands.rs`、`platform_auth.rs`、`server_lifecycle.rs`、`scheduler.rs`、`ai_pipelines.rs`、`dedup_runner.rs`、`briefing_scheduler.rs`、`briefing_delivery.rs`、`web_server.rs`、`mcp_server.rs`、`yt_embed.rs`、`page_view.rs`、`integrations.rs`、`tray.rs`、`notify.rs`、`backing.rs`、`translate.rs` |
| `src-tauri/mobile-web/` | 零构建内嵌移动端 Web + PWA（由 `web_server.rs` 通过 `include_str!` 编译期内嵌，含鉴权取消恢复、触控手势加固、滑动分诊、下拉刷新与 `findFirstCoveringSpan` 二分高亮包裹优化） | `index.html`、`app.js`、`styles.css`、`manifest.webmanifest` |
| `crates/papr-core/src/` | UI 无关共享核心库（36 个公共模块，含 `feed_export`、`wiki_compile`、`briefing_audio::local_tts` 与 `podcast_asr::tinyasr`）：SQLite 池（最新 v55 含 `feeds.http_fetch_options` + `BEGIN IMMEDIATE` 批量事务）、严格脱敏诊断缓冲、智能视图 11 操作符 DSL、零 LLM 趋势、检索、Ollama 分块向量、AI（含文章信息卡片）、并发与本地 NeuTTS Mini 1 语音简报、进程内 TinyASR 播客转写、FSRS、Bun 运行时与 HTTP 底座 | `lib.rs`、`db.rs`、`models.rs`、`feed_export.rs`、`diagnostics.rs`、`error.rs`、`net_guard.rs`、`saved_views.rs`、`trends.rs`、`ai.rs`、`search.rs`、`embeddings.rs`、`dedup.rs`、`dedup_eval.rs`、`topics.rs`、`triage.rs`、`fsrs.rs`、`wiki_compile.rs`、`briefing_audio.rs`、`local_tts.rs`、`podcast.rs`、`podcast_asr.rs`、`podcast_asr_tinyasr.rs`、`podcast_downloads.rs`、`youtube.rs`、`sync.rs`、`media_cache.rs`、`fonts.rs`、`sanitize.rs`、`bun_runtime.rs`、`http_server.rs`、`opml.rs`、`folo.rs`、`mcp_setup.rs`、`agent_helpers.rs` |
| `crates/papr-core/resources/` | 编译期内嵌的多语言精选订阅包清单（10 套 `en`/`zh`/`ja` 订阅包） | `starter-packs.json` |
| `crates/papr-core/src/extraction/` | 五阶段原生正文提取（含 Stage 4a 8 站点内置规则层）与可选本地 `webxtract` 兜底引擎 | `mod.rs`、`streaming_ssr.rs`、`metadata.rs`、`discussions.rs`、`academic.rs`、`site_rules.rs`、`webxtract.rs` |
| `crates/papr-core/src/ingestion/` | 多源抓取与解析管线（含实时 URL 归一化、自适应刷新与错峰调度、RSS/Atom/JSON、IMAP 安全净化、本地文档导入、HTML 选择器、社媒、RSSHub、自定义脚本） | `sources.rs`、`adaptive_refresh.rs`、`refresh.rs`、`fetch.rs`、`parse.rs`、`discovery.rs`、`newsletter.rs`、`local_doc.rs`、`html_selector.rs`、`custom_script.rs`、`parsers/`、`rsshub/` |
| `crates/papr-core/src/cloud_sync/` | 无服务器增量云同步引擎（5 域 JSONL、CRDT/LWW 合并、`feeds.view_mode` 同步、排除 `web_clip`/`local_document`、本地文件夹与 WebDAV 传输） | `mod.rs`、`model.rs`、`merge.rs`、`transport.rs` |
| `crates/papr-core/src/mcp/` | MCP JSON-RPC 2.0 协议实现与 Streamable HTTP 服务器（stdio 与 HTTP 共用） | `mod.rs`、`http.rs` |
| `crates/papr-cli/src/` | 独立 Agent CLI（TOON 输出）、MCP 独立入口与客户端配置助手 | `main.rs`、`setup.rs`、`toon.rs` |
| `extension/` | 零权限 Manifest V3 浏览器扩展（页面源探测、YouTube 实时 DOM 识别、重载重扫、`papr://subscribe` 订阅与 `papr://clip` 网页剪藏） | `manifest.json`、`src/detect.js`、`src/content.js`、`src/background.js`、`popup.js` |
| `skills/papr-rss/` | 面向 Claude Code / Codex 等 Agent 的按需加载技能文档 | `SKILL.md` |

---

## 4. 关键安全边界与并发约定速查

- **SQLite 并发约定**：写操作严格串行经由 `DbPool::write`（WAL 模式 + `busy_timeout = 5000ms`），读操作并发分发至 4 个 `query_only = true` 读连接，且全部卸载到 `tokio::task::spawn_blocking`，避免阻塞 Tokio 异步工作线程；桌面内嵌 MCP HTTP 服务共享宿主 `DbPool` 与 `EmbeddingManager`；外部进程（如 `papr-cli`）写入时，`DbPool` 通过 `external_file_fingerprint` 对主库、`-wal` 与 `-shm` 前 48 字节头计算指纹以失效缓存。
- **Ollama 向量分块与协议兼容**：`OllamaEmbedder` 默认按 **`OLLAMA_EMBED_CHUNK_SIZE = 16`** 分块调用批量 `/api/embed`；遇到 HTTP `404` 时自动探测回退至旧版 `/api/embeddings`，且**仅在 `/api/embeddings` 确实成功后才锁定回退标志**，防止因「模型尚未拉取」导致的 404 永久禁用新版批量接口。
- **单飞锁保护、托盘驻留与退出清理**：定时刷新（`refresh_lock`）、AI 去重（`DedupRunGuard`）、定时简报（`briefing_scheduler_lock`）、移动 Web 服务启停（`web_server_lock`）与 MCP HTTP 启停（`mcp_server_lock`）均由独立锁保护，防止并发重入；`close_to_tray` 开启时，主窗口 `WindowEvent::CloseRequested` 仅隐藏窗口而不终止进程，通过 `RunEvent::ExitRequested`（拦截隐式退出）与 macOS `RunEvent::Reopen`（点击 Dock 重新显示）维持托盘后台运行；用户显式退出触发 `RunEvent::Exit` 时统一回收 `web_server`、`mcp_server`、`yt_embed` 以及本地 RSSHub / `webxtract` 子进程。
- **诊断日志严格脱敏与安全导出**：`src-tauri/src/diagnostics.rs` 与 `crates/papr-core/src/diagnostics.rs` 通过有界环形缓冲（800 条 / 512 KiB / 单字段 4096 B）与防重入 `DiagnosticLogger` 采集运行日志，全链路将敏感键、认证头、Cookie、代理密码及 URL 凭据替换为 `[REDACTED]`；`export_diagnostic_report` 仅在内存中渲染并返回脱敏内容与建议文件名，不接受前端传入任意路径，落盘统一交由原生保存对话框 `saveTextFile` 完成。
- **CSP、URL 协议白名单、子进程与子窗口隔离**：
  - Tauri 主窗口启用严格 `csp` 与开发态 `devCsp` 双策略（PR #227），摄取、WebView 导航、外部链接打开与导出链接统一强制 **HTTP(S) URL 协议白名单**（含前端 `src/lib/safeUrl.ts`，PR #228）；
  - 规则改写 HTML 后强制执行二次 `sanitize` 清洗；自定义脚本默认关闭（`custom_scripts_enabled = false`）并锁定在 `scripts_dir`；本地 RSSHub 子进程路由配置通过**危险环境变量黑名单**（`DISALLOWED_ENV_KEY_PREFIXES`：`LD_`、`DYLD_`、`BUN_`、`PLAYWRIGHT_`、`OPENSSL_` 及 `DISALLOWED_ENV_KEYS` 如 `NODE_OPTIONS`/`NODE_TLS_REJECT_UNAUTHORIZED`/`PATH`/`PORT` 等，PR #226）拦截高危系统与运行时键注入；
  - MCP HTTP 默认仅监听 `127.0.0.1:14321` 并强制校验 `Host`/`Origin`；
  - YouTube 播放窗口（`yt-player`）、YouTube 登录窗口（`yt-signin`）与小红书登录窗口（`xhs-signin`）均未列入 `capabilities/default.json`，具备**零 Tauri IPC 权限**（PR #242）。
- **前端交互安全、免费翻译容错与无障碍门禁**：
  - 桌面端快捷键提供 WCAG 2.1.4 三档单字符门控（`single`/`alt`/`off`）与 `pref.shortcutOverrides` 冲突检测；自定义 CSS 受 `256 KiB` UTF-8 上限、NUL 净化及 `?safeCss=1` 安全绕过保护（PR #236）；
  - 免密钥免费翻译通过 `Google (clients5)` → `Google (googleapis)` → `Bing` → `DeepL` 四端点有序降级与每端点 `EndpointCircuitBreaker`（默认冷却 `300s`、`Retry-After` 上限 `24h`）保障可用性（PR #237）；
  - 前端与跨端无障碍持续加固（移动端 PWA/浏览器扩展无障碍 PR #235、`CustomFontPicker` ARIA 组合框键盘导航 PR #238、桌面端无障碍加固 PR #241、全量 CSS 样式表自动发现令牌校验 PR #243），CI 流水线强制执行 `pnpm check && pnpm check:tokens && pnpm check:a11y-labels && pnpm build && pnpm test`。
