# AI 过滤、读者画像标准与去重摘要指南（Triage & Dedup）

本指南覆盖 Papr 的两大信息降噪与聚合子系统（同步基准提交 `941a59f`）：
1. **四层 AI 过滤标准、读者画像生成、低分自适应复投与分诊抽屉筛选**（`crates/papr-core/src/triage.rs`、`src-tauri/src/triage_criteria_commands.rs`、`src/components/TriageCriteriaDialog.tsx`、`src/components/TriageDrawer.tsx`、`src/lib/triageDrawerFilter.ts`）
2. **两阶段 AI 语义去重、Stage 2 恢复重试与摘要保留清理**（`crates/papr-core/src/dedup.rs`、`src-tauri/src/dedup_runner.rs`、`src-tauri/src/commands.rs`）

---

## 1. 概述与设计原则

- **零破坏默认原则（Review-Only）**：AI 过滤（Triage）仅对未读文章打分与分层（`pick` / `normal` / `low`），**绝不自动将低分文章标为已读或删除**；用户可在低分队列中随时通过「挽救（Rescue）」一键拉回并记录为正向兴趣反馈。
- **四层可叠加评分标准**：将全局固定基准规则、个人读者画像（Reader Profile）、文件夹覆盖（Folder Override）与单源覆盖（Feed Override）分层注入 Prompt，既保持评分尺度稳定，又能对特定信息源精细纠偏。
- **两阶段去重 + 断点保护**：去重先在 Stage 1 进行高密度聚类，再在 Stage 2 为每个簇生成结构化合并摘要；遇到模型中途截断或上游瞬时限流/5xx 时自动进行受控重试，并通过独立生命周期清理机制控制历史去重摘要的存储体积。

---

## 2. 端到端数据流（过滤与去重）

```mermaid
flowchart TB
    subgraph Triage["AI 过滤（triage.rs + triage_criteria_commands.rs）"]
        CFG["4 层标准配置（triage_criteria_config）<br/>Base v1 + Reader Profile (≤2000字)<br/>+ Folder Override (≤800字) + Feed Override (≤800字)"]
        FOOT["本地阅读足迹采样<br/>收藏 ≤25 · 划线 ≤20 · 兴趣标签 Top 12<br/>文件夹 ≤30（每组 ≤8 源）"] -.->|"一键生成画像草稿"| CFG
        BATCH["未读文章分批送审<br/>TRIAGE_BATCH_SIZE = 12<br/>刷新上限 36 / 手动上限 120"] --> SCORE["AI 模型初评（0..10 分）"]
        CFG --> SCORE
        SCORE --> CHECK{"score <= low_threshold + margin？<br/>（默认 margin = 1.0）"}
        CHECK -->|"是（低分/边界）"| REVOTE["自适应复投（Adaptive Revote）<br/>最多追加 max_extra_votes (1..2) 次<br/>总投票 ≤ 3 · MIN_VOTES_FOR_LOW = 2"]
        CHECK -->|"否"| WRITE["BEGIN IMMEDIATE 批量事务写入（triage.rs / db.rs）<br/>写入 triage_score / triage_tier / reason"]
        REVOTE --> WRITE
    end

    subgraph Dedup["AI 两阶段去重（dedup.rs + dedup_runner.rs）"]
        WIN["筛选候选文章<br/>窗口默认 72h · 候选 10..1000（默认 100）"] --> S1["Stage 1 / 1.5：有界并发批量聚类<br/>run_stage1_batches_concurrent（JoinSet + Semaphore(2)）<br/>每批 ≤ 24 篇 · 摘要前缀 240/480 字 · 单簇上限 8<br/>共享 DedupRateLimitCoordinator · 按原批次序确定性归并"]
        S1 --> S2["Stage 2：并发摘要生成<br/>STAGE2_CONCURRENCY = 2<br/>单簇输入 ≤ 28,000 字 · 图片 ≤ 16"]
        S2 --> ERR{"输出状态检查"}
        ERR -->|"completed == false<br/>(aiDedupIncomplete)"| COMPACT["紧凑提示词重试 1 次<br/>STAGE2_COMPACT_RETRY_SUFFIX"]
        ERR -->|"非 429 瞬时网络/5xx"| TRANS["退避 1200ms 重试 1 次<br/>STAGE2_TRANSIENT_RETRY_DELAY"]
        ERR -->|"HTTP 429 / 529 限流"| RL["DedupRateLimitCoordinator<br/>Retry-After 钳制 500ms-120s<br/>或 2s-30s 指数退避+500ms抖动<br/>降级串行 1500ms · 单条 ≤2 次 · 连续 4 次熔断"]
        ERR -->|"成功"| STORE["落盘合并摘要 + 关联簇成员"]
        COMPACT --> STORE
        TRANS --> STORE
        RL -->|"恢复重试成功"| STORE
        STORE -.->|"可选保留策略"| CLEAN["dedup_cleanup_digests<br/>默认关闭；开启后按 1..3650 天清理<br/>自动保护收藏/稍后读/有划线摘要"]
    end
```

---

## 3. AI 过滤（Triage）：四层标准与低分自适应复投

### 3.1 四层评分标准架构

过滤标准配置持久化在 SQLite `settings` 表的 **`triage_criteria_config`** 键下（常量 `TRIAGE_CRITERIA_SETTING_KEY`），基础模板版本为 **`BASE_CRITERIA_VERSION = "v1"`**。桌面端通过 `TriageCriteriaDialog.tsx` 提供 4 个配置标签页（`profile`、`revote`、`folders`、`feeds`）：

| 层级 | 说明与上限 | 作用范围 |
| --- | --- | --- |
| **Layer 1：基础评分基准（Base `v1`）** | 内置不可破坏的通用信息密度与原创性基准，保障默认高分阈值 `DEFAULT_HIGH_THRESHOLD = 7.5`、低分阈值 `DEFAULT_LOW_THRESHOLD = 4.0` 语义稳定 | 所有文章 |
| **Layer 2：全局读者画像（`profile`）** | 用户自由描述关注领域、专业背景与反感噪声，上限 **`MAX_READER_PROFILE_CHARS = 2000`** 字符 | 所有文章 |
| **Layer 3：文件夹覆盖（`folders`）** | 为特定订阅分组定制加权或降权规则，单条上限 **`MAX_SCOPE_OVERRIDE_CHARS = 800`** 字符 | 命中该文件夹的文章 |
| **Layer 4：单源覆盖（`feeds`）** | 为特定订阅源定制细粒度过滤规则，单条上限 **`MAX_SCOPE_OVERRIDE_CHARS = 800`** 字符；文件夹与单源覆盖总条目上限 **`MAX_OVERRIDE_ENTRIES = 500`** | 命中该订阅源的文章 |

> 批处理与事务写回边界：每批送审 **`TRIAGE_BATCH_SIZE = 12`** 篇；后台刷新自动触发上限 **`REFRESH_TRIAGE_LIMIT = 36`** 篇，手动触发上限 **`MAX_TRIAGE_LIMIT = 120`** 篇。当 AI 每日/月度预算耗尽时，流水线会立即暂停并返回 `budget_paused = true` 与剩余未评文章数 `remaining`，确保已评结果完整落盘。在数据库落盘阶段（PR #288），分拣批结果写回（`crates/papr-core/src/triage.rs` 中的 `apply_triage_results_with_extras`，配合 `PREFETCH_CHUNK_SIZE = 500` 批量预取文章元信息）以及规则改写回填后的话题重配与重算（`crates/papr-core/src/db.rs` 中的 `reconcile_rewritten_articles`）均统一采用 **`TransactionBehavior::Immediate`（`BEGIN IMMEDIATE`）** 批量事务，消除逐条自动提交开销与并发写锁升级冲突。
>
> 设置表单护栏（PR #231）：`TriageCriteriaDialog.tsx` 与 `TriageDedupSettingsSection.tsx` 对各配置项采用独立读取结算（单项加载失败不会伪造默认值覆盖破坏性清理操作），在字符上限、复投边界、候选上限与去重摘要清理等表单动作中提供互斥锁与二次确认弹窗。

### 3.2 一键生成读者画像草稿（基于本地阅读足迹）

用户无需从空白开始撰写读者画像。点击「基于阅读记录生成画像」会调用 `triage_criteria_generate_profile_draft`，按有界采样规则汇总本地偏好后由 AI 提炼为结构化草稿：

- **近期收藏（Starred）**：最多 **`MAX_FOOTPRINT_STARRED = 25`** 篇标题与来源；
- **近期划线与批注（Highlights）**：最多 **`MAX_FOOTPRINT_HIGHLIGHTS = 20`** 条；
- **订阅结构**：最多 **`MAX_FOOTPRINT_FOLDERS = 30`** 个文件夹，每个文件夹最多采样 **`MAX_FOOTPRINT_FEEDS_PER_FOLDER = 8`** 个订阅源；
- **高频兴趣标签**：筛选权重 `> 0.25` 的标签并截断至前 **12** 个。

### 3.3 低分自适应复投（Adaptive Low-Score Revote）

为防止单次 LLM 采样波动将高价值文章误判为低分，Papr 引入了**低分自适应复投**机制：

- **触发边界**：当文章初评分数满足 `score <= low_threshold + boundary_margin` 时触发复投。默认边界容差 **`DEFAULT_REVOTE_BOUNDARY_MARGIN = 1.0`**（合法配置区间 `0.0..=3.0`）。
- **投票次数护栏**：`max_extra_votes` 限制在 `1..=2`（总投票数上限 **`MAX_TOTAL_REVOTE_VOTES = 3`**），至少累计 **`MIN_VOTES_FOR_LOW = 2`** 票确认低分才最终落入低分队列。
- **成本与精度平衡**：仅对落在低分及边界区间内的少量文章追加复投，高分和明确中间分文章一次通过，兼顾召回安全性与 Token 成本。

### 3.4 低相关分诊抽屉筛选（PR #299，`TriageDrawer.tsx`、`triageDrawerFilter.ts`）

当低相关待审队列（`TriageDrawer`）中积累较多文章时，无需逐条翻找，可直接通过抽屉顶部的多维筛选栏快速定位需要「挽救（Rescue）」的内容：

- **三维度交集筛选（`filterTriageRows`）**：支持按**关键词**（不区分大小写同时匹配文章标题、订阅源名称、AI 分诊理由 `triageReason` 与 AI 标签）、**订阅源（`feedId`）**与 **AI 标签（`tag`）**执行实时交集筛选；
- **动态分面计数（`TriageDrawerFacets`）**：自动统计当前低分队列中各订阅源与 AI 标签的命中条数并生成快速筛选芯片，支持一键清空全部筛选条件（`EMPTY_TRIAGE_FILTER`），且批量挽救/标已读操作与当前筛选上下文安全协同。

### 3.5 相关 IPC 命令

| 命令 | 说明 |
| --- | --- |
| `triage_criteria_get_config` | 读取当前四层过滤标准与复投配置（含默认值回填） |
| `triage_criteria_save_config` | 校验字符上限与区间护栏后保存 `triage_criteria_config` |
| `triage_criteria_preview_prompt` | 针对指定文章/订阅源实时预览最终拼装的四层系统 Prompt |
| `triage_criteria_generate_profile_draft` | 采样本地收藏、划线、订阅树与兴趣标签生成读者画像草稿 |

---

## 4. AI 两阶段去重（Dedup）：恢复重试与摘要生命周期

### 4.1 两阶段流水线与核心阈值

去重算法评测基准与背景参见 [`docs/dedup-benchmark.md`](../dedup-benchmark.md)。在生产实现（`crates/papr-core/src/dedup.rs`）中，两阶段管线受以下硬边界约束：

- **候选窗口与规模**：时间窗口默认 **`DEFAULT_WINDOW_HOURS = 72`** 小时；候选文章数默认 **`MAX_CANDIDATES = 100`**，允许配置范围 **`MIN_CANDIDATES = 10`** 至 **`MAX_CANDIDATES_LIMIT = 1000`**。
- **Stage 1 / Stage 1.5（有界并发高密度聚类，PR #289）**：每批最多 **`STAGE1_MAX_BATCH_SIZE = 24`** 篇；常规文章提取 **`STAGE1_LEAD_CHARS = 240`** 字符导语，标题/摘要歧义文章放宽至 **`STAGE1_AMBIGUOUS_LEAD_CHARS = 480`** 字符；单个去重簇最多容纳 **`MAX_CLUSTER_SIZE = 8`** 篇文章。`src-tauri/src/dedup_runner.rs` 中的 **`run_stage1_batches_concurrent`** 通过 **`tokio::task::JoinSet`** 与 **`tokio::sync::Semaphore(STAGE2_CONCURRENCY = 2)`** 并发调度 Stage 1 主波次（`Stage1WaveMode::Primary`）与 Stage 1.5 跨批对账波次（`Stage1WaveMode::Reconciliation`），全程共享同一个 **`DedupRateLimitCoordinator`**（触发 429 时立即同步降级为串行并执行熔断），并将各批结果写回原始 **`batch_idx`** 槽位以保证最终合并顺序完全确定。
- **Stage 2（并行摘要生成）**：通过有界并发 **`STAGE2_CONCURRENCY = 2`** 为每个事件簇合成结构化中文/英文摘要，单簇合并正文上限 **`STAGE2_CLUSTER_TOTAL_CHARS = 28000`** 字符，最多保留 **`MAX_IMAGES_PER_CLUSTER = 16`** 张代表配图。

### 4.2 Stage 1 / Stage 2 限流协调器、恢复重试与错误脱敏（`dedup_runner.rs`、`ai.rs`）

当面对长新闻簇或不稳定上游 API 时，去重流水线对「输出截断」「一般瞬时网络/5xx 故障」与「HTTP 429 / 529 限流」采用精细化分类恢复，而不是盲目重试或直接丢弃整批任务：

1. **输出截断紧凑重试（Stage 2）**：若模型返回 `completed == false`（对应标准错误码 `aiDedupIncomplete`），自动在 Prompt 末尾追加 **`STAGE2_COMPACT_RETRY_SUFFIX`**（要求精简篇幅并完整闭合结构）并重试 **1 次**。
2. **一般瞬时网络/5xx 故障重试（Stage 2）**：经 `is_transient_stage2_error` 判定为非 429 的网络超时、连接重置或 500/502/503/504 服务端错误时，等待 **`STAGE2_TRANSIENT_RETRY_DELAY = 1200ms`**（可取消）后自动重试 **1 次**。
3. **HTTP 429 / 529 限流分类与 `DedupRateLimitCoordinator`（覆盖 Stage 1 与 Stage 2）**：
   - **限流分类与响应头解析（`AiRateLimitKind` / `parse_retry_after_headers`）**：区分临时 RPM/TPM 限流（`Transient`）与账号/免费层额度耗尽（`QuotaExhausted`）。`parse_retry_after_headers` 依次解析上游 `retry-after-ms`、`Retry-After` 与 `x-ratelimit-reset-requests` 响应头，并将等待时间安全钳制在 **`RATE_LIMIT_RETRY_AFTER_MIN = 500ms`** 至 **`RATE_LIMIT_RETRY_AFTER_MAX = 120s`** 之间。
   - **自适应并发降级与指数退避**：首次遭遇 429 时，协调器立即将有效并发从 `STAGE2_CONCURRENCY = 2` 降级为**串行（并发 1）**并在恢复后保持 **`degraded_pacing = 1500ms`** 的请求间隔；若服务端未提供 `Retry-After`，则按 **`base_backoff = 2s`** 至 **`max_backoff = 30s`** 执行指数退避并叠加 **`max_jitter = 500ms`** 随机抖动。
   - **单条重试与运行级熔断**：单个 Stage 1 批次或 Stage 2 簇最多重试 **`max_retries_per_item = 2`** 次；若整次运行累计出现 **`max_consecutive_rate_limits = 4`** 次连续瞬时 429（或任意一次明确命中 `QuotaExhausted`），立即触发运行级熔断器，快速跳过剩余簇并向 UI 返回脱敏后的可操作提示。
4. **错误脱敏截断**：最终失败的诊断信息经 **`STAGE2_ERROR_MAX_CHARS = 240`** 截断并剥离敏感凭据（如 Bearer Token、`sk-*` 密钥）后再返回 UI，避免超长 HTML 错误页或密钥泄露污染前端提示。

### 4.3 去重摘要保留策略与清理命令

长期运行去重会在本地积累历史合并摘要。Papr 提供可预测的保留与手动清理能力：

- **默认关闭自动清理**：当保留天数设置为空、`"forever"`、`"off"`、`"never"` 或 `<= 0` 时，**不会自动删除任何历史摘要**。
- **有界自动保留**：设置为正整数时自动钳制在 `1..=3650` 天（推荐默认值 **`DEFAULT_DEDUP_RETENTION_DAYS = 30`**，上限 **`MAX_DEDUP_RETENTION_DAYS = 3650`**）。
- **用户资产自动保护**：任何被**收藏（Starred）**、加入**稍后读（Read Later）**或包含**划线/批注（Highlights）**的去重摘要都会被永久豁免，绝不会被批量清理误删。

| 命令 | 说明 |
| --- | --- |
| `dedup_digest_stats` | 查询当前去重摘要总数、受保护摘要数、时间范围与可清理数量 |
| `dedup_delete_digest` | 删除单条指定去重摘要（同时解绑原文章的簇归属状态） |
| `dedup_cleanup_digests` | 按指定保留天数或全局设置批量清理过期且未受保护的去重摘要 |

---

## 5. 常见故障排查

| 症状 | 常见原因 | 排查与解决方法 |
| --- | --- | --- |
| 过滤打分结果感觉与个人偏好偏差较大 | 尚未填写读者画像，或某高频订阅源风格特殊 | 打开「AI 过滤标准」弹窗，先点击**一键生成读者画像草稿**，再在 `folders` / `feeds` 标签页为特定源补充覆盖规则，并用 `triage_criteria_preview_prompt` 确认最终 Prompt |
| 优质文章偶尔被误打低分 | 单次模型采样波动 | 在「低分自适应复投（`revote`）」标签页确认复投已启用，适当调大边界容差（默认 `1.0`，最大 `3.0`）或追加复投次数（`1..=2`），并对误判文章点「挽救」 |
| 过滤中途停止，提示预算已暂停 | 触发每日或月度 AI 预算上限 | 查看 AI 设置中的预算额度，或在 CLI 执行 `papr ai usage --json` 检查当日消耗；待次日重置或调高预算后重新运行 |
| 低分待审抽屉文章太多，难以快速找到想挽救的文章 | 近期多个高频源同时产生大量低分条目 | 在 `TriageDrawer` 顶部使用关键词、订阅源或 AI 标签筛选芯片（PR #299）快速缩小范围后一键挽救或清理 |
| 去重 Stage 2 报 `aiDedupIncomplete` | 单簇内容过多或模型 `max_tokens` 偏小，紧凑重试 1 次后仍被截断 | 在 AI 路由中为去重摘要任务分配上下文/输出上限更宽裕的模型，或适当缩小去重时间窗口与单批候选数 |
| 去重提示 `HTTP 429` 限流熔断并跳过剩余簇 | 免费层/账号额度耗尽（`QuotaExhausted`）或连续 4 次触发瞬时 RPM 限流触发 `DedupRateLimitCoordinator` 熔断 | 稍后重试、调小单批候选数，或在 AI 设置中切换至限流更宽松的模型/供应商或本地 Ollama |
| 去重摘要清理后部分旧摘要依然存在 | 这些摘要已被收藏、加入稍后读或包含划线批注 | 属于预期保护行为；如需强制移除，请在界面对该条目执行单条删除（`dedup_delete_digest`） |
