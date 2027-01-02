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
  hybridReservedNote: string;
  retry: string;
}

const ZH_COPY: AutoTagCopy = {
  title: "低成本自动打标",
  desc: "通过本地规则词表（L1）与本地向量语义匹配（L2）为文章自动添加标签，默认零 API 费用，永不覆盖或删除你的手动标签。",
  enableLabel: "启用自动打标",
  enableDesc: "开启后，可自动为新入库文章或存量未打标文章补充主题标签。",
  modeLabel: "打标引擎模式",
  modeDesc: "优先使用零成本 L1 规则，不足上限时由本地向量语义补齐。",
  modeRulesOnly: "规则与词表匹配（0ms，$0）",
  modeLocalEmbedding: "本地向量语义匹配（推荐，零费用）",
  modeHybrid: "混合漏斗（L1 + L2 + 预留 L3 兜底）",
  embeddingReadyBadge: (engine, indexed, total) =>
    `本地向量已就绪（${engine} · 已索引 ${indexed}/${total} 篇）`,
  embeddingFallbackBadge: "本地向量未就绪，当前将自动降级为 L1 规则匹配",
  scopeLabel: "标签来源范围",
  scopeDesc: "选择仅复用你的个人标签，或同时启用 12 类内置双语精选主题。",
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
  hybridReservedNote:
    "L3 低成本 LLM 兜底默认关闭，当前执行 L1 + L2 零费用本地管线。",
  retry: "重试",
};

const EN_COPY: AutoTagCopy = {
  title: "Low-Cost Auto-Tagging",
  desc: "Automatically tag articles using zero-cost local rules (L1) and local semantic embeddings (L2) with $0 API spend. Manual tags are never overwritten or removed.",
  enableLabel: "Enable auto-tagging",
  enableDesc:
    "Automatically attach topic tags to newly ingested or untagged articles.",
  modeLabel: "Tagging engine mode",
  modeDesc:
    "Runs fast L1 rules first, then fills remaining slots with local semantic similarity.",
  modeRulesOnly: "Rules & lexicon only (0ms, $0)",
  modeLocalEmbedding: "Local semantic embeddings (Recommended, $0)",
  modeHybrid: "Hybrid funnel (L1 + L2 + reserved L3)",
  embeddingReadyBadge: (engine, indexed, total) =>
    `Local embeddings ready (${engine} · ${indexed}/${total} indexed)`,
  embeddingFallbackBadge:
    "Local embedding model not ready — gracefully falling back to L1 rules",
  scopeLabel: "Tag vocabulary scope",
  scopeDesc:
    "Restrict to your existing tags or include 12 curated bilingual built-in topics.",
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
  hybridReservedNote:
    "Optional L3 LLM fallback is disabled by default; running $0 local L1 + L2 pipeline.",
  retry: "Retry",
};

const JA_COPY: AutoTagCopy = {
  ...EN_COPY,
  title: "低コスト自動タグ付け",
  desc: "ローカルルール（L1）とローカル埋め込みベクトル（L2）で記事に自動タグ付けします（API 費用 $0）。手動タグは上書き・削除されません。",
  enableLabel: "自動タグ付けを有効にする",
  modeLabel: "エンジンモード",
  modeRulesOnly: "ルール・辞書マッチ（0ms・$0）",
  modeLocalEmbedding: "ローカルベクトル意味マッチ（推奨・無料）",
  modeHybrid: "ハイブリッド（L1 + L2 + 予約 L3）",
  scopeLabel: "タグ候補の範囲",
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
};

export function getAutoTagCopy(lang: string): AutoTagCopy {
  const normalized = lang.toLowerCase();
  if (normalized.startsWith("zh")) return ZH_COPY;
  if (normalized.startsWith("ja")) return JA_COPY;
  return EN_COPY;
}
