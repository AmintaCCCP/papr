// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import type { EmbeddingIndexStatus } from "../types";
import SemanticSettingsSection from "./SemanticSettingsSection";

const h = vi.hoisted(() => ({
  embeddingGetStatus: vi.fn(),
  getSetting: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    embeddingGetStatus: h.embeddingGetStatus,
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
  h.embeddingGetStatus.mockReset().mockResolvedValue(makeStatus());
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
      expect(getByRole("status").textContent).toBe(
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
      expect(getByRole("status").textContent).toBe("legacy raw error message");
    });
  });
});
