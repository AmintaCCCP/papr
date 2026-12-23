# AI 简报定时补跑、外发投递与离线音频指南（Briefing & Audio）

本指南覆盖 Papr 的四个紧密协同的子系统：
1. **定时 AI 简报与漏跑补跑调度**（`src-tauri/src/briefing_scheduler.rs`）
2. **自定义 Webhook 与内置 rustls SMTP 邮件外发**（`src-tauri/src/briefing_delivery.rs`、`src-tauri/src/integrations.rs`）
3. **纯 Rust 语音简报 WAV 合成与章节标记**（`crates/papr-core/src/briefing_audio.rs`）
4. **播客单集离线下载与 LRU 配额缓存管理**（`crates/papr-core/src/podcast_downloads.rs`）

---

## 1. 概述与前置条件

- **AI 简报与外发**：需先在设置中配置可用的 AI 模型（OpenAI 兼容接口、Anthropic 或本地 Ollama）。定时简报复用 Papr 的 AI 分级路由与每日/月度预算护栏。
- **邮件外发（SMTP）**：需拥有支持 TLS（rustls 原生根证书）与 `AUTH PLAIN` 的 SMTP 服务器及应用密码，并在设置中开启 `briefing_smtp`。
- **语音播报 WAV 导出**：无外部 FFmpeg 依赖。选择云端模式（`cloud`）需配置 OpenAI 兼容 TTS 凭据；选择系统模式（`os`）或自动回退模式（`auto`）会调用宿主 OS 语音引擎（macOS `say`、Linux `espeak-ng`/`espeak`/`pico2wave`、Windows PowerShell `System.Speech`）。
- **播客离线缓存**：音频保存在 `app_cache_dir/podcast-cache/`，并通过桌面端独立回环媒体服务（`LocalMediaServerHandle`）提供 HTTP Range 拖拽播放支持。

---

## 2. 调度、外发与音频处理流程图

```mermaid
flowchart TB
    subgraph Scheduler["定时简报与漏跑补跑（briefing_scheduler.rs）"]
        TICK["后台刷新完成后异步触发"] --> LOCK["单飞锁 briefing_scheduler_lock<br/>交互式 AI 对话进行中则主动让行"]
        LOCK --> CALC["compute_due_and_missed_slots<br/>支持 daily / weekly<br/>过去漏跑最多回补 7 天（MAX_BACKFILL_DAYS = 7）"]
        CALC --> CLAIM["按 (schedule_id, scheduled_date) 幂等抢占<br/>连续补跑间隔 3s（BACKFILL_PACE_DELAY）"]
        CLAIM --> GEN["ai_pipelines::run_briefing<br/>复用 AI 路由与预算护栏"]
        GEN -->|"成功"| SAVE["落盘简报 + 通知 + briefings-updated"]
        GEN -->|"无文章"| SKIP["标记 skipped_empty（不打扰通知）"]
        GEN -->|"失败"| FAIL["标记 failed（支持手动 briefing_retry_run 重试）"]
    end

    subgraph Delivery["事务外异步外发（briefing_delivery.rs）"]
        SAVE --> WH["自定义 Webhook<br/>并发上限 4 · 超时 15s<br/>9 个模板占位符替换"]
        SAVE --> SMTP["内置 SMTP 邮件（briefing_smtp）<br/>rustls TLS + AUTH PLAIN · 15s 超时<br/>严格脱敏错误日志"]
    end

    subgraph Audio["纯 Rust 语音简报导出（briefing_audio.rs）"]
        MD["已保存简报 Markdown"] --> PARSE["parse_briefing_sections<br/>清理 Markdown 语法为自然口语段落"]
        PARSE --> TTS{"tts_mode 路由<br/>Auto / Cloud / Os"}
        TTS -->|"Cloud / Auto(有 Key)"| CTTS["OpenAI 兼容 TTS 接口<br/>tts_model / tts_voice"]
        TTS -->|"Os / Auto(无 Key)"| OSTTS["宿主 OS 语音合成"]
        CTTS --> STITCH["重采样至 22050 Hz 单声道 16-bit PCM<br/>节间停顿 850 ms · 标题停顿 350 ms"]
        OSTTS --> STITCH
        STITCH --> WAV["输出 RIFF WAVE<br/>LIST/INFO 元数据 + cue/labl 章节标记"]
    end

    subgraph PodcastCache["播客离线缓存（podcast_downloads.rs）"]
        DL["下载单集（episode-{id}.{ext}）<br/>白名单扩展名 + 路径穿越校验"] --> QUOTA{"总占用 > podcast_cache_quota_mb？<br/>（默认 2048 MiB）"}
        QUOTA -->|"是"| LRU["LRU 自动淘汰<br/>优先已听/已读，其次按 last_accessed_at"]
        QUOTA -->|"否"| READY["就绪 · 本地 Range 播放"]
        LRU --> READY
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

---

## 4. 外发投递：Webhook 与 SMTP 邮件

所有外发网络请求均严格运行在 SQLite 写事务之外，并将结果写入该次运行的 `delivery_logs`（严格脱敏，绝不记录密码、Token 或含凭据的 URL）。

### 4.1 自定义 Webhook 外发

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

### 4.2 内置 SMTP 邮件外发

- **配置存储**：完整 JSON 序列化保存在设置键 **`briefing_smtp`**（通过 `briefing_get_smtp_config` / `briefing_save_smtp_config` 读写）。
- **传输安全**：内置纯 Rust SMTP 客户端，使用 **`tokio-rustls`**（加载操作系统原生信任根证书）加密连接，采用 **`AUTH PLAIN`** 认证，并通过 `sanitize_header_value` 剥离邮件头中的 CR/LF 以防范邮件头注入。
- **多收件人解析**：支持逗号 `,`、分号 `;` 或换行分隔多个邮箱地址（`parse_recipients`）。
- **测试发信**：`briefing_test_smtp` 在 `15s` 超时内向指定的测试邮箱（缺省时为配置中的 `from` 或 `username`）发送测试邮件，验证连通性与认证配置。

---

## 5. 语音播报导出（纯 Rust WAV 合成）

调用 `export_briefing_audio` 可将任意已保存简报导出为带章节标记的标准 `.wav` 音频文件，全程不依赖外部 FFmpeg。

### 5.1 TTS 路由与设置项

| 设置键 | 可选值 / 说明 |
| --- | --- |
| `tts_mode` | `auto`（默认：有云端 API Key 时走云端 TTS，否则自动回退至宿主 OS 语音）\| `cloud`（强制云端，无 Key 时报错）\| `os`（始终使用本地 OS 语音） |
| `tts_model` | 云端 OpenAI 兼容 TTS 模型名称 |
| `tts_voice` | 云端 TTS 音色名称 |
| `ai_base_url` / TTS 专用 Key 与 Base URL | 若未单独配置 TTS Base URL 且当前 AI Provider 为 `openai`，自动复用 `ai_base_url` |

### 5.2 音频参数与 RIFF 章节标记

- **文本清洗**：`parse_briefing_sections` 按标题分段，自动剥离 Markdown 链接（`[label](url)` → `label`）、加粗/斜体/代码标记与引用符号，提升朗读自然度。
- **统一输出格式**：所有音频段经纯 Rust 重采样并拼接为 **`22050 Hz` 单声道 16-bit PCM WAV**（`EXPORT_SAMPLE_RATE = 22_050`）。
- **自然停顿**：
  - 顶级章节之间插入 **`850 ms`** 静音（`SECTION_PAUSE_MS = 850`）；
  - 章节标题与正文之间插入 **`350 ms`** 静音（`HEADING_PAUSE_MS = 350`）。
- **标准章节元数据**：写入标准 RIFF `LIST`/`INFO` 标题信息以及 `cue ` + `LIST`/`adtl`/`labl` 章节标记块，兼容主流音频播放器按章节跳转。

---

## 6. 播客离线缓存与 LRU 配额管理

- **缓存目录与命名**：单集音频下载到 `app_cache_dir/podcast-cache/`，文件名为确定性格式 `episode-<article_id>.<ext>`。
- **扩展名白名单**：仅允许 `mp3`、`m4a`、`ogg`、`opus`、`wav`、`aac`、`flac`、`mp4`（优先依据 MIME 类型推断，其次 URL 后缀，默认回退 `mp3`）。
- **路径安全校验**：`resolve_safe_cache_path` 与 `validate_path_in_cache_dir` 强制校验规范化后的物理路径严格位于缓存目录内部，拦截 `..` 路径穿越与越界符号链接。
- **配额与自动 LRU 淘汰**：
  - 配置键：**`podcast_cache_quota_mb`**，默认 **`2048 MiB`**（`DEFAULT_PODCAST_CACHE_QUOTA_MB = 2048`，即 `2 GiB`），最小生效值 `64 MiB`（低于 `64` 时回退默认）。
  - 每次下载完成后检查已完成缓存总大小；若超出配额，`evict_podcast_cache_if_needed` 自动淘汰旧单集（**优先淘汰已听完/已读的单集，其次按 `last_accessed_at` 最久未使用顺序淘汰**），同时保护当前正在操作的目标单集不被误删。
- **进度与取消**：下载过程每 `200 ms` 节流回报进度，支持随时取消并清理 `.part` 残片。

---

## 7. 常见错误与排查清单

| 现象 / 报错 | 原因分析 | 排查与解决方法 |
| --- | --- | --- |
| 定时简报未按时生成 | 计划未启用、当前正在进行 AI 对话触发让行、预算超限或该时段无新文章 | 检查计划开关与 `briefing_list_runs` 状态：若为 `skipped_empty` 表示时间窗口内无匹配文章；若为 `failed` 可点击重试并检查 AI 预算与模型状态 |
| 新建计划没有自动补跑前 7 天 | 调度器刻意不回补早于计划创建日期的历史槽位 | 属预期保护行为，避免新建计划瞬间触发大量历史 LLM 费用 |
| `SMTP email delivery is disabled in Settings` | 计划填写了收件人，但全局 `briefing_smtp` 未开启 | 在设置页启用 SMTP 邮件外发并先执行「测试发信」验证 |
| `SMTP ... rejected (code 535)` 或超时 `15s` | SMTP 账号密码/应用专用密码错误、端口不支持 TLS 或网络受阻 | 为 Gmail/QQ/163/Fastmail 等生成专用应用密码；确认主机名与 TLS 端口正确 |
| 语音简报导出在 `cloud` 模式下失败 | 未配置云端 TTS API Key 或接口不兼容 OpenAI `/audio/speech` | 补全 TTS API Key，或将 `tts_mode` 切换为 `auto` / `os` 使用本机语音引擎 |
| Linux 下 `os` 模式无法合成语音 | 宿主缺少 `espeak-ng`、`espeak` 或 `pico2wave` | 通过系统包管理器安装 `espeak-ng` 后重试 |
| 离线播客下载后被自动清理 | 总缓存体积超过 `podcast_cache_quota_mb`（默认 `2048 MiB`） | 在播客设置中调大 `podcast_cache_quota_mb` 配额 |
