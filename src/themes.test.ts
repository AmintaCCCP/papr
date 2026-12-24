// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import en from "./locales/en.json";
import ja from "./locales/ja.json";
import zh from "./locales/zh.json";
import {
  ALL_PALETTES,
  CLASSIC_PALETTES,
  CLASSIC_THEMES,
  CURATED_PALETTES,
  CURATED_THEMES,
  type CuratedPalette,
  getThemePreset,
  isPalette,
  normalizePalette,
  THEME_PRESETS,
} from "./themes";

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return {
    ...actual,
    setSetting: vi.fn(async () => {}),
  };
});

import { READER_DEFAULTS, useUi } from "./store";

const readRepoFile = (rel: string): string =>
  readFileSync(new URL(rel, import.meta.url), "utf8");

const stylesCss = readRepoFile("./styles.css");
const presetsCss = readRepoFile("./themePresets.css");
const libRs = readRepoFile("../src-tauri/src/lib.rs");

interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

function stripCssComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "");
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(c: number): number {
  const clamped = Math.max(0, Math.min(1, c));
  return clamped <= 0.0031308
    ? 12.92 * clamped
    : 1.055 * clamped ** (1 / 2.4) - 0.055;
}

function parseColor(raw: string): Rgba {
  const value = raw.trim();
  if (value.startsWith("#")) {
    let hex = value.slice(1);
    if (hex.length === 3) {
      hex = hex
        .split("")
        .map((c) => c + c)
        .join("");
    }
    const n = Number.parseInt(hex, 16);
    return {
      r: ((n >> 16) & 0xff) / 255,
      g: ((n >> 8) & 0xff) / 255,
      b: (n & 0xff) / 255,
      a: 1,
    };
  }
  const rgbMatch = value.match(
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i,
  );
  if (rgbMatch) {
    return {
      r: Number(rgbMatch[1]) / 255,
      g: Number(rgbMatch[2]) / 255,
      b: Number(rgbMatch[3]) / 255,
      a: rgbMatch[4] !== undefined ? Number(rgbMatch[4]) : 1,
    };
  }
  const oklchMatch = value.match(
    /^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\s*\)$/i,
  );
  if (oklchMatch) {
    const L = Number(oklchMatch[1]);
    const C = Number(oklchMatch[2]);
    const hRad = (Number(oklchMatch[3]) * Math.PI) / 180;
    const alpha = oklchMatch[4] !== undefined ? Number(oklchMatch[4]) : 1;
    const a = C * Math.cos(hRad);
    const b = C * Math.sin(hRad);
    const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
    const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
    const s_ = L - 0.0894841775 * a - 1.291485548 * b;
    const l = l_ * l_ * l_;
    const m = m_ * m_ * m_;
    const s = s_ * s_ * s_;
    return {
      r: linearToSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
      g: linearToSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
      b: linearToSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
      a: alpha,
    };
  }
  throw new Error(`Unsupported color: ${raw}`);
}

function compositeOver(fg: Rgba, bg: Rgba): Rgba {
  return {
    r: fg.r * fg.a + bg.r * (1 - fg.a),
    g: fg.g * fg.a + bg.g * (1 - fg.a),
    b: fg.b * fg.a + bg.b * (1 - fg.a),
    a: 1,
  };
}

function luminance(c: Rgba): number {
  return (
    0.2126 * srgbToLinear(c.r) +
    0.7152 * srgbToLinear(c.g) +
    0.0722 * srgbToLinear(c.b)
  );
}

function contrastRatio(fg: Rgba, bg: Rgba): number {
  const effectiveFg = fg.a < 1 ? compositeOver(fg, bg) : fg;
  const l1 = luminance(effectiveFg);
  const l2 = luminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function parseCustomProps(blockBody: string): Record<string, string> {
  const props: Record<string, string> = {};
  for (const match of blockBody.matchAll(/(--[a-zA-Z0-9-]+)\s*:\s*([^;]+);/g)) {
    props[match[1]] = match[2].trim();
  }
  return props;
}

function extractRuleBlock(css: string, selector: string): string {
  const clean = stripCssComments(css);
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|[}\\s])${escaped}\\s*\\{([^}]*)\\}`, "m");
  const match = clean.match(re);
  if (!match) {
    throw new Error(`Missing CSS block for ${selector}`);
  }
  return match[1];
}

function resolveCuratedTokens(
  palette: CuratedPalette,
  mode: "light" | "dark",
): Record<string, string> {
  const tokens: Record<string, string> = {
    ...parseCustomProps(extractRuleBlock(stylesCss, ":root")),
  };
  if (mode === "dark") {
    Object.assign(
      tokens,
      parseCustomProps(extractRuleBlock(stylesCss, '[data-mode="dark"]')),
    );
  }
  Object.assign(
    tokens,
    parseCustomProps(
      extractRuleBlock(presetsCss, `[data-palette="${palette}"]`),
    ),
  );
  if (mode === "dark") {
    Object.assign(
      tokens,
      parseCustomProps(
        extractRuleBlock(
          presetsCss,
          `[data-palette="${palette}"][data-mode="dark"]`,
        ),
      ),
    );
  }
  const preset = getThemePreset(palette);
  tokens["--accent"] = preset.accents[mode].accent;
  tokens["--accent-soft"] = preset.accents[mode].soft;
  tokens["--accent-ink"] = preset.accents[mode].ink;
  return tokens;
}

function lookupPath(obj: Record<string, unknown>, dotted: string): unknown {
  return dotted.split(".").reduce<unknown>((acc, key) => {
    if (acc && typeof acc === "object" && key in acc) {
      return (acc as Record<string, unknown>)[key];
    }
    return undefined;
  }, obj);
}

describe("Theme preset registry & backward compatibility", () => {
  it("preserves all 3 classic palettes and registers all 5 curated presets", () => {
    expect(CLASSIC_PALETTES).toEqual(["paper", "frost", "contrast"]);
    expect(CURATED_PALETTES).toEqual([
      "ink-workbench",
      "frosted-bento",
      "broadsheet-print",
      "botanical-study",
      "obsidian-nocturne",
    ]);
    expect(ALL_PALETTES).toHaveLength(8);
    expect(CLASSIC_THEMES).toHaveLength(3);
    expect(CURATED_THEMES).toHaveLength(5);
    expect(THEME_PRESETS.map((t) => t.id)).toEqual([...ALL_PALETTES]);
  });

  it("validates and normalizes legacy/unknown palette strings safely to paper", () => {
    for (const id of ALL_PALETTES) {
      expect(isPalette(id)).toBe(true);
      expect(normalizePalette(id)).toBe(id);
    }
    expect(isPalette("unknown-theme")).toBe(false);
    expect(normalizePalette("unknown-theme")).toBe("paper");
    expect(normalizePalette(null)).toBe("paper");
    expect(normalizePalette(undefined)).toBe("paper");
  });

  it("keeps Rust cold-start backing RGB values aligned with theme presets", () => {
    // The curated arms must sit before the `(_, true)` / `(_, false)` wildcards
    // that fall back to Paper — after them they would be unreachable dead code
    // while a plain `toContain` still passed.
    const matchStart = libRs.indexOf("let (r, g, b) = match (pal, is_dark) {");
    const wildcardIndex = libRs.indexOf("(_, true) =>", matchStart);
    expect(matchStart).toBeGreaterThan(-1);
    expect(wildcardIndex).toBeGreaterThan(matchStart);
    for (const id of CURATED_PALETTES) {
      const preset = getThemePreset(id);
      for (const mode of ["light", "dark"] as const) {
        const hex = preset.backing[mode];
        const r = `0x${hex.slice(1, 3).toUpperCase()}`;
        const g = `0x${hex.slice(3, 5).toUpperCase()}`;
        const b = `0x${hex.slice(5, 7).toUpperCase()}`;
        const isDark = mode === "dark" ? "true" : "false";
        const arm = `("${id}", ${isDark}) => (${r}, ${g}, ${b})`;
        expect(
          libRs,
          `Missing Rust backing entry for ${id}/${mode} (${hex})`,
        ).toContain(arm);
        expect(
          libRs.indexOf(arm),
          `Rust backing entry for ${id}/${mode} is shadowed by the Paper wildcard`,
        ).toBeLessThan(wildcardIndex);
      }
    }
  });
});

describe("Curated theme WCAG 2.2 AA contrast & Ink Workbench hairline restraint", () => {
  for (const palette of CURATED_PALETTES) {
    for (const mode of ["light", "dark"] as const) {
      it(`passes WCAG 2.2 AA contrast for ${palette}/${mode}`, () => {
        const t = resolveCuratedTokens(palette, mode);
        const hexRe = /^#[0-9a-fA-F]{6}$/;
        expect(t["--paper"]).toMatch(hexRe);
        expect(t["--resize-backing"]).toMatch(hexRe);

        const surfaces = ["--panel", "--panel-2", "--reader"] as const;
        const textTokens = [
          "--ink",
          "--ink-2",
          "--muted",
          "--muted-2",
          "--accent",
          "--danger",
          "--success",
          "--warn",
        ] as const;
        const failures: string[] = [];

        for (const surface of surfaces) {
          const bg = parseColor(t[surface]);
          for (const fgKey of textTokens) {
            const ratio = contrastRatio(parseColor(t[fgKey]), bg);
            if (ratio < 4.5) {
              failures.push(
                `${palette}/${mode} ${fgKey} on ${surface}: ${ratio.toFixed(2)}:1 < 4.5:1`,
              );
            }
          }
          const softBg = compositeOver(parseColor(t["--accent-soft"]), bg);
          const accentInkRatio = contrastRatio(
            parseColor(t["--accent-ink"]),
            softBg,
          );
          if (accentInkRatio < 4.5) {
            failures.push(
              `${palette}/${mode} --accent-ink on --accent-soft (${surface}): ${accentInkRatio.toFixed(2)}:1 < 4.5:1`,
            );
          }
          const borderRatio = contrastRatio(
            parseColor(t["--control-border"]),
            bg,
          );
          if (borderRatio < 3.0) {
            failures.push(
              `${palette}/${mode} --control-border on ${surface}: ${borderRatio.toFixed(2)}:1 < 3.0:1`,
            );
          }
        }

        const onAccentRatio = contrastRatio(
          parseColor(t["--on-accent"]),
          parseColor(t["--accent"]),
        );
        if (onAccentRatio < 4.5) {
          failures.push(
            `${palette}/${mode} --on-accent on --accent: ${onAccentRatio.toFixed(2)}:1 < 4.5:1`,
          );
        }

        const readerBg = parseColor(t["--reader"]);
        for (const hl of [
          "--hl-yellow-bg",
          "--hl-green-bg",
          "--hl-blue-bg",
          "--hl-pink-bg",
          "--hl-purple-bg",
        ] as const) {
          const hlBg = compositeOver(parseColor(t[hl]), readerBg);
          const hlRatio = contrastRatio(parseColor(t["--ink"]), hlBg);
          if (hlRatio < 4.5) {
            failures.push(
              `${palette}/${mode} --ink on ${hl}: ${hlRatio.toFixed(2)}:1 < 4.5:1`,
            );
          }
        }

        expect(failures).toEqual([]);
      });
    }
  }

  it("keeps Ink Workbench light hairlines ultra-subtle (alpha <= 0.10, no heavy black borders)", () => {
    const t = resolveCuratedTokens("ink-workbench", "light");
    const hair = parseColor(t["--hair"]);
    const cardBorder = parseColor(t["--wb-card-border"]);
    const activeBorder = parseColor(t["--wb-card-border-active"]);
    expect(hair.a).toBeLessThanOrEqual(0.1);
    expect(cardBorder.a).toBeLessThanOrEqual(0.1);
    expect(activeBorder.a).toBeLessThanOrEqual(0.25);
  });
});

describe("Tri-lingual theme locale parity", () => {
  const requiredKeys = [
    "settings.appearance.classicThemes",
    "settings.appearance.curatedThemes",
    "settings.appearance.darkNativeBadge",
    ...THEME_PRESETS.flatMap((t) => [t.nameKey, t.descKey]),
  ];

  it("defines every theme key across en.json, zh.json, and ja.json with non-empty strings", () => {
    for (const key of requiredKeys) {
      const enVal = lookupPath(en as Record<string, unknown>, key);
      const zhVal = lookupPath(zh as Record<string, unknown>, key);
      const jaVal = lookupPath(ja as Record<string, unknown>, key);
      expect(typeof enVal, `en missing ${key}`).toBe("string");
      expect(typeof zhVal, `zh missing ${key}`).toBe("string");
      expect(typeof jaVal, `ja missing ${key}`).toBe("string");
      expect(
        (enVal as string).trim().length,
        `en empty ${key}`,
      ).toBeGreaterThan(0);
      expect(
        (zhVal as string).trim().length,
        `zh empty ${key}`,
      ).toBeGreaterThan(0);
      expect(
        (jaVal as string).trim().length,
        `ja empty ${key}`,
      ).toBeGreaterThan(0);
    }
  });
});

describe("Theme store behavior & non-locking typography recommendations", () => {
  beforeEach(() => {
    localStorage.clear();
    useUi.getState().setMode("light");
    useUi.getState().setPalette("paper");
    useUi.getState().resetReaderTypography();
  });

  it("switches to dark mode automatically when selecting dark-first Obsidian Nocturne from light mode, while allowing explicit light fallback", () => {
    useUi.getState().setMode("light");
    useUi.getState().setPalette("obsidian-nocturne");
    expect(useUi.getState().palette).toBe("obsidian-nocturne");
    expect(useUi.getState().mode).toBe("dark");

    // User can still explicitly choose light fallback
    useUi.getState().setMode("light");
    expect(useUi.getState().palette).toBe("obsidian-nocturne");
    expect(useUi.getState().mode).toBe("light");
  });

  it("tracks manual typography overrides without locking out Aa controls", () => {
    useUi.getState().setPalette("ink-workbench");
    expect(useUi.getState().readerFontCustomized).toBe(false);
    expect(useUi.getState().readerLeadingCustomized).toBe(false);

    useUi.getState().setReaderFont("mono");
    useUi.getState().setReader({ readerLeading: 190 });
    expect(useUi.getState().readerFont).toBe("mono");
    expect(useUi.getState().readerFontCustomized).toBe(true);
    expect(useUi.getState().readerLeading).toBe(190);
    expect(useUi.getState().readerLeadingCustomized).toBe(true);

    useUi.getState().resetReaderTypography();
    expect(useUi.getState().readerFont).toBe(READER_DEFAULTS.readerFont);
    expect(useUi.getState().readerFontCustomized).toBe(false);
    expect(useUi.getState().readerLeadingCustomized).toBe(false);
  });
});
