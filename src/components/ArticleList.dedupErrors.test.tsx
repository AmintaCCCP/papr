// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDedupJob } from "../dedup";
import i18n from "../i18n";
import { useUi } from "../store";
import type { ArticleSummary } from "../types";
import ArticleList from "./ArticleList";

const h = vi.hoisted(() => ({
  getSetting: vi.fn(async () => null),
  listFeeds: vi.fn(async () => []),
  listArticles: vi.fn(async () => [] as ArticleSummary[]),
  articleIndex: vi.fn(async () => null),
  markAllRead: vi.fn(async () => [] as number[]),
  setSetting: vi.fn(async () => {}),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getSetting: h.getSetting,
    listFeeds: h.listFeeds,
    listArticles: h.listArticles,
    articleIndex: h.articleIndex,
    markAllRead: h.markAllRead,
    setSetting: h.setSetting,
  };
});

beforeEach(async () => {
  await i18n.changeLanguage("en");
  h.listArticles.mockResolvedValue([]);
  useUi.setState({
    query: { kind: "all" },
    queryLabel: "All",
    unreadOnly: false,
    sortOldest: false,
    listAnchor: 0,
    selectedArticleId: null,
    viewMode: "list",
    density: "cozy",
    readerBackStack: [],
  });
});

afterEach(() => {
  cleanup();
  useDedupJob.getState().dismissBanner();
});

const renderList = () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ArticleList onToast={() => {}} />
    </QueryClientProvider>,
  );
};

describe("DedupStatusBar failure details", () => {
  it("shows primary error summary and toggles expandable cluster failure details when all clusters fail", async () => {
    useDedupJob.setState({
      phase: "done",
      runId: "run-fail-all",
      clusterCount: 0,
      mergedSourceCount: 0,
      failedCount: 2,
      cancelled: false,
      firstMergedArticleId: null,
      mergedArticleIds: [],
      clusterErrors: [
        {
          topic: "GPU Launch",
          error: "AI API error 400 Bad Request: max_tokens unsupported",
        },
        {
          topic: "Kernel Release",
          error: i18n.t("error.aiDedupIncomplete"),
        },
      ],
    });

    const { getByRole, getByText, queryByText } = renderList();
    const status = await waitFor(() => getByRole("status"));
    expect(status.textContent).toContain(
      i18n.t("dedup.doneAllFailed", { count: 2 }),
    );
    expect(status.textContent).toContain(
      "AI API error 400 Bad Request: max_tokens unsupported",
    );
    expect(queryByText("GPU Launch")).toBeNull();

    const toggle = getByRole("button", { name: i18n.t("dedup.showDetails") });
    expect(toggle.className).toContain("tb-btn");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-label")).toBe(i18n.t("dedup.showDetails"));
    expect(toggle.getAttribute("title")).toBe(i18n.t("dedup.showDetails"));
    expect(toggle.textContent?.trim()).toBe("");
    expect(toggle.querySelector("svg")).toBeTruthy();

    fireEvent.click(toggle);
    const hideToggle = getByRole("button", {
      name: i18n.t("dedup.hideDetails"),
    });
    expect(hideToggle.getAttribute("aria-expanded")).toBe("true");
    expect(hideToggle.getAttribute("title")).toBe(i18n.t("dedup.hideDetails"));
    expect(getByText("GPU Launch")).toBeTruthy();
    expect(getByText("Kernel Release")).toBeTruthy();
    expect(getByText(i18n.t("error.aiDedupIncomplete"))).toBeTruthy();

    fireEvent.click(hideToggle);
    expect(queryByText("GPU Launch")).toBeNull();
  });

  it("shows partial failure count and details toggle when some clusters succeed and some fail", async () => {
    useDedupJob.setState({
      phase: "done",
      runId: "run-partial",
      clusterCount: 2,
      mergedSourceCount: 5,
      failedCount: 1,
      cancelled: false,
      firstMergedArticleId: 42,
      mergedArticleIds: [42, 43],
      clusterErrors: [
        {
          topic: "Chip Shortage",
          error: i18n.t("error.aiDedupIncomplete"),
        },
      ],
    });

    const { getByRole } = renderList();
    const status = await waitFor(() => getByRole("status"));
    expect(status.textContent).toContain(
      i18n.t("dedup.doneSummary", { sources: 5, clusters: 2 }),
    );
    expect(status.textContent).toContain(
      i18n.t("dedup.donePartialFailed", { count: 1 }),
    );
    const detailsBtn = getByRole("button", {
      name: i18n.t("dedup.showDetails"),
    });
    expect(detailsBtn).toBeTruthy();
    expect(detailsBtn.getAttribute("title")).toBe(i18n.t("dedup.showDetails"));
  });
});
