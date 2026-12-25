// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "./i18n";
import {
  CUSTOM_CSS_ENABLED_STORAGE_KEY,
  CUSTOM_CSS_MAX_BYTES,
  CUSTOM_CSS_STORAGE_KEY,
  SHORTCUT_OVERRIDES_STORAGE_KEY,
  useUi,
} from "./store";

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn(async () => "0.16.1"),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => undefined),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    setBackgroundColor: vi.fn(async () => undefined),
  }),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    setBackgroundColor: vi.fn(async () => undefined),
  }),
}));
vi.mock("@tauri-apps/plugin-autostart", () => ({
  isEnabled: vi.fn(async () => false),
  enable: vi.fn(async () => undefined),
  disable: vi.fn(async () => undefined),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => undefined),
}));
vi.mock("./lib/updater", () => ({
  checkForUpdates: vi.fn(async () => {}),
}));
vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return {
    ...actual,
    setSetting: vi.fn(async () => undefined),
    getSetting: vi.fn(async () => null),
    refreshTray: vi.fn(async () => undefined),
    listFeeds: vi.fn(async () => [
      {
        id: 1,
        title: "Test Feed",
        url: "https://example.com/rss",
        siteUrl: "https://example.com",
        folderId: null,
        faviconUrl: null,
        unreadCount: 1,
        errorCount: 0,
        lastError: null,
        sourceType: "rss",
        autoTranslate: false,
      },
    ]),
    listFolders: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
    listTopics: vi.fn(async () => []),
    getCounts: vi.fn(async () => ({
      all: 1,
      unread: 1,
      starred: 0,
      readLater: 0,
      aiDedup: 0,
    })),
    listArticles: vi.fn(async () => []),
    searchArticlesHybrid: vi.fn(async () => []),
    embeddingGetStatus: vi.fn(async () => ({
      engine: "builtin",
      modelId: "builtin:multilingual-e5-small-q8",
      modelReady: true,
      downloading: false,
      downloadPct: 100,
      indexedCount: 0,
      totalEligible: 0,
      paused: false,
      lastError: null,
    })),
  };
});

import App from "./App";
import CommandPalette from "./components/CommandPalette";
import SettingsDialog from "./components/SettingsDialog";

// Walk from the active `localStorage` instance up its prototype chain to find
// the object that actually owns `setItem`. Works across jsdom/Node Storage and
// the plain-object shim installed by `src/test/setup.ts`.
function spyOnLocalStorageSetItem() {
  let target: object | null = localStorage;
  while (target) {
    const desc = Object.getOwnPropertyDescriptor(target, "setItem");
    if (
      desc &&
      (typeof desc.value === "function" || typeof desc.get === "function")
    ) {
      return vi.spyOn(target as Storage, "setItem");
    }
    target = Object.getPrototypeOf(target);
  }
  return vi.spyOn(localStorage, "setItem");
}

describe("custom shortcuts & custom CSS store and UI", () => {
  beforeEach(async () => {
    localStorage.clear();
    document.getElementById("papr-custom-css")?.remove();
    window.history.replaceState({}, "", "/");
    useUi.getState().resetAllShortcuts();
    useUi.getState().setPref({ characterShortcutsMode: "single" });
    useUi.getState().resetCustomCss();
    await i18n.changeLanguage("en");
  });

  afterEach(() => {
    cleanup();
    document.getElementById("papr-custom-css")?.remove();
    window.history.replaceState({}, "", "/");
    vi.restoreAllMocks();
  });

  it("persists shortcut overrides and characterShortcutsMode to localStorage", () => {
    useUi.getState().setShortcutOverride("star", ["Mod", "Shift", "S"]);
    useUi.getState().setShortcutOverride("hide-read", null);
    useUi.getState().setPref({ characterShortcutsMode: "alt" });

    expect(
      JSON.parse(localStorage.getItem(SHORTCUT_OVERRIDES_STORAGE_KEY) ?? "{}"),
    ).toEqual({
      star: ["Mod", "Shift", "S"],
      "hide-read": null,
    });
    expect(localStorage.getItem("pref.characterShortcutsMode")).toBe("alt");

    useUi.getState().resetShortcut("star");
    expect(useUi.getState().shortcutOverrides).toEqual({ "hide-read": null });

    useUi.getState().resetAllShortcuts();
    expect(useUi.getState().shortcutOverrides).toEqual({});
    expect(localStorage.getItem(SHORTCUT_OVERRIDES_STORAGE_KEY)).toBeNull();
  });

  it("enforces CUSTOM_CSS_MAX_BYTES, strips null bytes, and handles storage quota errors", () => {
    const ok = useUi.getState().setCustomCss("body { opacity: 0.99; }\0");
    expect(ok).toEqual({ ok: true });
    expect(useUi.getState().customCss).toBe("body { opacity: 0.99; }");
    expect(localStorage.getItem(CUSTOM_CSS_STORAGE_KEY)).toBe(
      "body { opacity: 0.99; }",
    );

    const tooLarge = "a".repeat(CUSTOM_CSS_MAX_BYTES + 1);
    expect(useUi.getState().setCustomCss(tooLarge)).toEqual({
      ok: false,
      reason: "too-large",
    });
    // Previous valid CSS remains intact
    expect(useUi.getState().customCss).toBe("body { opacity: 0.99; }");

    const setItemSpy = spyOnLocalStorageSetItem().mockImplementation(() => {
      throw new DOMException("QuotaExceededError");
    });
    expect(useUi.getState().setCustomCss("body { color: inherit; }")).toEqual({
      ok: false,
      reason: "storage-error",
    });
    setItemSpy.mockRestore();

    useUi.getState().setCustomCssEnabled(false);
    expect(localStorage.getItem(CUSTOM_CSS_ENABLED_STORAGE_KEY)).toBe("0");

    useUi.getState().resetCustomCss();
    expect(useUi.getState().customCss).toBe("");
    expect(useUi.getState().customCssEnabled).toBe(true);
    expect(localStorage.getItem(CUSTOM_CSS_STORAGE_KEY)).toBeNull();
  });

  it("injects, updates, removes, and ?safeCss=1-bypasses <style id='papr-custom-css'> in App", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { unmount } = render(
      <QueryClientProvider client={qc}>
        <App />
      </QueryClientProvider>,
    );

    expect(document.getElementById("papr-custom-css")).toBeNull();

    useUi.getState().setCustomCss(".article-body { line-height: 1.9; }");
    await waitFor(() => {
      const styleEl = document.getElementById("papr-custom-css");
      expect(styleEl).not.toBeNull();
      expect(styleEl?.textContent).toBe(".article-body { line-height: 1.9; }");
    });

    useUi.getState().setCustomCssEnabled(false);
    await waitFor(() => {
      expect(document.getElementById("papr-custom-css")).toBeNull();
    });

    useUi.getState().setCustomCssEnabled(true);
    await waitFor(() => {
      expect(document.getElementById("papr-custom-css")).not.toBeNull();
    });

    useUi.getState().resetCustomCss();
    await waitFor(() => {
      expect(document.getElementById("papr-custom-css")).toBeNull();
    });

    unmount();

    // Verify ?safeCss=1 recovery bypass
    window.history.replaceState({}, "", "/?safeCss=1");
    useUi.getState().setCustomCss(".window { display: none; }");
    const { unmount: unmountSafe } = render(
      <QueryClientProvider client={qc}>
        <App />
      </QueryClientProvider>,
    );
    expect(document.getElementById("papr-custom-css")).toBeNull();
    unmountSafe();
  });

  it("renders Custom CSS editor in SettingsDialog without initial error and supports editing, import, and reset", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { getByLabelText, getByText, queryByRole, container } = render(
      <QueryClientProvider client={qc}>
        <SettingsDialog
          initialSection="appearance"
          onClose={vi.fn()}
          onToast={vi.fn()}
          onAddFeed={vi.fn()}
          onOpenMarketplace={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const textarea = getByLabelText("Stylesheet") as HTMLTextAreaElement;
    expect(textarea.getAttribute("aria-invalid")).toBeNull();
    expect(queryByRole("alert")).toBeNull();

    fireEvent.change(textarea, {
      target: { value: ".article-body { font-size: 18px; }" },
    });
    expect(useUi.getState().customCss).toBe(
      ".article-body { font-size: 18px; }",
    );

    // Import a .css file
    const fileInput = container.querySelector(
      'input[type="file"][accept=".css,text/css"]',
    ) as HTMLInputElement;
    const cssFile = new File([".reader { padding: 24px; }"], "theme.css", {
      type: "text/css",
    });
    Object.defineProperty(cssFile, "text", {
      value: async () => ".reader { padding: 24px; }",
    });
    fireEvent.change(fileInput, { target: { files: [cssFile] } });

    await waitFor(() => {
      expect(useUi.getState().customCss).toBe(".reader { padding: 24px; }");
    });

    fireEvent.click(getByText("Reset CSS"));
    expect(useUi.getState().customCss).toBe("");
  });

  it("records, blocks conflicts, disables, and resets shortcuts in SettingsDialog", () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { getByRole, getByText, queryByRole } = render(
      <QueryClientProvider client={qc}>
        <SettingsDialog
          initialSection="shortcuts"
          onClose={vi.fn()}
          onToast={vi.fn()}
          onAddFeed={vi.fn()}
          onOpenMarketplace={vi.fn()}
        />
      </QueryClientProvider>,
    );

    // Click recorder for Star
    const starBtn = getByRole("button", { name: /^Star —/ });
    fireEvent.click(starBtn);
    expect(useUi.getState().recordingShortcut).toBe(true);

    // Pressing K conflicts with Previous article -> blocked with alert
    fireEvent.keyDown(window, { key: "k", code: "KeyK" });
    expect(getByRole("alert").textContent).toContain("Previous article");
    expect(useUi.getState().shortcutOverrides.star).toBeUndefined();

    // Pressing Mod+Shift+S succeeds
    fireEvent.keyDown(window, {
      key: "s",
      code: "KeyS",
      metaKey: true,
      shiftKey: true,
    });
    expect(useUi.getState().shortcutOverrides.star).toEqual([
      "Mod",
      "Shift",
      "S",
    ]);
    expect(useUi.getState().recordingShortcut).toBe(false);
    expect(queryByRole("alert")).toBeNull();

    // Disable Star individually
    fireEvent.click(getByRole("button", { name: "Disable: Star" }));
    expect(useUi.getState().shortcutOverrides.star).toBeNull();

    // Reset all restores defaults
    fireEvent.click(getByText("Reset all to defaults"));
    expect(useUi.getState().shortcutOverrides).toEqual({});
  });

  it("updates CommandPalette shortcut hints dynamically when mode or overrides change", () => {
    useUi.getState().setPref({ characterShortcutsMode: "off" });
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <CommandPalette
          open
          onClose={vi.fn()}
          onAction={vi.fn()}
          onNavigateFeed={vi.fn()}
          onNavigateArticle={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const hints = Array.from(container.querySelectorAll(".cp-hint")).map(
      (el) => el.textContent,
    );
    // Character shortcuts like F, A, ? are hidden in "off" mode
    expect(hints).not.toContain("F");
    expect(hints).not.toContain("?");
    // Modifier shortcuts like Alt+D remain visible
    expect(hints.some((h) => h?.includes("D"))).toBe(true);
  });
});
