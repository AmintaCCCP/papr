[简体中文](README.md) | [English](README.en.md)

<div align="center">

<img src="docs/logo.svg" alt="Papr" width="96" height="96" />

# Papr

**本地优先的 RSS 与播客阅读器，为 AI 时代的阅读而生。**

上游 [l0ng-ai/papr](https://github.com/l0ng-ai/papr) 在 v0.16.1 后停止更新；**本 fork 在同一基线上持续活跃增强**——MCP 服务（stdio + Streamable HTTP）与传输感知 AI 客户端一键接入、播客发现/结构化章节/离线下载缓存与本地/云端 ASR 转写、YouTube 内联字幕与原生迷你播放器、双语对照排版与本地字体选择器、FSRS 高亮间隔复习与离线金句海报工坊、AI 智能去重合并、关注话题自动归类、无损 AI 分诊与批量分诊、混合语义搜索、定时/语音 AI 简报与全局 AI 助手、8 标签添加源（含 CSS 选择器网页抓源与沙盒化自定义脚本）、订阅源健康审计、规则引擎与限时屏蔽、11 项内置导出连接器（含 Notion / SiYuan / AnkiConnect / Eagle）、离线媒体缓存、零服务器 WebDAV / 云文件夹增量同步，以及移动端 PWA 播客与精读对等体验。

<p>
  <img src="https://img.shields.io/badge/数据存储-100%25%20本地优先-success?style=flat&logo=database&logoColor=white" alt="100% 本地优先" />
  <img src="https://img.shields.io/badge/AI-多模型_%2B_MCP-blue?style=flat&logo=openai&logoColor=white" alt="AI 多模型与 MCP 支持" />
  <img src="https://img.shields.io/badge/平台-macOS%20%7C%20Windows%20%7C%20Linux-purple?style=flat&logo=rust&logoColor=white" alt="全平台支持" />
  <a href="https://linux.do"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg?logo=data:image/svg+xml;base64,DQo8c3ZnIHhtbG5zPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyIgd2lkdGg9IjEwMCIgaGVpZ2h0PSIxMDAiPjxwYXRoIGQ9Ik00Ni44Mi0uMDU1aDYuMjVxMjMuOTY5IDIuMDYyIDM4IDIxLjQyNmM1LjI1OCA3LjY3NiA4LjIxNSAxNi4xNTYgOC44NzUgMjUuNDV2Ni4yNXEtMi4wNjQgMjMuOTY4LTIxLjQzIDM4LTExLjUxMiA3Ljg4NS0yNS40NDUgOC44NzRoLTYuMjVxLTIzLjk3LTIuMDY0LTM4LjAwNC0yMS40M1EuOTcxIDY3LjA1Ni0uMDU0IDUzLjE4di02LjQ3M0MxLjM2MiAzMC43ODEgOC41MDMgMTguMTQ4IDIxLjM3IDguODE3IDI5LjA0NyAzLjU2MiAzNy41MjcuNjA0IDQ2LjgyMS0uMDU2IiBzdHlsZT0ic3Ryb2tlOm5vbmU7ZmlsbC1ydWxlOmV2ZW5vZGQ7ZmlsbDojZWNlY2VjO2ZpbGwtb3BhY2l0eToxIi8+PHBhdGggZD0iTTQ3LjI2NiAyLjk1N3EyMi41My0uNjUgMzcuNzc3IDE1LjczOGE0OS43IDQ5LjcgMCAwIDEgNi44NjcgMTAuMTU3cS00MS45NjQuMjIyLTgzLjkzIDAgOS43NS0xOC42MTYgMzAuMDI0LTI0LjM4N2E2MSA2MSAwIDAgMSA5LjI2Mi0xLjUwOCIgc3R5bGU9InN0cm9rZTpub25lO2ZpbGwtcnVsZTpldmVub2RkO2ZpbGw6IzE5MTkxOTtmaWxsLW9wYWNpdHk6MSIvPjxwYXRoIGQ9Ik03Ljk4IDcwLjkyNmMyNy45NzctLjAzNSA1NS45NTQgMCA4My45My4xMTNRODMuNDI2IDg3LjQ3MyA2Ni4xMyA5NC4wODZxLTE4LjgxIDYuNTQ0LTM2LjgzMi0xLjg5OC0xNC4yMDMtNy4wOS0yMS4zMTctMjEuMjYyIiBzdHlsZT0ic3Ryb2tlOm5vbmU7ZmlsbC1ydWxlOmV2ZW5vZGQ7ZmlsbDojZjlhZjAwO2ZpbGwtb3BhY2l0eToxIi8+PC9zdmc+" alt="LINUX DO" /></a>
</p>

<img src="assets/screenshot/reader-bilingual.webp" alt="Papr 三栏阅读器：双语对照、主题高亮、关注话题与 AI 分诊" width="880" />

</div>

> [!NOTE]
> **Fork 声明**：本仓库是 [Papr](https://github.com/l0ng-ai/papr) 的个人 fork，基于上游 v0.16.1 构建，定位为 Folo 等付费阅读器高级功能的自托管、独立替代方案。欢迎自由使用、fork 与二次修改。**本 fork 仅供个人维护，不接收外部 Issue 与 PR**——通用 Bug 与功能建议请前往上游仓库 [l0ng-ai/papr](https://github.com/l0ng-ai/papr) 反馈。

## Papr 是什么

一套共享**同一份本地 SQLite 数据库**的多端阅读与 Agent 协同架构，数据默认不出本机，无账号、无强制云端依赖，并可选零服务器 WebDAV / 云文件夹增量同步：

- **桌面阅读器** —— 极速、原生、离线优先（Tauri v2 + Rust + React 19），内置磁盘媒体缓存、后台全文预取与播客离线下载。
- **`papr` 命令行 & MCP 服务器** —— 让 Claude Desktop、Cursor、Windsurf、Claude Code、Codex、OpenCode 等 AI 客户端与 Agent 直接通过 Shell 或 MCP（`stdio` / Streamable HTTP）访问你的本地订阅库。[跳转查看 ↓](#papr--把你的订阅源交给-ai-agent-与-mcp-客户端)
- **局域网移动端 Web + PWA** —— 手机扫码直连桌面本地库，享受双语阅读、高亮批注、播客播放与精读标签页、跨端进度同步、AI 简报与去重。
- **浏览器扩展（MV3）** —— 零权限嗅探网页 RSS/Atom/JSON 源与 YouTube/Reddit/Mastodon，一键通过 `papr://` 订阅。

继承自上游、开箱即用的能力：订阅源与文件夹（OPML）、Smart Views 智能视图、自动打标、全文提取、内联 AI 摘要 / 问文章 / digest、音频播放器、FreshRSS / Miniflux / Google Reader 同步、按链接去重、浏览器扩展，以及面向 Agent 的 `papr-cli`。

**在此基线之上，本 fork 新增了以下核心能力。**

## Fork 增强

按「AI 与 Agent → 播客与视频 → 阅读、高亮与导出 → 分诊、简报与检索 → 订阅、脚本与健康审计 → 知识库连接器、云同步与多端」的主线介绍本 fork 相对上游的核心增强：

### 🔌 1. AI 客户端一键接入与 MCP 服务器（stdio + Streamable HTTP）（[#70](https://github.com/AmintaCCCP/papr/pull/70)、[#116](https://github.com/AmintaCCCP/papr/pull/116)、[#125](https://github.com/AmintaCCCP/papr/pull/125)、[#149](https://github.com/AmintaCCCP/papr/pull/149)）

- **内置 MCP JSON-RPC 2.0 服务器**：支持 `stdio`（默认）与 **Streamable HTTP**（`POST/GET/DELETE /mcp`，默认监听 `127.0.0.1:14321/mcp`，严格校验 `Host` 与 `Origin` 防 DNS 重绑定）。
- **默认只读、按需开启写入**：默认 `--read-only` 提供只读检索、阅读、简报、话题、高亮等工具与资源；显式开启 `--allow-writes` 后解锁标已读、打标签、创建高亮与刷新订阅源。
- **传输感知可视化接入与错误上报**：在「设置 → 集成 → AI Clients (MCP)」中自动探测 `papr` CLI 与本机客户端，一键连接/修复 **Claude Desktop、Cursor、Windsurf**（支持按 `stdio` / HTTP 传输模式生成配置）以及 **Claude Code、Codex、OpenCode**（SessionStart Hook）；桌面端内置 **Local HTTP Server** 启停开关、端口配置、启动失败精确错误上报与可复制 JSON 片段。

<p align="center">
  <img src="assets/screenshot/mcp-clients.webp" alt="设置页 AI Clients (MCP) 一键配置与本地 Streamable HTTP 服务" width="840" />
</p>

### 🎙️ 2. 播客发现、结构化章节、离线缓存与本地/云端 ASR 转写（[#124](https://github.com/AmintaCCCP/papr/pull/124)、[#129](https://github.com/AmintaCCCP/papr/pull/129)、[#154](https://github.com/AmintaCCCP/papr/pull/154)、[#165](https://github.com/AmintaCCCP/papr/pull/165)）

- **播客发现、结构化章节与标准支持**：内置 Apple Podcasts / iTunes 搜索与链接解析，支持 Podcasting 2.0 元数据、`<podcast:transcript>`（WebVTT / SRT / JSON）、**结构化 RSS 章节（点击章节快速跳转）**，以及 `feed://`、`podcast://`、`pcast://`、`itpc://` 协议。
- **离线播客下载缓存**：支持单集音频下载到本地缓存目录（`crates/papr-core/src/podcast_downloads.rs`），提供下载进度追踪、随时取消、配额上限自动淘汰与离线播放无缝回退。
- **听读一体与双语字幕**：支持点击时间轴跳转播放、一键翻译文稿为**双语字幕**、AI 生成结构化 **Episode Guide（单集导览）** 与 **Deep Read（深度精读）** 面板，以及独立的播客设置页。
- **本地与云端 ASR 转写兜底**：无官方文稿的节目可一键语音转文字（有官方 `<podcast:transcript>` 时始终优先使用）：
  - **本地端侧默认（音频不出本机）**：通过预编译 CrispASR 运行 **Qwen3-ASR 0.6B GGUF**，使用独立子进程解码音频（`symphonia` 优先，`ffmpeg` 兜底）。
  - **可配云端 ASR**：内置 **豆包语音极速版（Doubao）、硅基流动（SiliconFlow）、Groq、OpenAI** 与自定义 OpenAI 兼容接口预设，支持分片上传、断点重试与随时取消。

<p align="center">
  <img src="assets/screenshot/podcast-study.webp" alt="播客边听边读：播放器、文稿转写、Episode Guide 与 Deep Read" width="840" />
</p>

### 📺 3. YouTube 字幕提取、内联文稿栏与原生子窗口播放（[#75](https://github.com/AmintaCCCP/papr/pull/75)、[#114](https://github.com/AmintaCCCP/papr/pull/114)、[#128](https://github.com/AmintaCCCP/papr/pull/128)、[#130](https://github.com/AmintaCCCP/papr/pull/130)）

- **原生 Rust 字幕提取**：自动解析 YouTube 字幕轨（优先人工字幕、匹配偏好语言），生成带时间戳的段落并纳入 FTS5 搜索与 AI 总结。
- **内联文稿栏与停靠迷你播放器**：阅读器内直接展开字幕条并点击跳转进度；向下滚动阅读文稿时自动切换为停靠迷你播放器。
- **原生子 Webview 播放桥**：桌面端通过独立原生子 Webview 与本地回环桥承载 YouTube 嵌入式播放器，彻底消除 macOS WKWebView 的 Error 153 并严格隔离生命周期。

### 📖 4. 沉浸式排版、FSRS 高亮间隔复习、离线金句海报与本地导出（[#71](https://github.com/AmintaCCCP/papr/pull/71)–[#74](https://github.com/AmintaCCCP/papr/pull/74)、[#77](https://github.com/AmintaCCCP/papr/pull/77)、[#108](https://github.com/AmintaCCCP/papr/pull/108)–[#110](https://github.com/AmintaCCCP/papr/pull/110)、[#113](https://github.com/AmintaCCCP/papr/pull/113)、[#127](https://github.com/AmintaCCCP/papr/pull/127)、[#168](https://github.com/AmintaCCCP/papr/pull/168)、[#169](https://github.com/AmintaCCCP/papr/pull/169)、[#171](https://github.com/AmintaCCCP/papr/pull/171)）

- **实时排版与本地系统字体选择器**：支持字号、行高、栏宽实时调节；桌面端通过纯 Rust `fontdb` 枚举本机系统字体（支持键盘导航），移动端自动安全回退字体栈。
- **段落级双语对照与堆叠标题**：支持「原文 / 双语 / 译文」即时切换、列表双语堆叠标题；按需懒加载代码高亮（`highlight.js`）与数学公式（`KaTeX`）。
- **高亮库与 FSRS 间隔复习**：阅读器内置文章目录（TOC）、阅读进度条与返回顶部；**高亮库视图**支持按文章/颜色筛选、智能跳转定位、内置 **FSRS 间隔复习调度**（`Again / Hard / Good / Easy` 评分、暂停/恢复复习）、**随机漫步（Random Walk）**、**简报高亮回顾（Resurface）**，以及一键导出 Markdown / Obsidian / Notion / SiYuan / **AnkiConnect** 卡片。
- **离线金句海报工坊与多格式文档导出**：无需网络即可在本地 Canvas 渲染排版精美的金句海报（多款主题风格、3:4 / 1:1 / 16:9 比例、可选附带批注，一键复制或保存 PNG）；同时支持 **A4 PDF 导出**、**文章 Markdown 导出**，以及文章内图片**一键复制与本地保存**；内置免 Key **Web Speech 语音朗读**（自动过滤双语重复块）。
- **Editorial Quiet 视觉打磨**：经 WCAG 2.2 AA 对比度校准的主题 Token 高亮底色、柔和细线边框与自动隐藏细滚动条。

<table>
  <tr>
    <td width="50%"><img src="assets/screenshot/fsrs-highlights.webp" alt="高亮库与 FSRS 间隔复习视图：按难度评分并联动原文高亮定位" /></td>
    <td width="50%"><img src="assets/screenshot/quote-poster.webp" alt="离线金句海报工坊：多主题样式、画幅比例切换与本地 PNG 导出" /></td>
  </tr>
</table>

### 🧩 5. AI Dedup：相似文章智能去重合并（[#30](https://github.com/AmintaCCCP/papr/pull/30)–[#32](https://github.com/AmintaCCCP/papr/pull/32)、[#89](https://github.com/AmintaCCCP/papr/pull/89)）

- 两阶段 LLM + 混合跨语言预聚类管线，把多篇相似未读文章无损合并成长文，原文自动标已读，支持单篇或整批撤销与候选上限配置（`dedup_max_candidates`，10–1000）。
- 合并长文中的 `papr://` 引用可点击跳回原文并保留返回栈与滚动位置；侧边栏提供专属「AI 去重」视图与「上一篇 / 下一篇」导航。

<p align="center">
  <img src="assets/screenshot/aiMerge.png" alt="AI Dedup：相似文章智能去重合并" width="840" />
</p>

### 🗂️ 6. 关注话题、无损 AI 分诊、批量分诊工具栏与混合语义搜索（[#35](https://github.com/AmintaCCCP/papr/pull/35)、[#36](https://github.com/AmintaCCCP/papr/pull/36)、[#38](https://github.com/AmintaCCCP/papr/pull/38)、[#152](https://github.com/AmintaCCCP/papr/pull/152)、[#166](https://github.com/AmintaCCCP/papr/pull/166)）

- **关注话题（零 LLM 本地归类）**：结合屏蔽标签排除、种子标签交集、标题字面回退与本地向量相对 Z 值三档灵敏度自动归类；内置 30 天**话题体检**与 **14 / 30 天脉络时间线**（`T` 键切换、`M` 键钉选里程碑、一键总结脉络）；置顶话题在分诊与简报中享 `+1.0` 加权。
- **防 FOMO 无损分诊与兴趣画像**：LLM 输出基础分与理由，Rust 结合个人兴趣画像确定性算分；低分文章仅折叠进「低相关待审」抽屉（绝不自动删除或标已读），支持一键救回与 `All | Pick | Untriaged | Low` 过滤胶囊。
- **批量分诊工具栏与自动过期标已读**：文章列表支持多选模式与底部停靠**批量分诊栏**（批量标已读/未读、星标、稍后阅读）、**方向性标已读**（将上方/下方文章全部标已读）、带**撤销提示（Undo Toast）**的安全操作，以及按天数**自动过期标已读**。
- **混合语义搜索与 CJK 全文检索**：CJK trigram FTS5 + 离线多语言 ONNX 向量（`multilingual-e5-small`，Intel macOS 与 Linux 除外）或 Ollama 向量后端，RRF 混合排序并在阅读器展示「相关文章」。

<p align="center">
  <img src="assets/screenshot/bulk-triage.webp" alt="文章列表批量分诊工具栏：多选文章、批量标已读、星标与稍后阅读" width="840" />
</p>

### 📰 7. AI 每日简报、定时调度与语音简报、全局 AI 助手与预算护栏（[#3](https://github.com/AmintaCCCP/papr/pull/3)、[#15](https://github.com/AmintaCCCP/papr/pull/15)、[#17](https://github.com/AmintaCCCP/papr/pull/17)、[#33](https://github.com/AmintaCCCP/papr/pull/33)、[#154](https://github.com/AmintaCCCP/papr/pull/154)、[#156](https://github.com/AmintaCCCP/papr/pull/156)、[#167](https://github.com/AmintaCCCP/papr/pull/167)）

- **AI 每日简报与语音简报**：按 **24 小时 / 3 天 / 7 天** 一键生成分专题简报（支持全局、单源或文件夹范围），引用直达原文，一键 **Follow up** 转交全局助手追问；支持将简报合成为带章节停顿的**语音 AI 简报（WAV）**进行试听与音频导出，并支持简报高亮回顾、划词 **Ask AI** 与可视化 Prompt 编辑器。
- **定时简报调度、漏日补跑与外发投递**：在简报面板内配置按日 / 按周的**本地定时简报计划**（`briefing_scheduler.rs`），支持启动时自动检测并一键**漏日补跑（Backfill）**、桌面通知提醒，以及通过 **Webhook / SMTP 邮件** 自动外发投递（`briefing_delivery.rs`）并记录每次投递日志。
- **全局 AI 助手侧栏**：内置只读跨库检索工具，支持 `+ Context` 精确圈定订阅源 / 文件夹 / 标签与时间线批量总结。
- **免 Key Ollama、Fast/Strong 分级路由与月度预算**：原生探测本地 Ollama 模型；按任务分配 Fast / Strong 模型；月度软提醒与硬拦截（含单次「Allow Once」放行）、Token 用量台账与 CSV 导出。

<p align="center">
  <img src="assets/screenshot/briefing-schedules.webp" alt="定时 AI 简报调度、漏日补跑、外发投递记录与语音简报导出" width="840" />
</p>

<p align="center">
  <img src="assets/screenshot/aiBriefing.png" alt="AI Briefing 每日简报" width="840" />
</p>

<table>
  <tr>
    <td width="50%"><img src="assets/screenshot/copilot.png" alt="AI Assistant 全局助手侧栏" /></td>
    <td width="50%"><img src="assets/screenshot/summaryTimeline.png" alt="时间线批量总结" /></td>
  </tr>
</table>

### ⚙️ 8. 八标签添加源、沙盒化自定义脚本、订阅源健康审计与规则引擎（[#5](https://github.com/AmintaCCCP/papr/pull/5)–[#16](https://github.com/AmintaCCCP/papr/pull/16)、[#19](https://github.com/AmintaCCCP/papr/pull/19)、[#68](https://github.com/AmintaCCCP/papr/pull/68)、[#76](https://github.com/AmintaCCCP/papr/pull/76)、[#78](https://github.com/AmintaCCCP/papr/pull/78)、[#117](https://github.com/AmintaCCCP/papr/pull/117)、[#121](https://github.com/AmintaCCCP/papr/pull/121)、[#151](https://github.com/AmintaCCCP/papr/pull/151)、[#153](https://github.com/AmintaCCCP/papr/pull/153)、[#157](https://github.com/AmintaCCCP/papr/pull/157)、[#160](https://github.com/AmintaCCCP/papr/pull/160)、[#166](https://github.com/AmintaCCCP/papr/pull/166)）

- **统一八标签「添加源」**：在一个弹窗内覆盖全部 8 类订阅入口——**订阅源/网址（`feed`）、探索（`explore`）、RSSHub（`rsshub`）、邮件通讯（`newsletter`）、导入（`import`）、网页（`webpage`）、自定义脚本（`script`）、播客（`podcasts`）**；内置 **HTML CSS 选择器抓源引擎**，自动探测列表容器并实时预览条目。
- **沙盒化本地自定义脚本抓源**：从 Papr 专属 `scripts/` 目录安全执行本地脚本（`.py`、`.sh`、`.ps1`、`.js`、`.rb` 或可执行文件，输出 RSS / Atom / JSON Feed 到 stdout），强制路径白名单校验、无 Shell 注入参数传递、超时进程组终止与输出上限控制，内置**脚本编写指南与模板（`CustomScriptGuide`）**以及测试预览。
- **订阅源健康遥测与健康审计弹窗**：自动追踪连续失败次数、结构化错误分类、指数退避重试计划、HTTP 301/308 永久重定向自愈与 410 自动暂停；在 **Feed Health 审计弹窗**中按「失败 / 滞后 / 休眠 / 高噪」四类集中排查，支持一键重试、暂停、移动文件夹或退订。
- **When / Then 规则引擎与限时屏蔽**：支持 AND / OR 条件组、正则匹配、文本改写与打开时动作（自动翻译/摘要/全文/打开原文）；支持**限时屏蔽规则**、打标签 / 桌面通知 / Webhook 动作、**即时未读屏蔽回溯（带撤销提示）**及规则列表中的 Webhook 快捷跳转按钮。
- **原生社媒解析器与抓取加固**：内置 X（Twitter，含长文 Article）、小红书（免 Cookie 可用）、快手原生解析器；站点级串行 + 抖动限频 + rustls + WAF Cookie 兜底。
- **本地 RSSHub 引擎与路由市场**：Bun + npm 实时安装 `rsshub@latest`，支持 `standard` / `browser`（内置无头 Chromium）双模式与国内 npm 镜像；离线收录 **4000+ 路由**并完整渲染 GFM Markdown 说明与参数文档。
- **免 Key 全文翻译**：Google 批量端点、Bing / Edge 免 Key 接口与 DeepSeek 三通道，支持按订阅源自动翻译。

<table>
  <tr>
    <td width="50%"><img src="assets/screenshot/custom-script.webp" alt="八标签添加源弹窗：自定义脚本抓源配置、实时预览与编写指南" /></td>
    <td width="50%"><img src="assets/screenshot/feed-health.webp" alt="订阅源健康审计弹窗：失败、滞后、休眠与高噪源一键排查" /></td>
  </tr>
  <tr>
    <td width="50%"><img src="assets/screenshot/rule.png" alt="When/Then 规则引擎与打开时动作" /></td>
    <td width="50%"><img src="assets/screenshot/rsshub.png" alt="本地 RSSHub 引擎与路由市场" /></td>
  </tr>
  <tr>
    <td width="50%"><img src="assets/screenshot/scraper.png" alt="内置社媒解析器与抓取加固" /></td>
    <td width="50%"><img src="assets/screenshot/translate.png" alt="免 Key 全文翻译" /></td>
  </tr>
</table>

### 📤 9. 11 项内置导出连接器、知识库同步与 Eagle 一键存图（[#1](https://github.com/AmintaCCCP/papr/pull/1)、[#31](https://github.com/AmintaCCCP/papr/pull/31)、[#126](https://github.com/AmintaCCCP/papr/pull/126)、[#164](https://github.com/AmintaCCCP/papr/pull/164)、[#169](https://github.com/AmintaCCCP/papr/pull/169)）

- **11 项内置导出目标与自定义 Webhook**：工具栏一键发送文章或高亮至 **Eagle、Cubox、Readwise Reader、Instapaper、Outline、Readeck、Zotero、Obsidian、Notion、思源笔记（SiYuan）、AnkiConnect**，支持 24 个内置图标、自定义图片图标（≤150 KB）、自定义 HTTP Webhook 与 URL Scheme（8 个模板变量，可选按需生成 AI 摘要）。
- **原生 Notion / SiYuan / AnkiConnect 连接器**：Notion 支持数据库列表探测、字段映射与文章/高亮导出；思源笔记支持笔记本探测与文章/高亮直写；AnkiConnect 支持从高亮库批量生成记忆卡片并自动去重。
- **Eagle 零配置存图与图片本地操作**：默认直连本机 `http://localhost:41595`（支持自定义地址）；阅读文章时图片悬停浮现 **Save to Eagle** 按钮，同时支持图片右键菜单、Lightbox 大图预览、整篇文章批量存图，以及图片**一键复制到剪贴板与保存到本地**。

<p align="center">
  <img src="assets/screenshot/integration.png" alt="一键导出与集成" width="760" />
</p>

### ☁️ 10. 离线媒体缓存与零服务器 WebDAV / 云文件夹增量同步（[#150](https://github.com/AmintaCCCP/papr/pull/150)、[#155](https://github.com/AmintaCCCP/papr/pull/155)、[#166](https://github.com/AmintaCCCP/papr/pull/166)）

- **零服务器多端增量同步**：内置 **WebDAV** 与 **本地云同步文件夹**（自动探测 iCloud Drive、Dropbox、OneDrive 或任意 Syncthing 同步目录）增量同步引擎（`crates/papr-core/src/cloud_sync/`），仅同步紧凑的 JSONL 元数据变更（订阅、文件夹、已读/星标/稍后读、标签、高亮与规则），绝不上传文章正文 HTML、FTS 索引、向量或凭证。
- **有界磁盘媒体缓存与后台全文预取**：自动缓存文章图片并后台预取全文（`crates/papr-core/src/media_cache.rs`），支持配置最大磁盘空间与保留天数、自动淘汰清理及一键清空缓存，断网环境同样流畅阅读。

<p align="center">
  <img src="assets/screenshot/cloud-sync.webp" alt="设置页 Sync：零服务器 WebDAV 与云文件夹增量同步及移动端 Web 服务配置" width="840" />
</p>

### 📱 11. 移动端 Web + PWA 播客与精读对等体验（[#18](https://github.com/AmintaCCCP/papr/pull/18)、[#20](https://github.com/AmintaCCCP/papr/pull/20)、[#61](https://github.com/AmintaCCCP/papr/pull/61)、[#67](https://github.com/AmintaCCCP/papr/pull/67)、[#115](https://github.com/AmintaCCCP/papr/pull/115)、[#148](https://github.com/AmintaCCCP/papr/pull/148)、[#170](https://github.com/AmintaCCCP/papr/pull/170)）

- 桌面端一键开启局域网 Web 服务，内置配对码/二维码刷新、固定 Token 免重复配对与断连重连横幅，直接读写同一份本地 SQLite 数据库。
- 全面对齐 Editorial Quiet 设计与 6 槽位底部阅读栏：支持**双语对照阅读**、**内联高亮与批注（含译文高亮跳转）**、**移动端播客播放与精读标签页（Episode Guide / 文稿 / Deep Read）**、**跨端播放进度实时同步**、可点击的 `papr://` 引用跳转、AI 摘要/简报/去重、Eagle 与多目标导出、安全自定义字体回退及无障碍增强。

<p align="center">
  <img src="assets/screenshot/mobile-pwa.webp" alt="移动端 Web 阅读器与 PWA：双语阅读、AI 摘要与 6 槽位底栏" width="320" />
</p>

### 🧩 12. 浏览器扩展、命令面板与 Folo 导入（[#11](https://github.com/AmintaCCCP/papr/pull/11)、[#111](https://github.com/AmintaCCCP/papr/pull/111)、[#112](https://github.com/AmintaCCCP/papr/pull/112)）

- **浏览器扩展（Manifest V3）**：Editorial Quiet 弹窗界面、零权限检测 RSS / Atom / JSON 及 YouTube / Reddit / Mastodon 源，优化生命周期与 `papr://` 唤起交接。详见 [extension/README.md](extension/README.md)。
- **统一命令面板与快捷键**：集中注册的快捷键体系（`Cmd/Ctrl+K` 搜索与命令、`Cmd/Ctrl+J` AI 助手、`Cmd/Ctrl+,` 设置），统一浮层 Escape 栈。
- **Folo 分享列表导入**：`papr folo import <分享链接>` 预览并批量导入为文件夹，自动将 `rsshub://twitter/user/*` 重写为内置 X 解析器。

## Fork vs 上游

本 fork 完整继承上游全部能力，下表汇总关键差异：

| 能力 | 上游 l0ng-ai/papr | 本 fork |
| --- | --- | --- |
| 桌面阅读器、Smart Views、自动打标、全文提取、同步、CLI、浏览器扩展 | ✅ | ✅ 完整继承并持续打磨 |
| AI 客户端集成与 MCP 服务器（stdio + Streamable HTTP、传输感知配置） | ❌ | ✅ [#70](https://github.com/AmintaCCCP/papr/pull/70)、[#116](https://github.com/AmintaCCCP/papr/pull/116)、[#125](https://github.com/AmintaCCCP/papr/pull/125)、[#149](https://github.com/AmintaCCCP/papr/pull/149) |
| 播客发现、结构化章节、离线下载缓存、双语字幕、精读与本地/云端 ASR | ⚠️ 仅基础音频播放 | ✅ [#124](https://github.com/AmintaCCCP/papr/pull/124)、[#129](https://github.com/AmintaCCCP/papr/pull/129)、[#154](https://github.com/AmintaCCCP/papr/pull/154)、[#165](https://github.com/AmintaCCCP/papr/pull/165) |
| YouTube 字幕提取、内联文稿栏、停靠迷你播放器与原生 Webview 桥 | ❌ | ✅ [#75](https://github.com/AmintaCCCP/papr/pull/75)、[#114](https://github.com/AmintaCCCP/papr/pull/114)、[#128](https://github.com/AmintaCCCP/papr/pull/128)、[#130](https://github.com/AmintaCCCP/papr/pull/130) |
| 双语对照、本地字体选择器、FSRS 高亮复习、离线金句海报、PDF/MD 导出与图片保存 | ❌ | ✅ [#71](https://github.com/AmintaCCCP/papr/pull/71)–[#74](https://github.com/AmintaCCCP/papr/pull/74)、[#77](https://github.com/AmintaCCCP/papr/pull/77)、[#108](https://github.com/AmintaCCCP/papr/pull/108)、[#127](https://github.com/AmintaCCCP/papr/pull/127)、[#168](https://github.com/AmintaCCCP/papr/pull/168)、[#169](https://github.com/AmintaCCCP/papr/pull/169)、[#171](https://github.com/AmintaCCCP/papr/pull/171) |
| AI 去重合并（语义级 + 跨语言预聚类 + 专用视图） | ❌（仅按链接去重） | ✅ [#30](https://github.com/AmintaCCCP/papr/pull/30)–[#32](https://github.com/AmintaCCCP/papr/pull/32)、[#89](https://github.com/AmintaCCCP/papr/pull/89) |
| 关注话题、无损 AI 分诊与批量分诊工具栏（方向性标已读 / 撤销 / 自动过期） | ❌ | ✅ [#36](https://github.com/AmintaCCCP/papr/pull/36)、[#38](https://github.com/AmintaCCCP/papr/pull/38)、[#152](https://github.com/AmintaCCCP/papr/pull/152)、[#166](https://github.com/AmintaCCCP/papr/pull/166) |
| 混合语义搜索（CJK trigram FTS5 + ONNX / Ollama RRF） | ⚠️ 仅基础 FTS | ✅ [#35](https://github.com/AmintaCCCP/papr/pull/35) |
| 定时/语音 AI 简报（漏日补跑 / 外发投递）、全局助手、Ollama 与预算护栏 | ⚠️ 仅基础摘要/问答 | ✅ [#3](https://github.com/AmintaCCCP/papr/pull/3)、[#17](https://github.com/AmintaCCCP/papr/pull/17)、[#33](https://github.com/AmintaCCCP/papr/pull/33)、[#154](https://github.com/AmintaCCCP/papr/pull/154)、[#156](https://github.com/AmintaCCCP/papr/pull/156)、[#167](https://github.com/AmintaCCCP/papr/pull/167) |
| 八标签添加源、CSS 选择器抓源、沙盒化自定义脚本、健康审计与规则引擎 | ❌ | ✅ [#12](https://github.com/AmintaCCCP/papr/pull/12)、[#13](https://github.com/AmintaCCCP/papr/pull/13)、[#76](https://github.com/AmintaCCCP/papr/pull/76)、[#78](https://github.com/AmintaCCCP/papr/pull/78)、[#117](https://github.com/AmintaCCCP/papr/pull/117)、[#151](https://github.com/AmintaCCCP/papr/pull/151)、[#153](https://github.com/AmintaCCCP/papr/pull/153)、[#157](https://github.com/AmintaCCCP/papr/pull/157)、[#160](https://github.com/AmintaCCCP/papr/pull/160)、[#166](https://github.com/AmintaCCCP/papr/pull/166) |
| X / 小红书 / 快手内置解析器、本地 RSSHub 引擎与路由市场 | ❌ | ✅ [#5](https://github.com/AmintaCCCP/papr/pull/5)–[#16](https://github.com/AmintaCCCP/papr/pull/16)、[#19](https://github.com/AmintaCCCP/papr/pull/19)、[#121](https://github.com/AmintaCCCP/papr/pull/121) |
| 11 项内置导出连接器（Notion / SiYuan / AnkiConnect / Obsidian / Eagle 等）与 Webhook | ❌ | ✅ [#1](https://github.com/AmintaCCCP/papr/pull/1)、[#31](https://github.com/AmintaCCCP/papr/pull/31)、[#126](https://github.com/AmintaCCCP/papr/pull/126)、[#164](https://github.com/AmintaCCCP/papr/pull/164)、[#169](https://github.com/AmintaCCCP/papr/pull/169) |
| 离线媒体缓存、全文预取与零服务器 WebDAV / 云文件夹增量同步 | ❌ | ✅ [#150](https://github.com/AmintaCCCP/papr/pull/150)、[#155](https://github.com/AmintaCCCP/papr/pull/155)、[#166](https://github.com/AmintaCCCP/papr/pull/166) |
| 局域网移动端 Web + PWA（双语、高亮、播客精读同步、AI 简报/去重） | ❌ | ✅ [#18](https://github.com/AmintaCCCP/papr/pull/18)、[#20](https://github.com/AmintaCCCP/papr/pull/20)、[#61](https://github.com/AmintaCCCP/papr/pull/61)、[#67](https://github.com/AmintaCCCP/papr/pull/67)、[#115](https://github.com/AmintaCCCP/papr/pull/115)、[#148](https://github.com/AmintaCCCP/papr/pull/148)、[#170](https://github.com/AmintaCCCP/papr/pull/170) |

## 仓库架构

```mermaid
flowchart TB
    subgraph Surfaces["用户入口与外部客户端"]
        UI["桌面前端\nsrc/ (React 19 + Vite)"]
        PWA["移动端 Web + PWA\nsrc-tauri/mobile-web/"]
        EXT["浏览器扩展 (MV3)\nextension/"]
        AGENTS["AI 客户端 & Agents\nClaude / Cursor / Codex"]
    end

    subgraph Runtime["本地宿主与 CLI / MCP"]
        TAURI["Tauri v2 桌面宿主\nsrc-tauri/\nIPC · 局域网服务 · 定时简报 · 导出集成"]
        CLI["papr CLI & MCP 服务\ncrates/papr-cli/\nTOON 输出 · stdio / HTTP MCP"]
    end

    subgraph Core["共享核心库与本地存储"]
        CORE["papr-core\ncrates/papr-core/\n抓源/脚本 · 健康遥测 · AI/FSRS · 播客/ASR · 语义检索"]
        SQLITE[("本地 SQLite\n文章 · 高亮 · 话题 · FTS5")]
        CACHE[("磁盘缓存\n媒体缓存 · 播客音频")]
    end

    subgraph External["可选同步与外部集成"]
        SYNC["WebDAV / 云文件夹同步\nFreshRSS / Miniflux"]
        EXPORT["知识库与外发目标\nNotion · SiYuan · Obsidian · AnkiConnect · Eagle · Webhook/SMTP"]
    end

    UI <-->|Tauri IPC| TAURI
    PWA <-->|LAN HTTP API| TAURI
    EXT -.->|papr:// 深链| TAURI
    AGENTS <-->|Shell / MCP| CLI
    AGENTS <-->|Streamable HTTP| TAURI

    TAURI --> CORE
    CLI --> CORE
    CORE <--> SQLITE
    CORE <--> CACHE

    CORE <-->|增量 JSONL / Sync| SYNC
    TAURI -->|一键导出 / 定时投递| EXPORT
```

| 目录 | 说明 |
| --- | --- |
| `src/` | React 19 + TypeScript + Vite 桌面前端（Editorial Quiet 设计体系、批量分诊、健康审计、金句海报工坊、FSRS 高亮复习、定时简报面板） |
| `src-tauri/` | Tauri v2 桌面宿主、IPC 命令、原生子 Webview 桥、定时简报调度与外发投递（`briefing_scheduler.rs` / `briefing_delivery.rs`）、11 项内置导出集成与局域网移动 Web 服务 |
| `src-tauri/mobile-web/` | 内嵌式移动端 Web + PWA（无构建依赖，由 `web_server.rs` 直接内嵌提供，支持播客播放与精读同步） |
| `crates/papr-core/` | 桌面端与 CLI 共享的 Rust 核心库：SQLite 存储、抓取解析与沙盒化自定义脚本（`custom_script.rs`）、健康遥测、离线媒体/播客缓存（`media_cache.rs` / `podcast_downloads.rs`）、零服务器云同步（`cloud_sync/`）、AI/语音简报（`briefing_audio.rs`）、FSRS 复习（`fsrs.rs`）、MCP（stdio & HTTP）、播客/ASR、YouTube、语义检索、系统字体发现 |
| `crates/papr-cli/` | 面向 Agent 的 `papr` 命令行工具与独立 MCP 服务器 |
| `extension/` | 零权限 Manifest V3 浏览器扩展（Chrome / Edge / Brave / Firefox） |
| `skills/papr-rss/` | 可按需加载的 Agent Skill（支持 Claude Code / Codex 等） |

## 安装

正式安装包发布在本仓库 **[Releases](https://github.com/AmintaCCCP/papr/releases)** 页面：

| 平台 | 产物 |
| --- | --- |
| **macOS** | `.dmg` |
| **Windows** | `.msi` |
| **Linux** | `.AppImage` / `.deb` |

> 桌面应用内置自动更新，更新源已指向本仓库——安装一次，后续新版本自动推送。

### 校验下载完整性

每次发布均附带 `SHA256SUMS.txt` 校验清单与 GitHub SLSA 构建溯源证明（覆盖所有桌面安装包与 `papr` CLI 压缩包）：

```sh
# Linux
sha256sum -c SHA256SUMS.txt --ignore-missing

# macOS
shasum -a 256 -c SHA256SUMS.txt --ignore-missing

# 使用 GitHub CLI 校验构建溯源
gh attestation verify <downloaded-file> --repo AmintaCCCP/papr
```

### 从源码构建与校验

前置依赖：Node.js 22+、pnpm 9+ 与 Rust 工具链（Tauri 标准要求）。

```sh
pnpm install            # 安装前端依赖

pnpm tauri dev          # 本地开发调试桌面应用
pnpm tauri build        # 打包桌面应用
```

CLI 编译、代码质量检查与测试：

```sh
cargo build --release -p papr-cli   # 编译 CLI

# 前端检查与测试（与 CI 对齐）
pnpm check                          # Biome lint + format
pnpm check:tokens                   # 设计 Token 校验
pnpm build                          # TypeScript 类型检查 + Vite 构建
pnpm test                           # Vitest 前端测试

# Rust 检查与测试（与 CI 对齐）
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

## `papr` — 把你的订阅源交给 AI Agent 与 MCP 客户端

`papr` 是专为 **自主 AI Agent 与 MCP 客户端** 设计的命令行伴侣，直接复用与桌面端相同的 `papr-core` 与本地 SQLite 数据库：

- **阅读与检索** — `feeds`、`list`（支持 `--topic` / `--triage`）、`read`、`search`（混合/精确/语义）、`related`、`index`
- **整理与分诊** — `mark` / `mark-all`、`triage`、`topics`、`extract`、`refresh`
- **管理与导入** — 订阅源、文件夹、标签、规则、高亮、Newsletter、OPML、`folo import`、`ai status|usage`
- **同步与接入** — FreshRSS / Miniflux `sync`、`setup`、`mcp`

直接运行 `papr` 即可输出未读仪表盘与*下一步建议命令*；输出采用 [TOON](https://toonformat.dev) 格式——比 JSON 节省约 40% Token，并附带明确计数与结构化退出码。

```console
$ papr
unread: 206   starred: 17   later: 0   feeds: 15
articles[10]{id,feed,title,flags,date}:
  3664,V2EX,[Java] 使用 kkRepo 搭建 Maven 私服,unread.star,"2026-06-25"
  ...
help[4]: Run `papr read <id>` to read an article's full text, ...
```

### 作为 MCP 服务器运行（stdio / Streamable HTTP）

```sh
# stdio 模式（默认只读，适合 Claude Desktop / Cursor / Windsurf）
papr mcp --read-only

# 显式允许写入（标已读、打标签、创建高亮、刷新源）
papr mcp --allow-writes

# Streamable HTTP 模式（默认监听 http://127.0.0.1:14321/mcp）
papr mcp --transport http --host 127.0.0.1 --port 14321
```

也可以直接在桌面端「设置 → 集成 → AI Clients (MCP)」中一键启停内置 MCP HTTP 服务并写入客户端配置，或通过 CLI 自动配置：

```sh
papr setup --app mcp               # 配置 Claude Desktop / Cursor / Windsurf
papr setup --app all               # 同时配置 MCP 客户端与 SessionStart Hook
papr setup --app mcp --print       # 仅打印可复制的 JSON 配置片段
```

### 一行命令安装 Agent Skill

内置的 **[`papr-rss` skill](skills/papr-rss/SKILL.md)** 会在 Agent 识别到订阅相关任务时*按需加载*，平时零上下文开销：

```sh
npx skills add https://github.com/AmintaCCCP/papr/tree/main/skills/papr-rss
```

### 安装 CLI

CLI 产物同样发布在本仓库 **[Releases](https://github.com/AmintaCCCP/papr/releases)** 页面：

| 平台 | 安装方式 |
| --- | --- |
| **macOS / Linux** | 下载 `papr-<target>.tar.gz`，解压后将 `papr` 加入 `PATH` |
| **Windows** | 下载 `papr-<target>.zip`，解压后将 `papr.exe` 加入 `PATH` |
| **全平台** | `cargo build --release -p papr-cli` 自行编译 |

> 完整命令参考、MCP 配置与 Agent 接入指南 → [docs/cli.md](docs/cli.md)

## 增强 PR 一览

<details>
<summary>展开查看本 fork 相对上游（基线 v0.16.1）的核心用户向增强 PR</summary>

| 类别 | PR |
| --- | --- |
| AI 客户端与 MCP 服务器（stdio + Streamable HTTP） | [#70](https://github.com/AmintaCCCP/papr/pull/70)、[#116](https://github.com/AmintaCCCP/papr/pull/116)、[#125](https://github.com/AmintaCCCP/papr/pull/125)、[#149](https://github.com/AmintaCCCP/papr/pull/149) |
| 播客发现、结构化章节、离线下载缓存、精读与 ASR | [#124](https://github.com/AmintaCCCP/papr/pull/124)、[#129](https://github.com/AmintaCCCP/papr/pull/129)、[#154](https://github.com/AmintaCCCP/papr/pull/154)、[#165](https://github.com/AmintaCCCP/papr/pull/165) |
| YouTube 字幕提取、内联文稿栏、迷你播放器与原生 Webview | [#75](https://github.com/AmintaCCCP/papr/pull/75)、[#114](https://github.com/AmintaCCCP/papr/pull/114)、[#128](https://github.com/AmintaCCCP/papr/pull/128)、[#130](https://github.com/AmintaCCCP/papr/pull/130) |
| 阅读排版、本地字体、双语对照、FSRS 高亮复习、金句海报与文档/图片导出 | [#71](https://github.com/AmintaCCCP/papr/pull/71)–[#74](https://github.com/AmintaCCCP/papr/pull/74)、[#77](https://github.com/AmintaCCCP/papr/pull/77)、[#108](https://github.com/AmintaCCCP/papr/pull/108)–[#110](https://github.com/AmintaCCCP/papr/pull/110)、[#113](https://github.com/AmintaCCCP/papr/pull/113)、[#127](https://github.com/AmintaCCCP/papr/pull/127)、[#168](https://github.com/AmintaCCCP/papr/pull/168)、[#169](https://github.com/AmintaCCCP/papr/pull/169)、[#171](https://github.com/AmintaCCCP/papr/pull/171) |
| AI 去重合并、关注话题、无损/批量分诊与混合语义搜索 | [#30](https://github.com/AmintaCCCP/papr/pull/30)–[#32](https://github.com/AmintaCCCP/papr/pull/32)、[#35](https://github.com/AmintaCCCP/papr/pull/35)、[#36](https://github.com/AmintaCCCP/papr/pull/36)、[#38](https://github.com/AmintaCCCP/papr/pull/38)、[#89](https://github.com/AmintaCCCP/papr/pull/89)、[#152](https://github.com/AmintaCCCP/papr/pull/152)、[#166](https://github.com/AmintaCCCP/papr/pull/166) |
| 全局 AI 助手、定时/语音简报、Ollama 路由与月度预算 | [#3](https://github.com/AmintaCCCP/papr/pull/3)、[#15](https://github.com/AmintaCCCP/papr/pull/15)、[#17](https://github.com/AmintaCCCP/papr/pull/17)、[#33](https://github.com/AmintaCCCP/papr/pull/33)、[#154](https://github.com/AmintaCCCP/papr/pull/154)、[#156](https://github.com/AmintaCCCP/papr/pull/156)、[#167](https://github.com/AmintaCCCP/papr/pull/167) |
| 八标签添加源、CSS 选择器抓源、自定义脚本、健康审计与规则引擎 | [#12](https://github.com/AmintaCCCP/papr/pull/12)、[#13](https://github.com/AmintaCCCP/papr/pull/13)、[#68](https://github.com/AmintaCCCP/papr/pull/68)、[#69](https://github.com/AmintaCCCP/papr/pull/69)、[#76](https://github.com/AmintaCCCP/papr/pull/76)、[#78](https://github.com/AmintaCCCP/papr/pull/78)、[#117](https://github.com/AmintaCCCP/papr/pull/117)、[#151](https://github.com/AmintaCCCP/papr/pull/151)、[#153](https://github.com/AmintaCCCP/papr/pull/153)、[#157](https://github.com/AmintaCCCP/papr/pull/157)、[#160](https://github.com/AmintaCCCP/papr/pull/160)、[#166](https://github.com/AmintaCCCP/papr/pull/166) |
| 内置社媒解析器、本地 RSSHub 与免 Key 翻译 | [#2](https://github.com/AmintaCCCP/papr/pull/2)、[#4](https://github.com/AmintaCCCP/papr/pull/4)–[#10](https://github.com/AmintaCCCP/papr/pull/10)、[#14](https://github.com/AmintaCCCP/papr/pull/14)–[#16](https://github.com/AmintaCCCP/papr/pull/16)、[#19](https://github.com/AmintaCCCP/papr/pull/19)、[#121](https://github.com/AmintaCCCP/papr/pull/121) |
| 导出连接器（Notion / SiYuan / AnkiConnect / Eagle 等）与 Webhook | [#1](https://github.com/AmintaCCCP/papr/pull/1)、[#31](https://github.com/AmintaCCCP/papr/pull/31)、[#126](https://github.com/AmintaCCCP/papr/pull/126)、[#164](https://github.com/AmintaCCCP/papr/pull/164)、[#169](https://github.com/AmintaCCCP/papr/pull/169) |
| 离线媒体缓存、全文预取与零服务器 WebDAV / 云文件夹同步 | [#150](https://github.com/AmintaCCCP/papr/pull/150)、[#155](https://github.com/AmintaCCCP/papr/pull/155)、[#166](https://github.com/AmintaCCCP/papr/pull/166) |
| 移动端 Web + PWA 播客与精读对等体验 | [#18](https://github.com/AmintaCCCP/papr/pull/18)、[#20](https://github.com/AmintaCCCP/papr/pull/20)、[#61](https://github.com/AmintaCCCP/papr/pull/61)、[#67](https://github.com/AmintaCCCP/papr/pull/67)、[#115](https://github.com/AmintaCCCP/papr/pull/115)、[#148](https://github.com/AmintaCCCP/papr/pull/148)、[#170](https://github.com/AmintaCCCP/papr/pull/170) |
| 浏览器扩展、命令面板、Folo 导入与无障碍打磨 | [#11](https://github.com/AmintaCCCP/papr/pull/11)、[#25](https://github.com/AmintaCCCP/papr/pull/25)、[#79](https://github.com/AmintaCCCP/papr/pull/79)、[#84](https://github.com/AmintaCCCP/papr/pull/84)、[#86](https://github.com/AmintaCCCP/papr/pull/86)、[#111](https://github.com/AmintaCCCP/papr/pull/111)、[#112](https://github.com/AmintaCCCP/papr/pull/112) |

</details>

## 致谢

本 fork 基于上游 [l0ng-ai/papr](https://github.com/l0ng-ai/papr)（MIT）v0.16.1 构建，感谢上游作者打造的出色底座。

## 许可证

[MIT](LICENSE)
