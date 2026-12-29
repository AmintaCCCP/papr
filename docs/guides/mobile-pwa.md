# 局域网移动 PWA、离线媒体播放与手势分诊指南（Mobile PWA）

本指南覆盖 Papr 的内嵌局域网移动 Web/PWA 服务、动态 RSS/JSON Feed 导出、回环离线媒体播放与移动端手势分诊子系统（同步基准提交 `941a59f`，含 PR #277 手势分诊、PR #286 二分高亮包裹优化、PR #289 64 KiB 流式音频 Range、PR #295 PWA 鉴权恢复与触控加固及 PR #301 动态订阅导出）：
1. **编译期内嵌局域网 HTTP 服务与一次性配对码鉴权**（`src-tauri/src/web_server.rs`、`src-tauri/src/server_lifecycle.rs`）
2. **动态 RSS 2.0 / JSON Feed 1.1 局域网订阅导出**（`crates/papr-core/src/feed_export.rs`、`src-tauri/src/web_server.rs`、`src/components/TopicFeedExportPopover.tsx`）
3. **基于 `mobile-sync` 的桌面/移动实时双向同步与 `LocalMediaServerHandle` HTTP Range 音频服务**（`src-tauri/src/web_server.rs`）
4. **无构建移动端 PWA 前端、鉴权取消恢复、列表滑动分诊与无障碍降级**（`src-tauri/mobile-web/app.js`、`src-tauri/mobile-web/styles.css`、`src-tauri/mobile-web/index.html`）

---

## 1. 概述与局域网前置条件

Papr 桌面端内置一套轻量级局域网移动 Web + PWA 服务，让手机或平板无需安装独立 App、无需公网服务器或第三方云账号，即可在同一局域网内直连桌面端本地 SQLite 数据库（`papr.db`），完整体验双语阅读、划线批注、播客精读、AI 简报、滑动分诊与离线音频播放。

### 编译期内嵌与前置条件

- **零构建编译期内嵌**：`src-tauri/mobile-web/` 下的 `index.html`、`styles.css`、`app.js`、`manifest.webmanifest` 与应用图标全部在编译期通过 Rust `include_str!` / `include_bytes!` 直接嵌入桌面端二进制文件，运行时不依赖外部静态目录或前端构建产物。
- **默认端口与并发上限**：服务基于 `hyper 1` + `tokio` 默认监听 **`0.0.0.0:14320`**（常量 `DEFAULT_PORT = 14320`，可在设置键 `web_server_port` 调整为 `>= 1024` 的任意端口），最大并发连接上限 **`MAX_CONNECTIONS = 64`**，由 `server_lifecycle.rs` 统一托管启停并在退出时自动回收。
- **网络前置条件**：手机与运行 Papr 的桌面电脑需处于同一局域网（Wi-Fi / 热点），且桌面端操作系统防火墙放行对应监听端口（默认 TCP `14320`）。

---

## 2. 架构、鉴权、Range 媒体与手势交互图（Mermaid）

### 图 1：局域网配对鉴权、双向同步与 HTTP Range 媒体服务架构

```mermaid
sequenceDiagram
    participant Phone as 手机浏览器 / PWA
    participant WebSrv as web_server.rs (:14320)
    participant State as 桌面 AppState & DbPool
    participant Desktop as 桌面 Webview (React)
    participant MediaSrv as LocalMediaServerHandle (回环)
    participant ExtRSS as 外部 RSS / JSON 阅读器

    Note over WebSrv: 开启服务生成一次性配对码（PAIR_CODE_TTL = 600s）
    Phone->>WebSrv: 1. 扫码访问 http://<LAN-IP>:14320/?pair=<code>
    WebSrv-->>Phone: 校验未过期且未使用 → 签发持久 web_server_token（Cookie / Bearer）
    Note over WebSrv: 常规 /api/* 路由严格拒绝 URL Query 携带凭据

    Phone->>WebSrv: 2. /api/* 发起状态变更（标已读 / 星标 / 稍后阅读 / 划线 / 播客进度）
    WebSrv->>State: 经 DbPool::write 原子写入本地 papr.db
    WebSrv->>Desktop: app.emit("mobile-sync", ())
    Desktop-->>Desktop: 实时刷新文章列表、未读计数与播客播放进度

    ExtRSS->>WebSrv: 3. GET /feeds/{topic,tag,starred}.{xml,json}?token=<token>（携带 If-None-Match）
    WebSrv-->>ExtRSS: 校验 Bearer / Cookie / ?token= → 命中弱 ETag 返回 304，否则输出 RSS 2.0 / JSON Feed 1.1

    Desktop->>MediaSrv: 4. 桌面 PlayerBar 请求本地离线播客音频（Range: bytes=...）
    MediaSrv-->>Desktop: AsyncFileRangeBody 64 KiB 分块流式返回 200 OK / 206 Partial Content / 416（O(1) 内存）
```

### 图 2：移动端文章列表手势分诊与下拉刷新状态机（`mobile-web/app.js`）

```mermaid
flowchart TD
    START["手指按下（pointer/touch start）"] --> EDGE{"起点距屏幕边缘 < 20px？"}
    EDGE -->|"是（边缘防误触）"| SYSTEM["放行系统返回/侧边手势"]
    EDGE -->|"否"| MOVE["监听位移 (dx, dy)"]
    MOVE --> DEAD{"位移超过死区 10px？"}
    DEAD -->|"否"| WAIT["保持静止，视为普通点击"]
    DEAD -->|"是"| AXIS{"判定主方向"}

    AXIS -->|"纵向向下且列表已在顶部"| PTR["下拉刷新（Pull-to-Refresh）<br/>最大下拉 96px · 刷新占位高度 44px"]
    PTR --> PTRREL{"释放时下拉距离 ≥ 64px？"}
    PTRREL -->|"是"| REFRESH["触发列表刷新请求"]
    PTRREL -->|"否"| RESET["回弹复位"]

    AXIS -->|"横向向右滑动"| RIGHT["右滑标已读 / 未读<br/>最大行程 128px"]
    RIGHT --> RREL{"释放时右滑距离 ≥ 76px？"}
    RREL -->|"是"| TOGGLEREAD["切换文章已读状态 + emit mobile-sync"]
    RREL -->|"否"| RESET

    AXIS -->|"横向向左滑动"| LEFT["左滑展开快捷操作区<br/>最大行程 184px"]
    LEFT --> LREL{"释放时左滑距离 ≥ 56px？"}
    LREL -->|"是"| OPEN["吸附展开 160px 操作区<br/>（星标 / 稍后阅读，同步开启 tabindex）"]
    LREL -->|"否"| CLOSE["收起操作区（按钮设为 tabindex=-1）"]
```

---

## 3. 鉴权、双向同步与离线音频 Range 服务机制

### 3.1 一次性配对码与会话令牌安全模型

- **10 分钟一次性配对码**：桌面端开启局域网服务并展示二维码时，生成有效期为 **`PAIR_CODE_TTL = 600s`（10 分钟）** 的一次性配对码；手机扫码访问 `/?pair=<code>` 后，服务端校验配对码有效并签发持久会话令牌（`web_server_token`），配对码随即失效，避免局域网长期暴露静态链接。
- **严格凭据通道与 `/feeds/*` 鉴权差异（PR #301）**：
  - 常规 `/api/*` 路由统一要求 `Authorization: Bearer <token>` 或 HttpOnly 会话 Cookie，服务端**明确拒绝**在 `/api/*` 的 URL 查询参数中携带令牌，降低日志与浏览器历史泄露风险；
  - 动态订阅导出路由 `/feeds/*`（见下方 3.4 节）由 `is_feed_authorized` 独立鉴权，同时接受 `Authorization: Bearer`、HttpOnly Cookie 以及 `?token=<web_server_token>` 查询参数，以兼容不支持自定义 HTTP 头的第三方 RSS / JSON Feed 阅读器与自动化工具。
- **连接与请求体护栏**：最大并发连接数 `MAX_CONNECTIONS = 64`，请求头读取超时 `15s`、请求体超时 `30s`、JSON 请求体上限 `64 KiB`。

### 3.2 `mobile-sync` 双向状态同步

- 移动端与桌面端共享同一个 `AppState` 与 `DbPool`（单写 4 读 SQLite WAL 连接池）。
- 每当移动端触发已读/未读切换、星标、稍后阅读、划线创建/更新/删除或播客播放进度更新时，`web_server.rs` 在数据库提交完成后立即向桌面 Webview 派发 **`mobile-sync`** 事件，桌面端随即刷新未读计数、列表状态与播客进度，无需手动刷新。

### 3.3 `LocalMediaServerHandle` 与 64 KiB `AsyncFileRangeBody` 流式音频 Range 服务（PR #289）

- 即使局域网移动 Web 服务处于关闭状态，桌面端仍通过独立的本地回环媒体服务 **`LocalMediaServerHandle`** 为已缓存的离线播客音频（`podcast-cache/`）提供标准 HTTP 字节范围请求支持：
  - 无 `Range` 头：返回 **`200 OK`** 与完整音频流（附带 `Accept-Ranges: bytes`）；
  - 合法 `Range: bytes=<start>-<end>`：返回 **`206 Partial Content`**、`Content-Range` 与精确 `Content-Length`，支持 `PlayerBar` 与移动浏览器秒级拖拽进度条；
  - 越界或不可满足范围：规范返回 **`416 Range Not Satisfiable`**。
- **64 KiB 分块异步流式传输（`AsyncFileRangeBody`）**：`src-tauri/src/web_server.rs` 实现了自定义 `hyper::body::Body` 流式响应体 **`AsyncFileRangeBody`**（`RespBody::FileStream`），按固定 **`AUDIO_STREAM_CHUNK_BYTES = 64 * 1024`（64 KiB）** 从已 `seek` 定位的 `tokio::fs::File` 按需异步读出帧数据，避免将整段播客文件读入堆内存；峰值堆内存恒定为 **O(1)**，且在客户端取消或拖动跳转丢弃连接时立即释放文件句柄与 64 KiB 缓冲区。

### 3.4 动态 RSS 2.0 / JSON Feed 1.1 局域网订阅导出（PR #301，`feed_export.rs`、`web_server.rs`）

开启内嵌局域网服务后，Papr 可将本地**关注话题（Topic）**、**标签（Tag）**与**星标收藏（Starred）**实时暴露为符合标准的 RSS 2.0 XML 或 JSON Feed 1.1 流，供外部阅读器、自动化脚本或其他终端订阅：

| 路由格式 | 输出格式 | 说明与查询参数 |
| --- | --- | --- |
| `/feeds/topic/<id>.xml` / `/feeds/topic/<id>.json` | RSS 2.0 XML / JSON Feed 1.1 | 按话题数字 ID 导出匹配文章流；支持在桌面端通过 `TopicFeedExportPopover.tsx` 一键复制带令牌的订阅链接 |
| `/feeds/tag/<name\|id>.xml` / `/feeds/tag/<name\|id>.json` | RSS 2.0 XML / JSON Feed 1.1 | 支持 URL 百分号编码的标签名或标签 ID |
| `/feeds/starred.xml` / `/feeds/starred.json` | RSS 2.0 XML / JSON Feed 1.1 | 导出当前本地星标收藏文章流 |

- **可选过滤参数**：支持 `?limit=` 控制单次返回条数、支持 `?unread=1`（或 `true`）仅导出未读条目，并支持 `?token=<web_server_token>` 进行查询参数鉴权（当外部客户端无法设置 `Authorization: Bearer` 请求头时）。
- **弱 ETag 与 `304 Not Modified` 协商**：`feed_export_etag` 基于数据修订版本令牌、请求路径、`Host`、`limit` 与 `unread_only` 计算弱校验标记 **`W/"f-<rev_token>-<hash>"`**；客户端携带 `If-None-Match` 命中时直接返回 `304 Not Modified`，大幅减少外部阅读器轮询开销。
- **XML 1.0 安全转义**：`crates/papr-core/src/feed_export.rs` 中的 `escape_xml` 在序列化 RSS 2.0 时自动剥离 XML 1.0 非法控制字符（`#x00..#x08`、`#x0B`、`#x0C`、`#x0E..#x1F`、`#xFFFE`、`#xFFFF`），确保外部解析器稳定兼容。

---

## 4. 移动端手势参数与无障碍降级表（`src-tauri/mobile-web/app.js`）

PR #277 为移动端文章列表新增原生级滑动分诊与下拉刷新手势，同时保留完整的键盘与辅助技术无障碍降级方案：

| 交互机制 | 源码常量 | 像素阈值 / 规则 | 行为说明 |
| --- | --- | --- | --- |
| **手势启动死区** | 死区阈值 | **`10px`** | 位移小于 `10px` 时不锁定手势，避免轻触点击文章被误判为滑动 |
| **屏幕边缘防误触** | 边缘保护区 | **`20px`** | 触摸起点距离左右屏幕边缘 `< 20px` 时直接放行，避免与 iOS/Android 系统边缘返回手势冲突 |
| **右滑切换已读** | 触发阈值 / `SWIPE_READ_MAX_PX` | 触发 **`76px`**（最大行程 `128px`） | 右滑超过 `76px` 释放即切换该文章的已读/未读状态并同步至桌面端 |
| **左滑快捷操作区** | `SWIPE_LEFT_OPEN_WIDTH_PX` / `SWIPE_LEFT_SNAP_THRESHOLD_PX` / `SWIPE_LEFT_MAX_PX` | 展开宽 **`160px`** · 吸附阈值 `56px` · 最大 `184px` | 左滑超过 `56px` 自动吸附展开 `160px` 操作区，露出「星标」与「稍后阅读」快捷按钮（同一时间仅保持单行展开） |
| **下拉刷新** | `PTR_THRESHOLD_PX` / `PTR_MAX_PULL_PX` / `PTR_REFRESHING_HEIGHT_PX` | 触发 **`64px`** · 最大 `96px` · 刷新占位 `44px` | 列表滚动至顶部时下拉超过 `64px` 释放即刷新最新文章流 |
| **无障碍点击降级** | `tabindex` + `aria-label` | 展开时可聚焦，收起时隔离焦点 | 左滑操作区中的「星标」与「稍后阅读」均为语义化 `<button>`，动态维护 `tabindex` 与本地化 `aria-label`（同时在文章阅读页底栏提供直接点击入口），确保屏幕阅读器与键盘/开关控制用户无需依赖滑动手势即可完成全部分诊操作 |

### 4.1 移动端二分查找高亮包裹优化（PR #286，`src-tauri/mobile-web/app.js`）

在长文章包含大量内联划线与重叠批注时，`mobile-web/app.js` 摒弃了对全部文本节点跨度（`spans`）的线性扫描，改为基于有序区间与二分查找的高效渲染路径：
- **`findFirstCoveringSpan(spans, start)`**：对文章文本节点跨度数组执行 `O(log N)` 二分查找，直接定位覆盖目标高亮起点 `start` 的首个文本节点；
- **有序占用区间维护（`subtractOccupiedIntervals` / `insertOccupiedInterval`）**：通过二分插入维护已包裹高亮的有序占用区间数组，并在反向遍历目标文本节点时切分并包裹 `<mark class="papr-hl">`，显著降低移动端长文高亮渲染的主线程耗时与 DOM 抖动。

### 4.2 PWA 鉴权取消恢复与触控手势加固（PR #295，`src-tauri/mobile-web/app.js`）

- **鉴权取消与会话失效恢复**：当移动端会话题示重新登录或用户取消鉴权弹窗时，`mobile-web/app.js` 正确清理挂起状态并恢复可读的未认证提示与重新扫码/输入令牌入口，避免界面停留在空白加载态或锁死交互。
- **触控手势边界加固**：对滚动容器中的斜向滑动、多指触控与异步列表刷新期间的手势中断做状态复位保护，防止文章卡片卡在半展开状态或误触发已读切换。

---

## 5. 常见局域网连接与媒体播放排错指引

| 现象 / 报错 | 原因分析 | 排查与解决方法 |
| --- | --- | --- |
| 手机扫码后页面无法打开或一直转圈 | 手机与电脑不在同一局域网、路由器开启了 AP 隔离，或桌面防火墙拦截了 TCP `14320` 端口 | 确认两台设备连接同一 Wi-Fi（关闭访客网络/AP 隔离）；在 macOS/Windows/Linux 防火墙中放行 Papr 或所配端口（默认 `14320`） |
| 扫码提示配对码无效或已过期 | 一次性配对码已超过 **`600s`（10 分钟）** 有效期或已被使用过一次 | 在桌面端「设置 → 移动端服务」重新刷新配对二维码并重新扫码 |
| 访问 `/feeds/...` 返回 `401 Unauthorized` | 外部阅读器未附带有效凭据，或局域网服务 Token 已重置 | 在链接末尾附带 `?token=<web_server_token>`（或配置 `Authorization: Bearer` 头）；也可直接在桌面端话题/标签的「导出动态订阅（`TopicFeedExportPopover`）」弹窗一键复制完整 URL |
| 在 `/api/*` 路径携带 `?token=` 返回 `401` | `/api/*` 出于安全设计严格拒绝 URL 查询参数令牌（仅 `/feeds/*` 允许 `?token=`） | 通过扫码配对建立 HttpOnly Cookie 会话，或在请求头中传入 `Authorization: Bearer <token>` |
| 手机端取消重新登录弹窗后页面无响应 | 旧版未复位鉴权挂起态（PR #295 已修复） | 更新至最新桌面端后，取消登录会自动回到可重新配对/登录的状态界面 |
| 端口 `14320` 已被其他程序占用 | 本机其他服务占用了默认端口 | 在桌面端设置中修改 `web_server_port` 为其他 `>= 1024` 的空闲端口并重启服务 |
| 手机端标记已读或划线后，桌面端未立刻变化 | 局域网连接中断导致请求未提交，或桌面端正处于离线挂起状态 | 确认手机端操作无网络报错；成功提交后 `web_server.rs` 会立即广播 `mobile-sync` 触发桌面端刷新 |
| 播客音频无法拖拽进度条或报 `416` | 缓存文件尚未下载完成、被 LRU 淘汰或请求范围越界 | 等待单集下载完成或重新点击缓存；正常离线文件由 `LocalMediaServerHandle` 提供标准 `206 Partial Content` 分片响应 |
| iOS Safari 添加到主屏幕（PWA）后无法滑动返回 | 边缘手势需从最左侧 `< 20px` 触发 | 从屏幕最左边缘 `20px` 内向右滑动即可触发系统返回，文章行内 `20px` 以外右滑才会触发已读分诊 |
