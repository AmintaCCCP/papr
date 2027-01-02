// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { useToasts } from "../toast";
import type { ArticleSummary } from "../types";
import TriageDrawer from "./TriageDrawer";

const h = vi.hoisted(() => ({
  listLow: vi.fn(),
  dismiss: vi.fn(async () => 1),
  rescue: vi.fn(async () => ["木工"]),
  invoke: vi.fn(async () => ({
    version: 1,
    baseRulesVersion: "v1",
    readerProfile: "",
    folderOverrides: {},
    feedOverrides: {},
    revote: { enabled: true, boundaryMargin: 1.0, maxExtraVotes: 2 },
  })),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: h.invoke,
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    triageListLowReview: h.listLow,
    triageDismissLowBatch: h.dismiss,
    triageRescueArticle: h.rescue,
    listFolders: vi.fn(async () => []),
    listFeeds: vi.fn(async () => []),
    setSetting: vi.fn(async () => undefined),
    refreshTray: vi.fn(async () => undefined),
  };
});

const lowArticle = (id: number, title: string): ArticleSummary => ({
  id,
  feedId: 1,
  feedTitle: "Feed",
  sourceType: "rss",
  title,
  author: null,
  snippet: null,
  imageUrl: null,
  url: null,
  publishedAt: null,
  isRead: false,
  isStarred: false,
  readLater: false,
  articleKind: "standard",
  mergedSourceCount: 0,
  triage: {
    status: "low",
    baseScore: 3.4,
    interestDelta: 0,
    finalScore: 3.4,
    aiTags: ["木工"],
    reason: "与近期关注主题无关",
    userRescued: false,
  },
});

function renderDrawer(onRescued = vi.fn()) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const utils = render(
    <QueryClientProvider client={qc}>
      <TriageDrawer
        query={{ kind: "all" }}
        unreadOnly
        lowCount={2}
        onOpenArticle={vi.fn()}
        onRescued={onRescued}
      />
    </QueryClientProvider>,
  );
  return { ...utils, qc, onRescued };
}

beforeEach(async () => {
  h.listLow.mockReset();
  h.dismiss.mockClear();
  h.rescue.mockClear();
  h.listLow.mockResolvedValue([
    lowArticle(1, "榫卯书桌"),
    lowArticle(2, "促销软文"),
  ]);
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("TriageDrawer", () => {
  it("starts collapsed and lazily loads rows when expanded", async () => {
    const { queryByText, getByText } = renderDrawer();
    expect(queryByText("榫卯书桌")).toBeNull();
    expect(h.listLow).not.toHaveBeenCalled();

    fireEvent.click(getByText(/Low relevance review/));
    await waitFor(() => expect(getByText("榫卯书桌")).toBeTruthy());
    expect(h.listLow).toHaveBeenCalledTimes(1);
  });

  it("rescues a row and reports the learned tags", async () => {
    const onRescued = vi.fn();
    const { getByText, getAllByText } = renderDrawer(onRescued);
    fireEvent.click(getByText(/Low relevance review/));
    await waitFor(() => expect(getByText("榫卯书桌")).toBeTruthy());

    fireEvent.click(getAllByText("Rescue")[0]);
    await waitFor(() => expect(h.rescue).toHaveBeenCalledWith(1));
    await waitFor(() => expect(onRescued).toHaveBeenCalledWith(["木工"]));
  });

  it("defers the bulk mark-read behind the undo window", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { getByText } = renderDrawer();
    fireEvent.click(getByText(/Low relevance review/));
    await waitFor(() => expect(getByText("榫卯书桌")).toBeTruthy());

    // The undo toast itself is proof the action is deferred: the backend call
    // must not have run yet.
    fireEvent.click(getByText(/Mark these as read/));
    await waitFor(() => expect(h.dismiss).not.toHaveBeenCalled());

    await act(async () => {
      vi.advanceTimersByTime(6100);
    });
    await waitFor(() => expect(h.dismiss).toHaveBeenCalledWith([1, 2]));
  });

  it("dismisses from the collapsed bar by snapshotting the low ids", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { getByText, queryByText } = renderDrawer();
    // Still collapsed: the list never rendered, so the ids come from a fetch.
    expect(queryByText("榫卯书桌")).toBeNull();
    expect(h.listLow).not.toHaveBeenCalled();

    fireEvent.click(getByText(/Mark these as read/));
    await waitFor(() => expect(h.listLow).toHaveBeenCalled());
    expect(h.dismiss).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(6100);
    });
    await waitFor(() => expect(h.dismiss).toHaveBeenCalledWith([1, 2]));
  });

  it("formats structured backend errors on rescue failure without [object Object]", async () => {
    useToasts.getState().clear();
    h.rescue.mockRejectedValueOnce({
      code: "database",
      detail: "database is locked",
    });

    const { getByText, getAllByText } = renderDrawer();
    fireEvent.click(getByText(/Low relevance review/));
    await waitFor(() => expect(getByText("榫卯书桌")).toBeTruthy());

    fireEvent.click(getAllByText("Rescue")[0]);
    await waitFor(() =>
      expect(useToasts.getState().toasts.at(-1)?.tone).toBe("error"),
    );
    const toastText = useToasts.getState().toasts.at(-1)?.text ?? "";
    expect(toastText).not.toContain("[object Object]");
    expect(toastText).toContain("database is locked");
  });

  it("renders localized triage criteria button and dispatches papr:open-triage-criteria", async () => {
    const onOpen = vi.fn();
    window.addEventListener("papr:open-triage-criteria", onOpen);
    try {
      const { getByRole, queryByRole } = renderDrawer();
      const btn = getByRole("button", { name: "Triage criteria" });
      fireEvent.click(btn);
      expect(onOpen).toHaveBeenCalledTimes(1);
      expect(queryByRole("dialog")).toBeNull();

      // Switching language updates the button label.
      await act(async () => {
        await i18n.changeLanguage("zh");
      });
      expect(getByRole("button", { name: "分诊标准" })).toBeTruthy();
    } finally {
      window.removeEventListener("papr:open-triage-criteria", onOpen);
    }
  });

  it("ignores Alt+D while a modal overlay is active and toggles normally otherwise", async () => {
    const { queryByText, getByText } = renderDrawer();

    const modal = document.createElement("div");
    modal.setAttribute("data-papr-overlay", "modal");
    document.body.appendChild(modal);

    try {
      fireEvent.keyDown(window, { altKey: true, code: "KeyD", key: "d" });
      expect(queryByText("榫卯书桌")).toBeNull();
      expect(h.listLow).not.toHaveBeenCalled();
    } finally {
      modal.remove();
    }

    // Without an active overlay, Alt+D expands the drawer.
    fireEvent.keyDown(window, { altKey: true, code: "KeyD", key: "d" });
    await waitFor(() => expect(getByText("榫卯书桌")).toBeTruthy());

    // Custom event toggles it back closed.
    act(() => {
      window.dispatchEvent(new Event("papr:triage-toggle-drawer"));
    });
    await waitFor(() => expect(queryByText("榫卯书桌")).toBeNull());
  });

  it("filters by keyword, feed chip, and tag chip intersection and supports row quick-filter", async () => {
    const richRows: ArticleSummary[] = [
      {
        ...lowArticle(10, "Rust async runtime internals"),
        feedId: 101,
        feedTitle: "Systems Blog",
        triage: {
          status: "low",
          baseScore: 4.1,
          interestDelta: 0,
          finalScore: 4.1,
          aiTags: ["rust", "systems"],
          reason: "Deep dive on executors",
          userRescued: false,
        },
      },
      {
        ...lowArticle(11, "Spring promo discount"),
        feedId: 102,
        feedTitle: "Deal Feed",
        triage: {
          status: "low",
          baseScore: 1.5,
          interestDelta: 0,
          finalScore: 1.5,
          aiTags: ["promo"],
          reason: "Promotional announcement",
          userRescued: false,
        },
      },
      {
        ...lowArticle(12, "Hiring senior Rust engineer"),
        feedId: 101,
        feedTitle: "Systems Blog",
        triage: {
          status: "low",
          baseScore: 2.2,
          interestDelta: 0,
          finalScore: 2.2,
          aiTags: ["hiring", "rust"],
          reason: "Job posting",
          userRescued: false,
        },
      },
    ];
    h.listLow.mockResolvedValue(richRows);

    const { getByLabelText, getByText, queryByText, getByRole } =
      renderDrawer();
    fireEvent.click(getByText(/Low relevance review/));
    await waitFor(() =>
      expect(getByText("Rust async runtime internals")).toBeTruthy(),
    );

    // Click feed chip "Systems Blog" (2 items)
    const feedChip = getByRole("button", { name: /Systems Blog\s*2/ });
    fireEvent.click(feedChip);
    expect(getByText("2 of 3 matched")).toBeTruthy();
    expect(queryByText("Spring promo discount")).toBeNull();
    expect(getByText("Rust async runtime internals")).toBeTruthy();
    expect(getByText("Hiring senior Rust engineer")).toBeTruthy();

    // Intersect with keyword matching AI reason ("executors")
    const input = getByLabelText("Filter low-relevance articles");
    fireEvent.change(input, { target: { value: "EXECUTORS" } });
    expect(getByText("1 of 3 matched")).toBeTruthy();
    expect(getByText("Rust async runtime internals")).toBeTruthy();
    expect(queryByText("Hiring senior Rust engineer")).toBeNull();

    // Clear search and test empty match state
    fireEvent.click(getByRole("button", { name: "Clear search" }));
    expect(getByText("2 of 3 matched")).toBeTruthy();

    fireEvent.change(input, { target: { value: "nonexistent-xyz" } });
    expect(getByText("No articles match the current filters")).toBeTruthy();
    fireEvent.click(getByRole("button", { name: "Clear filters" }));
    expect(getByText("Spring promo discount")).toBeTruthy();

    // Row quick-filter by clicking #promo tag in row
    const promoRowTag = getByRole("button", {
      name: "#promo",
    });
    fireEvent.click(promoRowTag);
    expect(getByText("1 of 3 matched")).toBeTruthy();
    expect(queryByText("Rust async runtime internals")).toBeNull();
  });

  it("shows loaded-only boundary hint when lowCount exceeds loaded rows", async () => {
    const qc = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    const { getByText } = render(
      <QueryClientProvider client={qc}>
        <TriageDrawer
          query={{ kind: "all" }}
          unreadOnly
          lowCount={150}
          onOpenArticle={vi.fn()}
          onRescued={vi.fn()}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(getByText(/Low relevance review/));
    await waitFor(() => expect(getByText("榫卯书桌")).toBeTruthy());
    expect(getByText("Filtering 2 of 150 loaded")).toBeTruthy();
  });

  it("batch rescues only filtered subset and handles partial failure cleanly", async () => {
    useToasts.getState().clear();
    const rows: ArticleSummary[] = [
      {
        ...lowArticle(21, "Storage engine notes 1"),
        feedId: 200,
        feedTitle: "DB Weekly",
        triage: {
          status: "low",
          baseScore: 4.0,
          interestDelta: 0,
          finalScore: 4.0,
          aiTags: ["db"],
          reason: "Off topic",
          userRescued: false,
        },
      },
      {
        ...lowArticle(22, "Storage engine notes 2"),
        feedId: 200,
        feedTitle: "DB Weekly",
        triage: {
          status: "low",
          baseScore: 3.9,
          interestDelta: 0,
          finalScore: 3.9,
          aiTags: ["db"],
          reason: "Off topic",
          userRescued: false,
        },
      },
      {
        ...lowArticle(23, "Unrelated ad"),
        feedId: 201,
        feedTitle: "Ads",
        triage: {
          status: "low",
          baseScore: 1.0,
          interestDelta: 0,
          finalScore: 1.0,
          aiTags: ["promo"],
          reason: "Ad",
          userRescued: false,
        },
      },
    ];
    h.listLow.mockResolvedValue(rows);
    h.rescue
      .mockResolvedValueOnce(["db"])
      .mockRejectedValueOnce(new Error("timeout"));

    const onRescued = vi.fn();
    const { getByText, getByRole, queryByText } = renderDrawer(onRescued);
    fireEvent.click(getByText(/Low relevance review/));
    await waitFor(() =>
      expect(getByText("Storage engine notes 1")).toBeTruthy(),
    );

    // Filter to DB Weekly (2 articles)
    fireEvent.click(getByRole("button", { name: /DB Weekly\s*2/ }));
    const batchBtn = getByRole("button", { name: "Rescue filtered (2)" });
    fireEvent.click(batchBtn);

    await waitFor(() => {
      expect(h.rescue).toHaveBeenCalledTimes(2);
    });
    expect(h.rescue).toHaveBeenCalledWith(21);
    expect(h.rescue).toHaveBeenCalledWith(22);
    expect(h.rescue).not.toHaveBeenCalledWith(23);
    expect(onRescued).toHaveBeenCalledWith(["db"]);

    // Partial failure toast shown and failed item stays while succeeded item is removed
    const lastToast = useToasts.getState().toasts.at(-1);
    expect(lastToast?.tone).toBe("error");
    expect(lastToast?.text).toContain("Rescued 1; 1 failed");
    expect(queryByText("Storage engine notes 2")).toBeTruthy();
  });

  it("dismisses only filtered subset with undo while keeping unmatched rows visible", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    useToasts.getState().clear();
    const rows: ArticleSummary[] = [
      {
        ...lowArticle(31, "Keep this woodworking post"),
        feedId: 301,
        feedTitle: "Craft",
        triage: {
          status: "low",
          baseScore: 4.2,
          interestDelta: 0,
          finalScore: 4.2,
          aiTags: ["craft"],
          reason: "Low",
          userRescued: false,
        },
      },
      {
        ...lowArticle(32, "Flash sale 50% off"),
        feedId: 302,
        feedTitle: "Promo",
        triage: {
          status: "low",
          baseScore: 1.2,
          interestDelta: 0,
          finalScore: 1.2,
          aiTags: ["promo"],
          reason: "Sale",
          userRescued: false,
        },
      },
    ];
    h.listLow.mockResolvedValue(rows);

    const { getByText, getByRole, queryByText } = renderDrawer();
    fireEvent.click(getByText(/Low relevance review/));
    await waitFor(() => expect(getByText("Flash sale 50% off")).toBeTruthy());

    // Filter to #promo
    fireEvent.click(getByRole("button", { name: /#promo\s*1/ }));
    fireEvent.click(getByRole("button", { name: "Mark filtered read (1)" }));

    // Reset filter immediately during undo window: unmatched row 31 must still be present
    fireEvent.click(getByRole("button", { name: "Reset filters" }));
    expect(getByText("Keep this woodworking post")).toBeTruthy();
    expect(queryByText("Flash sale 50% off")).toBeNull();

    // Undo restores row 32 without calling backend dismiss
    const undoToast = useToasts.getState().toasts.at(-1);
    expect(undoToast?.action).toBeTruthy();
    act(() => {
      undoToast?.action?.run();
    });
    await waitFor(() => expect(getByText("Flash sale 50% off")).toBeTruthy());

    await act(async () => {
      vi.advanceTimersByTime(6100);
    });
    expect(h.dismiss).not.toHaveBeenCalled();

    // Now dismiss filtered subset and let undo window expire -> only id 32 dismissed
    fireEvent.click(getByRole("button", { name: /#promo\s*1/ }));
    fireEvent.click(getByRole("button", { name: "Mark filtered read (1)" }));
    await act(async () => {
      vi.advanceTimersByTime(6100);
    });
    await waitFor(() => expect(h.dismiss).toHaveBeenCalledWith([32]));
  });

  it("localizes filter bar copy for zh and ja", async () => {
    const { getByText, getByLabelText } = renderDrawer();
    fireEvent.click(getByText(/Low relevance review/));
    await waitFor(() => expect(getByText("榫卯书桌")).toBeTruthy());

    await act(async () => {
      await i18n.changeLanguage("zh");
    });
    expect(getByLabelText("筛选低相关度文章")).toBeTruthy();

    await act(async () => {
      await i18n.changeLanguage("ja");
    });
    expect(getByLabelText("低関連度記事を絞り込む")).toBeTruthy();
  });

  it("exposes aria-expanded on collapse button, status/alert live regions, and returns focus to search input on clear", async () => {
    const { container, getByText } = renderDrawer();
    const toggleBtn = container.querySelector<HTMLButtonElement>(
      ".triage-drawer-toggle",
    )!;
    const collapseBtn = container.querySelector<HTMLButtonElement>(
      ".triage-drawer-collapse",
    )!;
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(toggleBtn.getAttribute("aria-controls")).toBeNull();
    expect(collapseBtn.getAttribute("aria-expanded")).toBe("false");
    expect(collapseBtn.getAttribute("aria-controls")).toBeNull();

    fireEvent.click(collapseBtn);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
    expect(collapseBtn.getAttribute("aria-expanded")).toBe("true");
    const controlsId = collapseBtn.getAttribute("aria-controls");
    expect(controlsId).toBeTruthy();
    expect(toggleBtn.getAttribute("aria-controls")).toBe(controlsId);
    expect(document.getElementById(controlsId ?? "")).toBeTruthy();
    await waitFor(() => expect(getByText("榫卯书桌")).toBeTruthy());

    const input = container.querySelector<HTMLInputElement>(
      ".triage-filter-input",
    )!;
    fireEvent.change(input, { target: { value: "no-match-xyz" } });

    const countEl = container.querySelector(".triage-filter-count")!;
    expect(countEl.getAttribute("role")).toBe("status");
    expect(countEl.getAttribute("aria-live")).toBe("polite");
    expect(countEl.getAttribute("aria-atomic")).toBe("true");

    const emptyEl = container.querySelector(".triage-filter-empty")!;
    expect(emptyEl.getAttribute("role")).toBe("status");
    expect(emptyEl.getAttribute("aria-live")).toBe("polite");

    const clearBtn = container.querySelector<HTMLButtonElement>(
      ".triage-filter-clear",
    )!;
    fireEvent.click(clearBtn);
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);

    // Error state uses role="alert".
    cleanup();
    h.listLow.mockRejectedValueOnce(new Error("boom"));
    const errView = renderDrawer();
    fireEvent.click(errView.getByText(/Low relevance review/));
    await waitFor(() => {
      const alertEl = errView.container.querySelector('[role="alert"]');
      expect(alertEl).toBeTruthy();
    });
  });
});
