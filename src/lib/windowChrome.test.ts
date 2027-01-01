import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

interface TauriWindowConfig {
  label?: string;
  decorations?: boolean;
  minimizable?: boolean;
  maximizable?: boolean;
  closable?: boolean;
  resizable?: boolean;
  titleBarStyle?: string;
  hiddenTitle?: boolean;
  trafficLightPosition?: { x: number; y: number };
}

interface TauriConfig {
  app?: {
    windows?: TauriWindowConfig[];
  };
}

const repoRoot = resolve(import.meta.dirname, "../..");
const tauriConfPath = resolve(repoRoot, "src-tauri/tauri.conf.json");
const stylesCssPath = resolve(repoRoot, "src/styles.css");
const tauriLibPath = resolve(repoRoot, "src-tauri/src/lib.rs");

function topLevelRules(css: string): { selector: string; body: string }[] {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: { selector: string; body: string }[] = [];
  let i = 0;
  let selectorStart = 0;
  while (i < clean.length) {
    if (clean[i] === "{") {
      const selector = clean.slice(selectorStart, i).trim();
      const bodyStart = i + 1;
      let depth = 1;
      let j = bodyStart;
      while (j < clean.length && depth > 0) {
        if (clean[j] === "{") depth++;
        else if (clean[j] === "}") depth--;
        j++;
      }
      rules.push({ selector, body: clean.slice(bodyStart, j - 1) });
      i = j;
      selectorStart = j;
      continue;
    }
    i++;
  }
  return rules;
}

describe("cross-platform native window chrome (Windows & macOS)", () => {
  const tauriConf: TauriConfig = JSON.parse(
    readFileSync(tauriConfPath, "utf8"),
  );
  const mainWin = tauriConf.app?.windows?.find((w) => w.label === "main");
  const stylesCss = readFileSync(stylesCssPath, "utf8");
  const rules = topLevelRules(stylesCss);

  it("explicitly enables native decorations and minimize/maximize/close controls for Windows/Linux while keeping macOS Overlay chrome", () => {
    expect(mainWin).toBeDefined();
    expect(mainWin?.decorations).toBe(true);
    expect(mainWin?.minimizable).toBe(true);
    expect(mainWin?.maximizable).toBe(true);
    expect(mainWin?.closable).toBe(true);
    expect(mainWin?.resizable).toBe(true);

    // macOS-only overlay settings (ignored by Tauri on Windows/Linux).
    expect(mainWin?.titleBarStyle).toBe("Overlay");
    expect(mainWin?.hiddenTitle).toBe(true);
    expect(mainWin?.trafficLightPosition).toEqual({ x: 13, y: 19 });
  });

  it("re-asserts native decorations and window controls on non-macOS desktop startup", () => {
    const libRs = readFileSync(tauriLibPath, "utf8");
    expect(libRs).toContain('#[cfg(not(target_os = "macos"))]');
    expect(libRs).toContain("main_win.set_decorations(true)");
    expect(libRs).toContain("main_win.set_minimizable(true)");
    expect(libRs).toContain("main_win.set_maximizable(true)");
    expect(libRs).toContain("main_win.set_closable(true)");
  });

  it("keeps Windows/non-macOS pane headers flush at 48px with no macOS traffic-light padding", () => {
    const otherSidebar = rules.find(
      (r) => r.selector === ':root[data-platform="other"] .sidebar',
    );
    expect(otherSidebar?.body).toMatch(/padding-top:\s*0\b/);

    const macSidebar = rules.find(
      (r) => r.selector === ':root[data-platform="mac"] .sidebar',
    );
    expect(macSidebar?.body).toMatch(/padding-top:\s*38px\b/);

    // On macOS only .sidebar reserves the 38px traffic-light safe area;
    // .list-header must stay aligned with .reader-toolbar and .ai-head at 48px.
    const macListHeader = rules.filter(
      (r) => r.selector === ':root[data-platform="mac"] .list-header',
    );
    expect(macListHeader).toHaveLength(0);

    // Focus mode 80px left inset must be scoped strictly to macOS so Windows
    // reader toolbar does not leave an empty 80px gap on the left.
    const unscopedFocusToolbar = rules.filter(
      (r) => r.selector === ".window.focus .reader-toolbar",
    );
    expect(unscopedFocusToolbar).toHaveLength(0);

    const macFocusToolbar = rules.find(
      (r) =>
        r.selector ===
        ':root[data-platform="mac"] .window.focus .reader-toolbar',
    );
    expect(macFocusToolbar?.body).toMatch(/padding-left:\s*80px\b/);
  });

  it("gates all data-tauri-drag-region attributes behind isMac so Windows relies on its native title bar", () => {
    const files = [
      "src/components/Sidebar.tsx",
      "src/components/ArticleList.tsx",
      "src/components/Reader.tsx",
      "src/components/AIBriefingView.tsx",
      "src/components/WelcomeCanvas.tsx",
    ];
    for (const rel of files) {
      const src = readFileSync(resolve(repoRoot, rel), "utf8");
      const matches = src.match(/data-tauri-drag-region/g) ?? [];
      expect(
        matches.length,
        `${rel} should reference drag region`,
      ).toBeGreaterThan(0);
      for (const line of src.split("\n")) {
        if (line.includes("data-tauri-drag-region")) {
          expect(
            line,
            `${rel} drag region must be gated by isMac: ${line.trim()}`,
          ).toContain("isMac");
        }
      }
    }
  });
});
