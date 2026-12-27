// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { applyEinkToDom, DEFAULT_EINK_STATE, useEinkMode } from "./einkMode";
import en from "./locales/en.json";
import ja from "./locales/ja.json";
import zh from "./locales/zh.json";
import {
  applyReflectiveLcdToDom,
  DEFAULT_REFLECTIVE_LCD_STATE,
  initReflectiveLcd,
  isReflectiveLcdPanel,
  loadReflectiveLcdState,
  normalizeReflectiveLcdState,
  REFLECTIVE_LCD_PANELS,
  REFLECTIVE_LCD_STORAGE_KEY,
  type ReflectiveLcdPanel,
  saveReflectiveLcdState,
  useReflectiveLcd,
} from "./reflectiveLcd";
import {
  compositeOver,
  contrastRatio,
  parseColor,
  parseCustomProps,
  type Rgba,
  stripCssComments,
} from "./test/cssContrast";

const lcdCss = readFileSync("src/reflectiveLcd.css", "utf8");
const themePresetsCss = readFileSync("src/themePresets.css", "utf8");

function extractLcdBlock(panel?: ReflectiveLcdPanel): string {
  const clean = stripCssComments(lcdCss);
  const selectorNeedle = panel
    ? `:root[data-palette="paper"][data-lcd="on"][data-lcd-panel="${panel}"]`
    : ':root[data-palette="paper"][data-lcd="on"]';
  const idx = clean.indexOf(selectorNeedle);
  if (idx < 0) return "";
  const openBrace = clean.indexOf("{", idx);
  if (openBrace < 0) return "";
  const closeBrace = clean.indexOf("}", openBrace);
  if (closeBrace < 0) return "";
  return clean.slice(openBrace + 1, closeBrace);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

describe("reflectiveLcd state, persistence, mutual exclusion, contrast, and tokens", () => {
  beforeEach(() => {
    window.localStorage.clear();
    applyEinkToDom({ ...DEFAULT_EINK_STATE, enabled: false });
    useEinkMode.setState({ ...DEFAULT_EINK_STATE });
    applyReflectiveLcdToDom({
      ...DEFAULT_REFLECTIVE_LCD_STATE,
      enabled: false,
    });
    useReflectiveLcd.setState({ ...DEFAULT_REFLECTIVE_LCD_STATE });
  });

  it("validates panel IDs and normalizes corrupted persisted state safely", () => {
    for (const panel of REFLECTIVE_LCD_PANELS) {
      expect(isReflectiveLcdPanel(panel)).toBe(true);
    }
    expect(isReflectiveLcdPanel("unknown")).toBe(false);
    expect(isReflectiveLcdPanel(null)).toBe(false);

    expect(normalizeReflectiveLcdState(null)).toEqual(
      DEFAULT_REFLECTIVE_LCD_STATE,
    );
    expect(
      normalizeReflectiveLcdState({ enabled: true, panel: "invalid-panel" }),
    ).toEqual({
      enabled: true,
      panel: "olive-stn",
    });
  });

  it("persists to localStorage and restores cleanly via initReflectiveLcd", () => {
    const custom = { enabled: true, panel: "el-backlit" as const };
    saveReflectiveLcdState(custom);
    expect(
      window.localStorage.getItem(REFLECTIVE_LCD_STORAGE_KEY),
    ).toBeTruthy();
    expect(loadReflectiveLcdState()).toEqual(custom);

    const restored = initReflectiveLcd();
    expect(restored).toEqual(custom);
    expect(document.documentElement.dataset.lcd).toBe("on");
    expect(document.documentElement.dataset.lcdPanel).toBe("el-backlit");
  });

  it("switches smoothly across all 3 LCD panels and clears DOM attributes when disabled", () => {
    document.documentElement.dataset.palette = "paper";
    document.documentElement.dataset.mode = "dark";

    for (const panel of REFLECTIVE_LCD_PANELS) {
      useReflectiveLcd.getState().activatePanel(panel);
      expect(useReflectiveLcd.getState().enabled).toBe(true);
      expect(useReflectiveLcd.getState().panel).toBe(panel);
      expect(document.documentElement.dataset.lcd).toBe("on");
      expect(document.documentElement.dataset.lcdPanel).toBe(panel);
    }

    useReflectiveLcd.getState().setEnabled(false);
    expect(document.documentElement.dataset.lcd).toBeUndefined();
    expect(document.documentElement.dataset.lcdPanel).toBeUndefined();
    // Underlying theme attributes remain intact.
    expect(document.documentElement.dataset.palette).toBe("paper");
    expect(document.documentElement.dataset.mode).toBe("dark");
  });

  it("enforces mutual exclusion between Reflective LCD and E-Ink mode", () => {
    useEinkMode.getState().setEnabled(true);
    expect(document.documentElement.dataset.eink).toBe("on");
    expect(document.documentElement.dataset.lcd).toBeUndefined();

    useReflectiveLcd.getState().activatePanel("silver-fstn");
    expect(useReflectiveLcd.getState().enabled).toBe(true);
    expect(useEinkMode.getState().enabled).toBe(false);
    expect(document.documentElement.dataset.lcd).toBe("on");
    expect(document.documentElement.dataset.lcdPanel).toBe("silver-fstn");
    expect(document.documentElement.dataset.eink).toBeUndefined();

    useEinkMode.getState().setEnabled(true);
    expect(useEinkMode.getState().enabled).toBe(true);
    expect(useReflectiveLcd.getState().enabled).toBe(false);
    expect(document.documentElement.dataset.eink).toBe("on");
    expect(document.documentElement.dataset.lcd).toBeUndefined();
  });

  it("passes WCAG 2.2 AA contrast across all 3 Reflective LCD panels", () => {
    const baseTokens = parseCustomProps(extractLcdBlock());
    const expectedSubstrateAndInk: Record<
      ReflectiveLcdPanel,
      { substrate: string; ink: string }
    > = {
      "olive-stn": { substrate: "#98a488", ink: "#1d2419" },
      "silver-fstn": { substrate: "#bfc4bb", ink: "#181b17" },
      "el-backlit": { substrate: "#5cc2b6", ink: "#0a2622" },
    };

    for (const panel of REFLECTIVE_LCD_PANELS) {
      const tokens = {
        ...baseTokens,
        ...parseCustomProps(extractLcdBlock(panel)),
      };
      expect(tokens["--lcd-paper"]?.toLowerCase()).toBe(
        expectedSubstrateAndInk[panel].substrate,
      );
      expect(tokens["--lcd-ink"]?.toLowerCase()).toBe(
        expectedSubstrateAndInk[panel].ink,
      );

      const surfaces = ["--lcd-paper", "--lcd-panel", "--lcd-panel-2"] as const;
      const textTokens = [
        "--lcd-ink",
        "--lcd-ink-2",
        "--lcd-muted",
        "--lcd-muted-2",
      ] as const;

      for (const surface of surfaces) {
        const bg = parseColor(tokens[surface]);
        for (const fg of textTokens) {
          const ratio = contrastRatio(parseColor(tokens[fg]), bg);
          expect(
            ratio,
            `${panel} ${fg} on ${surface}: ${ratio.toFixed(2)}:1 < 4.5:1`,
          ).toBeGreaterThanOrEqual(4.5);
        }
        const borderRatio = contrastRatio(
          compositeOver(parseColor(tokens["--lcd-control-border"]), bg),
          bg,
        );
        expect(
          borderRatio,
          `${panel} --lcd-control-border on ${surface}: ${borderRatio.toFixed(2)}:1 < 3.0:1`,
        ).toBeGreaterThanOrEqual(3.0);
      }

      // Inverted active capsule contrast (--lcd-on-accent on --lcd-ink)
      const invertedRatio = contrastRatio(
        parseColor(tokens["--lcd-on-accent"]),
        parseColor(tokens["--lcd-ink"]),
      );
      expect(
        invertedRatio,
        `${panel} --lcd-on-accent on --lcd-ink: ${invertedRatio.toFixed(2)}:1 < 4.5:1`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps WCAG 2.2 AA contrast under the worst-case composited LCD overlays", () => {
    const baseTokens = parseCustomProps(extractLcdBlock());
    const matrixOpacity = Number(baseTokens["--lcd-matrix-opacity"]);
    const polarizerOpacity = Number(baseTokens["--lcd-polarizer-opacity"]);
    expect(Number.isFinite(matrixOpacity)).toBe(true);
    expect(Number.isFinite(polarizerOpacity)).toBe(true);

    for (const panel of REFLECTIVE_LCD_PANELS) {
      const tokens = {
        ...baseTokens,
        ...parseCustomProps(extractLcdBlock(panel)),
      };
      const matrixLine = parseColor(tokens["--lcd-matrix-line"]);
      const matrixAlpha = (1 - (1 - matrixLine.a) ** 2) * matrixOpacity;
      const highlight = parseColor(tokens["--lcd-polarizer-highlight"]);
      const edge = parseColor(tokens["--lcd-polarizer-edge"]);
      const polarizerLayers: Array<{ name: string; color: Rgba }> = [
        {
          name: "highlight",
          color: { ...highlight, a: highlight.a * polarizerOpacity },
        },
        { name: "edge", color: { ...edge, a: edge.a * polarizerOpacity } },
      ];
      const compositeOverlays = (base: Rgba, polarizer: Rgba): Rgba => {
        const withMatrix = compositeOver(
          { ...matrixLine, a: matrixAlpha },
          base,
        );
        return compositeOver(polarizer, withMatrix);
      };

      const surfaces = ["--lcd-paper", "--lcd-panel", "--lcd-panel-2"] as const;
      const textTokens = [
        "--lcd-ink",
        "--lcd-ink-2",
        "--lcd-muted",
        "--lcd-muted-2",
      ] as const;

      for (const { name, color } of polarizerLayers) {
        for (const surface of surfaces) {
          const bg = compositeOverlays(parseColor(tokens[surface]), color);
          for (const fg of textTokens) {
            const compositedFg = compositeOverlays(
              parseColor(tokens[fg]),
              color,
            );
            const ratio = contrastRatio(compositedFg, bg);
            expect(
              ratio,
              `${panel} ${fg} on ${surface} under ${name}: ${ratio.toFixed(2)}:1 < 4.5:1`,
            ).toBeGreaterThanOrEqual(4.5);
          }
          const border = compositeOverlays(
            compositeOver(
              parseColor(tokens["--lcd-control-border"]),
              parseColor(tokens[surface]),
            ),
            color,
          );
          const borderRatio = contrastRatio(border, bg);
          expect(
            borderRatio,
            `${panel} --lcd-control-border on ${surface} under ${name}: ${borderRatio.toFixed(2)}:1 < 3.0:1`,
          ).toBeGreaterThanOrEqual(3.0);
        }

        const invertedBg = compositeOverlays(
          parseColor(tokens["--lcd-ink"]),
          color,
        );
        const invertedFg = compositeOverlays(
          parseColor(tokens["--lcd-on-accent"]),
          color,
        );
        const invertedRatio = contrastRatio(invertedFg, invertedBg);
        expect(
          invertedRatio,
          `${panel} --lcd-on-accent on --lcd-ink under ${name}: ${invertedRatio.toFixed(2)}:1 < 4.5:1`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("applies the base and all 3 LCD panel token rules to every palette preset", () => {
    const clean = stripCssComments(lcdCss);
    const palettes = [
      "paper",
      "frost",
      "contrast",
      "ink-workbench",
      "frosted-bento",
      "broadsheet-print",
      "botanical-study",
      "obsidian-nocturne",
    ];
    for (const palette of palettes) {
      const baseSelector = `:root[data-palette="${palette}"][data-lcd="on"]`;
      expect(clean).toMatch(
        new RegExp(`${escapeRegExp(baseSelector)}\\s*[,{]`),
      );
      for (const panel of REFLECTIVE_LCD_PANELS) {
        const panelSelector = `${baseSelector}[data-lcd-panel="${panel}"]`;
        expect(clean).toMatch(
          new RegExp(`${escapeRegExp(panelSelector)}\\s*[,{]`),
        );
      }
    }
  });

  it("defines 3px dot-matrix grid, 1px parallax shadow, polarizer sheen, pointer-events: none, and overrides all curated preset tokens", () => {
    expect(lcdCss).toContain("background-size: 3px 3px");
    expect(lcdCss).toContain("1px 1px 0 var(--lcd-parallax-color)");
    expect(lcdCss).toContain(".lcd-layer-polarizer");
    expect(lcdCss).toContain("pointer-events: none");
    expect(lcdCss).toContain("backdrop-filter: none");
    expect(lcdCss).not.toMatch(/filter:\s*blur\(/i);

    const privateTokens = Array.from(
      new Set(
        themePresetsCss.match(
          /--(?:wb|bento|botanical|nocturne)-[a-z0-9-]+/g,
        ) ?? [],
      ),
    ).sort();
    expect(privateTokens.length).toBeGreaterThan(0);
    for (const token of privateTokens) {
      expect(
        lcdCss,
        `src/reflectiveLcd.css is missing an override for ${token}`,
      ).toMatch(new RegExp(`${token}\\s*:`));
    }
  });

  it("has 100% i18n key parity for lcd namespace across en/zh/ja and zero brand/competitor names", () => {
    const enKeys = Object.keys(en.lcd).sort();
    expect(Object.keys(zh.lcd).sort()).toEqual(enKeys);
    expect(Object.keys(ja.lcd).sort()).toEqual(enKeys);

    const filesToAudit = [
      JSON.stringify(en.lcd),
      JSON.stringify(zh.lcd),
      JSON.stringify(ja.lcd),
      readFileSync("src/reflectiveLcd.ts", "utf8"),
      readFileSync("src/reflectiveLcd.css", "utf8"),
      readFileSync("src/components/ReflectiveLcdOverlay.tsx", "utf8"),
    ].join("\n");

    const forbiddenBrands = [
      /\bcasio\b/i,
      /\bgame\s*boy\b/i,
      /\bpalm\b/i,
      /\bplaydate\b/i,
      /\bkindle\b/i,
      /\bkobo\b/i,
      /\bboox\b/i,
      /\bremarkable\b/i,
      /\bseiko\b/i,
      /\bsharp\b/i,
      /\bnintendo\b/i,
      /\bapple\b/i,
      /卡西欧/,
      /任天堂/,
      /文石/,
      /掌阅/,
    ];
    for (const pattern of forbiddenBrands) {
      expect(filesToAudit).not.toMatch(pattern);
    }
  });
});
