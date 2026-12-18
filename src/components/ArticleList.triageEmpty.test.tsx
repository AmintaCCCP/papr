// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { useUi } from "../store";
import { useToasts } from "../toast";
import type { ArticleSummary } from "../types";
import ArticleList from "./ArticleList";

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
  useToasts.setState({ current: null });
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
  useToasts.setState({ current: null });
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
      expect(useToasts.getState().current?.text).toBe(
        i18n.t("triage.drawerEmpty"),
      ),
    );
  });

  it("shows triage.drawerEmpty toast on papr:triage-toggle-drawer when lowCount is 0", async () => {
    renderList();

    window.dispatchEvent(new Event("papr:triage-toggle-drawer"));

    await waitFor(() =>
      expect(useToasts.getState().current?.text).toBe(
        i18n.t("triage.drawerEmpty"),
      ),
    );
  });

  it("ignores Alt+D while typing inside an input", () => {
    renderList();
    const input = document.createElement("input");
    document.body.appendChild(input);

    fireEvent.keyDown(input, { altKey: true, code: "KeyD", key: "d" });
    expect(useToasts.getState().current).toBeNull();

    input.remove();
  });
});
