# 精选阅读主题与 E-Ink 墨水屏模式指南（Themes & E-Ink）

本指南覆盖 Papr 的视觉主题系统、macOS 原生窗口背景防闪烁机制、300 PPI Carta 墨水屏阅读模式、自定义 CSS 与排版无障碍能力：
1. **三套经典主题与五套精选阅读主题（Curated Themes）**（`src/themes.ts`、`src/themePresets.css`）
2. **macOS 原生窗口背板同步（`set_native_backing`）**（`src-tauri/src/backing.rs`）
3. **E-Ink 墨水屏光学仿真模式与悬浮控制面板**（`src/einkMode.ts`、`src/einkMode.css`、`src/components/EinkControlPopover.tsx`）
4. **自定义 CSS 安全注入与字体选择器无障碍加固**（`src/store.ts`、`src/App.tsx`、`src/components/CustomFontPicker.tsx`）

---

## 1. 概述与设计原则

- **零闪烁、零割裂的阅读环境**：精选主题不仅替换配色变量，还同步协同字族（无衬线 / 衬线）、行高、正文容器布局与 macOS 原生窗口底色，避免窗口缩放或切换明暗模式时出现刺眼白边。
- **物理级 E-Ink 光学调光**：E-Ink 模式并非简单的「灰度滤镜」，而是通过环境光预设、前光亮度（Brightness）、色温（Warmth）、微纸纹颗粒（Grain）与哑光单色配图（Monochrome Images）的组合 CSS 光学层，还原 300 PPI Carta 电子纸的柔和观感。

---

## 2. 主题切换与 E-Ink 光学渲染链路

```mermaid
flowchart LR
    subgraph ThemeFlow["主题与原生背板同步（themes.ts + backing.rs）"]
        PICK["用户选择主题<br/>3 套经典 + 5 套精选"] --> VARS["写入 CSS Token<br/>floor / sidebar / list / reader<br/>accent / ink / hair / layout"]
        VARS --> MAC{"运行在 macOS？"}
        MAC -->|"是"| BACK["调用 set_native_backing(hex)<br/>WKWebView drawsBackground=false / setOpaque=false<br/>setUnderPageBackgroundColor + CALayer + NSWindow.backgroundColor"]
        MAC -->|"否"| NOOP["跨平台安全空操作（No-op）"]
    end

    subgraph EinkFlow["E-Ink 光学模型（einkMode.ts + EinkControlPopover.tsx）"]
        STATE["持久化状态 papr-eink-mode-v1<br/>enabled / ambient / brightness(0..100)<br/>warmth(0..100) / monoImages"] --> CALC["computeEinkOpticalVars()"]
        CALC --> CSS["注入 7 个光学 CSS 变量<br/>--eink-frontlight-brightness / warmth<br/>--eink-dim-opacity / --eink-boost-opacity<br/>--eink-warm-opacity / --eink-cool-opacity<br/>--eink-grain-opacity"]
        CALC --> ATTRS["同步根元素属性<br/>data-eink='on'<br/>data-eink-ambient='window|sunlight|lamp'<br/>data-eink-mono-images"]
    end
```

---

## 3. 经典主题与 5 套精选阅读主题（`src/themes.ts`）

Papr 提供 **3 套经典主题**（`paper`、`frost`、`contrast`）以及 **5 套精选阅读主题（Curated Themes）**。每套主题通过 `ThemePreviewSwatch` 描述完整 8 维预览令牌（`floor`、`sidebar`、`list`、`reader`、`accent`、`ink`、`hair`、`layout`），并在 `:root` 预设预览色板与 `src/themePresets.css` 中保持严格同步（PR #231 加固），确保设置页缩略预览与真实阅读视图色彩一致：

| 主题 ID | 布局风格（`layout`） | 排版特征 | 明暗倾向 | 适用阅读场景 |
| --- | --- | --- | --- | --- |
| **`ink-workbench`** | `cards` | 无衬线（Sans）· 基准字重 `185` | 浅色优先 | 卡片式工作台，适合高频信息流筛选与多栏快速扫读 |
| **`frosted-bento`** | `bento` | 无衬线（Sans）· 基准字重 `170` | 浅色优先 | 现代便当盒分区与轻磨砂层次，兼顾列表密度与阅读专注 |
| **`broadsheet-print`** | `broadsheet` | 衬线（Serif）· 基准字重 `175` | 浅色优先 | 传统大报印刷版式，适合深度长文、评论专栏与周报阅读 |
| **`botanical-study`** | `botanical` | 衬线（Serif）· 基准字重 `175` | 浅色优先 | 温润暖纸与自然绿意点缀，降低长时间阅读的视觉疲劳 |
| **`obsidian-nocturne`** | `nocturne` | 衬线（Serif）· 基准字重 `175` | **`darkFirst: true`**（深色优先） | 夜间低眩光沉浸阅读，柔和对比度保护暗光环境视力 |

### 3.1 macOS 原生窗口背板同步（`src-tauri/src/backing.rs`）

在 macOS 上调整窗口尺寸时，如果 `WKWebView` 与底层 `NSWindow` 底色不一致，窗口边缘容易出现白色撕裂或闪烁。Papr 在主题切换时调用 `set_native_backing` 完成多层原生背景同步：

1. 将 `WKWebView` 的 `drawsBackground` 设为 `false`、`setOpaque` 设为 `false`，并设置 `setUnderPageBackgroundColor`；
2. 沿视图层级向上同步 `CALayer.backgroundColor` 直至 `contentView`（显式止步于 `NSThemeFrame` 之前，不破坏系统标题栏与圆角阴影）；
3. 同步更新 `NSWindow.backgroundColor` 为当前主题主底色。
4. 在 Windows 与 Linux 平台上，该命令安全降级为无副作用空操作（No-op）。

---

## 4. E-Ink 墨水屏阅读模式（`src/einkMode.ts`）

### 4.1 持久化状态与环境光预设

E-Ink 模式配置保存在 `localStorage` 的 **`EINK_STORAGE_KEY = "papr-eink-mode-v1"`** 键下，默认状态为：

```ts
DEFAULT_EINK_STATE = {
  enabled: false,
  ambient: "window", // 可选: "window" | "sunlight" | "lamp"
  brightness: 80,    // 范围: 0..100
  warmth: 25,        // 范围: 0..100
  monoImages: true,  // 哑光单色配图
}
```

三种环境光预设对应不同的纸纹颗粒强度（`--eink-grain-opacity`），且对应的预览色板变量（`--eink-swatch-window`、`--eink-swatch-sunlight`、`--eink-swatch-lamp`）已无条件提升至 `:root`（PR #231），即使当前尚未开启 `data-eink="on"` 也能在控制面板中清晰渲染色板预览：

| 预设值（`ambient`） | 纸纹颗粒不透明度（`grain`） | 视觉观感 |
| --- | --- | --- |
| **`window`**（自然窗光，默认） | `0.052` | 柔和日光散射，均衡纸感与清晰度 |
| **`sunlight`**（强日光） | `0.048` | 高对比度清晰文字，更轻的颗粒叠加 |
| **`lamp`**（夜间台灯） | `0.056` | 偏暖护眼纸面质感，适合暗光环境 |

### 4.2 光学变量数学模型（`computeEinkOpticalVars`）

`computeEinkOpticalVars(state)` 将用户的亮度与色温滑块实时映射为 **7 个 CSS 自定义属性**，并通过 `data-eink="on"`、`data-eink-ambient` 和 `data-eink-mono-images` 挂载到文档根元素：

- **基础前光变量**：`--eink-frontlight-brightness` 与 `--eink-frontlight-warmth`，并计算亮度衰减因子 `brightnessFactor = 0.55 + (brightness / 100) * 0.45`。
- **前光亮度双段曲线（以 `75%` 为枢轴）**：
  - `brightness <= 75`：计算压暗遮罩 `--eink-dim-opacity`（上限 `0.24`），`--eink-boost-opacity = 0`；
  - `brightness > 75`：计算提亮高光 `--eink-boost-opacity`（上限 `0.14`），`--eink-dim-opacity = 0`。
- **冷暖色温双段曲线（以 `30%` 为枢轴）**：
  - `warmth > 30`：计算暖色前光 `--eink-warm-opacity`（上限 `0.22 * brightnessFactor`），`--eink-cool-opacity = 0`；
  - `warmth < 30`：计算冷色前光 `--eink-cool-opacity`（上限 `0.085 * brightnessFactor`），`--eink-warm-opacity = 0`。
- **纸面微颗粒**：`--eink-grain-opacity` 取自当前 `ambient` 预设值。

### 4.3 快捷控制面板（`EinkControlPopover.tsx`）

点击顶部工具栏的墨水屏图标可展开悬浮控制面板，无需离开当前阅读文章即可实时调节：
- **总开关（Enable）**：一键开启或退出 E-Ink 光学层；
- **环境光预设（Ambient Presets）**：在 `window` / `sunlight` / `lamp` 之间切换；
- **前光亮度与色温滑块（`0..100`）**：实时驱动 `computeEinkOpticalVars` 无卡顿预览；
- **哑光单色配图（Monochrome Images）**：开启后将文章插图转为柔和单色纸面反差；在 `EinkControlPopover.tsx` 中，**当 E-Ink 尚未开启时点击 `monoImages` 开关会自动开启 E-Ink 模式**（`if (!enabled) setEnabled(true)`），同时 `data-eink-mono-images` 与 `monoImages` 状态保持严格联动，关闭 E-Ink 模式或取消勾选时立即恢复原彩（PR #231）；
- **全工作区样式覆盖（PR #231）**：`src/einkMode.css` 在开启 `data-eink="on"` 后除正文阅读器外，同步完整覆盖 **AI 简报（`.briefing-view`）、高亮库（`.highlights-pane`）、欢迎页（`.welcome-canvas`）与 AI 聊天（`.ai-chat`）** 等区域，确保跨视图切换保持一致的电子纸质感；
- **重置（Reset）**：一键恢复至 `DEFAULT_EINK_STATE` 推荐值。

---

## 5. 自定义 CSS 注入与排版无障碍加固

- **自定义 CSS 实时注入（PR #236）**：在「设置 → 外观」中可编写或导入 `.css` 文件，持久化于 `customCss` / `customCssEnabled` 键下，并通过 `<style id="papr-custom-css">` 动态注入页面。输入受 **`CUSTOM_CSS_MAX_BYTES = 262_144`（256 KiB UTF-8）** 体积上限与 `sanitizeCustomCss` NUL 字符（`\0`）净化保护；若误写样式导致界面异常，可在 URL 附加 **`?safeCss=1`** 绕过注入恢复设置。完整规则与排障见 [`docs/guides/shortcuts-and-translation.md`](shortcuts-and-translation.md)。
- **系统字体选择器与无障碍门禁（PR #238 / PR #241）**：桌面端本机系统字体选择器 `CustomFontPicker` 补全了完整的 ARIA `combobox` / `listbox` 语义属性与键盘上下导航、回车选择及 Esc 关闭交互；同时前端 CI 已强制接入 `pnpm check:tokens` 与 `pnpm check:a11y-labels` 门禁，确保主题色板对比度、表单控件可访问名称与键盘可访问灯箱查看器持续合规。
- **UI 设计令牌统一与回归测试门禁（PR #281，`src/lib/uiStyleConsistency.test.ts`）**：统一全应用圆角令牌（`--radius-xs`、`--radius-sm`、`--radius-md`、`--radius-lg`、`--radius-xl`、`--radius-pill`）与分段控制器令牌（`--seg-bg`、`--seg-active-bg`、`--seg-active-shadow`），并为 8 个核心滚动列表容器（`.list-scroll`、`.sidebar-scroll`、`.highlights-scroll`、`.briefing-history-list`、`.topic-timeline-scroll`、`.reader-outline-list`、`.cp-list`、`.settings-nav-list`）强制启用对称滚动条槽位（`scrollbar-gutter: stable both-edges`）以消除仅右侧留白的不对称视觉偏移；同时对齐 **WCAG 1.4.11 非文本控件边框对比度**并由 `uiStyleConsistency.test.ts` 在 CI 中持续守护。
- **浅色主题对比度、墨水屏弱化样式与 24px 最小触控目标校准（PR #268，`9a77cae`）**：系统校准浅色主题下的次要文字与分割线对比度、微调墨水屏模式下的弱化（muted）元素可读性，并将紧凑交互控件统一校准至满足 WCAG 2.2 SC 2.5.8 要求的 **`24px` 最小目标尺寸**，兼顾信息密度与点击/触控准确性。

---

## 6. 常见故障排查

| 症状 | 常见原因 | 排查与解决方法 |
| --- | --- | --- |
| 开启 E-Ink 模式后文章插图变成黑白，想临时看原图颜色 | 默认开启了 `monoImages: true`（哑光单色配图） | 打开顶部工具栏的 E-Ink 控制面板，关闭「哑光单色配图」开关即可恢复彩色插图 |
| E-Ink 模式下画面过暗或偏黄 | 亮度滑块低于 `75%`（压暗层生效）或色温高于 `30%`（暖光层生效） | 在 `EinkControlPopover` 中将亮度回调至 `80`、色温回调至 `25`，或直接点击 **Reset** 恢复默认值 |
| 切换到 `obsidian-nocturne` 后感觉整体变暗 | 该精选主题声明了 `darkFirst: true`（深色优先设计） | 属于预期设计；如需浅色衬线印刷体验，可切换至 `broadsheet-print` 或 `botanical-study` |
| macOS 拖拽窗口边缘时短暂看到旧底色 | 系统主题切换刚完成尚未重绘 | 正常情况下 `set_native_backing` 会在切换瞬间同步 `WKWebView` 与 `NSWindow` 底色；若系统刚从休眠恢复，重新切换一次主题即可强制刷新原生背板 |
| 重启应用后 E-Ink 自定义设置未保留 | 浏览器/WebView 本地存储被清理 | 检查 `localStorage` 中 `papr-eink-mode-v1` 键是否可正常读写 |
