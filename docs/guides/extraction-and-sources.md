# 全文正文提取与多源链接规范化指南（Extraction & Sources）

本指南覆盖 Papr 的两大内容采集与净化子系统：
1. **五阶段纯 Rust 原生全文提取流水线与按需深度提取回退**（`crates/papr-core/src/extraction/`、`src-tauri/src/commands.rs`、`crates/papr-core/src/bun_runtime.rs`）
2. **多平台直链自动规范化与订阅发现**（`crates/papr-core/src/ingestion/sources.rs`）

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

    subgraph PlatformFetch["平台专项抓取与登录联动（youtube.rs / xiaohongshu.rs / platform_auth.rs）"]
        YT["YouTube InnerTube 多客户端字幕<br/>PO-Token 过滤 · 原声音轨优先 · HlsBudget 护栏<br/>yt-signin 零 IPC 登录窗 + SAPISIDHASH"]
        XHS["小红书低频抖动节流 + Playwright/Patchright 回退<br/>XhsCircuitBreaker 持久熔断（15m-6h + 半开探针）<br/>xhs-signin 零 IPC 登录窗"]
    end

    subgraph Extraction["全文提取流水线（extraction/mod.rs + commands.rs）"]
        HTML["抓取原始网页 HTML"] --> S1["1. streaming_ssr::reconstruct_streaming_ssr<br/>还原 Next.js RSC / Nuxt / Astro 流式 SSR 碎片"]
        S1 --> S2["2. metadata::extract_metadata<br/>提取标题、作者、发布时间与主图"]
        S2 --> S3["3. discussions::try_extract_discussion<br/>识别社区/论坛讨论串结构"]
        S3 --> S4["4. academic + dom_smoothie::Readability<br/>提取脚注 → 规范化公式 → Readability 正文抽取 → 回挂缺失脚注"]
        S4 --> S5["5. sanitize::sanitize<br/>白名单 HTML 净化 · HTTP(S) 链接白名单<br/>安全内嵌 SVG 与 MathJax/KaTeX 公式（ID 命名空间隔离）"]
        S5 --> GATE{"桌面端自动质量门控<br/>text < 120 字 且 raw_html ≥ 1024 B？"}
        GATE -->|"否（正文完整）"| DONE["返回干净 HTML 正文"]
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
| **Stage 4** | `academic` + `dom_smoothie::Readability` | 先执行 `academic::extract_footnotes` 与 `academic::normalize_math_html`（保护 KaTeX/MathML/LaTeX 公式），再经 `dom_smoothie::Readability` 提取主正文，最后通过 `academic::reattach_missing_footnotes` 回挂可能被裁掉的学术脚注 |
| **Stage 5** | `sanitize::sanitize` | 执行严格 HTML 白名单净化，剥离脚本、危险事件属性与跟踪像素，强制 HTTP(S) 链接白名单（PR #228）并对规则改写后的 HTML 执行二次净化（PR #226）；支持**安全内嵌 SVG 矢量图与 MathJax/KaTeX SVG 公式渲染**（PR #248）：通过 `SVG_TAGS` 白名单放行安全矢量标签、由 `EXTRA_CLEAN_CONTENT_TAGS` 整树剥离危险标签（如 `foreignObject`/`animate`/`handler`/`iframe`/`object`/`embed` 等），并经 `sanitize_svg_dom` 保留本地 `#id` 片段引用同时施加唯一命名空间前缀（`papr-svg-{n}-`） |

### 3.1 桌面端自动回退与手动深度提取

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

## 5. YouTube 字幕提取、小红书浏览器运行时与抓取护栏

### 5.1 YouTube 多客户端字幕提取与登录态联动（PR #239 / PR #242）

- **InnerTube 多客户端与 PO-Token 过滤（`crates/papr-core/src/youtube.rs`）**：按顺序调度多套 InnerTube 客户端提取视频字幕，自动过滤需要 PO-Token 的受限轨道，优先选择视频原声音轨（避免误抓自动配音轨道），并在遇到 HLS-VTT 分片字幕时受 **`HlsBudget`** 预算护栏控制执行有界重试。
- **登录态 `SAPISIDHASH` 与 `yt-signin` 窗口（`src-tauri/src/platform_auth.rs`）**：用户可通过独立零 IPC 权限的 `yt-signin` 持久化窗口登录 YouTube；认证抓取时仅向固定 InnerTube 端点发送 `Authorization: SAPISIDHASH` 与严格限定域名（`youtube.com` / `www.youtube.com` / `m.youtube.com`）的会话 Cookie，并使用独立无共享 Cookie Jar 的 HTTP 客户端（`build_client_no_cookies`），准确区分登录失效（`youtubeAuthInvalid`）与私密/会员视频不可播放（`youtubeUnplayable`）。

### 5.2 小红书反风控、Playwright 回退与持久熔断器（PR #242）

- **低频抖动节流与 Playwright / Patchright 浏览器回退**：小红书解析器（`crates/papr-core/src/ingestion/parsers/xiaohongshu.rs`）支持受管 Bun + **Patchright**（Playwright 兼容 Chromium 运行时）浏览器回退，统一使用一致的桌面浏览器 UA，应用代理配置并内置低频 ±50% 抖动节流（列表抓取基准间隔 **`FEED_THROTTLE_MS = 4500ms`**、详情抓取基准间隔 **`DETAIL_THROTTLE_MS = 3500ms`**、单次超时 **`BROWSER_FETCH_TIMEOUT = 45s`**，单轮详情上限 `maxDetailsPerRefresh` 钳制在 `0..=10`）。
- **持久化登录窗与 `XhsCircuitBreaker` 熔断器**：支持通过零 IPC 权限的 **`xhs-signin`** 持久化 Cookie 窗口完成登录；当检测到风控验证页或封禁信号时，`XhsCircuitBreaker` 自动熔断，执行 **15 分钟至 6 小时指数退避冷却** 与单次半开探测（half-open probe），熔断期间自动跳过调度周期并在恢复后重置失败计数与退避状态。

### 5.3 抓取协议与子进程安全边界（PR #226 / PR #228 / PR #249）

- **HTTP 重定向状态码边界（PR #249）**：`fetch.rs` 仅对标准重定向状态码 **`301`、`302`、`303`、`307`、`308`** 跟随 `Location` 跳转，避免将 `304 Not Modified` 或其他非重定向 `3xx` 响应误报为 `Redirect missing Location header`。
- **HTTP(S) 链接白名单、规则二次清洗与 RSSHub 危险环境变量过滤（PR #226 / PR #228）**：全摄取与打开链路仅允许 `http://` / `https://` 协议；规则改写 HTML 后强制重新经过 `sanitize` 二次清洗；本地 RSSHub 子进程通过**危险环境变量前缀与敏感键黑名单**（`DISALLOWED_ENV_KEY_PREFIXES`：`LD_`、`DYLD_`、`BUN_`、`PLAYWRIGHT_`、`OPENSSL_` 以及 `DISALLOWED_ENV_KEYS` 如 `NODE_OPTIONS`/`NODE_TLS_REJECT_UNAUTHORIZED`/`PATH`/`PORT` 等）拒绝高危系统、运行时与代理键注入。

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
