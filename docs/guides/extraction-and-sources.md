# 全文正文提取与多源链接规范化指南（Extraction & Sources）

本指南覆盖 Papr 的内容采集、单源配置、OPML 迁移与净化子系统（同步基准提交 `941a59f`）：
1. **五阶段纯 Rust 原生全文提取流水线与按需深度提取回退**（`crates/papr-core/src/extraction/`、`src-tauri/src/commands.rs`、`crates/papr-core/src/bun_runtime.rs`）
2. **多平台直链自动规范化、单源高级 HTTP 抓取选项与订阅发现**（`crates/papr-core/src/ingestion/sources.rs`、`crates/papr-core/src/models.rs`、`src/components/EditFeedDialog.tsx`）
3. **统一选择性 OPML 导入导出勾选树与订阅源健康诊断**（`src/components/OpmlTransferModal.tsx`、`src/lib/feedHealthDiagnostics.ts`）

---

## 1. 概述与设计理念

- **本地优先、无头零启动开销**：95% 以上的网页文章由 `papr-core` 内置的五阶段纯 Rust 提取引擎直接完成（毫秒级响应、零 JS 运行时依赖），桌面端与 `papr extract` CLI 共享同一套核心逻辑。
- **复杂站点优雅兜底**：遇到重度客户端渲染（CSR）或原生提取正文过短的页面时，桌面端自动回退至受管理的本地 Bun `webxtract` 引擎；用户也可手动触发深度提取（`extract_fulltext_deep`）。
- **粘贴页面地址即订阅**：无需手动寻找隐藏的 `.rss` / `.atom` 链接，直接粘贴 Bluesky、GitHub、ArXiv、Bilibili、YouTube、Reddit 或 Mastodon 的主页/频道/仓库链接，即可自动转换为标准订阅源。

---

## 2. 正文提取与多源规范化流程图

```mermaid
flowchart TB
    subgraph Sources["多源链接规范化（ingestion/sources.rs）"]
        URL["用户输入原始页面 URL"] --> MATCH{"平台规则识别"}
        MATCH -->|"Bluesky"| BSKY["bsky.app/profile/{handle}<br/>→ .../profile/{handle}/rss"]
        MATCH -->|"GitHub"| GH["/{owner} → .atom<br/>/{owner}/{repo}[/releases|/tags|/commits[/branch]] → .atom<br/>（自动过滤保留路径）"]
        MATCH -->|"ArXiv"| ARX["arxiv.org/list/{cat}[/recent|/new]<br/>→ rss.arxiv.org/rss/{cat}"]
        MATCH -->|"Bilibili"| BILI["space.bilibili.com/{uid}[/video|/dynamic]<br/>m.bilibili.com/space/{uid}<br/>→ rsshub:///bilibili/user/{type}/{uid}"]
        MATCH -->|"YouTube / Reddit / Mastodon / 小宇宙"| OTHER["频道/播放列表 · Subreddit .rss<br/>· ActivityPub 校验 · 小宇宙播客 RSS 发现"]
    end

    subgraph PlatformFetch["平台专项抓取、单源 HTTP 配置、自适应调度与健康诊断"]
        SCHED["自适应刷新与错峰调度（adaptive_refresh.rs）<br/>区间 [5m, 24h] · 300s 确定性错峰 · 24h 沉睡衰减<br/>scheduler.rs MAINTENANCE_LAST_RUN_KEY 维护协调"]
        HTTPOPT["单源高级 HTTP 抓取选项（SQLite v55 feeds.http_fetch_options）<br/>自定义 UA / Cookie / 请求头 / 单源代理 / ignoreHttpCache"]
        OPML["统一选择性 OPML 导入导出（OpmlTransferModal.tsx）<br/>preview_opml · import_opml_selected · export_opml_selected"]
        HEALTH["订阅源健康诊断（feedHealthDiagnostics.ts）<br/>6 类错误分类（not_found / rate_limited / timeout_network / parse_error / tls_ssl / other）"]
        YT["YouTube InnerTube 多客户端字幕<br/>PO-Token 过滤 · 原声音轨优先 · HlsBudget 护栏<br/>yt-signin 零 IPC 登录窗 + SAPISIDHASH + 设置/阅读器认证 UI"]
        XHS["小红书低频抖动节流 + Patchright 回退 + PlatformAuthBanner<br/>XhsCircuitBreaker 持久熔断（15m-6h + 半开探针）<br/>StateScanner 线性扫描 + 有界序列化（64层 / 50000节点 / 10000数组 / WeakSet）"]
    end

    subgraph Extraction["全文提取流水线（extraction/mod.rs + site_rules.rs + commands.rs）"]
        HTML["抓取原始网页 HTML"] --> S1["1. streaming_ssr::reconstruct_streaming_ssr<br/>还原 Next.js RSC / Nuxt / Astro 流式 SSR 碎片"]
        S1 --> S2["2. metadata::extract_metadata<br/>提取标题、作者、发布时间与主图"]
        S2 --> S3["3. discussions::try_extract_discussion<br/>识别社区/论坛讨论串结构"]
        S3 --> S4PRE["4. academic 预处理<br/>extract_footnotes + normalize_math_html"]
        S4PRE --> S4A{"4a. site_rules::try_extract_with_site_rule<br/>匹配 8 站点内置规则 + lol_html 去噪<br/>且净化文本 ≥ MIN_NATIVE_TEXT_CHARS (120)？"}
        S4A -->|"是（命中且正文达标）"| DONE["返回干净 HTML 正文（已回挂脚注 + sanitize）"]
        S4A -->|"否（无规则 / 文本过短）"| S4B["4b. dom_smoothie::Readability<br/>通用正文抽取 + 回挂缺失脚注"]
        S4B --> S5["5. sanitize::sanitize<br/>白名单 HTML 净化 · HTTP(S) 链接白名单<br/>安全内嵌 SVG 与 MathJax/KaTeX 公式（ID 命名空间隔离）"]
        S5 --> GATE{"桌面端自动质量门控<br/>text < 120 字 且 raw_html ≥ 1024 B？"}
        GATE -->|"否（正文完整）"| DONE
        GATE -->|"是（疑似 CSR/壳页面）"| WX["自动回退 webxtract<br/>（由 WebxtractEngineManager 托管）"]
        WX --> DONE
    end
```

---

## 3. 五阶段纯 Rust 原生全文提取流水线

入口函数 `papr_core::extraction::extract_article(html, url)`（位于 `crates/papr-core/src/extraction/mod.rs`）按固定顺序串联 5 个专业子模块：

| 阶段 | 模块与函数 | 核心职责 |
| --- | --- | --- |
| **Stage 1** | `streaming_ssr::reconstruct_streaming_ssr` | 针对采用 React Streaming SSR / Next.js Flight 等流式注水技术的现代站点，先在 HTML 层拼装被拆散的隐藏模板块，避免正文在 DOM 解析前丢失 |
| **Stage 2** | `metadata::extract_metadata` | 从 OpenGraph、Twitter Card、JSON-LD 及语义标签中抽取结构化标题、作者、发布时间与封面图 |
| **Stage 3** | `discussions::try_extract_discussion` | 专门识别论坛与技术讨论串（如楼层/评论树结构）；若命中则直接输出保真讨论排版，避免被传统文章算法误删回复 |
| **Stage 4a** | `site_rules::try_extract_with_site_rule` | **站点专属提取与去噪层（PR #288）**：在 `academic` 预处理之后、通用 `Readability` 之前优先执行；针对 8 个主流中英文科技与新闻站点按优先级匹配正文容器并用 `lol_html` 确定性剥离广告位、订阅弹窗、二维码栏与推荐卡片，随后回挂缺失脚注并经 `sanitize::sanitize` 净化；若未命中规则、未匹配选择器或净化后纯文本长度 `< MIN_NATIVE_TEXT_CHARS`（`120` 字符），则无缝回退至 Stage 4b |
| **Stage 4b** | `academic` + `dom_smoothie::Readability` | 在 `academic::extract_footnotes` 与 `academic::normalize_math_html`（保护 KaTeX/MathML/LaTeX 公式）的基础上，经通用 `dom_smoothie::Readability` 提取主正文，最后通过 `academic::reattach_missing_footnotes` 回挂可能被裁掉的学术脚注 |
| **Stage 5** | `sanitize::sanitize` | 执行严格 HTML 白名单净化，剥离脚本、危险事件属性与跟踪像素，强制 HTTP(S) 链接白名单（PR #228）并对规则改写后的 HTML 执行二次净化（PR #226）；支持**安全内嵌 SVG 矢量图与 MathJax/KaTeX SVG 公式渲染**（PR #248）：通过 `SVG_TAGS` 白名单放行安全矢量标签、由 `EXTRA_CLEAN_CONTENT_TAGS` 整树剥离危险标签（如 `foreignObject`/`animate`/`handler`/`iframe`/`object`/`embed` 等），并经 `sanitize_svg_dom` 保留本地 `#id` 片段引用同时施加唯一命名空间前缀（`papr-svg-{n}-`） |

### 3.1 Stage 4a 内置 8 站点提取与去噪规则（`crates/papr-core/src/extraction/site_rules.rs`）

`SITE_RULES` 为以下 **8 个高频中英文站点**提供声明式 `SiteRule`（包含精确/父域名后缀匹配的 `domains`、按优先级排列的 `content_selectors` 及交由 `lol_html` 流式移除的 `remove_selectors`；当多块正文分散在不同节点如 BBC `text-block` 时按文档顺序拼接）：

| 序号 | 站点名称 | 匹配域名（`domains`） | 典型去噪目标（`lol_html`） |
| --- | --- | --- | --- |
| 1 | **微信公众号** | `mp.weixin.qq.com` | PC 二维码、工具栏、赞赏区、点赞评论区、公众号名片 iframe 与底部广告区 |
| 2 | **知乎专栏** | `zhuanlan.zhihu.com` | 话题/审核信息、赞赏与推荐卡片、底部操作栏与链接卡片遮罩 |
| 3 | **The Verge** | `theverge.com` | Newsletter 订阅框、Recirculation 推荐列表、广告容器与 `aside` |
| 4 | **TechCrunch** | `techcrunch.com` | Newsletter 注册块、内联 CTA、相关文章、活动推广与广告单元 |
| 5 | **Cloudflare Blog** | `blog.cloudflare.com` | 订阅框、相关文章、分享按钮、作者简介、标签栏与 CTA 横幅 |
| 6 | **BBC** | `bbc.com`、`bbc.co.uk` | 链接块、标签/主题列表、广告槽位、Newsletter 注册框与 `aside`（正文自动拼接多个 `[data-component="text-block"]`） |
| 7 | **Ars Technica** | `arstechnica.com` | Newsletter 订阅、相关报道、侧边栏、广告包装器与社交链接 |
| 8 | **Wired** | `wired.com` | Newsletter 表单、热门回流推荐（`Recirc`）、营销组件与广告包装器 |

> **安全回退保证**：Stage 4a 仅在命中站点规则、提取到正文容器、完成 `lol_html` 去噪与脚注回挂，且 `sanitize::sanitize` 后的纯文本字符数 **`>= MIN_NATIVE_TEXT_CHARS`（`120`）** 时直接返回；否则自动返回 `None` 并无缝落回 `dom_smoothie::Readability`，确保目标站点改版导致选择器失效时不会产出空白正文。

### 3.2 桌面端自动回退与手动深度提取

- **自动质量门控阈值**（`src-tauri/src/commands.rs`）：当原生提取结果满足 **纯文本长度 `< MIN_NATIVE_TEXT_CHARS`（`120` 字符）** 且 **原始网页体积 `>= MIN_RAW_HTML_FOR_FALLBACK_BYTES`（`1024` 字节）** 时，桌面端判定该页面可能依赖前端脚本渲染，自动调用内置 Bun 驱动的 `webxtract` 引擎补抓正文。
- **手动深度提取（`extract_fulltext_deep`）**：用户可在阅读器工具栏手动触发深度提取，强制经过深度渲染链路重新抽取当前文章。
- **自定义解析器源保护（`parserNoExtract`）**：对于由自定义解析脚本（Parser-backed）直接生成结构化正文的订阅源，Papr 会显式拒绝覆写并返回标准错误码 **`AppError::code("parserNoExtract")`**，防止破坏脚本原本精准组装的富文本内容。
- **CLI 边界说明**：`papr extract <id>` 直接调用 `papr_core::extraction::extract_article` 执行纯 Rust 五阶段提取（不启动浏览器或 Bun 运行时）；仅桌面端具备可选的 `webxtract` 深度回退能力。

---

## 4. 多平台链接自动规范化（`ingestion/sources.rs`）

在桌面端「添加订阅」或 CLI `papr subscribe <url>` 中输入网页地址时，`crates/papr-core/src/ingestion/sources.rs` 会优先应用平台规范化规则：

| 平台 | 支持输入的原始 URL 形态 | 规范化后的标准订阅地址 | 关键细节与护栏 |
| --- | --- | --- | --- |
| **Bluesky** | `https://bsky.app/profile/<handle>` | `https://bsky.app/profile/<handle>/rss` | 自动补全官方公开 RSS 端点 |
| **GitHub 用户动态** | `https://github.com/<owner>` | `https://github.com/<owner>.atom` | 自动过滤 `settings`、`explore`、`topics` 等 GitHub 保留路径，避免误订阅功能页 |
| **GitHub 仓库发布 / 标签 / 提交** | `github.com/<owner>/<repo>`（自动去 `.git`）、`.../releases`、`.../tags`、`.../commits`、`.../commits/<branch...>` | 对应 `.../releases.atom`、`.../tags.atom`、`.../commits.atom`、`.../commits/<branch>.atom` | 仓库根路径默认映射至 `releases.atom`，支持多级分支名 |
| **ArXiv** | `https://arxiv.org/list/<category>`（可选 `/recent` 或 `/new` 后缀） | `https://rss.arxiv.org/rss/<category>` | 直接对接 ArXiv 官方分类 RSS |
| **Bilibili UP 主** | `space.bilibili.com/<uid>`（可选 `/video` 或 `/dynamic`）、`m.bilibili.com/space/<uid>`（可选 `/video` 或 `/dynamic`） | `rsshub:///bilibili/user/{video\|dynamic}/{uid}` | 桌面端与移动端空间链接统一映射至本地/配置的 RSSHub 协议 |
| **YouTube / Reddit / Mastodon** | YouTube 频道/播放列表/视频页；Reddit `/r/<sub>`（含 `hot`/`new`/`top`/`rising`）；Mastodon `/@handle` | 对应官方 XML/Atom、`.rss` 或经 ActivityPub 信号校验后的 RSS | 与浏览器扩展 `extension/src/detect.js` 保持一致的防误判规则 |
| **小宇宙播客（PR #225）** | 小宇宙单集 / 节目主页链接或 Apple Podcasts 搜索结果 | 自动解析并规范化为可订阅的标准播客 RSS Feed | 修复搜索添加小宇宙托管播客时报「未找到可订阅源」的问题 |

---

## 5. YouTube 字幕提取、小红书防风控解析、自适应刷新与抓取护栏

### 5.1 YouTube 多客户端字幕提取与平台认证 UI（PR #239 / PR #242 / PR #252）

- **InnerTube 多客户端与 PO-Token 过滤（`crates/papr-core/src/youtube.rs`）**：按顺序调度多套 InnerTube 客户端提取视频字幕，自动过滤需要 PO-Token 的受限轨道，优先选择视频原声音轨（避免误抓自动配音轨道），并在遇到 HLS-VTT 分片字幕时受 **`HlsBudget`** 预算护栏控制执行有界重试。
- **登录态 `SAPISIDHASH`、`yt-signin` 窗口与前端认证引导（`src-tauri/src/platform_auth.rs`、`src/components/SettingsDialog.tsx`、`src/components/PlatformAuthBanner.tsx`）**：用户可通过独立零 IPC 权限的 `yt-signin` 持久化窗口登录 YouTube；设置页提供专属 YouTube 平台认证状态与登录/退出入口，阅读器在遇到登录失效（`youtubeAuthInvalid`）或需要认证的视频时也会主动展示内联登录引导，便于一键重新授权。认证抓取时仅向固定 InnerTube 端点发送 `Authorization: SAPISIDHASH` 与严格限定域名（`youtube.com` / `www.youtube.com` / `m.youtube.com`）的会话 Cookie，并使用独立无共享 Cookie Jar 的 HTTP 客户端（`build_client_no_cookies`），准确区分登录失效（`youtubeAuthInvalid`）与私密/会员视频不可播放（`youtubeUnplayable`）。

### 5.2 小红书反风控登录、熔断提示条与有界解析护栏（PR #242 / PR #252 / PR #264）

- **低频抖动节流与 Playwright / Patchright 浏览器回退**：小红书解析器（`crates/papr-core/src/ingestion/parsers/xiaohongshu.rs`）支持受管 Bun + **Patchright**（Playwright 兼容 Chromium 运行时）浏览器回退，统一使用一致的桌面浏览器 UA，应用代理配置并内置低频 ±50% 抖动节流（列表抓取基准间隔 **`FEED_THROTTLE_MS = 4500ms`**、详情抓取基准间隔 **`DETAIL_THROTTLE_MS = 3500ms`**、单次超时 **`BROWSER_FETCH_TIMEOUT = 45s`**，单轮详情上限 `maxDetailsPerRefresh` 钳制在 `0..=10`）。
- **应用内防风控登录与熔断提示条（`PlatformAuthBanner.tsx`、`SettingsDialog.tsx`）**：支持通过零 IPC 权限的 **`xhs-signin`** 持久化 Cookie 窗口完成应用内登录，并在设置页集中管理小红书认证状态与抓取详情上限；当检测到风控验证页或封禁信号时，`XhsCircuitBreaker` 自动熔断，执行 **15 分钟至 6 小时指数退避冷却** 与单次半开探测（half-open probe），同时向前端推送状态并在顶部渲染 **`PlatformAuthBanner`** 熔断提示条（展示剩余冷却时间与一键重新登录入口），熔断期间自动跳过调度周期并在恢复后重置失败计数与退避状态。
- **`StateScanner` 线性规范化与有界序列化护栏（PR #264）**：为防止异常或超深 `__INITIAL_STATE__` 载荷引发回溯卡顿或内存膨胀，`xiaohongshu.rs` 引入基于配对索引的线性时间 JS 字面量扫描器 **`StateScanner`**（惰性构建 `CloseIndex` 跳过平衡括号块，忽略字符串与 JS 注释中的分隔符）；同时在浏览器端 `serializeState` 阶段强制执行有界序列化护栏——最大递归深度 **`MAX_DEPTH = 64`**、最大节点预算 **`MAX_NODES = 50000`**、单数组最大长度 **`MAX_ARRAY_LEN = 10000`**，并通过 **`WeakSet`** 祖先集合检测循环引用，超限时安全截断而非耗尽内存。

### 5.3 自适应刷新间隔、确定性错峰与周期维护调度（PR #260）

针对后台 `RefreshScope::Due` 自动刷新链路，`crates/papr-core/src/ingestion/adaptive_refresh.rs` 与 `src-tauri/src/scheduler.rs` 协作实现按实际更新频率自适应伸缩的错峰调度：

- **核心常量与调度函数（`adaptive_refresh.rs`）**：
  - 最小自适应间隔 **`MIN_ADAPTIVE_INTERVAL_MIN = 5`**（分钟，同时作为 SQL 候选预筛阈值）；
  - 最大自适应间隔 **`MAX_ADAPTIVE_INTERVAL_MIN = 1_440`**（分钟，即 24 小时）；
  - 确定性错峰窗口上限 **`MAX_STAGGER_SECS = 300`**（秒，即 5 分钟），由 **`stagger_offset_secs(feed_id)`** 通过 Knuth 32 位乘法哈希将相邻 `feed_id` 均匀分散在 `0..300s` 内，避免整点并发尖峰。
- **动态间隔与 24 小时沉睡衰减（`compute_adaptive_interval_min` / `filter_due_feeds`）**：
  - 对未设置手动单源 `refresh_interval_min`、已完成首次抓取且 `consecutive_failures == 0` 的健康订阅源，采样最近 10 篇文章的发布时间戳（不足 2 篇或无正间隔时回退至全局间隔 `global_min`），取相邻正间隔均值的 **1/2** 并钳制到 `[5, 1440]` 分钟；
  - 若最新文章距当前时间已超过 **24 小时**（`STALE_FEED_THRESHOLD_SECS = 24 * 3600`），按 `max(adaptive_min, min(age_since_latest / 2, 1440))` 平滑衰减拉长轮询间隔，避免曾经高频但现已停更的订阅源长期滞留在 5 分钟高频轮询；
  - 手动配置过单源间隔、从未抓取或处于失败退避（`consecutive_failures > 0`）的源直接透传，保留既有退避与自动暂停规则；SQLite v51 新增覆盖索引加速候选文章时间采样。
- **周期维护协调（`MAINTENANCE_LAST_RUN_KEY`）**：`src-tauri/src/scheduler.rs` 在每轮有效刷新后写入设置键 **`MAINTENANCE_LAST_RUN_KEY`** 时间戳，使空闲心跳周期在达到一个完整全局间隔前直接短路跳过重型尾部维护任务，降低空闲 I/O 与唤醒开销。

### 5.4 IMAP Newsletter 安全净化、本地文档导入与网页剪藏概述（PR #274 / PR #276）

- **IMAP Newsletter 安全净化管线（`crates/papr-core/src/ingestion/newsletter.rs`，PR #276）**：
  - **`cid:` 内联图白名单还原与体积上限**：解析邮件附件中的内联图片并在 `sanitize::sanitize` 之后安全还原为 `data:image/...;base64,...`；严格执行单图体积上限 **`MAX_INLINE_IMAGE_BYTES = 2 MiB`** 与单封邮件累计上限 **`MAX_TOTAL_INLINE_IMAGES_BYTES = 8 MiB`**，并显式拒绝 **`image/svg+xml`** 等高风险格式，防止 SVG 脚本注入与超大邮件内存膨胀。
  - **基于 `lol_html` 的追踪像素与信标剥离**：在流式 HTML 重写阶段自动识别并移除 `1×1` 隐藏追踪像素与常见邮件打开率信标图片，保护阅读隐私。
  - **网页版链接与退订链接识别**：自动提取邮件头部与正文中的「浏览器查看网页版（View in browser）」链接与一键退订（`List-Unsubscribe`）链接，便于用户在阅读器中跳转原版页面或清理低价值通讯。
- **本地文档导入与网页剪藏概述（`crates/papr-core/src/ingestion/local_doc.rs`，PR #274）**：
  - 支持直接导入本地 **`.md` / `.markdown` / `.txt` / `.epub` / `.pdf`** 文档进入专属「本地库（Local Library）」虚拟源（单文件上限 `50 MiB`、EPUB 防解压炸弹护栏与 SHA-256 `content_hash` 去重），并经过同一 `sanitize::sanitize` 清洗后纳入 FTS5 全文搜索与 AI 总结；
  - 支持通过桌面端「添加源 → 网页剪藏」或浏览器扩展触发 `papr://clip?url=...` 深链一键剪藏任意网页至稍后阅读，详情请参阅专题指南 [`docs/guides/reading-analytics-and-local-library.md`](reading-analytics-and-local-library.md)。

### 5.5 抓取协议与子进程安全边界（PR #226 / PR #228 / PR #249）

- **HTTP 重定向状态码边界（PR #249）**：`fetch.rs` 仅对标准重定向状态码 **`301`、`302`、`303`、`307`、`308`** 跟随 `Location` 跳转，避免将 `304 Not Modified` 或其他非重定向 `3xx` 响应误报为 `Redirect missing Location header`。
- **HTTP(S) 链接白名单、规则二次清洗与 RSSHub 危险环境变量过滤（PR #226 / PR #228）**：全摄取与打开链路仅允许 `http://` / `https://` 协议；规则改写 HTML 后强制重新经过 `sanitize` 二次清洗；本地 RSSHub 子进程通过**危险环境变量前缀与敏感键黑名单**（`DISALLOWED_ENV_KEY_PREFIXES`：`LD_`、`DYLD_`、`BUN_`、`PLAYWRIGHT_`、`OPENSSL_` 以及 `DISALLOWED_ENV_KEYS` 如 `NODE_OPTIONS`/`NODE_TLS_REJECT_UNAUTHORIZED`/`PATH`/`PORT` 等）拒绝高危系统、运行时与代理键注入。

### 5.6 单源高级 HTTP 抓取选项（PR #300，SQLite v55）

对于需要特定请求头、登录 Cookie、独立代理或绕过条件缓存的订阅源，Papr 在 SQLite **v55** 迁移中为 `feeds` 表新增 **`http_fetch_options TEXT`** 列（对应 `crates/papr-core/src/models.rs` 中的 `FeedHttpFetchOptions` 结构体），并在 `src/components/EditFeedDialog.tsx` 中提供默认折叠的高级 HTTP 抓取配置面板：

| 字段（`FeedHttpFetchOptions`） | 作用与行为 |
| --- | --- |
| **`userAgent`** | 覆盖该订阅源的 HTTP `User-Agent` 请求头 |
| **`cookie`** | 附带该订阅源专属的 `Cookie` 请求头（`Debug` 日志自动输出 `[REDACTED]` 脱敏） |
| **`headers`** | 自定义附加 HTTP 请求头列表（`FeedHttpHeader` 键值对） |
| **`proxyMode` / `proxyUrl`** | 按源覆盖全局网络代理策略（`FeedProxyMode`：跟随全局 / 直连 / 指定代理 URL） |
| **`ignoreHttpCache`** | 绕过 `ETag` / `If-Modified-Since` 条件请求缓存，每次刷新强制拉取完整源内容 |

> 所有可选字段在保存前均经 `FeedHttpFetchOptions::normalized()` 清理空白；当全部选项与全局默认一致时自动归一化为 `None`（不写入冗余 JSON）。

### 5.7 统一 OPML 预览与选择性导入导出勾选树（PR #293 / PR #298）

为避免导入庞大 OPML 文件时全盘覆盖或导出时被迫包含私有源，Papr 在 `src/components/OpmlTransferModal.tsx` 中提供统一的**选择性 OPML 预览与勾选树弹窗**，配套 3 个新增 Tauri IPC 命令：

| IPC 命令名 | 职责 |
| --- | --- |
| **`preview_opml`** | 解析待导入的 OPML 文件（含多级嵌套文件夹结构），返回分组树与已订阅去重状态预览，不修改数据库 |
| **`import_opml_selected`** | 仅导入用户在勾选树中选中的订阅源与嵌套目录，支持批量勾选/反选与重复源跳过 |
| **`export_opml_selected`** | 仅将用户在当前订阅树中勾选的文件夹与订阅源导出为保留层级结构的标准 OPML 文件 |

PR #298 进一步加固了选择性导入导出工作流的空选择校验、状态重置与错误提示，确保在取消文件选择或部分条目重复时交互状态保持一致。

### 5.8 订阅源健康诊断分类（PR #294 / PR #297，`src/lib/feedHealthDiagnostics.ts`）

订阅源健康审计弹窗（`FeedHealthDialog.tsx`）接入 `src/lib/feedHealthDiagnostics.ts` 的结构化错误诊断引擎，将原始抓取报错按固定优先级归类为 **6 种错误类别（`FEED_ERROR_CATEGORY_ORDER`）** 与 **3 级严重度（`permanent` / `transient` / `format`）**，提供中/日/英三语可操作建议、按类别筛选芯片与原始报错折叠展开切换：

| 错误类别（`FeedErrorCategory`） | 严重度（`FeedErrorSeverity`） | 典型原因与排查方向 |
| --- | --- | --- |
| **`not_found`** | `permanent` | HTTP 404/410 或站点已迁移/下线，建议检查新 Feed 地址或退订 |
| **`rate_limited`** | `transient` | HTTP 429 或上游限频，建议调大单源刷新间隔或等待退避恢复 |
| **`timeout_network`** | `transient` | DNS 解析失败、连接超时或代理不可达，建议检查网络或单源代理配置 |
| **`parse_error`** | `format` | 远端返回非标准 XML/HTML 报错页或损坏 Feed，建议检查源链接或启用自定义请求头/脚本 |
| **`tls_ssl`** | `transient` | TLS 证书过期、自签名或握手失败 |
| **`other`** | `transient` | 其他未归类错误，可展开原始错误信息或导出脱敏诊断报告进一步排查 |

---

## 6. 常见故障排查

| 症状 | 常见原因 | 排查与解决方法 |
| --- | --- | --- |
| 点击「提取全文」提示 `parserNoExtract` | 该订阅源属于自定义解析脚本（Parser-backed）源，正文已由脚本直接产出 | 属于预期保护行为，无需再执行通用网页抽取；如需调整字段请在对应脚本中修改 |
| 原生提取后正文为空或仅剩几行导航文字 | 目标站点为强客户端渲染（SPA）或存在反爬壳页 | 桌面端在满足 `< 120 字` 且原 HTML `≥ 1024 B` 时会自动回退 `webxtract`；也可在阅读器手动点击**深度提取**（`extract_fulltext_deep`） |
| 桌面端深度提取不可用 | 本地 Bun 运行时或 `webxtract` 引擎未初始化/被安全软件拦截 | 在设置中检查深度提取引擎状态；退出应用时 `WebxtractEngineManager` 会随 `RunEvent::Exit` 自动回收子进程，无需手动清理残留进程 |
| 粘贴 `github.com/explore` 或 `github.com/settings` 无法识别为订阅源 | 命中 GitHub 保留路径白名单保护 | 请输入真实的用户主页（`/<owner>`）或具体仓库/发布页地址 |
| Bilibili 空间链接转换后提示 `rsshub://` 无法抓取 | 尚未配置可用的 RSSHub 实例地址 | 在设置中填写自建或可用的 RSSHub Base URL 后重试刷新 |
| 学术文章数学公式或脚注显示异常 | 原始站点使用了非标准公式容器或延迟加载脚注 | 原生流水线已内置 `normalize_math_html` 与 `reattach_missing_footnotes`；若站点通过 JS 动态渲染公式，可在桌面端改用深度提取 |
