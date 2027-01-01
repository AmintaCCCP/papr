// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import i18n from "../i18n";
import { useUi } from "../store";

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    listFeeds: vi.fn(async () => []),
    listFolders: vi.fn(async () => []),
    smartCounts: vi.fn(async () => ({
      all: 0,
      unread: 0,
      starred: 0,
      readLater: 0,
      aiDedup: 0,
    })),
    listTags: vi.fn(async () => []),
    listTopics: vi.fn(async () => []),
    listSavedViews: vi.fn(async () => []),
    listPinnedSavedViewCounts: vi.fn(async () => []),
  };
});

import * as api from "../api";
import { modCombo } from "../lib/platform";
import Sidebar from "./Sidebar";

describe("Sidebar pinned AI Assistant toggle", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    useUi.getState().setAiChatOpen(false);
  });

  afterEach(cleanup);

  it("places AI Assistant toggle in .sb-footer immediately left of Settings and not inside Library", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Sidebar
          onAddFeed={() => {}}
          onOpenSettings={() => {}}
          onSearchClick={() => {}}
          onEditFeed={() => {}}
          onRefresh={() => {}}
          refreshing={false}
          onToast={() => {}}
        />
      </QueryClientProvider>,
    );

    const scroll = container.querySelector(".sidebar-scroll")!;
    const footer = container.querySelector(".sb-footer")!;
    expect(scroll).toBeTruthy();
    expect(footer).toBeTruthy();
    expect(container.querySelector(".sb-ai-bar")).toBeNull();

    // Not inside .sidebar-scroll (Library section)
    expect(scroll.textContent).not.toContain(i18n.t("ai.title"));

    const toggleBtn = footer.querySelector(
      "button.sb-ai-toggle",
    ) as HTMLButtonElement;
    const settingsBtn = footer.querySelector(
      `button[aria-label="${i18n.t("sidebar.settings")}"]`,
    ) as HTMLButtonElement;
    expect(toggleBtn).toBeTruthy();
    expect(settingsBtn).toBeTruthy();
    expect(toggleBtn.nextElementSibling).toBe(settingsBtn);
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("false");
    expect(toggleBtn.classList.contains("active")).toBe(false);
    expect(toggleBtn.getAttribute("title")).toContain(modCombo("J"));

    // Clicking toggles aiChatOpen and updates aria-pressed + active state
    fireEvent.click(toggleBtn);
    await waitFor(() => {
      expect(useUi.getState().aiChatOpen).toBe(true);
      expect(toggleBtn.getAttribute("aria-pressed")).toBe("true");
      expect(toggleBtn.classList.contains("active")).toBe(true);
    });

    fireEvent.click(toggleBtn);
    await waitFor(() => {
      expect(useUi.getState().aiChatOpen).toBe(false);
      expect(toggleBtn.getAttribute("aria-pressed")).toBe("false");
      expect(toggleBtn.classList.contains("active")).toBe(false);
    });
  });

  it("applies .icon-btn-sm to all sidebar section header action buttons", () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Sidebar
          onAddFeed={() => {}}
          onOpenSettings={() => {}}
          onSearchClick={() => {}}
          onEditFeed={() => {}}
          onRefresh={() => {}}
          refreshing={false}
          onToast={() => {}}
        />
      </QueryClientProvider>,
    );

    const sectionButtons = container.querySelectorAll(
      ".sb-section-title button",
    );
    expect(sectionButtons.length).toBeGreaterThanOrEqual(4);
    for (const btn of sectionButtons) {
      expect(btn.classList.contains("icon-btn-sm")).toBe(true);
    }
  });

  it("keeps unpinned saved views reachable for editing and re-pinning", async () => {
    vi.mocked(api.listFeeds).mockResolvedValueOnce([
      {
        id: 1,
        feedUrl: "https://example.com/rss",
        siteUrl: "https://example.com",
        title: "Example Feed",
        description: null,
        faviconUrl: null,
        folderId: null,
        sourceType: "rss",
        lastFetchedAt: null,
        fetchError: null,
        unreadCount: 1,
        refreshIntervalMin: null,
        autoTranslate: false,
        openMode: null,
      },
    ]);
    vi.mocked(api.listSavedViews).mockResolvedValueOnce([
      {
        id: 11,
        name: "Hidden Research",
        icon: "sparkle",
        queryText: "state:unread tag:ai",
        searchMode: "dsl",
        sortOrder: 0,
        pinned: false,
        createdAt: "2026-04-01T00:00:00Z",
        updatedAt: "2026-04-01T00:00:00Z",
      },
    ]);

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { getByRole, findByRole, queryByText, getByText } = render(
      <QueryClientProvider client={qc}>
        <Sidebar
          onAddFeed={() => {}}
          onOpenSettings={() => {}}
          onSearchClick={() => {}}
          onEditFeed={() => {}}
          onRefresh={() => {}}
          refreshing={false}
          onToast={() => {}}
        />
      </QueryClientProvider>,
    );

    const toggle = await findByRole("button", { name: "Unpinned (1)" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(queryByText("Hidden Research")).toBeNull();

    fireEvent.click(toggle);
    expect(getByRole("button", { name: "Hide unpinned (1)" })).toBeTruthy();
    const row = getByText("Hidden Research");
    expect(row).toBeTruthy();

    fireEvent.contextMenu(row);
    expect(getByText("Edit Smart View")).toBeTruthy();
    expect(getByText("Pin to sidebar")).toBeTruthy();
    expect(getByText("Delete Smart View")).toBeTruthy();
  });
});
