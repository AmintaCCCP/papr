# 无服务器增量云同步指南（Cloud Sync）

Papr 内置无服务器（Serverless）增量同步引擎（`crates/papr-core/src/cloud_sync/`），无需自建专用同步服务，即可通过**本地云盘同步目录**（iCloud Drive、Dropbox、OneDrive、Google Drive、Syncthing 等）或标准 **RFC 4918 WebDAV** 在多台设备之间安全合并订阅、阅读状态、划线、标签与规则。

> **独立性说明**：无服务器云同步的所有配置均保存在独立的 `cloud_sync_*` 设置键下，与现有的 FreshRSS / Miniflux Google Reader API 同步（`freshrss_*`）完全隔离，互不覆盖或干扰。

---

## 1. 概述与前置条件

### 适用场景

- 希望数据完全保留在个人网盘或私有 WebDAV 空间中，不依赖第三方中心化 RSS 后端。
- 需要跨设备同步**便携用户状态**（订阅列表、阅读/星标/稍后阅读状态、划线与批注、标签及自动化规则），同时避免同步体积庞大的文章 HTML 正文、FTS5 全文索引或向量数据。

### 前置条件

1. **云文件夹模式（`folder`）**：本机已安装并登录对应同步客户端（如 iCloud Drive、Dropbox、OneDrive、Google Drive 或 Syncthing），且目标同步目录具备读写权限。Papr 在设置页提供自动检测常见云盘目录（`cloud_sync_detect_folders`）与手动选择目录（`cloud_sync_pick_folder`）能力。
2. **WebDAV 模式（`webdav`）**：拥有支持标准 RFC 4918 方法（`MKCOL`、`PROPFIND`、`HEAD`、`GET`、`PUT`、`MOVE`）的 WebDAV 端点（如 Nextcloud、坚果云、Koofr 或自建 WebDAV），以及对应的用户名与密码 / 应用专用密码。

---

## 2. 同步状态机与工作流程

无服务器增量同步以 `v1/manifest.json` 为顶层协调锚点，配合 HTTP ETag 短路探测与按域 SHA-256 摘要比对，确保空闲同步无需下载未变更的 JSONL 文件，也不会无意义地重写 SQLite 行。

```mermaid
flowchart TD
    START["触发同步（cloud_sync_now）"] --> CONF["读取 cloud_sync_* 配置与本地 domain_hashes"]
    CONF --> PROBE["HEAD 探测 v1/manifest.json ETag"]
    PROBE --> ETAG{"远端 ETag 未变<br/>且本地 5 域哈希均无变化？"}
    ETAG -->|"是"| SKIP["快速跳过（skippedUnchanged = true）<br/>零下载 · 零写入"]
    ETAG -->|"否"| GETM["GET 拉取 v1/manifest.json<br/>（首次同步不存在则初始化空 Manifest）"]
    GETM --> LOOP["逐域检查 5 个 JSONL 域<br/>subscriptions / article_state / highlights / tags / rules"]
    LOOP --> HASHDIFF{"远端域 SHA-256 与<br/>本地上次同步摘要不同？"}
    HASHDIFF -->|"是"| PULL["GET 差量拉取 v1/{domain}.jsonl"]
    HASHDIFF -->|"否"| LOCALONLY["跳过远端下载，仅使用本地快照"]
    PULL --> MERGE["CRDT / LWW + Tombstone 确定性合并<br/>（subscriptions 嵌套路径键 \x1f 与旧版扁平回退合并 /<br/>merge_article_states / ...）"]
    LOCALONLY --> MERGE
    MERGE --> APPLY["应用远端变更至本地 SQLite"]
    APPLY --> CHANGED{"合并后域 SHA-256<br/>与远端 Manifest 不同？"}
    CHANGED -->|"是"| PUT["原子写入 v1/{domain}.jsonl<br/>（本地临时文件重命名 / WebDAV 暂存 MOVE）"]
    CHANGED -->|"否"| NEXT["无需上传该域"]
    PUT --> MANIFEST["更新并原子写入 v1/manifest.json<br/>（含各域最新 sha256、updatedAt、recordCount）"]
    NEXT --> MANIFEST
    MANIFEST --> SAVE["持久化 cloud_sync_last_sync_at、<br/>cloud_sync_last_manifest_etag 与域哈希"]
```

---

## 3. 传输层架构与安全边界

同步引擎通过统一接口 `SyncTransport` 抽象存储操作（`crates/papr-core/src/cloud_sync/transport.rs`），支持两种传输实现：

### 3.1 `LocalFolderTransport`（本地云盘同步目录）

- **支持网盘**：iCloud Drive、Dropbox、OneDrive、Google Drive、Syncthing 或任意本地同步目录。
- **原子写入保障**：每次 `put` 均先写入同级隐藏临时文件（`.<filename>.tmp.<pid>.<random_nonce>`），调用 `sync_all()` 刷盘后再执行 `std::fs::rename` 原子替换目标文件，防止网盘守护进程在写入中途同步到残缺的 JSONL 文件。
- **路径隔离**：`validate_rel_path` 严格校验相对路径组件，拒绝 `..` 或根目录前缀，防止路径逃逸同步根目录。
- **连通性探测**：`test_connection` 会尝试创建根目录并写入/删除临时探针文件 `.papr-probe-<nonce>.tmp` 以验证实际读写权限。

### 3.2 `WebDavTransport`（RFC 4918 WebDAV）

- **默认强制 HTTPS 与 Basic Auth**：凭据通过 `Authorization: Basic ...` 请求头发送，且 URL 校验（`validate_webdav_url`）明确**禁止在 URL 中内嵌用户名或密码**（如 `https://user:pass@host` 会被拒绝），避免凭据意外进入配置日志或错误信息。
- **局域网明文 HTTP 放行规则**：当使用 `http://` 时，必须同时满足以下两个条件，否则会被拦截：
  1. 显式开启设置项 `cloud_sync_webdav_allow_insecure_http`（`true`）；
  2. 目标主机属于本机或局域网主机（`is_local_or_lan_host`：`localhost`、`.localhost`、`.local`、`.lan`、`.home`、`.internal`、回环/私有/链路本地 IPv4 与 IPv6 ULA/链路本地地址，或不含点号的内网单标签主机名如 `nas`）。
- **公网明文禁止**：对公网域名或公网 IP 始终强制 `https://`，即使勾选允许不安全 HTTP 也会返回 `cloudSyncInsecureHttpPublicHost`。

---

## 4. 目录结构、5 个 JSONL 同步域与合并规则

### 4.1 同步目录布局（`SCHEMA_VERSION = 1`）

```text
<sync-root>/
└── v1/
    ├── manifest.json          # 顶层清单（版本号、deviceId、updatedAt 及 5 域 SHA-256 摘要）
    ├── subscriptions.jsonl    # 域 1：文件夹与订阅源
    ├── article_state.jsonl    # 域 2：文章已读 / 星标 / 稍后阅读状态
    ├── highlights.jsonl       # 域 3：划线与批注
    ├── tags.jsonl             # 域 4：标签定义与文章-标签关联
    └── rules.jsonl            # 域 5：自动化规则
```

`v1/manifest.json` 结构示例（字段采用 `camelCase`）：

```json
{
  "version": 1,
  "deviceId": "a1b2c3d4e5f60718...",
  "updatedAt": "2026-04-12T08:30:00.123Z",
  "domains": {
    "subscriptions": { "sha256": "<hex>", "updatedAt": "2026-04-12T08:30:00.123Z", "recordCount": 42 },
    "article_state": { "sha256": "<hex>", "updatedAt": "2026-04-12T08:30:00.123Z", "recordCount": 318 },
    "highlights": { "sha256": "<hex>", "updatedAt": "2026-04-12T08:30:00.123Z", "recordCount": 19 },
    "tags": { "sha256": "<hex>", "updatedAt": "2026-04-12T08:30:00.123Z", "recordCount": 56 },
    "rules": { "sha256": "<hex>", "updatedAt": "2026-04-12T08:30:00.123Z", "recordCount": 8 }
  }
}
```

### 4.2 同步内容范围与刻意排除项

| 同步域 | 包含数据 | 刻意不同步的数据 |
| --- | --- | --- |
| `subscriptions` | `folders`（含层级路径 `path: Option<Vec<String>>`）、`feeds`（含层级归属 `folder_path: Option<Vec<String>>`、自定义标题、刷新间隔、自动翻译、打开模式、单源视图模式 **`feeds.view_mode`**、排序与删除标记） | `newsletter_sources`（含 IMAP 凭据）、`ai_dedup` 虚拟合并源、**`web_clip`（网页剪藏）与 `local_document`（本地文档导入）**（在云同步拉取、应用与 SQLite v54 触发器中严格排除） |
| `article_state` | 按 `(feedUrl, articleKey)` 标识的 `isRead`、`isStarred`、`readLater` 及各自 LWW 时间戳 | 文章 HTML 正文、提取正文、FTS5 索引、本地向量 BLOB、媒体缓存，以及归属于 `web_clip` / `local_document` 的本地文章状态 |
| `highlights` | 按 `syncKey` 标识的划线文本、颜色、批注与删除标记 | — |
| `tags` | `tags`（按 `name`）与 `article_tags`（按 `syncKey`） | — |
| `rules` | `rules`（按 `syncKey`，含 `conditions`、`rewrites`、`expires_at`、`action_config`） | — |

### 4.3 五域冲突合并规则（`merge.rs`）

所有合并函数均为**交换律、结合律确定性函数**，任意两台设备按不同顺序合并都会收敛到完全一致的结果：

1. **标量布尔状态（`article_state` 的 `is_read`、`is_starred`、`read_later`）**：
   - 每个标志独立维护 RFC 3339 毫秒级时间戳，采用 **Last-Write-Wins（LWW）**。
   - 若两端时间戳完全相同，`true` 胜出（`a_val || b_val`），避免已读或星标操作在极端并发下被静默吞掉。
2. **集合类记录（`folders`、`feeds`、`highlights`、`tags`、`article_tags`、`rules`）**：
   - 按稳定主键做 **Set-Union**，并携带 `deleted` 墓碑（Tombstone）字段与 `updated_at` 时间戳。
   - **嵌套文件夹路径主键（`crates/papr-core/src/cloud_sync/model.rs`）**：`FolderSyncRecord` 新增可选层级路径字段 `path: Option<Vec<String>>`，`FeedSyncRecord` 新增可选层级归属字段 `folder_path: Option<Vec<String>>`。计算文件夹主键时，先通过 `effective_path()` 取得完整路径（若 `path` 为 `None` 或空数组则回退为 `[name]`），再经 `db::folder_path_key` 使用 ASCII 单元分隔符 **`KEY_SEP`（`\x1f`）** 拼接为规范 `sync_key()`（例如顶层目录 `"Tech"`、嵌套子目录 `"Work\x1fNews"`），彻底避免不同父级下的同名子文件夹在合并时互相覆盖。
   - **旧版扁平记录向后兼容回退（`crates/papr-core/src/cloud_sync/mod.rs`）**：在合并与导入阶段，若收到未携带 `path` / `folder_path` 的旧客户端扁平文件夹记录，引擎自动通过 `effective_path()` 回退至顶层单段路径 `[name]`，且在将 `FeedSyncRecord` 映射至本地文件夹 ID 时优先匹配 `folder_path`、缺失时回退匹配扁平 `folder_name`，确保新旧版本客户端混用时不丢失订阅归属。
   - 合并同键记录时 `updated_at` 更新者胜出；若时间戳完全相等，**`deleted == true` 优先胜出**（确保删除操作稳定传播，不会“幽灵复活”），若删除状态也一致则按规范 JSON 字符串字典序确定性裁决。

---

## 5. 配置项参考（`cloud_sync_*`）

以下键全部存储在本地 SQLite `settings` 表中（`crates/papr-core/src/cloud_sync/mod.rs`）：

| 设置键 | 类型 / 可选值 | 说明 |
| --- | --- | --- |
| `cloud_sync_provider` | `none` \| `folder` \| `webdav` | 当前启用的无服务器同步后端（默认 `none`） |
| `cloud_sync_folder_path` | 字符串（绝对路径） | `folder` 模式下的本地同步目录路径 |
| `cloud_sync_webdav_url` | 字符串（URL） | `webdav` 模式下的服务根 URL（不可内嵌凭据） |
| `cloud_sync_webdav_username` | 字符串 | WebDAV HTTP Basic Auth 用户名 |
| `cloud_sync_webdav_password` | 字符串 | WebDAV 密码（更新配置留空时保留已保存密码） |
| `cloud_sync_webdav_allow_insecure_http` | 布尔标志 | 仅允许在本地或局域网主机上使用明文 `http://`（默认关闭） |
| `cloud_sync_device_id` | 字符串（自动生成） | 本机随机设备标识，写入 `v1/manifest.json` |
| `cloud_sync_last_sync_at` | RFC 3339 时间戳 | 最近一次成功同步时间 |
| `cloud_sync_last_error` | 字符串 | 最近一次同步失败的错误摘要 |
| `cloud_sync_last_manifest_etag` | 字符串 | 上次探测到的 `v1/manifest.json` 规范化 ETag |
| `cloud_sync_domain_hashes` | JSON 对象 | 本地记录的 5 域上次同步 SHA-256 摘要映射 |
| `cloud_sync_domain_etags` | JSON 对象 | 5 域对应的远端 ETag 映射 |

---

## 6. 常见错误与排查清单

| 错误码 / 症状 | 原因分析 | 排查与解决方法 |
| --- | --- | --- |
| `cloudSyncInsecureHttp` | WebDAV 地址以 `http://` 开头，且未开启 `cloud_sync_webdav_allow_insecure_http` | 优先将 WebDAV 地址改为 `https://`；若为内网 NAS，请在设置中显式勾选允许不安全 HTTP |
| `cloudSyncInsecureHttpPublicHost` | 开启了明文 HTTP 选项，但目标主机是公网域名或公网 IP | 出于凭据安全考虑，公网 WebDAV 强制要求 `https://`，请为服务端配置 TLS 证书 |
| `cloudSyncInvalidConfig` | 目录路径为空、WebDAV URL 格式非法、URL 中内嵌了 `user:pass@` 或路径包含非法段 | 移除 URL 中的用户名密码，填入专用凭据字段；确认同步路径有效 |
| `cloudSyncIoError` | 本地同步目录无写入权限、云盘客户端尚未完成挂载或磁盘已满 | 在系统访达/资源管理器中确认目录可写；对 iCloud Drive/OneDrive 确保文件夹已保持本地下载 |
| WebDAV 测试返回 `401` / `403` | 用户名或应用专用密码错误，或目标集合目录没有 `MKCOL`/`PUT` 权限 | 为坚果云、Nextcloud 等生成专用应用密码，确保 WebDAV URL 指向有写权限的子目录（例如 `https://dav.example.com/remote.php/dav/files/<user>/Papr`） |
| 某台设备同步后未出现新文章正文 | 云同步仅同步 5 个便携状态域，不同步文章正文缓存 | 在目标设备执行一次订阅刷新即可拉取最新文章，随后云同步会自动对齐已读/星标/划线状态 |
| 已配置 FreshRSS/Miniflux，担心冲突 | 怀疑云同步覆盖 GReader 同步配置 | 两者设置键（`cloud_sync_*` 与 `freshrss_*`）完全分离，可独立启停；但建议同一时间仅启用一种主同步方案以免重复维护状态 |
