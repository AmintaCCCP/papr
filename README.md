[简体中文](README.md) | [English](README.en.md)

<div align="center">

<img src="docs/logo.svg" alt="Papr" width="96" height="96" />

# Papr

**本地优先的 RSS 阅读器,为 AI 时代的阅读而生。**

上游 [l0ng-ai/papr](https://github.com/l0ng-ai/papr) 在 v0.16.1 后停止更新;**本 fork 在同一基线上持续活跃增强**——AI 智能去重合并、每日简报、全局 AI 助手、规则引擎、社媒解析器、本地 RSSHub、免 Key 翻译、移动端 PWA、一键导出。

<p>
  <img src="https://img.shields.io/badge/数据存储-100%25%20本地优先-success?style=flat&logo=database&logoColor=white" alt="100% 本地优先" />
  <img src="https://img.shields.io/badge/AI-支持多模型-blue?style=flat&logo=openai&logoColor=white" alt="AI 多模型支持" />
  <img src="https://img.shields.io/badge/平台-macOS%20%7C%20Windows%20%7C%20Linux-purple?style=flat&logo=rust&logoColor=white" alt="全平台支持" />
  <a href="https://linux.do"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg?logo=data:image/svg%2bxml;base64,DQo8c3ZnIHhtbG5zPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyIgd2lkdGg9IjEwMCIgaGVpZ2h0PSIxMDAiPjxwYXRoIGQ9Ik00Ni44Mi0uMDU1aDYuMjVxMjMuOTY5IDIuMDYyIDM4IDIxLjQyNmM1LjI1OCA3LjY3NiA4LjIxNSAxNi4xNTYgOC44NzUgMjUuNDV2Ni4yNXEtMi4wNjQgMjMuOTY4LTIxLjQzIDM4LTExLjUxMiA3Ljg4NS0yNS40NDUgOC44NzRoLTYuMjVxLTIzLjk3LTIuMDY0LTM4LjAwNC0yMS40M1EuOTcxIDY3LjA1Ni0uMDU0IDUzLjE4di02LjQ3M0MxLjM2MiAzMC43ODEgOC41MDMgMTguMTQ4IDIxLjM3IDguODE3IDI5LjA0NyAzLjU2MiAzNy41MjcuNjA0IDQ2LjgyMS0uMDU2IiBzdHlsZT0ic3Ryb2tlOm5vbmU7ZmlsbC1ydWxlOmV2ZW5vZGQ7ZmlsbDojZWNlY2VjO2ZpbGwtb3BhY2l0eToxIi8+PHBhdGggZD0iTTQ3LjI2NiAyLjk1N3EyMi41My0uNjUgMzcuNzc3IDE1LjczOGE0OS43IDQ5LjcgMCAwIDEgNi44NjcgMTAuMTU3cS00MS45NjQuMjIyLTgzLjkzIDAgOS43NS0xOC42MTYgMzAuMDI0LTI0LjM4N2E2MSA2MSAwIDAgMSA5LjI2Mi0xLjUwOCIgc3R5bGU9InN0cm9rZTpub25lO2ZpbGwtcnVsZTpldmVub2RkO2ZpbGw6IzE5MTkxOTtmaWxsLW9wYWNpdHk6MSIvPjxwYXRoIGQ9Ik03Ljk4IDcwLjkyNmMyNy45NzctLjAzNSA1NS45NTQgMCA4My45My4xMTNRODMuNDI2IDg3LjQ3MyA2Ni4xMyA5NC4wODZxLTE4LjgxIDYuNTQ0LTM2LjgzMi0xLjg5OC0xNC4yMDMtNy4wOS0yMS4zMTctMjEuMjYyIiBzdHlsZT0ic3Ryb2tlOm5vbmU7ZmlsbC1ydWxlOmV2ZW5vZGQ7ZmlsbDojZjlhZjAwO2ZpbGwtb3BhY2l0eToxIi8+PC9zdmc+" alt="LINUX DO" /></a>
</p>

<img src="assets/screenshot/aiMerge.png" alt="AI Dedup:相似文章智能去重合并" width="880" />

</div>

> [!NOTE]
> **Fork 声明**:本仓库是 [Papr](https://github.com/l0ng-ai/papr) 的个人 fork,基于上游 v0.16.1 构建,定位为 Folo 等付费阅读器高级功能的自托管、独立替代方案。欢迎自由使用、fork 与二次修改。**本 fork 仅供个人维护,不接收外部 Issue 与 PR**——通用 Bug 与功能建议请前往上游仓库 [l0ng-ai/papr](https://github.com/l0ng-ai/papr) 反馈。

## Papr 是什么

一套共享**同一份本地 SQLite 数据库**的双前端架构,数据不出本机,无账号、无云端依赖:

- **桌面阅读器** —— 极速、原生、离线优先(Tauri + Rust + React)。
- **`papr` 命令行** —— 让 Claude Code、Codex 等 AI Agent 直接在终端里驱动你的订阅源。[跳转查看 ↓](#papr--把你的订阅源交给-ai-agent)

继承自上游、开箱即用的能力:订阅源与文件夹(OPML)、Smart Views 智能视图、自动打标、全文提取、内联 AI 摘要 / 问文章 / digest、音频播放器、FreshRSS / Miniflux / Google Reader 同步、按链接去重、浏览器扩展,以及面向 Agent 的 `papr-cli`。

**在此基线之上,本 fork 新增了以下能力。**

## Fork 增强

按「订阅 → 阅读 → AI → 多端与导出」的主线,介绍本 fork 相对上游的核心增强(每项均附对应 PR 佐证):

### 🧩 1. AI Dedup:相似文章智能去重合并([#30](https://github.com/AmintaCCCP/papr/pull/30))

- 运行两阶段 LLM 管线(先聚类、后合并),把多篇相似的未读文章合并成一篇无损长文,信息一点不丢。
- 合并完成后原文自动标记已读,未读列表立刻清爽;支持单篇或整批撤销合并。
- 长文中的 `papr://` 引用可点击跳回原文,保留返回栈与滚动位置。
- 在上游按链接去重(Smart Dedup)之上,补齐「同一事件、不同来源」的语义级去重。

*顶部头图即为本功能的真实界面。*

### 📰 2. AI Briefing:每日简报([#17](https://github.com/AmintaCCCP/papr/pull/17)、[#3](https://github.com/AmintaCCCP/papr/pull/3))

- 按 **24 小时 / 3 天 / 7 天** 一键生成结构化简报,自动按专题分组,引用可点击直达原文。
- 自由圈定范围:全局、按订阅源或整个文件夹;历史简报随时回看。
- 一键 **Follow up**,把整份简报连同上下文交给全局 AI 助手继续追问。
- 内联 AI 摘要卡片全面重构,并内置可视化 prompt 编辑器([#3](https://github.com/AmintaCCCP/papr/pull/3));阅读器内划词即可 **Ask AI**([#15](https://github.com/AmintaCCCP/papr/pull/15))。

<p align="center">
  <img src="assets/screenshot/aiBriefing.png" alt="AI Briefing 每日简报" width="840" />
</p>

### 🤖 3. AI Assistant:全局助手侧栏([#17](https://github.com/AmintaCCCP/papr/pull/17))

- 常驻阅读器右侧的 AI 侧栏,不止聊当前文章——内置只读检索工具,可跨全库搜索订阅源、文件夹、标签、高亮与笔记。
- `+ Context` 手动附加上下文:按订阅源 / 文件夹 / 标签精确圈定模型可见范围。
- 时间线批量总结:把整段时间线的未读一次性消化成要点。

<table>
  <tr>
    <td width="50%"><img src="assets/screenshot/copilot.png" alt="AI Assistant 全局助手侧栏" /></td>
    <td width="50%"><img src="assets/screenshot/summaryTimeline.png" alt="时间线批量总结" /></td>
  </tr>
</table>

### ⚙️ 4. 规则引擎:When / Then 自动化([#12](https://github.com/AmintaCCCP/papr/pull/12)、[#13](https://github.com/AmintaCCCP/papr/pull/13))

- 用 AND / OR 条件组自由组合规则,覆盖标题、作者、正文、URL 或任意字段,支持完整正则表达式。
- 文本改写:对命中文章的标题 / 摘要 / 正文执行精确替换,保存时可对历史文章回溯生效。
- 打开时动作:自动翻译、自动摘要、自动获取全文、打开原文——命中规则的文章,打开即自动执行。

<p align="center">
  <img src="assets/screenshot/rule.png" alt="When/Then 规则引擎与打开时动作" width="760" />
</p>

### 📡 5. 内置解析器与抓取加固([#5](https://github.com/AmintaCCCP/papr/pull/5)、[#10](https://github.com/AmintaCCCP/papr/pull/10)、[#14](https://github.com/AmintaCCCP/papr/pull/14)、[#15](https://github.com/AmintaCCCP/papr/pull/15)、[#9](https://github.com/AmintaCCCP/papr/pull/9)、[#16](https://github.com/AmintaCCCP/papr/pull/16))

- 原生 X(Twitter)解析器:直连官方 GraphQL,推文卡片、视频、转推 / 引用、置顶一应俱全,并支持 X 长文(Article)全文抓取。
- 原生小红书解析器:免 Cookie 即可匿名抓取主页笔记;可选登录 Cookie 解锁全文、图集与视频。
- 原生快手解析器:迁移至 live GraphQL 接口,支持 Cookie,风控 / 验证码提供清晰的本地化提示。
- 抓取加固:站点级串行 + 随机抖动防风控;rustls + 浏览器 UA + WAF Cookie 质询兜底,难啃的源也能稳定抓取。

<p align="center">
  <img src="assets/screenshot/scraper.png" alt="内置解析器与抓取加固" width="760" />
</p>

### 🌐 6. 本地 RSSHub 引擎与路由市场([#6](https://github.com/AmintaCCCP/papr/pull/6)、[#7](https://github.com/AmintaCCCP/papr/pull/7)、[#8](https://github.com/AmintaCCCP/papr/pull/8)、[#19](https://github.com/AmintaCCCP/papr/pull/19))

- 本地引擎改用 Bun + npm 实时安装 `rsshub@latest`,一键更新,摆脱公共实例限流与过期的预构建引擎。
- **standard / browser** 双模式:browser 模式内置无头 Chromium,反爬路由无需本机安装 Chrome 即可运行。
- 离线路由市场收录 **4000+ 路由**:搜索、分类筛选、参数表单预填、一键测试 / 安装 / 订阅。
- 内置 npm 中国镜像,国内环境安装不再卡壳。

<p align="center">
  <img src="assets/screenshot/rsshub.png" alt="本地 RSSHub 引擎与路由市场" width="760" />
</p>

### 🌍 7. 免 Key 全文翻译([#4](https://github.com/AmintaCCCP/papr/pull/4)、[#2](https://github.com/AmintaCCCP/papr/pull/2)、[#9](https://github.com/AmintaCCCP/papr/pull/9))

- Google 批量端点、Bing / Edge 免 Key 接口、DeepSeek 三条通道,无需申请任何 API Key。
- 标题与正文均可翻译;支持按订阅源配置自动翻译,命中即译。

<p align="center">
  <img src="assets/screenshot/translate.png" alt="免 Key 全文翻译" width="760" />
</p>

### 📱 8. 移动端 Web + PWA([#18](https://github.com/AmintaCCCP/papr/pull/18)、[#20](https://github.com/AmintaCCCP/papr/pull/20))

- 桌面端一键开启局域网 Web 服务,手机扫码 + Token 配对,直接读写桌面同一份本地数据库,无云端中转。
- iPhone 添加到主屏幕(PWA)后自带底部工具栏:翻译、总结、收藏、复制链接、浏览器打开、导出集成。

<p align="center">
  <img src="assets/screenshot/mobile.png" alt="移动端 Web 阅读器与 PWA" width="760" />
</p>

### 📤 9. 一键导出与集成([#1](https://github.com/AmintaCCCP/papr/pull/1))

- 工具栏一键发送至 **Cubox、Readwise Reader、Instapaper、Outline、Readeck、Zotero、Obsidian** 七个目标。
- 自定义 Webhook 与 URL Scheme:完整 HTTP 方法、自定义请求头、8 个模板变量;可选「AI 总结作为描述」按需生成。

<p align="center">
  <img src="assets/screenshot/integration.png" alt="一键导出与集成" width="760" />
</p>

### 📥 10. Folo 分享列表导入([#11](https://github.com/AmintaCCCP/papr/pull/11))

- CLI 一条命令 `papr folo import <分享链接>`,预览后把 Folo 分享列表批量导入为文件夹。
- 自动把 `rsshub://twitter/user/*` 路由重写为内置 X 解析器,导入即用。

### ✨ 11. 体验与工程([#25](https://github.com/AmintaCCCP/papr/pull/25)、[#21](https://github.com/AmintaCCCP/papr/pull/21) 及依赖安全系列 #22–#24、#26–#29)

- 五项 UX 打磨([#25](https://github.com/AmintaCCCP/papr/pull/25)):列表滚动位置驻留、AI 简报阅读排版、Folo 风格空态与快捷入口、手机端快速切换、自动更新源指向本仓库。
- CI 提速与加固([#21](https://github.com/AmintaCCCP/papr/pull/21));依赖安全升级(#22–#24、#26–#29,含 rustls 0.23.46、ammonia 4.1.4 等)。

## Fork vs 上游

本 fork 完整继承上游全部能力,下表汇总关键差异:

| 能力 | 上游 l0ng-ai/papr | 本 fork |
| --- | --- | --- |
| 桌面阅读器、Smart Views、自动打标、全文提取、音频播放、同步、CLI、浏览器扩展 | ✅ | ✅ 完整继承 |
| 内联 AI 摘要 / 问文章 / digest | ✅ | ✅ 并重构摘要卡片([#3](https://github.com/AmintaCCCP/papr/pull/3)) |
| AI 去重合并(语义级,LLM) | ❌(仅按链接去重) | ✅ [#30](https://github.com/AmintaCCCP/papr/pull/30) |
| AI 简报页(时段 / 范围 / 专题 / 历史 / 追问) | ⚠️ 部分(仅基础 digest) | ✅ [#17](https://github.com/AmintaCCCP/papr/pull/17)、[#3](https://github.com/AmintaCCCP/papr/pull/3) |
| 全局 AI 助手侧栏(跨库只读检索) | ⚠️ 部分(仅当前文章问答) | ✅ [#17](https://github.com/AmintaCCCP/papr/pull/17) |
| When / Then 规则引擎 + 打开时动作 | ❌ | ✅ [#12](https://github.com/AmintaCCCP/papr/pull/12)、[#13](https://github.com/AmintaCCCP/papr/pull/13) |
| X / 小红书 / 快手内置解析器 | ❌ | ✅ [#5](https://github.com/AmintaCCCP/papr/pull/5)、[#10](https://github.com/AmintaCCCP/papr/pull/10)、[#14](https://github.com/AmintaCCCP/papr/pull/14)、[#15](https://github.com/AmintaCCCP/papr/pull/15) |
| 本地 RSSHub 引擎 + 路由市场 | ❌ | ✅ [#6](https://github.com/AmintaCCCP/papr/pull/6)、[#7](https://github.com/AmintaCCCP/papr/pull/7)、[#8](https://github.com/AmintaCCCP/papr/pull/8)、[#19](https://github.com/AmintaCCCP/papr/pull/19) |
| 免 Key 翻译 + per-feed 自动翻译 | ⚠️ 部分(有翻译,免 Key 通道不稳) | ✅ [#2](https://github.com/AmintaCCCP/papr/pull/2)、[#4](https://github.com/AmintaCCCP/papr/pull/4)、[#9](https://github.com/AmintaCCCP/papr/pull/9) |
| LAN 移动端 Web + PWA | ❌ | ✅ [#18](https://github.com/AmintaCCCP/papr/pull/18)、[#20](https://github.com/AmintaCCCP/papr/pull/20) |
| 导出集成(Cubox / Readwise / … / Webhook) | ❌ | ✅ [#1](https://github.com/AmintaCCCP/papr/pull/1) |
| Folo 分享列表导入 | ❌ | ✅ [#11](https://github.com/AmintaCCCP/papr/pull/11) |

## 安装

正式安装包发布在本仓库 **[Releases](https://github.com/AmintaCCCP/papr/releases)** 页面:

| 平台 | 产物 |
| --- | --- |
| **macOS** | `.dmg` |
| **Windows** | `.msi` |
| **Linux** | `.AppImage` / `.deb` |

> 桌面应用内置自动更新,更新源已指向本仓库——安装一次,后续新版本自动推送。

### 从源码构建

前置依赖:Node.js + pnpm 与 Rust 工具链(Tauri 标准要求)。

```sh
pnpm install            # 安装前端依赖

pnpm tauri dev          # 本地开发调试桌面应用
pnpm tauri build        # 打包桌面应用
```

CLI 编译与测试:

```sh
cargo build --release -p papr-cli   # 编译 CLI

pnpm test               # 前端测试
cargo test --workspace  # Rust 测试
```

## `papr` — 把你的订阅源交给 AI Agent

这是 Papr 最与众不同的地方:`papr` 是专为**自主 AI Agent** 设计的命令行伴侣。无需打开 GUI,Agent 即可通过 Shell 完成订阅工作流:

- **阅读** — `feeds`、`list`、`read`、全文检索 `search`
- **整理** — `mark` 已读 / 星标 / 稍后读、`extract` 提取全文、`refresh` 刷新
- **管理** — 订阅源、文件夹、标签、规则、高亮、OPML、`folo import`
- **同步** — FreshRSS / Miniflux

直接运行 `papr` 即可输出未读仪表盘以及*下一步建议命令*,Agent 零学习成本即可上手。输出采用 [TOON](https://toonformat.dev) 格式——比 JSON 节省约 40% Token,并附带明确计数与结构化退出码。

```console
$ papr
unread: 206   starred: 17   later: 0   feeds: 15
articles[10]{id,feed,title,flags,date}:
  3664,V2EX,[Java] 使用 kkRepo 搭建 Maven 私服,unread.star,"2026-06-25"
  ...
help[4]: Run `papr read <id>` to read an article's full text, ...
```

### 一行命令接入你的 Agent

内置的 **[`papr-rss` skill](skills/papr-rss/SKILL.md)** 会在 Agent 识别到订阅相关任务时*按需加载*,平时零上下文开销。使用 [`skills`](https://github.com/vercel-labs/skills) 一键安装:

```sh
npx skills add https://github.com/AmintaCCCP/papr/tree/main/skills/papr-rss
```

希望 Agent 在每次对话启动时主动感知你的订阅动态?运行 `papr setup` 即可自动配置 SessionStart Hook(支持 Claude Code、Codex、OpenCode)。

### 安装 CLI

CLI 产物同样发布在本仓库 **[Releases](https://github.com/AmintaCCCP/papr/releases)** 页面:

| 平台 | 安装方式 |
| --- | --- |
| **macOS / Linux** | 下载 `papr-<target>.tar.gz`,解压后将 `papr` 加入 `PATH` |
| **Windows** | 下载 `papr-<target>.zip`,解压后将 `papr.exe` 加入 `PATH` |
| **全平台** | `cargo build --release -p papr-cli` 自行编译 |

> 完整命令参考、Agent 配置与安装选项 → [docs/cli.md](docs/cli.md)

## 增强 PR 一览

<details>
<summary>展开查看本 fork 相对上游(基线 v0.16.1)的全部增强 PR</summary>

| 类别 | PR |
| --- | --- |
| AI 阅读体验与去重合并 | [#3](https://github.com/AmintaCCCP/papr/pull/3)、[#15](https://github.com/AmintaCCCP/papr/pull/15)、[#30](https://github.com/AmintaCCCP/papr/pull/30) |
| 全局 AI 助手与简报 | [#17](https://github.com/AmintaCCCP/papr/pull/17) |
| 规则引擎 | [#12](https://github.com/AmintaCCCP/papr/pull/12)、[#13](https://github.com/AmintaCCCP/papr/pull/13) |
| 内置解析器 | [#5](https://github.com/AmintaCCCP/papr/pull/5)、[#10](https://github.com/AmintaCCCP/papr/pull/10)、[#14](https://github.com/AmintaCCCP/papr/pull/14)、[#15](https://github.com/AmintaCCCP/papr/pull/15) |
| 本地 RSSHub | [#6](https://github.com/AmintaCCCP/papr/pull/6)、[#7](https://github.com/AmintaCCCP/papr/pull/7)、[#8](https://github.com/AmintaCCCP/papr/pull/8)、[#19](https://github.com/AmintaCCCP/papr/pull/19) |
| 抓取与订阅加固 | [#9](https://github.com/AmintaCCCP/papr/pull/9)、[#16](https://github.com/AmintaCCCP/papr/pull/16) |
| 翻译 | [#2](https://github.com/AmintaCCCP/papr/pull/2)、[#4](https://github.com/AmintaCCCP/papr/pull/4)、[#9](https://github.com/AmintaCCCP/papr/pull/9) |
| 移动端 | [#18](https://github.com/AmintaCCCP/papr/pull/18)、[#20](https://github.com/AmintaCCCP/papr/pull/20) |
| 导出集成 | [#1](https://github.com/AmintaCCCP/papr/pull/1) |
| Folo 导入 | [#11](https://github.com/AmintaCCCP/papr/pull/11) |
| 体验打磨 | [#25](https://github.com/AmintaCCCP/papr/pull/25) |
| CI 与依赖安全 | [#21](https://github.com/AmintaCCCP/papr/pull/21)、#22–#24、#26–#29(rustls 0.23.46、ammonia 4.1.4 等) |

</details>

## 致谢

本 fork 基于上游 [l0ng-ai/papr](https://github.com/l0ng-ai/papr)(MIT)v0.16.1 构建,感谢上游作者打造的出色底座。

## 许可证

[MIT](LICENSE)
