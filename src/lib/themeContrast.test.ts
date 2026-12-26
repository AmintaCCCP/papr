import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getThemePreset } from "../themes";
import { HIGHLIGHT_COLORS } from "./highlightColors";

const readRepoFile = (relFromHere: string): string =>
  readFileSync(new URL(relFromHere, import.meta.url), "utf8");

const stylesCss = readRepoFile("../styles.css");
const themePresetsCss = readRepoFile("../themePresets.css");
const einkModeCss = readRepoFile("../einkMode.css");
const mobileCss = readRepoFile("../../src-tauri/mobile-web/styles.css");
const popupHtml = readRepoFile("../../extension/popup.html");
const indexHtml = readRepoFile("../../index.html");

interface Rgba {
  r: number; // 0..1 sRGB
  g: number; // 0..1 sRGB
  b: number; // 0..1 sRGB
  a: number; // 0..1
}

type PaletteName = "paper" | "frost" | "contrast";
type ModeName = "light" | "dark";

const WCAG_TEXT_AA = 4.5;
const WCAG_TEXT_AAA = 7.0;
const WCAG_NON_TEXT_AA = 3.0;
const DARK_INVERTED_MIN = 6.0;

function stripCssComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "");
}

function srgbChannelToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function linearChannelToSrgb(c: number): number {
  const clamped = Math.max(0, Math.min(1, c));
  return clamped <= 0.0031308
    ? 12.92 * clamped
    : 1.055 * clamped ** (1 / 2.4) - 0.055;
}

/** Parse #RGB, #RRGGBB, rgb(...), rgba(...), or oklch(L C H [/ alpha]) into sRGB. */
function parseColor(raw: string): Rgba {
  const value = raw.trim();

  if (value.startsWith("#")) {
    let hex = value.slice(1);
    if (hex.length === 3) {
      hex = hex
        .split("")
        .map((ch) => ch + ch)
        .join("");
    }
    if (hex.length !== 6) {
      throw new Error(`Unsupported hex color: ${raw}`);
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

    const rLin = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
    const gLin = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
    const bLin = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

    return {
      r: linearChannelToSrgb(rLin),
      g: linearChannelToSrgb(gLin),
      b: linearChannelToSrgb(bLin),
      a: alpha,
    };
  }

  throw new Error(`Unsupported color format: ${raw}`);
}

function compositeOver(fg: Rgba, bg: Rgba): Rgba {
  const alpha = fg.a;
  return {
    r: fg.r * alpha + bg.r * (1 - alpha),
    g: fg.g * alpha + bg.g * (1 - alpha),
    b: fg.b * alpha + bg.b * (1 - alpha),
    a: 1,
  };
}

function relativeLuminance(c: Rgba): number {
  return (
    0.2126 * srgbChannelToLinear(c.r) +
    0.7152 * srgbChannelToLinear(c.g) +
    0.0722 * srgbChannelToLinear(c.b)
  );
}

function contrastRatio(fg: Rgba, bg: Rgba): number {
  const effectiveFg = fg.a < 1 ? compositeOver(fg, bg) : fg;
  const l1 = relativeLuminance(effectiveFg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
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
    throw new Error(`CSS rule block not found for selector: ${selector}`);
  }
  return match[1];
}

function extractMediaBlock(css: string, query: string): string {
  const clean = stripCssComments(css);
  const idx = clean.indexOf(query);
  if (idx === -1) {
    throw new Error(`Media block not found: ${query}`);
  }
  const openBrace = clean.indexOf("{", idx);
  let depth = 0;
  for (let i = openBrace; i < clean.length; i += 1) {
    if (clean[i] === "{") depth += 1;
    else if (clean[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        return clean.slice(openBrace + 1, i);
      }
    }
  }
  throw new Error(`Unclosed media block: ${query}`);
}

function extractStyleTag(html: string): string {
  const match = html.match(/<style[^>]*>([\s\S]*?)<\/style>/i);
  if (!match) {
    throw new Error("No <style> block found in HTML");
  }
  return match[1];
}

/** The runtime accent for a (palette, mode) now comes from the single source of
 *  truth in `themes.ts`; App.tsx applies it verbatim. */
function themeAccents(
  palette: PaletteName,
  mode: ModeName,
): { accent: string; soft: string; ink: string } {
  return getThemePreset(palette).accents[mode];
}

function resolveDesktopTokens(
  palette: PaletteName,
  mode: ModeName,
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
  if (palette !== "paper") {
    Object.assign(
      tokens,
      parseCustomProps(
        extractRuleBlock(stylesCss, `[data-palette="${palette}"]`),
      ),
    );
  }
  if (mode === "dark") {
    Object.assign(
      tokens,
      parseCustomProps(
        extractRuleBlock(
          stylesCss,
          `[data-palette="${palette}"][data-mode="dark"]`,
        ),
      ),
    );
  }

  const accents = themeAccents(palette, mode);
  tokens["--accent"] = accents.accent;
  tokens["--accent-soft"] = accents.soft;
  tokens["--accent-ink"] = accents.ink;
  return tokens;
}

interface ContrastCheck {
  label: string;
  fg: string;
  bg: string;
  min: number;
  bgBase?: string;
}

function assertContrastChecks(checks: ContrastCheck[]): void {
  const failures: string[] = [];
  for (const check of checks) {
    let bgColor = parseColor(check.bg);
    if (bgColor.a < 1) {
      if (!check.bgBase) {
        throw new Error(`Translucent bg requires bgBase: ${check.label}`);
      }
      bgColor = compositeOver(bgColor, parseColor(check.bgBase));
    }
    const fgColor = parseColor(check.fg);
    const ratio = contrastRatio(fgColor, bgColor);
    if (ratio < check.min) {
      failures.push(
        `${check.label}: ${ratio.toFixed(2)}:1 < ${check.min.toFixed(1)}:1 (fg=${check.fg}, bg=${check.bg})`,
      );
    }
  }
  expect(failures).toEqual([]);
}

describe("WCAG 2.2 contrast helpers", () => {
  it("computes canonical black-on-white and equal-color ratios", () => {
    expect(
      contrastRatio(parseColor("#000000"), parseColor("#FFFFFF")),
    ).toBeCloseTo(21, 5);
    expect(
      contrastRatio(parseColor("#736E65"), parseColor("#736E65")),
    ).toBeCloseTo(1, 5);
  });

  it("converts calibrated OKLCH tokens accurately into sRGB contrast", () => {
    const paperAccent = contrastRatio(
      parseColor("oklch(0.53 0.13 38)"),
      parseColor("#FBF9F3"),
    );
    expect(paperAccent).toBeGreaterThanOrEqual(5.3);

    const frostDarkActive = contrastRatio(
      parseColor("#0B0D10"),
      parseColor("#4DA3FF"),
    );
    expect(frostDarkActive).toBeGreaterThanOrEqual(7.4);
  });
});

describe("Highlight colour token mapping", () => {
  it("maps every highlight palette key to its own token in all six themes", () => {
    expect(HIGHLIGHT_COLORS.map((c) => c.key)).toEqual([
      "yellow",
      "green",
      "blue",
      "pink",
      "purple",
    ]);
    const themes: Array<[PaletteName, ModeName]> = [
      ["paper", "light"],
      ["paper", "dark"],
      ["frost", "light"],
      ["frost", "dark"],
      ["contrast", "light"],
      ["contrast", "dark"],
    ];
    for (const [palette, mode] of themes) {
      const tokens = resolveDesktopTokens(palette, mode);
      for (const { key, bg } of HIGHLIGHT_COLORS) {
        expect(bg).toBe(`var(--hl-${key}-bg)`);
        // Per-theme resolution ignores comments and catches a token missing
        // (or misspelled) in any one palette/mode block, not just a count.
        expect(
          tokens[`--hl-${key}-bg`],
          `${palette}/${mode} --hl-${key}-bg`,
        ).toBeTruthy();
      }
    }
    // A merged lookup would silently keep the :root value if the dark block
    // stopped declaring the token, so assert both base blocks directly.
    const lightRoot = parseCustomProps(extractRuleBlock(stylesCss, ":root"));
    const darkRoot = parseCustomProps(
      extractRuleBlock(stylesCss, '[data-mode="dark"]'),
    );
    for (const { key } of HIGHLIGHT_COLORS) {
      expect(lightRoot[`--hl-${key}-bg`], `:root --hl-${key}-bg`).toBeTruthy();
      expect(darkRoot[`--hl-${key}-bg`], `dark --hl-${key}-bg`).toBeTruthy();
    }
  });
});

describe("Desktop theme tokens (WCAG 2.2 AA)", () => {
  const combos: Array<[PaletteName, ModeName]> = [
    ["paper", "light"],
    ["paper", "dark"],
    ["frost", "light"],
    ["frost", "dark"],
    ["contrast", "light"],
    ["contrast", "dark"],
  ];

  it("keeps --paper and --resize-backing in hex format across all six palettes", () => {
    const hexRe = /^#[0-9a-fA-F]{6}$/;
    for (const [palette, mode] of combos) {
      const tokens = resolveDesktopTokens(palette, mode);
      expect(tokens["--paper"], `${palette}/${mode} --paper`).toMatch(hexRe);
      expect(
        tokens["--resize-backing"],
        `${palette}/${mode} --resize-backing`,
      ).toMatch(hexRe);
    }
  });

  it("aligns Paper light and dark --accent in styles.css with the theme presets", () => {
    const rootTokens = parseCustomProps(extractRuleBlock(stylesCss, ":root"));
    const paperDarkTokens = parseCustomProps(
      extractRuleBlock(stylesCss, '[data-palette="paper"][data-mode="dark"]'),
    );
    expect(rootTokens["--accent"]).toBe(themeAccents("paper", "light").accent);
    expect(paperDarkTokens["--accent"]).toBe(
      themeAccents("paper", "dark").accent,
    );
  });

  for (const [palette, mode] of combos) {
    it(`passes text (>= 4.5:1) and non-text (>= 3.0:1) contrast for ${palette}/${mode}`, () => {
      const t = resolveDesktopTokens(palette, mode);
      const surfaces = ["--paper", "--panel", "--panel-2", "--reader"] as const;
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
      const controlBorderTokens = ["--control-border"] as const;

      const checks: ContrastCheck[] = [];

      for (const surface of surfaces) {
        for (const fg of textTokens) {
          checks.push({
            label: `${palette}/${mode} ${fg} on ${surface}`,
            fg: t[fg],
            bg: t[surface],
            min: WCAG_TEXT_AA,
          });
        }
        checks.push({
          label: `${palette}/${mode} --accent-ink on --accent-soft (${surface})`,
          fg: t["--accent-ink"],
          bg: t["--accent-soft"],
          bgBase: t[surface],
          min: WCAG_TEXT_AA,
        });
        for (const border of controlBorderTokens) {
          checks.push({
            label: `${palette}/${mode} ${border} on ${surface}`,
            fg: t[border],
            bg: t[surface],
            min: WCAG_NON_TEXT_AA,
          });
        }
      }

      // Active sidebar item & accent buttons (--on-accent on --accent)
      checks.push({
        label: `${palette}/${mode} --on-accent on --accent`,
        fg: t["--on-accent"],
        bg: t["--accent"],
        min:
          mode === "dark" && (palette === "frost" || palette === "contrast")
            ? DARK_INVERTED_MIN
            : WCAG_TEXT_AA,
      });

      // Danger solid button (--on-solid on --danger-solid)
      checks.push({
        label: `${palette}/${mode} --on-solid on --danger-solid`,
        fg: t["--on-solid"],
        bg: t["--danger-solid"],
        min: WCAG_TEXT_AA,
      });

      // Paper dark active sidebar row uses a translucent neutral lift over --panel
      if (palette === "paper" && mode === "dark") {
        const activeBlock = extractRuleBlock(
          stylesCss,
          '[data-palette="paper"][data-mode="dark"] .sb-item.active',
        );
        const bgMatch = activeBlock.match(/background\s*:\s*([^;]+);/);
        expect(bgMatch).not.toBeNull();
        const activeBg = bgMatch?.[1].trim() ?? "";
        checks.push(
          {
            label: "paper/dark .sb-item.active --ink",
            fg: t["--ink"],
            bg: activeBg,
            bgBase: t["--panel"],
            min: WCAG_TEXT_AA,
          },
          {
            label: "paper/dark .sb-item.active --muted (.sb-count)",
            fg: t["--muted"],
            bg: activeBg,
            bgBase: t["--panel"],
            min: WCAG_TEXT_AA,
          },
        );
      }

      // Article highlight washes composited over --reader
      const highlightBgTokens = [
        "--hl-yellow-bg",
        "--hl-green-bg",
        "--hl-blue-bg",
        "--hl-pink-bg",
        "--hl-purple-bg",
      ] as const;
      const highlightMin =
        palette === "contrast" ? WCAG_TEXT_AAA : WCAG_TEXT_AA;
      for (const hlToken of highlightBgTokens) {
        checks.push({
          label: `${palette}/${mode} --ink on ${hlToken} (--reader)`,
          fg: t["--ink"],
          bg: t[hlToken],
          bgBase: t["--reader"],
          min: highlightMin,
        });
      }

      assertContrastChecks(checks);
    });
  }
});

describe("Mobile PWA theme tokens (WCAG 2.2 AA)", () => {
  const lightTokens = parseCustomProps(extractRuleBlock(mobileCss, ":root"));
  const darkMedia = extractMediaBlock(
    mobileCss,
    "@media (prefers-color-scheme: dark)",
  );
  const darkTokens = {
    ...lightTokens,
    ...parseCustomProps(extractRuleBlock(darkMedia, ":root")),
  };

  it("passes light mode text and non-text contrast checks", () => {
    const t = lightTokens;
    assertContrastChecks([
      {
        label: "mobile/light --text on --bg",
        fg: t["--text"],
        bg: t["--bg"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "mobile/light --text on --bg-paper",
        fg: t["--text"],
        bg: t["--bg-paper"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "mobile/light --text on --bg-elevated",
        fg: t["--text"],
        bg: t["--bg-elevated"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "mobile/light --text-muted on --bg",
        fg: t["--text-muted"],
        bg: t["--bg"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "mobile/light --text-muted on --bg-paper",
        fg: t["--text-muted"],
        bg: t["--bg-paper"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "mobile/light --text-muted on --bg-elevated",
        fg: t["--text-muted"],
        bg: t["--bg-elevated"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "mobile/light --text-faint on --bg",
        fg: t["--text-faint"],
        bg: t["--bg"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "mobile/light --text-faint on --bg-paper",
        fg: t["--text-faint"],
        bg: t["--bg-paper"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "mobile/light --accent on --bg",
        fg: t["--accent"],
        bg: t["--bg"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "mobile/light --accent on --bg-paper",
        fg: t["--accent"],
        bg: t["--bg-paper"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "mobile/light --on-accent on --accent",
        fg: t["--on-accent"],
        bg: t["--accent"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "mobile/light --toast-text on --toast-bg",
        fg: t["--toast-text"],
        bg: t["--toast-bg"],
        bgBase: t["--bg"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "mobile/light --toast-link on --toast-bg",
        fg: t["--toast-link"],
        bg: t["--toast-bg"],
        bgBase: t["--bg"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "mobile/light --star on --bg",
        fg: t["--star"],
        bg: t["--bg"],
        min: WCAG_NON_TEXT_AA,
      },
      {
        label: "mobile/light --control-border on --bg",
        fg: t["--control-border"],
        bg: t["--bg"],
        min: WCAG_NON_TEXT_AA,
      },
      {
        label: "mobile/light --control-border on --bg-paper",
        fg: t["--control-border"],
        bg: t["--bg-paper"],
        min: WCAG_NON_TEXT_AA,
      },
      {
        label: "mobile/light --control-border on --bg-elevated",
        fg: t["--control-border"],
        bg: t["--bg-elevated"],
        min: WCAG_NON_TEXT_AA,
      },
      {
        label: "mobile/light --control-border on --bg-surface",
        fg: t["--control-border"],
        bg: t["--bg-surface"],
        min: WCAG_NON_TEXT_AA,
      },
    ]);
  });

  it("passes dark mode text, non-text, and inverted briefing button contrast checks", () => {
    const t = darkTokens;
    assertContrastChecks([
      {
        label: "mobile/dark --text on --bg",
        fg: t["--text"],
        bg: t["--bg"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "mobile/dark --text on --bg-paper",
        fg: t["--text"],
        bg: t["--bg-paper"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "mobile/dark --text on --bg-surface",
        fg: t["--text"],
        bg: t["--bg-surface"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "mobile/dark --text-muted on --bg",
        fg: t["--text-muted"],
        bg: t["--bg"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "mobile/dark --text-muted on --bg-surface",
        fg: t["--text-muted"],
        bg: t["--bg-surface"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "mobile/dark --text-faint on --bg",
        fg: t["--text-faint"],
        bg: t["--bg"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "mobile/dark --text-faint on --bg-surface",
        fg: t["--text-faint"],
        bg: t["--bg-surface"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "mobile/dark --accent on --bg",
        fg: t["--accent"],
        bg: t["--bg"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "mobile/dark --accent on --bg-surface",
        fg: t["--accent"],
        bg: t["--bg-surface"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "mobile/dark .briefing-generate --on-accent on --accent",
        fg: t["--on-accent"],
        bg: t["--accent"],
        min: DARK_INVERTED_MIN,
      },
      {
        label: "mobile/dark --toast-text on --toast-bg",
        fg: t["--toast-text"],
        bg: t["--toast-bg"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "mobile/dark --toast-link on --toast-bg",
        fg: t["--toast-link"],
        bg: t["--toast-bg"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "mobile/dark --star on --bg",
        fg: t["--star"],
        bg: t["--bg"],
        min: WCAG_NON_TEXT_AA,
      },
      {
        label: "mobile/dark --control-border on --bg",
        fg: t["--control-border"],
        bg: t["--bg"],
        min: WCAG_NON_TEXT_AA,
      },
      {
        label: "mobile/dark --control-border on --bg-elevated",
        fg: t["--control-border"],
        bg: t["--bg-elevated"],
        min: WCAG_NON_TEXT_AA,
      },
      {
        label: "mobile/dark --control-border on --bg-surface",
        fg: t["--control-border"],
        bg: t["--bg-surface"],
        min: WCAG_NON_TEXT_AA,
      },
    ]);
  });
});

describe("Extension popup & boot splash tokens (WCAG 2.2 AA)", () => {
  it("passes browser extension popup contrast checks", () => {
    const popupCss = extractStyleTag(popupHtml);
    const t = parseCustomProps(extractRuleBlock(popupCss, ":root"));
    const btnBlock = extractRuleBlock(popupCss, "button.sub");
    const btnColor = btnBlock.match(/color\s*:\s*([^;]+);/)?.[1].trim() ?? "";

    assertContrastChecks([
      {
        label: "extension --ink on --paper",
        fg: t["--ink"],
        bg: t["--paper"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "extension --muted on --paper",
        fg: t["--muted"],
        bg: t["--paper"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "extension --accent on --paper",
        fg: t["--accent"],
        bg: t["--paper"],
        min: WCAG_TEXT_AA,
      },
      {
        label: "extension button.sub text on --accent",
        fg: btnColor,
        bg: t["--accent"],
        min: WCAG_TEXT_AA,
      },
    ]);
  });

  it("passes boot splash light and dark contrast checks", () => {
    const splashCss = extractStyleTag(indexHtml);
    const lightBg =
      extractRuleBlock(splashCss, "#app-loading")
        .match(/background\s*:\s*([^;]+);/)?.[1]
        .trim() ?? "";
    const darkBg =
      extractRuleBlock(splashCss, 'html[data-theme="dark"] #app-loading')
        .match(/background\s*:\s*([^;]+);/)?.[1]
        .trim() ?? "";
    const lightBrand =
      extractRuleBlock(splashCss, "#app-loading .brand")
        .match(/color\s*:\s*([^;]+);/)?.[1]
        .trim() ?? "";
    const darkBrand =
      extractRuleBlock(splashCss, 'html[data-theme="dark"] #app-loading .brand')
        .match(/color\s*:\s*([^;]+);/)?.[1]
        .trim() ?? "";

    assertContrastChecks([
      {
        label: "splash light .brand on #app-loading",
        fg: lightBrand,
        bg: lightBg,
        min: WCAG_TEXT_AA,
      },
      {
        label: "splash dark .brand on #app-loading",
        fg: darkBrand,
        bg: darkBg,
        min: WCAG_TEXT_AA,
      },
    ]);
  });

  it("defines --focus-ring and forced-colors fallback with >= 3:1 contrast across all 6 desktop themes", () => {
    const clean = stripCssComments(stylesCss);
    expect(clean).toMatch(/--focus-ring\s*:\s*var\(--accent\)/);
    expect(clean).toMatch(/--focus-ring-width\s*:\s*2px/);
    expect(clean).toMatch(/@media\s*\(forced-colors:\s*active\)/);

    const palettes: PaletteName[] = ["paper", "frost", "contrast"];
    const modes: ModeName[] = ["light", "dark"];

    for (const palette of palettes) {
      for (const mode of modes) {
        const tokens = resolveDesktopTokens(palette, mode);
        const accent = tokens["--accent"];
        for (const surfaceKey of ["--paper", "--panel", "--panel-2"] as const) {
          const surface = tokens[surfaceKey];
          const ratio = contrastRatio(parseColor(accent), parseColor(surface));
          expect(
            ratio,
            `${palette}/${mode} --focus-ring (--accent) on ${surfaceKey} contrast ${ratio.toFixed(2)} < ${WCAG_NON_TEXT_AA}`,
          ).toBeGreaterThanOrEqual(WCAG_NON_TEXT_AA);
        }
      }
    }
  });

  it("never strips outline on interactive desktop controls without a compensating focus indicator", () => {
    const clean = stripCssComments(stylesCss);
    // Selectors that intentionally delegate their visible focus ring to a
    // parent `:focus-within` container, a custom slider thumb, or `:not(:focus-visible)`.
    const ALLOWED_OUTLINE_NONE = new Set([
      ".cp-input input",
      ".s-slider",
      ".explore-search input",
      "#main-content:focus:not(:focus-visible)",
      ".podcast-transcript-search-input",
      ".shortcuts-modal",
      ".hl-lib-search input",
    ]);

    const offenders: string[] = [];
    const ruleRe = /([^{}]+)\{([^{}]+)\}/g;
    for (const match of clean.matchAll(ruleRe)) {
      const selector = match[1].trim().replace(/\s+/g, " ");
      const body = match[2];
      if (!/\boutline\s*:\s*(?:none|0)\b/.test(body)) continue;
      if (!ALLOWED_OUTLINE_NONE.has(selector)) {
        offenders.push(selector);
      }
    }
    expect(
      offenders,
      `Found bare outline:none/0 without allowlisted focus indicator: ${offenders.join(", ")}`,
    ).toEqual([]);
  });
});

describe("Curated theme presets (WCAG 2.2 AA)", () => {
  const curatedPalettes = [
    "ink-workbench",
    "frosted-bento",
    "broadsheet-print",
    "botanical-study",
    "obsidian-nocturne",
  ] as const;
  const modes: ModeName[] = ["light", "dark"];

  function resolveCuratedPresetTokens(
    palette: (typeof curatedPalettes)[number],
    mode: ModeName,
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
        extractRuleBlock(themePresetsCss, `[data-palette="${palette}"]`),
      ),
    );
    if (mode === "dark") {
      Object.assign(
        tokens,
        parseCustomProps(
          extractRuleBlock(
            themePresetsCss,
            `[data-palette="${palette}"][data-mode="dark"]`,
          ),
        ),
      );
    }
    return tokens;
  }

  it("keeps --paper and --resize-backing in hex format across all curated presets", () => {
    const hexRe = /^#[0-9a-fA-F]{6}$/;
    for (const palette of curatedPalettes) {
      for (const mode of modes) {
        const tokens = resolveCuratedPresetTokens(palette, mode);
        expect(tokens["--paper"], `${palette}/${mode} --paper`).toMatch(hexRe);
        expect(
          tokens["--resize-backing"],
          `${palette}/${mode} --resize-backing`,
        ).toMatch(hexRe);
      }
    }
  });

  for (const palette of curatedPalettes) {
    for (const mode of modes) {
      it(`passes text (>= 4.5:1) and non-text (>= 3.0:1) contrast for ${palette}/${mode}`, () => {
        const t = resolveCuratedPresetTokens(palette, mode);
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

        const checks: ContrastCheck[] = [];

        for (const surface of surfaces) {
          for (const fg of textTokens) {
            checks.push({
              label: `${palette}/${mode} ${fg} on ${surface}`,
              fg: t[fg],
              bg: t[surface],
              min: WCAG_TEXT_AA,
            });
          }
          checks.push({
            label: `${palette}/${mode} --accent-ink on --accent-soft (${surface})`,
            fg: t["--accent-ink"],
            bg: t["--accent-soft"],
            bgBase: t[surface],
            min: WCAG_TEXT_AA,
          });
          checks.push({
            label: `${palette}/${mode} --control-border on ${surface}`,
            fg: t["--control-border"],
            bg: t[surface],
            min: WCAG_NON_TEXT_AA,
          });
        }

        checks.push({
          label: `${palette}/${mode} --on-accent on --accent`,
          fg: t["--on-accent"],
          bg: t["--accent"],
          min: WCAG_TEXT_AA,
        });

        checks.push({
          label: `${palette}/${mode} --on-solid on --danger-solid`,
          fg: t["--on-solid"],
          bg: t["--danger-solid"],
          min: WCAG_TEXT_AA,
        });

        const highlightBgTokens = [
          "--hl-yellow-bg",
          "--hl-green-bg",
          "--hl-blue-bg",
          "--hl-pink-bg",
          "--hl-purple-bg",
        ] as const;
        for (const hlToken of highlightBgTokens) {
          checks.push({
            label: `${palette}/${mode} --ink on ${hlToken} (--reader)`,
            fg: t["--ink"],
            bg: t[hlToken],
            bgBase: t["--reader"],
            min: WCAG_TEXT_AA,
          });
        }

        assertContrastChecks(checks);
      });
    }
  }
});

describe("E-Ink muted contrast & target size regression guardrails", () => {
  function extractPxDeclaration(block: string, prop: string): number {
    const match = block.match(
      new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([\\d.]+)px\\s*(?:;|$)`),
    );
    expect(
      match,
      `Expected ${prop} px declaration in CSS block`,
    ).not.toBeNull();
    return Number(match?.[1]);
  }

  it("does not degrade .eink-section.is-muted or .eink-switch-row.is-muted with opacity", () => {
    const clean = stripCssComments(einkModeCss);
    const ruleRe = /([^{}]+)\{([^{}]+)\}/g;
    let sawSectionMuted = false;
    let sawSwitchRowMuted = false;

    for (const match of clean.matchAll(ruleRe)) {
      const selector = match[1].trim().replace(/\s+/g, " ");
      const body = match[2];
      const matchesSection = /\.eink-section\.is-muted\b/.test(selector);
      const matchesSwitchRow = /\.eink-switch-row\.is-muted\b/.test(selector);
      if (matchesSection) sawSectionMuted = true;
      if (matchesSwitchRow) sawSwitchRowMuted = true;
      if (matchesSection || matchesSwitchRow) {
        expect(
          body,
          `Unexpected opacity degradation in ${selector}`,
        ).not.toMatch(/(?:^|[;\s])opacity\s*:/);
      }
    }

    expect(sawSectionMuted).toBe(true);
    expect(sawSwitchRowMuted).toBe(true);
  });

  it("keeps .eink-switch at >= 24px target height with centered thumb", () => {
    const switchBlock = extractRuleBlock(einkModeCss, ".eink-switch");
    const height = extractPxDeclaration(switchBlock, "height");
    const width = extractPxDeclaration(switchBlock, "width");
    expect(height).toBeGreaterThanOrEqual(24);
    expect(width).toBeGreaterThanOrEqual(24);

    const thumbBlock = extractRuleBlock(einkModeCss, ".eink-switch-thumb");
    const thumbHeight = extractPxDeclaration(thumbBlock, "height");
    const thumbWidth = extractPxDeclaration(thumbBlock, "width");
    const thumbTop = extractPxDeclaration(thumbBlock, "top");
    // 1px top + 1px bottom border leaves (height - 2) inner track height
    expect(thumbHeight + thumbTop * 2).toBe(height - 2);
    expect(thumbWidth).toBe(thumbHeight);
  });

  it("keeps .trend-sample-btn at >= 24px min-height and .trend-samples gap >= 4px", () => {
    const btnBlock = extractRuleBlock(stylesCss, ".trend-sample-btn");
    const minHeight = extractPxDeclaration(btnBlock, "min-height");
    expect(minHeight).toBeGreaterThanOrEqual(24);

    const listBlock = extractRuleBlock(stylesCss, ".trend-samples");
    const gap = extractPxDeclaration(listBlock, "gap");
    expect(gap).toBeGreaterThanOrEqual(4);
  });
});
