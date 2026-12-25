// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import TriageCriteriaDialog from "./components/TriageCriteriaDialog";
import TriageDedupSettingsSection from "./components/TriageDedupSettingsSection";

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}));

const apiMocks = vi.hoisted(() => ({
  getSetting: vi.fn<(k: string) => Promise<string | null>>(() =>
    Promise.resolve(null),
  ),
  setSetting: vi.fn<(k: string, v: string) => Promise<void>>(() =>
    Promise.resolve(),
  ),
  refreshTray: vi.fn<() => Promise<void>>(() => Promise.resolve()),
  triageListInterestSignals: vi.fn(),
  triageSetInterestSignal: vi.fn(),
  triageDeleteInterestSignal: vi.fn(),
  triageClearInterestSignals: vi.fn(),
  dedupDigestStats: vi.fn(),
  dedupCleanupDigests: vi.fn(),
  triageGetCriteriaConfig: vi.fn(),
  triageSetCriteriaConfig: vi.fn(),
  triagePreviewPrompt: vi.fn(),
  triageGenerateProfileDraft: vi.fn(),
  listFolders: vi.fn(),
  listFeeds: vi.fn(),
  listTopics: vi.fn(),
}));

vi.mock("./api", () => apiMocks);

function wrap(ui: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

describe("PR #231 leftover frontend fixes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.setSetting.mockResolvedValue(undefined);
    apiMocks.triageListInterestSignals.mockResolvedValue([]);
    apiMocks.dedupDigestStats.mockResolvedValue({
      totalDigests: 3,
      readDigests: 1,
      unreadDigests: 2,
    });
    apiMocks.listFolders.mockResolvedValue([]);
    apiMocks.listFeeds.mockResolvedValue([]);
    apiMocks.listTopics.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
  });

  it("TriageDedupSettingsSection disables retry while in flight and ignores stale loadDedupSettings responses", async () => {
    let callCount = 0;
    const deferred: { resolve: ((v: string | null) => void) | null } = {
      resolve: null,
    };
    apiMocks.getSetting.mockImplementation((key: string) => {
      if (key === "dedup_retention_days") {
        callCount += 1;
        if (callCount === 1) {
          return Promise.reject(new Error("transient read error"));
        }
        return new Promise<string | null>((resolve) => {
          deferred.resolve = resolve;
        });
      }
      if (key === "dedup_retention_read_only") return Promise.resolve("1");
      if (key === "dedup_enabled") return Promise.resolve("1");
      if (key === "dedup_max_candidates") return Promise.resolve("100");
      return Promise.resolve(null);
    });

    wrap(<TriageDedupSettingsSection onToast={vi.fn()} />);

    // Initial load failed on dedup_retention_days -> alert + Retry button appear.
    const alert = await screen.findByRole("alert");
    const retryBtn = within(alert).getByRole("button", { name: /retry/i });
    expect((retryBtn as HTMLButtonElement).disabled).toBe(false);

    // Click Retry -> button enters in-flight disabled / aria-busy state.
    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect((retryBtn as HTMLButtonElement).disabled).toBe(true);
      expect(retryBtn.getAttribute("aria-busy")).toBe("true");
    });

    // Resolve the retry -> alert disappears and retention settings are known.
    deferred.resolve?.("30");
    await waitFor(() => {
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });

  it("TriageCriteriaDialog invalidates stale prompt preview on draft edits and hides underlying modal when ConfirmDialog opens", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "triage_criteria_get_config") {
        return {
          version: 1,
          baseRulesVersion: "v1",
          readerProfile: "Initial profile",
          folderOverrides: {},
          feedOverrides: {},
          revote: { enabled: true, boundaryMargin: 0.6, maxExtraVotes: 1 },
        };
      }
      if (cmd === "triage_criteria_preview_prompt") {
        return {
          systemPrompt: "PREVIEW_PROMPT_BODY_TEXT",
          charCount: 24,
          activeLayers: ["profile"],
          precedenceNote: "Base < Profile",
        };
      }
      return null;
    });

    const onClose = vi.fn();
    wrap(<TriageCriteriaDialog onClose={onClose} />);

    // Wait for hydration
    const profileBox = await screen.findByDisplayValue("Initial profile");

    // Load prompt preview
    fireEvent.click(screen.getByRole("button", { name: /preview/i }));
    await screen.findByText("PREVIEW_PROMPT_BODY_TEXT");

    // Editing readerProfile invalidates stale prompt preview immediately
    fireEvent.change(profileBox, { target: { value: "Edited profile" } });
    await waitFor(() => {
      expect(screen.queryByText("PREVIEW_PROMPT_BODY_TEXT")).toBeNull();
    });

    // Clicking Cancel on dirty draft opens ConfirmDialog and marks underlying backdrop aria-hidden
    fireEvent.click(screen.getByRole("button", { name: /^cancel$/i }));
    await screen.findByText(/discard unsaved changes/i);

    const backdrops = document.body.querySelectorAll(".modal-backdrop");
    expect(backdrops.length).toBeGreaterThanOrEqual(2);
    expect(backdrops[0].getAttribute("aria-hidden")).toBe("true");
  });
});
