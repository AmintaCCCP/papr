// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyEinkToDom, DEFAULT_EINK_STATE, useEinkMode } from "../einkMode";
import "../i18n";
import i18n from "../i18n";
import {
  getBuiltinTypographyPresets,
  getTypographyPresetCopy,
} from "../lib/readerTypographyPresets";
import {
  applyReflectiveLcdToDom,
  DEFAULT_REFLECTIVE_LCD_STATE,
  useReflectiveLcd,
} from "../reflectiveLcd";
import { READER_DEFAULTS, useUi } from "../store";
import Reader from "./Reader";

const h = vi.hoisted(() => {
  const article = {
    id: 77,
    feedId: 1,
    feedTitle: "Engineering Journal",
    sourceType: "rss" as const,
    title: "Typography and Code",
    author: "Grace",
    url: "https://example.com/typography-and-code",
    contentHtml: "<p>Long-form reading surface.</p>",
    extractedHtml: null,
    imageUrl: null,
    publishedAt: "2026-12-10T08:00:00Z",
    isRead: false,
    isStarred: false,
    readLater: false,
    aiSummary: null,
    translatedHtml: null,
    translatedLang: null,
    translatedTitle: null,
    enclosures: [],
    tags: [],
    articleKind: "standard",
    mergedSources: [],
  };
  const integrationsJson = JSON.stringify({
    useAiSummary: false,
    builtins: {
      obsidian: {
        enabled: true,
        vaultPath: "/tmp/notes",
      },
    },
    customs: [],
  });
  return { article, integrationsJson };
});

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getArticle: vi.fn(async () => h.article),
    listFeeds: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
    listHighlights: vi.fn(async () => []),
    getRuleActions: vi.fn(async () => []),
    getRelatedArticles: vi.fn(async () => []),
    getSetting: vi.fn(async (key: string) =>
      key === "integrations" ? h.integrationsJson : null,
    ),
    setSetting: vi.fn(async () => {}),
    listTopics: vi.fn(async () => []),
    listSystemFonts: vi.fn(async () => [
      "Atkinson Hyperlegible",
      "Georgia",
      "LXGW WenKai",
      "PingFang SC",
    ]),
    openPageView: vi.fn(async () => {}),
    closePageView: vi.fn(async () => {}),
    setPageViewBounds: vi.fn(async () => {}),
    setPageViewVisible: vi.fn(async () => {}),
  };
});

function renderReader() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <Reader onToast={() => {}} />
    </QueryClientProvider>,
  );
}

describe("ReaderTypographyPopover & Reader toolbar preservation", () => {
  beforeEach(() => {
    localStorage.clear();
    useUi.getState().resetReaderTypography();
    useUi.setState({ selectedArticleId: h.article.id, readerView: "reader" });
  });

  afterEach(() => {
    cleanup();
  });

  it("keeps all direct toolbar actions and enabled integration buttons visible alongside the Aa button", async () => {
    const { container } = renderReader();

    await waitFor(() => {
      expect(screen.getByText("Typography and Code")).toBeTruthy();
    });

    const toolbar = container.querySelector(".reader-toolbar");
    expect(toolbar).toBeTruthy();
    // Existing direct top-level buttons + enabled Obsidian integration button
    const aaButton = screen.getByRole("button", {
      name: "Reading appearance",
    });
    expect(aaButton.textContent).toBe("Aa");
    expect(
      container.querySelector(
        'button[title*="Obsidian"], button[aria-label*="Obsidian"]',
      ),
    ).toBeTruthy();
    // Aa button stays right of spacer on the 48px Reader toolbar
    const aaBtn = container.querySelector(".tb-btn.tb-aa");
    const spacer = container.querySelector(".tb-spacer");
    expect(aaBtn).toBeTruthy();
    expect(spacer).toBeTruthy();
    if (!spacer || !aaBtn) throw new Error("Missing toolbar elements");
    expect(
      spacer.compareDocumentPosition(aaBtn) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("opens live popover, updates typography state immediately, supports custom font, resets, and closes on Escape / outside click", async () => {
    const { container } = renderReader();

    await waitFor(() => {
      expect(screen.getByText("Typography and Code")).toBeTruthy();
    });

    const aaBtn = container.querySelector(".tb-btn.tb-aa") as HTMLButtonElement;
    fireEvent.click(aaBtn);

    const dialog = await screen.findByRole("dialog");

    // Switch to custom font and enter a font family
    const customBtn = dialog.querySelector(
      'button[data-font="custom"]',
    ) as HTMLButtonElement;
    expect(customBtn).toBeTruthy();
    fireEvent.click(customBtn);
    expect(useUi.getState().readerFont).toBe("custom");

    const customInput = dialog.querySelector(
      ".reader-typo-custom-input",
    ) as HTMLInputElement;
    expect(customInput).toBeTruthy();
    fireEvent.change(customInput, { target: { value: "Palatino" } });
    fireEvent.blur(customInput);
    expect(useUi.getState().readerCustomFont).toBe("Palatino");

    // Adjust sliders
    const ranges = dialog.querySelectorAll('input[type="range"]');
    expect(ranges.length).toBe(5);
    fireEvent.change(ranges[0], { target: { value: "21" } }); // font size
    fireEvent.change(ranges[1], { target: { value: "185" } }); // line height
    fireEvent.change(ranges[2], { target: { value: "760" } }); // max width
    fireEvent.change(ranges[3], { target: { value: "150" } }); // paragraph gap
    fireEvent.change(ranges[4], { target: { value: "25" } }); // letter spacing

    expect(useUi.getState().readerSize).toBe(21);
    expect(useUi.getState().readerLeading).toBe(185);
    expect(useUi.getState().readerWidth).toBe(760);
    expect(useUi.getState().readerParagraphGap).toBe(150);
    expect(useUi.getState().readerLetterSpacing).toBe(25);

    // Alignment justify
    const alignBtns = dialog.querySelectorAll(".reader-typo-align-btn");
    fireEvent.click(alignBtns[1]);
    expect(useUi.getState().readerAlign).toBe("justify");

    // Reset restores defaults
    const resetBtn = dialog.querySelector(
      ".reader-typo-reset",
    ) as HTMLButtonElement;
    fireEvent.click(resetBtn);
    expect(useUi.getState().readerFont).toBe(READER_DEFAULTS.readerFont);
    expect(useUi.getState().readerSize).toBe(READER_DEFAULTS.readerSize);
    expect(useUi.getState().readerAlign).toBe(READER_DEFAULTS.readerAlign);

    // Popover carries the shared overlay contract attribute
    expect(dialog.getAttribute("data-papr-overlay")).toBe("popover");

    // IME Escape does not close popover
    fireEvent.keyDown(document, { key: "Escape", isComposing: true });
    expect(screen.getByRole("dialog")).toBeTruthy();

    // Escape closes popover and restores focus to the Aa trigger button
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(aaBtn);

    // Reopen and close via outside click
    fireEvent.click(aaBtn);
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps custom font picker collapsed by default inside the Aa popover, expands on demand, and closes dropdown before popover on Escape", async () => {
    const { container } = renderReader();

    await waitFor(() => {
      expect(screen.getByText("Typography and Code")).toBeTruthy();
    });

    const aaBtn = container.querySelector(".tb-btn.tb-aa") as HTMLButtonElement;
    fireEvent.click(aaBtn);

    const dialog = await screen.findByRole("dialog");
    const customBtn = dialog.querySelector(
      'button[data-font="custom"]',
    ) as HTMLButtonElement;
    fireEvent.click(customBtn);

    // Collapsed by default — no listbox rendered yet
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(dialog.querySelector(".custom-font-search")).toBeNull();

    // Open the font picker dropdown
    const toggleBtn = screen.getByRole("button", { name: "Choose local font" });
    fireEvent.click(toggleBtn);

    await waitFor(() => {
      expect(screen.getByRole("option", { name: "LXGW WenKai" })).toBeTruthy();
    });

    // First Escape closes only the font dropdown, leaving the Aa popover open
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("dialog")).toBeTruthy();

    // Reopen, filter, and select a font — auto-collapses after selection
    fireEvent.click(screen.getByRole("button", { name: "Choose local font" }));
    const searchInput = dialog.querySelector(
      ".custom-font-search",
    ) as HTMLInputElement;
    expect(searchInput).toBeTruthy();
    fireEvent.change(searchInput, { target: { value: "wenkai" } });

    expect(screen.getByRole("option", { name: "LXGW WenKai" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "Georgia" })).toBeNull();

    fireEvent.click(screen.getByRole("option", { name: "LXGW WenKai" }));
    expect(useUi.getState().readerCustomFont).toBe("LXGW WenKai");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("dialog")).toBeTruthy();

    // Escape when font dropdown is collapsed closes the parent Aa popover
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows E-Ink override banner when E-Ink mode is active and turns off E-Ink via quick action", async () => {
    useEinkMode.getState().setEnabled(true);
    try {
      const { container } = renderReader();

      await waitFor(() => {
        expect(screen.getByText("Typography and Code")).toBeTruthy();
      });

      expect(screen.getByTestId("toolbar-eink-badge").textContent).toBe(
        i18n.t("eink.badgeShort"),
      );

      const aaBtn = container.querySelector(
        ".tb-btn.tb-aa",
      ) as HTMLButtonElement;
      fireEvent.click(aaBtn);

      const dialog = await screen.findByRole("dialog");
      const banner = dialog.querySelector('[data-eink-override-banner="true"]');
      expect(banner).toBeTruthy();

      const disableBtn = screen.getByRole("button", { name: "Turn off E-Ink" });
      fireEvent.click(disableBtn);

      expect(useEinkMode.getState().enabled).toBe(false);
      expect(screen.queryByTestId("toolbar-eink-badge")).toBeNull();
      expect(
        dialog.querySelector('[data-eink-override-banner="true"]'),
      ).toBeNull();
    } finally {
      applyEinkToDom({ ...DEFAULT_EINK_STATE, enabled: false });
      useEinkMode.setState({ ...DEFAULT_EINK_STATE });
    }
  });

  it("shows Reflective LCD override banner when LCD mode is active and turns off LCD via quick action", async () => {
    useReflectiveLcd.getState().setEnabled(true);
    try {
      const { container } = renderReader();

      await waitFor(() => {
        expect(screen.getByText("Typography and Code")).toBeTruthy();
      });

      expect(screen.getByTestId("toolbar-lcd-badge").textContent).toBe(
        i18n.t("lcd.badgeShort"),
      );

      const aaBtn = container.querySelector(
        ".tb-btn.tb-aa",
      ) as HTMLButtonElement;
      fireEvent.click(aaBtn);

      const dialog = await screen.findByRole("dialog");
      const banner = dialog.querySelector('[data-lcd-override-banner="true"]');
      expect(banner).toBeTruthy();

      const disableBtn = screen.getByRole("button", { name: "Turn off LCD" });
      fireEvent.click(disableBtn);

      expect(useReflectiveLcd.getState().enabled).toBe(false);
      expect(screen.queryByTestId("toolbar-lcd-badge")).toBeNull();
      expect(
        dialog.querySelector('[data-lcd-override-banner="true"]'),
      ).toBeNull();
    } finally {
      applyReflectiveLcdToDom({
        ...DEFAULT_REFLECTIVE_LCD_STATE,
        enabled: false,
      });
      useReflectiveLcd.setState({ ...DEFAULT_REFLECTIVE_LCD_STATE });
    }
  });

  it("applies built-in scene presets, updates active highlight, and clears active state on manual tweaks or reset", async () => {
    const { container } = renderReader();

    await waitFor(() => {
      expect(screen.getByText("Typography and Code")).toBeTruthy();
    });

    const aaBtn = container.querySelector(".tb-btn.tb-aa") as HTMLButtonElement;
    fireEvent.click(aaBtn);

    const dialog = await screen.findByRole("dialog");
    const longReadBtn = dialog.querySelector(
      '[data-typography-preset="builtin-long-read"]',
    ) as HTMLButtonElement;
    const techDocsBtn = dialog.querySelector(
      '[data-typography-preset="builtin-tech-docs"]',
    ) as HTMLButtonElement;
    const compactBtn = dialog.querySelector(
      '[data-typography-preset="builtin-compact-scan"]',
    ) as HTMLButtonElement;

    expect(longReadBtn).toBeTruthy();
    expect(techDocsBtn).toBeTruthy();
    expect(compactBtn).toBeTruthy();

    // A stale custom font must be cleared when a built-in preset applies.
    useUi.getState().setReaderFont("custom");
    useUi.getState().setReaderCustomFont("Stale Custom Font");

    // Apply Long Read preset
    fireEvent.click(longReadBtn);
    expect(useUi.getState().readerFont).toBe("serif");
    expect(useUi.getState().readerCustomFont).toBe("");
    expect(useUi.getState().readerSize).toBe(18);
    expect(useUi.getState().readerLeading).toBe(180);
    expect(useUi.getState().readerWidth).toBe(680);
    expect(useUi.getState().readerParagraphGap).toBe(135);
    expect(useUi.getState().readerAlign).toBe("left");
    expect(longReadBtn.getAttribute("aria-pressed")).toBe("true");
    expect(techDocsBtn.getAttribute("aria-pressed")).toBe("false");

    // Switch to Tech Docs preset
    fireEvent.click(techDocsBtn);
    expect(useUi.getState().readerFont).toBe("sans");
    expect(useUi.getState().readerSize).toBe(16);
    expect(useUi.getState().readerWidth).toBe(760);
    expect(techDocsBtn.getAttribute("aria-pressed")).toBe("true");
    expect(longReadBtn.getAttribute("aria-pressed")).toBe("false");

    // Manual slider tweak deviates from preset -> active state clears
    const ranges = dialog.querySelectorAll('input[type="range"]');
    fireEvent.change(ranges[0], { target: { value: "20" } });
    expect(techDocsBtn.getAttribute("aria-pressed")).toBe("false");
    expect(longReadBtn.getAttribute("aria-pressed")).toBe("false");
    expect(compactBtn.getAttribute("aria-pressed")).toBe("false");

    // Apply Compact Scan and then click Reset -> restores defaults and clears active state
    fireEvent.click(compactBtn);
    expect(useUi.getState().readerSize).toBe(15);
    expect(compactBtn.getAttribute("aria-pressed")).toBe("true");

    const resetBtn = dialog.querySelector(
      ".reader-typo-reset",
    ) as HTMLButtonElement;
    fireEvent.click(resetBtn);
    expect(useUi.getState().readerSize).toBe(READER_DEFAULTS.readerSize);
    expect(compactBtn.getAttribute("aria-pressed")).toBe("false");
  });

  it("saves, persists across reopen, applies, and deletes custom typography presets", async () => {
    const { container } = renderReader();

    await waitFor(() => {
      expect(screen.getByText("Typography and Code")).toBeTruthy();
    });

    const aaBtn = container.querySelector(".tb-btn.tb-aa") as HTMLButtonElement;
    fireEvent.click(aaBtn);
    const dialog = await screen.findByRole("dialog");

    // Configure a custom combination
    useUi.getState().setReaderFont("mono");
    useUi.getState().setReader({
      readerSize: 19,
      readerLeading: 175,
      readerWidth: 720,
      readerParagraphGap: 120,
      readerLetterSpacing: 10,
    });
    useUi.getState().setReaderAlign("justify");

    // Click "+ Save current" and enter a name
    const saveTrigger = dialog.querySelector(
      ".reader-typo-save-trigger",
    ) as HTMLButtonElement;
    fireEvent.click(saveTrigger);

    const nameInput = dialog.querySelector(
      ".reader-typo-save-input",
    ) as HTMLInputElement;
    expect(nameInput).toBeTruthy();
    fireEvent.change(nameInput, { target: { value: "Night Column" } });
    fireEvent.keyDown(nameInput, { key: "Enter" });

    // Custom preset pill appears, is active, and is persisted in localStorage
    const savedBtn = screen.getByRole("button", { name: "Night Column" });
    expect(savedBtn.getAttribute("aria-pressed")).toBe("true");
    const raw = localStorage.getItem("papr:reader-typography-presets:v1");
    expect(raw).toContain("Night Column");

    // Close popover, switch away to another preset, reopen, and verify custom preset persists
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("dialog")).toBeNull();

    useUi.getState().resetReaderTypography();
    fireEvent.click(aaBtn);
    const reopened = await screen.findByRole("dialog");
    const persistedBtn = screen.getByRole("button", { name: "Night Column" });
    expect(persistedBtn.getAttribute("aria-pressed")).toBe("false");

    // Apply custom preset
    fireEvent.click(persistedBtn);
    expect(useUi.getState().readerFont).toBe("mono");
    expect(useUi.getState().readerSize).toBe(19);
    expect(useUi.getState().readerAlign).toBe("justify");
    expect(persistedBtn.getAttribute("aria-pressed")).toBe("true");

    // Delete custom preset
    const deleteBtn = reopened.querySelector(
      ".reader-typo-custom-del",
    ) as HTMLButtonElement;
    fireEvent.click(deleteBtn);
    expect(screen.queryByRole("button", { name: "Night Column" })).toBeNull();
    expect(localStorage.getItem("papr:reader-typography-presets:v1")).toBe(
      "[]",
    );
  });

  it("cancels only preset naming on first window Escape, restores focus to save trigger, and respects IME composition", async () => {
    const { container } = renderReader();

    await waitFor(() => {
      expect(screen.getByText("Typography and Code")).toBeTruthy();
    });

    const aaBtn = container.querySelector(".tb-btn.tb-aa") as HTMLButtonElement;
    fireEvent.click(aaBtn);
    const dialog = await screen.findByRole("dialog");

    const saveTrigger = dialog.querySelector(
      ".reader-typo-save-trigger",
    ) as HTMLButtonElement;
    fireEvent.click(saveTrigger);

    const nameInput = dialog.querySelector(
      ".reader-typo-save-input",
    ) as HTMLInputElement;
    expect(nameInput).toBeTruthy();
    fireEvent.change(nameInput, { target: { value: "Draft Name" } });

    // IME composing Enter/Escape must not submit or exit naming mode
    fireEvent.keyDown(nameInput, { key: "Enter", isComposing: true });
    expect(dialog.querySelector(".reader-typo-save-input")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape", isComposing: true });
    expect(dialog.querySelector(".reader-typo-save-input")).toBeTruthy();

    // First window Escape exits naming mode, clears draft, restores focus, and keeps popover open
    fireEvent.keyDown(window, { key: "Escape" });
    expect(dialog.querySelector(".reader-typo-save-input")).toBeNull();
    expect(screen.getByRole("dialog")).toBeTruthy();
    const restoredTrigger = dialog.querySelector(
      ".reader-typo-save-trigger",
    ) as HTMLButtonElement;
    expect(document.activeElement).toBe(restoredTrigger);

    // Reopening naming mode starts with an empty draft
    fireEvent.click(restoredTrigger);
    expect(
      (dialog.querySelector(".reader-typo-save-input") as HTMLInputElement)
        .value,
    ).toBe("");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByRole("dialog")).toBeTruthy();

    // Second window Escape closes the popover itself
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("renders full Japanese localization for scene presets and copy when language is ja or ja-JP", async () => {
    for (const locale of ["ja", "ja-JP"]) {
      const copy = getTypographyPresetCopy(locale);
      expect(copy.sectionTitle).toBe("シーンプリセット");
      expect(copy.saveCurrent).toBe("+ 現在の設定を保存");
      expect(copy.sectionTitle).not.toBe("Scene presets");
      const presets = getBuiltinTypographyPresets(locale);
      expect(presets.map((p) => p.name)).toEqual([
        "長文精読",
        "技術ドキュメント",
        "コンパクト",
      ]);
    }

    await i18n.changeLanguage("ja");
    try {
      const { container } = renderReader();
      await waitFor(() => {
        expect(screen.getByText("Typography and Code")).toBeTruthy();
      });
      const aaBtn = container.querySelector(
        ".tb-btn.tb-aa",
      ) as HTMLButtonElement;
      fireEvent.click(aaBtn);
      const dialog = await screen.findByRole("dialog");
      expect(dialog.textContent).toContain("シーンプリセット");
      expect(dialog.textContent).toContain("+ 現在の設定を保存");
      expect(dialog.textContent).toContain("長文精読");
      expect(dialog.textContent).not.toContain("Scene presets");
      expect(dialog.textContent).not.toContain("+ Save current");
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it("switches between Light, Dark, and System appearance modes directly from the Aa popover and stays in sync with global store", async () => {
    useUi.getState().setPalette("paper");
    useUi.getState().setMode("light");

    const { container } = renderReader();
    await waitFor(() => {
      expect(screen.getByText("Typography and Code")).toBeTruthy();
    });

    const aaBtn = container.querySelector(".tb-btn.tb-aa") as HTMLButtonElement;
    fireEvent.click(aaBtn);
    const dialog = await screen.findByRole("dialog");

    const lightBtn = dialog.querySelector(
      'button[data-theme-mode="light"]',
    ) as HTMLButtonElement;
    const darkBtn = dialog.querySelector(
      'button[data-theme-mode="dark"]',
    ) as HTMLButtonElement;
    const systemBtn = dialog.querySelector(
      'button[data-theme-mode="system"]',
    ) as HTMLButtonElement;

    expect(lightBtn).toBeTruthy();
    expect(darkBtn).toBeTruthy();
    expect(systemBtn).toBeTruthy();

    expect(lightBtn.getAttribute("aria-pressed")).toBe("true");
    expect(darkBtn.getAttribute("aria-pressed")).toBe("false");
    expect(systemBtn.getAttribute("aria-pressed")).toBe("false");

    const paperSwatch = dialog.querySelector(
      'button[data-theme-preset="paper"] .reader-typo-theme-swatch',
    ) as HTMLElement;
    expect(paperSwatch).toBeTruthy();
    const lightSwatchBg = paperSwatch.style.background;

    // Switch to dark mode
    fireEvent.click(darkBtn);
    expect(useUi.getState().mode).toBe("dark");
    expect(darkBtn.getAttribute("aria-pressed")).toBe("true");
    expect(darkBtn.classList.contains("on")).toBe(true);
    expect(lightBtn.getAttribute("aria-pressed")).toBe("false");
    expect(paperSwatch.style.background).not.toBe(lightSwatchBg);

    // Switch to system mode
    fireEvent.click(systemBtn);
    expect(useUi.getState().mode).toBe("system");
    expect(systemBtn.getAttribute("aria-pressed")).toBe("true");
    expect(darkBtn.getAttribute("aria-pressed")).toBe("false");

    // Switch back to light mode
    fireEvent.click(lightBtn);
    expect(useUi.getState().mode).toBe("light");
    expect(lightBtn.getAttribute("aria-pressed")).toBe("true");
    expect(paperSwatch.style.background).toBe(lightSwatchBg);

    // Selecting a dark-first palette updates the mode switcher in sync
    const obsidianBtn = dialog.querySelector(
      'button[data-theme-preset="obsidian-nocturne"]',
    ) as HTMLButtonElement;
    fireEvent.click(obsidianBtn);
    expect(useUi.getState().mode).toBe("dark");
    expect(darkBtn.getAttribute("aria-pressed")).toBe("true");
    expect(lightBtn.getAttribute("aria-pressed")).toBe("false");

    // Restore clean defaults
    useUi.getState().setPalette("paper");
    useUi.getState().setMode("light");
  });
});
