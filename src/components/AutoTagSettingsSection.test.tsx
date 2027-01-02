// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import type {
  AutoTagBackfillReport,
  AutoTagSettings,
  AutoTagSettingsSnapshot,
} from "../lib/autoTagTypes";
import AutoTagSettingsSection from "./AutoTagSettingsSection";

const mocks = vi.hoisted(() => {
  let snapshot: AutoTagSettingsSnapshot = {
    settings: {
      enabled: false,
      mode: "local_embedding",
      sourceScope: "existing_and_builtin",
      maxTagsPerArticle: 3,
      similarityThreshold: 0.78,
      autoOnIngest: true,
      llmFallbackEnabled: false,
      llmDailyLimit: 20,
    },
    untaggedCount: 25,
    embeddingEngine: "builtin",
    embeddingReady: true,
    embeddingIndexedCount: 100,
    embeddingTotalEligible: 100,
  };

  const reset = (overrides?: Partial<AutoTagSettingsSnapshot>) => {
    snapshot = {
      settings: {
        enabled: false,
        mode: "local_embedding",
        sourceScope: "existing_and_builtin",
        maxTagsPerArticle: 3,
        similarityThreshold: 0.78,
        autoOnIngest: true,
        llmFallbackEnabled: false,
        llmDailyLimit: 20,
      },
      untaggedCount: 25,
      embeddingEngine: "builtin",
      embeddingReady: true,
      embeddingIndexedCount: 100,
      embeddingTotalEligible: 100,
      ...overrides,
    };
  };

  return {
    reset,
    getAutoTagSettings: vi.fn(async () => ({
      ...snapshot,
      settings: { ...snapshot.settings },
    })),
    saveAutoTagSettings: vi.fn(async (next: AutoTagSettings) => {
      snapshot = { ...snapshot, settings: { ...next } };
      return { ...snapshot, settings: { ...snapshot.settings } };
    }),
    runAutoTagBackfill: vi.fn(
      async (_limit?: number): Promise<AutoTagBackfillReport> => {
        snapshot = { ...snapshot, untaggedCount: 3 };
        return {
          processed: 25,
          taggedArticles: 22,
          addedTags: 41,
          skipped: 3,
          l1Hits: 28,
          l2Hits: 13,
          embeddingUsed: true,
        };
      },
    ),
  };
});

vi.mock("../lib/autoTagTypes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/autoTagTypes")>();
  return {
    ...actual,
    getAutoTagSettings: mocks.getAutoTagSettings,
    saveAutoTagSettings: mocks.saveAutoTagSettings,
    runAutoTagBackfill: mocks.runAutoTagBackfill,
  };
});

function renderSection(onToast = vi.fn()) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    onToast,
    ...render(
      <QueryClientProvider client={qc}>
        <AutoTagSettingsSection onToast={onToast} />
      </QueryClientProvider>,
    ),
  };
}

describe("AutoTagSettingsSection", () => {
  beforeEach(async () => {
    mocks.reset();
    vi.clearAllMocks();
    await i18n.changeLanguage("en");
  });

  afterEach(() => {
    cleanup();
  });

  it("renders readiness status and expands controls when enabled", async () => {
    const { getByText, getByRole, queryByRole, onToast } = renderSection();

    await waitFor(() => {
      expect(getByText(/Local embeddings ready/)).toBeTruthy();
    });

    // Mode select is hidden while disabled.
    expect(queryByRole("combobox")).toBeNull();

    const enableToggle = getByRole("checkbox", {
      name: /Enable auto-tagging/i,
    });
    fireEvent.click(enableToggle);

    await waitFor(() => {
      expect(mocks.saveAutoTagSettings).toHaveBeenCalledWith(
        expect.objectContaining({ enabled: true }),
      );
      expect(getByRole("combobox")).toBeTruthy();
    });
    expect(onToast).toHaveBeenCalledWith("Auto-tagging settings saved");
  });

  it("switches engine mode and hides similarity threshold in rules_only mode", async () => {
    mocks.reset({
      settings: {
        enabled: true,
        mode: "local_embedding",
        sourceScope: "existing_and_builtin",
        maxTagsPerArticle: 3,
        similarityThreshold: 0.78,
        autoOnIngest: true,
        llmFallbackEnabled: false,
        llmDailyLimit: 20,
      },
    });
    const { getByRole, queryByLabelText, getByText } = renderSection();

    await waitFor(() => {
      expect(getByRole("combobox")).toBeTruthy();
    });
    expect(queryByLabelText(/Semantic similarity threshold/i)).not.toBeNull();

    fireEvent.change(getByRole("combobox"), {
      target: { value: "rules_only" },
    });

    await waitFor(() => {
      expect(mocks.saveAutoTagSettings).toHaveBeenCalledWith(
        expect.objectContaining({ mode: "rules_only" }),
      );
      expect(queryByLabelText(/Semantic similarity threshold/i)).toBeNull();
    });

    fireEvent.change(getByRole("combobox"), {
      target: { value: "hybrid" },
    });

    await waitFor(() => {
      expect(getByText(/Optional L3 LLM fallback is disabled/i)).toBeTruthy();
    });
  });

  it("executes one-click backfill and renders live statistics", async () => {
    mocks.reset({
      settings: {
        enabled: true,
        mode: "local_embedding",
        sourceScope: "existing_and_builtin",
        maxTagsPerArticle: 3,
        similarityThreshold: 0.78,
        autoOnIngest: true,
        llmFallbackEnabled: false,
        llmDailyLimit: 20,
      },
    });
    const { getByRole, getByText } = renderSection();

    const backfillBtn = await waitFor(() =>
      getByRole("button", { name: /Auto-tag untagged articles/i }),
    );
    fireEvent.click(backfillBtn);

    await waitFor(() => {
      expect(mocks.runAutoTagBackfill).toHaveBeenCalledWith(200);
      expect(
        getByText(
          /Processed 25 · Tagged 22 · Added 41 tags \(L1 rules 28 \/ L2 vectors 13\)/,
        ),
      ).toBeTruthy();
    });
  });

  it("shows fallback status badge when local embeddings are not ready", async () => {
    mocks.reset({
      embeddingEngine: "disabled",
      embeddingReady: false,
      embeddingIndexedCount: 0,
      embeddingTotalEligible: 50,
    });
    const { getByText } = renderSection();

    await waitFor(() => {
      expect(getByText(/Local embedding model not ready/i)).toBeTruthy();
    });
  });
});
