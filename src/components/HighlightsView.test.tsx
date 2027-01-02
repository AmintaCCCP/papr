// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { useUi } from "../store";
import { useToasts } from "../toast";
import type { HighlightWithArticle } from "../types";
import HighlightsView from "./HighlightsView";

const h = vi.hoisted(() => ({
  listAllHighlights: vi.fn<() => Promise<HighlightWithArticle[]>>(
    async () => [],
  ),
  getSetting: vi.fn<(k: string) => Promise<string | null>>(async () => null),
  updateHighlightNote: vi.fn(async () => {}),
  setHighlightColor: vi.fn(async () => {}),
  deleteHighlight: vi.fn(async () => {}),
  reviewHighlight: vi.fn(async (id: number) => ({
    id,
    articleId: 10,
    quote: "Warm paper surfaces keep focus on the prose.",
    prefix: "",
    suffix: "",
    textOffset: 10,
    color: "yellow",
    note: "Key design principle",
    createdAt: "2026-12-18T10:00:00Z",
    stability: 3.12,
    difficulty: 7.21,
    reps: 1,
    lapses: 0,
    state: "review",
    lastReviewedAt: "2026-12-22T09:00:00Z",
    dueAt: "2099-01-01T00:00:00Z",
    reviewSuspended: false,
  })),
  setHighlightReviewSuspended: vi.fn(async () => {}),
  previewHighlightReview: vi.fn(async () => ({
    againDays: 0,
    hardDays: 1,
    goodDays: 3,
    easyDays: 7,
  })),
  restoreHighlightReview: vi.fn(async (id: number) => ({
    id,
    articleId: 10,
    quote: "Warm paper surfaces keep focus on the prose.",
    prefix: "",
    suffix: "",
    textOffset: 10,
    color: "yellow",
    note: "Key design principle",
    createdAt: "2026-12-18T10:00:00Z",
    stability: null,
    difficulty: null,
    reps: 0,
    lapses: 0,
    state: "new",
    lastReviewedAt: null,
    dueAt: null,
    reviewSuspended: false,
  })),
  exportHighlightsObsidian: vi.fn(async () => "Papr Highlights 2026-12-19.md"),
  exportHighlightsNotion: vi.fn(async () => ({
    url: "https://notion.so/hl-page",
  })),
  exportHighlightsSiyuan: vi.fn(async () => "/Papr/Papr Highlights"),
  exportHighlightsAnkiConnect: vi.fn(async () => ({
    added: 1,
    duplicates: 1,
    total: 2,
  })),
  saveTextFile: vi.fn(async () => true),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    listAllHighlights: h.listAllHighlights,
    getSetting: h.getSetting,
    updateHighlightNote: h.updateHighlightNote,
    setHighlightColor: h.setHighlightColor,
    deleteHighlight: h.deleteHighlight,
    reviewHighlight: h.reviewHighlight,
    previewHighlightReview: h.previewHighlightReview,
    restoreHighlightReview: h.restoreHighlightReview,
    setHighlightReviewSuspended: h.setHighlightReviewSuspended,
    exportHighlightsObsidian: h.exportHighlightsObsidian,
    exportHighlightsNotion: h.exportHighlightsNotion,
    exportHighlightsSiyuan: h.exportHighlightsSiyuan,
    exportHighlightsAnkiConnect: h.exportHighlightsAnkiConnect,
  };
});

vi.mock("../lib/save", () => ({
  saveTextFile: h.saveTextFile,
}));

const SAMPLE_HIGHLIGHTS: HighlightWithArticle[] = [
  {
    id: 1,
    articleId: 10,
    quote: "Warm paper surfaces keep focus on the prose.",
    prefix: "",
    suffix: "",
    textOffset: 10,
    color: "yellow",
    note: "Key design principle",
    createdAt: "2026-12-18T10:00:00Z",
    articleTitle: "Editorial Quiet Design",
    articleUrl: "https://example.com/editorial",
    feedId: 100,
    feedTitle: "Design Notes",
    publishedAt: "2026-12-17T08:00:00Z",
  },
  {
    id: 2,
    articleId: 20,
    quote: "SQLite WAL mode keeps reads non-blocking.",
    prefix: "",
    suffix: "",
    textOffset: 42,
    color: "blue",
    note: "",
    createdAt: "2026-12-19T09:00:00Z",
    articleTitle: "Local-First Storage",
    articleUrl: "https://example.com/sqlite",
    feedId: 200,
    feedTitle: "Systems Weekly",
    publishedAt: "2026-12-18T12:00:00Z",
  },
];

function renderView(onToast = vi.fn()) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const result = render(
    <QueryClientProvider client={qc}>
      <HighlightsView onToast={onToast} />
    </QueryClientProvider>,
  );
  return { ...result, qc, onToast };
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  h.listAllHighlights.mockReset().mockResolvedValue(SAMPLE_HIGHLIGHTS);
  h.getSetting.mockReset().mockResolvedValue(null);
  h.updateHighlightNote.mockReset().mockResolvedValue(undefined);
  h.setHighlightColor.mockReset().mockResolvedValue(undefined);
  h.deleteHighlight.mockReset().mockResolvedValue(undefined);
  h.reviewHighlight.mockClear();
  h.setHighlightReviewSuspended.mockReset().mockResolvedValue(undefined);
  h.exportHighlightsObsidian
    .mockReset()
    .mockResolvedValue("Papr Highlights 2026-12-19.md");
  h.exportHighlightsNotion
    .mockReset()
    .mockResolvedValue({ url: "https://notion.so/hl-page" });
  h.exportHighlightsSiyuan
    .mockReset()
    .mockResolvedValue("/Papr/Papr Highlights");
  h.exportHighlightsAnkiConnect.mockReset().mockResolvedValue({
    added: 1,
    duplicates: 1,
    total: 2,
  });
  h.saveTextFile.mockReset().mockResolvedValue(true);
  useUi.setState({
    highlightsOpen: true,
    selectedArticleId: null,
    pendingHighlightScroll: null,
    highlightsRevision: 0,
    pendingDeletedHighlightIds: [],
    prefs: { ...useUi.getState().prefs, characterShortcutsMode: "single" },
  });
});

afterEach(() => {
  cleanup();
});

describe("HighlightsView", () => {
  it("renders highlights and filters instantly by search, color, feed, and notes-only", async () => {
    renderView();
    await waitFor(() =>
      expect(
        screen.getByText("Warm paper surfaces keep focus on the prose."),
      ).toBeTruthy(),
    );
    expect(
      screen.getByText("SQLite WAL mode keeps reads non-blocking."),
    ).toBeTruthy();

    // Filter by keyword
    const search = screen.getByPlaceholderText(
      "Filter highlights, notes, articles…",
    );
    fireEvent.change(search, { target: { value: "SQLite" } });
    expect(
      screen.queryByText("Warm paper surfaces keep focus on the prose."),
    ).toBeNull();
    expect(
      screen.getByText("SQLite WAL mode keeps reads non-blocking."),
    ).toBeTruthy();
    expect(screen.getByText("Export (1)")).toBeTruthy();

    // Clear and filter by notes-only
    fireEvent.change(search, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "With notes" }));
    expect(
      screen.getByText("Warm paper surfaces keep focus on the prose."),
    ).toBeTruthy();
    expect(
      screen.queryByText("SQLite WAL mode keeps reads non-blocking."),
    ).toBeNull();
  });

  it("opens the source article and sets pendingHighlightScroll when clicking a highlight", async () => {
    renderView();
    await waitFor(() =>
      expect(
        screen.getByText("Warm paper surfaces keep focus on the prose."),
      ).toBeTruthy(),
    );
    fireEvent.click(
      screen.getByText("Warm paper surfaces keep focus on the prose."),
    );
    const st = useUi.getState();
    expect(st.selectedArticleId).toBe(10);
    expect(st.pendingHighlightScroll?.articleId).toBe(10);
    expect(st.pendingHighlightScroll?.highlightId).toBe(1);
    expect(st.highlightsOpen).toBe(true);
  });

  it("supports inline note editing and color switching", async () => {
    renderView();
    await waitFor(() =>
      expect(screen.getByText("Key design principle")).toBeTruthy(),
    );

    // Inline note edit
    fireEvent.click(screen.getByText("Key design principle"));
    const textarea = screen.getByPlaceholderText("Add a note…");
    fireEvent.change(textarea, { target: { value: "Updated reflection" } });
    fireEvent.blur(textarea);
    await waitFor(() =>
      expect(h.updateHighlightNote).toHaveBeenCalledWith(
        1,
        "Updated reflection",
      ),
    );

    // Inline color switch on first item
    const firstItem = document.querySelector('[data-hl-id="1"]');
    expect(firstItem).toBeTruthy();
    const greenSwatch = firstItem?.querySelector(
      'button[aria-label="Green"]',
    ) as HTMLButtonElement;
    fireEvent.click(greenSwatch);
    await waitFor(() =>
      expect(h.setHighlightColor).toHaveBeenCalledWith(1, "green"),
    );
  });

  it("exports filtered highlights to clipboard, .md file, and Obsidian vault", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    h.getSetting.mockResolvedValue(
      JSON.stringify({
        builtins: { obsidian: { enabled: true, vaultPath: "/vault/notes" } },
      }),
    );

    const onToast = vi.fn();
    renderView(onToast);
    await waitFor(() => expect(screen.getByText("Export (2)")).toBeTruthy());

    // Copy Markdown
    fireEvent.click(screen.getByRole("button", { name: "Export (2)" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Markdown" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copiedMd = (writeText.mock.calls[0] as unknown[])[0] as string;
    expect(copiedMd).toContain("Warm paper surfaces keep focus on the prose.");
    expect(copiedMd).toContain("Key design principle");
    expect(copiedMd).toContain("https://example.com/editorial");

    // Save as .md file
    fireEvent.click(screen.getByRole("button", { name: "Export (2)" }));
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Save as .md file…" }),
    );
    await waitFor(() => expect(h.saveTextFile).toHaveBeenCalledTimes(1));

    // Export to Obsidian vault
    fireEvent.click(screen.getByRole("button", { name: "Export (2)" }));
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Send to Obsidian vault" }),
    );
    await waitFor(() =>
      expect(h.exportHighlightsObsidian).toHaveBeenCalledWith(
        "/vault/notes",
        expect.stringMatching(/\.md$/),
        expect.stringContaining("Papr Highlights"),
      ),
    );
  });

  it("exports highlights to Notion and SiYuan when configured and disables them when unconfigured", async () => {
    const onToast = vi.fn();
    renderView(onToast);
    await waitFor(() => expect(screen.getByText("Export (2)")).toBeTruthy());

    // Unconfigured state
    fireEvent.click(screen.getByRole("button", { name: "Export (2)" }));
    const notionDisabled = screen.getByRole("menuitem", {
      name: "Send to Notion",
    }) as HTMLButtonElement;
    const siyuanDisabled = screen.getByRole("menuitem", {
      name: "Send to SiYuan",
    }) as HTMLButtonElement;
    expect(notionDisabled.disabled).toBe(true);
    expect(notionDisabled.title).toContain("Notion");
    expect(siyuanDisabled.disabled).toBe(true);
    expect(siyuanDisabled.title).toContain("SiYuan");

    cleanup();

    // Configured state
    h.getSetting.mockResolvedValue(
      JSON.stringify({
        builtins: {
          notion: { enabled: true, token: "ntn_1", databaseId: "db_1" },
          siyuan: {
            enabled: true,
            endpoint: "http://127.0.0.1:6806",
            token: "sy_1",
            notebookId: "nb_1",
            folderPath: "/Highlights",
          },
        },
      }),
    );
    renderView(onToast);
    await waitFor(() => expect(screen.getByText("Export (2)")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Export (2)" }));
    const notionBtn = screen.getByRole("menuitem", {
      name: "Send to Notion",
    }) as HTMLButtonElement;
    await waitFor(() => expect(notionBtn.disabled).toBe(false));
    fireEvent.click(notionBtn);
    await waitFor(() =>
      expect(h.exportHighlightsNotion).toHaveBeenCalledWith(
        expect.objectContaining({
          token: "ntn_1",
          databaseId: "db_1",
          content: expect.stringContaining(
            "Warm paper surfaces keep focus on the prose.",
          ),
        }),
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "Export (2)" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Send to SiYuan" }));
    await waitFor(() =>
      expect(h.exportHighlightsSiyuan).toHaveBeenCalledWith(
        expect.objectContaining({
          endpoint: "http://127.0.0.1:6806",
          token: "sy_1",
          notebookId: "nb_1",
          folderPath: "/Highlights",
          content: expect.stringContaining(
            "SQLite WAL mode keeps reads non-blocking.",
          ),
        }),
      ),
    );
  });

  it("shows Random Walk card with shuffle and supports Review mode with Space reveal, 1-4 rating, and Suspend", async () => {
    const onToast = vi.fn();
    renderView(onToast);
    await waitFor(() => expect(screen.getByText("Random Walk")).toBeTruthy());

    // Random Walk picks a non-first highlight initially so it does not duplicate
    // the top Recent card; Shuffle rotates and Back returns to the previous card.
    const walkCard = document.querySelector(".hl-walk-card");
    expect(walkCard?.textContent).toContain(
      "SQLite WAL mode keeps reads non-blocking.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Shuffle" }));
    expect(walkCard?.textContent).toContain(
      "Warm paper surfaces keep focus on the prose.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(walkCard?.textContent).toContain(
      "SQLite WAL mode keeps reads non-blocking.",
    );

    // Switch to Review tab (due count badge shows 2)
    const reviewTab = screen.getByRole("button", { name: /Review/ });
    expect(reviewTab.textContent).toContain("2");
    fireEvent.click(reviewTab);
    reviewTab.focus();

    // Note is hidden before reveal
    expect(screen.queryByText("Key design principle")).toBeNull();

    // Press Space to reveal answer
    fireEvent.keyDown(window, { key: " ", code: "Space" });
    await waitFor(() =>
      expect(screen.getByText("Key design principle")).toBeTruthy(),
    );

    // Press 3 (Good) to rate and advance the queue
    fireEvent.keyDown(window, { key: "3" });
    await waitFor(() =>
      expect(h.reviewHighlight).toHaveBeenCalledWith(1, "good"),
    );

    // Second card is now shown (with cloze recall active by default); suspend it
    await waitFor(() =>
      expect(screen.getByText("Local-First Storage")).toBeTruthy(),
    );
    expect(document.querySelector(".hl-review-quote")?.textContent).toContain(
      "SQLite",
    );
    fireEvent.click(screen.getByRole("button", { name: "Suspend" }));
    await waitFor(() =>
      expect(h.setHighlightReviewSuspended).toHaveBeenCalledWith(2, true),
    );
    await waitFor(() => expect(screen.getByText("All caught up")).toBeTruthy());
  });

  it("exports highlights to AnkiConnect and reports added and duplicate counts", async () => {
    h.getSetting.mockResolvedValue(
      JSON.stringify({
        builtins: {
          ankiconnect: {
            enabled: true,
            endpoint: "http://127.0.0.1:8765",
            deckName: "Reading",
            noteType: "Basic",
          },
        },
      }),
    );

    const onToast = vi.fn();
    renderView(onToast);
    await waitFor(() => expect(screen.getByText("Export (2)")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Export (2)" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Export to Anki" }));

    await waitFor(() =>
      expect(h.exportHighlightsAnkiConnect).toHaveBeenCalledWith(
        expect.objectContaining({
          endpoint: "http://127.0.0.1:8765",
          deckName: "Reading",
          noteType: "Basic",
          highlights: expect.arrayContaining([
            expect.objectContaining({ id: 1 }),
            expect.objectContaining({ id: 2 }),
          ]),
        }),
      ),
    );
    expect(onToast).toHaveBeenCalledWith(
      "Exported 1 cards to Anki (1 duplicate skipped)",
    );
  });

  it("hides search/filters in review mode, guards Space/1-4 behind overlays, shows FSRS intervals, and supports undo", async () => {
    useToasts.getState().clear();
    const onToast = vi.fn();
    const { container } = renderView(onToast);
    await waitFor(() => expect(screen.getByText("Random Walk")).toBeTruthy());

    // Switch to Review mode: search/filter controls are hidden
    const reviewTab = screen.getByRole("button", { name: /Review/ });
    fireEvent.click(reviewTab);
    reviewTab.focus();
    expect(container.querySelector(".hl-lib-search")).toBeNull();
    expect(container.querySelector(".hl-lib-filters")).toBeNull();

    // When an overlay is open, Space does NOT reveal the answer
    const overlay = document.createElement("div");
    overlay.setAttribute("data-papr-overlay", "command-palette");
    document.body.appendChild(overlay);
    try {
      fireEvent.keyDown(window, { key: " ", code: "Space" });
      expect(screen.queryByText("Key design principle")).toBeNull();
    } finally {
      overlay.remove();
    }

    // Without overlay, Space reveals answer and shows FSRS preview intervals
    fireEvent.keyDown(window, { key: " ", code: "Space" });
    await waitFor(() =>
      expect(screen.getByText("Key design principle")).toBeTruthy(),
    );
    await waitFor(() =>
      expect(h.previewHighlightReview).toHaveBeenCalledWith(1),
    );
    expect(screen.getByText("3d")).toBeTruthy();

    // Rating pushes an Undo toast that invokes restoreHighlightReview
    fireEvent.keyDown(window, { key: "3" });
    await waitFor(() =>
      expect(h.reviewHighlight).toHaveBeenCalledWith(1, "good"),
    );
    const undoToast = useToasts.getState().toasts.at(-1);
    expect(undoToast?.action?.label).toBe("Undo");
    undoToast?.action?.run();
    await waitFor(() =>
      expect(h.restoreHighlightReview).toHaveBeenCalledWith(
        1,
        expect.objectContaining({
          stability: null,
          difficulty: null,
          reps: null,
        }),
      ),
    );
    useToasts.getState().clear();
  });

  it("requires focus inside the review pane for Space and 1-4 shortcuts", async () => {
    const { container } = renderView();
    await waitFor(() => expect(screen.getByText("Random Walk")).toBeTruthy());

    const reviewTab = screen.getByRole("button", { name: /Review/ });
    fireEvent.click(reviewTab);
    expect(document.activeElement).toBe(
      container.querySelector(".highlights-pane"),
    );

    // Body focus is not enough: the review pane must own focus.
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(window, { key: " ", code: "Space" });
    expect(screen.queryByText("Key design principle")).toBeNull();

    reviewTab.focus();
    fireEvent.keyDown(window, { key: " ", code: "Space" });
    await waitFor(() =>
      expect(screen.getByText("Key design principle")).toBeTruthy(),
    );

    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(window, { key: "3" });
    expect(h.reviewHighlight).not.toHaveBeenCalled();

    reviewTab.focus();
    fireEvent.keyDown(window, { key: "3" });
    await waitFor(() =>
      expect(h.reviewHighlight).toHaveBeenCalledWith(1, "good"),
    );
  });

  it("disables 1-4 rating shortcuts and keycap hints outside single WCAG mode while keeping button ratings", async () => {
    const { container } = renderView();
    await waitFor(() => expect(screen.getByText("Random Walk")).toBeTruthy());

    const reviewTab = screen.getByRole("button", { name: /Review/ });
    fireEvent.click(reviewTab);
    reviewTab.focus();

    fireEvent.keyDown(window, { key: " ", code: "Space" });
    await waitFor(() =>
      expect(screen.getByText("Key design principle")).toBeTruthy(),
    );
    expect(container.querySelectorAll(".hl-review-kbd")).toHaveLength(4);

    act(() => useUi.getState().setPref({ characterShortcutsMode: "off" }));
    expect(container.querySelectorAll(".hl-review-kbd")).toHaveLength(0);
    fireEvent.keyDown(window, { key: "3" });
    fireEvent.keyDown(window, { key: "3", altKey: true });
    expect(h.reviewHighlight).not.toHaveBeenCalled();

    act(() => useUi.getState().setPref({ characterShortcutsMode: "alt" }));
    expect(container.querySelectorAll(".hl-review-kbd")).toHaveLength(0);
    fireEvent.keyDown(window, { key: "3" });
    fireEvent.keyDown(window, { key: "3", altKey: true });
    expect(h.reviewHighlight).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /Good/ }));
    await waitFor(() =>
      expect(h.reviewHighlight).toHaveBeenCalledWith(1, "good"),
    );
  });

  it("preserves note editor and draft on save failure in both list and review modes and prevents duplicate submits", async () => {
    useToasts.getState().clear();
    h.updateHighlightNote.mockReset();

    const { container } = renderView();
    await waitFor(() => expect(screen.getByText("Random Walk")).toBeTruthy());

    // 1. List mode: start editing note on first highlight
    const editButtons = screen.getAllByRole("button", { name: /Edit note/i });
    fireEvent.click(editButtons[0]);
    const listTextarea = container.querySelector(
      ".hl-note-input",
    ) as HTMLTextAreaElement;
    expect(listTextarea).toBeTruthy();

    fireEvent.change(listTextarea, { target: { value: "Unsaved draft" } });

    let rejectListSave!: (err: Error) => void;
    h.updateHighlightNote.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectListSave = reject;
        }),
    );

    // Cmd+Enter followed immediately by blur must only call API once.
    fireEvent.keyDown(listTextarea, { key: "Enter", metaKey: true });
    fireEvent.blur(listTextarea);
    expect(h.updateHighlightNote).toHaveBeenCalledTimes(1);

    rejectListSave(new Error("disk full"));

    await waitFor(() => {
      expect(
        useToasts
          .getState()
          .toasts.some((toastItem) => toastItem.tone === "error"),
      ).toBe(true);
    });

    // Editor remains open with the user's draft intact.
    const stillOpenList = container.querySelector(
      ".hl-note-input",
    ) as HTMLTextAreaElement;
    expect(stillOpenList).toBeTruthy();
    expect(stillOpenList.value).toBe("Unsaved draft");

    // Subsequent retry succeeds and closes editor.
    h.updateHighlightNote.mockResolvedValueOnce(undefined);
    fireEvent.keyDown(stillOpenList, { key: "Enter", ctrlKey: true });
    await waitFor(() => {
      expect(container.querySelector(".hl-note-input")).toBeNull();
    });

    // 2. Review mode: reveal card, edit note, fail save -> stays open with draft
    useToasts.getState().clear();
    fireEvent.click(screen.getByRole("button", { name: /Review/ }));
    fireEvent.click(screen.getByRole("button", { name: /Show answer/i }));
    const reviewNoteBtn = container.querySelector(
      ".hl-review-note-btn",
    ) as HTMLButtonElement;
    fireEvent.click(reviewNoteBtn);

    const reviewTextarea = container.querySelector(
      ".hl-note-input",
    ) as HTMLTextAreaElement;
    fireEvent.change(reviewTextarea, { target: { value: "Review draft" } });

    h.updateHighlightNote.mockRejectedValueOnce(new Error("network failed"));
    fireEvent.blur(reviewTextarea);

    await waitFor(() => {
      expect(
        useToasts
          .getState()
          .toasts.some((toastItem) => toastItem.tone === "error"),
      ).toBe(true);
    });
    const stillOpenReview = container.querySelector(
      ".hl-note-input",
    ) as HTMLTextAreaElement;
    expect(stillOpenReview).toBeTruthy();
    expect(stillOpenReview.value).toBe("Review draft");

    h.updateHighlightNote.mockResolvedValueOnce(undefined);
    fireEvent.keyDown(stillOpenReview, { key: "Enter", metaKey: true });
    await waitFor(() => {
      expect(container.querySelector(".hl-note-input")).toBeNull();
    });
    useToasts.getState().clear();
  });

  it("keeps text typed during a pending note save open and lets it be saved next", async () => {
    const { container } = renderView();
    await waitFor(() =>
      expect(screen.getByText("Key design principle")).toBeTruthy(),
    );

    fireEvent.click(screen.getByText("Key design principle"));
    let textarea = container.querySelector(
      ".hl-note-input",
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "First pass" } });

    let resolveSave!: () => void;
    h.updateHighlightNote.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve;
        }),
    );
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    await waitFor(() =>
      expect(h.updateHighlightNote).toHaveBeenCalledWith(1, "First pass"),
    );

    // Saving state is visible and blocks a duplicate submit.
    expect(textarea.readOnly).toBe(true);
    expect(textarea.getAttribute("aria-busy")).toBe("true");
    expect(screen.getByText("Saving…")).toBeTruthy();
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    expect(h.updateHighlightNote).toHaveBeenCalledTimes(1);

    // Keystrokes that land before the save resolves must survive it.
    fireEvent.change(textarea, {
      target: { value: "First pass plus more" },
    });
    resolveSave();

    await waitFor(() => {
      textarea = container.querySelector(
        ".hl-note-input",
      ) as HTMLTextAreaElement;
      expect(textarea).toBeTruthy();
      expect(textarea.value).toBe("First pass plus more");
      expect(textarea.readOnly).toBe(false);
    });
    expect(
      screen.getByText("Click outside or press ⌘/Ctrl+Enter to save"),
    ).toBeTruthy();

    // The newer draft can still be submitted and closes the editor.
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    await waitFor(() =>
      expect(h.updateHighlightNote).toHaveBeenLastCalledWith(
        1,
        "First pass plus more",
      ),
    );
    await waitFor(() =>
      expect(container.querySelector(".hl-note-input")).toBeNull(),
    );
  });

  it("does not close or block another highlight's editor when a pending save resolves", async () => {
    h.listAllHighlights.mockResolvedValue(
      SAMPLE_HIGHLIGHTS.map((item) =>
        item.id === 2 ? { ...item, note: "Second note" } : item,
      ),
    );
    const { container } = renderView();
    await waitFor(() =>
      expect(screen.getByText("Key design principle")).toBeTruthy(),
    );

    fireEvent.click(screen.getByText("Key design principle"));
    const firstTextarea = container.querySelector(
      ".hl-note-input",
    ) as HTMLTextAreaElement;
    fireEvent.change(firstTextarea, { target: { value: "First draft" } });

    let resolveFirst!: () => void;
    let firstSave!: Promise<void>;
    h.updateHighlightNote.mockImplementationOnce(() => {
      firstSave = new Promise<void>((resolve) => {
        resolveFirst = resolve;
      });
      return firstSave;
    });
    fireEvent.keyDown(firstTextarea, { key: "Enter", metaKey: true });
    await waitFor(() =>
      expect(h.updateHighlightNote).toHaveBeenCalledWith(1, "First draft"),
    );

    // Open and save another highlight while the first request is still pending.
    fireEvent.click(screen.getByText("Second note"));
    const secondTextarea = container.querySelector(
      ".hl-note-input",
    ) as HTMLTextAreaElement;
    expect(secondTextarea.value).toBe("Second note");
    fireEvent.change(secondTextarea, { target: { value: "Second draft" } });

    let resolveSecond!: () => void;
    let secondSave!: Promise<void>;
    h.updateHighlightNote.mockImplementationOnce(() => {
      secondSave = new Promise<void>((resolve) => {
        resolveSecond = resolve;
      });
      return secondSave;
    });
    fireEvent.keyDown(secondTextarea, { key: "Enter", metaKey: true });
    await waitFor(() =>
      expect(h.updateHighlightNote).toHaveBeenLastCalledWith(2, "Second draft"),
    );

    // The stale first save resolving must leave the second editor untouched.
    await act(async () => {
      resolveFirst();
      await firstSave;
    });
    expect(h.updateHighlightNote).toHaveBeenCalledTimes(2);
    const stillOpen = container.querySelector(
      ".hl-note-input",
    ) as HTMLTextAreaElement;
    expect(stillOpen).toBeTruthy();
    expect(stillOpen.value).toBe("Second draft");

    await act(async () => {
      resolveSecond();
      await secondSave;
    });
    await waitFor(() =>
      expect(container.querySelector(".hl-note-input")).toBeNull(),
    );
  });

  it("refuses to reopen a highlight while its save is pending and uses the saved note afterwards", async () => {
    const { container } = renderView();
    await waitFor(() =>
      expect(screen.getByText("Key design principle")).toBeTruthy(),
    );

    fireEvent.click(screen.getByText("Key design principle"));
    const textarea = container.querySelector(
      ".hl-note-input",
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Fresh save" } });

    let resolveSave!: () => void;
    h.updateHighlightNote.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve;
        }),
    );
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    await waitFor(() =>
      expect(h.updateHighlightNote).toHaveBeenCalledWith(1, "Fresh save"),
    );

    // Close the editor, then try to reopen the same highlight mid-save.
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(container.querySelector(".hl-note-input")).toBeNull();
    fireEvent.click(screen.getByText("Key design principle"));
    expect(container.querySelector(".hl-note-input")).toBeNull();

    // Once the save lands, the editor opens with the freshly saved note.
    h.listAllHighlights.mockResolvedValue(
      SAMPLE_HIGHLIGHTS.map((item) =>
        item.id === 1 ? { ...item, note: "Fresh save" } : item,
      ),
    );
    resolveSave();
    await waitFor(() => expect(screen.getByText("Fresh save")).toBeTruthy());
    fireEvent.click(screen.getByText("Fresh save"));
    const reopened = container.querySelector(
      ".hl-note-input",
    ) as HTMLTextAreaElement;
    expect(reopened.value).toBe("Fresh save");

    fireEvent.change(reopened, { target: { value: "Updated again" } });
    h.updateHighlightNote.mockResolvedValueOnce(undefined);
    fireEvent.keyDown(reopened, { key: "Enter", metaKey: true });
    await waitFor(() =>
      expect(h.updateHighlightNote).toHaveBeenLastCalledWith(
        1,
        "Updated again",
      ),
    );
    await waitFor(() =>
      expect(container.querySelector(".hl-note-input")).toBeNull(),
    );
  });

  it("aligns header count and export targets to dueHighlights in review mode and closes open export menu", async () => {
    const dueItem: HighlightWithArticle = {
      ...SAMPLE_HIGHLIGHTS[0],
      id: 1,
      dueAt: null,
      reviewSuspended: false,
    };
    const futureItem: HighlightWithArticle = {
      ...SAMPLE_HIGHLIGHTS[1],
      id: 2,
      dueAt: "2099-01-01T00:00:00Z",
      reviewSuspended: false,
    };
    h.listAllHighlights.mockResolvedValue([dueItem, futureItem]);

    const { container } = renderView();
    await waitFor(() => expect(screen.getByText("Random Walk")).toBeTruthy());

    // Apply a list filter that hides the due item, select the other item, and open export menu.
    const searchInput = screen.getByPlaceholderText(
      /Filter highlights, notes, articles/i,
    );
    fireEvent.change(searchInput, { target: { value: "SQLite" } });
    expect(container.querySelector(".hl-lib-count")?.textContent).toBe("1 / 2");

    const checkboxes = container.querySelectorAll(".hl-lib-check");
    fireEvent.click(checkboxes[0]);

    const exportBtn = container.querySelector(
      ".hl-lib-export-btn",
    ) as HTMLButtonElement;
    fireEvent.click(exportBtn);
    expect(container.querySelector(".hl-export-menu")).toBeTruthy();

    // Switch to Review mode: export menu closes, count and export target align to dueHighlights (1 item: dueItem).
    fireEvent.click(screen.getByRole("button", { name: /Review/ }));
    expect(container.querySelector(".hl-export-menu")).toBeNull();
    expect(container.querySelector(".hl-lib-count")?.textContent).toBe("1");
    expect(exportBtn.disabled).toBe(false);
    expect(exportBtn.textContent).toContain("Export (1)");

    // Exporting saves only the due highlight, not the filtered/selected list item.
    h.saveTextFile.mockClear();
    fireEvent.click(exportBtn);
    fireEvent.click(screen.getByRole("menuitem", { name: /Save as \.md/i }));
    await waitFor(() => {
      expect(h.saveTextFile).toHaveBeenCalledTimes(1);
    });
    const exportedMd = String(
      (h.saveTextFile.mock.calls as unknown[][])[0]?.[0] ?? "",
    );
    expect(exportedMd).toContain(
      "Warm paper surfaces keep focus on the prose.",
    );
    expect(exportedMd).not.toContain("SQLite");
  });

  it("virtualizes large highlight lists in both recent and article modes", async () => {
    const manyHighlights: HighlightWithArticle[] = Array.from(
      { length: 500 },
      (_, idx) => ({
        id: idx + 1,
        articleId: Math.floor(idx / 5) + 1,
        quote: `Virtualized quote number ${idx + 1} with enough prose to measure.`,
        prefix: "",
        suffix: "",
        textOffset: idx * 20,
        color: idx % 2 === 0 ? "yellow" : "blue",
        note: idx % 10 === 0 ? `Note ${idx + 1}` : "",
        createdAt: `2026-12-${String((idx % 28) + 1).padStart(2, "0")}T10:00:00Z`,
        articleTitle: `Article Group ${Math.floor(idx / 5) + 1}`,
        articleUrl: `https://example.com/a/${Math.floor(idx / 5) + 1}`,
        feedId: 100,
        feedTitle: "Bulk Feed",
        publishedAt: "2026-12-01T08:00:00Z",
      }),
    );
    h.listAllHighlights.mockResolvedValue(manyHighlights);

    const { container } = renderView();
    await waitFor(() =>
      expect(container.querySelectorAll(".hl-lib-item").length).toBeGreaterThan(
        0,
      ),
    );

    const recentRendered = container.querySelectorAll(".hl-lib-item").length;
    expect(recentRendered).toBeLessThan(40);
    expect(container.querySelector(".hl-lib-count")?.textContent).toBe("500");

    // Switch to By Article mode: renders group headers + cards, still virtualized.
    fireEvent.click(screen.getByRole("button", { name: "By article" }));
    await waitFor(() =>
      expect(
        container.querySelectorAll(".hl-lib-group-head").length,
      ).toBeGreaterThan(0),
    );
    const articleRendered = container.querySelectorAll(".hl-lib-item").length;
    expect(articleRendered).toBeLessThan(40);

    // Clicking a group header opens the first highlight of that article.
    const firstHead = container.querySelector(
      ".hl-lib-group-head",
    ) as HTMLButtonElement;
    fireEvent.click(firstHead);
    expect(useUi.getState().selectedArticleId).toBe(1);
    expect(useUi.getState().pendingHighlightScroll?.highlightId).toBe(1);

    // Select-all selects all 500 filtered highlights even though only a window is mounted.
    const firstCheck = container.querySelector(
      ".hl-lib-check",
    ) as HTMLInputElement;
    fireEvent.click(firstCheck);
    fireEvent.click(screen.getByRole("button", { name: "Select all" }));
    expect(screen.getByText("500 selected")).toBeTruthy();
  });

  it("skips dueHighlights Date.parse sorting outside review mode and sorts accurately in review mode", async () => {
    const items: HighlightWithArticle[] = [
      {
        ...SAMPLE_HIGHLIGHTS[0],
        id: 10,
        quote: "Later due card",
        dueAt: "2026-01-10T00:00:00Z",
        createdAt: "2026-01-01T00:00:00Z",
      },
      {
        ...SAMPLE_HIGHLIGHTS[1],
        id: 11,
        quote: "Earliest due card",
        dueAt: "2026-01-02T00:00:00Z",
        createdAt: "2026-01-02T00:00:00Z",
      },
      {
        ...SAMPLE_HIGHLIGHTS[0],
        id: 12,
        quote: "No due date card",
        dueAt: null,
        createdAt: "2026-01-03T00:00:00Z",
      },
    ];
    h.listAllHighlights.mockResolvedValue(items);

    const parseSpy = vi.spyOn(Date, "parse");
    renderView();
    await waitFor(() =>
      expect(screen.getByText("Later due card")).toBeTruthy(),
    );

    // Changing search in recent mode must not re-run dueHighlights Date.parse sorting.
    parseSpy.mockClear();
    const search = screen.getByPlaceholderText(
      "Filter highlights, notes, articles…",
    );
    fireEvent.change(search, { target: { value: "Earliest" } });
    expect(screen.getByText("Earliest due card")).toBeTruthy();
    expect(parseSpy).not.toHaveBeenCalled();

    // Switching to review mode sorts due highlights: earliest dueAt first.
    fireEvent.click(screen.getByRole("button", { name: /Review/ }));
    await waitFor(() =>
      expect(document.querySelector(".hl-review-quote")?.textContent).toBe(
        "Earliest due card",
      ),
    );
  });

  it("keeps export menu header outside role=menu, skips disabled items with arrow keys, and restores focus on Escape", async () => {
    renderView();
    await waitFor(() => expect(screen.getByText("Export (2)")).toBeTruthy());

    const exportBtn = screen.getByRole("button", { name: "Export (2)" });
    exportBtn.focus();
    fireEvent.click(exportBtn);

    const menu = screen.getByRole("menu");
    expect(menu.querySelector(".hl-export-head")).toBeNull();
    const copyItem = screen.getByRole("menuitem", { name: "Copy Markdown" });
    const saveItem = screen.getByRole("menuitem", {
      name: "Save as .md file…",
    });
    expect(document.activeElement).toBe(copyItem);

    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(saveItem);
    // Disabled integration items are skipped and wrap back to the first enabled item.
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(copyItem);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(exportBtn);
  });
});
