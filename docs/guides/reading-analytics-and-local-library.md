# 本地阅读统计、本地文档库、网页剪藏与画廊视图指南（Reading Analytics & Local Library）

本指南覆盖 Papr 的本地阅读洞察与个人资料库扩展子系统（合入于 PR #274，并同步 PR #286 / PR #287 / PR #296 / PR #297 能力至基准提交 `941a59f`）：
1. **本地阅读会话记录、多维阅读统计与订阅源信噪比高低双榜**（`crates/papr-core/src/db.rs`、`src-tauri/src/commands.rs`、`src/lib/feedSignalStats.ts`、`src/components/ReadingAnalyticsDialog.tsx`）
2. **本地文档导入（MD / TXT / EPUB / PDF）、导入后「立即阅读」与安全解析护栏**（`crates/papr-core/src/ingestion/local_doc.rs`、`src/components/AddFeedDialog.tsx`）
3. **一键网页剪藏（`papr://clip`）与单源画廊视图（`ResizeObserver` 自适应列宽）**（`src-tauri/src/lib.rs`、`src-tauri/src/commands.rs`、`src/components/ArticleList.tsx`、`src/components/ArticleGallery.css`、`src/lib/viewMode.ts`）
4. **SQLite v52–v54 迁移与云同步隔离边界**（`crates/papr-core/src/cloud_sync/mod.rs`）

---

## 1. 概述与前置条件

本子系统将 Papr 从纯 RSS/播客订阅器进一步延伸为统一的**个人本地阅读库与阅读习惯复盘空间**：
- **100% 本地阅读统计**：自动记录文章阅读时长会话并在本地聚合趋势与活跃度，数据完全保存在本机 `papr.db`，不向任何外部统计服务上报。
- **离线文档统一纳管**：可直接导入本地 `.md`、`.markdown`、`.txt`、`.epub` 与 `.pdf` 文件，经安全清洗后与订阅文章共享同一套排版、双语翻译、划线复习、FTS5 搜索与 AI 总结能力。
- **随时剪藏任意网页**：在桌面端「添加源 → 网页剪藏」或通过浏览器扩展点击「保存页面到稍后阅读（`papr://clip?url=...`）」，即可即时抓取正文并归档至本地库。
- **按源切换画廊视图**：针对摄影、设计、漫画或视觉资讯类订阅源，可单独切换为画廊卡片布局（`gallery`），其余文本源保持经典列表布局（`list`）。

### 数据库前置演进（SQLite 迁移 v52–v54）

| 迁移版本 | 核心变更内容（`crates/papr-core/src/db.rs`） | 对应能力 |
| --- | --- | --- |
| **v52** | 新增 `reading_sessions` 表（记录 `article_id`、`started_at`、`ended_at`、`duration_secs` 等）及相关时间/文章索引 | 本地阅读会话采集与统计聚合 |
| **v53** | 在 `feeds` 表新增 `view_mode` 列（单源默认列表或画廊模式） | 单源画廊视图持久化与云同步 |
| **v54** | 在 `articles` 表新增 `content_hash` 列；规范化 `reading_sessions` 时间戳格式；重构 `cloud_sync` 触发器以监听 `feeds.view_mode` 变更并严格排除 `web_clip` 与 `local_document` | 本地文档 SHA-256 去重与云同步严格隔离 |

---

## 2. 多阶段数据流与云同步隔离架构图（Mermaid）

```mermaid
flowchart TB
    subgraph LocalImport["阶段 1：本地文档导入与去重管道（ingestion/local_doc.rs）"]
        PICK["pick_local_documents / 拖入文件<br/>支持 md / markdown / txt / epub / pdf"] --> LIMIT["体积与解压护栏校验<br/>单文件 ≤ 50 MiB（DEFAULT_MAX_LOCAL_DOC_BYTES）<br/>EPUB：≤ 2,048 条目 · 单条目 ≤ 16 MiB · 总计 ≤ 64 MiB"]
        LIMIT --> HASH["计算原始字节 SHA-256（content_hash）<br/>生成确定性 guid = local-doc:<canonical_path>"]
        HASH --> SAN["解析正文 + sanitize::sanitize 净化"]
        SAN --> DEDUP{"相同 guid 已存在？"}
        DEDUP -->|"hash 相同"| SKIP["幂等跳过重复导入"]
        DEDUP -->|"hash 变更 / 新文件"| LOCALDB[("Local Library 虚拟源<br/>source_type = local_document")]
    end

    subgraph WebClip["阶段 2：网页剪藏与深链消费（lib.rs + commands.rs）"]
        EXT["浏览器扩展 #clip-btn<br/>papr://clip?url=..."] --> DL["handle_deep_links<br/>缓冲 URL + emit deep-link-clip"]
        DL --> TAKE["前端挂载消费 take_pending_clip_link"]
        UI["添加源 → 网页剪藏标签"] --> CLIP["clip_url(url)<br/>五阶段正文提取 + 入库稍后阅读"]
        TAKE --> CLIP
        CLIP --> CLIPDB[("Web Clips 虚拟源<br/>source_type = web_clip")]
    end

    subgraph AnalyticsView["阶段 3：阅读统计、信噪比双榜与单源画廊视图"]
        READ["桌面阅读器阅读文章"] --> REC["record_reading_session<br/>写入 reading_sessions（v52）"]
        REC --> AGG["get_reading_analytics + getFeedHealthSummary<br/>ReadingAnalyticsDialog（阅读统计 + 信噪比高低双榜 + 一键暂停/降至每日）"]
        VMODE["set_feed_view_mode(feed_id, mode)<br/>更新 feeds.view_mode（v53）"] --> GAL["ArticleList ResizeObserver 自适应列宽<br/>+ ArticleGallery.css 卡片网格渲染"]
    end

    subgraph SyncBoundary["阶段 4：云同步隔离边界（cloud_sync/mod.rs + SQLite v54 触发器）"]
        VMODE -->|"纳入 subscriptions 域同步"| CSYNC["无服务器云同步<br/>LocalFolder / WebDAV"]
        LOCALDB -.->|"严格排除（v54 触发器 + 拉取/应用过滤）"| EXCL["永不上传本地文档与网页剪藏"]
        CLIPDB -.->|"严格排除（v54 触发器 + 拉取/应用过滤）"| EXCL
    end
```

---

## 3. 本地文档导入规范与安全护栏（`crates/papr-core/src/ingestion/local_doc.rs`）

### 3.1 支持格式与解析行为

| 扩展名（`SUPPORTED_LOCAL_DOC_EXTENSIONS`） | 解析方式 | 标题与元数据提取 | 特殊说明 |
| --- | --- | --- | --- |
| **`.md` / `.markdown`** | 原生 Markdown 解析器（`parse_markdown`） | 优先提取 Frontmatter / 一级标题与作者，否则回退文件名 | 完整支持代码块、表格与引用，经 `sanitize::sanitize` 净化 |
| **`.txt`** | 纯文本转段落 HTML（`plain_text_to_html`） | 使用文件名（`file_stem`）作为标题 | 自动转义 HTML 特殊字符并保留段落结构 |
| **`.epub`** | ZIP 容器安全解压与章节拼接（`parse_epub`） | 读取 OPF 元数据中的标题与作者 | 严格受 `EpubExtractionLimits` 防解压炸弹护栏保护 |
| **`.pdf`** | 原生文本层抽取（`parse_pdf`） | 提取 PDF 标题或回退文件名 | 自动检测纯扫描图像型 PDF（`is_scanned_pdf = true`）并给出提示 |

### 3.2 体积上限、EPUB 防解压炸弹与去重规则

| 源码常量 / 结构 | 默认阈值 | 护栏作用 |
| --- | --- | --- |
| **`DEFAULT_MAX_LOCAL_DOC_BYTES`** | **`50 MiB`**（`50 * 1024 * 1024`） | 读取磁盘元信息与文件内容时双重校验，拦截超大单文件耗尽内存 |
| **`DEFAULT_MAX_EPUB_ENTRIES`** | **`2,048` 条目** | `EpubExtractionLimits.max_entries`：限制单个 EPUB 压缩包内的最大条目数 |
| **`DEFAULT_MAX_EPUB_ENTRY_BYTES`** | **`16 MiB`**（`16 * 1024 * 1024`） | `EpubExtractionLimits.max_entry_bytes`：限制单个解压条目的最大字节数 |
| **`DEFAULT_MAX_EPUB_TOTAL_BYTES`** | **`64 MiB`**（`64 * 1024 * 1024`） | `EpubExtractionLimits.max_total_bytes`：限制整本 EPUB 解压累计总字节数，防范 ZIP 解压炸弹 |
| **SHA-256 `content_hash` 去重** | `articles.content_hash`（v54） | 每份文档按规范化路径生成确定性 `guid`（`local-doc:<canonical_path>`）并计算原始字节 SHA-256；重复导入未修改文件时直接跳过，源文件改动后可通过 `reimport_local_document` 增量刷新正文 |

---

## 4. 云同步严格隔离边界（`crates/papr-core/src/cloud_sync/mod.rs`）

为了兼顾「跨设备界面偏好一致」与「不占用网盘/WebDAV 同步配额、不泄露本机文件路径」两项原则，v53/v54 确立了清晰的云同步边界：

- **参与云同步的字段**：`feeds.view_mode`（单源列表/画廊视图偏好）已纳入 `subscriptions` 同步域（`cloud_sync/model.rs`），并在 SQLite v54 触发器中监听变更，确保多台设备之间同一订阅源的画廊展示偏好自动一致。
- **严格排除的本地源类型**：`local_document`（本地导入文档）与 `web_clip`（网页剪藏）被严格排除在云同步之外：
  1. SQLite v54 触发器在写入 `cloud_sync` 变更队列时跳过归属 `local_document` 与 `web_clip` 的订阅源与文章状态；
  2. 云同步引擎在快照导出、远端拉取与应用阶段均过滤掉这两类 `source_type`，既不会上传本机 `file://` 路径与本地文档记录，也不会因远端快照覆盖本机独有的本地库条目。

---

## 5. 10 个新增 Tauri IPC 命令对照表与前端视图

### 5.1 Tauri IPC 命令表（`src-tauri/src/lib.rs`、`src-tauri/src/commands.rs`）

| 所属能力 | IPC 命令名 | 核心职责 |
| --- | --- | --- |
| **画廊视图（1 个）** | **`set_feed_view_mode`** | 更新指定订阅源的 `feeds.view_mode`（`list` / `gallery`），并触发云同步记录 |
| **阅读统计（3 个）** | **`record_reading_session`** | 将阅读器上报的单次阅读会话写入 `reading_sessions` 表 |
| | **`get_reading_analytics`** | 按时间范围聚合阅读总时长、篇数、连续阅读天数、每日趋势与热门订阅源分布 |
| | **`clear_reading_sessions`** | 清空本地全部 `reading_sessions` 历史记录（隐私重置） |
| **本地文档库（4 个）** | **`pick_local_documents`** | 唤起操作系统原生多选文件对话框，筛选 `.md`/`.markdown`/`.txt`/`.epub`/`.pdf` 文件 |
| | **`import_local_documents`** | 批量解析、净化并按 SHA-256 `content_hash` 去重导入至「本地库」虚拟源 |
| | **`reimport_local_document`** | 根据已存 `file://` URL 重新读取磁盘上的本地文件并更新正文与 `content_hash` |
| | **`open_local_document_file`** | 调用系统默认程序或文件管理器定位打开原始本地文档 |
| **网页剪藏（2 个）** | **`clip_url`** | 抓取目标 HTTP(S) 网页、执行五阶段正文提取并保存至「网页剪藏」虚拟源（自动加入稍后阅读） |
| | **`take_pending_clip_link`** | 消费冷启动期间由 `handle_deep_links` 缓冲的 `papr://clip?url=...` 待处理剪藏链接 |

### 5.2 前端交互组件与渲染优化

- **本地文档导入与网页剪藏「立即阅读」工作流（PR #296，`src/components/AddFeedDialog.tsx`）**：在「添加源」弹窗中完成本地文档导入或网页剪藏后，结果反馈区直接提供「**立即阅读（Read Now）**」快捷入口，点击后自动关闭弹窗、定位到新入库的文章并打开桌面阅读器，省去手动切回「本地库 / 网页剪藏」虚拟源再查找的步骤。
- **本地阅读统计弹窗与订阅源信噪比高低双榜（`src/components/ReadingAnalyticsDialog.tsx`、`src/lib/feedSignalStats.ts`，PR #287 / PR #297）**：
  - 展示总阅读时长、已读文章数、连续阅读天数（Streak）、按日阅读活跃热力/柱状图与高频阅读订阅源排行，并提供一键清空统计历史入口（调用 `clear_reading_sessions`）与统计追踪暂停开关；PR #297 进一步精雕了统计弹窗在桌面端的分区间距、信息层级与紧凑排版；
  - **订阅源信噪比高低双榜（`buildFeedSignalRankings`）**：基于 `getFeedHealthSummary({ highNoiseDays })` 计算各源近期阅读率（`readRate`），在统计弹窗中并列展示两大榜单（默认每榜最多 `8` 条）：
    1. **高噪声低阅读榜（`highNoise`）**：筛选已被标记为 `high_noise` 或近期发文 `>= 3` 篇（`HIGH_NOISE_MIN_RECENT = 3`）且阅读率 `< 20%`（`HIGH_NOISE_MAX_READ_RATE = 0.2`）的未暂停订阅源，按近期未读数降序排列；
    2. **高价值深度阅读榜（`highValue`）**：筛选具备足够文章样本（近期有更新或总文章 `>= 3`，`HIGH_VALUE_MIN_TOTAL = 3`）且阅读率 `>= 60%`（`HIGH_VALUE_MIN_READ_RATE = 0.6`）的订阅源，按阅读率与有效阅读篇数降序排列；
  - **一键降噪操作**：在高噪声榜的每条订阅源行内直接提供「**暂停 / 恢复（Pause / Resume）**」（通过 `keepNoiseIds` 在当前弹窗会话内原地保留行并切换为恢复按钮，防止误触后列表瞬间跳动）以及「**降至每日刷新**」（调用 `setFeedRefreshInterval(feed.id, DAILY_REFRESH_INTERVAL_MIN)` 将单源刷新间隔设为 **`1440` 分钟**）。
- **单源画廊视图与 `ResizeObserver` 自适应列宽优化（`src/components/ArticleList.tsx`、`src/components/ArticleGallery.css`、`src/lib/viewMode.ts`，PR #286 / PR #297）**：在订阅源列表顶部切换视图模式后，文章流无缝切换为响应式多列图文卡片网格（优先展示文章封面图、标题、来源与发布时间），兼容全部 8 套内置视觉主题与墨水屏/反射式液晶模式。`ArticleList.tsx` 通过原生 **`ResizeObserver`** 监听滚动容器宽度变化并结合 `computeGalleryColumns` 动态计算列数与虚拟行数（`virtualRowCount = Math.ceil(items.length / galleryColumns)`），仅在列数实际变化时更新 React 状态，避免拖拽调整侧边栏或窗口尺寸时触发冗余重排与重渲染；PR #297 同步优化了 `ArticleGallery.css` 卡片比例、悬停反馈与图文对齐细节。

---

## 6. 常见问题与排错指引

| 现象 / 报错 | 原因分析 | 排查与解决方法 |
| --- | --- | --- |
| 导入本地文件提示 `File exceeds the 50 MB size limit` | 文件体积超过 `DEFAULT_MAX_LOCAL_DOC_BYTES`（`50 MiB`）上限 | 压缩超大图片型 PDF/EPUB，或拆分为较小的章节文档后再导入 |
| 导入特定 EPUB 时被拒绝 | 压缩包触发了 `EpubExtractionLimits` 防解压炸弹保护（超过 `2,048` 条目、单条目 `16 MiB` 或解压总计 `64 MiB`） | 检查该 EPUB 是否包含异常嵌套资源或超大未压缩媒体，使用 Calibre 等工具重新打包精简后导入 |
| 导入的 PDF 正文为空或提示扫描版 | 该 PDF 仅包含扫描图片，不含可提取文本层（`is_scanned_pdf = true`） | 先使用本地 OCR 工具为 PDF 写入文本层，随后在文章操作菜单中点击「重新导入（`reimport_local_document`）」 |
| 在另一台设备开启云同步后看不到本地文档或网页剪藏 | `local_document` 与 `web_clip` 被云同步引擎与 SQLite v54 触发器刻意排除 | 属预期隔离设计（避免同步本机文件路径与私有本地文件）；如需跨设备阅读同一文档，可将其放入同步目录并在目标设备导入 |
| 浏览器扩展点击「保存页面到稍后阅读」后桌面端未响应 | 操作系统尚未注册 `papr://` 协议或桌面端未完成冷启动监听 | 确保 Papr 桌面端至少启动过一次以注册 `papr://` 协议；冷启动时宿主会通过 `take_pending_clip_link` 补消费待处理链接 |
| 修改了磁盘上的 Markdown 文件，Papr 中内容未自动更新 | 本地文档采用按需导入模式，不会后台持续监听文件系统 | 在阅读器中对该本地文档执行「重新导入（`reimport_local_document`）」，引擎会自动比对 SHA-256 `content_hash` 并刷新正文 |
