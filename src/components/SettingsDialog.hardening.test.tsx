// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyEinkToDom, DEFAULT_EINK_STATE, useEinkMode } from "../einkMode";
import "../i18n";
import i18n from "../i18n";
import {
  applyReflectiveLcdToDom,
  DEFAULT_REFLECTIVE_LCD_STATE,
  useReflectiveLcd,
} from "../reflectiveLcd";
import type { Feed, Rule, RulePreview } from "../types";

const h = vi.hoisted(() => ({
  getSetting: vi.fn<(k: string) => Promise<string | null>>(async () => null),
  setSetting: vi.fn<(k: string, v: string) => Promise<void>>(async () => {}),
  deleteFeed: vi.fn<(id: number) => Promise<void>>(async () => {}),
  listRules: vi.fn<() => Promise<Rule[]>>(async () => []),
  deleteRule: vi.fn<(id: number) => Promise<void>>(async () => {}),
  previewRule: vi.fn<() => Promise<RulePreview>>(async () => ({
    count: 2,
    samples: ["Sample 1"],
  })),
  cloudSyncStatus: vi.fn(),
  cloudSyncDetectFolders: vi.fn(async () => []),
  cloudSyncTest: vi.fn(async () => ({ ok: true, message: "ok" })),
  cloudSyncSave: vi.fn(async () => ({})),
  cloudSyncNow: vi.fn(async () => ({
    changesApplied: 0,
    skippedUnchanged: true,
  })),
  cloudSyncDisconnect: vi.fn(async () => {}),
  cloudSyncPickFolder: vi.fn<() => Promise<string | null>>(async () => null),
  getPodcastAsrStatus: vi.fn(async () => ({
    modelInstalled: false,
    modelSizeBytes: 0,
    modelPath: "",
  })),
  getPodcastAsrConfig: vi.fn(async () => ({
    mode: "cloud" as const,
    language: "auto",
    cloudProvider: "openai" as const,
    cloudBaseUrl: "https://api.openai.com/v1",
    cloudModel: "whisper-1",
    hasCloudApiKey: false,
  })),
  savePodcastAsrConfig: vi.fn(),
  listPodcastDownloads: vi.fn<() => Promise<Array<Record<string, unknown>>>>(
    async () => [],
  ),
  getArticle: vi.fn(),
  engineStatus: vi.fn<
    () => Promise<{
      installed: boolean;
      running: boolean;
      info: Record<string, unknown> | null;
    }>
  >(async () => ({
    installed: false,
    running: false,
    info: null,
  })),
  engineUninstall: vi.fn(async () => {}),
  webServerStatus: vi.fn(async () => ({
    running: false,
    port: 14320,
    token: "",
    urls: [],
    lanUrls: [],
    pairCode: null,
    pairCodeExpiresInSecs: null,
  })),
  webServerStart: vi.fn(async () => {}),
  webServerStop: vi.fn(async () => {}),
  mobileWebStatus: vi.fn(async () => ({
    running: false,
    enabled: false,
    port: 8765,
    lanUrl: null,
    localUrl: "http://127.0.0.1:8765",
    hasToken: false,
  })),
  syncStatus: vi.fn(async () => ({
    configured: false,
    service: null,
    server: null,
    username: null,
    lastSyncAt: null,
  })),
  listFeeds: vi.fn<() => Promise<Feed[]>>(async () => []),
  listFolders: vi.fn(async () => []),
  listTags: vi.fn(async () => []),
  reportError: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getSetting: h.getSetting,
    setSetting: h.setSetting,
    deleteFeed: h.deleteFeed,
    listRules: h.listRules,
    deleteRule: h.deleteRule,
    previewRule: h.previewRule,
    cloudSyncStatus: h.cloudSyncStatus,
    cloudSyncDetectFolders: h.cloudSyncDetectFolders,
    cloudSyncTest: h.cloudSyncTest,
    cloudSyncSave: h.cloudSyncSave,
    cloudSyncNow: h.cloudSyncNow,
    cloudSyncDisconnect: h.cloudSyncDisconnect,
    cloudSyncPickFolder: h.cloudSyncPickFolder,
    getPodcastAsrStatus: h.getPodcastAsrStatus,
    getPodcastAsrConfig: h.getPodcastAsrConfig,
    savePodcastAsrConfig: h.savePodcastAsrConfig,
    listPodcastDownloads: h.listPodcastDownloads,
    getArticle: h.getArticle,
    engineStatus: h.engineStatus,
    engineUninstall: h.engineUninstall,
    webServerStatus: h.webServerStatus,
    webServerStart: h.webServerStart,
    webServerStop: h.webServerStop,
    mobileWebStatus: h.mobileWebStatus,
    syncStatus: h.syncStatus,
    listFeeds: h.listFeeds,
    listFolders: h.listFolders,
    listTags: h.listTags,
    refreshTray: vi.fn(async () => {}),
  };
});

vi.mock("../toast", () => ({
  reportError: h.reportError,
  toast: {
    show: vi.fn(),
    error: vi.fn(),
  },
}));

import SettingsDialog from "./SettingsDialog";

const SAMPLE_FEED: Feed = {
  id: 42,
  title: "Quanta Magazine",
  feedUrl: "https://api.quantamagazine.org/feed/",
  siteUrl: "https://www.quantamagazine.org",
  description: "",
  faviconUrl: null,
  folderId: null,
  sourceType: "rss",
  unreadCount: 0,
  lastFetchedAt: null,
  fetchError: null,
  refreshIntervalMin: null,
  autoTranslate: false,
  openMode: null,
};

const SAMPLE_RULE: Rule = {
  id: 9,
  name: "Mute Sponsored",
  enabled: true,
  feedId: null,
  conditions: [[{ field: "title", operator: "contains", value: "Sponsor" }]],
  action: "skip",
  rewrites: [],
  expiresAt: null,
  actionConfig: null,
  position: 0,
};

function renderSettings(
  initialSection:
    | "appearance"
    | "podcast"
    | "subscriptions"
    | "sync"
    | "filters"
    | "integrations"
    | "parsers",
  feeds: Feed[] = [SAMPLE_FEED],
  onClose: () => void = () => {},
) {
  h.listFeeds.mockResolvedValue(feeds);
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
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
}

describe("SettingsDialog hardening", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    h.getSetting.mockReset().mockResolvedValue(null);
    h.setSetting.mockReset().mockResolvedValue(undefined);
    h.deleteFeed.mockReset().mockResolvedValue(undefined);
    h.listRules.mockReset().mockResolvedValue([SAMPLE_RULE]);
    h.deleteRule.mockReset().mockResolvedValue(undefined);
    h.previewRule
      .mockReset()
      .mockResolvedValue({ count: 2, samples: ["Sample 1"] });
    h.cloudSyncStatus.mockReset().mockResolvedValue({
      configured: false,
      provider: null,
      folderPath: null,
      webdavUrl: null,
      webdavUsername: null,
      hasPassword: false,
      allowInsecureHttp: false,
      lastSyncAt: null,
      lastError: null,
    });
    h.cloudSyncTest.mockReset().mockResolvedValue({ ok: true, message: "ok" });
    h.cloudSyncSave.mockReset().mockResolvedValue({});
    h.cloudSyncNow
      .mockReset()
      .mockResolvedValue({ changesApplied: 0, skippedUnchanged: true });
    h.reportError.mockReset();
  });

  afterEach(cleanup);

  it("requires ConfirmDialog before unsubscribing a feed and respects Cancel / Escape", async () => {
    const { findByTitle, findByRole, getByRole, queryByRole } =
      renderSettings("subscriptions");

    fireEvent.click(await findByTitle("Unsubscribe"));

    const dialog = await findByRole("alertdialog");
    expect(dialog.textContent).toContain("Quanta Magazine");
    expect(document.activeElement).toBe(
      getByRole("button", { name: "Cancel" }),
    );
    expect(h.deleteFeed).not.toHaveBeenCalled();

    // Cancel does not delete
    fireEvent.click(getByRole("button", { name: "Cancel" }));
    expect(queryByRole("alertdialog")).toBeNull();
    expect(h.deleteFeed).not.toHaveBeenCalled();

    // Reopen and confirm
    fireEvent.click(await findByTitle("Unsubscribe"));
    const confirmDialog = await findByRole("alertdialog");
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Unsubscribe" }),
    );
    await waitFor(() => {
      expect(h.deleteFeed).toHaveBeenCalledWith(42);
    });
  });

  it("uses Edit tooltip on filter rule edit button and confirms before deleting a rule", async () => {
    const { findByTitle, queryByTitle, findByRole, getByRole } =
      renderSettings("filters");

    expect(await findByTitle("Edit")).toBeTruthy();
    expect(queryByTitle("Rename")).toBeNull();

    fireEvent.click(await findByTitle("Delete"));
    const dialog = await findByRole("alertdialog");
    expect(dialog.textContent).toContain("Mute Sponsored");
    expect(document.activeElement).toBe(
      getByRole("button", { name: "Cancel" }),
    );
    expect(h.deleteRule).not.toHaveBeenCalled();

    // Escape closes without deleting
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(h.deleteRule).not.toHaveBeenCalled();
    });

    // Confirm deletes
    fireEvent.click(await findByTitle("Delete"));
    const confirmDialog = await findByRole("alertdialog");
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Delete" }),
    );
    await waitFor(() => {
      expect(h.deleteRule).toHaveBeenCalledWith(9);
    });
  });

  it("shows Checking… while RuleEditor recomputes and displays backend regex error detail", async () => {
    const { findByTitle, findByText, container } = renderSettings("filters");

    fireEvent.click(await findByTitle("Edit"));

    // Initial preview settles
    expect(await findByText(/2/)).toBeTruthy();

    // Next edit triggers recompute; hold promise pending to verify Checking… shows
    let rejectPreview!: (err: Error) => void;
    h.previewRule.mockImplementationOnce(
      () =>
        new Promise<RulePreview>((_resolve, reject) => {
          rejectPreview = reject;
        }),
    );

    const valInput =
      container.querySelector<HTMLInputElement>(".rule-cond-value");
    if (!valInput) throw new Error("expected .rule-cond-value input");
    fireEvent.change(valInput, { target: { value: "[invalid(" } });

    expect(await findByText("Checking…")).toBeTruthy();

    await waitFor(
      () => {
        expect(h.previewRule).toHaveBeenCalledTimes(2);
      },
      { timeout: 1500 },
    );

    rejectPreview(new Error("unclosed character class"));
    expect(await findByText(/unclosed character class/)).toBeTruthy();
  });

  it("handles CloudSyncGroup load error with retry, shows error badge on activeError, labels inputs, and avoids duplicate error toast", async () => {
    // 1. Query error with no data shows alert + retry instead of blank setup form
    h.cloudSyncStatus.mockRejectedValueOnce(new Error("keystore locked"));
    const view1 = renderSettings("sync");

    const group1 = await view1.findByTestId("cloud-sync-group");
    await waitFor(() => {
      expect(group1.textContent).toContain("Couldn't load — try again.");
      expect(group1.textContent).toContain("keystore locked");
    });

    // Retry succeeds into unconfigured form with visible labels
    h.cloudSyncStatus.mockResolvedValue({
      configured: false,
      provider: null,
      folderPath: null,
      webdavUrl: null,
      webdavUsername: null,
      hasPassword: false,
      allowInsecureHttp: false,
      lastSyncAt: null,
      lastError: null,
    });
    fireEvent.click(view1.getByRole("button", { name: "Retry" }));

    const folderInput = await view1.findByLabelText("Cloud Folder");
    expect(folderInput).toBeTruthy();

    fireEvent.click(view1.getByRole("button", { name: "WebDAV" }));
    expect(view1.getByLabelText("URL")).toBeTruthy();
    expect(view1.getByLabelText("Username")).toBeTruthy();
    expect(view1.getByLabelText("Password / API password")).toBeTruthy();

    // Save error sets inline error without duplicate reportError toast
    fireEvent.change(view1.getByLabelText("URL"), {
      target: { value: "https://dav.example.com" },
    });
    fireEvent.change(view1.getByLabelText("Username"), {
      target: { value: "alice" },
    });
    fireEvent.change(view1.getByLabelText("Password / API password"), {
      target: { value: "secret" },
    });
    h.cloudSyncTest.mockRejectedValueOnce(new Error("bad credentials"));
    fireEvent.click(view1.getByRole("button", { name: "Save & Enable" }));

    await waitFor(() => {
      expect(group1.textContent).toContain("bad credentials");
    });
    expect(h.reportError).not.toHaveBeenCalled();

    cleanup();

    // 2. Configured state with activeError removes green "status on" and shows Unavailable
    h.cloudSyncStatus.mockResolvedValue({
      configured: true,
      provider: "webdav",
      folderPath: null,
      webdavUrl: "https://dav.example.com",
      webdavUsername: "alice",
      hasPassword: true,
      allowInsecureHttp: false,
      lastSyncAt: null,
      lastError: "cloudSyncAuthFailed",
    });
    const view2 = renderSettings("sync");
    const group2 = await view2.findByTestId("cloud-sync-group");

    await waitFor(() => {
      expect(group2.textContent).toContain("Unavailable");
      expect(group2.querySelector(".status.on")).toBeNull();
    });

    // Sync now failure also does not call duplicate reportError
    h.cloudSyncNow.mockRejectedValueOnce(new Error("sync timeout"));
    fireEvent.click(view2.getByRole("button", { name: "Sync now" }));
    await waitFor(() => {
      expect(group2.textContent).toContain("sync timeout");
    });
    expect(h.reportError).not.toHaveBeenCalled();
  });

  it("shows E-Ink override banner in Appearance and disables E-Ink on click", async () => {
    useEinkMode.getState().setEnabled(true);
    try {
      const view = renderSettings("appearance");
      const banner = view.container.querySelector(
        '[data-eink-override-banner="true"]',
      );
      expect(banner).toBeTruthy();

      fireEvent.click(view.getByRole("button", { name: "Turn off E-Ink" }));
      expect(useEinkMode.getState().enabled).toBe(false);
      expect(
        view.container.querySelector('[data-eink-override-banner="true"]'),
      ).toBeNull();
    } finally {
      applyEinkToDom({ ...DEFAULT_EINK_STATE, enabled: false });
      useEinkMode.setState({ ...DEFAULT_EINK_STATE });
    }
  });

  it("shows Reflective LCD override banner in Appearance and disables LCD on click", async () => {
    useReflectiveLcd.getState().setEnabled(true);
    try {
      const view = renderSettings("appearance");
      const banner = view.container.querySelector(
        '[data-lcd-override-banner="true"]',
      );
      expect(banner).toBeTruthy();

      fireEvent.click(view.getByRole("button", { name: "Turn off LCD" }));
      expect(useReflectiveLcd.getState().enabled).toBe(false);
      expect(
        view.container.querySelector('[data-lcd-override-banner="true"]'),
      ).toBeNull();
    } finally {
      applyReflectiveLcdToDom({
        ...DEFAULT_REFLECTIVE_LCD_STATE,
        enabled: false,
      });
      useReflectiveLcd.setState({ ...DEFAULT_REFLECTIVE_LCD_STATE });
    }
  });

  it("rolls back Podcast ASR save failures with alert + retry and resolves real cached episode titles", async () => {
    h.savePodcastAsrConfig.mockRejectedValueOnce(new Error("asr disk error"));
    h.listPodcastDownloads.mockResolvedValueOnce([
      {
        articleId: 505,
        url: "https://cdn.example.com/ep505.mp3",
        filePath: "/cache/ep505.mp3",
        status: "completed",
        downloadedBytes: 1024,
        totalBytes: 1024,
      },
    ]);
    h.getArticle.mockResolvedValueOnce({
      id: 505,
      title: "Episode 505: Deep Dive into SQLite",
    });

    const view = renderSettings("podcast");
    await waitFor(() => {
      expect(view.getByText("Episode 505: Deep Dive into SQLite")).toBeTruthy();
    });

    const baseUrlInput = view.getByDisplayValue("https://api.openai.com/v1");
    fireEvent.change(baseUrlInput, {
      target: { value: "https://broken.example.com/v1" },
    });
    fireEvent.blur(baseUrlInput);

    await waitFor(() => {
      const alert = view.getByRole("alert");
      expect(alert.textContent).toContain("asr disk error");
    });
    expect(h.reportError).toHaveBeenCalledTimes(1);

    h.savePodcastAsrConfig.mockResolvedValueOnce({
      mode: "cloud",
      language: "auto",
      cloudProvider: "openai",
      cloudBaseUrl: "https://broken.example.com/v1",
      cloudModel: "whisper-1",
      hasCloudApiKey: false,
    });
    fireEvent.click(view.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(h.savePodcastAsrConfig).toHaveBeenCalledTimes(2);
    });
  });

  it("blurs focused integration inputs on Escape, picks Obsidian vault folder, shows CustomEditor reasons, and uses common.edit", async () => {
    const integrationsBlob = JSON.stringify({
      useAiSummary: false,
      builtins: {
        obsidian: { enabled: true, vaultPath: "/old/vault" },
      },
      customs: [
        {
          id: "c1",
          name: "My Hook",
          kind: "webhook",
          enabled: true,
          method: "POST",
          url: "https://example.com/hook",
        },
      ],
    });
    h.getSetting.mockImplementation(async (k) =>
      k === "integrations" ? integrationsBlob : null,
    );
    h.cloudSyncPickFolder.mockResolvedValueOnce("/Users/alice/ObsidianVault");

    const onClose = vi.fn();
    const view = renderSettings("integrations", [SAMPLE_FEED], onClose);

    // Custom integration edit button uses common.edit ("Edit")
    const editBtn = await view.findByRole("button", { name: "Edit" });
    expect(editBtn.getAttribute("title")).toBe("Edit");

    // CustomEditor defers validation alert on initial open and shows reasons on submit attempt
    fireEvent.click(
      view.getByRole("button", {
        name: i18n.t("settings.integrations.addCustom"),
      }),
    );
    const editor = view.container.querySelector(".integ-editor") as HTMLElement;
    expect(editor).toBeTruthy();
    expect(within(editor).queryByRole("alert")).toBeNull();
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));
    const alert = await within(editor).findByRole("alert");
    expect(alert.textContent).toContain("Name is required");
    expect(alert.textContent).toContain("Webhook URL is required");
    fireEvent.click(within(editor).getByRole("button", { name: "Cancel" }));

    // Open Obsidian card and pick folder
    const obsidianCard = view.getByText("Obsidian").closest(".integ-card");
    expect(obsidianCard).toBeTruthy();
    fireEvent.click(
      within(obsidianCard as HTMLElement).getByTitle("Configure"),
    );
    fireEvent.click(
      within(obsidianCard as HTMLElement).getByRole("button", {
        name: "Choose folder…",
      }),
    );
    await waitFor(() => {
      expect(h.cloudSyncPickFolder).toHaveBeenCalledTimes(1);
      expect(h.setSetting).toHaveBeenCalledWith(
        "integrations",
        expect.stringContaining("/Users/alice/ObsidianVault"),
      );
    });

    // Focus Obsidian input, edit without blurring, press Escape -> commits before closing
    const vaultInput = within(obsidianCard as HTMLElement).getByRole(
      "textbox",
    ) as HTMLInputElement;
    vaultInput.focus();
    fireEvent.change(vaultInput, { target: { value: "/edited/before-esc" } });
    fireEvent.keyDown(window, { key: "Escape" });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(h.setSetting).toHaveBeenCalledWith(
      "integrations",
      expect.stringContaining("/edited/before-esc"),
    );
  });

  it("confirms RSSHub engine uninstall and rejects invalid Mobile Web ports with an alert", async () => {
    h.engineStatus.mockResolvedValueOnce({
      installed: true,
      running: false,
      info: {
        rsshubVersion: "1.0.0",
        bunVersion: "1.2.0",
        flavor: "standard",
      },
    });
    const view1 = renderSettings("parsers");
    const uninstallBtn = await view1.findByRole("button", {
      name: i18n.t("settings.rsshub.engineUninstall"),
    });
    fireEvent.click(uninstallBtn);
    const confirmDialog = await view1.findByRole("alertdialog");
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Cancel" }),
    );
    expect(h.engineUninstall).not.toHaveBeenCalled();

    fireEvent.click(uninstallBtn);
    const confirmDialog2 = await view1.findByRole("alertdialog");
    fireEvent.click(
      within(confirmDialog2).getByRole("button", {
        name: i18n.t("settings.rsshub.engineUninstall"),
      }),
    );
    await waitFor(() => {
      expect(h.engineUninstall).toHaveBeenCalledTimes(1);
    });
    cleanup();

    h.webServerStart.mockClear();
    const view2 = renderSettings("sync");
    const portInput = (await view2.findByLabelText(
      i18n.t("settings.sync.mobileWebPort"),
    )) as HTMLInputElement;
    await waitFor(() => {
      expect(h.webServerStatus).toHaveBeenCalled();
    });
    fireEvent.change(portInput, { target: { value: "80" } });
    fireEvent.click(
      view2.getByRole("button", {
        name: i18n.t("settings.sync.mobileWebStart"),
      }),
    );
    const alert = await view2.findByRole("alert");
    expect(alert.textContent).toContain("1024");
    expect(h.webServerStart).not.toHaveBeenCalled();
  });
});
