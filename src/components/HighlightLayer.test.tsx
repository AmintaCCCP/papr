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
import { useUi } from "../store";
import { useToasts } from "../toast";
import type { AiContextRef, AiEvent, Highlight } from "../types";
import HighlightLayer from "./HighlightLayer";

const h = vi.hoisted(() => ({
  listHighlights: vi.fn<(articleId?: number) => Promise<Highlight[]>>(
    async () => [],
  ),
  updateHighlightNote: vi.fn(async () => {}),
  setHighlightColor: vi.fn(async () => {}),
  deleteHighlight: vi.fn(async () => {}),
  createHighlight: vi.fn(async () => 1),
  getSetting: vi.fn<(k: string) => Promise<string | null>>(async () => null),
  exportHighlightsNotion: vi.fn(async () => ({
    url: "https://notion.so/page-123",
  })),
  exportHighlightsSiyuan: vi.fn(async () => "/Papr/Test - Highlights"),
  aiGlobalChat:
    vi.fn<
      (
        runId: string,
        sessionId: number | null,
        contexts: AiContextRef[],
        history: unknown[],
        question: string,
        onToken: (ev: AiEvent) => void,
      ) => Promise<void>
    >(),
  aiChatAbort: vi.fn<(runId: string) => Promise<void>>(async () => {}),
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
    getSetting: h.getSetting,
    exportHighlightsNotion: h.exportHighlightsNotion,
    exportHighlightsSiyuan: h.exportHighlightsSiyuan,
    aiGlobalChat: h.aiGlobalChat,
    aiChatAbort: h.aiChatAbort,
  };
});

beforeEach(async () => {
  await i18n.changeLanguage("en");
  useToasts.getState().clear();
  useUi.setState({ pendingHighlightScroll: null, highlightsRevision: 0 });
  h.listHighlights.mockReset().mockResolvedValue([]);
  h.updateHighlightNote.mockReset().mockResolvedValue(undefined);
  h.setHighlightColor.mockReset().mockResolvedValue(undefined);
  h.deleteHighlight.mockReset().mockResolvedValue(undefined);
  h.createHighlight.mockReset().mockResolvedValue(1);
  h.getSetting.mockReset().mockResolvedValue(null);
  h.exportHighlightsNotion
    .mockReset()
    .mockResolvedValue({ url: "https://notion.so/page-123" });
  h.exportHighlightsSiyuan
    .mockReset()
    .mockResolvedValue("/Papr/Test - Highlights");
  h.aiGlobalChat
    .mockReset()
    .mockImplementation(async (_r, _s, _c, _h, _q, onToken) => {
      onToken({ type: "delta", data: "Mocked AI answer" });
      onToken({ type: "done" });
    });
  h.aiChatAbort.mockReset().mockResolvedValue(undefined);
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

  it("discards delayed listHighlights response from article A after switching to article B", async () => {
    let resolveA!: (rows: Highlight[]) => void;
    const promiseA = new Promise<Highlight[]>((resolve) => {
      resolveA = resolve;
    });
    const hlA: Highlight = {
      id: 11,
      articleId: 1,
      quote: "alpha",
      prefix: "",
      suffix: "",
      textOffset: 0,
      color: "yellow",
      note: "",
      createdAt: "2026-12-19T00:00:00Z",
    };
    const hlB: Highlight = {
      id: 22,
      articleId: 2,
      quote: "beta",
      prefix: "",
      suffix: "",
      textOffset: 0,
      color: "blue",
      note: "",
      createdAt: "2026-12-19T00:00:00Z",
    };

    h.listHighlights.mockImplementation((articleId?: number) => {
      if (articleId === 1) return promiseA;
      return Promise.resolve([hlB]);
    });

    const bodyRef = createRef<HTMLDivElement>();
    const htmlA = "<p>alpha beta</p>";
    const htmlB = "<p>alpha beta</p>";
    const { container, rerender } = render(
      <>
        <div
          ref={bodyRef}
          className="reader-body"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: test fixture
          dangerouslySetInnerHTML={{ __html: htmlA }}
        />
        <HighlightLayer articleId={1} bodyRef={bodyRef} bodyVersion={htmlA} />
      </>,
    );

    rerender(
      <>
        <div
          ref={bodyRef}
          className="reader-body"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: test fixture
          dangerouslySetInnerHTML={{ __html: htmlB }}
        />
        <HighlightLayer articleId={2} bodyRef={bodyRef} bodyVersion={htmlB} />
      </>,
    );

    await waitFor(() => {
      expect(container.querySelector('mark[data-hl="22"]')).toBeTruthy();
    });

    // Now article A's slow request resolves — it must NOT overwrite article B's mark.
    await act(async () => {
      resolveA([hlA]);
      await promiseA;
    });

    expect(container.querySelector('mark[data-hl="22"]')).toBeTruthy();
    expect(container.querySelector('mark[data-hl="11"]')).toBeNull();
  });

  it("reports active listHighlights errors via reportError instead of silently clearing to empty", async () => {
    const hl: Highlight = {
      id: 31,
      articleId: 1,
      quote: "world",
      prefix: "Hello ",
      suffix: " today.",
      textOffset: 6,
      color: "green",
      note: "",
      createdAt: "2026-12-19T00:00:00Z",
    };
    h.listHighlights
      .mockResolvedValueOnce([hl])
      .mockRejectedValueOnce(new Error("database busy"));

    const bodyRef = createRef<HTMLDivElement>();
    const html = "<p>Hello world today.</p>";
    const { container } = render(
      <>
        <div
          ref={bodyRef}
          className="reader-body"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: test fixture
          dangerouslySetInnerHTML={{ __html: html }}
        />
        <HighlightLayer articleId={1} bodyRef={bodyRef} bodyVersion={html} />
      </>,
    );

    await waitFor(() => {
      expect(container.querySelector('mark[data-hl="31"]')).toBeTruthy();
    });

    await act(async () => {
      useUi.getState().bumpHighlights();
    });

    await waitFor(() => {
      const errorToast = useToasts
        .getState()
        .toasts.find((item) => item.tone === "error");
      expect(errorToast?.text).toContain("database busy");
    });

    // Existing highlight remains visible instead of being silently cleared.
    expect(container.querySelector('mark[data-hl="31"]')).toBeTruthy();
  });

  it("does not inject article A's highlight into article B when Undo is clicked after switching articles", async () => {
    const hlA: Highlight = {
      id: 41,
      articleId: 1,
      quote: "shared word",
      prefix: "Start ",
      suffix: " end.",
      textOffset: 6,
      color: "yellow",
      note: "",
      createdAt: "2026-12-19T00:00:00Z",
    };
    const hlB: Highlight = {
      id: 42,
      articleId: 2,
      quote: "other",
      prefix: "Start shared word ",
      suffix: " end.",
      textOffset: 18,
      color: "purple",
      note: "",
      createdAt: "2026-12-19T00:00:00Z",
    };

    h.listHighlights.mockImplementation(async (articleId?: number) =>
      articleId === 1 ? [hlA] : [hlB],
    );

    const bodyRef = createRef<HTMLDivElement>();
    const html = "<p>Start shared word other end.</p>";
    const { container, rerender } = render(
      <>
        <div
          ref={bodyRef}
          className="reader-body"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: test fixture
          dangerouslySetInnerHTML={{ __html: html }}
        />
        <HighlightLayer articleId={1} bodyRef={bodyRef} bodyVersion={html} />
      </>,
    );

    const markA = await waitFor(() => {
      const m = container.querySelector<HTMLElement>('mark[data-hl="41"]');
      if (!m) throw new Error("markA not found");
      return m;
    });

    await act(async () => {
      fireEvent.click(markA);
    });

    const delBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        ".hl-popover-actions .s-btn.danger",
      );
      if (!btn) throw new Error("delete button not found");
      return btn;
    });

    await act(async () => {
      fireEvent.click(delBtn);
    });

    const undoToast = useToasts
      .getState()
      .toasts.find((item) => item.priority === "undo");
    expect(undoToast?.action).toBeTruthy();

    // Switch to article B before clicking Undo.
    rerender(
      <>
        <div
          ref={bodyRef}
          className="reader-body"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: test fixture
          dangerouslySetInnerHTML={{ __html: html }}
        />
        <HighlightLayer articleId={2} bodyRef={bodyRef} bodyVersion={html} />
      </>,
    );

    await waitFor(() => {
      expect(container.querySelector('mark[data-hl="42"]')).toBeTruthy();
    });

    await act(async () => {
      undoToast?.action?.run();
    });

    // Article B must keep only its own highlight and never render article A's highlight.
    expect(container.querySelector('mark[data-hl="42"]')).toBeTruthy();
    expect(container.querySelector('mark[data-hl="41"]')).toBeNull();
    expect(h.deleteHighlight).not.toHaveBeenCalled();
  });

  it("consumes pendingHighlightScroll and calls onToast when target highlight is unreachable", async () => {
    const missing: Highlight = {
      id: 51,
      articleId: 1,
      quote: "no longer present",
      prefix: "",
      suffix: "",
      textOffset: 0,
      color: "yellow",
      note: "",
      createdAt: "2026-12-19T00:00:00Z",
    };
    h.listHighlights.mockResolvedValue([missing]);
    useUi.getState().openHighlight(1, 51);

    const onToast = vi.fn();
    const bodyRef = createRef<HTMLDivElement>();
    const html = "<p>Completely different article body.</p>";
    render(
      <>
        <div
          ref={bodyRef}
          className="reader-body"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: test fixture
          dangerouslySetInnerHTML={{ __html: html }}
        />
        <HighlightLayer
          articleId={1}
          bodyRef={bodyRef}
          bodyVersion={html}
          onToast={onToast}
        />
      </>,
    );

    await waitFor(() => {
      expect(onToast).toHaveBeenCalledWith(i18n.t("highlights.jumpNotFound"));
    });
    expect(useUi.getState().pendingHighlightScroll).toBeNull();
  });

  it("rebinds selection, mark click, and MutationObserver when Show Notes mounts after starting unmounted", async () => {
    const html = "<p>Show notes link and summary sentence.</p>";
    const saved: Highlight = {
      id: 61,
      articleId: 1,
      quote: "summary",
      prefix: "Show notes link and ",
      suffix: " sentence.",
      textOffset: 20,
      color: "yellow",
      note: "Show notes note",
      createdAt: "2026-12-20T00:00:00Z",
    };
    h.listHighlights.mockResolvedValue([saved]);

    const bodyRef = createRef<HTMLDivElement>();
    // Initially unmounted (simulating opening a podcast episode on Transcript)
    const { container, rerender } = render(
      <HighlightLayer
        articleId={1}
        bodyRef={bodyRef}
        bodyVersion={html}
        bodyMountVersion={0}
      />,
    );

    await waitFor(() => {
      expect(h.listHighlights).toHaveBeenCalledWith(1);
    });
    expect(container.querySelector("mark[data-hl]")).toBeNull();

    // Switch to Show Notes: body container mounts and bodyMountVersion increments
    rerender(
      <>
        <div
          ref={bodyRef}
          className="article-body"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: test fixture
          dangerouslySetInnerHTML={{ __html: html }}
        />
        <HighlightLayer
          articleId={1}
          bodyRef={bodyRef}
          bodyVersion={html}
          bodyMountVersion={1}
        />
      </>,
    );

    const mark = await waitFor(() => {
      const m = container.querySelector<HTMLElement>('mark[data-hl="61"]');
      if (!m) throw new Error("mark not rendered after mount");
      return m;
    });

    // Clicking the mark opens the edit popover
    await act(async () => {
      fireEvent.click(mark);
    });
    await waitFor(() => {
      expect(container.querySelector(".hl-popover")).toBeTruthy();
    });

    // Selecting text in Show Notes opens .hl-toolbar
    const bodyEl = bodyRef.current;
    const textNode = bodyEl?.querySelector("p")?.firstChild;
    if (!bodyEl || !textNode) throw new Error("missing text node");
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 10);
    range.getBoundingClientRect = () =>
      ({
        left: 100,
        top: 120,
        width: 80,
        height: 16,
        right: 180,
        bottom: 136,
        x: 100,
        y: 120,
        toJSON: () => ({}),
      }) as DOMRect;
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);

    await act(async () => {
      fireEvent.mouseUp(bodyEl);
      await new Promise((r) => window.setTimeout(r, 10));
    });

    await waitFor(() => {
      expect(container.querySelector(".hl-toolbar")).toBeTruthy();
    });

    // Leaving Show Notes unmounts the container and dismisses .hl-toolbar and .hl-popover
    rerender(
      <HighlightLayer
        articleId={1}
        bodyRef={bodyRef}
        bodyVersion={html}
        bodyMountVersion={2}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector(".hl-toolbar")).toBeNull();
      expect(container.querySelector(".hl-popover")).toBeNull();
    });

    // Returning to Show Notes re-applies existing <mark> highlights cleanly
    rerender(
      <>
        <div
          ref={bodyRef}
          className="article-body"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: test fixture
          dangerouslySetInnerHTML={{ __html: html }}
        />
        <HighlightLayer
          articleId={1}
          bodyRef={bodyRef}
          bodyVersion={html}
          bodyMountVersion={3}
        />
      </>,
    );

    await waitFor(() => {
      expect(container.querySelector('mark[data-hl="61"]')).toBeTruthy();
    });
    window.getSelection()?.removeAllRanges();
  });

  it("shows disabled Notion and SiYuan menu items with tooltips when unconfigured and exports when configured", async () => {
    const html = "<p>Hello world today.</p>";
    const single: Highlight = {
      id: 9,
      articleId: 1,
      quote: "world",
      prefix: "Hello ",
      suffix: " today.",
      textOffset: 6,
      color: "yellow",
      note: "Takeaway",
      createdAt: "2026-12-22T00:00:00Z",
    };

    const { container } = renderLayer([single], html);
    const trigger = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        ".hl-export-wrap > button",
      );
      expect(btn).toBeTruthy();
      return btn!;
    });

    // Unconfigured: both items disabled with guidance tooltips.
    fireEvent.click(trigger);
    await waitFor(() => {
      const items = container.querySelectorAll<HTMLButtonElement>(
        ".hl-export-menu .ctx-item",
      );
      expect(items).toHaveLength(5);
      expect(items[3].disabled).toBe(true);
      expect(items[3].title).toContain("Notion");
      expect(items[4].disabled).toBe(true);
      expect(items[4].title).toContain("SiYuan");
    });

    // Close menu, configure both Notion and SiYuan, then reopen and export.
    fireEvent.click(trigger);
    h.getSetting.mockResolvedValue(
      JSON.stringify({
        builtins: {
          notion: {
            enabled: true,
            token: "ntn_tok",
            databaseId: "db-42",
            fieldMapping: { title: "Name" },
          },
          siyuan: {
            enabled: true,
            endpoint: "http://127.0.0.1:6806",
            token: "sy_tok",
            notebookId: "nb-1",
            folderPath: "/Papr",
          },
        },
      }),
    );

    fireEvent.click(trigger);
    await waitFor(() => {
      const items = container.querySelectorAll<HTMLButtonElement>(
        ".hl-export-menu .ctx-item",
      );
      expect(items[3].disabled).toBe(false);
      expect(items[4].disabled).toBe(false);
    });

    fireEvent.click(
      container.querySelectorAll<HTMLButtonElement>(
        ".hl-export-menu .ctx-item",
      )[3],
    );
    await waitFor(() =>
      expect(h.exportHighlightsNotion).toHaveBeenCalledWith(
        expect.objectContaining({
          token: "ntn_tok",
          databaseId: "db-42",
          content: expect.stringContaining("> world"),
        }),
      ),
    );

    fireEvent.click(trigger);
    await waitFor(() => {
      const items = container.querySelectorAll<HTMLButtonElement>(
        ".hl-export-menu .ctx-item",
      );
      expect(items[4].disabled).toBe(false);
    });
    fireEvent.click(
      container.querySelectorAll<HTMLButtonElement>(
        ".hl-export-menu .ctx-item",
      )[4],
    );
    await waitFor(() =>
      expect(h.exportHighlightsSiyuan).toHaveBeenCalledWith(
        expect.objectContaining({
          endpoint: "http://127.0.0.1:6806",
          token: "sy_tok",
          notebookId: "nb-1",
          folderPath: "/Papr",
          content: expect.stringContaining("> world"),
        }),
      ),
    );
  });

  it("opens SelectionLookupPopover from toolbar, creates or appends highlight note, and hands off to AI Chat", async () => {
    const html = "<p>Hello world today.</p>";
    const { container, bodyRef } = renderLayer([], html);

    const selectWorld = async () => {
      const bodyEl = bodyRef.current;
      const textNode = bodyEl?.querySelector("p")?.firstChild;
      if (!bodyEl || !textNode) throw new Error("missing text node");
      const range = document.createRange();
      range.setStart(textNode, 6);
      range.setEnd(textNode, 11);
      range.getBoundingClientRect = () =>
        ({
          left: 120,
          top: 140,
          width: 48,
          height: 16,
          right: 168,
          bottom: 156,
          x: 120,
          y: 140,
          toJSON: () => ({}),
        }) as DOMRect;
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      await act(async () => {
        fireEvent.mouseUp(bodyEl);
        await new Promise((r) => window.setTimeout(r, 10));
      });
    };

    await selectWorld();
    const translateBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        '.hl-toolbar button[aria-label="Translate"]',
      );
      expect(btn).toBeTruthy();
      return btn!;
    });
    expect(
      container.querySelector(
        '.hl-toolbar button[aria-label="Explain in context"]',
      ),
    ).toBeTruthy();

    fireEvent.click(translateBtn);
    await waitFor(() => {
      expect(container.querySelector(".sel-lookup-result")?.textContent).toBe(
        "Mocked AI answer",
      );
    });

    // Save as note creates a new highlight with formatted translation note
    const saveNoteBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".sel-lookup-action-btn"),
    ).find((b) => b.textContent?.includes("Save as note"));
    expect(saveNoteBtn).toBeTruthy();
    fireEvent.click(saveNoteBtn!);
    await waitFor(() => {
      expect(h.createHighlight).toHaveBeenCalledWith(
        expect.objectContaining({
          articleId: 1,
          quote: "world",
          textOffset: 6,
          note: "[Translation] Mocked AI answer",
        }),
      );
    });

    // Continue in AI Chat opens AI chat with selection and closes popover
    const askSpy = vi.spyOn(useUi.getState(), "askAiAboutSelection");
    const continueBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".sel-lookup-action-btn"),
    ).find((b) => b.textContent?.includes("Continue in AI Chat"));
    expect(continueBtn).toBeTruthy();
    fireEvent.click(continueBtn!);
    expect(askSpy).toHaveBeenCalledWith(1, "Test", "world");
    expect(container.querySelector(".sel-lookup-popover")).toBeNull();
    askSpy.mockRestore();
    window.getSelection()?.removeAllRanges();
  });

  it("appends lookup note to an existing matching highlight and dismisses popover on article change", async () => {
    const html = "<p>Hello world today.</p>";
    const existing: Highlight = {
      id: 77,
      articleId: 1,
      quote: "world",
      prefix: "Hello ",
      suffix: " today.",
      textOffset: 6,
      color: "yellow",
      note: "Existing note",
      createdAt: "2026-12-22T00:00:00Z",
    };
    let resolveHighlights!: (rows: Highlight[]) => void;
    h.listHighlights.mockImplementationOnce(
      () =>
        new Promise<Highlight[]>((resolve) => {
          resolveHighlights = resolve;
        }),
    );
    const bodyRef = createRef<HTMLDivElement>();
    const { container, rerender } = render(
      <>
        <div
          ref={bodyRef}
          className="reader-body"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: test fixture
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

    const textNode = bodyRef.current?.querySelector("p")?.firstChild;
    if (!bodyRef.current || !textNode) throw new Error("missing text node");
    const range = document.createRange();
    range.setStart(textNode, 6);
    range.setEnd(textNode, 11);
    range.getBoundingClientRect = () =>
      ({
        left: 120,
        top: 140,
        width: 48,
        height: 16,
        right: 168,
        bottom: 156,
        x: 120,
        y: 140,
        toJSON: () => ({}),
      }) as DOMRect;
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    await act(async () => {
      fireEvent.mouseUp(bodyRef.current!);
      await new Promise((r) => window.setTimeout(r, 10));
    });

    const explainBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        '.hl-toolbar button[aria-label="Explain in context"]',
      );
      expect(btn).toBeTruthy();
      return btn!;
    });

    // Resolve existing highlight before saving note so saveLookupAsNote finds it and appends
    await act(async () => {
      resolveHighlights([existing]);
    });
    await waitFor(() => {
      expect(container.querySelector('mark[data-hl="77"]')).toBeTruthy();
    });

    fireEvent.click(explainBtn);
    await waitFor(() => {
      expect(container.querySelector(".sel-lookup-result")?.textContent).toBe(
        "Mocked AI answer",
      );
    });

    const saveNoteBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".sel-lookup-action-btn"),
    ).find((b) => b.textContent?.includes("Save as note"));
    fireEvent.click(saveNoteBtn!);
    await waitFor(() => {
      expect(h.updateHighlightNote).toHaveBeenCalledWith(
        77,
        "Existing note\n\n[Context] Mocked AI answer",
      );
    });
    expect(h.createHighlight).not.toHaveBeenCalled();

    // Switching article dismisses the lookup popover
    rerender(
      <>
        <div
          ref={bodyRef}
          className="reader-body"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: test fixture
          dangerouslySetInnerHTML={{ __html: html }}
        />
        <HighlightLayer
          articleId={2}
          articleTitle="Next"
          bodyRef={bodyRef}
          bodyVersion={html}
        />
      </>,
    );

    await waitFor(() => {
      expect(container.querySelector(".sel-lookup-popover")).toBeNull();
    });
    window.getSelection()?.removeAllRanges();
  });
});
