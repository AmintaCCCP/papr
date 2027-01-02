import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  compositeOver,
  contrastRatio,
  extractRuleBlock,
  parseColor,
  parseCustomProps,
  stripCssComments,
} from "../test/cssContrast";
import { getThemePreset } from "../themes";
import { HIGHLIGHT_COLORS } from "./highlightColors";

const readRepoFile = (relFromHere: string): string =>
  readFileSync(new URL(relFromHere, import.meta.url), "utf8");

const stylesCss = readRepoFile("../styles.css");
const themePresetsCss = readRepoFile("../themePresets.css");
const sidebarFilterCss = readRepoFile(
  "../components/SidebarFilterControls.css",
);
const einkModeCss = readRepoFile("../einkMode.css");
const mobileCss = readRepoFile("../../src-tauri/mobile-web/styles.css");
const popupHtml = readRepoFile("../../extension/popup.html");
const indexHtml = readRepoFile("../../index.html");

type PaletteName = "paper" | "frost" | "contrast";
type ModeName = "light" | "dark";

const WCAG_TEXT_AA = 4.5;
const WCAG_TEXT_AAA = 7.0;
const WCAG_NON_TEXT_AA = 3.0;
const DARK_INVERTED_MIN = 6.0;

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
    const runtimeAccent = getThemePreset(palette).accents[mode];
    tokens["--accent"] = runtimeAccent.accent;
    tokens["--accent-soft"] = runtimeAccent.soft;
    tokens["--accent-ink"] = runtimeAccent.ink;
    return tokens;
  }

  it("keeps themes.ts runtime accents aligned with themePresets.css declarations", () => {
    for (const palette of curatedPalettes) {
      const preset = getThemePreset(palette);
      for (const mode of modes) {
        const selector =
          mode === "dark"
            ? `[data-palette="${palette}"][data-mode="dark"]`
            : `[data-palette="${palette}"]`;
        const cssTokens = parseCustomProps(
          extractRuleBlock(themePresetsCss, selector),
        );
        expect(
          preset.accents[mode].accent.toLowerCase(),
          `${palette}/${mode} --accent parity`,
        ).toBe(cssTokens["--accent"]?.toLowerCase());
      }
    }
  });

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

        if (t["--bento-quote-bg"]) {
          for (const fg of textTokens) {
            checks.push({
              label: `${palette}/${mode} ${fg} on --bento-quote-bg (--reader)`,
              fg: t[fg],
              bg: t["--bento-quote-bg"],
              bgBase: t["--reader"],
              min: WCAG_TEXT_AA,
            });
          }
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

  it("keeps sidebar .sb-folder-toggle and .sb-quick-filter-clear at >= 24x24px without overlap", () => {
    const folderBlock = extractRuleBlock(stylesCss, ".sb-folder");
    expect(extractPxDeclaration(folderBlock, "gap")).toBeGreaterThanOrEqual(2);

    const toggleBlock = extractRuleBlock(stylesCss, ".sb-folder-toggle");
    expect(extractPxDeclaration(toggleBlock, "width")).toBeGreaterThanOrEqual(
      24,
    );
    expect(
      extractPxDeclaration(toggleBlock, "min-width"),
    ).toBeGreaterThanOrEqual(24);
    expect(
      extractPxDeclaration(toggleBlock, "min-height"),
    ).toBeGreaterThanOrEqual(24);

    const clearBlock = extractRuleBlock(
      sidebarFilterCss,
      ".sb-quick-filter-clear",
    );
    expect(extractPxDeclaration(clearBlock, "width")).toBeGreaterThanOrEqual(
      24,
    );
    expect(extractPxDeclaration(clearBlock, "height")).toBeGreaterThanOrEqual(
      24,
    );
    expect(
      extractPxDeclaration(clearBlock, "min-width"),
    ).toBeGreaterThanOrEqual(24);
    expect(
      extractPxDeclaration(clearBlock, "min-height"),
    ).toBeGreaterThanOrEqual(24);
    expect(clearBlock).not.toMatch(/position\s*:\s*absolute/);
  });
});
