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
import "../i18n";
import i18n from "../i18n";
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
  initialSection: "subscriptions" | "sync" | "filters",
  feeds: Feed[] = [SAMPLE_FEED],
) {
  h.listFeeds.mockResolvedValue(feeds);
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <SettingsDialog
        initialSection={initialSection}
        onClose={() => {}}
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
});
