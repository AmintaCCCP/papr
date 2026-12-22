// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { registerOverlayEscape } from "../lib/overlay";
import type { HighlightWithArticle } from "../types";
import ConfirmDialog from "./ConfirmDialog";
import HighlightsView from "./HighlightsView";
import SettingsDialog from "./SettingsDialog";
import ShortcutsOverlay from "./ShortcutsOverlay";

const SAMPLE_HIGHLIGHT: HighlightWithArticle = {
  id: 1,
  articleId: 10,
  quote: "Warm paper surfaces keep focus on the prose.",
  prefix: "",
  suffix: "",
  textOffset: 10,
  color: "yellow",
  note: "",
  createdAt: "2026-12-18T10:00:00Z",
  articleTitle: "Editorial Quiet Design",
  articleUrl: "https://example.com/editorial",
  feedId: 100,
  feedTitle: "Design Notes",
  publishedAt: "2026-12-17T08:00:00Z",
};

const h = vi.hoisted(() => ({
  listFeeds: vi.fn(async () => []),
  listAllHighlights: vi.fn<() => Promise<HighlightWithArticle[]>>(async () => [
    SAMPLE_HIGHLIGHT,
  ]),
  getSetting: vi.fn(async (): Promise<string | null> => null),
  setSetting: vi.fn(async () => {}),
  refreshTray: vi.fn(async () => {}),
}));

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn(async () => "0.19.0"),
}));

vi.mock("@tauri-apps/plugin-autostart", () => ({
  isEnabled: vi.fn(async () => false),
  enable: vi.fn(async () => {}),
  disable: vi.fn(async () => {}),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    listFeeds: h.listFeeds,
    listAllHighlights: h.listAllHighlights,
    getSetting: h.getSetting,
    setSetting: h.setSetting,
    refreshTray: h.refreshTray,
  };
});

function Popover({ onEscape }: { onEscape: () => void }) {
  useEffect(() => registerOverlayEscape(onEscape), [onEscape]);
  return <div data-papr-overlay="popover">popover</div>;
}

describe("overlay Escape wiring", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  afterEach(cleanup);

  it("lets a modal opened above a registered popover own Escape", () => {
    const closePopover = vi.fn();
    const closeDialog = vi.fn();
    render(
      <>
        <Popover onEscape={closePopover} />
        <ConfirmDialog
          title="Delete"
          message="Delete this item?"
          confirmLabel="Delete"
          onConfirm={() => {}}
          onClose={closeDialog}
        />
      </>,
    );

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    expect(closeDialog).toHaveBeenCalledTimes(1);
    expect(closePopover).not.toHaveBeenCalled();
  });

  it("keeps HighlightsView export menu open when Escape closes a modal above it", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const closeDialog = vi.fn();

    const { container, rerender } = render(
      <QueryClientProvider client={qc}>
        <HighlightsView onToast={vi.fn()} />
      </QueryClientProvider>,
    );

    const exportBtn = await waitFor(() => {
      const btn =
        container.querySelector<HTMLButtonElement>(".hl-lib-export-btn");
      expect(btn).toBeTruthy();
      expect(btn?.disabled).toBe(false);
      return btn as HTMLButtonElement;
    });

    fireEvent.click(exportBtn);
    expect(container.querySelector(".hl-export-menu")).toBeTruthy();

    rerender(
      <QueryClientProvider client={qc}>
        <HighlightsView onToast={vi.fn()} />
        <ConfirmDialog
          title="Confirm"
          message="Proceed?"
          confirmLabel="OK"
          onConfirm={() => {}}
          onClose={closeDialog}
        />
      </QueryClientProvider>,
    );

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    expect(closeDialog).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".hl-export-menu")).toBeTruthy();

    // Once the modal closes, the next Escape dismisses the export menu.
    rerender(
      <QueryClientProvider client={qc}>
        <HighlightsView onToast={vi.fn()} />
      </QueryClientProvider>,
    );

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    expect(container.querySelector(".hl-export-menu")).toBeNull();
  });

  it("handles ?, Escape, and IME composition properly in ShortcutsOverlay", () => {
    const onClose = vi.fn();
    render(<ShortcutsOverlay onClose={onClose} />);

    // IME composition Escape and ? must be ignored.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "?",
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onClose).not.toHaveBeenCalled();

    // ? closes via the capture-phase shortcut listener.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "?",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Escape closes via registerOverlayEscape.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("handles / filter shortcut and Escape properly in SettingsDialog", () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onClose = vi.fn();

    const { container } = render(
      <QueryClientProvider client={qc}>
        <SettingsDialog
          onClose={onClose}
          onToast={vi.fn()}
          onAddFeed={vi.fn()}
          onOpenMarketplace={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const filterInput = container.querySelector<HTMLInputElement>(
      ".settings-filter-input",
    );
    expect(filterInput).toBeTruthy();

    // Move focus to a non-input element and press "/" to focus the filter input.
    const tabBtn = container.querySelector<HTMLButtonElement>(".settings-tab");
    tabBtn?.focus();
    expect(document.activeElement).not.toBe(filterInput);

    const slashEvent = new KeyboardEvent("keydown", {
      key: "/",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      (tabBtn ?? window).dispatchEvent(slashEvent);
    });
    expect(slashEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(filterInput);

    // Pressing "/" while already in the filter input must not be intercepted.
    const slashInInput = new KeyboardEvent("keydown", {
      key: "/",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      filterInput?.dispatchEvent(slashInInput);
    });
    expect(slashInInput.defaultPrevented).toBe(false);

    // IME composition Escape must not close SettingsDialog.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onClose).not.toHaveBeenCalled();

    // Escape closes SettingsDialog via registerOverlayEscape.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes only a popover drawer above a lower Escape handler on first Escape", () => {
    const closeView = vi.fn();
    const closeDrawer = vi.fn();
    const { rerender } = render(
      <>
        <Popover onEscape={closeView} />
        <Popover onEscape={closeDrawer} />
      </>,
    );

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(closeDrawer).toHaveBeenCalledTimes(1);
    expect(closeView).not.toHaveBeenCalled();

    rerender(<Popover onEscape={closeView} />);
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(closeView).toHaveBeenCalledTimes(1);
  });
});
