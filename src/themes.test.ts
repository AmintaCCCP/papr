// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import en from "./locales/en.json";
import ja from "./locales/ja.json";
import zh from "./locales/zh.json";
import {
  compositeOver,
  contrastRatio,
  extractRuleBlock,
  parseColor,
  parseCustomProps,
} from "./test/cssContrast";
import {
  ALL_PALETTES,
  CLASSIC_PALETTES,
  CLASSIC_THEMES,
  CURATED_PALETTES,
  CURATED_THEMES,
  type CuratedPalette,
  getThemePreset,
  isPalette,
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

  it("validates palette strings and rejects unknown values", () => {
    for (const id of ALL_PALETTES) {
      expect(isPalette(id)).toBe(true);
    }
    expect(isPalette("unknown-theme")).toBe(false);
    expect(isPalette(null)).toBe(false);
    expect(isPalette(undefined)).toBe(false);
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

        const surfaces = [
          "--paper",
          "--panel",
          "--panel-2",
          "--reader",
        ] as const;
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
        if (t["--bento-quote-bg"]) {
          const quoteBg = compositeOver(
            parseColor(t["--bento-quote-bg"]),
            readerBg,
          );
          for (const fgKey of textTokens) {
            const ratio = contrastRatio(parseColor(t[fgKey]), quoteBg);
            if (ratio < 4.5) {
              failures.push(
                `${palette}/${mode} ${fgKey} on --bento-quote-bg: ${ratio.toFixed(2)}:1 < 4.5:1`,
              );
            }
          }
        }
        const cssSelector =
          mode === "dark"
            ? `[data-palette="${palette}"][data-mode="dark"]`
            : `[data-palette="${palette}"]`;
        const cssAccent = parseCustomProps(
          extractRuleBlock(presetsCss, cssSelector),
        )["--accent"];
        expect(
          getThemePreset(palette).accents[mode].accent.toLowerCase(),
          `${palette}/${mode} accent parity with themePresets.css`,
        ).toBe(cssAccent?.toLowerCase());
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
