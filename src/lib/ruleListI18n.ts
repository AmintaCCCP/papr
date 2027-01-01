// Trilingual copy for the Automation Rules management toolbar, clone action,
// and JSON backup export/import flows. Kept self-contained to avoid adding new
// keys to shared locale files.

export type RuleListLang = "zh" | "en" | "ja";

export interface RuleListCopy {
  searchPlaceholder: string;
  searchAria: string;
  clearSearchAria: string;
  toggleFilters: string;
  statusGroupAria: string;
  statusAll: string;
  statusEnabled: string;
  statusDisabled: string;
  statusExpired: string;
  actionGroupAria: string;
  actionAll: string;
  actionSkip: string;
  actionRead: string;
  actionStar: string;
  actionTag: string;
  actionRewrite: string;
  actionAuto: string;
  matchCount: (shown: number, total: number) => string;
  resetFilters: string;
  filteredEmpty: string;
  cloneRule: string;
  cloneSuffix: string;
  exportRules: string;
  importRules: string;
  importingRules: string;
  exportSuccess: (count: number) => string;
  importSuccess: (imported: number, skipped: number) => string;
  importAllSkipped: (skipped: number) => string;
  importErrorInvalidJson: string;
  importErrorInvalidFormat: string;
  importErrorUnsupportedVersion: string;
  importErrorEmpty: string;
  importFileInputAria: string;
}

const COPY: Record<RuleListLang, RuleListCopy> = {
  zh: {
    searchPlaceholder: "搜索规则名称、条件关键词、标签、订阅源…",
    searchAria: "搜索自动化规则",
    clearSearchAria: "清空搜索关键词",
    toggleFilters: "筛选",
    statusGroupAria: "按状态筛选规则",
    statusAll: "全部",
    statusEnabled: "启用中",
    statusDisabled: "已停用",
    statusExpired: "已过期",
    actionGroupAria: "按动作类型筛选规则",
    actionAll: "全部动作",
    actionSkip: "丢弃",
    actionRead: "标为已读",
    actionStar: "加星",
    actionTag: "添加标签",
    actionRewrite: "替换文本",
    actionAuto: "推送与自动动作",
    matchCount: (shown, total) => `已显示 ${shown} / 共 ${total} 条`,
    resetFilters: "重置筛选",
    filteredEmpty: "没有符合当前筛选条件的自动化规则。",
    cloneRule: "克隆为新规则",
    cloneSuffix: "（副本）",
    exportRules: "导出",
    importRules: "导入",
    importingRules: "导入中…",
    exportSuccess: (count) => `已导出 ${count} 条自动化规则`,
    importSuccess: (imported, skipped) =>
      skipped > 0
        ? `已导入 ${imported} 条规则，跳过 ${skipped} 条无效项`
        : `已导入 ${imported} 条自动化规则`,
    importAllSkipped: (skipped) =>
      `未导入任何规则：${skipped} 条记录格式无效或缺少必填字段`,
    importErrorInvalidJson: "导入失败：文件不是有效的 JSON 格式",
    importErrorInvalidFormat: "导入失败：缺少 rules 数组，请确认备份文件格式",
    importErrorUnsupportedVersion: "导入失败：不支持的备份文件版本",
    importErrorEmpty: "导入失败：备份文件中不包含任何规则",
    importFileInputAria: "选择规则备份 JSON 文件",
  },
  en: {
    searchPlaceholder: "Search rule name, keyword, tag, feed…",
    searchAria: "Search automation rules",
    clearSearchAria: "Clear search query",
    toggleFilters: "Filters",
    statusGroupAria: "Filter rules by status",
    statusAll: "All",
    statusEnabled: "Enabled",
    statusDisabled: "Disabled",
    statusExpired: "Expired",
    actionGroupAria: "Filter rules by action",
    actionAll: "All actions",
    actionSkip: "Discard",
    actionRead: "Mark read",
    actionStar: "Star",
    actionTag: "Add tag",
    actionRewrite: "Rewrite",
    actionAuto: "Push & auto actions",
    matchCount: (shown, total) => `Showing ${shown} of ${total}`,
    resetFilters: "Reset filters",
    filteredEmpty: "No automation rules match the current filters.",
    cloneRule: "Clone as new rule",
    cloneSuffix: " (Copy)",
    exportRules: "Export",
    importRules: "Import",
    importingRules: "Importing…",
    exportSuccess: (count) => `Exported ${count} automation rules`,
    importSuccess: (imported, skipped) =>
      skipped > 0
        ? `Imported ${imported} rules (${skipped} invalid skipped)`
        : `Imported ${imported} automation rules`,
    importAllSkipped: (skipped) =>
      `No rules imported: ${skipped} entries were invalid`,
    importErrorInvalidJson: "Import failed: file is not valid JSON",
    importErrorInvalidFormat:
      "Import failed: missing rules array in backup file",
    importErrorUnsupportedVersion: "Import failed: unsupported backup version",
    importErrorEmpty: "Import failed: backup file contains no rules",
    importFileInputAria: "Choose rules backup JSON file",
  },
  ja: {
    searchPlaceholder: "ルール名・条件キーワード・タグ・フィードで検索…",
    searchAria: "自動化ルールを検索",
    clearSearchAria: "検索語をクリア",
    toggleFilters: "フィルター",
    statusGroupAria: "ステータスでルールを絞り込み",
    statusAll: "すべて",
    statusEnabled: "有効",
    statusDisabled: "無効",
    statusExpired: "期限切れ",
    actionGroupAria: "アクション種別でルールを絞り込み",
    actionAll: "全アクション",
    actionSkip: "除外",
    actionRead: "既読にする",
    actionStar: "スター",
    actionTag: "タグ追加",
    actionRewrite: "テキスト置換",
    actionAuto: "通知・自動アクション",
    matchCount: (shown, total) => `${shown} / 全 ${total} 件を表示`,
    resetFilters: "フィルターをリセット",
    filteredEmpty: "現在の条件に一致する自動化ルールはありません。",
    cloneRule: "複製して新規作成",
    cloneSuffix: "（コピー）",
    exportRules: "エクスポート",
    importRules: "インポート",
    importingRules: "インポート中…",
    exportSuccess: (count) => `${count} 件の自動化ルールをエクスポートしました`,
    importSuccess: (imported, skipped) =>
      skipped > 0
        ? `${imported} 件をインポートしました（無効 ${skipped} 件をスキップ）`
        : `${imported} 件の自動化ルールをインポートしました`,
    importAllSkipped: (skipped) =>
      `インポートできませんでした（無効な項目 ${skipped} 件）`,
    importErrorInvalidJson:
      "インポート失敗：有効な JSON ファイルではありません",
    importErrorInvalidFormat:
      "インポート失敗：バックアップ形式に rules 配列が見つかりません",
    importErrorUnsupportedVersion:
      "インポート失敗：未対応のバックアップバージョン",
    importErrorEmpty: "インポート失敗：ルールが含まれていません",
    importFileInputAria: "ルールバックアップ JSON ファイルを選択",
  },
};

function resolveRuleListLang(lang?: string): RuleListLang {
  const lower = (lang ?? "en").toLowerCase();
  if (lower.startsWith("zh")) return "zh";
  if (lower.startsWith("ja")) return "ja";
  return "en";
}

export function getRuleListCopy(lang?: string): RuleListCopy {
  return COPY[resolveRuleListLang(lang)];
}
