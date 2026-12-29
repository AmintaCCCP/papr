# 本地 Obsidian Vault Wiki 编译与人工审批指南（Vault Wiki）

本指南覆盖 Papr 的本地 Obsidian Vault Wiki 编译与人工审批子系统（合入于 PR #273，同步 PR #296 / PR #298 加固至基准提交 `941a59f`）：
1. **纯文件系统 Vault 扫描、路径安全隔离与逐字引文校验引擎**（`crates/papr-core/src/wiki_compile.rs`）
2. **8 个 Tauri IPC 命令与 AI 分级路由集成**（`src-tauri/src/wiki_commands.rs`、`src-tauri/src/lib.rs`）
3. **前端编译审批弹窗、AI 聊天知识归档与草稿恢复交互**（`src/components/WikiCompileDialog.tsx`、`src/components/HighlightsView.tsx`、`src/components/AIChatPanel.tsx`）

---

## 1. 概述与前置条件

Vault Wiki 子系统将阅读过程中沉淀的划线（Highlights）与个人批注，编译为结构化、可互链、可追溯出处的本地 Markdown Wiki 页面，直接落盘至你的 **Obsidian Vault**（或任意本地 Markdown 知识库目录），并严格坚持「**AI 编译草稿 → 程序化引文防幻觉校验 → 人工 Diff 审阅 → 备份与原子落盘**」的安全闭环，绝不在未经确认的情况下静默改写既有笔记。

### 前置条件

1. **纯文件系统 Vault 目录**：只需指定本机可读写目录作为 Vault 根目录（通过 `wiki_pick_vault_folder` 原生目录选择器或设置中的 Obsidian Vault 路径配置），**不依赖 Obsidian 桌面端处于运行状态或任何第三方插件**。
2. **可用 AI 模型配置**：编译阶段通过 `resolve_for_ui(..., AiTaskKind::CompileNote, bypass_budget_once)` 走 Papr 统一的 AI 分级路由与月度预算护栏（支持 OpenAI 兼容接口、Anthropic 与本地 Ollama），单次编译输出令牌上限为 **`WIKI_COMPILE_MAX_TOKENS = 4096`**。
3. **待编译划线来源**：可在「高亮库（`HighlightsView.tsx`）」中点击 **`hl-wiki-compile-btn`** 触发弹窗，至少选择 1 条划线后启动编译。

---

## 2. 多阶段编译、校验与原子落盘流程图（Mermaid）

```mermaid
flowchart TB
    subgraph Stage1["阶段 1：目录校验与既有页面扫描（wiki_compile.rs）"]
        PICK["选择 / 读取本地 Vault 目录<br/>wiki_pick_vault_folder"] --> ROOT["resolve_vault_root<br/>规范化绝对路径并校验可访问"]
        ROOT --> SCAN["wiki_scan_vault → scan_vault_pages<br/>扫描 <vault>/wiki/**/*.md<br/>提取标题、域分类与既有页面摘要"]
    end

    subgraph Stage2["阶段 2：AI 编译、逐字引文校验与草稿持久化"]
        HL["HighlightsView 选中的划线与批注<br/>（hl-wiki-compile-btn → WikiCompileDialog）"] --> COMPILE["wiki_compile_highlights<br/>AiTaskKind::CompileNote（WIKI_COMPILE_MAX_TOKENS = 4096）"]
        SCAN -.->|"提供既有页面上下文与合并候选"| COMPILE
        COMPILE --> VERIFY["parse_and_verify_compile_response<br/>verify_verbatim_quotes 逐字引文校验<br/>空白与弯直引号归一化 · MIN_VERBATIM_SUBSTANCE_CHARS = 4"]
        VERIFY --> MATCH["find_existing_match<br/>识别新建页面（create）或既有页面合并（merge）"]
        MATCH --> DRAFT["save_draft_batch 持久化草稿<br/><vault>/.drafts/<batch_id>.json<br/>（支持中断后 wiki_list_drafts 无损恢复）"]
    end

    subgraph Stage3["阶段 3：人工审批、合并 Diff 预览与原子落盘"]
        DRAFT --> REVIEW["WikiCompileDialog 人工审阅<br/>逐页编辑标题/域/正文 · 勾选保留或剔除"]
        REVIEW --> PREVIEW["wiki_preview_merge → preview_draft_merge<br/>渲染目标 Markdown 与覆盖/合并 Diff 摘要"]
        PREVIEW --> APPROVE["wiki_approve_batch → approve_and_write_batch"]
        APPROVE --> SAFE["resolve_safe_vault_path<br/>路径穿越与越界符号链接严格拦截"]
        SAFE --> BACKUP{"目标页面已存在？"}
        BACKUP -->|"是"| BAK["覆盖前自动备份至<br/><vault>/.drafts/.backups/"]
        BACKUP -->|"否"| WRITE["临时文件刷盘 + 原子重命名落盘<br/><vault>/wiki/<domain>/<slug>.md"]
        BAK --> WRITE
        WRITE --> REBUILD["重建 <vault>/index.md 目录索引<br/>与 <vault>/meta/sources.json 溯源清单"]
        REBUILD --> CLEAN["清理已完成草稿并输出 WikiWriteResult"]
    end
```

---

## 3. 核心安全护栏与 Vault 目录布局

### 3.1 Vault 目录布局

Vault Wiki 在目标根目录下采用完全可预测、人类可读的纯文件系统结构：

```text
<vault-root>/
├── index.md                         # 自动重建的 Wiki 分类目录总索引
├── meta/
│   └── sources.json                 # 自动重建的源文章与引文溯源元数据清单
├── wiki/
│   └── <domain>/
│       └── <slug>.md                # 经人工审批落盘的结构化 Wiki 笔记
└── .drafts/
    ├── <batch_id>.json              # 未审批草稿批次（支持关闭窗口或重启后恢复）
    └── .backups/
        └── <timestamp>-<slug>.md    # 覆盖既有页面前自动生成的安全备份
```

### 3.2 四大核心安全护栏（`crates/papr-core/src/wiki_compile.rs`）

| 安全护栏 | 核心函数 / 常量 | 机制与不变量 |
| --- | --- | --- |
| **路径遍历与越界隔离** | `resolve_vault_root`、`resolve_safe_vault_path`、`sanitize_segment`、`slugify_title` | 所有目标写入路径先经片段清洗（去除 `..`、非法路径分隔符与控制字符），再经 `resolve_safe_vault_path` 规范化校验其物理父路径严格落在 `vault_root` 内部，彻底拦截路径穿越与越界符号链接写入 |
| **程序化逐字引文校验（防幻觉）** | `verify_verbatim_quotes`、`normalize_whitespace`、`MIN_VERBATIM_SUBSTANCE_CHARS = 4` | LLM 输出中的每条逐字引文（verbatim quote）必须能在原始划线文本中程序化匹配成功；匹配前统一执行空白折叠与中英文弯/直引号归一化，且要求实质有效字符不少于 **`4`** 个（`MIN_VERBATIM_SUBSTANCE_CHARS = 4`），未通过校验的引文会被明确标记并在审批弹窗高亮提示，防止 AI 篡改或捏造原文引用 |
| **中断恢复草稿仓** | `save_draft_batch`、`list_draft_batches`、`delete_draft_batch` | 编译完成后立即落盘至 `<vault>/.drafts/<batch_id>.json`；即使用户中途关闭弹窗、编辑到一半退出应用或需要分次审阅，下次打开 `WikiCompileDialog` 仍可无损恢复所有未审批草稿 |
| **覆盖前备份与原子落盘** | `preview_draft_merge`、`approve_and_write_batch` | 审批落盘前先展示与既有文件的合并 Diff 预览；真正写入时，若目标 `<vault>/wiki/<domain>/<slug>.md` 已存在，先自动复制完整旧版至 `<vault>/.drafts/.backups/`，再通过同目录临时文件写入并原子重命名替换目标文件，最后同步重建 `index.md` 与 `meta/sources.json` |

---

## 4. 8 个 Tauri IPC 命令速查表与前端审批交互

### 4.1 Tauri IPC 命令表（`src-tauri/src/wiki_commands.rs`、`src-tauri/src/lib.rs`）

| IPC 命令名 | 输入参数 | 返回类型 | 核心职责 |
| --- | --- | --- | --- |
| **`wiki_pick_vault_folder`** | 无 | `Option<String>` | 唤起操作系统原生目录选择器，让用户选择或临时覆盖本地 Vault 根目录 |
| **`wiki_scan_vault`** | `vault_path: String` | `Vec<WikiExistingPage>` | 扫描 `<vault>/wiki/**/*.md` 既有页面清单，为域建议与合并检测提供上下文 |
| **`wiki_list_drafts`** | `vault_path: String` | `Vec<WikiDraftBatch>` | 读取 `<vault>/.drafts/*.json` 中所有未审批草稿批次，支持中断恢复 |
| **`wiki_save_draft`** | `vault_path: String`, `batch: WikiDraftBatch` | `WikiDraftBatch` | 将用户在审批弹窗中编辑后的草稿批次保存/更新至 `<vault>/.drafts/<batch_id>.json` |
| **`wiki_delete_draft`** | `vault_path: String`, `batch_id: String` | `()` | 删除指定的未审批草稿批次文件 |
| **`wiki_compile_highlights`** | `vault_path: String`, `highlights: Vec<WikiSourceHighlight>`, `bypass_budget_once?: bool` | `WikiDraftBatch` | 经 `AiTaskKind::CompileNote` 编译选中划线为结构化草稿、执行逐字引文校验、检测既有合并候选并持久化至 `.drafts/`，同时记录 AI 用量 |
| **`wiki_preview_merge`** | `vault_path: String`, `draft: WikiDraftPage` | `WikiMergePreview` | 渲染单个草稿的最终 Markdown 内容，并生成相对于既有页面（如有）的覆盖/合并 Diff 摘要 |
| **`wiki_approve_batch`** | `vault_path: String`, `batch: WikiDraftBatch` | `WikiWriteResult` | 审批并原子写入批次中所有勾选保留的草稿，在覆盖既有文件前写入 `.drafts/.backups/`，并重建 `index.md` 与 `meta/sources.json` |

### 4.2 前端审批工作流（`src/components/WikiCompileDialog.tsx`）

1. **触发入口**：在 `HighlightsView.tsx` 点击工具栏 **`hl-wiki-compile-btn`** 打开 `WikiCompileDialog`。
2. **草稿恢复与编译**：弹窗启动时自动调用 `wiki_list_drafts` 检查是否存在未审批草稿；用户可继续编辑历史草稿，或基于当前选中的划线触发 `wiki_compile_highlights`。
3. **逐页审阅与 Diff 预览**：左侧列出本批次生成的全部候选 Wiki 页面（标明新建 / 合并状态及引文校验结果），右侧支持实时编辑标题、域（`domain`）、标签与正文，并可随时切换「合并预览（`wiki_preview_merge`）」逐行核对与旧页面的差异；任何修改均可通过 `wiki_save_draft` 暂存。
4. **一键审批落盘**：确认无误后点击审批写入（`wiki_approve_batch`），弹窗返回本次新建/更新页面数与备份路径提示。
5. **编译弹窗与 AI 聊天归档交互加固（PR #296 / PR #298）**：
   - **`WikiCompileDialog.tsx` 加固（PR #296）**：统一结构化错误码国际化展示，并在编译、保存草稿与审批写入期间加固加载态与重复提交防护，避免异步请求交错导致草稿状态覆盖；
   - **`AIChatPanel.tsx` 归档与 `Esc` 键关闭加固（PR #298）**：伴读 AI 对话面板在多选归档/导出至 Obsidian Vault 期间加固空选校验与错误恢复提示，并规范化 `Esc` 键分层关闭行为（优先退出多选/子浮层，再关闭面板），防止误关丢失当前编辑中的知识整理上下文。

---

## 5. 常见问题与排错指引

| 现象 / 报错 | 原因分析 | 排查与解决方法 |
| --- | --- | --- |
| 编译结果中部分引文被标红或提示逐字引文校验未通过 | 模型在生成引文时改写了原文词句、删改了关键内容，或引文实质字符少于 `MIN_VERBATIM_SUBSTANCE_CHARS`（`4`） | 在 `WikiCompileDialog` 中展开未通过条目核对原始划线文本，手动修正为逐字原文或删去该引文后再审批落盘 |
| 弹窗提示「请至少选择一条高亮后再编译到 Wiki」 | 触发 `wiki_compile_highlights` 时选中划线列表为空 | 返回高亮库勾选至少 1 条划线，或取消过于严格的筛选条件后重试 |
| 编译到一半误关弹窗或电脑重启，担心草稿丢失 | 审批前草稿不会写入 `wiki/`，而是实时持久化在 `.drafts/` | 重新打开 `WikiCompileDialog`，通过自动加载的未审批草稿列表（`wiki_list_drafts`）恢复继续编辑 |
| 审批覆盖了既有笔记，希望回滚至覆盖前版本 | 覆盖写入前引擎已自动创建完整快照 | 打开 `<vault>/.drafts/.backups/` 目录，找到对应时间戳与页面名的备份 `.md` 文件，覆盖回 `<vault>/wiki/<domain>/<slug>.md` 即可无损恢复 |
| 选择 Vault 目录或写入时提示路径非法/越界 | 路径包含非法穿越段（`..`）、符号链接指向 Vault 外部或目录无写权限 | 确认所选目录为本机常规可写文件夹且未通过外部符号链接逃逸根目录；重新通过 `wiki_pick_vault_folder` 选择目标目录 |
| 编译提示超出 AI 月度预算 | `AiTaskKind::CompileNote` 遵循全局月度预算护栏 | 可在弹窗中选择单次绕过预算（`bypass_budget_once: true`）重试，或在「设置 → AI」中调整月度预算或切换至本地 Ollama 模型 |
