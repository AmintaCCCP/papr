import { useQuery, useQueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { errorText } from "../lib/errors";
import type { EmbeddingIndexStatus } from "../types";

/** Dedicated Semantic Search settings section: engine selection, on-demand
 *  offline E5 Small model download/removal, background indexing controls,
 *  and index scope. Model weights are never bundled with the app. */
export default function SemanticSettingsSection({
  onToast,
}: {
  onToast: (m: string) => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const status = useQuery({
    queryKey: ["embedding-status"],
    queryFn: api.embeddingGetStatus,
    refetchInterval: (q) => (q.state.data?.downloading ? 1500 : false),
  });
  const scope = useQuery({
    queryKey: ["setting", "embedding_scope_days"],
    queryFn: () => api.getSetting("embedding_scope_days"),
  });

  // Live progress events push straight into the cached status query.
  useEffect(() => {
    // Unit tests and browser previews have no Tauri IPC bridge; the query's
    // own polling still keeps the panel usable there.
    if (!("__TAURI_INTERNALS__" in window)) return;
    const download = listen<number>("embedding:download-progress", (event) => {
      qc.setQueryData<EmbeddingIndexStatus>(["embedding-status"], (old) =>
        old ? { ...old, downloading: true, downloadPct: event.payload } : old,
      );
    });
    const indexed = listen<EmbeddingIndexStatus>(
      "embedding:index-progress",
      (event) => {
        // A batch that was already running for the previous engine can land after
        // the user switched engines; keep the newer status instead of regressing it.
        qc.setQueryData<EmbeddingIndexStatus>(["embedding-status"], (old) =>
          old && old.modelId !== event.payload.modelId ? old : event.payload,
        );
      },
    );
    return () => {
      download.then((f) => f());
      indexed.then((f) => f());
    };
  }, [qc]);

  const refresh = () =>
    qc.invalidateQueries({ queryKey: ["embedding-status"] });
  const run = async (action: () => Promise<unknown>) => {
    try {
      await action();
      refresh();
    } catch (e) {
      onToast(errorText(e));
    }
  };

  const data = status.data;
  const engine = data?.engine ?? "builtin";
  const builtinSupported = data?.builtinSupported ?? true;
  const scopeValue = scope.data ?? "90";
  const pct = Math.round(
    data?.indexedCount && data.totalEligible
      ? (data.indexedCount / data.totalEligible) * 100
      : 0,
  );

  const scopeOptions = [
    { value: "90", label: t("settings.ai.semanticScope90d") },
    { value: "365", label: t("settings.ai.semanticScope365d") },
    { value: "0", label: t("settings.ai.semanticScopeAll") },
  ] as const;

  return (
    <div className="settings-group semantic-section">
      <h3 className="settings-group-title">{t("settings.ai.semanticTitle")}</h3>
      <p className="settings-group-desc">{t("settings.ai.semanticDesc")}</p>
      {status.isError && (
        <p className="settings-group-desc">
          {errorText(status.error)}{" "}
          <button
            type="button"
            className="s-btn"
            onClick={() => status.refetch()}
          >
            {t("common.retry")}
          </button>
        </p>
      )}

      <div className="settings-row">
        <div className="settings-row-text">
          <div className="settings-row-label">
            {t("settings.ai.semanticEngine")}
          </div>
          {!builtinSupported && (
            <div className="settings-row-desc">
              {t("settings.ai.semanticUnsupported")}
            </div>
          )}
        </div>
        <div className="settings-row-control">
          <select
            className="s-select"
            aria-label={t("settings.ai.semanticEngine")}
            value={engine}
            onChange={(e) =>
              run(() =>
                api
                  .setSetting("embedding_engine", e.target.value)
                  .then(() =>
                    qc.invalidateQueries({ queryKey: ["embedding-status"] }),
                  ),
              )
            }
          >
            <option value="builtin">
              {t("settings.ai.semanticEngineBuiltin")}
            </option>
            <option value="ollama">
              {t("settings.ai.semanticEngineOllama")}
            </option>
            <option value="disabled">
              {t("settings.ai.semanticEngineDisabled")}
            </option>
          </select>
        </div>
      </div>

      {engine === "builtin" && (builtinSupported || data?.modelReady) && (
        <div className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">
              {t("settings.ai.semanticModelStatus")}
            </div>
          </div>
          <div className="settings-row-control semantic-model-control">
            {data?.modelReady ? (
              <>
                <span className="semantic-model-state">
                  {t("settings.ai.semanticModelReady")}
                </span>
                <button
                  type="button"
                  className="s-btn"
                  onClick={() => run(api.embeddingDeleteModel)}
                >
                  {t("settings.ai.semanticDeleteModel")}
                </button>
              </>
            ) : (
              <button
                type="button"
                className="s-btn"
                disabled={data?.downloading}
                onClick={() => run(api.embeddingDownloadModel)}
              >
                {data?.downloading
                  ? `${t("settings.ai.semanticDownloading")} ${Math.round(data.downloadPct)}%`
                  : t("settings.ai.semanticDownload")}
              </button>
            )}
          </div>
        </div>
      )}

      <div className="settings-row semantic-progress-row">
        <div className="settings-row-text">
          <div className="settings-row-label">
            {t("settings.ai.semanticProgressLabel")}
          </div>
        </div>
        <div className="settings-row-control semantic-progress-control">
          <div className="semantic-progress-status" role="status">
            {data?.lastError
              ? data.lastError
              : t("settings.ai.semanticIndexProgress", {
                  indexed: data?.indexedCount ?? 0,
                  total: data?.totalEligible ?? 0,
                  pct,
                })}
          </div>
          {data && data.totalEligible > 0 && (
            <div className="semantic-progress" aria-hidden="true">
              <span style={{ width: `${pct}%` }} />
            </div>
          )}
          {engine !== "disabled" && (
            <div className="semantic-actions">
              <button
                type="button"
                className="s-btn"
                // Without loaded status we cannot know the current pause state,
                // so toggling would guess (and always "pause").
                disabled={!data}
                onClick={() => run(() => api.embeddingSetPaused(!data?.paused))}
              >
                {data?.paused
                  ? t("settings.ai.semanticResume")
                  : t("settings.ai.semanticPause")}
              </button>
              <button
                type="button"
                className="s-btn"
                disabled={!data}
                onClick={() => run(api.embeddingRebuildIndex)}
              >
                {t("settings.ai.semanticRebuild")}
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="settings-row">
        <div className="settings-row-text">
          <div className="settings-row-label">
            {t("settings.ai.semanticScope")}
          </div>
        </div>
        <div className="settings-row-control">
          {/* biome-ignore lint/a11y/useSemanticElements: matches Segmented control pattern in SettingsDialog */}
          <div
            className="s-seg"
            role="group"
            aria-label={t("settings.ai.semanticScope")}
          >
            {scopeOptions.map((o) => (
              <button
                type="button"
                key={o.value}
                className={scopeValue === o.value ? "on" : ""}
                aria-pressed={scopeValue === o.value}
                onClick={() =>
                  run(() =>
                    api.setSetting("embedding_scope_days", o.value).then(() =>
                      qc.invalidateQueries({
                        queryKey: ["setting", "embedding_scope_days"],
                      }),
                    ),
                  )
                }
              >
                {o.label}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
