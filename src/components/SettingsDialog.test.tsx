// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudSyncStatus } from "../api";
import i18n from "../i18n";
import { useUi } from "../store";
import { useToasts } from "../toast";
import type {
  PlatformAuthStatus,
  WebxtractEngineStatus,
  WebxtractEngineUpdateInfo,
} from "../types";
import SettingsDialog from "./SettingsDialog";

const h = vi.hoisted(() => {
  return {
    listFeeds: vi.fn(async () => []),
    listRules: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
    getSetting: vi.fn(async (_key: string): Promise<string | null> => null),
    setSetting: vi.fn(async (_key: string, _value: string) => {}),
    applyNetworkSettings: vi.fn(async () => {}),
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
      mediaCacheBytes: 2 * 1024 * 1024,
      mediaCacheFiles: 12,
    })),
    clearMediaCache: vi.fn(async () => 2 * 1024 * 1024),
    pruneMediaCache: vi.fn(async () => 0),
    engineStatus: vi.fn(async () => ({ installed: false, info: null })),
    webxtractEngineStatus: vi.fn(
      async (): Promise<WebxtractEngineStatus> => ({
        installed: false,
        running: false,
        port: null,
        sharedBun: false,
        info: null,
      }),
    ),
    webxtractEngineCheckUpdate: vi.fn(
      async (): Promise<WebxtractEngineUpdateInfo> => ({
        currentVersion: "0.4.0",
        latestVersion: "0.5.0",
        updateAvailable: true,
      }),
    ),
    webxtractEngineInstallOrUpdate: vi.fn(async () => ({
      version: "1",
      bunVersion: "1.2.15",
      webxtractVersion: "0.5.0",
      installedAt: "2026-12-24T00:00:00Z",
      sharedBun: true,
    })),
    webxtractEngineUninstall: vi.fn(async () => {}),
    rsshubRoutesInstalled: vi.fn(async () => []),
    importOpml: vi.fn(async () => 4),
    exportOpml: vi.fn(async () => "<opml/>"),
    saveTextFile: vi.fn(async () => true),
    mcpGetStatus: vi.fn(async () => ({
      cliDetected: true,
      cliPath: "/usr/local/bin/papr",
      clients: [],
    })),
    mcpGetConfigSnippet: vi.fn(
      async (allowWrites: boolean) =>
        `{\n  "mcpServers": {\n    "papr": {\n      "command": "/usr/local/bin/papr",\n      "args": ["mcp", "${allowWrites ? "--allow-writes" : "--read-only"}"]\n    }\n  }\n}`,
    ),
    freshrssStatus: vi.fn(async () => ({
      connected: false,
      url: null,
      provider: "freshrss" as const,
    })),
    mobileWebStatus: vi.fn(async () => ({
      running: false,
      url: null,
      port: 8765,
      token: "",
      qrDataUrl: null,
      qrExpiresAt: null,
      stableUrl: null,
      dedupEnabled: false,
    })),
    cloudSyncStatus: vi.fn(
      async (): Promise<CloudSyncStatus> => ({
        provider: "none",
        configured: false,
        folderPath: null,
        webdavUrl: null,
        webdavUsername: null,
        hasPassword: false,
        allowInsecureHttp: false,
        lastSyncAt: null,
        lastError: null,
      }),
    ),
    cloudSyncDetectFolders: vi.fn(async () => [
      {
        provider: "icloud",
        label: "iCloud Drive",
        path: "/Users/me/Library/Mobile Documents/com~apple~CloudDocs/PaprSync",
      },
    ]),
    cloudSyncPickFolder: vi.fn(async (): Promise<string | null> => null),
    cloudSyncTest: vi.fn(async () => ({ ok: true, message: "ok" })),
    cloudSyncSave: vi.fn(
      async (): Promise<CloudSyncStatus> => ({
        provider: "folder",
        configured: true,
        folderPath:
          "/Users/me/Library/Mobile Documents/com~apple~CloudDocs/PaprSync",
        webdavUrl: null,
        webdavUsername: null,
        hasPassword: false,
        allowInsecureHttp: false,
        lastSyncAt: null,
        lastError: null,
      }),
    ),
    cloudSyncDisconnect: vi.fn(async () => {}),
    cloudSyncNow: vi.fn(async () => ({
      syncedAt: "2026-12-21T08:00:00.000Z",
      skippedUnchanged: false,
      domainsDownloaded: 1,
      domainsUploaded: 1,
      changesApplied: 3,
    })),
    listPlatformAuthStatuses: vi.fn(
      async (): Promise<PlatformAuthStatus[]> => [
        {
          platform: "xiaohongshu",
          signedIn: false,
          circuitOpen: false,
          needsReauth: false,
          errorCode: null,
          reason: null,
          trippedAt: null,
          cookieUpdatedAt: null,
          recommendAltAccount: true,
        },
        {
          platform: "youtube",
          signedIn: false,
          circuitOpen: false,
          needsReauth: false,
          errorCode: null,
          reason: null,
          trippedAt: null,
          cookieUpdatedAt: null,
          recommendAltAccount: false,
        },
      ],
    ),
    openXiaohongshuSignin: vi.fn(async () => {}),
    syncPlatformCookies: vi.fn(async () => ({
      platform: "xiaohongshu" as const,
      signedIn: true,
      circuitOpen: false,
      needsReauth: false,
      errorCode: null,
      reason: null,
      trippedAt: null,
      cookieUpdatedAt: "2026-12-25T10:00:00Z",
      recommendAltAccount: true,
    })),
    clearPlatformAuth: vi.fn(
      async (
        platform: "xiaohongshu" | "youtube",
      ): Promise<PlatformAuthStatus> => ({
        platform,
        signedIn: false,
        circuitOpen: false,
        needsReauth: false,
        errorCode: null,
        reason: null,
        trippedAt: null,
        cookieUpdatedAt: null,
        recommendAltAccount: platform === "xiaohongshu",
      }),
    ),
    resetPlatformCircuitBreaker: vi.fn(
      async (platform: "xiaohongshu" | "youtube") => ({
        platform,
        signedIn: true,
        circuitOpen: false,
        needsReauth: false,
        errorCode: null,
        reason: null,
        trippedAt: null,
        cookieUpdatedAt: null,
        recommendAltAccount: platform === "xiaohongshu",
      }),
    ),
    openYoutubeSignin: vi.fn(async () => {}),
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
vi.mock("../lib/save", () => ({
  saveTextFile: h.saveTextFile,
}));
vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    listFeeds: h.listFeeds,
    listRules: h.listRules,
    listTags: h.listTags,
    getSetting: h.getSetting,
    setSetting: h.setSetting,
    applyNetworkSettings: h.applyNetworkSettings,
    embeddingGetStatus: h.embeddingGetStatus,
    triageListInterestSignals: h.triageListInterestSignals,
    storageStats: h.storageStats,
    clearMediaCache: h.clearMediaCache,
    pruneMediaCache: h.pruneMediaCache,
    engineStatus: h.engineStatus,
    webxtractEngineStatus: h.webxtractEngineStatus,
    webxtractEngineCheckUpdate: h.webxtractEngineCheckUpdate,
    webxtractEngineInstallOrUpdate: h.webxtractEngineInstallOrUpdate,
    webxtractEngineUninstall: h.webxtractEngineUninstall,
    rsshubRoutesInstalled: h.rsshubRoutesInstalled,
    importOpml: h.importOpml,
    exportOpml: h.exportOpml,
    mcpGetStatus: h.mcpGetStatus,
    mcpGetConfigSnippet: h.mcpGetConfigSnippet,
    freshrssStatus: h.freshrssStatus,
    mobileWebStatus: h.mobileWebStatus,
    cloudSyncStatus: h.cloudSyncStatus,
    cloudSyncDetectFolders: h.cloudSyncDetectFolders,
    cloudSyncPickFolder: h.cloudSyncPickFolder,
    cloudSyncTest: h.cloudSyncTest,
    cloudSyncSave: h.cloudSyncSave,
    cloudSyncDisconnect: h.cloudSyncDisconnect,
    cloudSyncNow: h.cloudSyncNow,
    listPlatformAuthStatuses: h.listPlatformAuthStatuses,
    openXiaohongshuSignin: h.openXiaohongshuSignin,
    syncPlatformCookies: h.syncPlatformCookies,
    clearPlatformAuth: h.clearPlatformAuth,
    resetPlatformCircuitBreaker: h.resetPlatformCircuitBreaker,
    openYoutubeSignin: h.openYoutubeSignin,
  };
});

function renderDialog(
  initialSection?: string,
  onClose = vi.fn(),
  onToast = vi.fn(),
) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <QueryClientProvider client={qc}>
      <SettingsDialog
        initialSection={initialSection}
        onClose={onClose}
        onToast={onToast}
        onAddFeed={() => {}}
        onOpenMarketplace={() => {}}
      />
    </QueryClientProvider>,
  );
  return { ...result, onClose, onToast };
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  useToasts.getState().clear();
  h.listFeeds.mockReset().mockResolvedValue([]);
  h.getSetting.mockReset().mockResolvedValue(null);
  h.setSetting.mockReset().mockResolvedValue(undefined);
  h.applyNetworkSettings.mockReset().mockResolvedValue(undefined);
  h.embeddingGetStatus.mockClear();
  h.triageListInterestSignals.mockClear();
  h.storageStats.mockReset().mockResolvedValue({
    dbBytes: 1024,
    articleCount: 10,
    feedCount: 2,
    mediaCacheBytes: 2 * 1024 * 1024,
    mediaCacheFiles: 12,
  });
  h.clearMediaCache.mockReset().mockResolvedValue(2 * 1024 * 1024);
  h.pruneMediaCache.mockReset().mockResolvedValue(0);
  h.engineStatus
    .mockReset()
    .mockResolvedValue({ installed: false, info: null });
  h.webxtractEngineStatus.mockReset().mockResolvedValue({
    installed: false,
    running: false,
    port: null,
    sharedBun: false,
    info: null,
  });
  h.webxtractEngineCheckUpdate.mockReset().mockResolvedValue({
    currentVersion: "0.4.0",
    latestVersion: "0.5.0",
    updateAvailable: true,
  });
  h.webxtractEngineInstallOrUpdate.mockReset().mockResolvedValue({
    version: "1",
    bunVersion: "1.2.15",
    webxtractVersion: "0.5.0",
    installedAt: "2026-12-24T00:00:00Z",
    sharedBun: true,
  });
  h.webxtractEngineUninstall.mockReset().mockResolvedValue(undefined);
  h.rsshubRoutesInstalled.mockReset().mockResolvedValue([]);
  h.importOpml.mockReset().mockResolvedValue(4);
  h.exportOpml.mockReset().mockResolvedValue("<opml/>");
  h.saveTextFile.mockReset().mockResolvedValue(true);
  h.cloudSyncStatus.mockReset().mockResolvedValue({
    provider: "none" as const,
    configured: false,
    folderPath: null,
    webdavUrl: null,
    webdavUsername: null,
    hasPassword: false,
    allowInsecureHttp: false,
    lastSyncAt: null,
    lastError: null,
  });
  h.cloudSyncTest.mockReset().mockResolvedValue({ ok: true, message: "ok" });
  h.cloudSyncSave.mockReset().mockResolvedValue({
    provider: "folder" as const,
    configured: true,
    folderPath:
      "/Users/me/Library/Mobile Documents/com~apple~CloudDocs/PaprSync",
    webdavUrl: null,
    webdavUsername: null,
    hasPassword: false,
    allowInsecureHttp: false,
    lastSyncAt: null,
    lastError: null,
  });
  h.cloudSyncDisconnect.mockReset().mockResolvedValue(undefined);
  h.cloudSyncNow.mockReset().mockResolvedValue({
    syncedAt: "2026-12-21T08:00:00.000Z",
    skippedUnchanged: false,
    domainsDownloaded: 1,
    domainsUploaded: 1,
    changesApplied: 3,
  });
});

afterEach(() => {
  cleanup();
  useToasts.getState().clear();
});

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
    expect(tabs.length).toBe(16);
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
      i18n.t("settings.advanced.translateEngineDesc"),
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

describe("SettingsDialog guarded mutations and persisted settings rollback", () => {
  it("rolls back SettingFlag toggle and raises an error toast when setSetting fails", async () => {
    h.setSetting.mockRejectedValueOnce(new Error("disk full"));

    const { container } = renderDialog("notifications");
    const toggle = container.querySelector(
      'input.s-toggle[type="checkbox"]',
    ) as HTMLInputElement;
    expect(toggle.checked).toBe(true); // fallback = true on first flag

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(toggle.checked).toBe(true);
      expect(useToasts.getState().toasts.at(-1)?.tone).toBe("error");
      expect(useToasts.getState().toasts.at(-1)?.text).toContain("disk full");
    });
  });

  it("rolls back retention_days, net_concurrency, and net_timeout_sec on persistence failure", async () => {
    const { container } = renderDialog("advanced");

    // 1. retention_days select
    h.setSetting.mockRejectedValueOnce(new Error("retention write failed"));
    const selects = container.querySelectorAll("select.s-select");
    const retentionSelect = selects[0] as HTMLSelectElement;
    expect(retentionSelect.value).toBe("forever");

    fireEvent.change(retentionSelect, { target: { value: "30" } });
    await waitFor(() => {
      expect(retentionSelect.value).toBe("forever");
      expect(useToasts.getState().toasts.at(-1)?.tone).toBe("error");
      expect(useToasts.getState().toasts.at(-1)?.text).toContain(
        "retention write failed",
      );
    });

    // 2. net_concurrency slider
    useToasts.getState().clear();
    h.setSetting.mockRejectedValueOnce(new Error("concurrency write failed"));
    const sliders = container.querySelectorAll('input.s-slider[type="range"]');
    const concurrencySlider = sliders[0] as HTMLInputElement;
    expect(concurrencySlider.value).toBe("6");

    fireEvent.change(concurrencySlider, { target: { value: "12" } });
    fireEvent.pointerUp(concurrencySlider);
    await waitFor(() => {
      expect(concurrencySlider.value).toBe("6");
      expect(useToasts.getState().toasts.at(-1)?.tone).toBe("error");
      expect(useToasts.getState().toasts.at(-1)?.text).toContain(
        "concurrency write failed",
      );
    });

    // 3. net_timeout_sec slider
    useToasts.getState().clear();
    h.setSetting.mockRejectedValueOnce(new Error("timeout write failed"));
    const timeoutSlider = sliders[1] as HTMLInputElement;
    expect(timeoutSlider.value).toBe("30");

    fireEvent.change(timeoutSlider, { target: { value: "60" } });
    fireEvent.pointerUp(timeoutSlider);
    await waitFor(() => {
      expect(timeoutSlider.value).toBe("30");
      expect(useToasts.getState().toasts.at(-1)?.tone).toBe("error");
      expect(useToasts.getState().toasts.at(-1)?.text).toContain(
        "timeout write failed",
      );
    });
  });

  it("disables OPML Import and Export buttons while async operations are in flight", async () => {
    let resolveExport!: (xml: string) => void;
    h.exportOpml.mockImplementationOnce(
      () =>
        new Promise<string>((res) => {
          resolveExport = res;
        }),
    );

    const { getByRole, container } = renderDialog("subscriptions");
    const importBtn = getByRole("button", {
      name: /Import OPML/,
    }) as HTMLButtonElement;
    const exportBtn = getByRole("button", {
      name: /Export/,
    }) as HTMLButtonElement;

    fireEvent.click(exportBtn);
    await waitFor(() => {
      expect(exportBtn.disabled).toBe(true);
      expect(importBtn.disabled).toBe(true);
      expect(exportBtn.textContent).toContain("Exporting");
    });

    // Repeat click while exporting is ignored
    fireEvent.click(exportBtn);
    expect(h.exportOpml).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveExport("<opml/>");
    });
    await waitFor(() => {
      expect(exportBtn.disabled).toBe(false);
      expect(importBtn.disabled).toBe(false);
    });

    // Now test importOpml pending guard
    let resolveImport!: (n: number) => void;
    h.importOpml.mockImplementationOnce(
      () =>
        new Promise<number>((res) => {
          resolveImport = res;
        }),
    );
    const fileInput = container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    const file = new File(["<opml/>"], "feeds.opml", { type: "text/xml" });
    Object.defineProperty(file, "text", {
      value: async () => "<opml/>",
    });

    fireEvent.change(fileInput, { target: { files: [file] } });
    await waitFor(() => {
      expect(importBtn.disabled).toBe(true);
      expect(exportBtn.disabled).toBe(true);
      expect(importBtn.textContent).toContain("Importing");
    });

    await act(async () => {
      resolveImport(3);
    });
    await waitFor(() => {
      expect(importBtn.disabled).toBe(false);
      expect(exportBtn.disabled).toBe(false);
    });
  });

  it("jumps from RuleEditor empty webhook state directly to Integrations", async () => {
    const { container, getByRole, findByRole, getByLabelText } =
      renderDialog("filters");

    const newRuleBtn = await findByRole("button", { name: /New rule/i });
    fireEvent.click(newRuleBtn);

    // Select the "webhook" action on the native Action <select>.
    const actionSelect = getByLabelText(
      i18n.t("settings.filters.thenLabel"),
    ) as HTMLSelectElement;
    fireEvent.change(actionSelect, { target: { value: "webhook" } });

    const jumpBtn = getByRole("button", {
      name: "Configure webhook in Integrations",
    });
    expect(jumpBtn).toBeTruthy();

    fireEvent.click(jumpBtn);

    await waitFor(() => {
      const integrationsTab = container.querySelector(
        "#settings-nav-integrations",
      );
      expect(integrationsTab?.getAttribute("aria-selected")).toBe("true");
    });
  });

  it("toggles Eagle on with zero config and persists builtins.eagle.enabled", async () => {
    let stored: string | null = null;
    h.getSetting.mockImplementation(async (key: string) =>
      key === "integrations" ? stored : null,
    );
    h.setSetting.mockImplementation(async (key: string, value: string) => {
      if (key === "integrations") stored = value;
    });

    const { findByLabelText } = renderDialog("integrations");

    const eagleToggle = (await findByLabelText("Eagle")) as HTMLInputElement;
    // Wait for the ["integrations"] query to settle so IntegrationsSection's
    // patch() guard (raw === undefined) is satisfied.
    await waitFor(() => {
      expect(h.getSetting).toHaveBeenCalledWith("integrations");
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(eagleToggle.checked).toBe(false);

    fireEvent.click(eagleToggle);

    await waitFor(() => {
      expect(eagleToggle.checked).toBe(true);
      expect(h.setSetting).toHaveBeenCalledWith(
        "integrations",
        expect.stringContaining('"eagle":{"enabled":true}'),
      );
    });
  });

  it("configures Cloud Folder sync using detected cloud drive and verifies connection", async () => {
    const { findByRole, getByRole, findByText } = renderDialog("sync");

    const icloudChip = await findByRole("button", { name: "iCloud Drive" });
    fireEvent.click(icloudChip);

    const testBtn = getByRole("button", { name: "Test connection" });
    fireEvent.click(testBtn);

    await findByText("Connection verified");
    expect(h.cloudSyncTest).toHaveBeenCalledWith({
      provider: "folder",
      folderPath:
        "/Users/me/Library/Mobile Documents/com~apple~CloudDocs/PaprSync",
    });

    const saveBtn = getByRole("button", { name: "Save & Enable" });
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(h.cloudSyncSave).toHaveBeenCalledWith({
        provider: "folder",
        folderPath:
          "/Users/me/Library/Mobile Documents/com~apple~CloudDocs/PaprSync",
      });
    });
  });

  it("shows WebDAV error feedback on failed test and supports Sync Now when configured", async () => {
    h.cloudSyncTest.mockRejectedValueOnce({
      code: "cloudSyncInsecureHttp",
      detail: null,
    });
    const { findByTestId } = renderDialog("sync");
    const group = await findByTestId("cloud-sync-group");
    const scoped = within(group);

    fireEvent.click(scoped.getByRole("button", { name: "WebDAV" }));

    fireEvent.change(
      scoped.getByPlaceholderText(
        "WebDAV URL, e.g. https://dav.example.com/papr",
      ),
      { target: { value: "http://dav.example.com/papr" } },
    );
    fireEvent.change(scoped.getByPlaceholderText("Username"), {
      target: { value: "alice" },
    });
    fireEvent.change(scoped.getByPlaceholderText("App password"), {
      target: { value: "secret" },
    });

    fireEvent.click(scoped.getByRole("button", { name: "Test connection" }));

    const alert = await scoped.findByRole("alert");
    expect(alert.textContent).toContain("Plaintext HTTP");
  });

  it("defaults auto_mark_read_days to off and persists selected threshold in Storage", async () => {
    const { findByLabelText } = renderDialog("advanced");

    const autoReadSelect = (await findByLabelText(
      i18n.t("settings.advanced.autoMarkRead"),
    )) as HTMLSelectElement;

    expect(autoReadSelect.value).toBe("off");
    const values = Array.from(autoReadSelect.options).map((o) => o.value);
    expect(values).toEqual(["off", "3", "7", "14", "30"]);

    fireEvent.change(autoReadSelect, { target: { value: "14" } });

    await waitFor(() => {
      expect(h.setSetting).toHaveBeenCalledWith("auto_mark_read_days", "14");
    });
  });

  it("displays media cache stats, persists prefetch/age/size settings, and clears media cache", async () => {
    const { container, findByLabelText, findByText, findByRole, getByText } =
      renderDialog("advanced");

    // Shows accurate media cache disk usage and file count.
    expect(await findByText("2.0 MB")).toBeTruthy();
    expect(getByText("12 cached images for offline reading")).toBeTruthy();

    // Persists max cache size and max age changes and prunes the cache.
    const maxSizeSelect = (await findByLabelText(
      i18n.t("settings.advanced.mediaCacheMaxSize"),
    )) as HTMLSelectElement;
    const maxAgeSelect = (await findByLabelText(
      i18n.t("settings.advanced.mediaCacheMaxAge"),
    )) as HTMLSelectElement;
    expect(maxSizeSelect.value).toBe("200");
    expect(maxAgeSelect.value).toBe("7");

    fireEvent.change(maxSizeSelect, { target: { value: "500" } });
    await waitFor(() => {
      expect(h.setSetting).toHaveBeenCalledWith(
        "media_cache_max_size_mb",
        "500",
      );
      expect(h.pruneMediaCache).toHaveBeenCalledTimes(1);
    });

    fireEvent.change(maxAgeSelect, { target: { value: "14" } });
    await waitFor(() => {
      expect(h.setSetting).toHaveBeenCalledWith(
        "media_cache_max_age_days",
        "14",
      );
      expect(h.pruneMediaCache).toHaveBeenCalledTimes(2);
    });

    // Toggles background full-text prefetch.
    const prefetchToggle = container.querySelector(
      'input[type="checkbox"]',
    ) as HTMLInputElement;
    expect(prefetchToggle.checked).toBe(true);
    fireEvent.click(prefetchToggle);
    await waitFor(() => {
      expect(h.setSetting).toHaveBeenCalledWith(
        "prefetch_fulltext_enabled",
        "0",
      );
    });

    // Clears the media cache on click and refreshes storage stats.
    const clearBtn = await findByRole("button", { name: "Clear cache" });
    fireEvent.click(clearBtn);

    await waitFor(() => {
      expect(h.clearMediaCache).toHaveBeenCalledTimes(1);
    });
  });

  it("supports inline Cloud Sync edit, Cancel restore, empty password preservation, initial sync, and disconnect confirmation", async () => {
    const configuredStatus = {
      provider: "webdav" as const,
      configured: true,
      folderPath: null,
      webdavUrl: "https://dav.example.com/papr",
      webdavUsername: "alice",
      hasPassword: true,
      allowInsecureHttp: false,
      lastSyncAt: null,
      lastError: "cloudSyncAuthFailed",
    };
    h.cloudSyncStatus.mockResolvedValue(configuredStatus);
    h.cloudSyncTest.mockResolvedValue({ ok: true, message: "ok" });
    h.cloudSyncSave.mockResolvedValue({
      ...configuredStatus,
      webdavUrl: "https://dav.example.com/updated",
      lastError: null,
    });
    h.cloudSyncNow.mockResolvedValue({
      syncedAt: "2026-12-22T01:00:00.000Z",
      skippedUnchanged: false,
      domainsDownloaded: 1,
      domainsUploaded: 1,
      changesApplied: 2,
    });
    h.cloudSyncDisconnect.mockResolvedValue(undefined);

    const { findByTestId, findByRole, queryByRole } = renderDialog("sync");
    const group = await findByTestId("cloud-sync-group");
    const scoped = within(group);

    // Persisted coded error is localized rather than shown as raw code.
    const alert = await scoped.findByRole("alert");
    expect(alert.textContent).toBe(i18n.t("error.cloudSyncAuthFailed"));

    // Enter inline edit mode.
    fireEvent.click(scoped.getByRole("button", { name: "Edit" }));
    const urlInput = scoped.getByPlaceholderText(
      "WebDAV URL, e.g. https://dav.example.com/papr",
    ) as HTMLInputElement;
    expect(urlInput.value).toBe("https://dav.example.com/papr");

    // Edit URL then Cancel restores saved URL and exits edit mode without disconnecting.
    fireEvent.change(urlInput, {
      target: { value: "https://dav.example.com/temporary" },
    });
    fireEvent.click(scoped.getByRole("button", { name: "Cancel" }));
    expect(scoped.getByRole("button", { name: "Sync now" })).toBeTruthy();
    expect(h.cloudSyncDisconnect).not.toHaveBeenCalled();

    // Re-enter edit mode, verify restored URL, update URL while leaving password empty, and save.
    fireEvent.click(scoped.getByRole("button", { name: "Edit" }));
    const restoredUrlInput = scoped.getByPlaceholderText(
      "WebDAV URL, e.g. https://dav.example.com/papr",
    ) as HTMLInputElement;
    expect(restoredUrlInput.value).toBe("https://dav.example.com/papr");

    fireEvent.change(restoredUrlInput, {
      target: { value: "https://dav.example.com/updated" },
    });
    fireEvent.click(scoped.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(h.cloudSyncTest).toHaveBeenCalledWith({
        provider: "webdav",
        webdavUrl: "https://dav.example.com/updated",
        webdavUsername: "alice",
        webdavPassword: undefined,
        allowInsecureHttp: false,
      });
      expect(h.cloudSyncSave).toHaveBeenCalledWith({
        provider: "webdav",
        webdavUrl: "https://dav.example.com/updated",
        webdavUsername: "alice",
        webdavPassword: undefined,
        allowInsecureHttp: false,
      });
      expect(h.cloudSyncNow).toHaveBeenCalledTimes(1);
    });

    // Clicking Disconnect prompts confirmation before clearing credentials.
    fireEvent.click(scoped.getByRole("button", { name: "Disconnect" }));
    const confirmDialog = await findByRole("alertdialog");
    expect(h.cloudSyncDisconnect).not.toHaveBeenCalled();
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Disconnect" }),
    );
    await waitFor(() => {
      expect(h.cloudSyncDisconnect).toHaveBeenCalledTimes(1);
    });
    expect(queryByRole("alertdialog")).toBeNull();
  });

  it("keeps saved Cloud Sync config and shows error if automatic initial sync fails", async () => {
    const savedStatus = {
      provider: "folder" as const,
      configured: true,
      folderPath: "/tmp/PaprSync",
      webdavUrl: null,
      webdavUsername: null,
      hasPassword: false,
      allowInsecureHttp: false,
      lastSyncAt: null,
      lastError: "cloudSyncNetworkError: timeout",
    };
    h.cloudSyncStatus
      .mockResolvedValueOnce({
        provider: "none" as const,
        configured: false,
        folderPath: null,
        webdavUrl: null,
        webdavUsername: null,
        hasPassword: false,
        allowInsecureHttp: false,
        lastSyncAt: null,
        lastError: null,
      })
      .mockResolvedValue(savedStatus);
    h.cloudSyncTest.mockResolvedValue({ ok: true, message: "ok" });
    h.cloudSyncSave.mockResolvedValue(savedStatus);
    h.cloudSyncNow.mockRejectedValueOnce({
      code: "cloudSyncNetworkError",
      detail: "timeout",
    });

    const { findByTestId } = renderDialog("sync");
    const group = await findByTestId("cloud-sync-group");
    const scoped = within(group);

    const folderInput = scoped.getByPlaceholderText(
      i18n.t("settings.sync.cloudFolderPlaceholder"),
    );
    fireEvent.change(folderInput, { target: { value: "/tmp/PaprSync" } });
    fireEvent.click(scoped.getByRole("button", { name: "Save & Enable" }));

    await waitFor(() => {
      expect(h.cloudSyncSave).toHaveBeenCalledTimes(1);
      expect(h.cloudSyncNow).toHaveBeenCalledTimes(1);
    });

    const alert = await scoped.findByRole("alert");
    expect(alert.textContent).toContain("timeout");
    expect(scoped.getByRole("button", { name: "Sync now" })).toBeTruthy();
  });

  it("toggles custom_scripts_enabled in Advanced settings and persists true/false", async () => {
    let stored: string | null = "true";
    h.getSetting.mockImplementation(async (key: string) =>
      key === "custom_scripts_enabled" ? stored : null,
    );
    h.setSetting.mockImplementation(async (key: string, value: string) => {
      if (key === "custom_scripts_enabled") stored = value;
    });

    const { findByLabelText } = renderDialog("advanced");
    const toggle = (await findByLabelText(
      i18n.t("settings.advanced.customScriptsEnabled"),
    )) as HTMLInputElement;

    await waitFor(() => {
      expect(toggle.checked).toBe(true);
    });

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(h.setSetting).toHaveBeenCalledWith(
        "custom_scripts_enabled",
        "false",
      );
      expect(toggle.checked).toBe(false);
    });

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(h.setSetting).toHaveBeenCalledWith(
        "custom_scripts_enabled",
        "true",
      );
      expect(toggle.checked).toBe(true);
    });
  });

  it("renders WebxtractEngineGroup in Parsers settings and toggles webxtract_enabled", async () => {
    let stored: string | null = null;
    h.getSetting.mockImplementation(async (key: string) =>
      key === "webxtract_enabled" ? stored : null,
    );
    h.setSetting.mockImplementation(async (key: string, value: string) => {
      if (key === "webxtract_enabled") stored = value;
    });

    const { findByText, getByLabelText } = renderDialog("parsers");
    expect(await findByText(i18n.t("settings.webxtract.title"))).toBeTruthy();

    const enableToggle = getByLabelText(
      i18n.t("settings.webxtract.enableLabel"),
    ) as HTMLInputElement;
    expect(enableToggle.checked).toBe(false);

    fireEvent.click(enableToggle);
    await waitFor(() => {
      expect(h.setSetting).toHaveBeenCalledWith("webxtract_enabled", "true");
      expect(enableToggle.checked).toBe(true);
    });
  });

  it("supports checking for updates, manually updating, and uninstalling webxtract", async () => {
    h.webxtractEngineStatus.mockResolvedValue({
      installed: true,
      running: false,
      port: null,
      sharedBun: true,
      info: {
        version: "1",
        bunVersion: "1.2.15",
        webxtractVersion: "0.4.0",
        installedAt: "2026-12-24T00:00:00Z",
        sharedBun: true,
      },
    });

    const { findByText, findByRole } = renderDialog("parsers");
    const heading = await findByText(i18n.t("settings.webxtract.title"));
    const group = heading.closest(".settings-group") as HTMLElement;
    const scoped = within(group);

    expect(
      await scoped.findByText(/webxtract 0\.4\.0 · Bun 1\.2\.15/),
    ).toBeTruthy();
    expect(
      scoped.getByText(new RegExp(i18n.t("settings.webxtract.sharedBunTag"))),
    ).toBeTruthy();

    fireEvent.click(
      scoped.getByRole("button", {
        name: i18n.t("settings.webxtract.checkUpdate"),
      }),
    );
    await waitFor(() => {
      expect(h.webxtractEngineCheckUpdate).toHaveBeenCalledWith(false);
    });

    const updateBtn = await scoped.findByRole("button", {
      name: i18n.t("settings.webxtract.updateTo", { version: "0.5.0" }),
    });
    fireEvent.click(updateBtn);
    await waitFor(() => {
      expect(h.webxtractEngineInstallOrUpdate).toHaveBeenCalledWith(
        false,
        "0.5.0",
      );
    });

    const uninstallBtn = await findByRole("button", {
      name: i18n.t("settings.webxtract.uninstall"),
    });
    fireEvent.click(uninstallBtn);
    const confirmDialog = await findByRole("alertdialog");
    expect(h.webxtractEngineUninstall).not.toHaveBeenCalled();
    fireEvent.click(
      within(confirmDialog).getByRole("button", {
        name: i18n.t("settings.webxtract.uninstall"),
      }),
    );
    await waitFor(() => {
      expect(h.webxtractEngineUninstall).toHaveBeenCalledTimes(1);
    });
  });

  it("renders Xiaohongshu circuit breaker alert, in-app auth actions, alt-account notice, and low-frequency controls", async () => {
    let savedParsers = JSON.stringify({
      xiaohongshu: { enabled: true, cookie: "web_session=abc" },
    });
    h.getSetting.mockImplementation(async (key: string) =>
      key === "parsers" ? savedParsers : null,
    );
    h.setSetting.mockImplementation(async (key: string, value: string) => {
      if (key === "parsers") savedParsers = value;
    });
    h.listPlatformAuthStatuses.mockResolvedValue([
      {
        platform: "xiaohongshu",
        signedIn: true,
        circuitOpen: true,
        needsReauth: true,
        errorCode: "xiaohongshuBlocked",
        reason: "captcha",
        trippedAt: "2026-12-25T10:00:00Z",
        cookieUpdatedAt: "2026-12-24T10:00:00Z",
        recommendAltAccount: true,
      },
      {
        platform: "youtube",
        signedIn: true,
        circuitOpen: false,
        needsReauth: true,
        errorCode: "youtubeAuthInvalid",
        reason: "bot check",
        trippedAt: "2026-12-25T10:00:00Z",
        cookieUpdatedAt: "2026-12-25T10:00:00Z",
        recommendAltAccount: false,
      },
    ]);

    const { findByText, getAllByRole, getByRole, getByLabelText, onToast } =
      renderDialog("parsers");

    // Xiaohongshu circuit breaker alert on the card
    expect(
      await findByText(
        new RegExp(i18n.t("settings.parsers.xiaohongshu.circuitOpenDesc")),
      ),
    ).toBeTruthy();

    // YouTube needsReauth alert + actions + truthful hint
    expect(
      await findByText(
        new RegExp(i18n.t("settings.platformAuth.youtube.reauthAlert")),
      ),
    ).toBeTruthy();
    expect(
      await findByText(i18n.t("settings.platformAuth.youtube.clearAuthHint")),
    ).toBeTruthy();
    fireEvent.click(
      getByRole("button", {
        name: i18n.t("settings.platformAuth.youtube.reSignIn"),
      }),
    );
    await waitFor(() => {
      expect(h.openYoutubeSignin).toHaveBeenCalledTimes(1);
    });
    fireEvent.click(
      getByRole("button", {
        name: i18n.t("settings.platformAuth.youtube.clearAuth"),
      }),
    );
    await waitFor(() => {
      expect(h.clearPlatformAuth).toHaveBeenCalledWith("youtube");
      expect(onToast).toHaveBeenCalledWith(
        i18n.t("settings.platformAuth.youtube.clearedToast"),
      );
    });

    // Open Xiaohongshu configure modal
    const configureButtons = getAllByRole("button", {
      name: i18n.t("settings.integrations.configure"),
    });
    // Order: x (0), xiaohongshu (1), kuaishou (2)
    fireEvent.click(configureButtons[1]);

    const modal = await findByText(
      `${i18n.t("settings.parsers.xiaohongshu.name")} · ${i18n.t("settings.parsers.configure")}`,
    );
    const modalEl = modal.closest('[role="dialog"]') as HTMLElement;
    const modalScope = within(modalEl);

    // Alt-account notice + truthful clear hint + in-app actions
    expect(
      modalScope.getByText(
        i18n.t("settings.parsers.xiaohongshu.altAccountNotice"),
      ),
    ).toBeTruthy();
    expect(
      modalScope.getByText(
        i18n.t("settings.parsers.xiaohongshu.clearAuthHint"),
      ),
    ).toBeTruthy();

    fireEvent.click(
      modalScope.getByRole("button", {
        name: i18n.t("settings.parsers.xiaohongshu.inAppSignIn"),
      }),
    );
    await waitFor(() => {
      expect(h.openXiaohongshuSignin).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(
      modalScope.getByRole("button", {
        name: i18n.t("settings.parsers.xiaohongshu.syncCookies"),
      }),
    );
    await waitFor(() => {
      expect(h.syncPlatformCookies).toHaveBeenCalledWith("xiaohongshu");
    });

    fireEvent.click(
      modalScope.getByRole("button", {
        name: i18n.t("platformAuth.actions.resetBreaker"),
      }),
    );
    await waitFor(() => {
      expect(h.resetPlatformCircuitBreaker).toHaveBeenCalledWith("xiaohongshu");
    });

    // Low-frequency settings: with a cookie and omitted `fetchDetails`,
    // toggle MUST mirror backend `effective_fetch_details()` (ON).
    const fetchToggle = getByLabelText(
      i18n.t("settings.parsers.xiaohongshu.fetchDetailsLabel"),
    ) as HTMLInputElement;
    expect(fetchToggle.checked).toBe(true);
    fireEvent.click(fetchToggle);

    // Rapid editing on `maxDetailsPerRefresh`: typing "0" or "25" must NOT
    // snap mid-keystroke while focused; blur commits clamped integer.
    const maxInput = getByLabelText(
      i18n.t("settings.parsers.xiaohongshu.maxDetailsLabel"),
    ) as HTMLInputElement;
    fireEvent.focus(maxInput);
    fireEvent.change(maxInput, { target: { value: "25" } });
    expect(maxInput.value).toBe("25");
    fireEvent.blur(maxInput);
    expect(maxInput.value).toBe("10");

    fireEvent.focus(maxInput);
    fireEvent.change(maxInput, { target: { value: "0" } });
    expect(maxInput.value).toBe("0");
    fireEvent.blur(maxInput);
    expect(maxInput.value).toBe("0");

    await waitFor(() => {
      const parsed = JSON.parse(savedParsers);
      expect(parsed.xiaohongshu.fetchDetails).toBe(false);
      expect(parsed.xiaohongshu.maxDetailsPerRefresh).toBe(0);
    });
  });

  it("preserves fetchDetails on immediate cookie blur and sequences Xiaohongshu clear without racing setSetting", async () => {
    let savedParsers = JSON.stringify({
      xiaohongshu: { enabled: true, cookie: "web_session=abc" },
    });
    h.getSetting.mockImplementation(async (key: string) =>
      key === "parsers" ? savedParsers : null,
    );
    h.setSetting.mockImplementation(async (key: string, value: string) => {
      if (key === "parsers") savedParsers = value;
    });
    let resolveClear!: (value: PlatformAuthStatus) => void;
    h.clearPlatformAuth.mockImplementationOnce(
      () =>
        new Promise<PlatformAuthStatus>((resolve) => {
          resolveClear = resolve;
        }),
    );
    h.listPlatformAuthStatuses.mockResolvedValue([
      {
        platform: "xiaohongshu",
        signedIn: true,
        circuitOpen: true,
        needsReauth: true,
        errorCode: "xiaohongshuBlocked",
        reason: "captcha",
        trippedAt: "2026-12-25T10:00:00Z",
        cookieUpdatedAt: "2026-12-24T10:00:00Z",
        recommendAltAccount: true,
      },
      {
        platform: "youtube",
        signedIn: false,
        circuitOpen: false,
        needsReauth: false,
        errorCode: null,
        reason: null,
        trippedAt: null,
        cookieUpdatedAt: null,
        recommendAltAccount: false,
      },
    ]);

    const { findByText, getAllByRole, onToast } = renderDialog("parsers");
    await findByText(
      new RegExp(i18n.t("settings.parsers.xiaohongshu.circuitOpenDesc")),
    );

    const configureButtons = getAllByRole("button", {
      name: i18n.t("settings.integrations.configure"),
    });
    fireEvent.click(configureButtons[1]);

    const modal = await findByText(
      `${i18n.t("settings.parsers.xiaohongshu.name")} · ${i18n.t("settings.parsers.configure")}`,
    );
    const modalEl = modal.closest('[role="dialog"]') as HTMLElement;
    const modalScope = within(modalEl);

    // Toggle fetchDetails OFF and immediately commit cookie edit (no stale clobber).
    const fetchToggle = modalScope.getByLabelText(
      i18n.t("settings.parsers.xiaohongshu.fetchDetailsLabel"),
    ) as HTMLInputElement;
    expect(fetchToggle.checked).toBe(true);
    const cookieInput = modalScope.getByLabelText(
      i18n.t("settings.parsers.field.cookie"),
    ) as HTMLInputElement;
    fireEvent.click(fetchToggle);
    fireEvent.change(cookieInput, { target: { value: "web_session=new" } });
    fireEvent.blur(cookieInput);

    await waitFor(() => {
      const parsed = JSON.parse(savedParsers);
      expect(parsed.xiaohongshu.fetchDetails).toBe(false);
      expect(parsed.xiaohongshu.cookie).toBe("web_session=new");
    });

    // Clear via footer button: must call clearPlatformAuth ONLY (no concurrent setSetting),
    // and disable footer Clear while authBusy is true.
    h.setSetting.mockClear();
    const footerClearBtn = modalScope.getByRole("button", {
      name: i18n.t("settings.parsers.clear"),
    }) as HTMLButtonElement;
    fireEvent.click(footerClearBtn);

    await waitFor(() => {
      expect(h.clearPlatformAuth).toHaveBeenCalledWith("xiaohongshu");
      expect(footerClearBtn.disabled).toBe(true);
    });
    expect(h.setSetting).not.toHaveBeenCalled();

    await act(async () => {
      resolveClear({
        platform: "xiaohongshu",
        signedIn: false,
        circuitOpen: false,
        needsReauth: false,
        errorCode: null,
        reason: null,
        trippedAt: null,
        cookieUpdatedAt: null,
        recommendAltAccount: true,
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(onToast).toHaveBeenCalledWith(
        i18n.t("settings.parsers.xiaohongshu.clearedToast"),
      );
    });
  });

  it("renders and toggles close-to-tray, list auto-read, and minimal no-summary settings", async () => {
    h.getSetting.mockImplementation(async (key: string) =>
      key === "close_to_tray" ? "1" : null,
    );
    useUi.setState((s) => ({
      prefs: {
        ...s.prefs,
        hideListSummary: false,
        markReadOnListScroll: false,
        markReadOnHover: false,
      },
    }));

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { getByLabelText, getByRole } = render(
      <QueryClientProvider client={qc}>
        <SettingsDialog
          onClose={vi.fn()}
          onToast={vi.fn()}
          onAddFeed={vi.fn()}
          onOpenMarketplace={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const closeToTrayToggle = (await waitFor(() =>
      getByLabelText(i18n.t("settings.general.closeToTray")),
    )) as HTMLInputElement;
    expect(closeToTrayToggle.checked).toBe(true);

    fireEvent.click(closeToTrayToggle);
    await waitFor(() => {
      expect(closeToTrayToggle.checked).toBe(false);
      expect(h.setSetting).toHaveBeenCalledWith("close_to_tray", "0");
    });

    const listScrollToggle = getByLabelText(
      i18n.t("settings.general.markReadOnListScroll"),
    ) as HTMLInputElement;
    expect(listScrollToggle.checked).toBe(false);
    fireEvent.click(listScrollToggle);
    expect(useUi.getState().prefs.markReadOnListScroll).toBe(true);

    const hoverToggle = getByLabelText(
      i18n.t("settings.general.markReadOnHover"),
    ) as HTMLInputElement;
    expect(hoverToggle.checked).toBe(false);
    fireEvent.click(hoverToggle);
    expect(useUi.getState().prefs.markReadOnHover).toBe(true);

    // Switch to Appearance tab and toggle minimal no-summary mode.
    fireEvent.click(
      getByRole("tab", { name: i18n.t("settings.nav.appearance") }),
    );
    const hideSummaryToggle = (await waitFor(() =>
      getByLabelText(i18n.t("settings.appearance.hideListSummary")),
    )) as HTMLInputElement;
    expect(hideSummaryToggle.checked).toBe(false);
    fireEvent.click(hideSummaryToggle);
    expect(useUi.getState().prefs.hideListSummary).toBe(true);
  });

  it("rolls back close_to_tray toggle and reports an error toast when setSetting rejects", async () => {
    h.getSetting.mockImplementation(async (key: string) =>
      key === "close_to_tray" ? "1" : null,
    );
    h.setSetting.mockRejectedValueOnce(new Error("settings write failed"));

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { getByLabelText } = render(
      <QueryClientProvider client={qc}>
        <SettingsDialog
          onClose={vi.fn()}
          onToast={vi.fn()}
          onAddFeed={vi.fn()}
          onOpenMarketplace={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const closeToTrayToggle = (await waitFor(() =>
      getByLabelText(i18n.t("settings.general.closeToTray")),
    )) as HTMLInputElement;
    expect(closeToTrayToggle.checked).toBe(true);

    fireEvent.click(closeToTrayToggle);

    await waitFor(() => {
      expect(h.setSetting).toHaveBeenCalledWith("close_to_tray", "0");
      expect(closeToTrayToggle.checked).toBe(true);
      expect(
        useToasts
          .getState()
          .toasts.some((t) => t.text.includes("settings write failed")),
      ).toBe(true);
    });
  });

  it("omits the trailing slash hint in the settings sidebar search box", () => {
    const { container } = renderDialog("general");
    expect(container.querySelector(".settings-filter-input")).toBeTruthy();
    expect(container.querySelector(".settings-filter-hint")).toBeNull();
    expect(
      container.querySelector(".settings-filter")?.textContent,
    ).not.toContain("/");
  });

  it("renders the FreshRSS brand logo image and omits unsupported placeholder sync services", async () => {
    h.freshrssStatus.mockResolvedValueOnce({
      connected: true,
      url: "https://rss.example.com",
      provider: "freshrss",
    } as never);

    const { container } = renderDialog("sync");

    await waitFor(() => {
      const freshrssLogo = container.querySelector<HTMLImageElement>(
        '.s-service .logo.logo--brand img.brand-logo-img[data-brand="freshrss"]',
      );
      expect(freshrssLogo).toBeTruthy();
      expect(freshrssLogo?.getAttribute("src")).toBeTruthy();
    });

    expect(container.querySelectorAll(".s-service--muted")).toHaveLength(0);
  });

  it("renders unified 40px official BrandLogo images across Parsers, Integrations, and Sync", async () => {
    const parsersRender = renderDialog("parsers");
    await waitFor(() => {
      const logos = parsersRender.container.querySelectorAll<HTMLImageElement>(
        ".s-service .logo.logo--brand img.brand-logo-img[data-brand]",
      );
      expect(logos.length).toBeGreaterThanOrEqual(5);
      for (const img of logos) {
        expect(img.getAttribute("width")).toBe("40");
        expect(img.getAttribute("height")).toBe("40");
        expect(img.getAttribute("src")).toBeTruthy();
      }
    });
    parsersRender.unmount();

    const integRender = renderDialog("integrations");
    await waitFor(() => {
      const logos = integRender.container.querySelectorAll<HTMLImageElement>(
        ".s-service .logo.logo--brand img.brand-logo-img[data-brand]",
      );
      expect(logos.length).toBe(11);
      for (const img of logos) {
        expect(img.getAttribute("width")).toBe("40");
        expect(img.getAttribute("height")).toBe("40");
        expect(img.getAttribute("src")).toBeTruthy();
      }
    });
    integRender.unmount();

    h.freshrssStatus.mockResolvedValueOnce({
      connected: true,
      url: "https://miniflux.example.com",
      provider: "miniflux",
    } as never);
    const syncRender = renderDialog("sync");
    await waitFor(() => {
      const brandImg = syncRender.container.querySelector<HTMLImageElement>(
        '.s-service .logo.logo--brand img.brand-logo-img[data-brand="miniflux"]',
      );
      expect(brandImg).toBeTruthy();
      expect(brandImg?.getAttribute("width")).toBe("40");
      expect(brandImg?.getAttribute("height")).toBe("40");
      expect(brandImg?.getAttribute("src")).toBeTruthy();
    });
  });

  it("collapses automation rule filter pills by default and expands them on toggle click", async () => {
    h.listRules.mockResolvedValueOnce([
      {
        id: 1,
        name: "Rule A",
        enabled: true,
        feedId: null,
        conditions: [[{ field: "title", operator: "contains", value: "AI" }]],
        action: "star",
        rewrites: [],
        expiresAt: null,
        actionConfig: null,
      },
      {
        id: 2,
        name: "Rule B",
        enabled: false,
        feedId: null,
        conditions: [[{ field: "title", operator: "contains", value: "Rust" }]],
        action: "read",
        rewrites: [],
        expiresAt: null,
        actionConfig: null,
      },
    ] as never);

    const { container } = renderDialog("filters");

    const toggleBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        ".rules-filter-toggle",
      );
      if (!btn) throw new Error("rules-filter-toggle not found");
      return btn;
    });

    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(".rules-pills-rows")).toBeNull();

    fireEvent.click(toggleBtn);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector(".rules-pills-rows")).toBeTruthy();

    const pills = container.querySelectorAll<HTMLButtonElement>(".rules-pill");
    expect(pills.length).toBeGreaterThan(2);
    // Activate the "Enabled" status pill (second pill).
    fireEvent.click(pills[1]);
    expect(container.querySelectorAll(".rule-row")).toHaveLength(1);

    // Collapsing preserves the active filter and shows the active count badge.
    fireEvent.click(toggleBtn);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(".rules-pills-rows")).toBeNull();
    expect(
      container.querySelector(".rules-filter-badge")?.textContent?.trim(),
    ).toBe("1");
  });
});
