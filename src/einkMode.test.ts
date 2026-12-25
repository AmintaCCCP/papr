// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import {
  applyEinkToDom,
  clampEinkPercent,
  computeEinkOpticalVars,
  DEFAULT_EINK_STATE,
  EINK_AMBIENT_PRESETS,
  EINK_STORAGE_KEY,
  initEinkMode,
  loadEinkState,
  normalizeEinkState,
  saveEinkState,
  useEinkMode,
} from "./einkMode";
import en from "./locales/en.json";
import ja from "./locales/ja.json";
import zh from "./locales/zh.json";

describe("einkMode state, clamping, persistence, and optical vars", () => {
  beforeEach(() => {
    window.localStorage.clear();
    applyEinkToDom({ ...DEFAULT_EINK_STATE, enabled: false });
    useEinkMode.setState({ ...DEFAULT_EINK_STATE });
  });

  it("clamps percentage inputs cleanly to [0, 100]", () => {
    expect(clampEinkPercent(-25, 80)).toBe(0);
    expect(clampEinkPercent(0, 80)).toBe(0);
    expect(clampEinkPercent(42.6, 80)).toBe(43);
    expect(clampEinkPercent(100, 80)).toBe(100);
    expect(clampEinkPercent(250, 80)).toBe(100);
    expect(clampEinkPercent(Number.NaN, 80)).toBe(80);
    expect(clampEinkPercent("bad", 25)).toBe(25);
  });

  it("normalizes corrupted or partial persisted objects to safe defaults", () => {
    expect(normalizeEinkState(null)).toEqual(DEFAULT_EINK_STATE);
    expect(normalizeEinkState("invalid")).toEqual(DEFAULT_EINK_STATE);
    expect(
      normalizeEinkState({
        enabled: true,
        ambient: "unknown-preset",
        brightness: 180,
        warmth: -10,
        monoImages: false,
      }),
    ).toEqual({
      enabled: true,
      ambient: "window",
      brightness: 100,
      warmth: 0,
      monoImages: false,
    });
  });

  it("persists to localStorage and restores cleanly via initEinkMode", () => {
    const custom = {
      enabled: true,
      ambient: "lamp" as const,
      brightness: 64,
      warmth: 78,
      monoImages: false,
    };
    saveEinkState(custom);
    expect(window.localStorage.getItem(EINK_STORAGE_KEY)).toBeTruthy();
    expect(loadEinkState()).toEqual(custom);

    const restored = initEinkMode();
    expect(restored).toEqual(custom);
    expect(document.documentElement.dataset.eink).toBe("on");
    expect(document.documentElement.dataset.einkAmbient).toBe("lamp");
    expect(document.documentElement.dataset.einkMonoImages).toBe("off");
    expect(
      document.documentElement.style.getPropertyValue(
        "--eink-frontlight-brightness",
      ),
    ).toBe("64%");
    expect(
      document.documentElement.style.getPropertyValue(
        "--eink-frontlight-warmth",
      ),
    ).toBe("78%");
  });

  it("clears data-eink attributes and CSS vars when disabled, preserving main theme attributes", () => {
    document.documentElement.dataset.palette = "ink-workbench";
    document.documentElement.dataset.mode = "dark";

    useEinkMode.getState().setEnabled(true);
    useEinkMode.getState().setAmbient("sunlight");
    expect(document.documentElement.dataset.eink).toBe("on");
    expect(document.documentElement.dataset.einkAmbient).toBe("sunlight");
    expect(document.documentElement.dataset.palette).toBe("ink-workbench");
    expect(document.documentElement.dataset.mode).toBe("dark");

    useEinkMode.getState().setEnabled(false);
    expect(document.documentElement.dataset.eink).toBeUndefined();
    expect(document.documentElement.dataset.einkAmbient).toBeUndefined();
    expect(document.documentElement.dataset.einkMonoImages).toBeUndefined();
    expect(
      document.documentElement.style.getPropertyValue("--eink-warm-opacity"),
    ).toBe("");
    // Underlying theme remains completely untouched.
    expect(document.documentElement.dataset.palette).toBe("ink-workbench");
    expect(document.documentElement.dataset.mode).toBe("dark");
  });

  it("computes bounded, monotonic optical vars for brightness and warmth", () => {
    const dim = computeEinkOpticalVars({
      ...DEFAULT_EINK_STATE,
      enabled: true,
      brightness: 0,
      warmth: 0,
    });
    const neutral = computeEinkOpticalVars({
      ...DEFAULT_EINK_STATE,
      enabled: true,
      brightness: 75,
      warmth: 30,
    });
    const brightWarm = computeEinkOpticalVars({
      ...DEFAULT_EINK_STATE,
      enabled: true,
      brightness: 100,
      warmth: 100,
    });

    expect(Number(dim["--eink-dim-opacity"])).toBeCloseTo(0.24, 3);
    expect(Number(dim["--eink-boost-opacity"])).toBe(0);
    expect(Number(dim["--eink-cool-opacity"])).toBeGreaterThan(0);
    expect(Number(dim["--eink-warm-opacity"])).toBe(0);

    expect(Number(neutral["--eink-dim-opacity"])).toBe(0);
    expect(Number(neutral["--eink-boost-opacity"])).toBe(0);
    expect(Number(neutral["--eink-cool-opacity"])).toBe(0);
    expect(Number(neutral["--eink-warm-opacity"])).toBe(0);

    expect(Number(brightWarm["--eink-dim-opacity"])).toBe(0);
    expect(Number(brightWarm["--eink-boost-opacity"])).toBeCloseTo(0.14, 3);
    expect(Number(brightWarm["--eink-warm-opacity"])).toBeCloseTo(0.22, 3);
    expect(Number(brightWarm["--eink-cool-opacity"])).toBe(0);
  });

  it("supports all three ambient presets and keeps distinct paper grain opacities", () => {
    expect(EINK_AMBIENT_PRESETS).toEqual(["window", "sunlight", "lamp"]);
    for (const ambient of EINK_AMBIENT_PRESETS) {
      const vars = computeEinkOpticalVars({
        ...DEFAULT_EINK_STATE,
        enabled: true,
        ambient,
      });
      const grain = Number(vars["--eink-grain-opacity"]);
      expect(grain).toBeGreaterThan(0.03);
      expect(grain).toBeLessThan(0.08);
    }
  });

  it("has 100% i18n key parity for eink namespace across en/zh/ja and zero competitor names", () => {
    const enKeys = Object.keys(en.eink).sort();
    expect(Object.keys(zh.eink).sort()).toEqual(enKeys);
    expect(Object.keys(ja.eink).sort()).toEqual(enKeys);

    const filesToAudit = [
      JSON.stringify(en.eink),
      JSON.stringify(zh.eink),
      JSON.stringify(ja.eink),
      readFileSync("src/einkMode.ts", "utf8"),
      readFileSync("src/einkMode.css", "utf8"),
      readFileSync("src/components/EinkOverlay.tsx", "utf8"),
      readFileSync("src/components/EinkControlPopover.tsx", "utf8"),
    ].join("\n");

    const forbiddenBrands = [
      /\bkindle\b/i,
      /\bkobo\b/i,
      /\bboox\b/i,
      /\bremarkable\b/i,
      /\bsupernote\b/i,
      /\bpaperwhite\b/i,
      /\boasis\b/i,
      /\bfolo\b/i,
      /\binoreader\b/i,
      /\bfeedly\b/i,
      /\breadwise\b/i,
      /文石/,
      /掌阅/,
      /汉王/,
      /墨案/,
      /多看/,
      /微信读书/,
    ];
    for (const pattern of forbiddenBrands) {
      expect(filesToAudit).not.toMatch(pattern);
    }
  });

  it("enforces sharp typography (no blur filters on text) and pointer-events: none on overlay in einkMode.css", () => {
    const css = readFileSync("src/einkMode.css", "utf8");
    expect(css).toContain('data-eink="on"');
    expect(css).toContain('data-eink-ambient="window"');
    expect(css).toContain('data-eink-ambient="sunlight"');
    expect(css).toContain('data-eink-ambient="lamp"');
    expect(css).toContain("pointer-events: none");
    expect(css).toContain("mix-blend-mode: multiply");
    expect(css).toContain("grayscale(100%)");
    expect(css).not.toMatch(/filter:\s*blur\(/i);
  });

  it("overrides every preset-private token from themePresets.css and declares ambient swatches in unconditional :root", () => {
    const themeCss = readFileSync("src/themePresets.css", "utf8");
    const einkCss = readFileSync("src/einkMode.css", "utf8");

    const privateTokens = Array.from(
      new Set(
        themeCss.match(/--(?:wb|bento|botanical|nocturne)-[a-z0-9-]+/g) ?? [],
      ),
    ).sort();
    expect(privateTokens.length).toBeGreaterThan(0);

    for (const token of privateTokens) {
      expect(
        einkCss,
        `src/einkMode.css is missing an override for ${token}`,
      ).toMatch(new RegExp(`${token}\\s*:`));
    }

    const rootMatch = einkCss.match(/(?:^|\n):root\s*\{([\s\S]*?)\}/);
    expect(
      rootMatch,
      "expected unconditional :root block in einkMode.css",
    ).toBeTruthy();
    const rootBody = rootMatch?.[1] ?? "";
    expect(rootBody).toContain("--eink-swatch-window:");
    expect(rootBody).toContain("--eink-swatch-sunlight:");
    expect(rootBody).toContain("--eink-swatch-lamp:");

    expect(einkCss).toMatch(/\.eink-switch-row\.is-muted/);
    expect(einkCss).toContain(':root[data-eink="on"] .briefing-view');
    expect(einkCss).toContain(':root[data-eink="on"] .highlights-pane');
    expect(einkCss).toContain(':root[data-eink="on"] .welcome-canvas');
    expect(einkCss).toContain(':root[data-eink="on"] .ai-chat');

    // frosted-bento uses actual rendered container classes instead of stale names.
    expect(themeCss).toContain('[data-palette="frosted-bento"] .briefing-view');
    expect(themeCss).toContain(
      '[data-palette="frosted-bento"] .highlights-pane',
    );
    expect(themeCss).toContain(
      '[data-palette="frosted-bento"] .welcome-canvas',
    );
    expect(themeCss).toContain(
      '[data-palette="frosted-bento"] .topic-timeline-item',
    );
    expect(themeCss).not.toMatch(
      /\[data-palette="frosted-bento"\]\s+\.briefing(?![-\w])/,
    );
    expect(themeCss).not.toMatch(
      /\[data-palette="frosted-bento"\]\s+\.highlights-view(?![-\w])/,
    );
    expect(themeCss).not.toMatch(
      /\[data-palette="frosted-bento"\]\s+\.welcome(?![-\w])/,
    );
  });
});
