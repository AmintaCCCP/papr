// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import type { EmbeddingIndexStatus, SemanticOverviewStatus } from "../types";
import SemanticSettingsSection from "./SemanticSettingsSection";

const h = vi.hoisted(() => ({
  embeddingGetStatus: vi.fn(),
  semanticGetOverview: vi.fn(),
  semanticSetPreset: vi.fn(),
  semanticSetRerankerEnabled: vi.fn(),
  semanticDownloadModel: vi.fn(),
  semanticDeleteModel: vi.fn(),
  semanticRebuildIndex: vi.fn(),
  getSetting: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    embeddingGetStatus: h.embeddingGetStatus,
    semanticGetOverview: h.semanticGetOverview,
    semanticSetPreset: h.semanticSetPreset,
    semanticSetRerankerEnabled: h.semanticSetRerankerEnabled,
    semanticDownloadModel: h.semanticDownloadModel,
    semanticDeleteModel: h.semanticDeleteModel,
    semanticRebuildIndex: h.semanticRebuildIndex,
    getSetting: h.getSetting,
  };
});

function makeStatus(
  overrides?: Partial<EmbeddingIndexStatus>,
): EmbeddingIndexStatus {
  return {
    engine: "builtin",
    modelId: "builtin:e5-small",
    modelReady: false,
    builtinSupported: true,
    downloading: false,
    downloadPct: 0,
    indexedCount: 0,
    totalEligible: 10,
    paused: false,
    lastError: null,
    ...overrides,
  };
}

function makeOverview(
  overrides?: Partial<SemanticOverviewStatus>,
): SemanticOverviewStatus {
  return {
    engine: "builtin",
    preset: "balanced",
    modelId: "builtin:embeddinggemma-300m-q4",
    dim: 768,
    builtinSupported: true,
    modelReady: true,
    downloading: false,
    downloadingSlot: null,
    downloadPct: 0,
    indexedCount: 8,
    totalEligible: 10,
    paused: false,
    lastError: null,
    rerankerEnabled: false,
    rerankerReady: false,
    rerankerLoaded: false,
    needsRebuild: false,
    previousIndexedModelId: null,
    previousIndexedCount: 0,
    previousIndexedDim: null,
    totalDiskBytes: 189 * 1024 * 1024,
    models: [
      {
        slot: "base_speed",
        modelId: "builtin:minilm-l12-v2-q8",
        displayName: "paraphrase-multilingual-MiniLM-L12-v2 (INT8)",
        repoId: "Xenova/paraphrase-multilingual-MiniLM-L12-v2",
        dim: 384,
        approxSizeMb: 113,
        license: "Apache-2.0",
        requiresGemmaNotice: false,
        isReranker: false,
        ready: false,
        downloading: false,
        diskBytes: 0,
      },
      {
        slot: "base_balanced",
        modelId: "builtin:embeddinggemma-300m-q4",
        displayName: "EmbeddingGemma-300M (Q4)",
        repoId: "onnx-community/embeddinggemma-300m-ONNX",
        dim: 768,
        approxSizeMb: 189,
        license: "Gemma Terms of Use",
        requiresGemmaNotice: true,
        isReranker: false,
        ready: true,
        downloading: false,
        diskBytes: 189 * 1024 * 1024,
      },
      {
        slot: "reranker_quality",
        modelId: "builtin:bge-m3-zeroshot-v2-q8",
        displayName: "bge-m3-zeroshot-v2.0 (INT8)",
        repoId: "23donge/bge-m3-zeroshot-v2.0-onnx-int8",
        dim: 0,
        approxSizeMb: 545,
        license: "MIT",
        requiresGemmaNotice: false,
        isReranker: true,
        ready: false,
        downloading: false,
        diskBytes: 0,
      },
    ],
    ...overrides,
  };
}

function renderSection() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <SemanticSettingsSection onToast={vi.fn()} />
    </QueryClientProvider>,
  );
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  h.semanticGetOverview.mockReset().mockRejectedValue(new Error("fallback"));
  h.embeddingGetStatus.mockReset().mockResolvedValue(makeStatus());
  h.semanticSetPreset.mockReset().mockResolvedValue(makeOverview());
  h.semanticSetRerankerEnabled.mockReset().mockResolvedValue(makeOverview());
  h.semanticDownloadModel.mockReset().mockResolvedValue(undefined);
  h.semanticDeleteModel.mockReset().mockResolvedValue(makeOverview());
  h.semanticRebuildIndex.mockReset().mockResolvedValue(makeOverview());
  h.getSetting.mockReset().mockResolvedValue("90");
});

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage("en");
});

describe("SemanticSettingsSection", () => {
  it("localizes structured lastError strings in the active language", async () => {
    await i18n.changeLanguage("zh");
    h.embeddingGetStatus.mockResolvedValue(
      makeStatus({
        lastError: "embeddingModelLoadFailed: corrupt onnx weights",
      }),
    );

    const { getByRole } = renderSection();
    await waitFor(() => {
      expect(getByRole("alert").textContent).toBe(
        i18n.t("error.embeddingModelLoadFailed", {
          detail: "corrupt onnx weights",
        }),
      );
    });
  });

  it("falls back safely to legacy raw lastError strings", async () => {
    await i18n.changeLanguage("zh");
    h.embeddingGetStatus.mockResolvedValue(
      makeStatus({
        lastError: "legacy raw error message",
      }),
    );

    const { getByRole } = renderSection();
    await waitFor(() => {
      expect(getByRole("alert").textContent).toBe("legacy raw error message");
    });
  });

  it("shows Gemma Terms of Use and Download CTA when Balanced model is not downloaded", async () => {
    h.semanticGetOverview.mockResolvedValue(
      makeOverview({ modelReady: false, totalDiskBytes: 0 }),
    );
    const { getByText, getByRole } = renderSection();
    await waitFor(() => {
      expect(getByText(/Gemma Terms of Use/i)).toBeTruthy();
    });
    const btn = getByRole("button", { name: /Download model/i });
    fireEvent.click(btn);
    await waitFor(() => {
      expect(h.semanticDownloadModel).toHaveBeenCalledWith("base_balanced");
    });
  });

  it("prompts 1-click rebuild when switching dimensions (needsRebuild=true)", async () => {
    h.semanticGetOverview.mockResolvedValue(
      makeOverview({
        preset: "speed",
        modelId: "builtin:minilm-l12-v2-q8",
        dim: 384,
        needsRebuild: true,
        previousIndexedModelId: "builtin:embeddinggemma-300m-q4",
        previousIndexedCount: 42,
        previousIndexedDim: 768,
      }),
    );
    const { getByRole } = renderSection();
    const rebuildBtn = await waitFor(() =>
      getByRole("button", { name: /Rebuild vector index/i }),
    );
    fireEvent.click(rebuildBtn);
    await waitFor(() => {
      expect(h.semanticRebuildIndex).toHaveBeenCalledTimes(1);
    });
  });

  it("switches Balanced -> Quality without rebuild and shows shared-index confirmation", async () => {
    const qualityOverview = makeOverview({
      preset: "quality",
      rerankerEnabled: true,
      rerankerReady: false,
      needsRebuild: false,
    });
    h.semanticGetOverview.mockResolvedValueOnce(makeOverview());
    h.semanticGetOverview.mockResolvedValue(qualityOverview);
    h.semanticSetPreset.mockResolvedValue(qualityOverview);
    const { getByRole, getByText } = renderSection();
    const qualityBtn = await waitFor(() =>
      getByRole("button", { name: /Quality/i }),
    );
    fireEvent.click(qualityBtn);
    await waitFor(() => {
      expect(h.semanticSetPreset).toHaveBeenCalledWith("quality");
      expect(getByText(/share the same 768d base index/i)).toBeTruthy();
      expect(getByRole("button", { name: /Download reranker/i })).toBeTruthy();
    });
  });

  it("keeps Model & Storage Management collapsed by default and supports deleting cache", async () => {
    h.semanticGetOverview.mockResolvedValue(makeOverview());
    const { getByRole, queryByRole } = renderSection();
    const trigger = await waitFor(() =>
      getByRole("button", { name: /Model & storage management/i }),
    );
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(queryByRole("button", { name: /Delete cache/i })).toBeNull();

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(trigger.getAttribute("aria-controls")).toBe("semantic-models-panel");
    const delBtn = getByRole("button", { name: /Delete cache/i });
    fireEvent.click(delBtn);
    await waitFor(() => {
      expect(h.semanticDeleteModel).toHaveBeenCalledWith("base_balanced");
    });
  });

  it("hides uninstalled legacy_e5 in model list and retries reranker download on quality error", async () => {
    h.semanticGetOverview.mockResolvedValue(
      makeOverview({
        preset: "quality",
        modelReady: true,
        rerankerEnabled: true,
        rerankerReady: false,
        lastError: "embeddingDownloadHttpFailed: HTTP 404 (model.onnx)",
        models: [
          ...makeOverview().models,
          {
            slot: "legacy_e5",
            modelId: "builtin:multilingual-e5-small-q8",
            displayName: "multilingual-e5-small (INT8, Legacy)",
            repoId: "intfloat/multilingual-e5-small",
            dim: 384,
            approxSizeMb: 118,
            license: "MIT",
            requiresGemmaNotice: false,
            isReranker: false,
            ready: false,
            downloading: false,
            diskBytes: 0,
          },
        ],
      }),
    );
    const { getByRole, queryByText } = renderSection();
    const retryBtn = await waitFor(() =>
      getByRole("button", { name: /Retry/i }),
    );
    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(h.semanticDownloadModel).toHaveBeenCalledWith("reranker_quality");
    });

    const trigger = getByRole("button", {
      name: /Model & storage management/i,
    });
    fireEvent.click(trigger);
    expect(queryByText(/multilingual-e5-small/i)).toBeNull();
  });
});
