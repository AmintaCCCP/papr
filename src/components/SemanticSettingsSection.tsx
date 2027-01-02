import { useQuery, useQueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { errorText, persistedErrorText } from "../lib/errors";
import type {
  EmbeddingIndexStatus,
  SemanticModelSlot,
  SemanticModelStatus,
  SemanticOverviewStatus,
  SemanticPreset,
} from "../types";
import { Row, Segmented, Select, Toggle } from "./SettingsControls";
import "./SemanticSettingsSection.css";

const DEFAULT_MODELS: SemanticModelStatus[] = [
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
    ready: false,
    downloading: false,
    diskBytes: 0,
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
];

function legacyToOverview(
  legacy: EmbeddingIndexStatus,
): SemanticOverviewStatus {
  const isSpeed = legacy.modelId.includes("minilm");
  return {
    engine: legacy.engine,
    preset: isSpeed ? "speed" : "balanced",
    modelId: legacy.modelId,
    dim: isSpeed || legacy.modelId.includes("e5") ? 384 : 768,
    builtinSupported: legacy.builtinSupported,
    modelReady: legacy.modelReady,
    downloading: legacy.downloading,
    downloadingSlot: null,
    downloadPct: legacy.downloadPct,
    indexedCount: legacy.indexedCount,
    totalEligible: legacy.totalEligible,
    paused: legacy.paused,
    lastError: legacy.lastError ?? null,
    rerankerEnabled: false,
    rerankerReady: false,
    rerankerLoaded: false,
    needsRebuild: false,
    previousIndexedModelId: null,
    previousIndexedCount: 0,
    previousIndexedDim: null,
    totalDiskBytes: 0,
    models: DEFAULT_MODELS.map((m) =>
      m.slot === (isSpeed ? "base_speed" : "base_balanced")
        ? { ...m, ready: legacy.modelReady, downloading: legacy.downloading }
        : m,
    ),
  };
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 MB";
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  if (mb >= 10) return `${Math.round(mb)} MB`;
  return `${mb.toFixed(1)} MB`;
}

function activeBaseSlot(preset: SemanticPreset): SemanticModelSlot {
  return preset === "speed" ? "base_speed" : "base_balanced";
}

/** Dedicated Local Semantic Matching settings section:
 *  - 3-tier presets (Speed / Balanced / Quality) with on-demand local models
 *  - Context-aware single primary CTA banner (download / progress / rebuild / ready)
 *  - Progressive disclosure for Model & Storage Management and Advanced & Index Controls */
export default function SemanticSettingsSection({
  onToast,
}: {
  onToast: (m: string) => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();

  const [modelsOpen, setModelsOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const [sharedBaseHint, setSharedBaseHint] = useState(false);

  const overview = useQuery({
    queryKey: ["semantic-overview"],
    queryFn: async (): Promise<SemanticOverviewStatus> => {
      try {
        const res = await api.semanticGetOverview();
        if (res && typeof res === "object" && "preset" in res) {
          return res;
        }
      } catch {
        // Fall through to legacy embeddingGetStatus when running under
        // partial mocks or older test harnesses.
      }
      const legacy = await api.embeddingGetStatus();
      return legacyToOverview(legacy);
    },
    refetchInterval: (q) => (q.state.data?.downloading ? 1500 : false),
  });

  const scope = useQuery({
    queryKey: ["setting", "embedding_scope_days"],
    queryFn: () => api.getSetting("embedding_scope_days"),
  });

  const ollamaUrlQuery = useQuery({
    queryKey: ["setting", "embedding_ollama_url"],
    queryFn: () => api.getSetting("embedding_ollama_url"),
    enabled: overview.data?.engine === "ollama",
  });

  const ollamaModelQuery = useQuery({
    queryKey: ["setting", "embedding_ollama_model"],
    queryFn: () => api.getSetting("embedding_ollama_model"),
    enabled: overview.data?.engine === "ollama",
  });

  const [ollamaUrlDraft, setOllamaUrlDraft] = useState("");
  const [ollamaModelDraft, setOllamaModelDraft] = useState("");

  useEffect(() => {
    if (ollamaUrlQuery.data !== undefined) {
      setOllamaUrlDraft(ollamaUrlQuery.data ?? "http://127.0.0.1:11434");
    }
  }, [ollamaUrlQuery.data]);

  useEffect(() => {
    if (ollamaModelQuery.data !== undefined) {
      setOllamaModelDraft(ollamaModelQuery.data ?? "nomic-embed-text");
    }
  }, [ollamaModelQuery.data]);

  // Live download & index progress events from Tauri backend.
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    const download = listen<number>("embedding:download-progress", (event) => {
      qc.setQueryData<SemanticOverviewStatus>(["semantic-overview"], (old) =>
        old ? { ...old, downloading: true, downloadPct: event.payload } : old,
      );
    });
    const semanticDownload = listen<{ slot: SemanticModelSlot; pct: number }>(
      "semantic:download-progress",
      (event) => {
        qc.setQueryData<SemanticOverviewStatus>(["semantic-overview"], (old) =>
          old
            ? {
                ...old,
                downloading: true,
                downloadingSlot: event.payload.slot,
                downloadPct: event.payload.pct,
                models: old.models.map((m) => ({
                  ...m,
                  downloading: m.slot === event.payload.slot,
                })),
              }
            : old,
        );
      },
    );
    const overviewUpdated = listen<SemanticOverviewStatus>(
      "semantic:overview-updated",
      (event) => {
        qc.setQueryData<SemanticOverviewStatus>(
          ["semantic-overview"],
          event.payload,
        );
      },
    );
    const indexed = listen<EmbeddingIndexStatus>(
      "embedding:index-progress",
      (event) => {
        qc.setQueryData<SemanticOverviewStatus>(["semantic-overview"], (old) =>
          old && old.modelId === event.payload.modelId
            ? {
                ...old,
                indexedCount: event.payload.indexedCount,
                totalEligible: event.payload.totalEligible,
                paused: event.payload.paused,
                lastError: event.payload.lastError ?? null,
              }
            : old,
        );
      },
    );
    return () => {
      download.then((f) => f());
      semanticDownload.then((f) => f());
      overviewUpdated.then((f) => f());
      indexed.then((f) => f());
    };
  }, [qc]);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["semantic-overview"] });
    void qc.invalidateQueries({ queryKey: ["embedding-status"] });
    void qc.invalidateQueries({ queryKey: ["auto-tag-settings"] });
  };

  const runAction = async (
    action: () => Promise<SemanticOverviewStatus | unknown>,
    successToast?: string,
  ) => {
    setBusyAction(true);
    try {
      const result = await action();
      if (result && typeof result === "object" && "preset" in result) {
        qc.setQueryData(["semantic-overview"], result);
      }
      refresh();
      if (successToast) onToast(successToast);
    } catch (e) {
      onToast(errorText(e));
    } finally {
      setBusyAction(false);
    }
  };

  const data = overview.data;
  const engine = data?.engine ?? "builtin";
  const preset: SemanticPreset = data?.preset ?? "balanced";
  const builtinSupported = data?.builtinSupported ?? true;
  const scopeValue = scope.data ?? "90";
  const models = data?.models?.length ? data.models : DEFAULT_MODELS;
  const visibleModels = models.filter(
    (m) => m.slot !== "legacy_e5" || m.ready || m.diskBytes > 0,
  );

  const baseSlot = activeBaseSlot(preset);
  const baseModel =
    models.find((m) => m.slot === baseSlot) ?? DEFAULT_MODELS[1];
  const rerankerModel =
    models.find((m) => m.slot === "reranker_quality") ?? DEFAULT_MODELS[2];
  const downloadingModel = data?.downloadingSlot
    ? (models.find((m) => m.slot === data.downloadingSlot) ?? baseModel)
    : baseModel;

  const pct = Math.round(
    data?.indexedCount && data.totalEligible
      ? (data.indexedCount / data.totalEligible) * 100
      : 0,
  );
  const downloadPct = Math.max(
    0,
    Math.min(100, Math.round(data?.downloadPct ?? 0)),
  );

  const handleSelectPreset = (nextPreset: SemanticPreset) => {
    if (nextPreset === preset && engine === "builtin") return;
    const prevPreset = preset;
    const shared768 =
      (prevPreset === "balanced" && nextPreset === "quality") ||
      (prevPreset === "quality" && nextPreset === "balanced");
    setSharedBaseHint(shared768);
    void runAction(() => api.semanticSetPreset(nextPreset));
  };

  // Determine compact status pill state & copy.
  let pillTone: "ready" | "warn" | "idle" = "idle";
  let pillText = t("settings.ai.semanticStatusDisabled");
  if (engine === "disabled") {
    pillTone = "idle";
    pillText = t("settings.ai.semanticStatusDisabled");
  } else if (engine === "ollama") {
    pillTone = "ready";
    pillText = t("settings.ai.semanticStatusOllama", {
      model: ollamaModelDraft || data?.modelId || "ollama",
    });
  } else if (data?.downloading) {
    pillTone = "warn";
    pillText = t("settings.ai.semanticStatusDownloading", { pct: downloadPct });
  } else if (!data?.modelReady) {
    pillTone = "warn";
    pillText = t("settings.ai.semanticStatusDownloadNeeded");
  } else if (data.needsRebuild) {
    pillTone = "warn";
    pillText = t("settings.ai.semanticStatusRebuildNeeded");
  } else if (
    preset === "quality" &&
    data.rerankerEnabled &&
    !data.rerankerReady
  ) {
    pillTone = "warn";
    pillText = t("settings.ai.semanticStatusRerankerNeeded");
  } else {
    pillTone = "ready";
    pillText = t("settings.ai.semanticStatusReady", { dim: data.dim || 768 });
  }

  const scopeOptions = [
    { value: "90", label: t("settings.ai.semanticScope90d") },
    { value: "365", label: t("settings.ai.semanticScope365d") },
    { value: "0", label: t("settings.ai.semanticScopeAll") },
  ] as const;

  const presetCards: Array<{
    id: SemanticPreset;
    label: string;
    meta: string;
    desc: string;
    recommended?: boolean;
  }> = [
    {
      id: "speed",
      label: t("settings.ai.semanticPresetSpeed"),
      meta: t("settings.ai.semanticPresetSpeedMeta"),
      desc: t("settings.ai.semanticPresetSpeedDesc"),
    },
    {
      id: "balanced",
      label: t("settings.ai.semanticPresetBalanced"),
      meta: t("settings.ai.semanticPresetBalancedMeta"),
      desc: t("settings.ai.semanticPresetBalancedDesc"),
      recommended: true,
    },
    {
      id: "quality",
      label: t("settings.ai.semanticPresetQuality"),
      meta: t("settings.ai.semanticPresetQualityMeta"),
      desc: t("settings.ai.semanticPresetQualityDesc"),
    },
  ];

  // Context-aware primary banner renderer (strictly one focused state at a time).
  const renderActionBanner = () => {
    if (engine === "disabled") return null;

    // 1. Persisted runtime / download error -> localized error + Retry CTA
    if (data?.lastError) {
      return (
        <div className="semantic-banner">
          <div className="semantic-banner-row">
            <div className="semantic-banner-copy">
              <div className="semantic-banner-title" role="alert">
                {persistedErrorText(data.lastError, t)}
              </div>
            </div>
            <button
              type="button"
              className="s-btn"
              disabled={busyAction}
              onClick={() =>
                void runAction(() => {
                  if (!data.modelReady) {
                    return api.semanticDownloadModel(baseSlot);
                  }
                  if (
                    preset === "quality" &&
                    data.rerankerEnabled &&
                    !data.rerankerReady
                  ) {
                    return api.semanticDownloadModel("reranker_quality");
                  }
                  return api.semanticRebuildIndex();
                })
              }
            >
              {t("common.retry")}
            </button>
          </div>
        </div>
      );
    }

    // 2. Active download -> live progress bar
    if (engine === "builtin" && data?.downloading) {
      return (
        <div className="semantic-banner is-accent">
          <div className="semantic-banner-copy">
            <div className="semantic-banner-title" role="status">
              {t("settings.ai.semanticBannerDownloadingTitle", {
                model: downloadingModel.displayName,
                pct: downloadPct,
              })}
            </div>
            <div className="semantic-banner-desc">
              {t("settings.ai.semanticBannerDownloadingDesc")}
            </div>
          </div>
          <div className="semantic-progress-bar" aria-hidden="true">
            <span
              className="semantic-progress-fill"
              style={{ width: `${downloadPct}%` }}
            />
          </div>
        </div>
      );
    }

    // 3. Built-in base model not downloaded -> single primary Download CTA + license / Gemma ToU
    if (engine === "builtin" && builtinSupported && !data?.modelReady) {
      return (
        <div className="semantic-banner is-accent">
          <div className="semantic-banner-row">
            <div className="semantic-banner-copy">
              <div className="semantic-banner-title" role="status">
                {t("settings.ai.semanticBannerDownloadTitle", {
                  model: baseModel.displayName,
                  size: baseModel.approxSizeMb,
                })}
              </div>
              <div className="semantic-banner-desc">
                {t("settings.ai.semanticBannerDownloadDesc")}
              </div>
              <div className="semantic-banner-meta">
                {t("settings.ai.semanticBannerLicense", {
                  license: baseModel.license,
                })}
                {baseModel.requiresGemmaNotice
                  ? ` · ${t("settings.ai.semanticBannerGemmaNotice")}`
                  : ""}
              </div>
            </div>
            <button
              type="button"
              className="s-btn semantic-primary-btn"
              disabled={busyAction}
              onClick={() =>
                void runAction(() => api.semanticDownloadModel(baseSlot))
              }
            >
              {t("settings.ai.semanticDownload", {
                size: baseModel.approxSizeMb,
              })}
            </button>
          </div>
        </div>
      );
    }

    // 4. Dimension / model mismatch -> 1-click Rebuild CTA
    if (data?.needsRebuild) {
      return (
        <div className="semantic-banner is-accent">
          <div className="semantic-banner-row">
            <div className="semantic-banner-copy">
              <div className="semantic-banner-title" role="status">
                {t("settings.ai.semanticBannerRebuildTitle")}
              </div>
              <div className="semantic-banner-desc">
                {t("settings.ai.semanticBannerRebuildDesc", {
                  count: data.previousIndexedCount,
                  prevDim: data.previousIndexedDim ?? 384,
                  dim: data.dim,
                })}
              </div>
            </div>
            <button
              type="button"
              className="s-btn semantic-primary-btn"
              disabled={busyAction}
              onClick={() =>
                void runAction(
                  () => api.semanticRebuildIndex(),
                  t("settings.ai.semanticRebuildStartedToast"),
                )
              }
            >
              {t("settings.ai.semanticBannerRebuildCta")}
            </button>
          </div>
        </div>
      );
    }

    // 5. Quality preset ready on base 768d, but Stage-2 reranker not yet downloaded
    if (
      engine === "builtin" &&
      preset === "quality" &&
      data?.rerankerEnabled &&
      !data.rerankerReady
    ) {
      return (
        <div className="semantic-banner is-accent">
          <div className="semantic-banner-row">
            <div className="semantic-banner-copy">
              <div className="semantic-banner-title" role="status">
                {t("settings.ai.semanticBannerRerankerTitle", {
                  size: rerankerModel.approxSizeMb,
                })}
              </div>
              <div className="semantic-banner-desc">
                {t("settings.ai.semanticBannerRerankerDesc")}
              </div>
              <div className="semantic-banner-meta">
                {t("settings.ai.semanticBannerLicense", {
                  license: rerankerModel.license,
                })}
              </div>
            </div>
            <button
              type="button"
              className="s-btn semantic-primary-btn"
              disabled={busyAction}
              onClick={() =>
                void runAction(() =>
                  api.semanticDownloadModel("reranker_quality"),
                )
              }
            >
              {t("settings.ai.semanticBannerRerankerCta", {
                size: rerankerModel.approxSizeMb,
              })}
            </button>
          </div>
        </div>
      );
    }

    // 6. Ready & healthy -> compact index status summary
    return (
      <div className="semantic-banner">
        <div className="semantic-banner-row">
          <div className="semantic-banner-copy">
            <div className="semantic-banner-title">
              {engine === "ollama"
                ? t("settings.ai.semanticStatusOllama", {
                    model: ollamaModelDraft || data?.modelId || "ollama",
                  })
                : t("settings.ai.semanticBannerReadyTitle", {
                    model: baseModel.displayName,
                    dim: data?.dim ?? baseModel.dim,
                  })}
            </div>
            <div className="semantic-banner-desc" role="status">
              {t("settings.ai.semanticIndexProgress", {
                indexed: data?.indexedCount ?? 0,
                total: data?.totalEligible ?? 0,
                pct,
              })}
              {data?.paused
                ? ` · ${t("settings.ai.semanticBannerPausedNote")}`
                : ""}
            </div>
          </div>
        </div>
        {data && data.totalEligible > 0 && (
          <div className="semantic-progress-bar" aria-hidden="true">
            <span
              className="semantic-progress-fill"
              style={{ width: `${pct}%` }}
            />
          </div>
        )}
      </div>
    );
  };

  return (
    <section
      className="settings-group semantic-section"
      aria-labelledby="semantic-settings-title"
    >
      <div className="semantic-section-header">
        <h3 className="settings-group-title" id="semantic-settings-title">
          {t("settings.ai.semanticTitle")}
        </h3>
        <span
          className={`semantic-status-pill${pillTone === "ready" ? " is-ready" : pillTone === "warn" ? " is-warn" : ""}`}
        >
          <span className="semantic-status-dot" aria-hidden="true" />
          {pillText}
        </span>
      </div>

      <p className="settings-group-desc">{t("settings.ai.semanticDesc")}</p>

      {overview.isError && (
        <p className="settings-group-desc" role="alert">
          {errorText(overview.error)}{" "}
          <button
            type="button"
            className="s-btn"
            onClick={() => void overview.refetch()}
          >
            {t("common.retry")}
          </button>
        </p>
      )}

      {!builtinSupported && engine === "builtin" && (
        <p className="settings-group-desc">
          {t("settings.ai.semanticUnsupported")}
        </p>
      )}

      {/* 3-Tier Preset Selector (shown whenever built-in engine is active & supported) */}
      {engine === "builtin" && builtinSupported && (
        <fieldset className="semantic-preset-fieldset">
          <legend className="semantic-sr-only">
            {t("settings.ai.semanticPresetGroupAria")}
          </legend>
          <div className="semantic-preset-grid">
            {presetCards.map((card) => {
              const active = preset === card.id;
              return (
                <button
                  key={card.id}
                  type="button"
                  aria-pressed={active}
                  className={`semantic-preset-card${active ? " is-active" : ""}`}
                  disabled={busyAction || data?.downloading}
                  onClick={() => handleSelectPreset(card.id)}
                >
                  <span className="semantic-preset-top">
                    <span className="semantic-preset-name">{card.label}</span>
                    {card.recommended && (
                      <span className="semantic-preset-badge">
                        {t("settings.ai.semanticPresetRecommended")}
                      </span>
                    )}
                  </span>
                  <span className="semantic-preset-meta">{card.meta}</span>
                  <span className="semantic-preset-summary">{card.desc}</span>
                </button>
              );
            })}
          </div>
        </fieldset>
      )}

      {/* Context-aware single primary banner */}
      {renderActionBanner()}

      {sharedBaseHint && !data?.needsRebuild && (
        <div className="semantic-shared-note">
          {t("settings.ai.semanticSharedIndexNote")}
        </div>
      )}

      {/* Progressive Disclosure Panels (collapsed by default) */}
      <div className="semantic-disclosures">
        {engine === "builtin" && builtinSupported && (
          <div className="semantic-disclosure">
            <button
              type="button"
              className="semantic-disclosure-trigger"
              aria-expanded={modelsOpen}
              aria-controls="semantic-models-panel"
              onClick={() => setModelsOpen((prev) => !prev)}
            >
              <span>{t("settings.ai.semanticDisclosureModels")}</span>
              <span className="semantic-disclosure-meta">
                {t("settings.ai.semanticDisclosureModelsMeta", {
                  size: formatBytes(data?.totalDiskBytes ?? 0),
                })}
              </span>
              <span className="semantic-disclosure-chevron" aria-hidden="true">
                ▸
              </span>
            </button>

            {modelsOpen && (
              <div
                id="semantic-models-panel"
                className="semantic-disclosure-body"
              >
                <div className="semantic-model-list">
                  {visibleModels.map((m) => (
                    <div key={m.slot} className="semantic-model-item">
                      <div className="semantic-model-info">
                        <div className="semantic-model-title-row">
                          <span className="semantic-model-name">
                            {m.displayName}
                          </span>
                        </div>
                        <span className="semantic-model-sub">
                          {m.ready
                            ? t("settings.ai.semanticModelInstalled", {
                                size:
                                  m.diskBytes > 0
                                    ? formatBytes(m.diskBytes)
                                    : `~${m.approxSizeMb} MB`,
                              })
                            : `${t("settings.ai.semanticModelNotInstalled")} · ~${m.approxSizeMb} MB`}
                          {` · ${m.license}`}
                        </span>
                      </div>
                      <div className="semantic-model-actions">
                        {m.ready ? (
                          <button
                            type="button"
                            className="s-btn"
                            disabled={busyAction || data?.downloading}
                            onClick={() =>
                              void runAction(
                                () => api.semanticDeleteModel(m.slot),
                                t("settings.ai.semanticModelDeletedToast"),
                              )
                            }
                          >
                            {t("settings.ai.semanticDeleteModel")}
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="s-btn"
                            disabled={busyAction || data?.downloading}
                            onClick={() =>
                              void runAction(() =>
                                api.semanticDownloadModel(m.slot),
                              )
                            }
                          >
                            {m.downloading
                              ? `${t("settings.ai.semanticDownloading")} ${downloadPct}%`
                              : t("settings.ai.semanticModelDownloadShort")}
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
                <div className="semantic-banner-meta">
                  {t("settings.ai.semanticBannerGemmaNotice")}
                </div>
              </div>
            )}
          </div>
        )}

        <div className="semantic-disclosure">
          <button
            type="button"
            className="semantic-disclosure-trigger"
            aria-expanded={advancedOpen}
            aria-controls="semantic-advanced-panel"
            onClick={() => setAdvancedOpen((prev) => !prev)}
          >
            <span>{t("settings.ai.semanticDisclosureAdvanced")}</span>
            <span className="semantic-disclosure-chevron" aria-hidden="true">
              ▸
            </span>
          </button>

          {advancedOpen && (
            <div
              id="semantic-advanced-panel"
              className="semantic-disclosure-body"
            >
              <Row
                label={t("settings.ai.semanticEngine")}
                desc={
                  !builtinSupported
                    ? t("settings.ai.semanticUnsupported")
                    : undefined
                }
              >
                <Select
                  value={engine}
                  options={[
                    {
                      value: "builtin",
                      label: t("settings.ai.semanticEngineBuiltin"),
                    },
                    {
                      value: "ollama",
                      label: t("settings.ai.semanticEngineOllama"),
                    },
                    {
                      value: "disabled",
                      label: t("settings.ai.semanticEngineDisabled"),
                    },
                  ]}
                  onChange={(v) =>
                    void runAction(() => api.setSetting("embedding_engine", v))
                  }
                />
              </Row>

              {engine === "ollama" && (
                <div className="semantic-ollama-fields">
                  <Row label={t("settings.ai.semanticOllamaUrlLabel")}>
                    <input
                      type="text"
                      className="semantic-text-input"
                      aria-label={t("settings.ai.semanticOllamaUrlLabel")}
                      value={ollamaUrlDraft}
                      onChange={(e) => setOllamaUrlDraft(e.target.value)}
                      onBlur={() =>
                        void runAction(() =>
                          api.setSetting(
                            "embedding_ollama_url",
                            ollamaUrlDraft.trim(),
                          ),
                        )
                      }
                    />
                  </Row>
                  <Row label={t("settings.ai.semanticOllamaModelLabel")}>
                    <input
                      type="text"
                      className="semantic-text-input"
                      aria-label={t("settings.ai.semanticOllamaModelLabel")}
                      value={ollamaModelDraft}
                      onChange={(e) => setOllamaModelDraft(e.target.value)}
                      onBlur={() =>
                        void runAction(() =>
                          api.setSetting(
                            "embedding_ollama_model",
                            ollamaModelDraft.trim(),
                          ),
                        )
                      }
                    />
                  </Row>
                </div>
              )}

              {engine === "builtin" && preset === "quality" && (
                <Row
                  label={t("settings.ai.semanticRerankerLabel")}
                  desc={t("settings.ai.semanticRerankerDesc")}
                >
                  <Toggle
                    checked={data?.rerankerEnabled ?? true}
                    disabled={busyAction}
                    onChange={(checked) =>
                      void runAction(() =>
                        api.semanticSetRerankerEnabled(checked),
                      )
                    }
                  />
                </Row>
              )}

              {engine !== "disabled" && (
                <>
                  <Row label={t("settings.ai.semanticScope")}>
                    <Segmented
                      value={scopeValue}
                      options={scopeOptions}
                      onChange={(v) =>
                        void runAction(() =>
                          api.setSetting("embedding_scope_days", v).then(() =>
                            qc.invalidateQueries({
                              queryKey: ["setting", "embedding_scope_days"],
                            }),
                          ),
                        )
                      }
                    />
                  </Row>

                  <Row label={t("settings.ai.semanticProgressLabel")}>
                    <div className="semantic-model-actions">
                      <button
                        type="button"
                        className="s-btn"
                        disabled={!data || busyAction}
                        onClick={() =>
                          void runAction(() =>
                            api.embeddingSetPaused(!data?.paused),
                          )
                        }
                      >
                        {data?.paused
                          ? t("settings.ai.semanticResume")
                          : t("settings.ai.semanticPause")}
                      </button>
                      <button
                        type="button"
                        className="s-btn"
                        disabled={!data || busyAction}
                        onClick={() =>
                          void runAction(
                            () => api.semanticRebuildIndex(),
                            t("settings.ai.semanticRebuildStartedToast"),
                          )
                        }
                      >
                        {t("settings.ai.semanticRebuild")}
                      </button>
                    </div>
                  </Row>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
