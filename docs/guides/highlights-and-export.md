# 划线间隔复习、外部笔记连接器与离线导出指南（Highlights & Export）

本指南完整介绍 Papr 的知识沉淀与导出闭环：
1. **纯 Rust FSRS-4.5 划线间隔复习与随机漫步**（`crates/papr-core/src/fsrs.rs`、`src/components/HighlightsView.tsx`）
2. **三大原生外部笔记连接器：Notion、思源笔记（SiYuan）、AnkiConnect**（`src-tauri/src/integrations.rs`）
3. **离线金句海报工作室（Quote Poster Studio）**（`src/components/QuotePosterModal.tsx`、`src/lib/quotePosterCanvas.ts`）
4. **文档 A4 PDF / Markdown 导出与文章图片复制/保存**（`src/lib/exportDocument.ts`、`src/lib/imageActions.ts`）

---

## 1. 概述与前置条件

- **FSRS 划线复习与随机漫步**：零外部依赖，开箱即用。只需在阅读文章时创建划线与批注，即可在「高亮库（Highlights）」视图中使用到期复习队列与随机漫步（Random Walk）重温卡片。
- **Notion 连接器**：需在 Notion 后台创建 Internal Integration 获取 API Token，并将目标 Database 分享给该 Integration。
- **思源笔记（SiYuan）连接器**：需本机或内网运行思源笔记并开启 API 服务（默认端点 `http://127.0.0.1:6806`），在思源「设置 → 关于」中获取 API Token。
- **AnkiConnect 连接器**：需本机运行 Anki 桌面端并安装 AnkiConnect 插件（默认端点 `http://127.0.0.1:8765`，v6 协议）。
- **金句海报与文档导出**：100% 本地离线渲染，仅使用本地打包字体与 Canvas 2D 原语，不触发网络请求或 CORS 污染。

---

## 2. 复习与导出工作流流程图

```mermaid
flowchart TB
    HL["阅读器划线与批注<br/>（SQLite highlights 表）"] --> REVIEW["FSRS-4.5 间隔复习（fsrs.rs）<br/>list_due_highlights（上限 1-500 默认 100）"]
    HL --> WALK["随机漫步（Random Walk）<br/>HighlightsView 无筛选时展示漫步卡片"]

    subgraph FSRS["FSRS-4.5 状态机与评分（目标保持率 0.9）"]
        REVIEW --> RATE{"四档评分 review_highlight"}
        RATE -->|"again"| S1["重学延迟 10 分钟<br/>state: learning / relearning · lapses + 1"]
        RATE -->|"hard / good / easy"| S2["更新 Stability & Difficulty（17 权重）<br/>计算下次间隔（1 天 - 3650 天）<br/>state: review"]
        REVIEW -.->|"暂停开关"| SUSP["set_highlight_review_suspended<br/>移出每日复习队列与重温"]
    end

    subgraph Connectors["原生外部连接器（integrations.rs）"]
        HL --> NOTION["Notion（API 2022-06-28）<br/>NotionFieldMapping 映射<br/>单段 1900 字 · 每批 100 blocks · 429 重试 2 次"]
        HL --> SIYUAN["思源笔记 SiYuan（127.0.0.1:6806）<br/>Authorization: Token · 校验 code == 0<br/>笔记本列表 + /folder/stem 文档路径"]
        HL --> ANKI["AnkiConnect（127.0.0.1:8765）<br/>addNotes v6 · 默认牌组 Papr · 模板 Basic"]
    end

    subgraph OfflineExport["离线视觉与文档导出"]
        HL --> POSTER["金句海报工作室（QuotePosterModal）<br/>2x Canvas 2D · 16 套模板 · 4 风格组<br/>3:4 / 1:1 / 16:9 · 复制或保存 PNG"]
        ART["文章 / 学习指南 / 播客转写 / AI 对话"] --> DOC["A4 PDF 打印与 Markdown 导出<br/>exportDocument.ts"]
        ART --> IMG["文章图片复制 PNG / 本地保存<br/>imageActions.ts（Tauri 原生 + Web 回退）"]
    end
```

---

## 3. FSRS-4.5 划线间隔复习与随机漫步

### 3.1 算法参数与生命周期

Papr 在 `crates/papr-core/src/fsrs.rs` 中内置了零外部依赖的纯 Rust **FSRS-4.5** 调度器，关键常数如下：

| 参数 | 源码常量 | 默认值 | 说明 |
| --- | --- | --- | --- |
| 默认权重向量 | `W` | `17` 个 FSRS-4.5 标准参数 | 用于计算初始稳定性、难度均值回归与回忆/遗忘稳定性 |
| 目标记忆保持率 | `DEFAULT_RETENTION` | `0.9`（90%） | 在该回忆概率点安排下一次复习 |
| 遗忘重学延迟 | `AGAIN_DELAY_MINUTES` | `10` 分钟 | 评分 `again` 后短时重学间隔 |
| 最大复习间隔 | `MAX_INTERVAL_DAYS` | `3650` 天（10 年） | 单次排期间隔上限 |
| 幂律遗忘曲线 | `DECAY` / `FACTOR` | `-0.5` / `19.0 / 81.0` | `R(t, S) = (1 + FACTOR * t / S) ^ DECAY` |

### 3.2 四档评分、四种状态与暂停开关

- **四档评分（`review_highlight`）**：
  - `again`（1）：完全忘记，触发 `10` 分钟重学，状态进入 `learning`（首次）或 `relearning`（复习态遗忘，且 `lapses + 1`）。
  - `hard`（2）：回忆吃力，应用困难惩罚因子 `W[15]`。
  - `good`（3）：正常回忆，按标准稳定性增长。
  - `easy`（4）：轻松回忆，应用简单奖励因子 `W[16]`。
- **四种卡片状态（`highlights.state`）**：`new`（未复习）、`learning`（初次学习中）、`review`（长期复习中）、`relearning`（遗忘重学中）。
- **持久化字段**：每条划线独立记录 `stability`、`difficulty`（限制在 `[1.0, 10.0]`）、`reps`、`lapses`、`state`、`last_reviewed_at`、`due_at` 与 `review_suspended`。
- **暂停复习**：通过 `set_highlight_review_suspended(id, true)` 可将单条划线移出每日到期复习队列（`list_due_highlights`，默认拉取 `100` 条、支持 `1..=500`）与重温列表。
- **随机漫步（Random Walk）**：在 `HighlightsView` 未激活筛选条件时，顶部自动展示随机漫步卡片，支持一键换一批（`shuffleWalk`）或点击直达原文章定位。

---

## 4. 三大原生外部笔记连接器

### 4.1 Notion 连接器

- **协议与版本**：调用 `https://api.notion.com/v1`，固定请求头 `Notion-Version: 2022-06-28`，单次请求超时 **`20s`**。
- **数据库发现与字段映射**：通过 `list_notion_databases` 拉取可访问的数据库及属性 Schema，使用 `NotionFieldMapping` 将 Papr 字段映射到 Notion 数据库属性：
  - `title`、`url`、`author`、`publishedAt`、`summary`、`feedTitle`、`tags`。
- **自动分块与限流重试**：
  - 文本块按 **`1900` 字符**分片（`NOTION_MAX_RICH_TEXT_CHARS = 1900`，安全低于 Notion 2000 字符上限）；
  - 单个块内最多 `100` 个 rich_text 片段（`NOTION_MAX_RICH_TEXT_SEGMENTS = 100`）；
  - 建页与追加块每次最多发送 **`100` 个 children block**（`NOTION_MAX_CHILDREN_PER_REQUEST = 100`），超出部分自动通过 `PATCH /blocks/<id>/children` 分批追加；
  - 遇到 HTTP `429` 限流时最多自动重试 **`2` 次**（`NOTION_MAX_RATE_LIMIT_RETRIES = 2`），仍受限时返回 `notionRateLimited`。
- **支持场景**：既可在阅读器工具栏导出整篇文章（含划线），也可在「高亮库」通过 `export_highlights_notion` 批量导出划线。

### 4.2 思源笔记（SiYuan Note）连接器

- **默认本地端点**：`http://127.0.0.1:6806`（`SIYUAN_DEFAULT_ENDPOINT`，超时 `15s`；当目标为回环地址时自动绕过系统 HTTP 代理 `no_proxy()`，避免本地代理拦截）。
- **认证与校验**：使用 `Authorization: Token <token>` 请求头，严格校验响应 JSON 中 `code == 0` 才判定成功（否则返回 `siyuanFailed` 及截断后的服务端错误信息）。
- **笔记本与路径**：通过 `list_siyuan_notebooks` 获取笔记本列表，支持配置目标笔记本 `notebookId` 与可选目录路径 `folderPath`（自动清理 `.` / `..` 非法段并拼接为 `/<folder>/<stem>`）；支持单篇文章导出与 `export_highlights_siyuan` 批量导出划线。

### 4.3 AnkiConnect 连接器

- **默认本地端点**：`http://127.0.0.1:8765`（`ANKICONNECT_DEFAULT_ENDPOINT`，超时 `10s`）。
- **默认牌组与笔记类型**：牌组默认 **`Papr`**（`ANKICONNECT_DEFAULT_DECK`），笔记类型默认 **`Basic`**（`ANKICONNECT_DEFAULT_NOTE_TYPE`）。
- **协议与去重反馈**：通过 `export_highlights_ankiconnect` 发送 AnkiConnect **`v6`** `addNotes` 批量请求（自动转义 HTML 并将换行转为 `<br>`），返回 `{ added, duplicates, total }` 明确区分新增与重复卡片数量。

---

## 5. 离线金句海报工作室（Quote Poster Studio）

在划线卡片点击生成海报即可打开 `QuotePosterModal`（`src/components/QuotePosterModal.tsx` + `src/lib/quotePosterCanvas.ts`）：

- **高清离线渲染**：默认以 **`2x` Retina 分辨率**在本地 Canvas 2D 绘制，仅使用本地打包字体（`Newsreader Variable`、`Inter Tight Variable`、`JetBrains Mono Variable`、`Atkinson Hyperlegible`），零网络请求、无跨域污染。
- **16 套内置模板 × 4 大风格组**：
  - `paper`（纸张与印刷风）
  - `ink`（深色墨韵风）
  - `botanical`（自然植物色调）
  - `mono`（极简等宽与黑白风）
- **3 种画幅比例**（逻辑 CSS 像素，导出时乘以 `2x`）：
  - `3:4`：`540 × 720`（导出 `1080 × 1440` PNG）
  - `1:1`：`600 × 600`（导出 `1200 × 1200` PNG）
  - `16:9`：`800 × 450`（导出 `1600 × 900` PNG）
- **交互能力**：支持实时切换是否显示批注（`showNote`）、一键复制 PNG 到剪贴板或保存本地 PNG 文件。

---

## 6. 文档导出与文章图片动作

### 6.1 A4 PDF 打印与 Markdown 导出（`src/lib/exportDocument.ts`）

支持五类内容（`PrintDocumentKind`）统一生成排版规范的 A4 打印文档或纯文本 Markdown：
- `article`：桌面阅读器文章（含原文、双语或译文视图）
- `guide`：播客单集导览（Episode Guide）
- `deepread`：播客深度精读（Deep Read）
- `transcript`：播客带时间戳文稿转写
- `ai-chat`：AI 对话记录

后端对应注册 `export_article_markdown`、`export_a4_pdf`、`save_text_file`、`save_binary_file` 等 Tauri 命令。

### 6.2 文章图片复制与本地保存（`src/lib/imageActions.ts`）

- **支持来源**：自动基于文章 URL 解析相对路径，支持 `http://`、`https://`、`data:image/*` 与 `blob:` 图片地址（Eagle 存图仅限 `http(s)` 地址）。
- **双运行时回退**：
  - **Tauri 桌面端**（`isTauriRuntime()`）：调用原生 `copy_image` / `save_image` 命令，支持无 CORS 限制地抓取带 Referer 的远端图片、转换为 PNG 写入系统剪贴板或弹出原生保存对话框。
  - **Web / 移动端回退**：自动降级使用浏览器剪贴板 API 与基于 MIME / URL 推导安全文件名的 `<a download>` 下载流程。

---

## 7. 常见错误与排查清单

| 现象 / 报错 | 原因分析 | 排查与解决方法 |
| --- | --- | --- |
| 某条划线从未出现在每日复习队列中 | 该划线被标记为暂停复习（`review_suspended = true`），或尚未到达 `due_at` 时间 | 在高亮库取消该划线的暂停状态；或使用顶部的「随机漫步」随时重温 |
| Notion 导出报 `notionRateLimited` | 触发 Notion API 速率限制且已耗尽 2 次自动重试 | 稍等数秒后重试；大批量导出划线时建议先按颜色或文章筛选后分批导出 |
| Notion 数据库列表为空或找不到目标库 | Integration 未获得目标数据库的访问授权 | 在 Notion 中打开目标 Database → 右上角 `...` → `Connections` → 添加你创建的 Integration |
| 思源笔记连接失败（`siyuanFailed`） | 思源未启动、端口非 `6806` 或 Token 不匹配 | 确认思源笔记已打开，核对端点地址（默认 `http://127.0.0.1:6806`）与「设置 → 关于」中的 API Token |
| AnkiConnect 连接失败或全部计为 `duplicates` | Anki 桌面端未运行 / 未安装 AnkiConnect，或同一批划线已导入过目标牌组 | 启动 Anki 并确认插件监听 `127.0.0.1:8765`；`duplicates` 表示 Anki 已自动拦截重复卡片，避免重复制卡 |
| 浏览器环境下复制图片失败 | 远端图片服务器未配置 CORS 头导致浏览器 Canvas/Clipboard 受限 | 在 Tauri 桌面端操作（走原生 Rust `copy_image` 绕过浏览器 CORS 限制），或改用「保存图片」 |
