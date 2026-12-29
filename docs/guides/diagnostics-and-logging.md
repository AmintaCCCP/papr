# 诊断日志采集、严格脱敏与一键导出指南（Diagnostics & Logging）

本指南覆盖 Papr 的诊断日志与隐私脱敏导出子系统（合入于 PR #253 / PR #257，并同步 PR #294 / PR #296 / PR #297 能力至基准提交 `941a59f`）：
1. **无 UI 诊断缓冲与严格脱敏引擎**（`crates/papr-core/src/diagnostics.rs`）
2. **桌面端日志捕获、报告组装与安全导出**（`src-tauri/src/diagnostics.rs`、`src-tauri/src/commands.rs`）
3. **前端双入口一键导出、结构化错误码国际化与订阅源健康诊断联动**（`src/lib/diagnostics.ts`、`src/lib/feedHealthDiagnostics.ts`、`src/components/DiagnosticExportSection.tsx`、`src/components/FeedHealthDialog.tsx`）

---

## 1. 概述与前端双入口

当订阅源抓取失败、AI 流水线中断或运行环境异常时，Papr 提供开箱即用的结构化诊断报告导出能力，并在采集、缓冲、日志输出与文件落盘全链路执行严格 `[REDACTED]` 脱敏，确保导出的排障文件不包含任何明文 API Key、Cookie、认证头、代理密码或带凭据 URL。

### 双入口位置与前置条件

- **入口 1：设置页 → 通用 / 高级诊断分区**（`src/components/DiagnosticExportSection.tsx`）
  - 展示当前缓冲区实时概览（订阅源健康计数、近期抓取/流水线/运行时错误计数、已缓冲事件条数与体积），支持一键导出 **JSON**（结构化排障包）或 **TXT**（人类可读纯文本日志）。
- **入口 2：订阅源健康审计弹窗快速导出与结构化健康诊断（PR #294 / PR #297）**（`src/components/FeedHealthDialog.tsx`、`src/lib/feedHealthDiagnostics.ts`）
  - 在排查失效、滞后或高噪订阅源时，`feedHealthDiagnostics.ts` 自动将抓取失败错误归类为 **`not_found`、`rate_limited`、`timeout_network`、`parse_error`、`tls_ssl`、`other`** 6 类（附 `permanent` / `transient` / `format` 严重度与中/日/英三语排查建议，支持按类别筛选芯片与原始错误折叠切换）；需要深入分析或提交排障包时，可直接从健康弹窗顶部唤起同一脱敏导出链路，无需离开当前排障上下文。
- **结构化错误码国际化迁移（PR #296）**：后端 `AppError::code` / `AppError::coded_detail` 产出的标准化错误码统一映射至 `src/locales/{en,zh,ja}.json` 的 `error.*` 命名空间，前端展示清晰可读的本地化错误说明，而底层原始脱敏错误详情仍完整保留在诊断缓冲与导出的 JSON/TXT 报告中。
- **运行环境前置条件**：诊断摘要读取与文件导出依赖 Tauri 桌面宿主 IPC（`get_diagnostic_summary` / `export_diagnostic_report`）及原生保存对话框（`save_text_file`），仅在桌面端运行时可用；在纯浏览器或移动端 Web 环境下调用将被前端明确拦截并提示受限。

---

## 2. 端到端架构与数据流（Mermaid 流程图）

```mermaid
flowchart TB
    subgraph Capture["阶段 1：桌面端日志捕获（src-tauri/src/diagnostics.rs）"]
        INIT["应用启动调用 init_logger()<br/>注册全局 DiagnosticLogger（最大级别 Info）"] --> FILTER{"日志过滤规则<br/>should_capture"}
        FILTER -->|"Error / Warn（全模块）<br/>或 Info（papr* 前缀）"| GUARD["线程局部防重入守卫<br/>ReentrancyGuard::try_enter"]
        FILTER -->|"Debug / Trace 或第三方 Info"| DROP["忽略不入缓冲"]
        GUARD -->|"防递归重入通过"| CLASS["classify_target 归类<br/>AiPipeline / Dedup / Fulltext / Runtime"]
    end

    subgraph CoreEngine["阶段 2：有界环形缓冲与严格脱敏引擎（crates/papr-core/src/diagnostics.rs）"]
        CLASS --> CAP["预处理截断护栏<br/>PRE_REDACT_CAP_BYTES = 64 KiB"]
        CAP --> REDACT["严格脱敏管线<br/>redact_text / redact_url / redact_proxy_url / redact_header<br/>敏感值统一替换为 [REDACTED]"]
        REDACT --> TRUNC["单字段 UTF-8 字符边界安全截断<br/>MAX_DIAGNOSTIC_FIELD_BYTES = 4096 B<br/>超长追加 …[truncated]"]
        TRUNC --> RING["有界环形缓冲 DiagnosticBuffer<br/>上限 800 条 / 总字节 ≤ 512 KiB<br/>超限时 FIFO 淘汰最早事件"]
        REDACT -->|"Error / Warn（或 Debug 构建）"| STDERR["脱敏后同步输出至 stderr"]
    end

    subgraph Report["阶段 3：报告组装与双格式渲染（src-tauri/src/diagnostics.rs）"]
        REQ["前端触发 export_diagnostic_report(format)"] --> BUILD["build_diagnostic_report(state)<br/>聚合应用环境、脱敏设置快照、SQLite 失败源<br/>本地引擎状态与环形缓冲事件"]
        BUILD --> RENDER{"渲染格式选择"}
        RENDER -->|"json"| JSON["DiagnosticReport JSON<br/>schemaVersion = 1"]
        RENDER -->|"txt"| TXT["人类可读纯文本报告<br/>（.txt / .log）"]
    end

    subgraph Persist["阶段 4：前端原生保存落盘（src/lib/diagnostics.ts）"]
        JSON --> FE["exportAndSaveDiagnosticReport<br/>规范化建议文件名（resolveFilename）"]
        TXT --> FE
        FE --> DIALOG["调用原生保存对话框 saveTextFile<br/>由用户显式选择目标路径落盘"]
    end
```

---

## 3. 核心常量与容量护栏表

所有诊断容量与截断常量均定义于 `crates/papr-core/src/diagnostics.rs`，确保在高频抓取失败或超大响应体场景下内存占用严格有界且不会卡死日志管线：

| 源码常量 | 数值 | 职责与护栏说明 |
| --- | --- | --- |
| **`DIAGNOSTIC_SCHEMA_VERSION`** | `1` | 诊断报告 JSON 顶层结构版本号（`DiagnosticReport`），用于后续结构演进兼容 |
| **`DEFAULT_DIAGNOSTIC_BUFFER_CAPACITY`** | `800` 条 | 内存环形缓冲 `DiagnosticBuffer` 默认最多保留的事件条数，超出后按 FIFO 淘汰最早记录 |
| **`MAX_DIAGNOSTIC_BUFFER_BYTES`** | `512 KiB`（`512 * 1024`） | 缓冲区所有事件累计占用的总字节上限，防止长文本事件堆积导致内存膨胀 |
| **`MAX_DIAGNOSTIC_FIELD_BYTES`** | `4096` 字节 | 单条诊断事件或失败源条目的任意文本字段最大保留长度（按 UTF-8 字符边界安全截断） |
| **`PRE_REDACT_CAP_BYTES`** | `64 KiB`（`64 * 1024`） | 执行脱敏正则前的预处理字节上限，防止数 MB 级错误 HTML 页面拖慢日志线程，同时保障保留前缀内的敏感信息被完整脱敏 |
| **`TRUNCATED_SUFFIX`** | `"…[truncated]"` | 字段长度超过 `MAX_DIAGNOSTIC_FIELD_BYTES` 时在末尾追加的截断标记 |
| **`REDACTED_PLACEHOLDER`** | `"[REDACTED]"` | 全链路日志、URL、请求头与导出报告中统一的敏感信息替换占位符 |

---

## 4. 严格脱敏引擎与路径安全规则

### 4.1 多层脱敏函数矩阵（`crates/papr-core/src/diagnostics.rs`）

脱敏引擎在**入库缓冲前**与**生成报告时**均严格执行，且对 `stderr` 输出同样仅打印脱敏后的文本：

| 核心函数 | 覆盖范围与脱敏行为 |
| --- | --- |
| **`is_sensitive_key(key)`** | 识别包含 `key`、`token`、`secret`、`password`、`passwd`、`pwd`、`auth`、`cookie`、`session`、`credential`、`bearer`、`api_key`、`smtp` 凭据等敏感语义的键名 |
| **`redact_header(name, value)`** | 对 `Authorization`、`Proxy-Authorization`、`Cookie`、`Set-Cookie`、`X-Api-Key`、`X-Auth-Token` 及任意匹配 `is_sensitive_key` 的 HTTP 请求/响应头值整段替换为 `[REDACTED]` |
| **`redact_url(raw)`** | 保留协议、主机与路径结构以便排障，同时将 URL 内嵌的 `userinfo`（`user:pass@`）以及查询参数中的敏感键值（如 `token=`、`key=`、`sig=`、`auth=` 等）替换为 `[REDACTED]` |
| **`redact_proxy_url(raw)`** | 专门清洗代理配置 URL（HTTP/HTTPS/SOCKS5），剥离内嵌认证凭据并保留代理协议、主机与端口信息 |
| **`redact_text(input)`** | 对自由格式日志与错误堆栈执行多规则扫描，自动抹除 `Bearer ...` / `Basic ...` 令牌、常见云服务 API Key 前缀（如 `sk-`、`sk-ant-`、`ghp_`、`xoxb-` 等）、`key=value` 形式凭据、内嵌凭据 URL 与 Cookie 片段，全部替换为 `[REDACTED]` |

### 4.2 导出安全边界与原生保存落盘（`src-tauri/src/diagnostics.rs`、`src/lib/diagnostics.ts`）

为防止 Webview 触发任意路径写入，诊断报告导出采用**内存渲染 + 原生保存对话框**的安全边界：

- **Webview 零任意路径写入**：`export_diagnostic_report` IPC 命令仅接收格式参数（`"json"` / `"txt"`），在内存中组装并渲染脱敏后的报告内容与建议文件名（`suggestedFilename`），始终返回 `written_path: None`，绝不接受前端传入任意文件系统路径；
- **用户显式确认落盘**：持久化落盘统一交由前端 `src/lib/diagnostics.ts` 规范化建议文件名后调用原生保存对话框 `saveTextFile` 完成，确保写入目标路径完全由用户通过操作系统原生对话框显式选择并确认。

---

## 5. IPC 命令与双格式导出参考

### 5.1 Tauri IPC 命令表（`src-tauri/src/lib.rs`、`src-tauri/src/commands.rs`）

| IPC 命令名 | 参数 | 返回结构 | 核心职责 |
| --- | --- | --- | --- |
| **`get_diagnostic_summary`** | 无 | `DiagnosticSummary` | 返回轻量脱敏概览（订阅源健康统计、近期各类错误计数、缓冲事件数/总字节数、应用版本与平台信息），供设置页与健康弹窗预览 |
| **`export_diagnostic_report`** | `format: "json" \| "txt"` | `DiagnosticExportResult`（`format`、`content`、`byteLen`、`suggestedFilename`、`eventCount`） | 实时组装并渲染完整脱敏报告，返回报告正文与建议文件名，供前端唤起原生保存对话框 |

### 5.2 JSON 与 TXT 导出格式对比

| 维度 | JSON 格式（`.json`） | TXT 格式（`.txt` / `.log`） |
| --- | --- | --- |
| **适用场景** | 自动化分析、脚本解析、提交结构化排障信息 | 直接用文本编辑器快速浏览、粘贴关键日志片段 |
| **结构特征** | 含 `schemaVersion: 1`、环境元数据、脱敏配置摘要、失败订阅源列表、引擎状态与结构化 `events` 数组 | 按分节标题组织的纯文本摘要、失败源清单与按时间排序的 `[LEVEL][category][target] message` 日志行 |
| **脱敏等级** | 100% 经过同一脱敏引擎处理，所有敏感值替换为 `[REDACTED]` | 100% 经过同一脱敏引擎处理，所有敏感值替换为 `[REDACTED]` |
| **默认文件名** | `papr-diagnostics-YYYYMMDD-HHMMSS.json` | `papr-diagnostics-YYYYMMDD-HHMMSS.txt` |

---

## 6. 常见排障清单

| 现象 / 提示 | 原因分析 | 排查与解决方法 |
| --- | --- | --- |
| 在浏览器或移动端点击诊断导出提示不可用 | 诊断日志采集与导出仅在 Tauri 桌面运行时提供 | 请在桌面端应用内打开「设置 → 诊断日志」或「订阅源健康审计」弹窗执行导出 |
| 导出日志中某条错误消息末尾出现 `…[truncated]` | 单条文本字段长度超过了 `MAX_DIAGNOSTIC_FIELD_BYTES`（`4096` 字节）或原始响应超过 `PRE_REDACT_CAP_BYTES`（`64 KiB`） | 属于预期容量护栏，已保留最关键的前部错误信息与脱敏结果，避免超大 HTML 页面撑爆内存 |
| 较早之前的抓取错误在导出报告中找不到了 | 内存环形缓冲达到 `800` 条或 `512 KiB` 上限，触发 FIFO 淘汰；或应用重启后内存缓冲已清空 | 复现问题后立即导出诊断报告；持续性订阅源失败记录仍持久化在 SQLite 中，会随报告的失败源清单一同导出 |
| 报告中的代理地址、API 配置或 URL 参数显示 `[REDACTED]` | 严格脱敏引擎自动屏蔽了敏感键、认证头、Cookie 或 URL 凭据 | 属于预期隐私保护行为，可放心检查并分享导出文件；无需手动二次打码常规凭据字段（但分享前仍建议快速目视确认自定义源名称是否含个人隐私） |
| 导出文件保存失败或被取消 | 在原生保存对话框中取消了保存，或所选目标目录无写入权限 | 重新点击导出，保持默认建议文件名（`.json` 或 `.txt`），并保存到常规可写本地目录 |
