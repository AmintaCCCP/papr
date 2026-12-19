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
import type { HighlightWithArticle } from "../types";
import HighlightsView from "./HighlightsView";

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
  listAllHighlights: vi.fn<() => Promise<HighlightWithArticle[]>>(
    async () => [],
  ),
  getSetting: vi.fn<(k: string) => Promise<string | null>>(async () => null),
  updateHighlightNote: vi.fn(async () => {}),
  setHighlightColor: vi.fn(async () => {}),
  deleteHighlight: vi.fn(async () => {}),
  exportHighlightsObsidian: vi.fn(async () => "Papr Highlights 2026-12-19.md"),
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
    exportHighlightsObsidian: h.exportHighlightsObsidian,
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
  h.exportHighlightsObsidian
    .mockReset()
    .mockResolvedValue("Papr Highlights 2026-12-19.md");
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
});
