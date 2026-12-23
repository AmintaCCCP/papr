# 自定义脚本订阅源指南（Custom Script Feeds）

Papr 内置沙箱化本地自定义脚本源运行器（`crates/papr-core/src/ingestion/custom_script.rs`），允许用户使用 **Python、Node.js、Shell、PowerShell 或 Ruby** 编写本地采集脚本，将任意非标准网页、内部接口或本地数据源转换为标准 **RSS、Atom 或 JSON Feed 1.1**，并通过标准输出（`stdout`）无缝接入 Papr 的定时刷新、HTML 清洗、规则引擎与主题归类管线。

---

## 1. 概述与前置条件

### 默认关闭的安全门控

出于本地执行安全考虑，所有自定义脚本执行（包括预览与后台定时刷新）默认处于关闭状态，受 SQLite 设置键 **`custom_scripts_enabled`**（默认 `false`）统一控制。

### 启用前准备

1. 在设置页开启 **启用本地自定义脚本源**（将 `custom_scripts_enabled` 设为开启）。
2. 将脚本文件放入 Papr 应用数据目录下的专属 **`scripts/`** 目录（`app_data_dir/scripts/`）。
3. 确保对应语言的解释器位于系统 `PATH` 中（如 `python3` / `python`、`node`、`sh`、`pwsh` / `powershell`、`ruby`）。

---

## 2. 脚本校验与沙箱执行流程图

```mermaid
flowchart TD
    REQ["触发执行<br/>预览（preview_custom_script_feed）或定时刷新"] --> GATE{"custom_scripts_enabled<br/>是否为 true？"}
    GATE -->|"否"| DENY["拒绝执行（需先在设置中显式启用）"]
    GATE -->|"是"| VALID["validate_config<br/>校验相对路径 · 超时 1-60s（默认 30s）· split_args 引号配对"]
    VALID --> CANON["resolve_script_path<br/>规范化 scripts_dir 与脚本路径<br/>拦截 .. / 绝对路径 / 指向目录外的符号链接"]
    CANON --> CMD["build_command（不经过 Shell）<br/>按扩展名直接调用 PATH 解释器<br/>.py / .sh / .ps1 / .js / .rb<br/>stdin = null · cwd = scripts_dir · 独立进程组"]
    CMD --> RACE["并发采集输出并计时"]
    RACE --> OUTLIM{"stdout > 5 MiB？"}
    OUTLIM -->|"是"| KILL1["kill_process_group 终止整个进程组<br/>返回 customScriptOutputTooLarge"]
    OUTLIM -->|"否"| TIMEOUT{"超过 timeout_secs？"}
    TIMEOUT -->|"是"| KILL2["kill_process_group 终止整个进程组<br/>返回超时错误"]
    TIMEOUT -->|"否"| EXIT{"退出码 == 0？"}
    EXIT -->|"否"| ERR["截断 stderr 至 4 KiB<br/>返回 customScriptFailed"]
    EXIT -->|"是"| PARSE["feed-rs 解析 RSS / Atom / JSON Feed 1.1"]
    PARSE --> SANITIZE["FeedSanitizer 清洗 HTML 正文"]
    SANITIZE --> OUT["预览返回最多 5 条样本<br/>或按批量事务写入 SQLite 并匹配规则/话题"]
```

---

## 3. 安全边界、解释器映射与硬性配额

### 3.1 目录与路径边界

- **严格限定在 `scripts/` 目录内**：`resolve_script_path` 会对 `scripts_dir` 与目标脚本同时调用 `std::fs::canonicalize`，确保最终物理文件严格位于 `scripts_dir` 子树内且为普通文件。
- **拦截规则**：拒绝空路径、包含空字节（`\0`）、以 `/` 或 `\` 开头的绝对路径、包含 `..` 的路径穿越，以及解析后指向 `scripts_dir` 外部的符号链接；在列表展示（`list_scripts`）中也会自动跳过隐藏文件、目录与越界符号链接。
- **不嵌入宿主机路径**：持久化到 `feeds.feed_url` 的订阅地址采用合成协议 **`custom-script://`**，绝不暴露宿主机绝对路径：
  - 无参数：`custom-script://<percent_encoded_script_name>`
  - 带参数：`custom-script://<percent_encoded_script_name>?args=<percent_encoded_args>`

### 3.2 支持的扩展名与解释器调用（无 Shell 注入）

运行器通过 `tokio::process::Command` 直接调用 `PATH` 上的解释器并传入参数数组，**绝不通过 `/bin/sh -c` 或 `cmd /c` 拼接命令行**，从根本上避免命令注入。

| 脚本扩展名 | macOS / Linux 调用方式 | Windows 调用方式 |
| --- | --- | --- |
| `.py` | `python3 <script_path> [args...]` | `python <script_path> [args...]` |
| `.sh` | `sh <script_path> [args...]` | `sh <script_path> [args...]` |
| `.ps1` | `pwsh -NoProfile -NonInteractive -File <script_path> [args...]` | `powershell -NoProfile -NonInteractive -File <script_path> [args...]` |
| `.js` | `node <script_path> [args...]` | `node <script_path> [args...]` |
| `.rb` | `ruby <script_path> [args...]` | `ruby <script_path> [args...]` |

- **参数拆分规则（`split_args`）**：支持空白分隔、单引号 `'...'`、双引号 `"..."` 及双引号内/外的反斜杠 `\` 转义；若出现未闭合引号、悬空转义符或 `\0` 字符，将在保存/执行前直接返回 `customScriptInvalidArgs`。
- **子进程隔离**：工作目录固定为 `scripts_dir`，`stdin` 绑定为 `Stdio::null()`，Unix 平台通过 `process_group(0)` 为脚本创建独立进程组，触发超时或输出超限时连同所有孙进程一并终止。

### 3.3 硬性执行配额（不可绕过）

| 配额项 | 常量名 | 数值 | 说明 |
| --- | --- | --- | --- |
| 默认超时 | `DEFAULT_TIMEOUT_SECS` | `30s` | 配置为 `0` 或留空时使用 |
| 允许超时范围 | `MIN_TIMEOUT_SECS` .. `MAX_TIMEOUT_SECS` | `1s` – `60s` | 超出范围返回 `customScriptInvalidTimeout` |
| `stdout` 最大字节 | `MAX_STDOUT_BYTES` | `5 MiB`（`5 * 1024 * 1024`） | 超出后立即终止进程组，防止内存耗尽 |
| `stderr` 截断上限 | `MAX_STDERR_BYTES` | `4 KiB`（`4 * 1024`） | 非零退出时保留前 4 KiB 用于错误诊断 |
| 预览返回条数上限 | `MAX_PREVIEW_SAMPLES` | `5` 条 | 添加源对话框测试预览时最多展示 5 条样本 |

---

## 4. `stdout` 输出契约与内置模板

脚本必须向 `stdout` 输出合法的 **JSON Feed 1.1**、**RSS 2.0** 或 **Atom** 文档（日志与调试信息请输出到 `stderr`），返回退出码 `0`。Papr 前端内置了三种可直接复制的起步模板（`src/components/CustomScriptGuide.tsx`），均示范如何接收 `--limit` 等自定义参数：

### 4.1 Python 模板（`my_feed.py` · JSON Feed 1.1）

```python
#!/usr/bin/env python3
import json
import sys

limit = 10
if "--limit" in sys.argv:
    idx = sys.argv.index("--limit")
    if idx + 1 < len(sys.argv):
        limit = max(1, int(sys.argv[idx + 1]))

items = [
    {
        "id": "item-1",
        "url": "https://example.com/posts/1",
        "title": "Hello from Papr Custom Script",
        "content_html": "<p>Generated via JSON Feed on stdout.</p>",
        "date_published": "2026-01-01T00:00:00Z",
    }
][:limit]

print(json.dumps({
    "version": "https://jsonfeed.org/version/1.1",
    "title": "My Custom Feed",
    "home_page_url": "https://example.com",
    "items": items,
}, ensure_ascii=False))
```

### 4.2 Node.js 模板（`my_feed.js` · JSON Feed 1.1）

```javascript
#!/usr/bin/env node
const args = process.argv.slice(2);
const limitIdx = args.indexOf("--limit");
const limit =
  limitIdx !== -1 && args[limitIdx + 1]
    ? Math.max(1, Number.parseInt(args[limitIdx + 1], 10) || 10)
    : 10;

const items = [
  {
    id: "item-1",
    url: "https://example.com/posts/1",
    title: "Hello from Papr Custom Script",
    content_html: "<p>Generated via JSON Feed on stdout.</p>",
    date_published: "2026-01-01T00:00:00Z",
  },
].slice(0, limit);

console.log(JSON.stringify({
  version: "https://jsonfeed.org/version/1.1",
  title: "My Custom Feed",
  home_page_url: "https://example.com",
  items,
}));
```

### 4.3 Shell 模板（`my_feed.sh` · RSS 2.0）

```sh
#!/bin/sh
cat <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>My Custom Feed</title>
    <link>https://example.com</link>
    <description>Generated from a local shell script</description>
    <item>
      <guid>item-1</guid>
      <title>Hello from Papr Custom Script</title>
      <link>https://example.com/posts/1</link>
      <description><![CDATA[<p>Generated via RSS 2.0 on stdout.</p>]]></description>
      <pubDate>Thu, 01 Jan 2026 00:00:00 GMT</pubDate>
    </item>
  </channel>
</rss>
EOF
```

### 4.4 配置与管理入口

- **列表发现**：`list_custom_scripts` 扫描 `scripts/` 目录下的合法脚本。
- **预览测试**：`preview_custom_script_feed` 运行脚本并返回 Feed 元数据与最多 5 条解析样本。
- **订阅与修改**：`add_custom_script_feed` 创建 `custom-script://` 订阅源；后续可通过 `get_custom_script_config` / `update_custom_script_config` 调整参数与超时时间。

---

## 5. 常见错误与排查清单

| 错误码 | 触发原因 | 排查与解决方法 |
| --- | --- | --- |
| 脚本未执行 / 提示未启用 | `custom_scripts_enabled` 处于默认的 `false` 状态 | 前往设置开启本地自定义脚本源开关后再预览或刷新 |
| `customScriptPathInvalid` | 脚本名包含 `..`、绝对路径、空字节，或符号链接指向 `scripts/` 目录外 | 仅填写相对于 `scripts/` 目录的文件名（如 `my_feed.py`），勿使用越界符号链接 |
| `customScriptNotFound` | `scripts/` 目录不存在或目标文件未放入该目录 | 将脚本保存至应用数据目录下的 `scripts/` 文件夹，注意不要使用隐藏文件名（`.` 开头） |
| `customScriptInvalidTimeout` | 超时秒数小于 `1` 或大于 `60` | 将超时设置为 `1` 到 `60` 之间的整数（留空或 `0` 自动回退 `30s`） |
| `customScriptInvalidArgs` | 参数字符串中存在未闭合的单/双引号或悬空 `\` | 检查参数引号是否成对闭合 |
| `customScriptSpawnFailed` | 系统 `PATH` 中找不到对应解释器（如 `python3`、`node`） | 在终端验证对应命令可用；桌面应用启动环境变量可能与交互式 Shell 不同，建议将解释器安装在标准系统路径 |
| `customScriptOutputTooLarge` | 脚本 `stdout` 输出超过 `5 MiB` | 使用 `--limit` 控制单次抓取条目数，或仅输出摘要/必要正文，避免输出内联 Base64 大图 |
| `customScriptFailed` | 脚本以非零状态码退出或解析失败 | 查看返回的 `stderr` 截断信息（最多 4 KiB）；确认脚本没有向 `stdout` 打印调试 `print`/`console.log`，避免污染 JSON/XML 格式 |
