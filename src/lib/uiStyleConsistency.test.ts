import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const stylesCss = readFileSync(
  new URL("../styles.css", import.meta.url),
  "utf8",
);
const themePresetsCss = readFileSync(
  new URL("../themePresets.css", import.meta.url),
  "utf8",
);
const articleInfoCardCss = readFileSync(
  new URL("../articleInfoCard.css", import.meta.url),
  "utf8",
);
const aiChatPanelCss = readFileSync(
  new URL("../components/AIChatPanel.css", import.meta.url),
  "utf8",
);
const readingAnalyticsCss = readFileSync(
  new URL("../components/ReadingAnalyticsDialog.css", import.meta.url),
  "utf8",
);
const wikiCompileCss = readFileSync(
  new URL("../components/WikiCompileDialog.css", import.meta.url),
  "utf8",
);
const lightboxCss = readFileSync(
  new URL("../components/Lightbox.css", import.meta.url),
  "utf8",
);

/** Top-level CSS rules (skips @media/@supports blocks) with comments stripped.
 *  A plain regex lookup would silently pick the first duplicate selector, even
 *  when a later rule overrides it, so callers can assert a single match. */
function topLevelRules(
  css: string = stylesCss,
): { selector: string; body: string }[] {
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

/** Exact top-level selector match — `.art` does not match `.art.active`. */
function getRuleBodies(selector: string, css: string = stylesCss): string[] {
  return topLevelRules(css)
    .filter((rule) => rule.selector === selector)
    .map((rule) => rule.body);
}

function getRuleBody(selector: string, css: string = stylesCss): string {
  return getRuleBodies(selector, css)[0] ?? "";
}

describe("UI style consistency & list selection symmetry", () => {
  it("declares shared radius and segmented-control design tokens in :root", () => {
    const rootBody = getRuleBody(":root");
    for (const token of [
      "--radius-xs",
      "--radius-sm",
      "--radius-md",
      "--radius-lg",
      "--radius-xl",
      "--radius-pill",
      "--seg-bg",
      "--seg-active-bg",
      "--seg-active-shadow",
    ]) {
      expect(rootBody, `missing token ${token}`).toContain(`${token}:`);
    }
  });

  it("reserves symmetric scrollbar gutters on scrollable list panes to prevent right-only empty margins", () => {
    const scrollContainers = [
      ".list-scroll",
      ".sidebar-scroll",
      ".highlights-scroll",
      ".briefing-history-list",
      ".topic-timeline-scroll",
      ".reader-outline-list",
      ".cp-list",
      ".settings-nav-list",
    ];
    for (const sel of scrollContainers) {
      const body = getRuleBody(sel);
      expect(body, `${sel} should exist`).not.toBe("");
      expect(
        body,
        `${sel} must reserve symmetric left/right scrollbar gutters`,
      ).toMatch(/scrollbar-gutter:\s*stable\s+both-edges\b/);
    }
  });

  it("gives article list rows symmetric horizontal padding, rounded selection corners, and inset accent indicators", () => {
    const artBody = getRuleBody(".art");
    expect(artBody).toMatch(
      /padding:\s*var\(--row-py\)\s+calc\(var\(--list-px\)\s*-\s*4px\)/,
    );
    expect(artBody).toMatch(/border-radius:\s*var\(--radius-md\)/);

    const listScrollBody = getRuleBody(".list-scroll");
    expect(listScrollBody).toMatch(/padding:\s*4px\s+2px/);

    const listHeaderBody = getRuleBody(".list-header");
    expect(listHeaderBody).toMatch(/height:\s*48px/);
    expect(listHeaderBody).toMatch(
      /padding:\s*0\s+calc\(var\(--list-px\)\s*\+\s*4px\)/,
    );

    for (const topbarSel of [".sb-topbar", ".list-header", ".reader-toolbar"]) {
      expect(getRuleBody(topbarSel), `${topbarSel} height`).toMatch(
        /height:\s*48px/,
      );
    }

    const darkIndicator = getRuleBody(
      '[data-palette="paper"][data-mode="dark"] .art.active::before',
    );
    expect(darkIndicator).toMatch(/top:\s*6px/);
    expect(darkIndicator).toMatch(/bottom:\s*6px/);
    expect(darkIndicator).toMatch(/border-radius:\s*0\s+3px\s+3px\s+0/);
  });

  it("unifies all segmented tab controls onto shared track and active-pill tokens", () => {
    const segmentedTracks = [
      ".s-seg",
      ".seg",
      ".tr-seg",
      ".podcast-view-seg",
      ".briefing-days",
      ".hl-lib-group-toggle",
      ".cp-mode-tabs",
      ".feed-health-window-pills",
    ];
    for (const sel of segmentedTracks) {
      const body = getRuleBody(sel);
      expect(body, `${sel} should exist`).not.toBe("");
      expect(body, `${sel} track bg`).toContain("var(--seg-bg)");
      expect(body, `${sel} track border`).toContain("var(--control-border)");
      expect(body, `${sel} track radius`).toContain("var(--radius-md)");
    }

    const activeItems = [
      ".s-seg button.on",
      ".seg-btn.active",
      ".tr-seg button.on",
      ".podcast-view-seg button.on",
      ".briefing-pill.active",
      ".hl-lib-group-toggle button.active",
      ".cp-mode-tab.on",
      ".feed-health-pill-btn.active",
    ];
    for (const sel of activeItems) {
      const body = getRuleBody(sel);
      expect(body, `${sel} should exist`).not.toBe("");
      expect(body, `${sel} active bg`).toContain("var(--seg-active-bg)");
      expect(body, `${sel} active shadow`).toContain(
        "var(--seg-active-shadow)",
      );
      expect(body, `${sel} active weight`).toMatch(/font-weight:\s*600/);
    }
  });

  it("enforces WCAG 1.4.11 control borders and focus-visible rings on tabs and common controls", () => {
    for (const sel of [
      ".feed-health-tab",
      ".quote-poster-tab",
      ".quote-poster-tpl",
      ".hl-group-tab",
      ".explore-chip",
      ".hl-lib-pill",
      ".episode-action-btn",
    ]) {
      const body = getRuleBody(sel);
      expect(body, `${sel} should use --control-border`).toContain(
        "var(--control-border)",
      );
    }

    for (const sel of [
      ".s-btn:focus-visible",
      ".s-select:focus-visible",
      ".s-toggle:focus-visible",
      ".icon-btn:focus-visible",
      ".icon-btn-sm:focus-visible",
      ".modal-input:focus-visible",
      ".s-seg button:focus-visible",
      ".seg-btn:focus-visible",
      ".tr-seg button:focus-visible",
      ".podcast-view-seg button:focus-visible",
      ".briefing-pill:focus-visible",
      ".cp-mode-tab:focus-visible",
      ".hl-lib-group-toggle button:focus-visible",
      ".feed-health-tab:focus-visible",
      ".feed-health-pill-btn:focus-visible",
      ".quote-poster-tab:focus-visible",
      ".explore-chip:focus-visible",
      ".hl-lib-pill:focus-visible",
    ]) {
      const bodies = getRuleBodies(sel);
      expect(bodies, `${sel} should define exactly one rule`).toHaveLength(1);
      const body = bodies[0] ?? "";
      expect(body, `${sel} should define a focus-visible outline`).toMatch(
        /outline:\s*2px\s+solid\s+var\(--accent\)/,
      );
    }
  });

  it("preserves 6px idle-auto-hide scrollbars and single-pane .settings-window flex overrides", () => {
    const scrollbarBody = getRuleBody("*::-webkit-scrollbar");
    expect(scrollbarBody).toMatch(/width:\s*6px/);
    expect(scrollbarBody).toMatch(/height:\s*6px/);

    const thumbBody = getRuleBody("*::-webkit-scrollbar-thumb");
    expect(thumbBody).toMatch(/background-color:\s*transparent/);

    for (const sel of [".feed-health-window", ".quote-poster-window"]) {
      const body = getRuleBody(sel);
      expect(body).toMatch(/display:\s*flex/);
      expect(body).toMatch(/flex-direction:\s*column/);
      expect(body).toMatch(/height:\s*auto/);
    }
  });

  it("prevents .art::after double borders/dividers across all 5 theme presets", () => {
    for (const palette of [
      "ink-workbench",
      "obsidian-nocturne",
      "broadsheet-print",
    ]) {
      const afterBody = getRuleBody(
        `[data-palette="${palette}"] .art::after`,
        themePresetsCss,
      );
      expect(afterBody, `${palette} should hide .art::after`).toMatch(
        /display:\s*none/,
      );
    }

    for (const palette of ["frosted-bento", "botanical-study"]) {
      expect(
        getRuleBody(`[data-palette="${palette}"] .art::after`, themePresetsCss),
        `${palette} should keep the shared .art::after divider`,
      ).toBe("");
      const artBody = getRuleBody(
        `[data-palette="${palette}"] .art`,
        themePresetsCss,
      );
      expect(artBody, `${palette} .art should exist`).not.toBe("");
      expect(
        artBody,
        `${palette} .art should rely on .art::after instead of a duplicate border-bottom`,
      ).not.toMatch(/border-bottom\s*:/);
    }
  });

  it("aligns .theme-card and .reader-typo-theme-btn with --control-border and focus-visible rings", () => {
    for (const sel of [".theme-card", ".reader-typo-theme-btn"]) {
      const body = getRuleBody(sel, themePresetsCss);
      expect(body, `${sel} should use --control-border`).toContain(
        "var(--control-border)",
      );

      const focusBody = getRuleBody(`${sel}:focus-visible`, themePresetsCss);
      expect(
        focusBody,
        `${sel}:focus-visible should define a focus ring`,
      ).toMatch(/outline:\s*2px\s+solid\s+var\(--accent\)/);
    }
  });

  it("unifies all modal, drawer, and popover close buttons onto shared sizing, radius, hover, and focus-visible tokens", () => {
    const standardCloseButtons: [string, string][] = [
      [".modal-close", stylesCss],
      [".settings-close", stylesCss],
      [".explore-close", stylesCss],
      [".shortcuts-close", stylesCss],
      [".aic-close-btn", articleInfoCardCss],
      [".wiki-compile-close-btn", wikiCompileCss],
    ];
    for (const [sel, sheet] of standardCloseButtons) {
      const body = getRuleBody(sel, sheet);
      expect(body, `${sel} should exist`).not.toBe("");
      expect(body, `${sel} width`).toContain("var(--close-btn-size)");
      expect(body, `${sel} height`).toContain("var(--close-btn-size)");
      expect(body, `${sel} radius`).toContain("var(--close-btn-radius)");

      const hoverBody = getRuleBody(`${sel}:hover`, sheet);
      expect(hoverBody, `${sel}:hover bg`).toContain("var(--hover)");
      expect(hoverBody, `${sel}:hover color`).toContain("var(--ink)");

      const focusBody = getRuleBody(`${sel}:focus-visible`, sheet);
      expect(focusBody, `${sel}:focus-visible outline`).toMatch(
        /outline:\s*(?:var\(--focus-ring-width\)|2px)\s+solid\s+var\(--(?:focus-ring|accent)\)/,
      );
    }

    const compactCloseButtons: [string, string][] = [
      [".mute-popover-close", stylesCss],
      [".ai-prompts-close", aiChatPanelCss],
    ];
    for (const [sel, sheet] of compactCloseButtons) {
      const body = getRuleBody(sel, sheet);
      expect(body, `${sel} should exist`).not.toBe("");
      expect(body, `${sel} width`).toContain("var(--close-btn-size-sm)");
      expect(body, `${sel} height`).toContain("var(--close-btn-size-sm)");
      expect(body, `${sel} min-width`).toContain("var(--target-min)");
      expect(body, `${sel} min-height`).toContain("var(--target-min)");

      const focusBody = getRuleBody(`${sel}:focus-visible`, sheet);
      expect(focusBody, `${sel}:focus-visible outline`).toMatch(
        /outline:\s*var\(--focus-ring-width\)\s+solid\s+var\(--focus-ring\)/,
      );
    }
  });

  it("unifies ReadingAnalytics segmented window buttons and compact .s-btn.sm / .tb-btn focus states", () => {
    const activeBtn = getRuleBody(
      ".reading-analytics-window-btn.is-active",
      readingAnalyticsCss,
    );
    expect(activeBtn).toContain("var(--seg-active-bg)");
    expect(activeBtn).toContain("var(--seg-active-shadow)");
    expect(activeBtn).toMatch(/font-weight:\s*600/);

    const focusBtn = getRuleBody(
      ".reading-analytics-window-btn:focus-visible",
      readingAnalyticsCss,
    );
    expect(focusBtn).toMatch(
      /outline:\s*var\(--focus-ring-width\)\s+solid\s+var\(--focus-ring\)/,
    );

    const smBtn = getRuleBody(".s-btn.sm", stylesCss);
    expect(smBtn).toContain("var(--radius-sm)");

    const tbFocus = getRuleBody(".tb-btn:focus-visible", stylesCss);
    expect(tbFocus).toMatch(
      /outline:\s*var\(--focus-ring-width\)\s+solid\s+var\(--focus-ring\)/,
    );

    const aiTabsTrack = getRuleBody(".ai-head-tabs", aiChatPanelCss);
    expect(aiTabsTrack).toContain("var(--seg-bg)");
    expect(aiTabsTrack).toContain("var(--control-border)");
    expect(aiTabsTrack).toContain("var(--radius-md)");
    expect(aiTabsTrack).toMatch(/height:\s*28px/);

    const aiTabItem = getRuleBody(".ai-head-tab", aiChatPanelCss);
    expect(aiTabItem).toMatch(/height:\s*22px/);
    expect(aiTabItem).toContain("var(--radius-sm)");

    const aiTabActive = getRuleBody(".ai-head-tab.on", aiChatPanelCss);
    expect(aiTabActive).toContain("var(--seg-active-bg)");
    expect(aiTabActive).toContain("var(--seg-active-shadow)");
    expect(aiTabActive).toMatch(/font-weight:\s*600/);

    const trSegTrack = getRuleBody(".tr-seg", stylesCss);
    expect(trSegTrack).toMatch(/height:\s*28px/);
    const trSegBtn = getRuleBody(".tr-seg button", stylesCss);
    expect(trSegBtn).toMatch(/height:\s*22px/);

    for (const sel of [".list-date-group-sticky", ".list-date-group-row"]) {
      const dg = getRuleBody(sel, stylesCss);
      expect(dg, `${sel} solid background`).toContain("var(--panel-2)");
      expect(dg, `${sel} height`).toMatch(/height:\s*30px/);
      expect(dg, `${sel} flex layout`).toMatch(/display:\s*flex/);
      expect(dg, `${sel} space-between`).toMatch(
        /justify-content:\s*space-between/,
      );
      expect(dg, `${sel} hairline divider`).toContain("1px solid var(--hair)");
    }
  });

  it("keeps non-theme CSS rules free of hardcoded rgba/rgb/oklch literals in styles.css and Lightbox.css", () => {
    const isThemeSel = (sel: string) =>
      sel.startsWith(":root") ||
      sel.startsWith("[data-mode") ||
      sel.startsWith("[data-palette") ||
      sel.startsWith("@media");

    for (const [name, sheet] of [
      ["src/styles.css", stylesCss],
      ["src/components/Lightbox.css", lightboxCss],
    ] as const) {
      const offenders = topLevelRules(sheet)
        .filter((r) => !isThemeSel(r.selector))
        .filter((r) => /(?:rgba?|hsla?|oklch)\s*\(/i.test(r.body))
        .map((r) => r.selector);
      expect(
        offenders,
        `${name} should use tokens instead of raw colors`,
      ).toEqual([]);
    }
  });

  it("couples the AI chat Aa size to the transcript and keeps narrow AI headers / reader toolbars untruncated", () => {
    // The Aa cycle must target the classes actually rendered by AIChatPanel
    // (.ai-chat-msg / .ai-chat-msg.assistant .ai-prose), not a dead selector.
    expect(aiChatPanelCss).toContain(".ai-chat[data-font-size] .ai-chat-msg");
    expect(aiChatPanelCss).toContain("var(--ai-msg-fs");
    expect(aiChatPanelCss).not.toContain(".ai-msg-bubble");

    // Narrow AI panels collapse the segmented tab labels to icons.
    expect(aiChatPanelCss).toContain("container-type: inline-size");
    expect(aiChatPanelCss).toContain("@container (max-width: 400px)");
    expect(aiChatPanelCss).toMatch(
      /\.ai-head-tab span\s*\{\s*display:\s*none;/,
    );

    // With the AI chat open the reader toolbar compacts and hides the
    // secondary prev/next arrows so the translation switch never clips.
    expect(stylesCss).toMatch(
      /@media \(max-width: 1660px\)[\s\S]*?\.window\.with-ai-chat \.reader-toolbar/,
    );
    expect(stylesCss).toMatch(
      /@media \(max-width: 1600px\)[\s\S]*?\.window\.with-ai-chat \.reader-tb-left > \.tb-btn/,
    );
  });
});
