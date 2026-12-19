// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import type { Highlight } from "../types";
import HighlightLayer from "./HighlightLayer";

vi.hoisted(() => {
  if (
    typeof globalThis.localStorage === "undefined" ||
    typeof globalThis.localStorage?.getItem !== "function"
  ) {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, String(v)),
        removeItem: (k: string) => void store.delete(k),
        clear: () => store.clear(),
      },
    });
  }
});

const h = vi.hoisted(() => ({
  listHighlights: vi.fn<() => Promise<Highlight[]>>(async () => []),
  updateHighlightNote: vi.fn(async () => {}),
  setHighlightColor: vi.fn(async () => {}),
  deleteHighlight: vi.fn(async () => {}),
  createHighlight: vi.fn(async () => 1),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    listHighlights: h.listHighlights,
    updateHighlightNote: h.updateHighlightNote,
    setHighlightColor: h.setHighlightColor,
    deleteHighlight: h.deleteHighlight,
    createHighlight: h.createHighlight,
  };
});

beforeEach(async () => {
  await i18n.changeLanguage("en");
  h.listHighlights.mockReset().mockResolvedValue([]);
  h.updateHighlightNote.mockReset().mockResolvedValue(undefined);
  h.setHighlightColor.mockReset().mockResolvedValue(undefined);
  h.deleteHighlight.mockReset().mockResolvedValue(undefined);
  h.createHighlight.mockReset().mockResolvedValue(1);
});

afterEach(() => {
  cleanup();
});

function renderLayer(highlights: Highlight[], html: string) {
  h.listHighlights.mockResolvedValue(highlights);
  const bodyRef = createRef<HTMLDivElement>();
  const { container } = render(
    <>
      <div
        ref={bodyRef}
        className="reader-body"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized HTML content rendered intentionally
        dangerouslySetInnerHTML={{ __html: html }}
      />
      <HighlightLayer
        articleId={1}
        articleTitle="Test"
        bodyRef={bodyRef}
        bodyVersion={html}
      />
    </>,
  );
  return { container, bodyRef };
}

describe("HighlightLayer", () => {
  it("opens merged marks with group tabs, selects the noted member first, and allows switching", async () => {
    const html =
      '<p>See <a href="https://example.com/long" data-orig-text="https://t.co/abc">https://example.com/long</a> today.</p>';
    const expanded: Highlight = {
      id: 2,
      articleId: 1,
      quote: "https://example.com/long",
      prefix: "See ",
      suffix: " today.",
      textOffset: 4,
      color: "yellow",
      note: "",
      createdAt: "2026-12-11T00:00:00Z",
    };
    const legacy: Highlight = {
      id: 1,
      articleId: 1,
      quote: "abc",
      prefix: "See https://t.co/",
      suffix: " today.",
      textOffset: 17,
      color: "blue",
      note: "Legacy note",
      createdAt: "2026-12-11T00:00:00Z",
    };

    const { container } = renderLayer([expanded, legacy], html);
    const mark = await waitFor(() => {
      const m = container.querySelector<HTMLElement>("mark[data-hl]");
      expect(m).toBeTruthy();
      return m!;
    });
    expect(mark.dataset.hlIds).toBe("2,1");

    await act(async () => {
      fireEvent.click(mark);
    });

    const dialog = await waitFor(() => {
      const d = container.querySelector<HTMLElement>(".hl-popover");
      expect(d).toBeTruthy();
      return d!;
    });
    const tabs = dialog!.querySelectorAll<HTMLButtonElement>(".hl-group-tab");
    expect(tabs).toHaveLength(2);

    // Noted member (legacy id 1) is active by default so its note is immediately accessible.
    const textarea =
      dialog!.querySelector<HTMLTextAreaElement>(".hl-note-input")!;
    expect(textarea.value).toBe("Legacy note");
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(tabs[1].dataset.hasNote).toBe("1");

    // Edit legacy note and switch to the expanded member: pending note edit saves cleanly.
    fireEvent.change(textarea, { target: { value: "Updated legacy note" } });
    await act(async () => {
      fireEvent.click(tabs[0]);
    });

    await waitFor(() => {
      expect(h.updateHighlightNote).toHaveBeenCalledWith(
        1,
        "Updated legacy note",
      );
    });

    await waitFor(() => {
      const updatedTabs =
        container.querySelectorAll<HTMLButtonElement>(".hl-group-tab");
      expect(updatedTabs[0].getAttribute("aria-selected")).toBe("true");
      const currentTextarea =
        container.querySelector<HTMLTextAreaElement>(".hl-note-input")!;
      expect(currentTextarea.value).toBe("");
    });
  });

  it("opens single highlights without rendering group switcher tabs", async () => {
    const html = "<p>Hello world today.</p>";
    const single: Highlight = {
      id: 5,
      articleId: 1,
      quote: "world",
      prefix: "Hello ",
      suffix: " today.",
      textOffset: 6,
      color: "green",
      note: "Solo note",
      createdAt: "2026-12-11T00:00:00Z",
    };

    const { container } = renderLayer([single], html);
    const mark = await waitFor(() => {
      const m = container.querySelector<HTMLElement>("mark[data-hl]");
      expect(m).toBeTruthy();
      return m!;
    });

    await act(async () => {
      fireEvent.click(mark);
    });

    const dialog = await waitFor(() => {
      const d = container.querySelector<HTMLElement>(".hl-popover");
      expect(d).toBeTruthy();
      return d!;
    });
    expect(dialog.querySelector(".hl-group-tabs")).toBeNull();
    expect(
      dialog!.querySelector<HTMLTextAreaElement>(".hl-note-input")!.value,
    ).toBe("Solo note");
  });

  it("renders per-article export trigger when highlights exist and copies Markdown", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const html = "<p>Hello world today.</p>";
    const single: Highlight = {
      id: 7,
      articleId: 1,
      quote: "world",
      prefix: "Hello ",
      suffix: " today.",
      textOffset: 6,
      color: "yellow",
      note: "Exportable note",
      createdAt: "2026-12-11T00:00:00Z",
    };

    const { container } = renderLayer([single], html);
    const trigger = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        ".hl-export-wrap > button",
      );
      expect(btn).toBeTruthy();
      return btn!;
    });

    fireEvent.click(trigger);
    const copyBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        ".hl-export-menu .ctx-item",
      );
      expect(btn).toBeTruthy();
      return btn!;
    });

    fireEvent.click(copyBtn);
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const md = (writeText.mock.calls[0] as unknown[])[0] as string;
    expect(md).toContain("> world");
    expect(md).toContain("Exportable note");
  });
});
