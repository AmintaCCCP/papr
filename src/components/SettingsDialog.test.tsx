// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import SettingsDialog from "./SettingsDialog";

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
    listFeeds: vi.fn(async () => []),
    getSetting: vi.fn(async (_key: string): Promise<string | null> => null),
    setSetting: vi.fn(async (_key: string, _value: string) => {}),
    embeddingGetStatus: vi.fn(async () => ({
      engine: "builtin",
      modelId: "builtin:multilingual-e5-small-q8",
      modelReady: true,
      downloading: false,
      downloadPct: 100,
      indexedCount: 42,
      totalEligible: 100,
      paused: false,
      lastError: null,
      builtinSupported: true,
    })),
    triageListInterestSignals: vi.fn(async () => [
      {
        tagNorm: "rust",
        tagDisplay: "Rust",
        weight: 1.5,
      },
    ]),
    storageStats: vi.fn(async () => ({
      dbBytes: 1024,
      articleCount: 10,
      feedCount: 2,
      cacheBytes: 512,
    })),
  };
});

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    listFeeds: h.listFeeds,
    getSetting: h.getSetting,
    setSetting: h.setSetting,
    embeddingGetStatus: h.embeddingGetStatus,
    triageListInterestSignals: h.triageListInterestSignals,
    storageStats: h.storageStats,
  };
});

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn(async () => "0.19.0"),
}));

vi.mock("@tauri-apps/plugin-autostart", () => ({
  isEnabled: vi.fn(async () => false),
  enable: vi.fn(async () => {}),
  disable: vi.fn(async () => {}),
}));

function renderDialog(initialSection?: string, onClose = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <QueryClientProvider client={qc}>
      <SettingsDialog
        initialSection={initialSection}
        onClose={onClose}
        onToast={() => {}}
        onAddFeed={() => {}}
        onOpenMarketplace={() => {}}
      />
    </QueryClientProvider>,
  );
  return { ...result, onClose };
}

beforeEach(() => {
  h.listFeeds.mockClear();
  h.getSetting.mockClear();
  h.setSetting.mockClear();
  h.embeddingGetStatus.mockClear();
  h.triageListInterestSignals.mockClear();
});

afterEach(cleanup);

describe("SettingsDialog", () => {
  it("resolves legacy 'search' deep-link to Semantic Search without crashing", async () => {
    const { container } = renderDialog("search");
    const heading = container.querySelector(".settings-header h2");
    expect(heading?.textContent).toBe(i18n.t("settings.nav.semantic"));

    const semanticTab = container.querySelector("#settings-nav-semantic");
    expect(semanticTab?.getAttribute("aria-selected")).toBe("true");
    await waitFor(() =>
      expect(container.textContent).toContain(
        i18n.t("settings.ai.semanticTitle"),
      ),
    );
  });

  it("falls back safely to General on an unknown section ID", () => {
    const { container } = renderDialog("does-not-exist");
    const heading = container.querySelector(".settings-header h2");
    expect(heading?.textContent).toBe(i18n.t("settings.nav.general"));
    expect(
      container
        .querySelector("#settings-nav-general")
        ?.getAttribute("aria-selected"),
    ).toBe("true");
  });

  it("renders four category headers and semantic tablist/tab buttons", () => {
    const { container, getAllByRole, getByRole } = renderDialog("general");
    const tablist = getByRole("tablist");
    expect(tablist.getAttribute("aria-orientation")).toBe("vertical");

    const groupTitles = [
      ...container.querySelectorAll(".settings-nav-group-title"),
    ].map((el) => el.textContent);
    expect(groupTitles).toEqual([
      i18n.t("settings.group.reading"),
      i18n.t("settings.group.content"),
      i18n.t("settings.group.ai"),
      i18n.t("settings.group.system"),
    ]);

    const tabs = getAllByRole("tab");
    expect(tabs.length).toBe(15);
    for (const tab of tabs) {
      expect(tab.tagName).toBe("BUTTON");
    }
  });

  it("supports ArrowDown, ArrowUp, Home, End keyboard navigation and Escape to close", () => {
    const onClose = vi.fn();
    const { container } = renderDialog("general", onClose);

    const generalTab = container.querySelector<HTMLButtonElement>(
      "#settings-nav-general",
    )!;
    generalTab.focus();

    fireEvent.keyDown(generalTab, { key: "ArrowDown" });
    const appearanceTab = container.querySelector<HTMLButtonElement>(
      "#settings-nav-appearance",
    )!;
    expect(appearanceTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(appearanceTab);

    fireEvent.keyDown(appearanceTab, { key: "End" });
    const aboutTab = container.querySelector<HTMLButtonElement>(
      "#settings-nav-about",
    )!;
    expect(aboutTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(aboutTab);

    fireEvent.keyDown(aboutTab, { key: "Home" });
    expect(generalTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(generalTab);

    fireEvent.keyDown(generalTab, { key: "ArrowUp" });
    expect(aboutTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(aboutTab);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("filters sidebar tabs by keyword and opens the first match on Enter", () => {
    const { container, getAllByRole, queryAllByRole } = renderDialog("general");
    const filterInput = container.querySelector<HTMLInputElement>(
      ".settings-filter-input",
    )!;

    fireEvent.change(filterInput, { target: { value: "monthly budget" } });
    const tabs = getAllByRole("tab");
    expect(tabs.map((el) => el.id)).toEqual(["settings-nav-ai"]);

    fireEvent.keyDown(filterInput, { key: "Enter" });
    expect(
      container
        .querySelector("#settings-nav-ai")
        ?.getAttribute("aria-selected"),
    ).toBe("true");

    fireEvent.change(filterInput, { target: { value: "zzzz-no-match" } });
    expect(queryAllByRole("tab")).toHaveLength(0);
    expect(container.textContent).toContain(i18n.t("settings.filterEmpty"));
  });

  it("places Translation in Reading, Triage & Smart Dedup together, and removes dedup_enabled from Advanced", async () => {
    const { container } = renderDialog("reading");
    expect(container.textContent).toContain(
      i18n.t("settings.reading.translation"),
    );
    expect(container.textContent).toContain(
      i18n.t("settings.advanced.translateEngine"),
    );
    expect(container.textContent).toContain(
      i18n.t("settings.advanced.translateLang"),
    );

    fireEvent.click(container.querySelector("#settings-nav-triage")!);
    await waitFor(() =>
      expect(container.textContent).toContain(
        i18n.t("triage.interestProfileHeading"),
      ),
    );
    expect(container.textContent).toContain(
      i18n.t("settings.triage.dedupTitle"),
    );
    expect(container.textContent).toContain(i18n.t("settings.advanced.dedup"));
    expect(container.textContent).toContain(
      i18n.t("settings.advanced.dedupMaxCandidates"),
    );

    fireEvent.click(container.querySelector("#settings-nav-advanced")!);
    expect(container.textContent).not.toContain(
      i18n.t("settings.advanced.dedup"),
    );
  });
});
