# 文章 AI 信息卡片指南（Article AI Info Card）

本指南覆盖 Papr 的文章 AI 信息卡片子系统（合入于 PR #251 / PR #254，基准提交 `70c7ada`）：
1. **后端结构化 AI 抽取与分级路由管线**（`crates/papr-core/src/ai.rs`、`src-tauri/src/ai_pipelines.rs`、`src-tauri/src/lib.rs`）
2. **Teenage Engineering（TE）风格确定性渲染与双格式导出**（`src/lib/articleInfoCard.ts`、`src/components/ArticleInfoCardModal.tsx`）
3. **零外部依赖离线二维码编码引擎**（`src/lib/offlineQrCode.ts`）

---

## 1. 概述与交互入口

文章 AI 信息卡片可以将任意一篇长文提炼为一张高度结构化、信息密度克制的 **Teenage Engineering 纸质仪器风格（Paper-Instrument）** 视觉卡片，便于本地收藏、笔记归档或社交分享：

- **交互入口**：在桌面端阅读器顶部工具栏点击「AI 信息卡」按钮，即可打开 `ArticleInfoCardModal`（`src/components/ArticleInfoCardModal.tsx`）。
- **完整工作流**：
  1. **一键 AI 生成**：自动加载当前文章标题、正文与来源元数据，遵循用户的 AI 分级路由与月度预算护栏生成结构化 JSON 数据（`ArticleInfoCardData`），支持随时取消或单次绕过预算限制重试。
  2. **实时字段编辑与画幅切换**：弹窗左侧提供全字段表单编辑（顶栏元信息、标题与 `==红色强调==` 片段、导语、3 栏判断、4 项指标、2–6 项规格、核心主张、结语、原文链接与品牌底栏开关），右侧实时以 Canvas 2D 预览 `1:1`、`3:4` 或 `5:2` 三种画幅。
  3. **双格式本地导出**：支持导出 `@2x` 高清 **PNG** 图片，或导出完全自包含、可二次编辑的**独立离线 HTML** 文件（内嵌离线 SVG 二维码与完整内联样式，无任何外部 CDN 请求）。

---

## 2. 端到端生成与渲染流程图（Mermaid）

```mermaid
flowchart TB
    subgraph Backend["阶段 1：后端上下文加载与 AI 结构化抽取（ai_pipelines.rs + ai.rs）"]
        CLICK["阅读器工具栏触发<br/>generate_article_info_card(article_id, target_lang, ...)"] --> LOAD["load_article_info_card_input<br/>读取文章标题、正文与来源元数据"]
        LOAD --> CHECK{"ensure_info_card_input_non_empty<br/>标题与正文均为空？"}
        CHECK -->|"是"| ERR_EMPTY["返回错误码 noArticleBody"]
        CHECK -->|"否"| LANG["resolve_info_card_language<br/>显式 target_lang 优先，否则回退 UI language"]
        LANG --> ROUTE["resolve_for_ui(AiTaskKind::Summary)<br/>校验 AI 分级路由与预算护栏（支持 bypass_budget_once）"]
        ROUTE --> LLM["LLM 结构化生成与规范化<br/>产出 ArticleInfoCardData（支持 CancelSignal 取消）"]
    end

    subgraph FrontendState["阶段 2：前端预览、规范化与实时编辑（ArticleInfoCardModal.tsx）"]
        LLM --> NORM["normalizeArticleInfoCardData<br/>强约束字段数量、最多 2 处红字强调、零 Emoji"]
        NORM --> EDIT["用户在弹窗实时微调文案 / 切换画幅<br/>1:1 · 3:4 · 5:2 · 品牌底栏开关"]
        EDIT --> URL["sanitizeHttpUrl(sourceUrl)<br/>仅允许 http(s):// 链接生成二维码"]
    end

    subgraph RenderExport["阶段 3：确定性渲染、离线二维码与导出（articleInfoCard.ts + offlineQrCode.ts）"]
        URL --> QR["offlineQrCode.ts（ISO/IEC 18004）<br/>UTF-8 字节模式 · ECC M · Version 1–10（≤ 213 B）"]
        EDIT --> CANVAS["renderArticleInfoCardToCanvas<br/>Canvas 2D @2x 高清渲染 + drawQrToCanvas"]
        QR --> CANVAS
        CANVAS --> PNG["saveBinaryFile 导出高清 PNG<br/>2400×2400 / 2400×3200 / 3000×1200"]
        EDIT --> HTML["buildArticleInfoCardHtml<br/>内联 CSS + renderQrSvg 离线矢量二维码"]
        QR --> HTML
        HTML --> SAVEHTML["saveTextFile 导出独立离线 HTML"]
    end
```

---

## 3. Teenage Engineering 视觉语法与尺寸规格

### 3.1 配色常量（`TE_CARD_PALETTE`，`src/lib/articleInfoCard.ts`）

信息卡片采用严格固定的纸质仪器调色板，不随外部随机主题漂移，确保每次导出的视觉质感一致：

| Token 键名 | Hex 色值 | 视觉用途 |
| --- | --- | --- |
| **`paper`** | `#f4f3f0` | 暖灰纸面主底色 |
| **`ink`** | `#111111` | 主文字、标题与 `8px` 实心黑方格前缀 |
| **`muted`** | `#6e6e6e` | 顶栏元信息、次要标签、坐标刻度与底栏说明 |
| **`accent`** | `#e6321e` | 唯一红色强调色（全卡严格上限 2 处） |
| **`rule`** | `#d4d2cc` | `1px` 细分割线与表格网格线 |
| **`qrBg`** | `#ffffff` | 底部二维码区域纯白安全底框（保障扫码对比度） |

### 3.2 三种画幅比例与 `@2x` 导出像素规格

由 `getArticleInfoCardDimensions(aspect, scale = 2)` 与 `ArticleInfoCardModal.tsx` 统一约束：

| 画幅比例 | 逻辑画布尺寸（`1x`） | 导出 PNG 像素（`@2x`） | 推荐适用场景 |
| --- | --- | --- | --- |
| **`1:1`** | `1200 × 1200` | **`2400 × 2400`** | 通用信息卡片、社交平台方图、笔记软件嵌入 |
| **`3:4`** | `1200 × 1600` | **`2400 × 3200`** | 移动端竖屏阅读、小红书/朋友圈长图分享 |
| **`5:2`** | `1500 × 600` | **`3000 × 1200`** | 宽幅桌面封面、文章头图与横版幻灯片引用 |

### 3.3 硬性排版护栏（Deterministic Visual Grammar）

- **红色强调严格上限 2 处**：全卡最多允许 2 处 `==accent==` 红色强调——标题（`title`）中最多 1 处 + 结语（`closer`）中最多 1 处，其余字段不启用红色强调。
- **固定信息骨架**：严格由 **3 栏结构化判断（`columns`: `01`/`02`/`03`）**、**4 项关键指标/边界读数（`metrics`）**与 **2 至 6 项双栏规格事实（`specs`）**组成。
- **工业印刷细节**：核心主张（`claim`）前固定绘制 **`8px` 实心黑方格前缀**；数值与索引采用等宽字体（`JetBrains Mono` / `tabular-nums`）；底部二维码区域保留安全边距（`>= 44px` 底部留白）并附带可开关的 Papr 品牌底栏。
- **零装饰噪音**：全程执行 **零圆角（zero border-radius）、零阴影（zero shadows）、零渐变（zero gradients）、零 Emoji（自动过滤 Emoji 码点）**。

---

## 4. 离线二维码引擎（`src/lib/offlineQrCode.ts`）

为保证文章信息卡片在完全断网环境下依然可生成可扫描的原文二维码，Papr 内置了 727 行零外部依赖的纯 TypeScript 二维码编码器，完整遵循 **ISO/IEC 18004** 标准：

- **编码模式与纠错等级**：采用 **UTF-8 字节模式（Byte Mode）** 与 **ECC Level M（中等约 15% 纠错率）**，内置 Reed-Solomon 多块交错纠错编码、Version 7–10 `BCH(18,6)` 版本信息、`BCH(15,5)` 格式信息以及全部 8 种掩码（Mask 0–7）的惩罚分自动寻优。
- **版本范围与容量上限**：支持 **Version 1 至 Version 10** 自动选档；Version 10 在 ECC Level M 下的最大有效负载容量为 **`213` UTF-8 字节**。
- **超长负载与 `strict` 模式行为**：
  - 默认模式（`strict: false`）：当输入链接超过 `213` UTF-8 字节时，编码器会按 UTF-8 字符边界安全截断至 213 字节内，防止渲染崩溃。
  - 严格模式（`strict: true`）：当负载超过 `213` UTF-8 字节时直接抛出异常，便于调用方按需捕获或回退。

### 核心导出接口

| 函数名 | 职责与输出 |
| --- | --- |
| **`generateQrMatrix(text)`** | 将文本编码为确定性布尔矩阵 `QrMatrix`（`{ size, modules }`） |
| **`renderQrSvg(text, options?)`** | 输出内联 `<svg>` 矢量字符串（支持 `size`、`quietZone`、`fg`、`bg`、`strict` 选项），供独立离线 HTML 卡片直接嵌入 |
| **`renderQrSvgDataUrl(text, options?)`** | 输出 `data:image/svg+xml;...` Data URL，便于 `<img>` 标签直接展示 |
| **`drawQrToCanvas(ctx, text, x, y, size, options?)`** | 直接将二维码模块精确绘制到 HTML5 Canvas 2D 上下文，供信息卡片预览与 `@2x` PNG 导出使用 |

---

## 5. IPC 契约与数据结构参考

### 5.1 Tauri IPC 命令（`src-tauri/src/lib.rs`）

| IPC 命令名 | 输入参数 | 核心行为与返回 |
| --- | --- | --- |
| **`generate_article_info_card`** | `article_id: i64`<br/>`target_lang?: string`<br/>`bypass_budget_once?: boolean`<br/>`run_id?: string`（用于绑定取消信号） | 加载文章正文与元数据 → 校验非空与目标语言 → 经 `AiTaskKind::Summary` 分级路由与预算检查调用 LLM → 返回结构化 `ArticleInfoCardData` |

### 5.2 `ArticleInfoCardData` 字段契约（`crates/papr-core/src/ai.rs`）

JSON 序列化统一采用 `camelCase`：

| 字段名 | 类型 | 约束与说明 |
| --- | --- | --- |
| **`topMeta`** | `string` | 顶栏元信息（来源名 / 内容类型 / 作者，缺失时由 `fallback_top_meta` 自动拼装） |
| **`title`** | `string` | 卡片主标题，保留原文核心关键词，最多包含 1 处 `==...==` 红色强调标记 |
| **`titleAccent`** | `string \| null`（可选） | 从 `title` 中提取的强调短语（与 `==...==` 保持同步） |
| **`lead`** | `string` | 1–2 句核心导语摘要 |
| **`columns`** | `ArticleInfoCardColumn[]` | 固定 **3 栏**判断，每项包含 `index`（`"01"`/`"02"`/`"03"`）、`label`（4–8 字结论标签）与 `body`（2–4 句事实依据） |
| **`metrics`** | `ArticleInfoCardMetric[]` | 固定 **4 项**关键数值或边界条件读数（`{ label, value }`） |
| **`specs`** | `ArticleInfoCardSpec[]` | **2–6 项**双栏规格 / 事实索引（`{ label, value }`） |
| **`claim`** | `string` | 核心主张（渲染时自动附加 `8px` 实心黑方格前缀） |
| **`closer`** | `string` | 结语，最多包含 1 处 `==...==` 红色强调标记（全卡第 2 处且最后一处红字） |
| **`sourceUrl`** | `string` | 原文规范链接，经 `sanitizeHttpUrl` 校验后编码为底部离线二维码 |

---

## 6. 常见排障清单

| 现象 / 报错 | 原因分析 | 排查与解决方法 |
| --- | --- | --- |
| 生成时提示 `noArticleBody` | 目标文章的标题与正文均为空（例如纯图片源尚未提取正文） | 先在阅读器中执行「提取全文」，或确认原文存在可读正文后再生成信息卡片 |
| 生成被阻止提示预算超限或中途取消 | 触发了 AI 月度用量预算护栏，或用户在生成过程中点击了取消 | 可在弹窗中点击单次绕过预算重试（`bypass_budget_once`），或在 AI 设置中调整月度预算上限后重新生成 |
| 超长原文链接扫码后无法直达完整页面 | 原文 URL 携带大量跟踪参数，总长度超过离线二维码 Version 10（ECC M）的 **`213` UTF-8 字节**上限并触发自动截断 | 在弹窗左侧编辑表单的「原文链接」输入框中手动精简查询参数（去掉 `utm_*` 等追踪参数），右侧二维码会实时重新编码 |
| 填写的链接未显示二维码 | 链接协议不是 `http://` 或 `https://`，被 `sanitizeHttpUrl` 协议白名单拦截 | 确保来源链接以 `https://` 或 `http://` 开头；若留空则仅隐藏二维码区域，不影响卡片其余内容导出 |
| 导出的独立离线 HTML 在其他设备上字体略有差异 | 离线 HTML 为实现零外链自包含，使用字体回退栈（`Inter Tight` / 系统无衬线 + `JetBrains Mono` / 系统等宽） | 属预期离线兼容行为；如需像素级跨设备完全一致的排版视觉，建议优先导出 `@2x` 高清 PNG |
