// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import i18n from "../i18n";
import { useUi } from "../store";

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
  };
});

import { modCombo } from "../lib/platform";
import Sidebar from "./Sidebar";

describe("Sidebar pinned AI Assistant toggle", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    useUi.getState().setAiChatOpen(false);
  });

  afterEach(cleanup);

  it("pins AI Assistant toggle in .sb-ai-bar above .sb-footer and not inside Library", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Sidebar
          onAddFeed={() => {}}
          onExplore={() => {}}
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
    const aiBar = container.querySelector(".sb-ai-bar")!;
    const footer = container.querySelector(".sb-footer")!;
    expect(scroll).toBeTruthy();
    expect(aiBar).toBeTruthy();
    expect(footer).toBeTruthy();

    // Positioned directly between .sidebar-scroll and .sb-footer
    expect(aiBar.previousElementSibling).toBe(scroll);
    expect(aiBar.nextElementSibling).toBe(footer);

    // Not inside .sidebar-scroll (Library section)
    expect(scroll.textContent).not.toContain(i18n.t("ai.title"));

    const toggleBtn = aiBar.querySelector(
      "button.sb-ai-toggle",
    ) as HTMLButtonElement;
    expect(toggleBtn).toBeTruthy();
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("false");
    expect(toggleBtn.classList.contains("active")).toBe(false);
    expect(toggleBtn.textContent).toContain(i18n.t("ai.title"));
    expect(toggleBtn.querySelector(".sb-ai-kbd")?.textContent).toBe(
      modCombo("J"),
    );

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
          onExplore={() => {}}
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
});
