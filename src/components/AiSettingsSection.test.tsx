// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudTtsModelsResult } from "../api";
import i18n from "../i18n";
import type { AiRoutingConfig } from "../types";
import AiSettingsSection, {
  clampTimelineSummaryMaxArticles,
} from "./AiSettingsSection";

const h = vi.hoisted(() => {
  const config: AiRoutingConfig = {
    strong: {
      provider: "anthropic",
      apiKey: "sk-test",
      model: "",
      baseUrl: "",
    },
    fastEnabled: false,
    fast: {
      provider: "ollama",
      apiKey: "",
      model: "qwen2.5:7b",
      baseUrl: "http://127.0.0.1:11434/v1",
    },
    taskRoutes: {},
    monthlyLimitUsd: 8,
    warnPct: 80,
    exceededPolicy: "block",
  };

  return {
    config,
    getAiRoutingConfig: vi.fn(async () => config),
    saveAiRoutingConfig: vi.fn(async () => {}),
    getAiUsageSummary: vi.fn(async () => ({
      periodLabel: "2026-12",
      totalRequests: 3,
      localRequests: 1,
      totalInputTokens: 1200,
      totalOutputTokens: 300,
      cloudEstimatedUsd: 3.42,
      monthlyLimitUsd: 8,
      warnPct: 80,
      exceededPolicy: "block" as const,
      byTask: [],
    })),
    detectOllamaModels: vi.fn(async () => [
      {
        name: "qwen2.5:7b",
        sizeBytes: 4_700_000_000,
        parameterSize: "7B",
        family: "qwen2",
      },
    ]),
    testAi: vi.fn(async () => ({
      model: "qwen2.5:7b",
      baseUrl: "",
      latencyMs: 92,
      reply: "ok",
    })),
    getSetting: vi.fn(async (_key: string): Promise<string | null> => null),
    setSetting: vi.fn(async (_key: string, _value: string) => {}),
    synthesizeTtsSpeech: vi.fn(async (_text: string) => ({
      mimeType: "audio/mpeg",
      audioBase64: "SUQzAw==",
    })),
    fetchCloudTtsModels: vi.fn(
      async (_input: unknown): Promise<CloudTtsModelsResult> => ({
        provider: "openai_compat",
        models: [
          { id: "tts-1", label: "tts-1", detail: "openai" },
          { id: "gpt-4o-mini-tts", label: "gpt-4o-mini-tts", detail: "openai" },
        ],
        voices: [],
      }),
    ),
    defaultSummaryPrompt: vi.fn(async () => "default"),
    reportError: vi.fn(),
  };
});

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getAiRoutingConfig: h.getAiRoutingConfig,
    saveAiRoutingConfig: h.saveAiRoutingConfig,
    getAiUsageSummary: h.getAiUsageSummary,
    detectOllamaModels: h.detectOllamaModels,
    testAi: h.testAi,
    getSetting: h.getSetting,
    setSetting: h.setSetting,
    synthesizeTtsSpeech: h.synthesizeTtsSpeech,
    fetchCloudTtsModels: h.fetchCloudTtsModels,
    defaultSummaryPrompt: h.defaultSummaryPrompt,
  };
});

vi.mock("../toast", () => ({
  toast: { error: vi.fn() },
  reportError: (...args: unknown[]) => h.reportError(...args),
}));

function renderSection() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <AiSettingsSection onToast={() => {}} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  h.config.strong = {
    provider: "anthropic",
    apiKey: "sk-test",
    model: "",
    baseUrl: "",
  };
  h.config.fast = {
    provider: "ollama",
    apiKey: "",
    model: "qwen2.5:7b",
    baseUrl: "http://127.0.0.1:11434/v1",
  };
  h.config.fastEnabled = false;
  h.config.monthlyLimitUsd = 8;
  h.config.exceededPolicy = "block";
  h.getAiRoutingConfig.mockImplementation(async () => ({ ...h.config }));
  h.saveAiRoutingConfig.mockClear();
  h.detectOllamaModels.mockClear();
  h.setSetting.mockClear();
  h.synthesizeTtsSpeech.mockReset().mockResolvedValue({
    mimeType: "audio/mpeg",
    audioBase64: "SUQzAw==",
  });
  h.fetchCloudTtsModels.mockReset().mockResolvedValue({
    provider: "openai_compat",
    models: [
      { id: "tts-1", label: "tts-1", detail: "openai" },
      { id: "gpt-4o-mini-tts", label: "gpt-4o-mini-tts", detail: "openai" },
    ],
    voices: [],
  });
});

afterEach(cleanup);

describe("AiSettingsSection", () => {
  it("allows testing an Ollama slot with an empty API key", async () => {
    const { container } = renderSection();
    const provider = await waitFor(() => {
      const el = container.querySelector<HTMLSelectElement>(
        "#ai-strong-provider",
      );
      expect(el).not.toBeNull();
      return el!;
    });

    fireEvent.change(provider, { target: { value: "ollama" } });

    const key = container.querySelector<HTMLInputElement>("#ai-strong-apikey")!;
    expect(key.value).toBe("");
    const testBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === i18n.t("settings.advanced.aiTest"),
    )!;
    expect(testBtn.disabled).toBe(false);

    fireEvent.click(testBtn);
    await waitFor(() => expect(h.testAi).toHaveBeenCalled());
    expect(h.testAi).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "ollama", apiKey: "" }),
    );
  });

  it("expands and collapses the Fast slot form with the toggle", async () => {
    const { container } = renderSection();
    const toggle = await waitFor(() => {
      const el = container.querySelector<HTMLInputElement>("#ai-fast-toggle");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(container.querySelector("#ai-fast-provider")).toBeNull();

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(container.querySelector("#ai-fast-provider")).not.toBeNull(),
    );

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(container.querySelector("#ai-fast-provider")).toBeNull(),
    );
  });

  it("persists the monthly budget limit on blur", async () => {
    const { container } = renderSection();
    await waitFor(() =>
      expect(
        container.querySelector<HTMLInputElement>('input[type="number"]'),
      ).not.toBeNull(),
    );
    const limit = container.querySelector<HTMLInputElement>(
      'input[type="number"]',
    )!;
    expect(limit.value).toBe("8");

    fireEvent.change(limit, { target: { value: "20" } });
    fireEvent.blur(limit);

    await waitFor(() =>
      expect(h.saveAiRoutingConfig).toHaveBeenCalledWith(
        expect.objectContaining({ monthlyLimitUsd: 20 }),
      ),
    );
  });

  it("shows the empty-ledger message when nothing was recorded", async () => {
    h.getAiUsageSummary.mockImplementationOnce(async () => ({
      periodLabel: "2026-12",
      totalRequests: 0,
      localRequests: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      cloudEstimatedUsd: 0,
      monthlyLimitUsd: 8,
      warnPct: 80,
      exceededPolicy: "block" as const,
      byTask: [],
    }));
    const { container } = renderSection();
    await waitFor(() =>
      expect(container.textContent).toContain(
        i18n.t("settings.ai.budgetEmpty"),
      ),
    );
  });

  it("guides the user to configure a local model when fallback has none", async () => {
    h.config.strong = {
      provider: "anthropic",
      apiKey: "sk-test",
      model: "",
      baseUrl: "",
    };
    h.config.fast = {
      provider: "openai",
      apiKey: "sk-test",
      model: "",
      baseUrl: "",
    };
    h.config.exceededPolicy = "fallback_local";
    const { container } = renderSection();
    await waitFor(() =>
      expect(container.textContent).toContain(
        i18n.t("settings.ai.budgetPolicyFallbackHint"),
      ),
    );
  });

  it("does not overwrite prompt text typed before settings finish loading", async () => {
    // Hold the init read open so the user can type and save first.
    let release: (v: string | null) => void = () => {};
    const pending = new Promise<string | null>((res) => {
      release = res;
    });
    h.getSetting.mockImplementation(async (key: string) => {
      if (key === "ai_summary_prompt") return pending;
      return null;
    });
    const { container } = renderSection();
    const area = await waitFor(() => {
      const el =
        container.querySelector<HTMLTextAreaElement>(".ai-prompt-input");
      expect(el).not.toBeNull();
      return el!;
    });

    // User types B and blurs before the init callback returns.
    fireEvent.change(area, { target: { value: "B" } });
    fireEvent.blur(area);
    await waitFor(() =>
      expect(h.setSetting).toHaveBeenCalledWith("ai_summary_prompt", "B"),
    );

    // Init finally returns A: it must not revert the text or baseline.
    release("A");
    // Let the init promise chain (and any state update it triggers) settle.
    await new Promise((r) => setTimeout(r, 20));
    expect(area.value).toBe("B");
    // Blur again: text already matches the saved baseline, no second write.
    fireEvent.blur(area);
    await new Promise((r) => setTimeout(r, 0));
    expect(h.setSetting).toHaveBeenCalledTimes(1);
  });

  it("saves an explicit clear typed before settings finish loading", async () => {
    // The stored prompt is "A" but the init read has not returned yet, so the
    // component's baseline is unknown rather than "" — clearing the field and
    // blurring must persist the empty string, not silently match the baseline.
    let release: (v: string | null) => void = () => {};
    const pending = new Promise<string | null>((res) => {
      release = res;
    });
    h.getSetting.mockImplementation(async (key: string) => {
      if (key === "ai_summary_prompt") return pending;
      return null;
    });
    const { container } = renderSection();
    const area = await waitFor(() => {
      const el =
        container.querySelector<HTMLTextAreaElement>(".ai-prompt-input");
      expect(el).not.toBeNull();
      return el!;
    });

    fireEvent.change(area, { target: { value: "" } });
    fireEvent.blur(area);
    await waitFor(() =>
      expect(h.setSetting).toHaveBeenCalledWith("ai_summary_prompt", ""),
    );

    // The late init result must not resurrect "A" over the explicit clear.
    release("A");
    await new Promise((r) => setTimeout(r, 20));
    expect(area.value).toBe("");
    expect(h.setSetting).toHaveBeenCalledTimes(1);
  });

  it("saves a clear typed over unsaved text before settings finish loading", async () => {
    // The reported sequence: type "B", then clear the field, then blur — all
    // before the init read returns "A". The blur must still write "".
    let release: (v: string | null) => void = () => {};
    const pending = new Promise<string | null>((res) => {
      release = res;
    });
    h.getSetting.mockImplementation(async (key: string) => {
      if (key === "ai_summary_prompt") return pending;
      return null;
    });
    const { container } = renderSection();
    const area = await waitFor(() => {
      const el =
        container.querySelector<HTMLTextAreaElement>(".ai-prompt-input");
      expect(el).not.toBeNull();
      return el!;
    });

    fireEvent.change(area, { target: { value: "B" } });
    fireEvent.change(area, { target: { value: "" } });
    fireEvent.blur(area);
    await waitFor(() =>
      expect(h.setSetting).toHaveBeenCalledWith("ai_summary_prompt", ""),
    );

    release("A");
    await new Promise((r) => setTimeout(r, 20));
    expect(area.value).toBe("");
  });

  it("keeps the prompt baseline on a failed save so the text can be resubmitted", async () => {
    h.setSetting.mockRejectedValueOnce(new Error("write failed"));
    const { container } = renderSection();
    const area = await waitFor(() => {
      const el =
        container.querySelector<HTMLTextAreaElement>(".ai-prompt-input");
      expect(el).not.toBeNull();
      return el!;
    });

    fireEvent.change(area, { target: { value: "Be brief" } });
    fireEvent.blur(area);
    // First save fails; the baseline must not move.
    await waitFor(() => expect(h.setSetting).toHaveBeenCalledTimes(1));

    // The same unchanged text blurred again must resubmit rather than compare
    // equal to a baseline that was never persisted.
    fireEvent.blur(area);
    await waitFor(() => expect(h.setSetting).toHaveBeenCalledTimes(2));
    expect(h.setSetting).toHaveBeenLastCalledWith(
      "ai_summary_prompt",
      "Be brief",
    );
  });

  it("probes Ollama as soon as the provider switches to it", async () => {
    const { container } = renderSection();
    const provider = await waitFor(() => {
      const el = container.querySelector<HTMLSelectElement>(
        "#ai-strong-provider",
      );
      expect(el).not.toBeNull();
      return el!;
    });
    h.detectOllamaModels.mockClear();
    fireEvent.change(provider, { target: { value: "ollama" } });
    await waitFor(() => expect(h.detectOllamaModels).toHaveBeenCalled());
  });

  it("renders compact Auto fallback summary and isolates Cloud, Local, and OS modes", async () => {
    await i18n.changeLanguage("en");
    h.getSetting.mockImplementation(async (key: string) =>
      key === "tts_mode" ? "auto" : null,
    );

    const { container } = renderSection();
    const modeSelect = await waitFor(() => {
      const el = container.querySelector<HTMLSelectElement>("#ai-tts-mode");
      expect(el).not.toBeNull();
      return el!;
    });

    // Auto mode: ONLY compact fallback summary, no Cloud form and no Local NeuTTS panel
    expect(
      container.querySelector('[data-testid="tts-auto-summary"]'),
    ).not.toBeNull();
    expect(container.querySelector("#ai-tts-apikey")).toBeNull();
    expect(container.querySelector("#local-tts-panel")).toBeNull();

    // Quick-jump to Cloud mode
    fireEvent.click(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="tts-auto-jump-cloud"]',
      )!,
    );
    await waitFor(() =>
      expect(h.setSetting).toHaveBeenCalledWith("tts_mode", "cloud"),
    );
    expect(container.querySelector("#ai-tts-apikey")).not.toBeNull();
    expect(container.querySelector("#local-tts-panel")).toBeNull();
    expect(
      container.querySelector('[data-testid="tts-auto-summary"]'),
    ).toBeNull();

    // Switch to OS mode: hides both Cloud and Local forms
    fireEvent.change(modeSelect, { target: { value: "os" } });
    await waitFor(() =>
      expect(h.setSetting).toHaveBeenCalledWith("tts_mode", "os"),
    );
    expect(container.querySelector("#ai-tts-apikey")).toBeNull();
    expect(container.querySelector("#local-tts-panel")).toBeNull();
    expect(
      container.querySelector('[data-testid="tts-auto-summary"]'),
    ).toBeNull();

    // Switch to Local mode: shows ONLY LocalTtsSettingsPanel
    fireEvent.change(modeSelect, { target: { value: "local" } });
    await waitFor(() =>
      expect(h.setSetting).toHaveBeenCalledWith("tts_mode", "local"),
    );
    expect(container.querySelector("#local-tts-panel")).not.toBeNull();
    expect(container.querySelector("#ai-tts-apikey")).toBeNull();
  });

  it("loads and persists Spoken Briefing TTS settings with masked API key reveal and OpenAI inheritance indicator", async () => {
    await i18n.changeLanguage("en");
    h.config.strong = {
      provider: "openai",
      apiKey: "sk-openai-main",
      model: "gpt-4o",
      baseUrl: "https://api.openai.com/v1",
    };
    const stored: Record<string, string> = {
      tts_mode: "cloud",
      tts_api_key: "",
      tts_base_url: "",
      tts_model: "tts-1-hd",
      tts_voice: "nova",
    };
    h.getSetting.mockImplementation(async (key: string) => stored[key] ?? null);

    const { container } = renderSection();
    const keyInput = await waitFor(() => {
      const el = container.querySelector<HTMLInputElement>("#ai-tts-apikey");
      expect(el).not.toBeNull();
      return el!;
    });

    // Shows OpenAI inheritance status when tts_api_key is blank and Primary is OpenAI
    expect(
      container.querySelector("#briefing-tts-section")?.textContent,
    ).toContain("inherited from Primary OpenAI provider");
    expect(keyInput.type).toBe("password");

    // Reveal toggle flips password -> text
    const revealBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show API key"]',
    );
    expect(revealBtn).not.toBeNull();
    fireEvent.click(revealBtn!);
    expect(keyInput.type).toBe("text");

    // Updating tts_api_key, tts_voice, and tts_mode persists to SQLite
    fireEvent.change(keyInput, { target: { value: "sk-tts-dedicated" } });
    fireEvent.blur(keyInput);
    await waitFor(() =>
      expect(h.setSetting).toHaveBeenCalledWith(
        "tts_api_key",
        "sk-tts-dedicated",
      ),
    );

    const voiceInput =
      container.querySelector<HTMLInputElement>("#ai-tts-voice")!;
    fireEvent.change(voiceInput, { target: { value: "shimmer" } });
    fireEvent.blur(voiceInput);
    await waitFor(() =>
      expect(h.setSetting).toHaveBeenCalledWith("tts_voice", "shimmer"),
    );

    const modeSelect =
      container.querySelector<HTMLSelectElement>("#ai-tts-mode")!;
    fireEvent.change(modeSelect, { target: { value: "auto" } });
    await waitFor(() =>
      expect(h.setSetting).toHaveBeenCalledWith("tts_mode", "auto"),
    );
  });

  it("isolates Fish Audio settings, fetches Fish Audio voices, and tests voice with uncommitted persistence and Blob URL cleanup", async () => {
    await i18n.changeLanguage("en");
    h.getSetting.mockImplementation(async (key: string) =>
      key === "tts_mode" ? "cloud" : null,
    );
    h.fetchCloudTtsModels.mockResolvedValueOnce({
      provider: "fish_audio",
      models: [
        { id: "s1", label: "s1", detail: "Fish Audio native TTS engine" },
        {
          id: "speech-1.6",
          label: "speech-1.6",
          detail: "Fish Audio native TTS engine",
        },
      ],
      voices: [
        {
          id: "ref-voice-99",
          label: "Narrator Pro",
          detail: "en · studio",
        },
      ],
    });

    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    const createObjectURL = vi.fn(() => "blob:tts-test-1");
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: createObjectURL,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: revokeObjectURL,
    });

    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, "play")
      .mockResolvedValue(undefined);
    const pauseSpy = vi
      .spyOn(HTMLMediaElement.prototype, "pause")
      .mockImplementation(() => {});

    try {
      const { container, unmount } = renderSection();
      const providerSelect = await waitFor(() => {
        const el = container.querySelector<HTMLSelectElement>(
          "#ai-tts-cloud-provider",
        );
        expect(el).not.toBeNull();
        return el!;
      });

      // Default provider is OpenAI-compatible; Fish Audio fields are not shown
      expect(providerSelect.value).toBe("openai_compat");
      expect(container.querySelector("#ai-tts-apikey")).not.toBeNull();
      expect(container.querySelector("#ai-tts-fish-apikey")).toBeNull();

      // Switch to Fish Audio: OpenAI-compatible fields disappear, Fish Audio fields appear
      fireEvent.change(providerSelect, { target: { value: "fish_audio" } });
      await waitFor(() =>
        expect(h.setSetting).toHaveBeenCalledWith(
          "tts_cloud_provider",
          "fish_audio",
        ),
      );

      const ttsSection = container.querySelector("#briefing-tts-section")!;
      expect(container.querySelector("#ai-tts-apikey")).toBeNull();
      expect(container.querySelector("#ai-tts-voice")).toBeNull();
      expect(container.querySelector("#ai-tts-fish-apikey")).not.toBeNull();
      expect(ttsSection.textContent).toContain("api.fish.audio/v1");
      expect(ttsSection.textContent).toContain("/v1/tts");
      expect(ttsSection.textContent).not.toContain("compat/v1");
      expect(ttsSection.textContent).not.toContain("alloy");

      const testBtn =
        container.querySelector<HTMLButtonElement>("#ai-tts-test")!;
      // Disabled when no Fish Audio key is entered (never inherits OpenAI key)
      expect(testBtn.disabled).toBe(true);

      // Type uncommitted Fish Audio values without blurring
      const keyInput = container.querySelector<HTMLInputElement>(
        "#ai-tts-fish-apikey",
      )!;
      const baseInput = container.querySelector<HTMLInputElement>(
        "#ai-tts-fish-baseurl",
      )!;
      const modelSelect =
        container.querySelector<HTMLSelectElement>("#ai-tts-fish-model")!;
      const refInput = container.querySelector<HTMLInputElement>(
        "#ai-tts-fish-reference-id",
      )!;

      fireEvent.change(keyInput, { target: { value: "  fish-secret  " } });
      fireEvent.change(baseInput, {
        target: { value: "https://api.fish.audio/v1" },
      });
      fireEvent.change(modelSelect, { target: { value: "speech-1.6" } });

      // Fetch Fish Audio voices and pick one from the fetched list
      const fetchVoicesBtn = container.querySelector<HTMLButtonElement>(
        "#ai-tts-fish-fetch-voices",
      )!;
      fireEvent.click(fetchVoicesBtn);
      const voicePicker = await waitFor(() => {
        const el = container.querySelector<HTMLSelectElement>(
          "#ai-tts-fish-fetched-voices",
        );
        expect(el).not.toBeNull();
        return el!;
      });
      expect(h.fetchCloudTtsModels).toHaveBeenCalledWith({
        provider: "fish_audio",
        apiKey: "fish-secret",
        baseUrl: "https://api.fish.audio/v1",
      });
      fireEvent.change(voicePicker, { target: { value: "ref-voice-99" } });
      expect(refInput.value).toBe("ref-voice-99");

      expect(testBtn.disabled).toBe(false);
      fireEvent.click(testBtn);

      await waitFor(() =>
        expect(h.synthesizeTtsSpeech).toHaveBeenCalledWith(
          i18n.t("settings.ai.ttsTestSample"),
        ),
      );
      expect(h.setSetting).toHaveBeenCalledWith(
        "tts_cloud_provider",
        "fish_audio",
      );
      expect(h.setSetting).toHaveBeenCalledWith(
        "tts_fish_api_key",
        "fish-secret",
      );
      expect(h.setSetting).toHaveBeenCalledWith(
        "tts_fish_base_url",
        "https://api.fish.audio/v1",
      );
      expect(h.setSetting).toHaveBeenCalledWith("tts_fish_model", "speech-1.6");
      expect(h.setSetting).toHaveBeenCalledWith(
        "tts_fish_reference_id",
        "ref-voice-99",
      );
      // Must not overwrite OpenAI-compatible settings
      expect(h.setSetting).not.toHaveBeenCalledWith(
        "tts_api_key",
        "fish-secret",
      );
      expect(h.setSetting).not.toHaveBeenCalledWith(
        "tts_voice",
        "ref-voice-99",
      );

      await waitFor(() =>
        expect(ttsSection.querySelector(".ai-test-ok")?.textContent).toMatch(
          /Voice ready \(\d+ ms\)/,
        ),
      );
      expect(playSpy).toHaveBeenCalled();
      expect(createObjectURL).toHaveBeenCalledTimes(1);

      // Unmount revokes the active Blob URL cleanly
      unmount();
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:tts-test-1");
    } finally {
      playSpy.mockRestore();
      pauseSpy.mockRestore();
      Object.defineProperty(URL, "createObjectURL", {
        configurable: true,
        value: originalCreateObjectURL,
      });
      Object.defineProperty(URL, "revokeObjectURL", {
        configurable: true,
        value: originalRevokeObjectURL,
      });
    }
  });

  it("fetches OpenAI-compatible TTS models and applies the selected model", async () => {
    await i18n.changeLanguage("en");
    h.getSetting.mockImplementation(async (key: string) =>
      key === "tts_mode" ? "cloud" : null,
    );

    const { container } = renderSection();
    const keyInput = await waitFor(() => {
      const el = container.querySelector<HTMLInputElement>("#ai-tts-apikey");
      expect(el).not.toBeNull();
      return el!;
    });

    fireEvent.change(keyInput, { target: { value: "sk-tts-live" } });
    fireEvent.click(
      container.querySelector<HTMLButtonElement>("#ai-tts-fetch-models")!,
    );

    const modelPicker = await waitFor(() => {
      const el = container.querySelector<HTMLSelectElement>(
        "#ai-tts-fetched-models",
      );
      expect(el).not.toBeNull();
      return el!;
    });
    expect(h.fetchCloudTtsModels).toHaveBeenCalledWith({
      provider: "openai_compat",
      apiKey: "sk-tts-live",
      baseUrl: "",
    });

    fireEvent.change(modelPicker, { target: { value: "gpt-4o-mini-tts" } });
    expect(
      container.querySelector<HTMLInputElement>("#ai-tts-model")!.value,
    ).toBe("gpt-4o-mini-tts");
    await waitFor(() =>
      expect(h.setSetting).toHaveBeenCalledWith("tts_model", "gpt-4o-mini-tts"),
    );
  });

  it("migrates legacy api.fish.audio/compat/v1 settings to Fish Audio provider without carrying alloy", async () => {
    await i18n.changeLanguage("en");
    const stored: Record<string, string> = {
      tts_mode: "cloud",
      tts_api_key: "legacy-fish-key",
      tts_base_url: "https://api.fish.audio/compat/v1",
      tts_model: "tts-1",
      tts_voice: "alloy",
    };
    h.getSetting.mockImplementation(async (key: string) => stored[key] ?? null);

    const { container } = renderSection();
    const fishKey = await waitFor(() => {
      const el = container.querySelector<HTMLInputElement>(
        "#ai-tts-fish-apikey",
      );
      expect(el).not.toBeNull();
      return el!;
    });

    expect(
      container.querySelector<HTMLSelectElement>("#ai-tts-cloud-provider")!
        .value,
    ).toBe("fish_audio");
    expect(fishKey.value).toBe("legacy-fish-key");
    expect(
      container.querySelector<HTMLInputElement>("#ai-tts-fish-baseurl")!.value,
    ).toBe("");
    const migratedModelInput =
      container.querySelector<HTMLInputElement>("#ai-tts-fish-model")!;
    expect(migratedModelInput.value).toBe("");
    expect(migratedModelInput.placeholder).toBe("s1");
    expect(
      container.querySelector<HTMLInputElement>("#ai-tts-fish-reference-id")!
        .value,
    ).toBe("");
  });

  it("displays an error status when Cloud TTS voice test fails", async () => {
    await i18n.changeLanguage("en");
    h.getSetting.mockImplementation(async (key: string) =>
      key === "tts_mode" ? "cloud" : null,
    );
    h.synthesizeTtsSpeech.mockRejectedValueOnce(
      new Error("HTTP 401 Unauthorized: invalid key"),
    );

    const { container } = renderSection();
    const keyInput = await waitFor(() => {
      const el = container.querySelector<HTMLInputElement>("#ai-tts-apikey");
      expect(el).not.toBeNull();
      return el!;
    });

    fireEvent.change(keyInput, { target: { value: "bad-key" } });
    fireEvent.click(
      container.querySelector<HTMLButtonElement>("#ai-tts-test")!,
    );

    await waitFor(() =>
      expect(
        container.querySelector("#briefing-tts-section .ai-test-err")
          ?.textContent,
      ).toContain("HTTP 401 Unauthorized: invalid key"),
    );
  });

  it("parses and clamps timeline_summary_max_articles identically to Rust i64 parsing", () => {
    expect(clampTimelineSummaryMaxArticles(null)).toBe(50);
    expect(clampTimelineSummaryMaxArticles(undefined)).toBe(50);
    expect(clampTimelineSummaryMaxArticles("")).toBe(50);
    expect(clampTimelineSummaryMaxArticles("invalid")).toBe(50);
    expect(clampTimelineSummaryMaxArticles("80abc")).toBe(50);
    expect(clampTimelineSummaryMaxArticles(" 120 ")).toBe(120);
    expect(clampTimelineSummaryMaxArticles("+75")).toBe(75);
    expect(clampTimelineSummaryMaxArticles("0")).toBe(10);
    expect(clampTimelineSummaryMaxArticles("-25")).toBe(10);
    expect(clampTimelineSummaryMaxArticles("999")).toBe(200);
    // Exact i64 boundaries clamp to MIN / MAX.
    expect(clampTimelineSummaryMaxArticles("-9223372036854775808")).toBe(10);
    expect(clampTimelineSummaryMaxArticles("9223372036854775807")).toBe(200);
    // Beyond i64 boundaries fall back to default (50), matching Rust str::parse::<i64>().
    expect(clampTimelineSummaryMaxArticles("9223372036854775808")).toBe(50);
    expect(clampTimelineSummaryMaxArticles("99999999999999999999")).toBe(50);
    expect(clampTimelineSummaryMaxArticles("-9223372036854775809")).toBe(50);
    expect(clampTimelineSummaryMaxArticles("-99999999999999999999")).toBe(50);
  });

  it("persists 50 when user drags before delayed getSetting resolves with 120 and releases back to 50", async () => {
    let release: (v: string | null) => void = () => {};
    const pending = new Promise<string | null>((res) => {
      release = res;
    });
    h.getSetting.mockImplementation(async (key: string) => {
      if (key === "timeline_summary_max_articles") return pending;
      return null;
    });

    const { container } = renderSection();
    const slider = await waitFor(() => {
      const el = container.querySelector<HTMLInputElement>(
        "#ai-timeline-summary-limit",
      );
      expect(el).not.toBeNull();
      return el!;
    });

    // User starts dragging before getSetting resolves.
    fireEvent.change(slider, { target: { value: "80" } });
    expect(slider.value).toBe("80");

    // Delayed getSetting returns stored DB value "120": UI stays at 80,
    // while saved baseline updates to 120.
    release("120");
    await new Promise((r) => setTimeout(r, 20));
    expect(slider.value).toBe("80");

    // User drags back to 50 and releases: must write 50 because DB still has 120.
    fireEvent.change(slider, { target: { value: "50" } });
    fireEvent.pointerUp(slider);
    await waitFor(() =>
      expect(h.setSetting).toHaveBeenCalledWith(
        "timeline_summary_max_articles",
        "50",
      ),
    );
  });

  it("does not clobber a persisted slider baseline when delayed getSetting resolves afterwards", async () => {
    let release: (v: string | null) => void = () => {};
    const pending = new Promise<string | null>((res) => {
      release = res;
    });
    h.getSetting.mockImplementation(async (key: string) => {
      if (key === "timeline_summary_max_articles") return pending;
      return null;
    });

    const { container } = renderSection();
    const slider = await waitFor(() => {
      const el = container.querySelector<HTMLInputElement>(
        "#ai-timeline-summary-limit",
      );
      expect(el).not.toBeNull();
      return el!;
    });

    // User drags and commits 80 before getSetting resolves.
    fireEvent.change(slider, { target: { value: "80" } });
    fireEvent.pointerUp(slider);
    await waitFor(() =>
      expect(h.setSetting).toHaveBeenCalledWith(
        "timeline_summary_max_articles",
        "80",
      ),
    );

    // Stale getSetting finally returns "120": must not revert UI or baseline.
    release("120");
    await new Promise((r) => setTimeout(r, 20));
    expect(slider.value).toBe("80");

    // Committing 80 again is a no-op; committing 120 writes to DB (not skipped).
    fireEvent.pointerUp(slider);
    await new Promise((r) => setTimeout(r, 10));
    expect(h.setSetting).toHaveBeenCalledTimes(1);

    fireEvent.change(slider, { target: { value: "120" } });
    fireEvent.pointerUp(slider);
    await waitFor(() =>
      expect(h.setSetting).toHaveBeenCalledWith(
        "timeline_summary_max_articles",
        "120",
      ),
    );
  });
});
