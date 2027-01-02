import type { TagConflictKind } from "./autoTagTypes";

export interface AutoTagCopy {
  title: string;
  desc: string;
  enableLabel: string;
  enableDesc: string;
  modeLabel: string;
  modeDesc: string;
  modeRulesOnly: string;
  modeLocalEmbedding: string;
  modeHybrid: string;
  embeddingReadyBadge: (
    engine: string,
    indexed: number,
    total: number,
  ) => string;
  embeddingFallbackBadge: string;
  scopeLabel: string;
  scopeDesc: string;
  scopeExistingOnly: string;
  scopeExistingAndBuiltin: string;
  maxTagsLabel: string;
  maxTagsDesc: string;
  thresholdLabel: string;
  thresholdDesc: string;
  autoOnIngestLabel: string;
  autoOnIngestDesc: string;
  backfillLabel: string;
  backfillDesc: (untaggedCount: number) => string;
  backfillButton: string;
  backfillRunning: string;
  backfillEmpty: string;
  backfillSummary: (args: {
    processed: number;
    taggedArticles: number;
    addedTags: number;
    l1Hits: number;
    l2Hits: number;
  }) => string;
  savedToast: string;
  manualSafetyNote: string;
  controlledTaxonomyNote: string;
  hybridReservedNote: string;
  retry: string;

  // Canonical Tag Manager copy
  tagManagerTitle: string;
  tagManagerDesc: string;
  tagCountBadge: (count: number) => string;
  addTagButton: string;
  mergeModeButton: string;
  exitMergeModeButton: string;
  emptyTagsHint: string;
  tagNameLabel: string;
  tagNamePlaceholder: string;
  tagColorLabel: string;
  tagColorAria: (color: string) => string;
  tagAliasesLabel: string;
  tagAliasesPlaceholder: string;
  tagAliasesHint: string;
  saveTagButton: string;
  createTagButton: string;
  cancelButton: string;
  editButton: string;
  deleteButton: string;
  articleCountText: (count: number) => string;
  deleteConfirmText: (name: string, count: number) => string;
  confirmDeleteButton: string;
  tagCreatedToast: (name: string) => string;
  tagUpdatedToast: (name: string) => string;
  tagDeletedToast: (name: string) => string;
  conflictWarning: (
    kind: TagConflictKind,
    existingName: string,
    term: string,
  ) => string;
  duplicateBannerTitle: (names: string[]) => string;
  duplicateBannerDesc: (targetName: string) => string;
  oneClickMergeButton: string;
  mergePanelTitle: string;
  mergeSelectHint: (selectedCount: number) => string;
  mergeTargetLabel: string;
  mergePreviewText: (
    sourceNames: string[],
    targetName: string,
    migratedArticles: number,
  ) => string;
  confirmMergeButton: string;
  mergeSuccessToast: (args: {
    mergedCount: number;
    targetName: string;
    migratedArticles: number;
    addedAliases: string[];
  }) => string;
  selectTagForMergeAria: (name: string) => string;
}

const ZH_COPY: AutoTagCopy = {
  title: "低成本自动打标",
  desc: "通过受控规范词表（L1 规则/同义词）与本地向量语义匹配（L2）为文章自动添加标签，默认零 API 费用，永不覆盖或删除你的手动标签。",
  enableLabel: "启用自动打标",
  enableDesc: "开启后，可自动为新入库文章或存量未打标文章补充主题标签。",
  modeLabel: "打标引擎模式",
  modeDesc: "优先使用零成本 L1 规则，不足上限时由本地向量语义补齐并去重。",
  modeRulesOnly: "规则与词表匹配（0ms，$0）",
  modeLocalEmbedding: "本地向量语义匹配（推荐，零费用）",
  modeHybrid: "混合漏斗（L1 + L2 + 预留 L3 兜底）",
  embeddingReadyBadge: (engine, indexed, total) =>
    `本地向量已就绪（${engine} · 已索引 ${indexed}/${total} 篇）`,
  embeddingFallbackBadge: "本地向量未就绪，当前将自动降级为 L1 规则匹配",
  scopeLabel: "受控词表范围",
  scopeDesc:
    "严格白名单模式：仅映射到用户规范标签或可选 12 类内置主题，杂散 RSS 分类词自动丢弃。",
  scopeExistingOnly: "仅匹配已有标签",
  scopeExistingAndBuiltin: "已有标签 + 内置主题",
  maxTagsLabel: "单篇最多自动标签数",
  maxTagsDesc: "控制每篇文章自动追加的标签上限，保持标签列表清爽。",
  thresholdLabel: "向量语义相似度阈值",
  thresholdDesc: "阈值越高越精准，阈值越低召回更广（默认 0.78）。",
  autoOnIngestLabel: "新文章入库自动打标",
  autoOnIngestDesc: "后台异步执行，不阻塞订阅刷新与阅读体验。",
  backfillLabel: "存量未打标文章回填",
  backfillDesc: (n) =>
    n > 0
      ? `当前检测到 ${n} 篇未打标文章，可分批一键补全（跳过已有标签文章）。`
      : "当前所有文章均已拥有标签，无需回填。",
  backfillButton: "为存量未打标文章自动打标",
  backfillRunning: "正在打标…",
  backfillEmpty: "未发现可新增标签的存量未打标文章。",
  backfillSummary: ({ processed, taggedArticles, addedTags, l1Hits, l2Hits }) =>
    `已处理 ${processed} 篇 · 新打标 ${taggedArticles} 篇 · 新增 ${addedTags} 个标签（L1 规则 ${l1Hits} / L2 向量 ${l2Hits}）`,
  savedToast: "自动打标设置已保存",
  manualSafetyNote: "保护原则：仅追加新标签，绝不修改或删除手动添加的标签。",
  controlledTaxonomyNote:
    "防标签爆炸：所有自动打标严格收敛于下方受控规范词表；未命中的杂散 RSS 分类词一律丢弃不入库。",
  hybridReservedNote:
    "L3 低成本 LLM 兜底默认关闭，当前执行 L1 + L2 零费用本地管线。",
  retry: "重试",

  tagManagerTitle: "规范标签与同义词管理",
  tagManagerDesc:
    "维护受控规范标签、颜色与同义词别名（如 AI ← 人工智能/LLM/大模型），并一键合并重复或近义标签。",
  tagCountBadge: (count) => `共 ${count} 个规范标签`,
  addTagButton: "新增标签",
  mergeModeButton: "合并标签",
  exitMergeModeButton: "取消合并",
  emptyTagsHint: "暂无自定义规范标签，点击「新增标签」创建你的第一个规范主题。",
  tagNameLabel: "规范标签名",
  tagNamePlaceholder: "例如：AI、前端、系统架构",
  tagColorLabel: "标签颜色",
  tagColorAria: (color) => `选择颜色 ${color}`,
  tagAliasesLabel: "同义词 / 别名",
  tagAliasesPlaceholder: "用逗号分隔，例如：人工智能, LLM, 大模型",
  tagAliasesHint: "文章或 RSS 分类命中任意别名时，自动归并到该规范标签。",
  saveTagButton: "保存修改",
  createTagButton: "创建规范标签",
  cancelButton: "取消",
  editButton: "编辑",
  deleteButton: "删除",
  articleCountText: (count) => `${count} 篇`,
  deleteConfirmText: (name, count) =>
    `确认删除「${name}」？将清理 ${count} 篇文章的标签关联，文章本身不受影响。`,
  confirmDeleteButton: "确认删除",
  tagCreatedToast: (name) => `已创建规范标签「${name}」`,
  tagUpdatedToast: (name) => `已更新规范标签「${name}」`,
  tagDeletedToast: (name) => `已删除标签「${name}」`,
  conflictWarning: (kind, existingName, term) => {
    if (kind === "exact_name") {
      return `已存在同名标签「${existingName}」，请勿重复创建。`;
    }
    if (kind === "alias_match") {
      return `「${term}」已是标签「${existingName}」的别名，建议直接复用或合并。`;
    }
    return `检测到与现有标签「${existingName}」同义（主题簇：${term}），建议合并为别名以防同义多标。`;
  },
  duplicateBannerTitle: (names) =>
    `检测到近义/重复标签：${names.map((n) => `「${n}」`).join("、")}`,
  duplicateBannerDesc: (targetName) =>
    `一键合并至「${targetName}」，自动迁移全部文章关联并保留原标签名为同义词别名。`,
  oneClickMergeButton: "一键合并",
  mergePanelTitle: "批量合并同义 / 重复标签",
  mergeSelectHint: (n) =>
    n < 2
      ? "请在下方列表中勾选至少 2 个需要合并的标签。"
      : `已选择 ${n} 个标签，请选择保留的目标规范标签：`,
  mergeTargetLabel: "保留为目标规范标签",
  mergePreviewText: (sourceNames, targetName, migratedArticles) =>
    `将把 ${sourceNames.map((n) => `「${n}」`).join("、")} 合并至「${targetName}」（迁移约 ${migratedArticles} 条文章关联，原标签名自动保留为同义词别名）。`,
  confirmMergeButton: "确认合并",
  mergeSuccessToast: ({
    mergedCount,
    targetName,
    migratedArticles,
    addedAliases,
  }) =>
    `已将 ${mergedCount} 个标签合并至「${targetName}」（迁移 ${migratedArticles} 篇关联${addedAliases.length > 0 ? `，新增别名：${addedAliases.join("、")}` : ""}）`,
  selectTagForMergeAria: (name) => `选择标签 ${name} 参与合并`,
};

const EN_COPY: AutoTagCopy = {
  title: "Low-Cost Auto-Tagging",
  desc: "Automatically tag articles using a controlled canonical taxonomy (L1 rules/synonyms) and local semantic embeddings (L2) with $0 API spend. Manual tags are never overwritten or removed.",
  enableLabel: "Enable auto-tagging",
  enableDesc:
    "Automatically attach topic tags to newly ingested or untagged articles.",
  modeLabel: "Tagging engine mode",
  modeDesc:
    "Runs fast L1 rules first, then fills remaining slots with deduplicated local semantic matches.",
  modeRulesOnly: "Rules & lexicon only (0ms, $0)",
  modeLocalEmbedding: "Local semantic embeddings (Recommended, $0)",
  modeHybrid: "Hybrid funnel (L1 + L2 + reserved L3)",
  embeddingReadyBadge: (engine, indexed, total) =>
    `Local embeddings ready (${engine} · ${indexed}/${total} indexed)`,
  embeddingFallbackBadge:
    "Local embedding model not ready — gracefully falling back to L1 rules",
  scopeLabel: "Controlled vocabulary scope",
  scopeDesc:
    "Strict whitelist: maps only to your canonical tags or 12 curated built-in topics; noisy RSS categories are dropped.",
  scopeExistingOnly: "Existing tags only",
  scopeExistingAndBuiltin: "Existing + Built-in topics",
  maxTagsLabel: "Max auto-tags per article",
  maxTagsDesc:
    "Caps how many tags can be attached automatically to one article.",
  thresholdLabel: "Semantic similarity threshold",
  thresholdDesc:
    "Higher values increase precision; lower values broaden recall (default 0.78).",
  autoOnIngestLabel: "Auto-tag new articles on ingest",
  autoOnIngestDesc:
    "Runs asynchronously in the background without blocking feed refreshes.",
  backfillLabel: "Backfill untagged articles",
  backfillDesc: (n) =>
    n > 0
      ? `${n} untagged articles detected. Run a batch pass without touching already-tagged articles.`
      : "All articles currently have tags.",
  backfillButton: "Auto-tag untagged articles",
  backfillRunning: "Tagging…",
  backfillEmpty: "No untagged articles matched the current rules or threshold.",
  backfillSummary: ({ processed, taggedArticles, addedTags, l1Hits, l2Hits }) =>
    `Processed ${processed} · Tagged ${taggedArticles} · Added ${addedTags} tags (L1 rules ${l1Hits} / L2 vectors ${l2Hits})`,
  savedToast: "Auto-tagging settings saved",
  manualSafetyNote:
    "Safety guarantee: additive only — manual tags are never overwritten or deleted.",
  controlledTaxonomyNote:
    "Anti-tag-explosion: auto-tagging maps strictly to the controlled canonical taxonomy below; unmatched RSS categories are dropped.",
  hybridReservedNote:
    "Optional L3 LLM fallback is disabled by default; running $0 local L1 + L2 pipeline.",
  retry: "Retry",

  tagManagerTitle: "Canonical Tags & Synonyms",
  tagManagerDesc:
    "Manage canonical tags, colors, and synonym aliases (e.g. AI ← LLM, 人工智能), and merge duplicate or near-synonym tags in one click.",
  tagCountBadge: (count) => `${count} canonical tags`,
  addTagButton: "Add tag",
  mergeModeButton: "Merge tags",
  exitMergeModeButton: "Cancel merge",
  emptyTagsHint:
    'No custom canonical tags yet. Click "Add tag" to create your first topic.',
  tagNameLabel: "Canonical name",
  tagNamePlaceholder: "e.g. AI, Frontend, Systems",
  tagColorLabel: "Tag color",
  tagColorAria: (color) => `Choose color ${color}`,
  tagAliasesLabel: "Synonyms / aliases",
  tagAliasesPlaceholder: "Comma-separated, e.g. LLM, Artificial Intelligence",
  tagAliasesHint:
    "Articles or RSS categories matching any alias normalize to this canonical tag.",
  saveTagButton: "Save changes",
  createTagButton: "Create tag",
  cancelButton: "Cancel",
  editButton: "Edit",
  deleteButton: "Delete",
  articleCountText: (count) => `${count} articles`,
  deleteConfirmText: (name, count) =>
    `Delete "${name}"? This removes tag links from ${count} articles without deleting the articles.`,
  confirmDeleteButton: "Confirm delete",
  tagCreatedToast: (name) => `Created canonical tag "${name}"`,
  tagUpdatedToast: (name) => `Updated canonical tag "${name}"`,
  tagDeletedToast: (name) => `Deleted tag "${name}"`,
  conflictWarning: (kind, existingName, term) => {
    if (kind === "exact_name") {
      return `A tag named "${existingName}" already exists.`;
    }
    if (kind === "alias_match") {
      return `"${term}" is already an alias of "${existingName}". Consider reusing or merging it.`;
    }
    return `Synonymous with existing tag "${existingName}" (cluster: ${term}). Consider adding as an alias instead.`;
  },
  duplicateBannerTitle: (names) =>
    `Synonym / duplicate tags detected: ${names.join(", ")}`,
  duplicateBannerDesc: (targetName) =>
    `Merge into "${targetName}", migrating all article links and preserving old names as aliases.`,
  oneClickMergeButton: "Merge now",
  mergePanelTitle: "Merge duplicate / synonym tags",
  mergeSelectHint: (n) =>
    n < 2
      ? "Select at least 2 tags below to merge."
      : `${n} tags selected. Choose the target canonical tag to keep:`,
  mergeTargetLabel: "Target canonical tag",
  mergePreviewText: (sourceNames, targetName, migratedArticles) =>
    `Merge ${sourceNames.join(", ")} into "${targetName}" (~${migratedArticles} article links migrated; old names preserved as aliases).`,
  confirmMergeButton: "Confirm merge",
  mergeSuccessToast: ({
    mergedCount,
    targetName,
    migratedArticles,
    addedAliases,
  }) =>
    `Merged ${mergedCount} tags into "${targetName}" (${migratedArticles} links migrated${addedAliases.length > 0 ? `, aliases added: ${addedAliases.join(", ")}` : ""})`,
  selectTagForMergeAria: (name) => `Select tag ${name} for merge`,
};

const JA_COPY: AutoTagCopy = {
  ...EN_COPY,
  title: "低コスト自動タグ付け",
  desc: "統制語彙（L1 ルール・同義語）とローカル埋め込みベクトル（L2）で記事に自動タグ付けします（API 費用 $0）。手動タグは上書き・削除されません。",
  enableLabel: "自動タグ付けを有効にする",
  modeLabel: "エンジンモード",
  modeRulesOnly: "ルール・辞書マッチ（0ms・$0）",
  modeLocalEmbedding: "ローカルベクトル意味マッチ（推奨・無料）",
  modeHybrid: "ハイブリッド（L1 + L2 + 予約 L3）",
  scopeLabel: "統制語彙の範囲",
  scopeExistingOnly: "既存タグのみ",
  scopeExistingAndBuiltin: "既存タグ + 内蔵トピック",
  maxTagsLabel: "記事あたりの最大自動タグ数",
  thresholdLabel: "ベクトル類似度のしきい値",
  autoOnIngestLabel: "新着記事を自動でタグ付け",
  backfillLabel: "未タグ記事の一括タグ付け",
  backfillButton: "未タグ記事に一括タグ付け",
  backfillRunning: "処理中…",
  savedToast: "自動タグ付け設定を保存しました",
  retry: "再試行",
  tagManagerTitle: "正規タグと同義語管理",
  addTagButton: "タグを追加",
  mergeModeButton: "タグを統合",
  exitMergeModeButton: "統合をキャンセル",
  editButton: "編集",
  deleteButton: "削除",
  confirmDeleteButton: "削除する",
  confirmMergeButton: "統合する",
  oneClickMergeButton: "今すぐ統合",
};

export function getAutoTagCopy(lang: string): AutoTagCopy {
  const normalized = lang.toLowerCase();
  if (normalized.startsWith("zh")) return ZH_COPY;
  if (normalized.startsWith("ja")) return JA_COPY;
  return EN_COPY;
}
