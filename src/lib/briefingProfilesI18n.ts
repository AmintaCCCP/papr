import type { BriefingProfileId } from "./briefingProfiles";

export interface BriefingProfileCopyItem {
  label: string;
  shortLabel: string;
  description: string;
}

export interface BriefingProfilesCopy {
  triggerAriaLabel: string;
  popoverTitle: string;
  profiles: Record<BriefingProfileId, BriefingProfileCopyItem>;
  focusLabel: string;
  focusPlaceholder: string;
  focusClear: string;
  focusActiveDotTitle: string;
  scheduleProfileLabel: string;
  scheduleProfileInherit: string;
  scheduleFocusLabel: string;
  scheduleFocusPlaceholder: string;
  expandAll: string;
  collapseAll: string;
  sectionToggleExpand: (title: string) => string;
  sectionToggleCollapse: (title: string) => string;
  sectionCountLabel: (count: number) => string;
}

const ZH_COPY: BriefingProfilesCopy = {
  triggerAriaLabel: "选择简报风格与关注重点",
  popoverTitle: "简报风格",
  profiles: {
    default: {
      label: "标准总览",
      shortLabel: "标准总览",
      description: "按主题梳理核心要点与趋势，适合日常通览。",
    },
    news_flash: {
      label: "快讯速览",
      shortLabel: "快讯速览",
      description: "突出时效、关键事实与时间线，适合快速扫读。",
    },
    tech_deep_dive: {
      label: "技术深读",
      shortLabel: "技术深读",
      description: "聚焦架构机制、工程权衡与可复用技术洞见。",
    },
    finance_brief: {
      label: "财经简报",
      shortLabel: "财经简报",
      description: "提炼核心数据、市场信号、催化剂与潜在风险。",
    },
  },
  focusLabel: "本次重点关注",
  focusPlaceholder: "可选：例如关注 AI 基础设施或某家公司动态…",
  focusClear: "清空",
  focusActiveDotTitle: "已设置自定义关注指令",
  scheduleProfileLabel: "简报风格",
  scheduleProfileInherit: "跟随默认（自动）",
  scheduleFocusLabel: "关注指令（可选）",
  scheduleFocusPlaceholder: "每次定时生成时侧重关注的主题…",
  expandAll: "全部展开",
  collapseAll: "全部收起",
  sectionToggleExpand: (title) => `展开章节：${title}`,
  sectionToggleCollapse: (title) => `收起章节：${title}`,
  sectionCountLabel: (count) => `${count} 个主题章节`,
};

const EN_COPY: BriefingProfilesCopy = {
  triggerAriaLabel: "Select briefing style and focus",
  popoverTitle: "Briefing Style",
  profiles: {
    default: {
      label: "Standard Overview",
      shortLabel: "Overview",
      description:
        "Balanced theme synthesis and key takeaways for daily reading.",
    },
    news_flash: {
      label: "News Flash",
      shortLabel: "News Flash",
      description:
        "Breaking takeaways, key facts, and timelines for fast scanning.",
    },
    tech_deep_dive: {
      label: "Tech Deep Dive",
      shortLabel: "Tech Deep Dive",
      description:
        "Architecture, mechanisms, benchmarks, and engineering trade-offs.",
    },
    finance_brief: {
      label: "Finance Brief",
      shortLabel: "Finance Brief",
      description: "Key figures, market signals, catalysts, and notable risks.",
    },
  },
  focusLabel: "Focus instruction",
  focusPlaceholder: "Optional: e.g. prioritize AI infra or compiler updates…",
  focusClear: "Clear",
  focusActiveDotTitle: "Custom focus instruction active",
  scheduleProfileLabel: "Briefing style",
  scheduleProfileInherit: "Follow default (auto)",
  scheduleFocusLabel: "Focus instruction (optional)",
  scheduleFocusPlaceholder: "Optional topic emphasis for this schedule…",
  expandAll: "Expand all",
  collapseAll: "Collapse all",
  sectionToggleExpand: (title) => `Expand section: ${title}`,
  sectionToggleCollapse: (title) => `Collapse section: ${title}`,
  sectionCountLabel: (count) => `${count} themed sections`,
};

const JA_COPY: BriefingProfilesCopy = {
  triggerAriaLabel: "ブリーフィングのスタイルと注目点を選択",
  popoverTitle: "ブリーフィングスタイル",
  profiles: {
    default: {
      label: "標準サマリー",
      shortLabel: "標準サマリー",
      description: "テーマごとに要点と傾向を整理する日常向け構成。",
    },
    news_flash: {
      label: "ニュース速報",
      shortLabel: "ニュース速報",
      description: "速報性・主要事実・時系列を重視した素早い確認向け。",
    },
    tech_deep_dive: {
      label: "技術深掘り",
      shortLabel: "技術深掘り",
      description: "アーキテクチャ、仕組み、トレードオフと技術的知見に集中。",
    },
    finance_brief: {
      label: "金融ブリーフ",
      shortLabel: "金融ブリーフ",
      description: "主要数値、市場シグナル、カタリストとリスクを整理。",
    },
  },
  focusLabel: "今回の注目ポイント",
  focusPlaceholder: "任意：例）AI インフラや特定企業の動向を重視…",
  focusClear: "クリア",
  focusActiveDotTitle: "カスタム注目指示が設定されています",
  scheduleProfileLabel: "ブリーフィングスタイル",
  scheduleProfileInherit: "デフォルトに従う（自動）",
  scheduleFocusLabel: "注目指示（任意）",
  scheduleFocusPlaceholder: "この定期配信で重視するテーマ…",
  expandAll: "すべて展開",
  collapseAll: "すべて折りたたむ",
  sectionToggleExpand: (title) => `セクションを展開: ${title}`,
  sectionToggleCollapse: (title) => `セクションを折りたたむ: ${title}`,
  sectionCountLabel: (count) => `${count} 件のテーマセクション`,
};

export function getBriefingProfilesCopy(
  locale: string | null | undefined,
): BriefingProfilesCopy {
  const lower = (locale ?? "").trim().toLowerCase();
  if (lower.startsWith("zh")) return ZH_COPY;
  if (lower.startsWith("ja")) return JA_COPY;
  return EN_COPY;
}
