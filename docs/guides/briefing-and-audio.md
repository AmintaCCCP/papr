# AI 简报定时补跑、外发投递与离线音频指南（Briefing & Audio）

本指南覆盖 Papr 的四个紧密协同的子系统：
1. **定时 AI 简报与漏跑补跑调度**（`src-tauri/src/briefing_scheduler.rs`）
2. **自定义 Webhook、6 平台原生 IM 推送渠道与内置 rustls SMTP 邮件外发**（`src-tauri/src/briefing_delivery.rs`、`src-tauri/src/briefing_channels.rs`、`src-tauri/src/briefing_channel_commands.rs`、`src/components/BriefingChannelsPanel.tsx`、`src-tauri/src/integrations.rs`）
3. **纯 Rust 分段并发语音简报 WAV 合成与章节标记**（`crates/papr-core/src/briefing_audio.rs`）
4. **播客单集离线下载、64 KiB 流式 HTTP Range 服务与 `PlayerBar` 倍速/音量控制**（`crates/papr-core/src/podcast_downloads.rs`、`src-tauri/src/web_server.rs`、`src/player.ts`、`src/components/PlayerBar.tsx`）

---

## 1. 概述与前置条件

- **AI 简报与外发**：需先在设置中配置可用的 AI 模型（OpenAI 兼容接口、Anthropic 或本地 Ollama）。定时简报复用 Papr 的 AI 分级路由与每日/月度预算护栏。
- **原生 IM 推送与邮件外发（SMTP）**：原生 IM 渠道支持 Telegram、飞书（Feishu）、钉钉（DingTalk）、Discord、Slack 与 Bark 共 6 个平台，按平台填写 Bot Token / Webhook URL / Device Key 即可开箱使用（无需手写 JSON 模板）；邮件外发需拥有支持 TLS（rustls 原生根证书）与 `AUTH PLAIN` 的 SMTP 服务器及应用密码，并在设置中开启 `briefing_smtp`。
- **语音播报 WAV 导出与实时逐句朗读**：无外部 FFmpeg 依赖，支持分段并发合成（云端 `CLOUD_TTS_CONCURRENCY = 4` / 系统 `OS_TTS_CONCURRENCY = 2`）。选择云端模式（`cloud`）支持标准 OpenAI 兼容 `/audio/speech` 接口以及 **Fish Audio 原生 `/v1/tts` 协议**（当 Base URL 主机为 `api.fish.audio` 时自动适配）；选择系统模式（`os`）或自动回退模式（`auto`）会调用宿主 OS 语音引擎（macOS `say`、Linux `espeak-ng`/`espeak`/`pico2wave`、Windows PowerShell `System.Speech`）。
- **播客离线缓存、64 KiB 流式 Range 与云端 ASR**：音频保存在 `app_cache_dir/podcast-cache/`，通过桌面端独立回环媒体服务（`LocalMediaServerHandle` + `AsyncFileRangeBody` 64 KiB 异步流式分块）提供 O(1) 堆内存的 HTTP Range 拖拽播放支持；桌面 `PlayerBar` 支持音量/静音持久化与 `0.5x`–`2.5x` 播放倍速控制；云端 ASR 切片上传受 `MAX_CLOUD_CHUNK_BYTES`（`20 MiB`）与有界并发信号量（`tokio::sync::Semaphore`）护栏保护。

---

## 2. 调度、外发与音频处理流程图

```mermaid
flowchart TB
    subgraph Scheduler["定时简报与漏跑补跑（briefing_scheduler.rs）"]
        TICK["后台刷新完成后异步触发"] --> LOCK["单飞锁 briefing_scheduler_lock<br/>交互式 AI 对话进行中则主动让行"]
        LOCK --> CALC["compute_due_and_missed_slots<br/>支持 daily / weekly<br/>过去漏跑最多回补 7 天（MAX_BACKFILL_DAYS = 7）"]
        CALC --> CLAIM["按 (schedule_id, scheduled_date) 幂等抢占<br/>连续补跑间隔 3s（BACKFILL_PACE_DELAY）"]
        CLAIM --> GEN["ai_pipelines::run_briefing<br/>folder 范围递归涵盖所有后代子文件夹文章<br/>briefing_engine_config：均衡配额(3/8/24+零丢弃溢出+papr://article兜底)<br/>ProcessingProfile 自动识别 · 零 LLM BM25 历史检索(K1=1.5/B=0.75)<br/>两阶段 45%/30%/25% 头中尾采样 · 旧知重现"]
        GEN -->|"成功"| SAVE["落盘简报 + 通知 + briefings-updated"]
        GEN -->|"无文章"| SKIP["标记 skipped_empty（不打扰通知）"]
        GEN -->|"失败"| FAIL["标记 failed + 本地化错误通知<br/>aiIncompleteResponse / aiEmptyResponse"]
    end

    subgraph Delivery["事务外异步外发（briefing_delivery.rs + briefing_channels.rs）"]
        SAVE --> WH["自定义 Webhook<br/>并发上限 4 · 超时 15s<br/>9 个模板占位符替换"]
        SAVE --> IM["6 平台原生 IM 推送（briefing_im_channels_json）<br/>Telegram / 飞书 / 钉钉 / Discord / Slack / Bark<br/>纯 Rust HMAC-SHA256 签名 · 自动分片 · 密钥脱敏"]
        SAVE --> SMTP["内置 SMTP 邮件（briefing_smtp）<br/>rustls TLS + AUTH PLAIN · 15s 超时<br/>RFC 2046 multipart/alternative（text/plain + text/html）<br/>RFC 2047 UTF-8 Base64 主题编码 · 严格脱敏错误日志"]
    end

    subgraph Audio["纯 Rust 分段并发语音简报与实时朗读（briefing_audio.rs）"]
        MD["已保存简报 / 文章逐句片段"] --> PARSE["parse_briefing_sections / synthesize_tts_speech<br/>清理 Markdown 语法为自然口语段落"]
        PARSE --> TTS{"tts_mode 路由 + JoinSet/Semaphore 并发<br/>Auto / Cloud / Os"}
        TTS -->|"Cloud / Auto(有 Key)"| CTTS["CLOUD_TTS_CONCURRENCY = 4<br/>OpenAI /audio/speech 或 Fish Audio /v1/tts<br/>错误脱敏截断（200 字）与重试恢复"]
        TTS -->|"Os / Auto(无 Key)"| OSTTS["OS_TTS_CONCURRENCY = 2<br/>宿主 OS 语音子进程并行合成"]
        CTTS --> STITCH["按原始段落顺序重采样至 22050 Hz 单声道 16-bit PCM<br/>节间停顿 850 ms · 标题停顿 350 ms"]
        OSTTS --> STITCH
        STITCH --> WAV["输出 RIFF WAVE（含 LIST/INFO + cue/labl）<br/>或逐句音频缓冲直推前端朗读"]
    end

    subgraph PodcastCache["播客离线缓存、流式 Range 与播放器（podcast_downloads.rs / web_server.rs / PlayerBar）"]
        DL["下载单集（episode-{id}.{ext}）<br/>白名单扩展名 · 路径穿越校验<br/>仅跟随 301/302/303/307/308 重定向"] --> QUOTA{"总占用 > podcast_cache_quota_mb？<br/>（默认 2048 MiB）"}
        QUOTA -->|"是"| LRU["LRU 自动淘汰<br/>优先已听/已读，其次按 last_accessed_at"]
        QUOTA -->|"否"| READY["AsyncFileRangeBody 64 KiB 流式 Range<br/>→ PlayerBar（0.5x-2.5x 倍速 + 音量/静音持久化）"]
        LRU --> READY
        READY -.->|"无官方字幕时按需转写"| ASR["云端 ASR 分片上传（仅跟随 301/302/303/307/308）<br/>单片 ≤ MAX_CLOUD_CHUNK_BYTES (20 MiB)<br/>tokio::sync::Semaphore 有界并发"]
    end
```

---

## 3. 定时 AI 简报与漏跑补跑机制

### 3.1 调度策略与防重护栏

- **频率支持**：支持每日（`daily`）与每周（`weekly`，`day_of_week` 取值 `0` = 周日 .. `6` = 周六），按本地时间 `HH:MM`（`time_of_day`）触发。
- **有界漏跑补跑**：
  - 单个计划的补跑上限为 **`MAX_BACKFILL_DAYS = 7`** 天（按 `backfill_days.clamp(0, 7)` 截断），且**不会回补早于计划创建本地日期（`created_at`）的历史日期**。
  - 漏跑日期按**时间正序（从旧到新）**依次执行，相邻补跑之间固定插入 **`BACKFILL_PACE_DELAY = 3s`** 节流延迟，避免触发上游 LLM 速率限制。
- **单飞锁与交互优先**：调度器持有 `AppState::briefing_scheduler_lock` 防止重入；若检测到用户正在进行交互式 AI 对话或手动简报流式输出，后台调度会主动让行，避免抢占模型额度或卡顿体验。
- **幂等防重与重试**：每次运行前在 SQLite 中以 `(schedule_id, scheduled_date)` 唯一键执行 `claim_briefing_run`。已记录为 `succeeded`、`running`、`failed` 或 `skipped_empty` 的日期不会被自动心跳重复执行或死循环重试；对于失败任务，用户可在界面查看漏跑缺口（`briefing_list_gaps`）、批量补跑（`briefing_backfill_gaps`）或单条手动重试（`briefing_retry_run`）。
- **嵌套文件夹范围选择与后代递归涵盖（PR #256）**：简报与定时计划范围选择器（`src/components/BriefingScopeOptions.tsx`）通过 `flattenFoldersWithPath` 按树形层级渲染完整的 `pathLabel` 选项（如 `Parent / Child`）；当选择任意父文件夹作为简报范围（`folder:<id>`）时，后端自动递归纳入该文件夹及其所有后代子文件夹内的文章，无需手动逐一勾选子目录。
- **调度面板护栏（PR #232）**：桌面端 `BriefingSchedulesPanel` 与 `BriefingScheduleModal` 增加了表单校验、状态锁与防重复提交护栏，避免快速连点导致重复创建或并发触发同一补跑任务。
- **旧知重现开关（`briefing_resurface_highlights`）**：`ai_pipelines.rs` 读取设置键 `briefing_resurface_highlights`（默认在前端「旧知重现 / Resurface」按钮可控），在生成定时或手动简报时自动穿插近期高价值划线与批注，帮助旧知在日常简报中自然复现。
- **桌面通知标准化 AI 错误码本地化**：当后台定时简报出现流式中断（`BriefingOutcome::Incomplete`）或模型返回空结果/取消（`BriefingOutcome::Empty` / `Cancelled`）时，`briefing_scheduler.rs` 统一产出标准化错误码 `aiIncompleteResponse` 与 `aiEmptyResponse`，由 `src-tauri/src/notify.rs` 按当前语言（`zh` / `ja` / `en`）本地化为自然可读的桌面通知文案，避免将原始技术代号直接暴露给用户。

### 3.2 AI 简报引擎四大升级（`briefing_engine_config`，PR #247）

在 `crates/papr-core/src/ai.rs` 与 `src-tauri/src/ai_pipelines.rs` 中，简报生成引擎通过 **`briefing_engine_config`**（对应结构体 `BriefingEngineConfig`）统一编排以下四项核心能力（均仅影响临时 LLM Prompt 上下文，绝不修改本地存储的文章原文）：

1. **无损均衡配额与零丢弃溢出覆盖（`BriefingQuotaConfig`）**：
   - 默认配额：**单订阅源精选上限 `max_featured_per_feed = 3`**、**单文件夹精选上限 `max_featured_per_folder = 8`**、**总精选上限 `max_total_featured = 24`**；
   - **零丢弃溢出层与 `papr://article/<id>` 兜底补齐**：超出精选配额的文章**绝不会被静默丢弃**，而是全部进入紧凑溢出层（coarse snippet）；生成完成后，后置校验会检查每篇输入文章是否均已在正文（代码块外）出现精确的 `papr://article/<id>` 引用，若有遗漏则自动追加兜底条目补齐，确保 100% 输入文章覆盖且避免单个高频源垄断整份简报。
2. **领域处理预设与自动识别（`ProcessingProfile`）**：
   - 支持 `Auto`（`auto_detect_profile = true` 时依据文件夹/订阅源名称与文章关键词自动识别，同时支持按 `folderProfiles` / `feedProfiles` 绑定）、`NewsDigest`（新闻脉络与时间线）、`TechDeepDive`（技术架构、机制、基准与工程权衡）及 `FinanceBrief`（宏观/市场信号、关键数据、催化剂与受影响标的/风险）。
3. **本地零 LLM BM25 历史简报检索（`HistorySearchConfig`）**：
   - 使用标准 BM25 公式（**`K1 = 1.5`**、**`B = 0.75`**）纯本地零 LLM 扫描近期历史简报，自动注入高度相关的往期脉络以追踪事件连续性；
   - 默认参数：**扫描最近 `max_history_docs = 12` 份历史简报**、**最多注入 `max_hits = 3` 条命中**、**最低相关性得分 `min_score = 1.2`**、**单条摘录上限 `max_excerpt_chars = 360`**、**总注入预算 `max_total_chars = 1200`**。
4. **两阶段头中尾采样（`SamplingConfig`）**：
   - 粗览/溢出阶段使用紧凑摘要（`coarse_snippet_chars = 160`），精选与单篇深度阶段（`featured_max_chars = 900`、`deep_article_max_chars = 6000`）对超长文章按 **45% 开头（`head_ratio_pct`） / 30% 中段（`middle_ratio_pct`） / 25% 结尾（`tail_ratio_pct`）** 比例分配上下文预算，段间以 `\n[...]\n` 标记衔接，避免传统头部截断丢失文章结论与关键数据。

### 3.3 简报历史筛选、YAML Frontmatter 导出与批量已读（`src/lib/briefingActions.ts`，PR #279）

桌面端 AI 简报视图（`src/components/AIBriefingView.tsx`）提供以下历史管理与快捷操作能力：

- **历史列表筛选（`filterBriefings`）**：支持按生成来源在 **`all`（全部）**、**`scheduled`（定时生成）** 与 **`manual`（手动生成）** 三档之间快速切换，并可叠加不区分大小写的关键词检索（同时匹配标题、范围标签与正文）。
- **带 YAML Frontmatter 的 Markdown 复制与 `.md` 导出**：`buildBriefingExportMarkdown` 自动组装标准 YAML Frontmatter（含 `title`、`created_at`、`scope`、`days`、`article_count` 以及定时简报专属 `scheduled_date`）与正文 Markdown；`buildBriefingExportFilename` 生成以日期为前缀的安全默认文件名（如 `2026-04-12-<title>.md`），便于一键复制到剪贴板或保存至 Obsidian / Notion 等本地知识库。
- **引用文章批量标为已读**：前端解析当前简报正文中的所有 `papr://article/<id>` 内部引用链接并去重提取文章 ID，支持一键将简报涉及的全部引用原文批量标记为已读，快速清空当日未读队列。

---

## 4. 外发投递：自定义 Webhook、6 平台原生 IM 推送与 SMTP 邮件

所有外发网络请求均严格运行在 SQLite 写事务之外，并将结果写入该次运行的 `delivery_logs`（严格脱敏，绝不记录密码、Token 或含凭据的 URL）。

### 4.1 6 平台原生 IM 推送渠道（PR #289，`briefing_channels.rs`）

针对日常简报推送到个人或团队聊天工具的场景，Papr 内置了 **6 个开箱即用的原生 IM / 移动端推送渠道**（后端位于 `src-tauri/src/briefing_channels.rs` 与 `src-tauri/src/briefing_channel_commands.rs`，前端配置面板为 `src/components/BriefingChannelsPanel.tsx`）：

- **存储与路由**：所有渠道列表以 JSON 持久化在 SQLite `settings` 表的 **`briefing_im_channels_json`** 键（常量 `BRIEFING_IM_CHANNELS_SETTING_KEY`，无需数据库 Schema 迁移）；在简报计划的投递目标列表（`webhook_ids`）中，原生 IM 渠道 ID 统一携带 **`im:`** 前缀（`IM_CHANNEL_ID_PREFIX`），由 `briefing_delivery.rs` 自动分流至 `dispatch_briefing_im_channels`。
- **3 个 Tauri IPC 命令**（`src-tauri/src/briefing_channel_commands.rs`）：
  - `briefing_list_im_channels`：读取全部已保存的原生 IM 推送渠道；
  - `briefing_save_im_channels`：规范化并保存渠道配置列表；
  - `briefing_test_im_channel`：使用共享 HTTP 客户端对单个渠道（含尚未保存的草稿配置）发送短测试简报，返回 `{ ok, latencyMs, statusCode, message, error }`。
- **6 个支持平台、签名算法与分片护栏**：

| 平台（`ImChannelKind`） | 关键配置字段 | 签名 / 格式与分片限制 |
| --- | --- | --- |
| **Telegram**（`telegram`） | `botToken`、`chatId`、可选 `apiBaseUrl`（默认 `https://api.telegram.org`）、`parseMode` | 单条上限 **`TELEGRAM_MAX_CHARS = 4096`** 字符自动分段 |
| **飞书 / Feishu**（`feishu`） | `webhookUrl`、可选 `secret`、`useCard`（交互式卡片 / 纯文本） | 配置 `secret` 时由**纯 Rust RFC 2104 HMAC-SHA256**（`compute_feishu_sign`：`Base64(HMAC-SHA256(key="{ts_secs}\n{secret}", msg=""))`，零新增 crate）自动签名 |
| **钉钉 / DingTalk**（`dingtalk`） | `webhookUrl`、可选 `secret` | 配置 `secret` 时由**纯 Rust HMAC-SHA256**（`compute_dingtalk_sign`：`URL_ENCODE(Base64(HMAC-SHA256(key="{secret}", msg="{ts_ms}\n{secret}")))`）自动附加 `timestamp` 与 `sign` 参数 |
| **Discord**（`discord`） | `webhookUrl`、`useEmbed`（Embed 卡片 / 分段纯文本） | 单条上限 **`DISCORD_MAX_CHARS = 2000`** 字符自动分段 |
| **Slack**（`slack`） | `webhookUrl` | Block Kit 单块上限 **`SLACK_BLOCK_MAX_CHARS = 2900`** 字符分块组装 |
| **Bark**（`bark`） | `barkServerUrl`（默认 `https://api.day.app`，支持自建）、`barkDeviceKey`、可选 `barkGroup` / `barkIcon` | 正文上限 **`BARK_MAX_BODY_CHARS = 3500`** 字符截断保护 |

- **超时与密钥严格脱敏**：单次外发受 `RULE_WEBHOOK_TIMEOUT_SECS = 15s` 超时约束；所有日志与返回错误均经 **`redact_channel_secrets`** 清洗，自动将 Bot Token、签名 Secret、Bark Device Key 以及 Webhook URL 路径/查询中的敏感令牌脱敏，避免凭据泄露到诊断日志或前端提示中。

### 4.2 自定义 Webhook 外发

- **并发与超时**：由 `RULE_WEBHOOK_CONCURRENCY = 4` 限制最大并发数，单请求超时 **`RULE_WEBHOOK_TIMEOUT_SECS = 15s`**。
- **默认 JSON 负载**：当 `POST`/`PUT`/`PATCH` 未配置自定义 Body 模板时，默认发送包含 `title`、`scope`、`days`、`article_count`、`content_markdown`、`created_at` 的 JSON。
- **9 个内置占位符**（`BRIEFING_PLACEHOLDER_TOKENS`）：

| 占位符 | 替换内容 |
| --- | --- |
| `[title]` | 简报标题 |
| `[scope]` | 简报范围标签（如全部、某文件夹或某订阅源） |
| `[days]` | 覆盖天数 |
| `[article_count]` | 纳入简报的文章数量 |
| `[content_markdown]` | 简报完整 Markdown 正文 |
| `[summary]` | 正文前 3 行非标题文本摘要（最多 320 字符） |
| `[description]` | 同 `[summary]` |
| `[published_at]` | 简报创建时间 |
| `[url]` | 固定深链 `papr://briefing` |

### 4.3 内置 SMTP 邮件外发

- **配置存储**：完整 JSON 序列化保存在设置键 **`briefing_smtp`**（通过 `briefing_get_smtp_config` / `briefing_save_smtp_config` 读写）。
- **传输安全**：内置纯 Rust SMTP 客户端，使用 **`tokio-rustls`**（加载操作系统原生信任根证书）加密连接，采用 **`AUTH PLAIN`** 认证，并通过 `sanitize_header_value` 剥离邮件头中的 CR/LF 以防范邮件头注入。
- **RFC 2046 HTML 富文本双格式与 RFC 2047 主题编码（PR #278）**：
  - 邮件体遵循 **RFC 2046 `multipart/alternative`** 结构，同时封装 Base64 编码的 UTF-8 **`text/plain`** 纯文本回退部分与 **`text/html`** 富文本渲染部分（保留标题层级、列表、引用与安全链接排版），兼容现代桌面/移动端邮件客户端及纯文本客户端；
  - 当邮件主题包含非 ASCII 字符（如中文、日文或标点符号）时，`encode_rfc2047_subject` 自动将其编码为符合 **RFC 2047 75 字符单行上限**的 UTF-8 Base64 `=?UTF-8?B?...?=` 编码词，防止乱码或长主题折行破坏邮件头。
- **多收件人解析**：支持逗号 `,`、分号 `;` 或换行分隔多个邮箱地址（`parse_recipients`）。
- **测试发信**：`briefing_test_smtp` 在 `15s` 超时内向指定的测试邮箱（缺省时为配置中的 `from` 或 `username`）发送测试邮件，验证连通性与认证配置。

---

## 5. 语音播报导出（纯 Rust WAV 合成）

调用 `export_briefing_audio` 可将任意已保存简报导出为带章节标记的标准 `.wav` 音频文件，全程不依赖外部 FFmpeg。

### 5.1 TTS 路由、Fish Audio 原生协议与实时逐句朗读

| 设置键 | 可选值 / 说明 |
| --- | --- |
| `tts_mode` | `auto`（默认：有云端 API Key 时走云端 TTS，否则自动回退至宿主 OS 语音）\| `cloud`（强制云端，无 Key 时报错）\| `os`（始终使用本地 OS 语音） |
| `tts_model` | 云端 TTS 模型名称（OpenAI 兼容默认 `tts-1`；Fish Audio 原生协议通过 HTTP `model` 请求头传递） |
| `tts_voice` | 云端 TTS 音色名称（OpenAI 兼容默认 `alloy`；Fish Audio 原生协议映射为 `reference_id`） |
| `ai_base_url` / TTS 专用 Key 与 Base URL | 若未单独配置 TTS Base URL 且当前 AI Provider 为 `openai`，自动复用 `ai_base_url` |

- **Fish Audio 原生 `/v1/tts` 协议自动识别**：当 TTS Base URL 主机为 `api.fish.audio`（且未显式指定 `/audio/speech` 路径）时，`build_cloud_tts_request_spec` 自动切换为 Fish Audio 原生协议，差异对比如下：

| 维度 | OpenAI 兼容接口（默认） | Fish Audio 原生协议（`api.fish.audio`） |
| --- | --- | --- |
| 请求端点 | `<base>/audio/speech` | `<base>/v1/tts`（若已含路径则 `<base>/tts`） |
| 模型传递方式 | JSON Body 字段 `model`（默认 `tts-1`） | HTTP 请求头 `model`（可选） |
| 音色 / 参考声线 | JSON Body 字段 `voice`（默认 `alloy`） | JSON Body 字段 `reference_id`（非空时附带） |
| 文本与输出格式 | `input` + `response_format` | `text` + `format` |

- **分段并发 TTS 合成（PR #288）**：导出完整简报 WAV 时，`briefing_audio.rs` 通过 `tokio::task::JoinSet` 与 `tokio::sync::Semaphore` 并行合成各个口语段落并按原章节索引有序拼接，大幅缩短长简报导出耗时：
  - 云端 TTS 并发上限：**`CLOUD_TTS_CONCURRENCY = 4`**；
  - 宿主 OS 语音子进程并发上限：**`OS_TTS_CONCURRENCY = 2`**。
- **实时逐句朗读 IPC 命令**：阅读器文章朗读（Cloud TTS）通过两项 Tauri 命令与后端协同：
  - `get_tts_engine_status`：查询当前解析后的 TTS 模式、云端是否已就绪及可用状态；
  - `synthesize_tts_speech`：按句子/段落请求云端合成单段音频并返回字节流供前端顺序排队播放。
- **云端 TTS 错误脱敏与重试恢复**：上游返回错误时，`briefing_audio.rs` 对错误响应进行脱敏并截断至 `MAX_CLOUD_TTS_ERROR_CHARS = 200` 字符（防止泄露敏感头或超长 HTML 错误页），前端朗读队列支持在瞬态网络失败后平滑重试恢复而不丢弃当前阅读进度。

### 5.2 音频参数与 RIFF 章节标记

- **文本清洗**：`parse_briefing_sections` 按标题分段，自动剥离 Markdown 链接（`[label](url)` → `label`）、加粗/斜体/代码标记与引用符号，提升朗读自然度。
- **统一输出格式**：所有音频段经纯 Rust 重采样并拼接为 **`22050 Hz` 单声道 16-bit PCM WAV**（`EXPORT_SAMPLE_RATE = 22_050`）。
- **自然停顿**：
  - 顶级章节之间插入 **`850 ms`** 静音（`SECTION_PAUSE_MS = 850`）；
  - 章节标题与正文之间插入 **`350 ms`** 静音（`HEADING_PAUSE_MS = 350`）。
- **标准章节元数据**：写入标准 RIFF `LIST`/`INFO` 标题信息以及 `cue ` + `LIST`/`adtl`/`labl` 章节标记块，兼容主流音频播放器按章节跳转。

---

## 6. 播客离线缓存、64 KiB 流式 Range 与播放器控制

- **缓存目录与命名**：单集音频下载到 `app_cache_dir/podcast-cache/`，文件名为确定性格式 `episode-<article_id>.<ext>`。
- **扩展名白名单与重定向状态码边界**：仅允许 `mp3`、`m4a`、`ogg`、`opus`、`wav`、`aac`、`flac`、`mp4`（优先依据 MIME 类型推断，其次 URL 后缀，默认回退 `mp3`）。播客离线下载（`podcast_downloads.rs`）与云端 ASR 音频拉取（`podcast_asr.rs`）均遵循严格的 HTTP 重定向边界（PR #249）：仅对 **`301`、`302`、`303`、`307`、`308`** 跟随 `Location` 重定向，不再将 `304 Not Modified` 或其他非重定向 `3xx` 状态码误判为缺失 `Location` 头的重定向错误。
- **路径安全校验**：`resolve_safe_cache_path` 与 `validate_path_in_cache_dir` 强制校验规范化后的物理路径严格位于缓存目录内部，拦截 `..` 路径穿越与越界符号链接。
- **配额与自动 LRU 淘汰**：
  - 配置键：**`podcast_cache_quota_mb`**，默认 **`2048 MiB`**（`DEFAULT_PODCAST_CACHE_QUOTA_MB = 2048`，即 `2 GiB`），最小生效值 `64 MiB`（低于 `64` 时回退默认）。
  - 每次下载完成后检查已完成缓存总大小；若超出配额，`evict_podcast_cache_if_needed` 自动淘汰旧单集（**优先淘汰已听完/已读的单集，其次按 `last_accessed_at` 最久未使用顺序淘汰**），同时保护当前正在操作的目标单集不被误删。
- **进度与取消**：下载过程每 `200 ms` 节流回报进度，支持随时取消并清理 `.part` 残片。
- **64 KiB 异步流式 HTTP Range 响应（PR #289，`src-tauri/src/web_server.rs`）**：无论是桌面端独立回环媒体服务（`LocalMediaServerHandle`）还是局域网移动 PWA 服务，读取本地缓存播客文件均采用自定义 `hyper::body::Body` 实现 **`AsyncFileRangeBody`**（`RespBody::FileStream`），以固定 **`AUDIO_STREAM_CHUNK_BYTES = 64 * 1024`（64 KiB）** 分块从已定位的 `tokio::fs::File` 流式输出。无论播客文件体积多大或客户端发起开放式 `Range: bytes=0-` 请求，服务端堆内存占用恒定为 **O(1)**，连接断开丢弃 Body 时立即释放文件句柄与 64 KiB 缓冲区。
- **`PlayerBar` 倍速与音量/静音持久化控制（PR #287，`src/player.ts`、`src/components/PlayerBar.tsx`）**：
  - **播放倍速（`0.5x`–`2.5x`）**：支持预设档位 `PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5]` 以及 `0.05` 步进微调（`MIN_PLAYBACK_RATE = 0.5`、`MAX_PLAYBACK_RATE = 2.5`、`PLAYBACK_RATE_STEP = 0.05`），持久化至 `localStorage` 键 **`player.rate`**；
  - **音量调节与静音切换**：输出音量范围 `[0, 1]`（默认 `1`，静音恢复兜底 `FALLBACK_UNMUTE_VOLUME = 0.7`），分别持久化于 **`player.volume`** 与 **`player.muted`**，且在播客 `<audio>` 与云端 TTS 音频元素之间实时保持同步（切换音轨或加载新音频源时自动重新应用 `defaultPlaybackRate`、`playbackRate`、`volume` 与 `muted`）。
- **播客云端 ASR 有界并发分片上传（`crates/papr-core/src/podcast_asr.rs`）**：当长播客使用云端 ASR（豆包、硅基流动、Groq、OpenAI 等）转写时，音频先按单分片上限 **`MAX_CLOUD_CHUNK_BYTES = 20 * 1024 * 1024`（20 MiB）** 切分校验，再通过 **`tokio::sync::Semaphore`** 限制最大并发上传槽位数，既加速长单集转写，又防止瞬间打满上游速率限制或触发单文件体积超限错误。

---

## 7. 常见错误与排查清单

| 现象 / 报错 | 原因分析 | 排查与解决方法 |
| --- | --- | --- |
| 定时简报未按时生成 | 计划未启用、当前正在进行 AI 对话触发让行、预算超限或该时段无新文章 | 检查计划开关与 `briefing_list_runs` 状态：若为 `skipped_empty` 表示时间窗口内无匹配文章；若为 `failed` 可点击重试并检查 AI 预算与模型状态 |
| 新建计划没有自动补跑前 7 天 | 调度器刻意不回补早于计划创建日期的历史槽位 | 属预期保护行为，避免新建计划瞬间触发大量历史 LLM 费用 |
| `SMTP email delivery is disabled in Settings` | 计划填写了收件人，但全局 `briefing_smtp` 未开启 | 在设置页启用 SMTP 邮件外发并先执行「测试发信」验证 |
| `SMTP ... rejected (code 535)` 或超时 `15s` | SMTP 账号密码/应用专用密码错误、端口不支持 TLS 或网络受阻 | 为 Gmail/QQ/163/Fastmail 等生成专用应用密码；确认主机名与 TLS 端口正确 |
| 定时简报桌面通知提示「AI 响应中断」或「空摘要」 | 上游流式连接中途断开（`aiIncompleteResponse`）或模型返回空内容（`aiEmptyResponse`） | 检查模型上下文/输出上限与网络稳定性，在简报视图点击失败记录的「重试（`briefing_retry_run`）」 |
| 语音简报导出或文章朗读在 `cloud` 模式下失败 | 未配置云端 TTS API Key、Fish Audio `reference_id` 无效或接口不兼容 `/audio/speech` / `/v1/tts` | 检查 `get_tts_engine_status` 返回状态与 Base URL（Fish Audio 填写 `https://api.fish.audio` 或 `https://api.fish.audio/v1` 即可自动走原生 `/v1/tts`），或将 `tts_mode` 切换为 `auto` / `os` |
| 云端播客 ASR 报分片超限或上游限流 | 单个音频切片超过 `MAX_CLOUD_CHUNK_BYTES`（`20 MiB`）或服务商并发配额较低 | 保持默认切片设置并重试；如使用免费/低配额云端密钥，可切换至本地端侧离线 ASR 避免限流 |
| Linux 下 `os` 模式无法合成语音 | 宿主缺少 `espeak-ng`、`espeak` 或 `pico2wave` | 通过系统包管理器安装 `espeak-ng` 后重试 |
| 离线播客下载后被自动清理 | 总缓存体积超过 `podcast_cache_quota_mb`（默认 `2048 MiB`） | 在播客设置中调大 `podcast_cache_quota_mb` 配额 |
