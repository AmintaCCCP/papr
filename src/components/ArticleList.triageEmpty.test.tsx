// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { useUi } from "../store";
import { useToasts } from "../toast";
import type { ArticleSummary } from "../types";
import ArticleList from "./ArticleList";

const h = vi.hoisted(() => ({
  getSetting: vi.fn(async () => null),
  listFeeds: vi.fn(async () => []),
  listTopics: vi.fn(async () => []),
  listArticles: vi.fn(async () => [] as ArticleSummary[]),
  triageCounts: vi.fn(async () => ({
    allVisible: 0,
    pick: 0,
    untriaged: 0,
    lowReview: 0,
    failed: 0,
  })),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getSetting: h.getSetting,
    listFeeds: h.listFeeds,
    listTopics: h.listTopics,
    listArticles: h.listArticles,
    triageCounts: h.triageCounts,
  };
});

beforeEach(async () => {
  await i18n.changeLanguage("en");
  useToasts.getState().clear();
  useUi.setState({
    query: { kind: "all" },
    queryLabel: "All",
    unreadOnly: false,
    sortOldest: false,
    triageFilter: "all",
    topicViewMode: "list",
    selectedArticleId: null,
  });
});

afterEach(() => {
  cleanup();
  useToasts.getState().clear();
});

function renderList() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <ArticleList onToast={() => {}} />
    </QueryClientProvider>,
  );
}

describe("ArticleList empty triage drawer shortcut", () => {
  it("shows triage.drawerEmpty toast on Alt+D when lowCount is 0", async () => {
    renderList();

    fireEvent.keyDown(window, { altKey: true, code: "KeyD", key: "d" });

    await waitFor(() =>
      expect(useToasts.getState().toasts.at(-1)?.text).toBe(
        i18n.t("triage.drawerEmpty"),
      ),
    );
  });

  it("shows triage.drawerEmpty toast on papr:triage-toggle-drawer when lowCount is 0", async () => {
    renderList();

    window.dispatchEvent(new Event("papr:triage-toggle-drawer"));

    await waitFor(() =>
      expect(useToasts.getState().toasts.at(-1)?.text).toBe(
        i18n.t("triage.drawerEmpty"),
      ),
    );
  });

  it("ignores Alt+D while typing inside an input", () => {
    renderList();
    const input = document.createElement("input");
    document.body.appendChild(input);

    fireEvent.keyDown(input, { altKey: true, code: "KeyD", key: "d" });
    expect(useToasts.getState().toasts).toEqual([]);

    input.remove();
  });

  it("ignores T, Alt+1..4, and Alt+D while a modal overlay is active", () => {
    useUi.setState({
      query: { kind: "topic", value: 1 },
      triageFilter: "all",
      topicViewMode: "list",
    });
    renderList();

    const modal = document.createElement("div");
    modal.setAttribute("data-papr-overlay", "modal");
    document.body.appendChild(modal);

    try {
      fireEvent.keyDown(window, { altKey: true, code: "Digit2", key: "2" });
      expect(useUi.getState().triageFilter).toBe("all");

      fireEvent.keyDown(window, { code: "KeyT", key: "t" });
      expect(useUi.getState().topicViewMode).toBe("list");

      fireEvent.keyDown(window, { altKey: true, code: "KeyD", key: "d" });
      expect(useToasts.getState().toasts).toEqual([]);
    } finally {
      modal.remove();
    }
  });
});
