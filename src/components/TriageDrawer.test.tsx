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
});
