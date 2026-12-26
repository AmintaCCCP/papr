# 自定义快捷键、自定义 CSS 安全模式与免费翻译降级链指南（Shortcuts & Translation）

本指南覆盖 Papr 桌面端的人机交互定制与翻译高可用子系统（合入于 PR #236 与 PR #237，基准提交 `61f1d24`）：
1. **桌面端自定义键盘快捷键与 WCAG 2.1.4 三档无障碍模式**（`src/lib/shortcuts.ts`、`src/store.ts`、`src/components/SettingsDialog.tsx`、`src/components/ShortcutsOverlay.tsx`）
2. **自定义 CSS 实时注入、256 KiB 体积护栏与 `?safeCss=1` 安全恢复模式**（`src/store.ts`、`src/App.tsx`）
3. **四端点免密钥免费翻译自动降级链与每端点冷却熔断器**（`src-tauri/src/translate.rs`）

---

## 1. 概述与设计原则

- **遵循 WCAG 2.2 SC 2.1.4（字符键快捷键）**：语音输入用户或依赖辅助技术的读者容易误触单字符快捷键。Papr 将全部 16 个单字符 / `Shift`+字符快捷键纳入统一门控，支持在「单键直触（`single`）」「需配合 Alt/Option（`alt`）」「完全关闭单字符键（`off`）」三档间即时切换，同时允许逐动作改键或单独禁用（`null`）。
- **可控、可恢复的自定义样式注入**：用户可在设置中实时编写或导入 `.css` 文件定制界面外观，受 `256 KiB` UTF-8 体积上限与 NUL 字符净化保护；即便误写了隐藏设置入口的破坏性样式，也可随时通过 URL 参数 `?safeCss=1` 一键绕过注入并恢复编辑。
- **免密钥翻译零单点故障**：Google、Bing、DeepL 等免密钥公共翻译端点存在偶发限流或地域波动。Papr 内置 4 端点有序降级链与进程内每端点熔断冷却器，在单个端点返回 `429` / 超时 / 失败时自动顺延至下一可用端点，避免用户在阅读双语文章时频繁遭遇中断。

---

## 2. 状态机与决策流程图（Mermaid）

### 图 1：键盘事件经 WCAG 2.1.4 门控与自定义覆盖分发流程

```mermaid
flowchart TB
    KEY["收到浏览器 KeyboardEvent"] --> EDIT{"焦点位于输入框 / textarea /<br/>contentEditable 或弹窗拦截？"}
    EDIT -->|"是"| IGNORE["放行原生输入，不触发阅读器快捷键"]
    EDIT -->|"否"| LOAD["读取 pref.shortcutOverrides 覆盖表<br/>与 characterShortcutsMode (single / alt / off)"]
    LOAD --> LOOKUP{"目标动作存在自定义覆盖？"}
    LOOKUP -->|"覆盖值为 null（已禁用）"| DROP["跳过该动作"]
    LOOKUP -->|"存在自定义组合键"| MATCHCUSTOM["按自定义按键序列匹配<br/>（跨动作冲突由 findShortcutConflicts 预警）"]
    LOOKUP -->|"未覆盖（使用默认键）"| ISCHAR{"属于 16 个单字符快捷键<br/>(isCharacterShortcut == true)？"}
    ISCHAR -->|"否（Mod/Alt/Esc 等组合键）"| MATCHDEF["按默认组合键匹配执行"]
    ISCHAR -->|"是"| WCAG{"characterShortcutsMode 门控"}
    WCAG -->|"single"| SINGLE["直接匹配单字符 / Shift+字符"]
    WCAG -->|"alt"| ALT["要求同时按下 Alt / Option<br/>并优先比对物理 KeyboardEvent.code"]
    WCAG -->|"off"| DROP
    MATCHCUSTOM --> EXEC["分发执行对应阅读器 / 全局动作"]
    MATCHDEF --> EXEC
    SINGLE --> EXEC
    ALT --> EXEC
```

### 图 2：免费翻译端点优先级选择、冷却熔断与自动降级恢复流程

```mermaid
flowchart TB
    REQ["收到免密钥翻译请求<br/>(Backend: Google / Bing / DeepL)"] --> ORDER["fallback_order(backend)<br/>用户所选引擎置首，其余按<br/>Google(clients5) → Google(googleapis) → Bing → DeepL 补齐"]
    ORDER --> PICK["按顺序遍历 4 个 FreeEndpoint"]
    PICK --> COOL{"EndpointCircuitBreaker<br/>该端点处于冷却中？"}
    COOL -->|"是（未到期）"| NEXT["跳过当前端点，检查下一个"]
    COOL -->|"否（可用）"| CALL["发起翻译请求"]
    CALL -->|"成功"| RESET["清零 consecutive_failures<br/>清除 cooldown_until · 返回译文"]
    CALL -->|"失败 / 429 / 超时"| TRIP["累加 consecutive_failures<br/>计算冷却时长：<br/>有 Retry-After 则钳制至 ≤ MAX_RETRY_AFTER (24h)<br/>否则应用 DEFAULT_COOLDOWN (300s)"]
    TRIP --> NEXT
    NEXT --> MORE{"链中仍有未尝试且未冷却端点？"}
    MORE -->|"是"| PICK
    MORE -->|"否"| ALLCOOL{"全部 4 个端点均处于冷却中？"}
    ALLCOOL -->|"是"| PROBE["选取剩余冷却时间最短的端点<br/>执行单次恢复探测"]
    PROBE -->|"探测成功"| RESET
    PROBE -->|"探测仍失败"| FAIL["更新冷却窗口并返回汇总错误"]
    ALLCOOL -->|"否（均已尝试失败）"| FAIL
```

---

## 3. 自定义键盘快捷键与 WCAG 2.1.4 无障碍模式

### 3.1 6 大分类与 24 个动作总览（`src/lib/shortcuts.ts`）

Papr 在 `SHORTCUT_GROUPS` 中将桌面端 **24 个核心快捷键**划分为 6 大分类，其中 **16 个**标记为 `isCharacterShortcut: true`（受 WCAG 2.1.4 单字符门控管理）：

| 分类（`ShortcutCategoryId`） | 动作 ID（默认按键） | 字符键数 |
| --- | --- | --- |
| **`navigation`（导航，6 项）** | `next-article`（`J`）、`prev-article`（`K`）、`open-in-browser`（`O`）、`toggle-read`（`U`）、`citation-back`（`Alt+Left`）、`exit-focus`（`Esc`） | 4 |
| **`actions`（文章操作，4 项）** | `star`（`S`）、`read-later`（`B`）、`ai-summary`（`I`）、`mark-all-read`（`Shift+A`） | 4 |
| **`view`（视图与外观，3 项）** | `focus-reading`（`F`）、`hide-read`（`V`）、`toggle-theme`（`Shift+D`） | 3 |
| **`triage`（AI 分诊，3 项）** | `triage-filter`（`Alt+1–4`）、`triage-rescue`（`Shift+R`）、`triage-drawer`（`Alt+D`） | 1 |
| **`topics`（关注话题，2 项）** | `topic-view-mode`（`T`）、`topic-pin-milestone`（`M`） | 2 |
| **`global`（全局，6 项）** | `command-palette`（`Mod+K`）、`ai-chat`（`Mod+J`）、`refresh-all`（`Mod+R`）、`add-feed`（`A`）、`open-settings`（`Mod+,`）、`keyboard-shortcuts`（`?`） | 2 |

### 3.2 WCAG 2.1.4 三档单字符模式（`characterShortcutsMode`）

| 模式值 | 行为说明 | 适用人群 |
| --- | --- | --- |
| **`single`**（默认） | 16 个单字符 / `Shift`+字符快捷键直接生效 | 习惯 Vim / 传统 RSS 阅读器高频单键操作的用户 |
| **`alt`** | 16 个单字符快捷键自动要求附加 `Alt` / `Option` 修饰键，并基于物理 `KeyboardEvent.code` 匹配，避免 macOS Option 死键或非美式键盘布局失效 | 既希望保留快捷操作，又需防止单键误触的用户 |
| **`off`** | 完全禁用 16 个默认单字符快捷键；`Mod+K`、`Mod+R`、`Alt+Left`、`Esc` 等带修饰键或功能键的快捷键保持可用 | 语音听写用户及对单字符热键敏感的无障碍场景 |

### 3.3 实时录制、单动作禁用、冲突检测与持久化

- **持久化键**：自定义映射保存在 `localStorage` 的 **`pref.shortcutOverrides`**（常量 `SHORTCUT_OVERRIDES_STORAGE_KEY`）；当所有动作均恢复默认时自动移除该键，保持存储整洁。
- **实时按键录制与单动作禁用**：在「设置 → 快捷键」中点击任意可定制动作即可进入录制态，按下目标组合键实时生效；也可将单个动作显式设为 **`null`** 单独禁用，而不影响其他快捷键。
- **跨动作冲突检测（`findShortcutConflicts`）**：设置界面与覆盖校验会自动检测是否存在多个动作绑定到同一按键组合，高亮提示冲突以便及时调整。
- **`?` 快捷键浮层实时联动**：`ShortcutsOverlay.tsx` 读取同一份 `SHORTCUT_GROUPS`、当前 `pref.shortcutOverrides` 与 `characterShortcutsMode`，实时渲染改键后的真实按键标签、已禁用状态以及 `Alt` 模式下的修饰键提示。

---

## 4. 自定义 CSS 注入与 `?safeCss=1` 安全恢复模式

### 4.1 存储键、体积限制与净化机制（`src/store.ts`）

| 常量 / 配置键 | 值 / 规则 | 说明 |
| --- | --- | --- |
| **`CUSTOM_CSS_STORAGE_KEY`** | `"customCss"` | 持久化用户编写或导入的自定义样式表正文 |
| **`CUSTOM_CSS_ENABLED_STORAGE_KEY`** | `"customCssEnabled"` | 控制是否启用自定义 CSS 注入的总开关 |
| **`CUSTOM_CSS_MAX_BYTES`** | `262_144`（**256 KiB**） | 按 `utf8ByteLength` 严格校验 UTF-8 字节体积；超限时返回 `{ ok: false, reason: "too-large" }` 拒绝保存 |
| **`sanitizeCustomCss`** | 剥离全部 `\0`（NUL）字符 | 保存与加载时统一清理空字节，防止异常字符破坏样式解析或存储 |

### 4.2 实时注入、`.css` 文件导入与 `?safeCss=1` 紧急恢复（`src/App.tsx`）

- **实时注入**：当 `customCssEnabled` 为真且未处于安全模式时，`App.tsx` 在 `document.head` 中创建或更新 `<style id="papr-custom-css">` 标签写入清洗后的 CSS；关闭开关或清空内容时立即移除该标签。
- **导入本地 `.css` 文件**：设置页支持直接选取本地 `.css` 样式文件导入编辑器，导入前同样执行 NUL 净化与 `256 KiB` UTF-8 体积检查。
- **样式破坏界面时的安全恢复步骤**：
  1. 若自定义 CSS 误将界面隐藏（如 `* { display: none; }` 或遮挡了设置按钮），无需清空全部应用数据；
  2. 在地址栏或启动 URL 中追加查询参数 **`?safeCss=1`** 重新加载界面；
  3. `App.tsx` 检测到 `URLSearchParams(window.location.search).get("safeCss") === "1"` 后，会强制跳过 `<style id="papr-custom-css">` 注入并移除已有标签；
  4. 此时界面恢复默认样式，进入「设置 → 外观 → 自定义 CSS」修正或关闭样式表，随后去掉 `?safeCss=1` 即可恢复正常使用。

---

## 5. 免费翻译自动降级链与每端点冷却熔断器（`src-tauri/src/translate.rs`）

### 5.1 四个免密钥端点与有序降级策略（`fallback_order`）

| 端点枚举（`FreeEndpoint`） | 展示名称（`label`） | 角色说明 |
| --- | --- | --- |
| `GooglePrimary` | **`Google (clients5)`** | `https://clients5.google.com/translate_a/t`（Google 主端点） |
| `GoogleMirror` | **`Google (googleapis)`** | `https://translate.googleapis.com/translate_a/t`（Google 镜像端点） |
| `Bing` | **`Bing`** | Bing / Edge 免密钥翻译端点 |
| `Deepl` | **`DeepL`** | DeepL 免密钥翻译端点 |

`fallback_order(backend)` 始终将**用户选定的引擎放在第一位**，其余端点按 `Google (clients5) → Google (googleapis) → Bing → DeepL` 顺序自动补齐：
- 选择 **Google**：`Google (clients5)` → `Google (googleapis)` → `Bing` → `DeepL`
- 选择 **Bing**：`Bing` → `Google (clients5)` → `Google (googleapis)` → `DeepL`
- 选择 **DeepL**：`DeepL` → `Google (clients5)` → `Google (googleapis)` → `Bing`

> 注：当用户选择 LLM 翻译（`Backend::Llm`）时，文章按整段 HTML 批次发送至所配置的大模型，不走此四端点免密钥文本段降级链。

### 5.2 每端点冷却熔断器（`EndpointCircuitBreaker`）

| 源码常量 / 状态字段 | 值 / 类型 | 作用说明 |
| --- | --- | --- |
| **`DEFAULT_COOLDOWN`** | **`300s`（5 分钟）** | 端点请求失败且上游未提供有效 `Retry-After` 响应头时的默认冷却时长 |
| **`MAX_RETRY_AFTER`** | **`24h`（86,400 秒）** | 解析上游 `Retry-After` 响应头时的上限钳制，防止异常或恶意长冷却头永久锁死端点 |
| **`EndpointState.consecutive_failures`** | `u32` | 记录该端点连续失败次数；一旦任意请求或探测成功立即清零 |
| **`EndpointState.cooldown_until`** | `Option<Instant>` | 进程内单调时钟冷却截止时间；到期前新请求自动跳过该端点 |

- **全端点冷却时的最短剩余冷却探测**：如果 4 个免费端点全部进入冷却状态，调度逻辑不会直接无限期拒绝，而是挑出**剩余冷却时间最短**的那个端点发起单次恢复探测；若恢复成功则立即清零其熔断状态并返回译文，否则刷新其冷却时间并返回明确的失败诊断信息。

---

## 6. 常见错误与排查清单

| 现象 / 报错 | 常见原因 | 排查与解决方法 |
| --- | --- | --- |
| 按 `J` / `K` / `S` / `?` 等单字符快捷键无反应 | 当前 `characterShortcutsMode` 被设为 `alt` 或 `off`，或该动作在 `pref.shortcutOverrides` 中被设为 `null`（已禁用），或焦点正停留在输入框内 | 点击文章区域移出输入焦点；在「设置 → 快捷键」检查单字符模式（切回 `single` 或配合 `Alt`/`Option` 使用）及该动作是否被禁用 |
| 自定义快捷键提示冲突或触发了错误操作 | 两个动作被绑定到了相同的按键组合 | 在设置页查看 `findShortcutConflicts` 标红的冲突项，修改其中一项或点击重置默认键位 |
| 导入或保存自定义 CSS 失败（提示体积过大） | CSS 文件 UTF-8 编码体积超过 `CUSTOM_CSS_MAX_BYTES`（`262,144` 字节 / `256 KiB`） | 移除内嵌的超大 Base64 图片/字体，或精简未使用的样式规则后重新保存 |
| 自定义 CSS 导致按钮不可见、页面空白或无法打开设置 | 编写了过于宽泛的选择器（如全局 `display: none` 或负 `z-index`） | 在地址栏附加 **`?safeCss=1`** 重新加载页面以绕过 `<style id="papr-custom-css">` 注入，随后在设置中修复或关闭自定义 CSS |
| 免费翻译日志提示切换到其他引擎（如选中 Google 却由 Bing 返回） | 首选端点触发限流或网络异常，被 `EndpointCircuitBreaker` 冷却 `300s`（或按 `Retry-After` 冷却，上限 `24h`）并自动降级至下一端点 | 属预期高可用保护行为，无需人工干预；冷却结束后会自动恢复优先使用首选引擎 |
| 全部 4 个免费翻译端点均报失败 | 本机网络离线、代理配置异常，或短时间内大批量翻译触发全部公共端点限流 | 检查网络连接与代理设置；高频长文翻译建议在设置中切换至 LLM 翻译（如 DeepSeek 或本地 Ollama）以获得更稳定的配额 |
