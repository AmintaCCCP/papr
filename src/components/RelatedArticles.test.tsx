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
import { useUi } from "../store";
import type { RelatedArticle } from "../types";
import RelatedArticles from "./RelatedArticles";

const items: RelatedArticle[] = [
  {
    id: 2,
    feedId: 9,
    feedTitle: "Deep Dive",
    title: "Older related piece",
    publishedAt: null,
    isRead: false,
    isStarred: false,
    similarityPct: 79,
  },
  {
    id: 3,
    feedId: 9,
    feedTitle: "Deep Dive",
    title: "Second related piece",
    publishedAt: null,
    isRead: true,
    isStarred: false,
    similarityPct: 68,
  },
];

const h = vi.hoisted(() => {
  if (
    typeof globalThis.localStorage === "undefined" ||
    typeof globalThis.localStorage?.getItem !== "function"
  ) {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, String(v));
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
        clear: () => store.clear(),
      },
    });
  }
  return {
    getRelatedArticles: vi.fn(async () => [] as RelatedArticle[]),
    setSetting: vi.fn(async () => {}),
    getSetting: vi.fn(async () => null),
    refreshTray: vi.fn(async () => {}),
  };
});

vi.mock("../api", () => ({ ...h }));

function renderStrip(onSelectArticle = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={qc}>
      <RelatedArticles articleId={1} onSelectArticle={onSelectArticle} />
    </QueryClientProvider>,
  );
  return { ...view, onSelectArticle };
}

describe("RelatedArticles", () => {
  beforeEach(() => {
    localStorage.clear();
    useUi.getState().setPref({ relatedCollapsed: false });
    h.getRelatedArticles.mockReset();
  });
  afterEach(cleanup);

  it("renders nothing when there are no related articles", async () => {
    h.getRelatedArticles.mockResolvedValue([]);
    const { container } = renderStrip();
    await waitFor(() => expect(h.getRelatedArticles).toHaveBeenCalled());
    // Let the resolved empty array settle; otherwise this asserts the initial
    // "no data yet" state and would pass even without the length check.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container.firstChild).toBeNull();
  });

  it("renders cards, collapses with persisted state, and navigates on click", async () => {
    h.getRelatedArticles.mockResolvedValue(items);
    const { onSelectArticle } = renderStrip();

    expect(await screen.findByText("Older related piece")).toBeTruthy();
    expect(screen.getByText("Similarity 79%")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: /Related in Your Library/ }),
    );
    await waitFor(() =>
      expect(screen.queryByText("Older related piece")).toBeNull(),
    );
    expect(localStorage.getItem("pref.relatedCollapsed")).toBe("1");

    fireEvent.click(
      screen.getByRole("button", { name: /Related in Your Library/ }),
    );
    const card = await screen.findByText("Older related piece");
    fireEvent.click(card);
    expect(onSelectArticle).toHaveBeenCalledWith(items[0]);
  });
});
