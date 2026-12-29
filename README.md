<div align="right">

**简体中文** · [English](README.en.md)

</div>

<div align="center">

<img src="docs/logo.svg" alt="Papr" width="88" height="88" />

# Papr

**安静、极速、本地优先的 AI 阅读与播客空间。**

把文章、播客、视频、学术论文与每日简报收进同一座本地书房——无需账号、数据不出本机，用更少的时间读到真正值得的内容。

<p>
  <a href="https://github.com/AmintaCCCP/papr/releases"><strong>立即下载</strong></a> ·
  <a href="#核心体验">核心体验</a> ·
  <a href="#fork-vs-上游">Fork vs 上游</a> ·
  <a href="#快速上手">快速上手</a> ·
  <a href="#文档与指南">使用指南</a>
</p>

<p>
  <img src="https://img.shields.io/badge/数据存储-100%25%20本地优先-2ea44f?style=flat-square&logo=sqlite&logoColor=white" alt="100% 本地优先" />
  <img src="https://img.shields.io/badge/平台-macOS%20%7C%20Windows%20%7C%20Linux-6e40c9?style=flat-square&logo=rust&logoColor=white" alt="全平台支持" />
  <img src="https://img.shields.io/badge/AI-多模型%20%2B%20本地%20Ollama%20%2B%20MCP-0969da?style=flat-square&logo=openai&logoColor=white" alt="多模型 AI 与 MCP" />
  <a href="https://linux.do"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg?style=flat-square&logo=data:image/svg+xml;base64,DQo8c3ZnIHhtbG5zPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyIgd2lkdGg9IjEwMCIgaGVpZ2h0PSIxMDAiPjxwYXRoIGQ9Ik00Ni44Mi0uMDU1aDYuMjVxMjMuOTY5IDIuMDYyIDM4IDIxLjQyNmM1LjI1OCA3LjY3NiA4LjIxNSAxNi4xNTYgOC44NzUgMjUuNDV2Ni4yNXEtMi4wNjQgMjMuOTY4LTIxLjQzIDM4LTExLjUxMiA3Ljg4NS0yNS40NDUgOC44NzRoLTYuMjVxLTIzLjk3LTIuMDY0LTM4LjAwNC0yMS40M1EuOTcxIDY3LjA1Ni0uMDU0IDUzLjE4di02LjQ3M0MxLjM2MiAzMC43ODEgOC41MDMgMTguMTQ4IDIxLjM3IDguODE3IDI5LjA0NyAzLjU2MiAzNy41MjcuNjA0IDQ2LjgyMS0uMDU2IiBzdHlsZT0ic3Ryb2tlOm5vbmU7ZmlsbC1ydWxlOmV2ZW5vZGQ7ZmlsbDojZWNlY2VjO2ZpbGwtb3BhY2l0eToxIi8+PHBhdGggZD0iTTQ3LjI2NiAyLjk1N3EyMi41My0uNjUgMzcuNzc3IDE1LjczOGE0OS43IDQ5LjcgMCAwIDEgNi44NjcgMTAuMTU3cS00MS45NjQuMjIyLTgzLjkzIDAgOS43NS0xOC42MTYgMzAuMDI0LTI0LjM4N2E2MSA2MSAwIDAgMSA5LjI2Mi0xLjUwOCIgc3R5bGU9InN0cm9rZTpub25lO2ZmlsbC1ydWxlOmV2ZW5vZGQ7ZmlsbDojMTkxOTE5O2ZpbGwtb3BhY2l0eToxIi8+PHBhdGggZD0iTTcuOTggNzAuOTI2YzI3Ljk3Ny0uMDM1IDU1Ljk1NCAwIDgzLjkzLjExM1E4My40MjYgODcuNDczIDY2LjEzIDk0LjA4NnEtMTguODEgNi41NDQtMzYuODMyLTEuODk4LTE0LjIwMy03LjA5LTIxLjMxNy0yMS4zMTctMjEuMjYyIiBzdHlsZT0ic3Ryb2tlOm5vbmU7ZmlsbC1ydWxlOmV2ZW5vZGQ7ZmlsbDojZjlhZjAwO2ZpbGwtb3BhY2l0eToxIi8+PC9zdmc+" alt="LINUX DO" /></a>
</p>

<br />

<img src="assets/screenshot/reader-bilingual.webp" alt="Papr 三栏阅读器：双语对照、主题高亮、关注话题与 AI 分诊" width="880" />

</div>

<br />

> [!NOTE]
> **Fork 声明**：本仓库是 [Papr](https://github.com/l0ng-ai/papr) 的个人 fork，基于上游 v0.16.1 构建，定位为 Folo 等付费阅读器高级功能的自托管、独立替代方案。欢迎自由使用、fork 与二次修改。**本 fork 仅供个人维护，不接收外部 Issue 与 PR**——通用 Bug 与功能建议请前往上游仓库 [l0ng-ai/papr](https://github.com/l0ng-ai/papr) 反馈。

---

## 为什么选择 Papr

信息越来越多，但安静阅读的地方越来越少。非常感谢上游 [l0ng-ai/papr](https://github.com/l0ng-ai/papr)（MIT，v0.16.1）打造出如此干净、轻快、本地优先的原生阅读器底座——正因为有了这套出色的基础，本 fork 才能在上游 v0.16.1 停止更新后沿着同一理念持续演进，把一台轻巧的 RSS 阅读器打磨成陪伴日常阅读、听播客与知识沉淀的个人书房：

- **数据始终属于你** —— 所有订阅、文章、划线与笔记保存在本地 SQLite 数据库，无需注册账号，断网也能畅读。
- **跨设备无缝协同** —— 桌面原生客户端、手机扫码即用的局域网 PWA、浏览器订阅扩展与 AI 助手共享同一座本地资料库。
- **AI 为你减负，而不是替你做主** —— 用 AI 完成去重、分诊、每日简报、双语对照与播客转写，但每一条决策都透明可控、随时可撤销。

| 使用入口 | 它能为你做什么 |
| --- | --- |
| **桌面阅读器** | 原生极速体验（macOS / Windows / Linux），支持离线图片缓存、后台全文预取与播客音频离线下载。 |
| **移动端 Web + PWA** | 手机扫码直连桌面本地库，随时双语阅读、划线批注、听播客精读并实时同步播放进度。 |
| **浏览器扩展** | 零权限自动嗅探网页 RSS/Atom/JSON 源与 YouTube/Reddit/Mastodon，一键唤起桌面端订阅或剪藏当前网页至稍后阅读（`papr://clip`）。 |
| **AI 客户端 & CLI** | 通过内置 MCP 服务与 `papr` 命令行，让 Claude、Cursor、Codex 等 AI 工具直接帮你查阅订阅库。 |

**感谢并完整继承自上游（v0.16.1 基线）的开箱即用能力**：订阅源与扁平文件夹（OPML）、基础版 Smart Views 智能视图、自动打标、全文提取、内联 AI 摘要 / 问文章 / digest、音频播放器、FreshRSS / Miniflux / Google Reader 同步、按链接去重、浏览器扩展，以及面向 Agent 的 `papr-cli`。在此坚实基线之上，本 fork 围绕真实日常体验持续扩展了大量能力（含**多级嵌套文件夹与多级 OPML 导入导出**、可组合查询 DSL 智能视图升级、文章 AI 信息卡片与脱敏诊断导出等）——详见下方 [核心体验](#核心体验) 与 [Fork vs 上游](#fork-vs-上游)。

---

## 核心体验

### 1. 沉浸阅读、精选主题、墨水屏与反射式液晶模式

好内容值得被舒适地阅读。Papr 把排版、视觉与正文提取打磨到每一个细节：

- **8 套内置视觉主题与可视化预览** —— 除「暖纸 / 霜白 / 高对比」3 套经典主题外，新增 **5 套精选风格主题**：**素墨工坊**、**浮光玻璃**、**古典刊物**、**森息笔记**与**暗夜书斋**，均支持浅色/深色适配并在设置中提供实时可视化预览面板。
- **独立可选墨水屏与反射式液晶阅读模式** —— 一键叠加 **300 PPI Carta 纸感光学层**（含细腻微底纹质感优化），无需切换主主题即可获得纸质书般的柔和观感，提供 **窗边自然光 / 户外阳光 / 暖光台灯** 三档环境光、**前光亮度与冷暖色温双滑块**及受护栏保护的**图片哑光黑白**模式；同一控制面板还提供**反射式液晶（Reflective LCD）模式**，内置 **`olive-stn`（经典橄榄 STN）/ `silver-fstn`（冷银 FSTN）/ `el-backlit`（EL 蓝绿背光）** 三款面板预设，并与墨水屏模式自动互斥切换。
- **精致排版预设、脚注悬停预览、安全 SVG/公式、灯箱胶片带与高可用双语对照** —— 提供一键排版预设并支持实时调节字号、行高、栏宽与本机系统字体；阅读器内置**脚注悬停预览气泡**与**实时剩余阅读时间估算**；支持桌面与移动端**安全内嵌 SVG 矢量图与 MathJax/KaTeX SVG 公式渲染**（含 ID 命名空间隔离）；一键切换「原文 / 双语 / 译文」，内置 **4 端点免 Key 翻译自动降级链与每端点冷却熔断器**（Google 双镜像、Bing/Edge、DeepL 自动切换，并可接入 DeepSeek 等 LLM）；自带代码高亮、文章目录、阅读进度条与**支持缩略图胶片带与全屏切换的键盘可访问灯箱查看器**。
- **桌面托盘驻留、侧栏快筛与快捷操作** —— 支持桌面端**关闭窗口最小化至系统托盘**（保持后台刷新与快速唤醒）、侧边栏**订阅源实时筛选与文件夹一键折叠/展开**、文章列表**极简扫读模式与滚动/悬停自动标已读**，以及侧边栏**一键复制 Feed URL**，日常刷阅更加顺手。
- **自定义快捷键（WCAG 2.1.4）与自定义 CSS** —— 支持桌面端 24 个动作实时录制、单动作禁用与冲突检测，内置 **WCAG 2.1.4 三档单字符模式**（单键 / 需 Alt / 关闭）；支持编写或导入 `.css` 自定义样式表（256 KiB 上限）与 `?safeCss=1` 安全绕过恢复模式。
- **单源画廊视图与本地阅读统计（含订阅源信噪比双榜）** —— 针对视觉/设计类订阅源可按源切换**画廊卡片视图（Gallery View）**（视图偏好随云同步跨设备保持）；内置 100% 本地化的**阅读统计面板**，除展示阅读总时长、已读篇数、连续阅读天数与高频订阅源排行外，还提供**订阅源信噪比双榜**（**高信噪比精读源**与**高噪低读待清理源**），支持在榜单内**一键暂停、降频至每日刷新或退订降噪**，并可随时一键清空统计记录。
- **更强大的正文提取与 8 站点内置去噪规则** —— 升级原生提取规则，并为**微信公众号、知乎专栏、The Verge、TechCrunch、Cloudflare Blog、BBC、Ars Technica 与 Wired** 共 8 个站点内置专用主文选择器与去噪规则；优雅处理现代流式 SSR 网页、HN / Reddit / GitHub / X 社区讨论帖以及学术公式与脚注；面对复杂 JS 网页时，还可在设置中按需启用本地 **`webxtract` 兜底引擎**。

<table>
  <tr>
    <td width="50%"><img src="assets/screenshot/eink-reading-mode.webp" alt="独立 300 PPI Carta 墨水屏阅读模式（微底纹优化）与环境光/前光控制面板" /></td>
    <td width="50%"><img src="assets/screenshot/reflective-lcd-mode.webp" alt="反射式液晶（Reflective LCD）阅读模式：olive-stn、silver-fstn、el-backlit 三款面板预设及与墨水屏互斥切换控制面板" /></td>
  </tr>
  <tr>
    <td width="50%"><img src="assets/screenshot/curated-themes-preview.webp" alt="5 套精选视觉主题无缝拼接预览：素墨工坊、浮光玻璃、古典刊物、森息笔记与暗夜书斋" /></td>
    <td width="50%"><img src="assets/screenshot/article-gallery.webp" alt="单源画廊视图（Gallery View）：面向视觉与设计类订阅源的卡片网格布局" /></td>
  </tr>
  <tr>
    <td width="50%"><img src="assets/screenshot/reading-analytics.webp" alt="本地阅读统计弹窗：订阅源信噪比双榜（高信噪比与高噪低读待清理源）及一键暂停/降频/退订降噪控件" /></td>
    <td width="50%"><img src="assets/screenshot/custom-shortcuts-css.webp" alt="桌面端自定义键盘快捷键（WCAG 2.1.4 三档单字符模式）与设置界面" /></td>
  </tr>
</table>

---

### 2. 听播客、看视频与自然语音朗读

不止于文字——把播客、YouTube 视频与长文朗读融进同一个边听边学的空间：

- **播客发现、章节、听读一体与精细播放控制** —— 支持搜索 Apple Podcasts，或粘贴 Apple Podcasts、小宇宙、喜马拉雅链接；支持结构化 RSS 章节点击跳转、单集音频离线下载缓存、时间轴文稿同步、一键双语字幕，以及 AI 生成的 **单集导览（Episode Guide）** 与 **深度精读（Deep Read）**；底部持久化播放器提供**音量滑块与静音状态持久化**，以及 **`0.5×–2.5×`（`0.05` 步进）精细调速弹出面板**。
- **内置端侧 TinyASR 与云端语音转文字（ASR）** —— 优先读取节目自带字幕；没有官方文稿时，支持**进程内轻量端侧引擎 `TinyASR`**（零外部二进制，8 个按需语言包与 Silero VAD，音频不出本机）或 `Qwen3-ASR` 本地离线转写，也可按需切换豆包、硅基流动、Groq、OpenAI 等云端转写服务。
- **零遥测本地神经 TTS（NeuTTS Mini 1）与双云端语音朗读** —— 除免费的浏览器语音朗读外，新增**零遥测全离线 `NeuTTS Mini 1` 本地神经语音合成**（24 kHz WAV、9 种语言 **22 款预设音色**、`SHA256SUMS` 校验与按需侧车下载，支持文章朗读与简报音频导出）；云端朗读显式拆分 **OpenAI 兼容接口** 与 **Fish Audio** 独立配置槽位（含独立凭证与模型/音色列表拉取），配合 `Auto`（云端 → 本地 NeuTTS → 系统语音）自动降级链，通勤或护眼时随时「听」完长文。
- **YouTube 边看边读、平台认证 UI 与多客户端字幕提取** —— 通过 **InnerTube 多客户端字幕提取、PO-Token 过滤、原声音轨优先选择、HLS-VTT 有界重试**及可选的登录态 **`SAPISIDHASH`** 抓取，稳定提取视频字幕并纳入全文搜索与 AI 总结；设置页与阅读器内置 **YouTube 平台认证 UI**，支持一键登录、状态核验与重认证引导；阅读器内直接展开可点击跳转的内联文稿栏，向下滚动时自动切换为停靠迷你播放器。

<table>
  <tr>
    <td width="50%"><img src="assets/screenshot/podcast-study.webp" alt="播客边听边读工作台与持久化播放器：章节、音量滑块、静音按钮与 0.5×–2.5×（0.05 步进）精细调速弹出面板" /></td>
    <td width="50%"><img src="assets/screenshot/local-asr-tts-settings.webp" alt="本地神经语音（NeuTTS Mini 1）与语音引擎设置面板：零遥测离线侧车、22 款多语言预设音色与按需资源管理" /></td>
  </tr>
</table>

---

### 3. AI 智能分诊、每日简报与去重合并

让 AI 帮你过滤噪音、合并重复报道，把精力留给真正有价值的深度内容：

- **防 FOMO 无损 AI 分诊与抽屉多维筛选** —— 支持 **四层自定义分诊标准**（底座规则 → 可编辑的全局读者画像 → 文件夹覆盖 → 单源覆盖）与 **低分边界自适应复核**，减少批量打分漂移；低相关文章只会被温柔折叠进「低相关待审」抽屉（内置**分档、订阅源与关键词三向交叉筛选与实时分面计数**），**绝不自动删除或标已读**，随时可一键救回；配合多选批量分诊栏、方向性标已读与撤销提示，清理未读轻松无压力。
- **AI 每日简报、6 平台原生 IM 推送与语音简报** —— 一键生成 24 小时 / 3 天 / 7 天分专题简报，引用直达原文并支持追问；简报引擎内置 **4 种领域处理配置**（自动 / 新闻 / 技术深读 / 财经）、**无损均衡配额**（单源 3 / 单目录 8 / 总精选 24 + 零丢弃溢出层）、**本地 BM25 历史简报检索**与 **45%/30%/25% 头中尾长文采样**；简报历史视图支持按全部/定时/手动筛选、**带 YAML Frontmatter 的 Markdown 复制/导出**及**引用文章一键批量标已读**；可配置按日/按周的本地定时计划（含漏日补跑、**6 平台原生 IM 推送渠道：Telegram、飞书、钉钉、Discord、Slack、Bark**，支持飞书/钉钉 HMAC-SHA256 加签与单渠道即时测试，以及自定义 Webhook 与 **RFC 2046 `multipart/alternative` HTML 富文本邮件外发**），或将简报合成为**语音播报（WAV）**边走边听。
- **AI 去重合并与摘要管理** —— 自动发现并无损合并多篇重复报道（支持跨语言聚类与 429 自适应限流熔断），原文自动标已读且支持随时撤销；内置摘要**手动删除、批量清理与可选自动保留策略**（已收藏、稍后阅读和含高亮的摘要始终安全保留）。
- **关注话题、屏蔽标签、零 LLM 本地新兴趋势与可沉淀全局助手** —— 无需 LLM 即可本地自动归类关注话题（支持**屏蔽标签静音过滤**）并生成 14 / 30 天脉络时间线，并新增**零 LLM 本地 14 天跨源聚类新兴趋势发现**（支持一键晋升为关注话题）；命令面板（`Mod+K`）支持 **6 类跨库知识检索**（全部 / 文章 / 划线 / 话题 / 标签 / 简报）；支持中英文混合语义搜索；右侧常驻全局 AI 助手支持跨库检索问答、**会话归档**、**自定义快捷提示词与 `/` 斜杠指令菜单**、**`<think>` 推理过程折叠卡片**，以及**单条问答存为高亮**与**整段对话多选合并导出至 Obsidian**；全面兼容本地 **Ollama** 模型并提供月度用量预算护栏。

<p align="center">
  <img src="assets/screenshot/lightbox-filmstrip-chat-slash.webp" alt="全局 AI 助手自定义快捷提示词与 / 斜杠指令菜单" width="840" />
</p>

<p align="center">
  <img src="assets/screenshot/smart-views-trends.webp" alt="侧边栏固定智能视图实时计数、11 操作符查询 DSL 与零 LLM 本地新兴趋势发现面板" width="840" />
</p>

<table>
  <tr>
    <td width="50%"><img src="assets/screenshot/ai-briefing.webp" alt="AI 每日简报：历史筛选、YAML Frontmatter Markdown 导出、批量已读与语音播报" /></td>
    <td width="50%"><img src="assets/screenshot/briefing-schedules.webp" alt="定时 AI 简报弹窗：每日/每周计划、漏日补跑与 Webhook / 邮件外发" /></td>
  </tr>
  <tr>
    <td width="50%"><img src="assets/screenshot/bulk-triage.webp" alt="文章列表批量分诊工具栏" /></td>
    <td width="50%"><img src="assets/screenshot/ai-merge.webp" alt="AI 去重：相似文章无损合并" /></td>
  </tr>
  <tr>
    <td width="50%"><img src="assets/screenshot/copilot.webp" alt="全局 AI 助手侧栏：<think> 推理折叠卡片、单条问答存为高亮与多选合并导出 Obsidian 操作栏" /></td>
    <td width="50%"><img src="assets/screenshot/summary-timeline.webp" alt="时间线批量总结" /></td>
  </tr>
</table>

<p align="center">
  <img src="assets/screenshot/briefing-im-channels.webp" alt="6 平台原生 IM 简报推送渠道配置面板：Telegram、飞书、钉钉、Discord、Slack、Bark（含 HMAC-SHA256 加签与即时测试）" width="840" />
</p>

---

### 4. 划线复习、金句海报与知识库导出

读过的好句子不该沉睡在历史记录里，让每一次阅读都真正沉淀为你的个人知识资产：

- **本地 Obsidian Vault Wiki 编译与人工审批工作流** —— 直接从高亮库一键将选中的划线与批注编译为结构化本地 Markdown Wiki 页面；内置**程序化逐字引文校验（防 AI 幻觉）**、`.drafts/` 中断恢复、合并 Diff 预览、`.drafts/.backups/` 覆盖前自动备份与原子落盘，并自动重建 `index.md` 与 `meta/sources.json`。
- **高亮库与 FSRS 间隔复习** —— 独立的高亮库视图支持按文章与颜色筛选、一键跳回原文位置；内置科学记忆曲线 **FSRS 间隔复习**、**随机漫步（Random Walk）**与简报高亮回顾，帮你真正记住读过的洞见。
- **文章 AI 信息卡片与离线二维码工坊** —— 在阅读器工具栏一键生成 **Teenage Engineering 纸质仪器风格**的结构化 AI 信息卡片（3 栏判断、4 项关键指标、2–6 项规格、核心主张与结语），内置零外部依赖 **ISO/IEC 18004 离线二维码引擎**；支持实时编辑所有文案、切换 **`1:1`（`2400×2400`）/ `3:4`（`2400×3200`）/ `5:2`（`3000×1200`）** `@2x` 高清画幅，并一键复制/保存 **PNG** 或导出自包含的**独立离线 HTML**。
- **离线金句海报工坊与文档导出** —— 无需联网即可本地生成精致金句海报（多款排版风格、3:4 / 1:1 / 16:9 画幅、可选附带批注，一键复制或保存 PNG）；同时支持文章 **A4 PDF / Markdown 导出**与正文图片一键复制/保存。
- **11 项内置导出连接器** —— 一键将文章或高亮同步至 **Notion、思源笔记（SiYuan）、Obsidian、AnkiConnect、Eagle**（支持文章配图悬停一键存图）、**Readwise Reader、Cubox、Instapaper、Outline、Readeck、Zotero**，亦支持自定义 Webhook 与 URL Scheme。

<p align="center">
  <img src="assets/screenshot/vault-wiki.webp" alt="本地 Obsidian Vault Wiki 编译与人工审批弹窗：逐字引文校验、合并 Diff 预览与草稿恢复" width="840" />
</p>

<p align="center">
  <img src="assets/screenshot/article-info-card.webp" alt="文章 AI 信息卡片弹窗：Teenage Engineering 纸质仪器风格预览、离线二维码与 @2x PNG / 独立 HTML 导出" width="840" />
</p>

<table>
  <tr>
    <td width="50%"><img src="assets/screenshot/fsrs-highlights.webp" alt="高亮库与 FSRS 间隔复习" /></td>
    <td width="50%"><img src="assets/screenshot/quote-poster.webp" alt="离线金句海报工坊" /></td>
  </tr>
</table>

<p align="center">
  <img src="assets/screenshot/integration.webp" alt="11 项内置导出连接器与自定义 Webhook" width="760" />
</p>

---

### 5. 多端同步、离线阅读与移动端 PWA

无论在书桌前、通勤路上还是无网航班中，你的阅读进度始终连贯：

- **零服务器多端增量同步** —— 通过 **WebDAV** 或 **本地云盘同步文件夹**（自动识别 iCloud Drive、Dropbox、OneDrive、Syncthing）在多台设备间同步订阅、已读状态、星标、划线与规则——仅同步轻量元数据，正文与凭证绝不上传。同时也支持 FreshRSS、Miniflux 与 Google Reader API。
- **离线媒体缓存与全文预取** —— 自动在本地磁盘缓存配图并后台预取全文，支持自定义空间上限与保留天数，断网环境同样流畅。
- **局域网移动端 Web + PWA、滑动分诊与跨端无障碍** —— 桌面端一键开启服务，手机扫码即可直连本地数据库，在手机上畅享双语阅读、划线批注、播客精读、跨端播放进度同步与 AI 简报；文章列表支持**右滑标已读、左滑展开星标/稍后阅读操作区与下拉刷新**（附完整无障碍点击降级）；移动端 PWA 与浏览器扩展同步完成无障碍加固（语义状态播报、BCP 47 语言同步与键盘导航）。

<table>
  <tr>
    <td width="72%"><img src="assets/screenshot/cloud-sync.webp" alt="零服务器 WebDAV 与云文件夹增量同步及移动端服务设置" /></td>
    <td width="28%"><img src="assets/screenshot/mobile-pwa.webp" alt="移动端 Web 阅读器与 PWA：文章列表左右滑动分诊操作条与下拉刷新" /></td>
  </tr>
</table>

---

### 6. 万物皆可订阅、规则自动化与 AI 生态接入

从传统博客到社交媒体、论文预印本与自定义脚本，用一套工具收拢你关心的所有信息源：

- **多级嵌套文件夹、可视化选择性 OPML 与 11 操作符智能视图查询 DSL** —— 突破扁平目录限制，支持**任意层级嵌套文件夹**、跨层级拖拽归类、云同步层级路径键与**统一选择性 OPML 导入预览与导出勾选树**（支持搜索筛选、已订阅去重标识与按目录勾选）；智能视图支持 `state:` / `tag:` / `feed:` / `folder:`（递归涵盖子文件夹）/ `has:`（6 种状态）/ `saved:` / `triage:` / `score:` / `type:` / `author:` / `site:`(`domain:`) **11 种可组合操作符**与 `-` 取反语法，固定至侧边栏实时展示计数；内置 **10 套英 / 中 / 日精选订阅包**一键幂等订阅，零配置快速开启阅读。
- **更聪明的网址识别、十标签添加源、单源高级 HTTP 抓取与本地动态 Feed 导出** —— 直接粘贴链接即可订阅：内置 **Bluesky、GitHub、ArXiv、Bilibili**、YouTube、Reddit、Mastodon、X（含长文）、**小红书**（基于受管 Bun + Patchright 浏览器运行时、**应用内防风控登录窗与顶部熔断提示条**及有界解析护栏）、快手与各大播客平台的智能识别；**十标签添加源**涵盖订阅源、发现、RSSHub、**IMAP Newsletter**（支持 `cid:` 内联图白名单还原、追踪像素剥离与网页版/退订链接识别）、导入、CSS 选择器抓源、沙盒化自定义脚本、播客、**本地文档导入（MD / TXT / EPUB / PDF，支持「立即阅读」）**与**一键网页剪藏（`papr://clip`）**；支持**单源高级 HTTP 抓取选项**（忽略 HTTP 缓存、自定义请求头、代理、User-Agent 与 Cookie），并支持将**关注话题、标签与星标内容**以标准 **RSS 2.0 / JSON Feed 1.1**（`/feeds/{topic,tag,starred}.{xml,json}`，含弱 ETag / `304` 与一键复制气泡）向外输出；同时内置本地 **RSSHub 引擎**（收录 4,000 条路由）与 Folo 分享列表导入。
- **自适应刷新错峰调度、分类诊断健康审计与诊断日志脱敏导出** —— 后台定时刷新内置**自适应刷新间隔（5 分钟–24 小时）与确定性 300 秒错峰调度**（含 24 小时沉睡衰减），大幅降低无效轮询；升级版**订阅源健康审计**自动按 **6 类故障原因**（404/410 失效、429/403 限流、超时/网络、解析错误等）分组筛选并给出可读排障建议与原始错误展开；支持**诊断日志严格 `[REDACTED]` 脱敏**，可在设置页与订阅源健康弹窗中一键导出 **JSON / TXT** 排障报告；通过 **When / Then 规则引擎**实现自动打标、自动翻译/摘要、桌面通知、Webhook 触发以及带撤销保护的**限时屏蔽**。
- **一键接入 AI 客户端（MCP）与命令行** —— 在「设置 → 集成 → AI 客户端（MCP）」中一键配置 **Claude Desktop、Cursor、Windsurf、Claude Code、Codex、OpenCode**（支持 `stdio` 与本地 Streamable HTTP，默认只读安全），也可搭配极省 Token 的 `papr` CLI 与按需加载的 `papr-rss` Agent Skill 使用。

<table>
  <tr>
    <td width="50%"><img src="assets/screenshot/nested-folders-sidebar.webp" alt="侧边栏多级嵌套文件夹展开与订阅源层级分类视图" /></td>
    <td width="50%"><img src="assets/screenshot/platform-auth-banner.webp" alt="小红书风控熔断提示条与设置页 YouTube / 小红书平台认证界面" /></td>
  </tr>
</table>

<p align="center">
  <img src="assets/screenshot/diagnostics-export.webp" alt="设置页高级分区中的诊断日志概览与严格脱敏一键 JSON / TXT 导出界面" width="840" />
</p>

<p align="center">
  <img src="assets/screenshot/starter-packs.webp" alt="10 套多语言精选订阅包一键订阅界面" width="840" />
</p>

<p align="center">
  <img src="assets/screenshot/mcp-clients.webp" alt="AI Clients (MCP) 一键配置与本地 Streamable HTTP 服务" width="840" />
</p>

<table>
  <tr>
    <td width="50%"><img src="assets/screenshot/feed-health.webp" alt="升级版订阅源健康审计：6 类故障分组筛选、可读排障建议、原始错误展开与诊断导出" /></td>
    <td width="50%"><img src="assets/screenshot/opml-selective-tree.webp" alt="统一选择性 OPML 导入预览与勾选树弹窗：支持搜索筛选、已订阅标识与按目录勾选" /></td>
  </tr>
  <tr>
    <td width="50%"><img src="assets/screenshot/dynamic-feed-export.webp" alt="本地动态 Feed 导出气泡：将关注话题一键输出为 RSS 2.0 / JSON Feed 1.1（支持本机/局域网地址与 Token 开关）" /></td>
    <td width="50%"><img src="assets/screenshot/custom-script.webp" alt="十标签添加源（含本地文档与网页剪藏）：支持自定义脚本抓源与实时预览" /></td>
  </tr>
</table>

---

## Fork vs 上游

上游 [l0ng-ai/papr](https://github.com/l0ng-ai/papr)（v0.16.1，MIT）打下了干净、极速、本地优先的极佳底座，我们对上游作者的开源贡献心怀感激。**在感谢上游出色底座的同时，上游已在 v0.16.1 后停止更新；如果你希望获得以下更完整、持续演进的日常体验，这个 fork 可能更适合你：**

- **更护眼、更精致的阅读、画廊视图、自定义交互与无障碍体验** —— 在上游基础主题与提取之上，新增 **5 套精选风格主题**、独立可选的 **300 PPI 墨水屏阅读模式**（微底纹质感优化，不改主主题，支持三档环境光、前光双滑块与哑光黑白联动）与互斥切换的**反射式液晶（Reflective LCD）模式**（`olive-stn` / `silver-fstn` / `el-backlit` 三款面板预设）、单源**画廊卡片视图**与**本地阅读统计面板**（含**高信噪比与高噪待清理订阅源双榜及一键降噪**）、安全内嵌 **SVG 矢量图与 MathJax/KaTeX SVG 公式渲染**、一键**双语对照**（含 4 端点免 Key 翻译自动降级链与冷却熔断器）、**本机系统字体选择器**、**灯箱缩略图胶片带与全屏切换**、**桌面关闭最小化托盘 / 极简扫读与滚动悬停自动标已读 / 一键复制 Feed URL**、**自定义快捷键（WCAG 2.1.4 三档模式）与自定义 CSS 安全模式**、桌面/移动/扩展全链路无障碍加固，以及大幅升级的原生正文提取（内置**微信公众号、知乎专栏、The Verge、TechCrunch、Cloudflare Blog、BBC、Ars Technica、Wired 8 站点抓取去噪规则**）与可选本地 `webxtract` 兜底引擎。
- **更懂你且防 FOMO 的 AI 情报工作流** —— 从上游基础摘要与问答跃升为**四层可定制 AI 分诊**（含可编辑读者画像与低分自适应复核）、带撤销保护的**批量分诊**、**定时与语音 AI 简报**（含 4 种领域配置、无损均衡配额、本地 BM25 历史检索、头中尾长文采样、层级文件夹范围、历史筛选与 Frontmatter 导出、批量已读、漏日补跑、**6 平台原生 IM 推送渠道 Telegram / 飞书 / 钉钉 / Discord / Slack / Bark 含 HMAC-SHA256 签名与测试**，以及 Webhook / HTML 富文本邮件投递）、**零 LLM 本地新兴趋势发现**、跨语言 **AI 去重合并与摘要清理/自动保留策略**、命令面板 **6 类跨库知识检索**、支持**自定义快捷提示词、`/` 斜杠指令菜单、`<think>` 推理折叠卡片、单条存高亮与整段对话合并导出至 Obsidian** 的全局 AI 助手，以及**混合语义搜索**。
- **完整的播客精读、本地离线 ASR/TTS、视频字幕与自然语音朗读** —— 从上游基础音频播放扩展为**播客发现、结构化章节、离线下载缓存、进程内 `TinyASR` / `Qwen3-ASR` 本地与云端 ASR 转写、双语精读工作台**，以及**音量/静音持久化与 `0.5×–2.5×`（`0.05` 步进）精细调速弹出面板**；新增**零遥测本地神经 TTS（`NeuTTS Mini 1`，24 kHz WAV / 22 音色）**与显式拆分的 **OpenAI 兼容 / Fish Audio** 双云端朗读，以及 **YouTube InnerTube 多客户端字幕提取（含 PO-Token 过滤、原声选轨、HLS-VTT 重试、`SAPISIDHASH` 登录态抓取与设置/阅读器平台认证 UI）、内联文稿栏与停靠迷你播放器**。
- **让读过的好内容真正沉淀为知识资产** —— 新增**本地 Obsidian Vault Wiki 编译与人工审批工作流**（逐字引文校验、Diff 预览、覆盖前备份与原子落盘）、高亮库与 **FSRS 间隔复习**、**文章 AI 信息卡片工坊**（Teenage Engineering 纸质仪器风格、离线二维码、实时编辑与 `@2x` PNG / 独立离线 HTML 导出）、**离线金句海报工坊**、PDF / Markdown 导出，以及 **11 项内置导出连接器**（Notion、思源笔记、AnkiConnect、Obsidian、Eagle 等），告别「读完即忘」。
- **零服务器多端同步与随时随地离线畅读** —— 新增**零服务器 WebDAV / 云盘文件夹增量同步**（自动识别 iCloud / Dropbox / OneDrive / Syncthing，支持嵌套文件夹路径键、单源 `view_mode` 同步与本地文档/剪藏隔离）、**离线媒体缓存与全文预取**，以及手机扫码即用且支持**滑动分诊与下拉刷新**的**局域网 Mobile Web + PWA**。
- **多级嵌套分类、本地库、自适应调度、诊断脱敏与长期省心维护** —— 在上游扁平目录与基础智能视图之上升级**多级嵌套文件夹与多级 OPML 导入导出**、**11 操作符可组合查询 DSL 与侧边栏固定计数**、新增 **10 套英/中/日精选订阅包**一键订阅、**十标签添加源**（含**本地文档 MD/TXT/EPUB/PDF 导入**、**`papr://clip` 网页剪藏**与 **IMAP Newsletter 安全净化**）、**Bluesky / GitHub / ArXiv / Bilibili** 智能网址识别、**小红书 Bun + Patchright 运行时、应用内防风控登录与顶部熔断提示条**、可视化 **CSS 选择器抓源**与**沙盒化自定义脚本**、内置**本地 RSSHub 引擎**、**自适应刷新间隔与确定性错峰调度**、**严格 `[REDACTED]` 脱敏诊断日志与一键 JSON/TXT 导出**，以及**订阅源健康审计**与自动化规则引擎。
- **开箱即用的现代 AI 生态接入** —— 在上游 `papr-cli` 之外，内置 **MCP 服务器**（同时支持 `stdio` 与本地 Streamable HTTP）及设置内**一键配置 AI 客户端**（Claude Desktop、Cursor、Windsurf、Claude Code、Codex、OpenCode）。

下表按能力维度直观对比上游 v0.16.1 与本 fork 的差异：

| 能力 | 上游 l0ng-ai/papr | 本 fork |
| --- | --- | --- |
| 桌面阅读器、自动打标、全文提取、同步、CLI、浏览器扩展 | ✅ | ✅ 完整继承并持续打磨（含关闭最小化托盘、极简扫读自动标已读、一键复制 Feed URL 与跨端无障碍加固） |
| 文件夹分类与 OPML、智能视图（Smart Views）与精选订阅包 | ⚠️ 仅扁平文件夹与基础智能视图 | ✅ 多级嵌套文件夹、统一选择性 OPML 导入预览/导出勾选树、11 操作符可组合查询 DSL（递归 `folder:`）、命令面板 6 类跨库知识检索与 10 套多语言精选订阅包 |
| 阅读视觉、主题、画廊视图、阅读统计、灯箱胶片带、自定义快捷键/CSS 与正文提取（5 套精选主题、排版预设、脚注悬停预览与剩余阅读时间、独立墨水屏与微底纹优化、反射式液晶 `olive-stn`/`silver-fstn`/`el-backlit` 三款面板预设、单源画廊、本地阅读统计与订阅源信噪比双榜一键降噪、安全 SVG/公式、4 端点免 Key 翻译降级、灯箱胶片带与全屏、WCAG 2.1.4 快捷键、自定义 CSS、8 站点内置去噪提取 + `webxtract`） | ⚠️ 仅基础主题与提取 | ✅ 全面升级 |
| 播客发现、结构化章节、离线下载缓存、双语字幕、精读工作台、进程内 `TinyASR` / `Qwen3-ASR` 本地与云端 ASR、音量/静音持久化与 `0.5×–2.5×` 精细调速、零遥测本地 `NeuTTS Mini 1` 神经语音与 OpenAI 兼容 / Fish Audio 云端朗读 | ⚠️ 仅基础音频播放 | ✅ 完整听读与离线/云端语音体验 |
| YouTube InnerTube 多客户端字幕提取（PO-Token 过滤 / 原声选轨 / `SAPISIDHASH` 登录态 / 平台认证 UI）、内联文稿栏与停靠迷你播放器 | ❌ | ✅ 内置支持 |
| 本地 Vault Wiki 编译审批、高亮库、FSRS 间隔复习、文章 AI 信息卡片（TE 风格 + 离线二维码 + PNG/HTML）、离线金句海报工坊、PDF / Markdown 导出与图片一键保存 | ❌ | ✅ 内置支持 |
| AI 去重合并（语义级 + 跨语言预聚类 + 429 限流熔断 + 摘要删除/批量清理/自动保留策略） | ❌（仅按链接去重） | ✅ 智能合并与摘要管理 |
| 关注话题、零 LLM 本地新兴趋势发现、四层标准无损 AI 分诊（含低分自适应复核）与批量分诊工具栏 | ❌ | ✅ 内置支持 |
| 混合语义搜索（CJK trigram FTS5 + ONNX / Ollama RRF） | ⚠️ 仅基础 FTS | ✅ 混合语义检索 |
| AI 每日/定时/语音简报（4 领域配置 / 无损配额 / BM25 历史检索 / 头中尾采样 / 历史筛选与 Frontmatter 导出 / 漏日补跑 / 6 平台原生 IM 推送渠道含 HMAC-SHA256 加签测试、Webhook 与 HTML 邮件投递）、全局助手（`/` 斜杠快捷提示词 / `<think>` 推理折叠 / 单条存高亮 / 整段导出 Obsidian）、Ollama 与预算护栏 | ⚠️ 仅基础摘要/问答 | ✅ 全面增强 |
| 十标签添加源（含本地文档 MD/TXT/EPUB/PDF、网页剪藏 `papr://clip` 与 Newsletter 安全净化）、单源高级 HTTP 抓取选项、本地动态 RSS 2.0 / JSON Feed 1.1 导出、Bluesky / GitHub / ArXiv / Bilibili 智能网址识别、CSS 选择器抓源、自定义脚本、自适应错峰刷新、6 类故障诊断健康审计、脱敏诊断一键导出与规则引擎 | ❌ | ✅ 内置支持 |
| X / 小红书（Bun + Patchright 运行时、应用内防风控登录、熔断提示条与有界解析护栏）/ 快手内置解析器、本地 RSSHub 引擎与路由市场 | ❌ | ✅ 内置支持 |
| 11 项内置导出连接器（Notion / SiYuan / AnkiConnect / Obsidian / Eagle 等）与自定义 Webhook | ❌ | ✅ 内置支持 |
| 离线媒体缓存、后台全文预取与零服务器 WebDAV / 云文件夹增量同步 | ❌ | ✅ 内置支持 |
| 局域网移动端 Web + PWA（双语对照、高亮批注、滑动分诊与下拉刷新、播客精读同步、AI 简报/去重） | ❌ | ✅ 内置支持 |
| AI 客户端一键接入与内置 MCP 服务器（`stdio` + Streamable HTTP） | ❌ | ✅ 内置支持 |

---

## 快速上手

### 1. 下载安装

前往 **[Releases](https://github.com/AmintaCCCP/papr/releases)** 页面下载对应平台的安装包：

| 平台 | 安装包 | 说明 |
| --- | --- | --- |
| **macOS** | `.dmg` | 拖入 Applications 即可使用 |
| **Windows** | `.msi` | 双击向导完成安装 |
| **Linux** | `.AppImage` / `.deb` | 赋予执行权限或使用包管理器安装 |

> 桌面端内置自动更新——安装一次，后续新版本会自动提醒升级。CLI 工具（`papr`）的预编译压缩包同样在 Releases 页面提供。

<details>
<summary>可选：校验安装包完整性（SHA256 与构建溯源）</summary>

每次发布均附带 `SHA256SUMS.txt` 与 GitHub SLSA 构建溯源证明：

```sh
# macOS
shasum -a 256 -c SHA256SUMS.txt --ignore-missing

# Linux
sha256sum -c SHA256SUMS.txt --ignore-missing

# 使用 GitHub CLI 校验构建溯源
gh attestation verify <downloaded-file> --repo AmintaCCCP/papr
```

</details>

### 2. 开始你的第一次阅读

1. **导入或添加订阅** —— 直接一键订阅内置的 **10 套多语言精选订阅包**，或点击「添加源」导入现有 OPML、粘贴任意博客、YouTube、Bilibili、GitHub、ArXiv、Bluesky、小红书或播客链接。
2. **调出最舒服的阅读界面** —— 在外观设置中挑选你喜欢的主题预设，或点击阅读器工具栏体验**墨水屏模式**、**反射式液晶模式**（`olive-stn` / `silver-fstn` / `el-backlit`）与双语对照。
3. **按需开启进阶能力** —— 配置云端 AI Key 或本地 Ollama 体验每日简报与无损分诊；在设置中开启 WebDAV / 云盘同步或手机局域网 PWA。

---

## 文档与指南

想深入了解某项功能或进阶配置？可以查阅以下专项文档：

- **日常使用指南**
  - [本地 Obsidian Vault Wiki 编译与人工审批指南](docs/guides/vault-wiki.md)
  - [本地阅读统计、本地文档库、网页剪藏与画廊视图指南](docs/guides/reading-analytics-and-local-library.md)
  - [局域网移动 PWA、离线媒体播放与手势分诊指南](docs/guides/mobile-pwa.md)
  - [文章 AI 信息卡片、TE 渲染与离线二维码指南](docs/guides/article-info-card.md)
  - [诊断日志采集、严格脱敏与一键导出指南](docs/guides/diagnostics-and-logging.md)
  - [智能视图查询 DSL、零 LLM 本地新兴趋势与精选订阅包指南](docs/guides/smart-views-and-trends.md)
  - [自定义快捷键（WCAG 2.1.4）、自定义 CSS 安全模式与免费翻译降级链指南](docs/guides/shortcuts-and-translation.md)
  - [四层 AI 分诊标准、自适应复投与去重摘要保留指南](docs/guides/triage-and-dedup.md)
  - [五阶段原生正文提取、`webxtract` 兜底与多源 URL 归一化指南](docs/guides/extraction-and-sources.md)
  - [精选视觉主题与 300 PPI 墨水屏阅读模式指南](docs/guides/themes-and-eink.md)
  - [AI 简报定时补跑、外发投递与语音简报指南](docs/guides/briefing-and-audio.md)
  - [端侧离线语音：TinyASR 播客转写与 NeuTTS Mini 1 本地神经朗读指南](docs/guides/local-asr-and-tts.md)
  - [无服务器 WebDAV / 云文件夹增量同步指南](docs/guides/cloud-sync.md)
  - [FSRS 划线间隔复习、Notion / 思源 / Anki 导出指南](docs/guides/highlights-and-export.md)
  - [自定义脚本订阅源编写指南](docs/guides/custom-script-feeds.md)
- **扩展与 AI 生态**
  - [浏览器扩展（Feed Finder）安装与说明](extension/README.md)
  - [`papr` CLI 与 MCP 服务器完整参考](docs/cli.md)
  - [`papr-rss` Agent Skill 定义](skills/papr-rss/SKILL.md)
- **技术架构**
  - [系统架构、核心模块与数据流文档](docs/architecture.md)

---

## 开发者与源码构建

<details>
<summary>展开查看从源码构建、测试命令与 Agent Skill 一键安装</summary>

前置依赖：Node.js 22+、pnpm 9+ 与 Rust 工具链（标准 Tauri v2 环境）。

```sh
# 安装前端依赖
pnpm install

# 本地开发与桌面打包
pnpm tauri dev
pnpm tauri build

# 编译独立的 papr CLI / MCP 二进制
cargo build --release -p papr-cli
```

代码检查与测试（与 CI 对齐）：

```sh
# 脚本检查与测试
python3 scripts/check-workflow-pinning.py
python3 -m unittest discover -s scripts -p 'test_*.py' -v

# 前端检查与测试
pnpm check && pnpm check:tokens && pnpm check:a11y-labels && pnpm build && pnpm test

# Rust 检查与测试
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

为 Claude Code / Codex 等 Agent 一键安装 `papr-rss` Skill：

```sh
npx skills add https://github.com/AmintaCCCP/papr/tree/main/skills/papr-rss
```

完整的目录结构、Rust crate 划分与数据流设计请参阅 [docs/architecture.md](docs/architecture.md)。

</details>

---

## 致谢

本 fork 基于上游 [l0ng-ai/papr](https://github.com/l0ng-ai/papr)（MIT）v0.16.1 构建，衷心感谢上游作者打造出如此干净、极速、本地优先的出色底座，让后续所有的阅读、播客、AI 与多端扩展都得以在这片坚实土壤上自然生长。

## 许可证

[MIT](LICENSE)
