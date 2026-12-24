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
    listFolders: vi.fn(async () => []),
    listFeeds: vi.fn(async () => []),
    refreshTray: vi.fn(async () => {}),
  };
});

vi.mock("../toast", () => ({
  reportError: h.reportError,
}));

import TriageDedupSettingsSection from "./TriageDedupSettingsSection";

describe("TriageDedupSettingsSection hardening", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    h.getSetting.mockReset().mockResolvedValue(null);
    h.setSetting.mockReset().mockResolvedValue(undefined);
    h.triageListInterestSignals.mockReset().mockResolvedValue([]);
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
});
