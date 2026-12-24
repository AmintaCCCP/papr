// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import i18n from "../i18n";

const h = vi.hoisted(() => ({
  getSetting: vi.fn<(k: string) => Promise<string | null>>(async () => null),
  setSetting: vi.fn<(k: string, v: string) => Promise<void>>(async () => {}),
  triageListInterestSignals: vi.fn(async () => []),
  dedupDigestStats: vi.fn(async () => ({
    total: 0,
    unread: 0,
    read: 0,
    protected: 0,
  })),
  dedupCleanupDigests: vi.fn(async () => ({
    removedCount: 0,
    removedArticleIds: [] as number[],
  })),
  reportError: vi.fn(),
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
    getSetting: h.getSetting,
    setSetting: h.setSetting,
    triageListInterestSignals: h.triageListInterestSignals,
    dedupDigestStats: h.dedupDigestStats,
    dedupCleanupDigests: h.dedupCleanupDigests,
    listFolders: vi.fn(async () => []),
    listFeeds: vi.fn(async () => []),
    refreshTray: vi.fn(async () => {}),
  };
});

vi.mock("../toast", () => ({
  reportError: h.reportError,
}));

import { useDedupJob } from "../dedup";
import { useUi } from "../store";
import TriageDedupSettingsSection from "./TriageDedupSettingsSection";

describe("TriageDedupSettingsSection hardening", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    h.getSetting.mockReset().mockResolvedValue(null);
    h.setSetting.mockReset().mockResolvedValue(undefined);
    h.triageListInterestSignals.mockReset().mockResolvedValue([]);
    h.dedupDigestStats.mockReset().mockResolvedValue({
      total: 0,
      unread: 0,
      read: 0,
      protected: 0,
    });
    h.dedupCleanupDigests.mockReset().mockResolvedValue({
      removedCount: 0,
      removedArticleIds: [],
    });
    h.reportError.mockReset();
  });

  afterEach(cleanup);

  it("displays live threshold values on both triage sliders", async () => {
    h.getSetting.mockImplementation(async (key) => {
      if (key === "triage_high_threshold") return "8";
      if (key === "triage_low_threshold") return "3.5";
      return null;
    });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <TriageDedupSettingsSection onToast={() => {}} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      const valueBadges = container.querySelectorAll(".s-value");
      expect(valueBadges.length).toBe(2);
      expect(valueBadges[0].textContent).toBe("8");
      expect(valueBadges[1].textContent).toBe("3.5");
    });
  });

  it("disables dedup_enabled toggle until loaded and rolls back on save failure", async () => {
    let resolveDedupEnabled!: (v: string | null) => void;
    h.getSetting.mockImplementation((key) => {
      if (key === "dedup_enabled") {
        return new Promise<string | null>((resolve) => {
          resolveDedupEnabled = resolve;
        });
      }
      return Promise.resolve(null);
    });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { getByLabelText } = render(
      <QueryClientProvider client={qc}>
        <TriageDedupSettingsSection onToast={() => {}} />
      </QueryClientProvider>,
    );

    const dedupToggle = getByLabelText(
      "Smart deduplication",
    ) as HTMLInputElement;
    expect(dedupToggle.disabled).toBe(true);

    resolveDedupEnabled("0");
    await waitFor(() => {
      expect(dedupToggle.disabled).toBe(false);
      expect(dedupToggle.checked).toBe(false);
    });

    // Reject save -> should call reportError and roll back checked to false
    h.setSetting.mockRejectedValueOnce(new Error("disk full"));
    fireEvent.click(dedupToggle);

    await waitFor(() => {
      expect(h.setSetting).toHaveBeenCalledWith("dedup_enabled", "1");
      expect(h.reportError).toHaveBeenCalledTimes(1);
      expect(dedupToggle.checked).toBe(false);
    });
  });

  it("serializes rapid dedup_enabled toggles and avoids stale rollback", async () => {
    h.getSetting.mockImplementation(async (key) =>
      key === "dedup_enabled" ? "0" : null,
    );

    let rejectFirst!: (err: Error) => void;
    let resolveSecond!: () => void;
    h.setSetting
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveSecond = resolve;
          }),
      );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { getByLabelText } = render(
      <QueryClientProvider client={qc}>
        <TriageDedupSettingsSection onToast={() => {}} />
      </QueryClientProvider>,
    );

    const dedupToggle = getByLabelText(
      "Smart deduplication",
    ) as HTMLInputElement;
    await waitFor(() => expect(dedupToggle.disabled).toBe(false));

    // Toggle ON then immediately back OFF before the first write settles.
    fireEvent.click(dedupToggle);
    fireEvent.click(dedupToggle);
    expect(dedupToggle.checked).toBe(false);

    // Wait for first write to be issued; second must wait behind it.
    await waitFor(() => expect(h.setSetting).toHaveBeenCalledTimes(1));
    expect(h.setSetting).toHaveBeenNthCalledWith(1, "dedup_enabled", "1");

    rejectFirst(new Error("transient failure"));

    await waitFor(() => expect(h.setSetting).toHaveBeenCalledTimes(2));
    expect(h.setSetting).toHaveBeenNthCalledWith(2, "dedup_enabled", "0");
    resolveSecond();

    await waitFor(() => {
      expect(h.reportError).toHaveBeenCalledTimes(1);
      expect(dedupToggle.checked).toBe(false);
    });

    // Next toggle ON that fails should still roll back to last committed false.
    h.setSetting.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(dedupToggle);
    await waitFor(() => {
      expect(h.setSetting).toHaveBeenNthCalledWith(3, "dedup_enabled", "1");
      expect(dedupToggle.checked).toBe(false);
    });
  });

  it("dispatches papr:open-triage-criteria from settings row without rendering an inline dialog", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onOpen = vi.fn();
    window.addEventListener("papr:open-triage-criteria", onOpen);
    try {
      const { container, getByRole, queryByRole } = render(
        <QueryClientProvider client={qc}>
          <TriageDedupSettingsSection onToast={() => {}} />
        </QueryClientProvider>,
      );

      const trigger = getByRole("button", { name: "Triage criteria" });
      trigger.focus();
      fireEvent.click(trigger);

      expect(onOpen).toHaveBeenCalledTimes(1);
      expect(container.querySelector(".modal-backdrop")).toBeNull();
      expect(queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      window.removeEventListener("papr:open-triage-criteria", onOpen);
    }
  });

  it("persists AI digest retention settings, disables read-only on forever, and rolls back on error", async () => {
    h.getSetting.mockImplementation(async (key) => {
      if (key === "dedup_retention_days") return "14";
      if (key === "dedup_retention_read_only") return "1";
      return null;
    });
    h.dedupDigestStats.mockResolvedValue({
      total: 5,
      unread: 2,
      read: 3,
      protected: 1,
    });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { getByLabelText, getByRole } = render(
      <QueryClientProvider client={qc}>
        <TriageDedupSettingsSection onToast={() => {}} />
      </QueryClientProvider>,
    );

    const retentionSelect = getByLabelText(
      i18n.t("dedup.retentionLabel"),
    ) as HTMLSelectElement;
    const readOnlyToggle = getByLabelText(
      i18n.t("dedup.retentionReadOnlyLabel"),
    ) as HTMLInputElement;

    await waitFor(() => {
      expect(retentionSelect.disabled).toBe(false);
      expect(retentionSelect.value).toBe("14");
      expect(readOnlyToggle.checked).toBe(true);
    });

    // Switch to "forever" -> persists and disables read-only toggle & clean-expired button.
    fireEvent.change(retentionSelect, { target: { value: "forever" } });
    await waitFor(() => {
      expect(h.setSetting).toHaveBeenCalledWith(
        "dedup_retention_days",
        "forever",
      );
      expect(readOnlyToggle.disabled).toBe(true);
      expect(
        (
          getByRole("button", {
            name: i18n.t("dedup.cleanExpiredBtn"),
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true);
    });

    // Persistence failure rolls back to last saved value ("forever").
    h.setSetting.mockRejectedValueOnce(new Error("io error"));
    fireEvent.change(retentionSelect, { target: { value: "7" } });
    await waitFor(() => {
      expect(h.reportError).toHaveBeenCalledTimes(1);
      expect(retentionSelect.value).toBe("forever");
    });
  });

  it("confirms and executes bulk AI digest cleanup, pruning selection and toasting count", async () => {
    h.dedupDigestStats.mockResolvedValue({
      total: 4,
      unread: 1,
      read: 3,
      protected: 1,
    });
    h.dedupCleanupDigests.mockResolvedValue({
      removedCount: 2,
      removedArticleIds: [501, 502],
    });
    useUi.setState({ selectedArticleId: 501, readerBackStack: [] });
    useDedupJob.setState({
      phase: "done",
      runId: "r-clean",
      firstMergedArticleId: 501,
      mergedArticleIds: [501, 502, 503],
    });

    const onToast = vi.fn();
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { getByRole, queryByRole } = render(
      <QueryClientProvider client={qc}>
        <TriageDedupSettingsSection onToast={onToast} />
      </QueryClientProvider>,
    );

    const cleanReadBtn = getByRole("button", {
      name: i18n.t("dedup.cleanReadBtn"),
    }) as HTMLButtonElement;
    await waitFor(() => expect(cleanReadBtn.disabled).toBe(false));

    // Open ConfirmDialog and cancel -> no IPC call.
    fireEvent.click(cleanReadBtn);
    expect(getByRole("alertdialog")).toBeTruthy();
    fireEvent.click(getByRole("button", { name: i18n.t("common.cancel") }));
    expect(queryByRole("alertdialog")).toBeNull();
    expect(h.dedupCleanupDigests).not.toHaveBeenCalled();

    // Open ConfirmDialog again and confirm -> runs cleanup and updates UI state.
    fireEvent.click(cleanReadBtn);
    const dialog = getByRole("alertdialog");
    const confirmBtn = Array.from(dialog.querySelectorAll("button")).find(
      (b) => b.textContent === i18n.t("dedup.cleanReadBtn"),
    );
    expect(confirmBtn).toBeTruthy();
    fireEvent.click(confirmBtn!);

    await waitFor(() => {
      expect(h.dedupCleanupDigests).toHaveBeenCalledWith("read", undefined);
      expect(useUi.getState().selectedArticleId).toBeNull();
      expect(useDedupJob.getState().mergedArticleIds).toEqual([503]);
      expect(useDedupJob.getState().firstMergedArticleId).toBe(503);
      expect(onToast).toHaveBeenCalledWith(
        i18n.t("dedup.cleanupDoneToast", { count: 2 }),
      );
    });
    useDedupJob.getState().dismissBanner();
  });
});
