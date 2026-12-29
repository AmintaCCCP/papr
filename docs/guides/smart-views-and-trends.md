# 智能视图查询 DSL、零 LLM 本地新兴趋势与精选订阅包指南（Smart Views & Trends）

本指南覆盖 Papr 的三大内容发现与组织子系统（合入于 PR #250 / PR #279，并同步 PR #294 / PR #297 / PR #301 能力至基准提交 `941a59f`）：
1. **智能视图查询 DSL、参数化 SQL 编译与视图编辑弹窗**（`crates/papr-core/src/saved_views.rs`、`src/components/SavedViewDialog.tsx`）
2. **零 LLM 本地新兴趋势发现、话题屏蔽标签与话题动态 Feed 导出**（`crates/papr-core/src/trends.rs`、`src/components/TopicEditorDialog.tsx`、`src/lib/topicMutedTagsI18n.ts`、`src/components/TopicFeedExportPopover.tsx`）
3. **多语言精选订阅包一键幂等订阅与命令面板跨库知识检索**（`crates/papr-core/resources/starter-packs.json`、`src/lib/commandPaletteKnowledge.ts`）

---

## 1. 概述与设计理念

- **可组合、参数化、零注入风险的智能视图**：智能视图（Saved Views）在基础筛选之外引入了可组合查询 DSL，支持 **11 种结构化操作符**、前缀 `-` 取反、引号短语与全文检索混合编排，并可固定至侧边栏实时展示未读/匹配计数。所有用户输入值均严格通过 `rusqlite::types::Value` 参数绑定，绝不拼接原始 SQL 字符串。
- **100% 本地 SQLite 零外部 API 的趋势发现**：新兴趋势（Candidate Topics）完全基于本地数据库中的 `articles`、`article_embeddings`、`article_ai_tags` 与 `topic_articles` 运行，**不调用任何外部 LLM 或网络 API，也不写入 `ai_usage_logs`**。当未归类文章在多个独立订阅源中连续出现聚集信号时，自动进入候选观察列表，达到阈值后可一键晋升为正式「关注话题（Topic）」。
- **多语言精选订阅包开箱即用**：内置 10 套覆盖英文、简体中文与日文的精选订阅包，按主题自动创建或复用对应文件夹并幂等添加订阅源，降低新用户冷启动门槛。

---

## 2. 架构与核心数据流（Mermaid 流程图）

### 图 1：智能视图查询 DSL 解析与参数化 SQL 编译流程

```mermaid
flowchart LR
    INPUT["用户输入 DSL 查询字符串"] --> GUARD["长度与词元护栏校验<br/>MAX_QUERY_LEN = 1024 字节<br/>MAX_QUERY_TOKENS = 32"]
    GUARD -->|"超限"| ERR["返回 ParseError<br/>（含非法词元与修复建议）"]
    GUARD -->|"通过"| LEX["词法切分<br/>支持引号短语与前缀 '-' 取反"]
    LEX --> CLASS{"词元分类"}
    CLASS -->|"state: / tag: / feed: / folder: / has: / saved:<br/>triage: / score: / type: / author: / site:(domain:)"| STRUCT["解析为 StructuredTerm<br/>校验枚举值、分数区间与相对日期区间顺序"]
    CLASS -->|"普通词项 / 引号短语"| FREE["归入 free_text 列表"]
    STRUCT -->|"语法或值非法"| ERR
    STRUCT --> COMP["参数化 SQL 编译器<br/>所有值绑定为 rusqlite::types::Value<br/>folder: 展开为 WITH RECURSIVE matched(id) 递归 CTE"]
    FREE --> FTS["search::build_lexical_where_clause<br/>FTS5 / trigram / LIKE 词法条件"]
    FTS --> COMP
    COMP --> EXEC{"调用入口"}
    EXEC -->|"validate_saved_view_query"| VAL["返回语法校验结果与规范化摘要"]
    EXEC -->|"preview_saved_view /<br/>list_pinned_saved_view_counts"| CNT["返回实时匹配计数与预览文章"]
    EXEC -->|"search_articles_dsl"| LIST["返回完整文章列表"]
```

### 图 2：零 LLM 本地趋势聚类、生命周期演进与精选订阅包订阅流程

```mermaid
flowchart TB
    subgraph Trends["零 LLM 本地新兴趋势流水线（crates/papr-core/src/trends.rs）"]
        SCAN["扫描未归入 topic_articles 的近期文章<br/>默认回看 DEFAULT_WINDOW_DAYS = 14 天<br/>（零外部 API · 不计入 ai_usage_logs）"] --> FILTER["过滤全库宽泛标签<br/>BROAD_TAG_DF = 0.10<br/>BROAD_TAG_MIN_COUNT = 5"]
        FILTER --> EMB{"当前模型是否存在<br/>本地 article_embeddings？"}
        EMB -->|"是"| VEC["向量余弦相似度聚类<br/>VECTOR_CLUSTER_COSINE = 0.86<br/>非宽泛 AI 标签佐证 + 计算归一化质心"]
        EMB -->|"否"| FALL["跨源突增兜底聚类<br/>基于非宽泛 AI 标签与规范化标题短语"]
        VEC --> FEEDGATE{"跨源校验<br/>feed_count >= MIN_FEED_COUNT (2)？"}
        FALL --> FEEDGATE
        FEEDGATE -->|"否"| DROP["忽略单源噪音"]
        FEEDGATE -->|"是"| UPSERT["按 UTC 自然日幂等更新 candidate_topics<br/>累加 hit_count / consecutive_days"]
        UPSERT --> STATUS{"状态与生命周期判定"}
        STATUS -->|"已手动忽略"| DISM["dismissed（保持抑制）"]
        STATUS -->|"hit_count < 3"| OBS["observing（观察中）"]
        STATUS -->|"hit_count >= DEFAULT_UPGRADE_THRESHOLD (3)"| PROMO["promotable（可一键晋升为 Topic）"]
        UPSERT --> LIFE["classify_lifecycle 生命周期<br/>emerging / continuing / cooling"]
    end

    subgraph StarterPacks["精选订阅包一键订阅（starter-packs.json）"]
        PACKS["list_starter_packs<br/>读取 10 套 en/zh/ja 精选包"] --> SUB["subscribe_starter_pack(pack_id)"]
        SUB --> FLD["按 folderName 查找或创建目标文件夹"]
        FLD --> IDEM["遍历 feedUrls 幂等入库<br/>跳过已订阅 URL · 返回新增与跳过统计"]
    end
```

---

## 3. 智能视图查询 DSL（`crates/papr-core/src/saved_views.rs`）

### 3.1 十一种结构化操作符速查表

所有结构化操作符均支持在前面添加 `-` 进行**逻辑取反**（如 `-state:read`、`-tag:sponsor`、`-type:podcast`），且可使用英文双引号包裹含空格的短语（如 `folder:"AI & Engineering"`、`author:"Simon Willison"`、`"distributed systems"`）。多个条件之间默认以 **AND** 组合。

| 操作符 | 支持取值与匹配规则 | 示例 |
| --- | --- | --- |
| **`state:`** | 枚举值：`unread`、`read`、`starred`、`read_later` | `state:unread -state:starred` |
| **`tag:`** | 大小写不敏感匹配用户标签（`tags`）与 AI 自动标签（`article_ai_tags`） | `tag:rust -tag:newsletter` |
| **`feed:`** | 大小写不敏感子串匹配订阅源标题（`feeds.title`），或直接传入纯数字 `feed_id` | `feed:"Cloudflare" feed:42` |
| **`folder:`** | 大小写不敏感子串匹配文件夹名称（`folders.name`），并通过 `WITH RECURSIVE matched(id)` CTE **自动递归匹配命中的所有后代子文件夹**（依据 `folders.parent_id`） | `folder:"AI & Engineering"` |
| **`has:`** | 6 个枚举值：`highlights`（存在划线）、`notes`（存在非空批注）、`summary`（已有 AI 摘要）、`fulltext`（已提取全文）、`translated` / `translation`（已有译文）、`audio`（含播客/音频附件） | `has:highlights has:summary -has:audio` |
| **`saved:`** | 基于 `datetime(COALESCE(a.published_at, a.fetched_at))` 的相对时间区间，支持单位 `m`（分钟）、`h`（小时）、`d`（天） | `saved:7d..`（近 7 天内）、`saved:..24h`（早于 24 小时前）、`saved:30d..7d`（30 天前至 7 天前） |
| **`triage:`** | AI 分诊状态与档位枚举：`must_read`、`worth_reading`、`skippable`、`archived`、`high`、`normal`、`low`、`rescued`、`failed`、`untriaged` | `triage:must_read -triage:archived` |
| **`score:`** | 数值比较阈值（支持 `>=`、`>`、`<=`、`<`、`=`），同时兼容 `0–10` 原生分制与 `0–100` 百分制 | `score:>=8`、`score:>=80` |
| **`type:`** | 订阅源类型别名：`rss`、`youtube`、`podcast`、`newsletter`、`social`、`web`、`local`，并兼容精确 `SourceType` 枚举值 | `type:newsletter`、`-type:podcast` |
| **`author:`** | 大小写不敏感子串匹配文章作者（`articles.author`） | `author:"Simon Willison"` |
| **`site:` / `domain:`** | 按主机边界匹配 `articles.url` 与 `feeds.site_url`（支持精确域名与子域名匹配） | `site:cloudflare.com`、`domain:github.com` |

除上述 11 种操作符外，查询中其余未被识别为操作符的词项与引号短语会自动归入 `free_text`，通过 `search::build_lexical_where_clause` 编译为 FTS5 / trigram / `LIKE` 词法检索条件，实现结构化过滤与全文检索的无缝混用。

### 3.2 查询护栏与安全不变量

| 常量 / 机制 | 数值 / 规则 | 说明 |
| --- | --- | --- |
| **`MAX_QUERY_LEN`** | `1024` 字节 | 限制单条 DSL 查询字符串的 UTF-8 字节长度，防止超长输入造成解析与查询退化 |
| **`MAX_QUERY_TOKENS`** | `32` 个 | 限制结构化操作符与自由文本词项的总词元数，保障 SQL 编译与执行延迟可控 |
| **参数化 SQL 安全不变量** | 100% `rusqlite::types::Value` 绑定 | 解析器产出强类型 `ParsedQuery`，所有用户输入均作为绑定参数传入 SQLite，杜绝 SQL 注入 |
| **可操作错误提示（`ParseError`）** | `message` + `invalid_token` + `suggestion` | 语法错误（如未知操作符、非法 `state:`/`has:` 枚举值或倒置的 `saved:` 区间）会精确定位出错词元并给出修正建议 |
| **智能视图编辑弹窗精雕（PR #297）** | `src/components/SavedViewDialog.tsx` | 优化 DSL 输入框、语法校验反馈、实时匹配预览与侧边栏固定开关在桌面端的布局层次与交互可读性 |

### 3.3 命令面板 6 类跨库知识检索（`src/lib/commandPaletteKnowledge.ts`，PR #279）

桌面端命令面板（`Mod+K`，`src/components/CommandPalette.tsx`）在文章检索之上扩展为统一的**跨库知识检索**入口，提供 **6 个检索分类**（`KNOWLEDGE_CATEGORIES`）：

| 分类 ID（`KnowledgeCategory`） | 检索范围 | 交互与降级说明 |
| --- | --- | --- |
| **`all`** | 聚合全部知识来源（文章 + 高亮 + 话题 + 标签 + 简报） | 按类别分组展示命中条目，支持键盘上下选择直达对应视图 |
| **`article`** | 本地文章库（支持普通关键词与智能视图 DSL 检索） | 直接复用本地 FTS5 / 语义检索与 DSL 过滤 |
| **`highlight`** | 划线与批注库（`highlights`） | 匹配划线正文与用户批注，点击直接跳转至原文章对应高亮 |
| **`topic`** | 关注话题（`topics`） | 匹配话题名称与关键词，展示关联文章计数 |
| **`tag`** | 用户标签与 AI 标签（`tags`） | 匹配标签名并展示未读/总计数量，选中即切入对应标签视图 |
| **`briefing`** | 历史 AI 简报（`briefings`） | 匹配简报标题、范围标签与正文内容，选中直接打开对应简报 |

- **部分失败容错与重试**：四个辅助知识源（`highlights`、`topics`、`tags`、`briefings`）独立并发加载；若其中某一项加载失败，其余分类结果仍正常展示，并在顶部提示具体失败来源与一键重试按钮，不阻塞用户检索。

---

## 4. 零 LLM 本地新兴趋势发现（`crates/papr-core/src/trends.rs`）

### 4.1 核心阈值与常量表

| 源码常量 | 默认值 | 职责与影响 |
| --- | --- | --- |
| **`DEFAULT_WINDOW_DAYS`** | `14` 天 | 每次趋势扫描回看未匹配文章的默认时间窗口 |
| **`MIN_FEED_COUNT`** | `2` 个源 | 形成或推进候选趋势簇所需的最小独立订阅源数，过滤单一源高频刷屏 |
| **`VECTOR_CLUSTER_COSINE`** | `0.86` | 启用本地向量时，将未归类文章聚入同一候选簇的余弦相似度阈值 |
| **`BROAD_TAG_DF`** | `0.10`（10%） | 与 `topics.rs` 一致的全库宽泛标签文档频率上限，过滤泛化标签 |
| **`BROAD_TAG_MIN_COUNT`** | `5` 篇 | 触发宽泛标签文档频率过滤的最小出现次数 |
| **`DEFAULT_UPGRADE_THRESHOLD`** | `3` 次 | 候选簇累计跨日命中次数（`hit_count`）达到该值后，自动从 `observing` 升级为 `promotable` |
| **`ID_CHUNK_SIZE`** | `500` | `WHERE article_id IN (...)` 批量查询分块上限，避免触发 SQLite 变量上限 |

### 4.2 双路径聚类策略

1. **向量聚类主路径（存在本地向量）**：当当前活跃嵌入模型在 `article_embeddings` 中存在向量时，流水线对近 14 天内未归入任何 `topic_articles` 的文章计算余弦相似度（`>= 0.86`），结合非宽泛 AI 标签进行佐证聚类，并计算归一化簇质心向量（centroid blob）供后续持续追踪。
2. **标签 / 标题短语兜底路径（无本地向量）**：当未启用嵌入模型或尚无向量数据时，自动退回跨源突增检测，利用非宽泛 AI 标签与去停用词后的规范化标题短语聚合多源共现主题。

### 4.3 候选状态与生命周期判定规则

- **候选状态（`CandidateTopicStatus`）**：
  - `observing`：新发现的跨源候选簇，按 UTC 日期（`YYYY-MM-DD`）幂等记录每日命中，防止同日重复扫描虚增计数；
  - `promotable`：当 `hit_count >= upgrade_threshold`（默认 `3`）时自动升级，可在 UI 中通过 `promote_candidate_topic` 一键转为正式 Topic；
  - `dismissed`：用户通过 `dismiss_candidate_topic` 忽略后进入抑制状态，后续扫描不再反复弹出打扰。
- **确定性生命周期（`classify_lifecycle` → `CandidateLifecycleState`）**：
  - **`emerging`（新兴上升）**：首次出现（`prior_counts.is_empty()` 或 `consecutive_days <= 1`），或当日文章数显著高于历史日均基线（`today_count >= 1.75 * baseline_avg` 且 `today_count > 0`）；
  - **`cooling`（热度回落）**：此前有活跃记录但当日文章数为 `0`，或当日文章数跌破历史日均基线的 `50%`（`today_count < 0.5 * baseline_avg`）；
  - **`continuing`（持续发酵）**：多日连续出现且当日体量维持在历史基线 `50%` 至 `175%` 区间内。

### 4.4 话题屏蔽标签与动态 Feed 导出（PR #294 / PR #301）

- **话题屏蔽标签（PR #294，`TopicEditorDialog.tsx`、`topicMutedTagsI18n.ts`）**：编辑关注话题时，可为该话题配置屏蔽标签列表（Muted Tags）以排除与主题无关的高噪子标签文章，并提供完整的中/日/英三语说明与校验提示。
- **话题动态 RSS 2.0 / JSON Feed 1.1 导出（PR #301，`TopicFeedExportPopover.tsx`）**：在任意关注话题视图中打开 **`TopicFeedExportPopover`**，可一键复制该话题在本地局域网服务暴露的 `/feeds/topic/<id>.xml`（RSS 2.0）或 `/feeds/topic/<id>.json`（JSON Feed 1.1）订阅链接（支持可选 `?unread=1`、`?limit=` 与 `?token=` 参数），详细路由与弱 ETag/鉴权说明请参阅 [`docs/guides/mobile-pwa.md`](mobile-pwa.md)。

---

## 5. 多语言精选订阅包（`crates/papr-core/resources/starter-packs.json`）

Papr 在编译期内置了 **10 套精选订阅包**，覆盖英文（4 套）、简体中文（3 套）与日文（3 套）：

| 语言（`lang`） | 精选包 ID（`id`） | 主题方向 |
| --- | --- | --- |
| `en` | `en-ai-engineering`、`en-indie-programming`、`en-design-culture`、`en-science-business` | AI 与系统工程、软件工艺与编程语言、设计与长文文化、科学与商业 |
| `zh` | `zh-dev-craft`、`zh-tech-news`、`zh-design-reading` | 中文工程实践、科技资讯、设计与深度阅读 |
| `ja` | `ja-tech-dev`、`ja-daily-news`、`ja-game-life` | 日本技术开发、每日资讯、游戏与生活 |

每套精选包遵循统一的 JSON 结构：
- `id`：全局唯一标识符；
- `lang`：语言分区标签（`en` / `zh` / `ja`）；
- `title` 与 `description`：展示名称与简介；
- `folderName`：一键订阅时自动创建或复用的目标文件夹名；
- `feedUrls`：标准 RSS / Atom 订阅源 URL 列表。

调用 `subscribe_starter_pack` 执行**幂等订阅**：若目标文件夹已存在则直接复用，列表中已订阅的 Feed URL 会自动跳过而不产生重复记录。

---

## 6. 15 个 Tauri IPC 命令映射表（`src-tauri/src/lib.rs`）

| 所属子系统 | IPC 命令名 | 核心职责 |
| --- | --- | --- |
| **智能视图（9 个）** | `list_saved_views` | 列出所有已保存的智能视图（按排序权重返回） |
| | `create_saved_view` | 校验 DSL 并创建新的智能视图（可选固定至侧边栏） |
| | `update_saved_view` | 更新视图名称、图标、DSL 查询或固定状态 |
| | `delete_saved_view` | 删除指定智能视图 |
| | `reorder_saved_views` | 持久化侧边栏与列表中的视图拖拽排序 |
| | `validate_saved_view_query` | 实时解析校验 DSL 语法，返回 `SavedViewValidation` 与建议 |
| | `preview_saved_view` | 试跑 DSL 查询并返回匹配总数与样例文章预览 |
| | `list_pinned_saved_view_counts` | 批量计算全部已固定智能视图的侧边栏实时计数 |
| | `search_articles_dsl` | 执行完整 DSL 查询并返回分页文章结果 |
| **本地趋势（4 个）** | `list_candidate_topics` | 获取当前 `observing` / `promotable` 候选趋势列表与样例文章 |
| | `scan_candidate_topics` | 手动触发一次本地零 LLM 趋势扫描并返回 `TrendScanReport` |
| | `promote_candidate_topic` | 将候选趋势一键晋升为正式关注话题（Topic） |
| | `dismiss_candidate_topic` | 忽略并抑制指定候选趋势，避免后续重复推荐 |
| **精选订阅包（2 个）** | `list_starter_packs` | 读取全部 10 套内置多语言精选订阅包清单 |
| | `subscribe_starter_pack` | 按 `pack_id` 幂等创建/复用文件夹并批量订阅其中全部源 |

---

## 7. 常见错误与故障排查

| 现象 / 报错 | 常见原因 | 排查与解决方法 |
| --- | --- | --- |
| DSL 校验失败提示查询超长或词元过多 | 输入超过 `MAX_QUERY_LEN`（`1024` 字节）或 `MAX_QUERY_TOKENS`（`32` 个词元） | 精简冗余关键词，优先使用 `folder:` / `tag:` 分组过滤代替逐一罗列大量 `feed:` 条件 |
| `saved:` 时间区间报解析错误 | 区间上下界倒置（例如写成 `saved:7d..30d`）或使用了不支持的单位 | 相对时间区间应遵循「较早..较近」顺序，如 `saved:30d..7d`、`saved:7d..`（近 7 天）或 `saved:..24h`（早于 24 小时），仅支持 `m`/`h`/`d` 单位 |
| `state:`、`has:` 或 `triage:` 条件不生效或报错 | 取值拼写不在合法枚举集合内 | `state:` 仅接受 `unread`、`read`、`starred`、`read_later`；`has:` 接受 `highlights`、`notes`、`summary`、`fulltext`、`translated`（`translation`）、`audio`；`triage:` 接受 `must_read`、`worth_reading`、`skippable`、`archived`、`high`、`normal`、`low`、`rescued`、`failed`、`untriaged` |
| 执行 `scan_candidate_topics` 后没有任何新兴趋势产出 | 订阅源数量少于 2 个、近期文章均已归入现有 Topic，或宽泛标签被 `BROAD_TAG_DF = 0.10` 过滤 | 确保至少有 2 个不同订阅源在近 14 天内报道了同一未归类主题；启用本地向量模型（ONNX / Ollama）可显著提升跨词跨语种的聚类召回 |
| 候选趋势一直停留在 `observing` 未变为 `promotable` | 累计跨日命中 `hit_count` 尚未达到 `DEFAULT_UPGRADE_THRESHOLD = 3` | 同日多次扫描为幂等操作不会叠加 `hit_count`，需待该主题在至少 3 个不同 UTC 自然日持续命中后自动升级 |
| 重复点击精选订阅包担心出现重复订阅 | 误以为会重复创建文件夹或订阅项 | `subscribe_starter_pack` 具备完整幂等性，已存在的文件夹与 Feed URL 会自动复用和跳过 |
