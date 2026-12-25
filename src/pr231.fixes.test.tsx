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
import { StrictMode } from "react";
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
    let retentionCall = 0;
    let enabledCall = 0;
    const staleRetention: { resolve: ((v: string | null) => void) | null } = {
      resolve: null,
    };
    const freshRetention: { resolve: ((v: string | null) => void) | null } = {
      resolve: null,
    };
    const staleEnabled: { resolve: ((v: string | null) => void) | null } = {
      resolve: null,
    };
    const freshEnabled: { resolve: ((v: string | null) => void) | null } = {
      resolve: null,
    };
    apiMocks.getSetting.mockImplementation((key: string) => {
      if (key === "dedup_retention_days") {
        retentionCall += 1;
        // Call #1 (first StrictMode mount) stays pending to become stale.
        if (retentionCall === 1) {
          return new Promise<string | null>((resolve) => {
            staleRetention.resolve = resolve;
          });
        }
        // Call #2 (second StrictMode mount) fails so the Retry button appears.
        if (retentionCall === 2) {
          return Promise.reject(new Error("transient read error"));
        }
        // Call #3 (user Retry click) resolves with the fresh value.
        return new Promise<string | null>((resolve) => {
          freshRetention.resolve = resolve;
        });
      }
      if (key === "dedup_enabled") {
        enabledCall += 1;
        if (enabledCall === 1) {
          return new Promise<string | null>((resolve) => {
            staleEnabled.resolve = resolve;
          });
        }
        if (enabledCall === 2) return Promise.resolve("0");
        return new Promise<string | null>((resolve) => {
          freshEnabled.resolve = resolve;
        });
      }
      if (key === "dedup_retention_read_only") return Promise.resolve("1");
      if (key === "dedup_max_candidates") return Promise.resolve("100");
      return Promise.resolve(null);
    });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <StrictMode>
        <QueryClientProvider client={qc}>
          <TriageDedupSettingsSection onToast={vi.fn()} />
        </QueryClientProvider>
      </StrictMode>,
    );

    // Call #2 failed on dedup_retention_days while Call #1 is still in flight.
    const alert = await screen.findByRole("alert");
    const retryBtn = within(alert).getByRole("button", { name: /retry/i });
    expect((retryBtn as HTMLButtonElement).disabled).toBe(false);

    // Click Retry (Call #3) -> button enters in-flight disabled / aria-busy state.
    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect((retryBtn as HTMLButtonElement).disabled).toBe(true);
      expect(retryBtn.getAttribute("aria-busy")).toBe("true");
      expect(retentionCall).toBe(3);
      expect(enabledCall).toBe(3);
    });

    // Resolve the newest request (Call #3) with "14" days, enabled="1".
    freshRetention.resolve?.("14");
    freshEnabled.resolve?.("1");
    await waitFor(() => {
      expect(screen.queryByRole("alert")).toBeNull();
    });

    // Now resolve the stale overlapping request (Call #1) with "90" days, enabled="0".
    staleRetention.resolve?.("90");
    staleEnabled.resolve?.("0");
    await new Promise((r) => setTimeout(r, 0));

    expect(screen.getByDisplayValue("14 days")).toBeTruthy();
    expect(screen.queryByDisplayValue("90 days")).toBeNull();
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
