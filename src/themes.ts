import type { ReaderFont, ResolvedMode } from "./store";

export type ClassicPalette = "paper" | "frost" | "contrast";

export type CuratedPalette =
  | "ink-workbench"
  | "frosted-bento"
  | "broadsheet-print"
  | "botanical-study"
  | "obsidian-nocturne";

export type Palette = ClassicPalette | CuratedPalette;

export type ThemeCategory = "classic" | "curated";

export type ThemePreviewLayout =
  "flush" | "cards" | "bento" | "broadsheet" | "botanical" | "nocturne";

export interface ThemeAccentSet {
  accent: string;
  soft: string;
  ink: string;
}

export interface ThemePreviewSwatch {
  floor: string;
  sidebar: string;
  list: string;
  reader: string;
  accent: string;
  ink: string;
  hair: string;
  layout: ThemePreviewLayout;
}

export interface ThemePresetDefinition {
  id: Palette;
  category: ThemeCategory;
  /** Prefer dark mode when the user picks this theme from a light state. */
  darkFirst?: boolean;
  nameKey: string;
  descKey: string;
  accents: Record<ResolvedMode, ThemeAccentSet>;
  /** Hex mirror of `--reader` / `--resize-backing` for native window backing. */
  backing: Record<ResolvedMode, string>;
  preview: Record<ResolvedMode, ThemePreviewSwatch>;
  /** Recommended defaults applied only when the user has not manually overridden them. */
  recommendedTypography?: {
    readerFont?: ReaderFont;
    readerLeading?: number;
  };
}

export const CLASSIC_PALETTES: readonly ClassicPalette[] = [
  "paper",
  "frost",
  "contrast",
];

export const CURATED_PALETTES: readonly CuratedPalette[] = [
  "ink-workbench",
  "frosted-bento",
  "broadsheet-print",
  "botanical-study",
  "obsidian-nocturne",
];

export const ALL_PALETTES: readonly Palette[] = [
  ...CLASSIC_PALETTES,
  ...CURATED_PALETTES,
];

export const THEME_PRESETS: readonly ThemePresetDefinition[] = [
  {
    id: "paper",
    category: "classic",
    nameKey: "settings.appearance.palettePaper",
    descKey: "settings.appearance.palettePaperDesc",
    accents: {
      light: {
        accent: "oklch(0.53 0.13 38)",
        soft: "oklch(0.94 0.04 50)",
        ink: "oklch(0.42 0.10 38)",
      },
      dark: {
        accent: "oklch(0.74 0.13 45)",
        soft: "oklch(0.32 0.06 40)",
        ink: "oklch(0.80 0.10 45)",
      },
    },
    backing: { light: "#FBF9F3", dark: "#1D1E1F" },
    preview: {
      light: {
        floor: "#F6F3EC",
        sidebar: "#FBF9F3",
        list: "#FFFEFA",
        reader: "#FBF9F3",
        accent: "#A4532E",
        ink: "#1A1816",
        hair: "#E3DDD2",
        layout: "flush",
      },
      dark: {
        floor: "#0A0B0C",
        sidebar: "#131415",
        list: "#19191A",
        reader: "#1D1E1F",
        accent: "#D4885C",
        ink: "#EBE7E4",
        hair: "#2E3033",
        layout: "flush",
      },
    },
  },
  {
    id: "frost",
    category: "classic",
    nameKey: "settings.appearance.paletteFrost",
    descKey: "settings.appearance.paletteFrostDesc",
    accents: {
      light: {
        accent: "#0060CC",
        soft: "rgba(0, 122, 255, 0.13)",
        ink: "#0057B8",
      },
      dark: {
        accent: "#4DA3FF",
        soft: "rgba(10, 132, 255, 0.20)",
        ink: "#6FB4FF",
      },
    },
    backing: { light: "#FFFFFF", dark: "#1D1F23" },
    preview: {
      light: {
        floor: "#E3E3E8",
        sidebar: "#F2F2F5",
        list: "#FFFFFF",
        reader: "#FFFFFF",
        accent: "#0060CC",
        ink: "#1D1D1F",
        hair: "#DCDCE0",
        layout: "flush",
      },
      dark: {
        floor: "#131417",
        sidebar: "#191A1D",
        list: "#212328",
        reader: "#1D1F23",
        accent: "#4DA3FF",
        ink: "#E6E8EC",
        hair: "#32353D",
        layout: "flush",
      },
    },
  },
  {
    id: "contrast",
    category: "classic",
    nameKey: "settings.appearance.paletteContrast",
    descKey: "settings.appearance.paletteContrastDesc",
    accents: {
      light: {
        accent: "#0057D9",
        soft: "rgba(0, 87, 217, 0.14)",
        ink: "#003E9E",
      },
      dark: {
        accent: "#4DA3FF",
        soft: "rgba(10, 132, 255, 0.24)",
        ink: "#8CC4FF",
      },
    },
    backing: { light: "#FFFFFF", dark: "#000000" },
    preview: {
      light: {
        floor: "#FFFFFF",
        sidebar: "#FFFFFF",
        list: "#FFFFFF",
        reader: "#FFFFFF",
        accent: "#0057D9",
        ink: "#000000",
        hair: "#8C8C8C",
        layout: "flush",
      },
      dark: {
        floor: "#000000",
        sidebar: "#000000",
        list: "#0A0A0A",
        reader: "#000000",
        accent: "#4DA3FF",
        ink: "#FFFFFF",
        hair: "#5C5C5C",
        layout: "flush",
      },
    },
  },
  {
    id: "ink-workbench",
    category: "curated",
    nameKey: "settings.appearance.paletteInkWorkbench",
    descKey: "settings.appearance.paletteInkWorkbenchDesc",
    accents: {
      light: {
        accent: "#111111",
        soft: "rgba(17, 17, 17, 0.06)",
        ink: "#111111",
      },
      dark: {
        accent: "#E8E8E4",
        soft: "rgba(232, 232, 228, 0.11)",
        ink: "#F0F0EC",
      },
    },
    backing: { light: "#F7F7F6", dark: "#161615" },
    preview: {
      light: {
        floor: "#F7F7F6",
        sidebar: "#F2F2F0",
        list: "#F7F7F6",
        reader: "#FFFFFF",
        accent: "#111111",
        ink: "#111111",
        hair: "#E7E7E4",
        layout: "cards",
      },
      dark: {
        floor: "#121211",
        sidebar: "#161615",
        list: "#161615",
        reader: "#1E1E1C",
        accent: "#E8E8E4",
        ink: "#EEEEEA",
        hair: "#2A2A27",
        layout: "cards",
      },
    },
    recommendedTypography: {
      readerFont: "sans",
      readerLeading: 185,
    },
  },
  {
    id: "frosted-bento",
    category: "curated",
    nameKey: "settings.appearance.paletteFrostedBento",
    descKey: "settings.appearance.paletteFrostedBentoDesc",
    accents: {
      light: {
        accent: "#2563EB",
        soft: "rgba(37, 99, 235, 0.11)",
        ink: "#1D4ED8",
      },
      dark: {
        accent: "#60A5FA",
        soft: "rgba(96, 165, 250, 0.18)",
        ink: "#93C5FD",
      },
    },
    backing: { light: "#EAEFF6", dark: "#10151F" },
    preview: {
      light: {
        floor: "#EAEFF6",
        sidebar: "#F2F6FC",
        list: "#FFFFFF",
        reader: "#FFFFFF",
        accent: "#2563EB",
        ink: "#162033",
        hair: "#D8E2F0",
        layout: "bento",
      },
      dark: {
        floor: "#0E131C",
        sidebar: "#161E2C",
        list: "#182030",
        reader: "#1A2233",
        accent: "#60A5FA",
        ink: "#E5ECF6",
        hair: "#29354B",
        layout: "bento",
      },
    },
    recommendedTypography: {
      readerFont: "sans",
      readerLeading: 170,
    },
  },
  {
    id: "broadsheet-print",
    category: "curated",
    nameKey: "settings.appearance.paletteBroadsheetPrint",
    descKey: "settings.appearance.paletteBroadsheetPrintDesc",
    accents: {
      light: {
        accent: "#9A3B26",
        soft: "rgba(154, 59, 38, 0.10)",
        ink: "#7D2C1B",
      },
      dark: {
        accent: "#DF7A5E",
        soft: "rgba(223, 122, 94, 0.18)",
        ink: "#F0A28B",
      },
    },
    backing: { light: "#FAF6EE", dark: "#211C17" },
    preview: {
      light: {
        floor: "#E6DEC9",
        sidebar: "#EFE9DC",
        list: "#F6F1E7",
        reader: "#FAF6EE",
        accent: "#9A3B26",
        ink: "#221D17",
        hair: "#DDD3C0",
        layout: "broadsheet",
      },
      dark: {
        floor: "#130F0C",
        sidebar: "#191410",
        list: "#1D1814",
        reader: "#211C17",
        accent: "#DF7A5E",
        ink: "#EAE1D3",
        hair: "#362D24",
        layout: "broadsheet",
      },
    },
    recommendedTypography: {
      readerFont: "serif",
      readerLeading: 175,
    },
  },
  {
    id: "botanical-study",
    category: "curated",
    nameKey: "settings.appearance.paletteBotanicalStudy",
    descKey: "settings.appearance.paletteBotanicalStudyDesc",
    accents: {
      light: {
        accent: "#2D6A4F",
        soft: "rgba(45, 106, 79, 0.11)",
        ink: "#1E4D38",
      },
      dark: {
        accent: "#6AC298",
        soft: "rgba(106, 194, 152, 0.16)",
        ink: "#96DBB8",
      },
    },
    backing: { light: "#FCFDFB", dark: "#19231E" },
    preview: {
      light: {
        floor: "#E3ECE5",
        sidebar: "#EEF3EE",
        list: "#F8FAF7",
        reader: "#FCFDFB",
        accent: "#2D6A4F",
        ink: "#1B2620",
        hair: "#DCE5DF",
        layout: "botanical",
      },
      dark: {
        floor: "#0D1410",
        sidebar: "#121A16",
        list: "#151F1A",
        reader: "#19231E",
        accent: "#6AC298",
        ink: "#E2EBE5",
        hair: "#283830",
        layout: "botanical",
      },
    },
    recommendedTypography: {
      readerFont: "serif",
      readerLeading: 175,
    },
  },
  {
    id: "obsidian-nocturne",
    category: "curated",
    darkFirst: true,
    nameKey: "settings.appearance.paletteObsidianNocturne",
    descKey: "settings.appearance.paletteObsidianNocturneDesc",
    accents: {
      light: {
        accent: "#8C5819",
        soft: "rgba(140, 88, 25, 0.11)",
        ink: "#6E4310",
      },
      dark: {
        accent: "#D99B52",
        soft: "rgba(217, 155, 82, 0.16)",
        ink: "#E8B87D",
      },
    },
    backing: { light: "#F6F2EA", dark: "#1C2026" },
    preview: {
      light: {
        floor: "#EAE3D7",
        sidebar: "#EFE9DF",
        list: "#F3EEE6",
        reader: "#F6F2EA",
        accent: "#8C5819",
        ink: "#231E18",
        hair: "#DED6C8",
        layout: "nocturne",
      },
      dark: {
        floor: "#0D0F12",
        sidebar: "#14171B",
        list: "#181B20",
        reader: "#1C2026",
        accent: "#D99B52",
        ink: "#E4DFD7",
        hair: "#292E36",
        layout: "nocturne",
      },
    },
    recommendedTypography: {
      readerFont: "serif",
      readerLeading: 175,
    },
  },
];

export const CLASSIC_THEMES: readonly ThemePresetDefinition[] =
  THEME_PRESETS.filter((t) => t.category === "classic");

export const CURATED_THEMES: readonly ThemePresetDefinition[] =
  THEME_PRESETS.filter((t) => t.category === "curated");

const THEME_MAP: Record<Palette, ThemePresetDefinition> = Object.fromEntries(
  THEME_PRESETS.map((t) => [t.id, t]),
) as Record<Palette, ThemePresetDefinition>;

export function isPalette(value: unknown): value is Palette {
  return (
    typeof value === "string" &&
    (ALL_PALETTES as readonly string[]).includes(value)
  );
}

export function normalizePalette(value: unknown): Palette {
  return isPalette(value) ? value : "paper";
}

export function getThemePreset(palette: Palette): ThemePresetDefinition {
  return THEME_MAP[palette] ?? THEME_MAP.paper;
}
