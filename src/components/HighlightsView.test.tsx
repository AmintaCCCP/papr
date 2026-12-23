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

    // Second card is now shown; suspend it
    await waitFor(() =>
      expect(
        screen.getByText("SQLite WAL mode keeps reads non-blocking."),
      ).toBeTruthy(),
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
    fireEvent.click(screen.getByRole("button", { name: /Review/ }));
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
});
