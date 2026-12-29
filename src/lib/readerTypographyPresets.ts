import { READER_BOUNDS, type ReaderAlign, type ReaderFont } from "../store";

export const READER_TYPOGRAPHY_PRESETS_STORAGE_KEY =
  "papr:reader-typography-presets:v1";

export const MAX_CUSTOM_TYPOGRAPHY_PRESETS = 5;

export interface ReaderTypographyValues {
  readerFont: ReaderFont;
  readerCustomFont: string;
  readerSize: number;
  readerLeading: number;
  readerWidth: number;
  readerParagraphGap: number;
  readerLetterSpacing: number;
  readerAlign: ReaderAlign;
}

export interface ReaderTypographyPreset {
  id: string;
  name: string;
  subtitle?: string;
  builtin?: boolean;
  values: ReaderTypographyValues;
}

export interface ReaderTypographyPresetCopy {
  sectionTitle: string;
  saveCurrent: string;
  namePlaceholder: string;
  nameAriaLabel: string;
  saveConfirm: string;
  cancel: string;
  deletePresetAria: (name: string) => string;
  maxReached: string;
  customRowAria: string;
  presetsGroupAria: string;
}

const VALID_FONTS = new Set<ReaderFont>([
  "serif",
  "sans",
  "hyperlegible",
  "mono",
  "system-serif",
  "system-sans",
  "custom",
]);

type PresetLocale = "zh" | "ja" | "en";

function resolvePresetLocale(lang: string): PresetLocale {
  const normalized = lang.toLowerCase();
  if (normalized.startsWith("zh")) return "zh";
  if (normalized.startsWith("ja")) return "ja";
  return "en";
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

export function getBuiltinTypographyPresets(
  lang: string,
): ReaderTypographyPreset[] {
  const locale = resolvePresetLocale(lang);
  return [
    {
      id: "builtin-long-read",
      name:
        locale === "zh"
          ? "长文深读"
          : locale === "ja"
            ? "長文精読"
            : "Long Read",
      subtitle:
        locale === "zh"
          ? "衬线 · 18px"
          : locale === "ja"
            ? "明朝・18px"
            : "Serif · 18px",
      builtin: true,
      values: {
        readerFont: "serif",
        readerCustomFont: "",
        readerSize: 18,
        readerLeading: 180,
        readerWidth: 680,
        readerParagraphGap: 135,
        readerLetterSpacing: 5,
        readerAlign: "left",
      },
    },
    {
      id: "builtin-tech-docs",
      name:
        locale === "zh"
          ? "技术文档"
          : locale === "ja"
            ? "技術ドキュメント"
            : "Tech Docs",
      subtitle:
        locale === "zh"
          ? "无衬线 · 16px"
          : locale === "ja"
            ? "ゴシック・16px"
            : "Sans · 16px",
      builtin: true,
      values: {
        readerFont: "sans",
        readerCustomFont: "",
        readerSize: 16,
        readerLeading: 165,
        readerWidth: 760,
        readerParagraphGap: 110,
        readerLetterSpacing: 0,
        readerAlign: "left",
      },
    },
    {
      id: "builtin-compact-scan",
      name:
        locale === "zh"
          ? "紧凑速览"
          : locale === "ja"
            ? "コンパクト"
            : "Compact",
      subtitle:
        locale === "zh"
          ? "无衬线 · 15px"
          : locale === "ja"
            ? "ゴシック・15px"
            : "Sans · 15px",
      builtin: true,
      values: {
        readerFont: "sans",
        readerCustomFont: "",
        readerSize: 15,
        readerLeading: 150,
        readerWidth: 640,
        readerParagraphGap: 85,
        readerLetterSpacing: 0,
        readerAlign: "left",
      },
    },
  ];
}

export function getTypographyPresetCopy(
  lang: string,
): ReaderTypographyPresetCopy {
  const locale = resolvePresetLocale(lang);
  if (locale === "zh") {
    return {
      sectionTitle: "场景预设",
      saveCurrent: "+ 保存当前",
      namePlaceholder: "输入预设名称…",
      nameAriaLabel: "自定义排版预设名称",
      saveConfirm: "保存",
      cancel: "取消",
      deletePresetAria: (name) => `删除预设 ${name}`,
      maxReached: `最多保存 ${MAX_CUSTOM_TYPOGRAPHY_PRESETS} 个自定义预设`,
      customRowAria: "自定义排版预设",
      presetsGroupAria: "阅读排版场景预设",
    };
  }
  if (locale === "ja") {
    return {
      sectionTitle: "シーンプリセット",
      saveCurrent: "+ 現在の設定を保存",
      namePlaceholder: "プリセット名を入力…",
      nameAriaLabel: "カスタム組版プリセット名",
      saveConfirm: "保存",
      cancel: "キャンセル",
      deletePresetAria: (name) => `プリセット「${name}」を削除`,
      maxReached: `カスタムプリセットは最大 ${MAX_CUSTOM_TYPOGRAPHY_PRESETS} 件まで保存できます`,
      customRowAria: "カスタム組版プリセット",
      presetsGroupAria: "読書組版シーンプリセット",
    };
  }
  return {
    sectionTitle: "Scene presets",
    saveCurrent: "+ Save current",
    namePlaceholder: "Preset name…",
    nameAriaLabel: "Custom typography preset name",
    saveConfirm: "Save",
    cancel: "Cancel",
    deletePresetAria: (name) => `Delete preset ${name}`,
    maxReached: `Up to ${MAX_CUSTOM_TYPOGRAPHY_PRESETS} custom presets`,
    customRowAria: "Custom typography presets",
    presetsGroupAria: "Reading typography scene presets",
  };
}

function sanitizeValues(raw: unknown): ReaderTypographyValues | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const font =
    typeof r.readerFont === "string" &&
    VALID_FONTS.has(r.readerFont as ReaderFont)
      ? (r.readerFont as ReaderFont)
      : "serif";
  const align: ReaderAlign = r.readerAlign === "justify" ? "justify" : "left";
  const num = (v: unknown, fallback: number) =>
    typeof v === "number" && Number.isFinite(v) ? v : fallback;
  return {
    readerFont: font,
    readerCustomFont:
      typeof r.readerCustomFont === "string"
        ? r.readerCustomFont.slice(0, 80)
        : "",
    readerSize: clamp(
      Math.round(num(r.readerSize, 17)),
      READER_BOUNDS.size.min,
      READER_BOUNDS.size.max,
    ),
    readerLeading: clamp(
      Math.round(num(r.readerLeading, 165)),
      READER_BOUNDS.leading.min,
      READER_BOUNDS.leading.max,
    ),
    readerWidth: clamp(
      Math.round(num(r.readerWidth, 680)),
      READER_BOUNDS.width.min,
      READER_BOUNDS.width.max,
    ),
    readerParagraphGap: clamp(
      Math.round(num(r.readerParagraphGap, 105)),
      READER_BOUNDS.paragraphGap.min,
      READER_BOUNDS.paragraphGap.max,
    ),
    readerLetterSpacing: clamp(
      Math.round(num(r.readerLetterSpacing, 3)),
      READER_BOUNDS.letterSpacing.min,
      READER_BOUNDS.letterSpacing.max,
    ),
    readerAlign: align,
  };
}

export function loadCustomTypographyPresets(): ReaderTypographyPreset[] {
  try {
    const raw = localStorage.getItem(READER_TYPOGRAPHY_PRESETS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: ReaderTypographyPreset[] = [];
    const seenIds = new Set<string>();
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const id = typeof rec.id === "string" ? rec.id.trim() : "";
      const name = typeof rec.name === "string" ? rec.name.trim() : "";
      const values = sanitizeValues(rec.values);
      if (!id || !name || !values || seenIds.has(id)) continue;
      seenIds.add(id);
      out.push({ id, name: name.slice(0, 24), values });
      if (out.length >= MAX_CUSTOM_TYPOGRAPHY_PRESETS) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function saveCustomTypographyPresets(
  presets: ReaderTypographyPreset[],
): void {
  try {
    const trimmed = presets
      .filter((p) => !p.builtin)
      .slice(0, MAX_CUSTOM_TYPOGRAPHY_PRESETS);
    localStorage.setItem(
      READER_TYPOGRAPHY_PRESETS_STORAGE_KEY,
      JSON.stringify(trimmed),
    );
  } catch {
    // Ignore storage quota or private-mode failures.
  }
}

export function createCustomTypographyPreset(
  name: string,
  values: ReaderTypographyValues,
): ReaderTypographyPreset {
  const cleanName = name.trim().slice(0, 24);
  const id = `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  return {
    id,
    name: cleanName,
    values: { ...values },
  };
}

export function findActivePresetId(
  current: ReaderTypographyValues,
  presets: readonly ReaderTypographyPreset[],
): string | null {
  for (const preset of presets) {
    const v = preset.values;
    const customFontMatches =
      v.readerFont !== "custom" ||
      v.readerCustomFont.trim() === current.readerCustomFont.trim();
    if (
      v.readerFont === current.readerFont &&
      customFontMatches &&
      v.readerSize === current.readerSize &&
      v.readerLeading === current.readerLeading &&
      v.readerWidth === current.readerWidth &&
      v.readerParagraphGap === current.readerParagraphGap &&
      v.readerLetterSpacing === current.readerLetterSpacing &&
      v.readerAlign === current.readerAlign
    ) {
      return preset.id;
    }
  }
  return null;
}
