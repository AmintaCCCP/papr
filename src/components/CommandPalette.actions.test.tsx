// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import { useEinkMode } from "../einkMode";
import { formatShortcutKeys } from "../lib/shortcuts";
import { useReflectiveLcd } from "../reflectiveLcd";
import { useUi } from "../store";
import CommandPalette, {
  COMMAND_ACTIONS,
  type CommandAction,
} from "./CommandPalette";

const h = vi.hoisted(() => ({
  searchArticlesHybrid: vi.fn(async () => []),
  listFeeds: vi.fn(async () => []),
  setSetting: vi.fn(async () => undefined),
  getSetting: vi.fn(async () => null),
  refreshTray: vi.fn(async () => undefined),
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
}));

vi.mock("../api", () => ({ ...h }));

function renderPalette(onAction = vi.fn<(a: CommandAction) => void>()) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const onClose = vi.fn();
  const view = render(
    <QueryClientProvider client={qc}>
      <CommandPalette
        open
        onClose={onClose}
        onAction={onAction}
        onNavigateFeed={() => {}}
        onNavigateArticle={() => {}}
      />
    </QueryClientProvider>,
  );
  return { ...view, onAction, onClose };
}

describe("CommandPalette actions & cross-platform hints", () => {
  beforeEach(() => {
    localStorage.clear();
    useUi.setState({
      selectedArticleId: null,
      readerCapabilities: {
        readAloud: false,
        outline: false,
        translate: false,
        articleId: null,
        mounted: false,
      },
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("hides article-scoped reading commands when no article is selected and keeps global ones", () => {
    const { container } = renderPalette();
    expect(
      container
        .querySelector(".cp-backdrop")
        ?.getAttribute("data-papr-overlay"),
    ).toBe("modal");
    expect(
      container
        .querySelector(".cp-backdrop")
        ?.getAttribute("data-papr-overlay-id"),
    ).toBe("command-palette");

    expect(screen.getByText("Open Highlights library")).toBeTruthy();
    expect(screen.getByText("Keyboard shortcuts")).toBeTruthy();

    expect(screen.queryByText("AI summary of current article")).toBeNull();
    expect(screen.queryByText("Read article aloud")).toBeNull();
    expect(screen.queryByText("Toggle article outline")).toBeNull();
    expect(screen.queryByText("Reader typography")).toBeNull();
    expect(screen.queryByText("Toggle translation / bilingual")).toBeNull();
  });

  it("shows all article-scoped reading commands when an article is selected and dispatches onAction", () => {
    useUi.setState({
      selectedArticleId: 42,
      readerCapabilities: {
        readAloud: true,
        outline: true,
        translate: true,
        articleId: 42,
        mounted: true,
      },
    });
    const onAction = vi.fn<(a: CommandAction) => void>();
    renderPalette(onAction);

    const expected: Array<[string, CommandAction]> = [
      ["Open Highlights library", "open-highlights"],
      ["Read article aloud", "reader-read-aloud"],
      ["Toggle article outline", "reader-outline"],
      ["Reader typography", "reader-typography"],
      ["Toggle translation / bilingual", "reader-translate"],
      ["Keyboard shortcuts", "open-shortcuts"],
    ];

    for (const [label, action] of expected) {
      const option = screen.getByText(label);
      expect(option).toBeTruthy();
      fireEvent.click(option);
      expect(onAction).toHaveBeenCalledWith(action);
    }
  });

  it("hides reader actions whose capability is currently unavailable", () => {
    useUi.setState({
      selectedArticleId: 42,
      readerCapabilities: {
        readAloud: true,
        outline: false,
        translate: true,
        articleId: 42,
        mounted: true,
      },
    });
    renderPalette();

    expect(screen.getByText("Read article aloud")).toBeTruthy();
    expect(screen.getByText("Toggle translation / bilingual")).toBeTruthy();
    expect(screen.queryByText("Toggle article outline")).toBeNull();
  });

  it("does not hide reader commands for another article's stale capabilities", () => {
    useUi.setState({
      selectedArticleId: 42,
      readerCapabilities: {
        readAloud: false,
        outline: false,
        translate: false,
        articleId: 7,
        mounted: true,
      },
    });
    renderPalette();
    expect(screen.getByText("Read article aloud")).toBeTruthy();
    expect(screen.getByText("Toggle article outline")).toBeTruthy();
    expect(screen.getByText("Toggle translation / bilingual")).toBeTruthy();
  });

  it("does not hide reader commands while Reader is unmounted (briefing)", () => {
    useUi.setState({
      selectedArticleId: 42,
      readerCapabilities: {
        readAloud: false,
        outline: false,
        translate: false,
        articleId: 42,
        mounted: false,
      },
    });
    renderPalette();
    expect(screen.getByText("Read article aloud")).toBeTruthy();
    expect(screen.getByText("Toggle article outline")).toBeTruthy();
    expect(screen.getByText("Toggle translation / bilingual")).toBeTruthy();
  });

  it("formats modifier hints via formatShortcutKeys for both macOS and Windows/Linux", () => {
    useUi.setState({ selectedArticleId: 42 });
    renderPalette();

    // In jsdom (non-macOS navigator.platform), Mod/Shift/Alt render as Ctrl/Shift/Alt.
    expect(screen.getByText(formatShortcutKeys(["Shift", "A"]))).toBeTruthy();
    expect(screen.getByText(formatShortcutKeys(["Alt", "D"]))).toBeTruthy();
    expect(screen.getByText(formatShortcutKeys(["Mod", ","]))).toBeTruthy();
    expect(screen.getByText(formatShortcutKeys(["?"]))).toBeTruthy();

    // Verify declarative token definitions format cleanly on both platforms.
    const markAll = COMMAND_ACTIONS.find((a) => a.action === "mark-all-read");
    const triageDrawer = COMMAND_ACTIONS.find(
      (a) => a.action === "triage-toggle-drawer",
    );
    const settings = COMMAND_ACTIONS.find((a) => a.action === "open-settings");
    expect(formatShortcutKeys(markAll?.keys ?? [], true)).toBe("⇧A");
    expect(formatShortcutKeys(markAll?.keys ?? [], false)).toBe("Shift+A");
    expect(formatShortcutKeys(triageDrawer?.keys ?? [], true)).toBe("⌥D");
    expect(formatShortcutKeys(triageDrawer?.keys ?? [], false)).toBe("Alt+D");
    expect(formatShortcutKeys(settings?.keys ?? [], true)).toBe("⌘,");
    expect(formatShortcutKeys(settings?.keys ?? [], false)).toBe("Ctrl+,");
  });

  it("filters local actions synchronously so pressing Enter within 180ms triggers the newly matched action", () => {
    const onAction = vi.fn<(a: CommandAction) => void>();
    const { onClose } = renderPalette(onAction);
    const input = screen.getByRole("combobox");

    // Type and immediately press Enter without waiting for the 180ms debounce.
    fireEvent.change(input, { target: { value: "Keyboard shortcuts" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(onAction).toHaveBeenCalledWith("open-shortcuts");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("exposes a global E-Ink reading mode toggle command even with no article selected", () => {
    useEinkMode.getState().setEnabled(false);
    const { onClose } = renderPalette();
    const input = screen.getByRole("combobox");

    fireEvent.change(input, { target: { value: "墨水屏" } });
    const einkOption = screen.getByText("E-Ink reading mode");
    expect(einkOption).toBeTruthy();

    fireEvent.keyDown(input, { key: "Enter" });
    expect(useEinkMode.getState().enabled).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
    useEinkMode.getState().setEnabled(false);
  });

  it("exposes a global Reflective LCD toggle command even with no article selected", () => {
    useReflectiveLcd.getState().setEnabled(false);
    const { onClose } = renderPalette();
    const input = screen.getByRole("combobox");

    fireEvent.change(input, { target: { value: "reflective" } });
    const lcdOption = screen.getByText("Toggle Reflective LCD mode");
    expect(lcdOption).toBeTruthy();

    fireEvent.keyDown(input, { key: "Enter" });
    expect(useReflectiveLcd.getState().enabled).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
    useReflectiveLcd.getState().setEnabled(false);
  });
});
