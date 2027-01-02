import type { KeyboardEvent, ReactNode } from "react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { errorCode, errorText } from "../lib/errors";
import { formatBytes } from "../lib/formatBytes";
import {
  cancelTinyAsrRun,
  deleteTinyAsrPack,
  downloadTinyAsrPack,
  getTinyAsrConfig,
  getTinyAsrStatus,
  saveTinyAsrConfig,
  type TinyAsrExtendedConfig,
  type TinyAsrLocalEngine,
  type TinyAsrPackStatus,
  type TinyAsrProgressEvent,
  type TinyAsrStatus,
} from "../lib/tinyasrApi";
import { getTinyAsrCopy } from "../lib/tinyasrI18n";
import "./TinyAsrSettingsPanel.css";

interface DownloadProgressState {
  runId: string;
  pct: number;
  doneBytes?: number | null;
  totalBytes?: number | null;
}

export interface TinyAsrSettingsPanelProps {
  language?: string;
  activeLanguage?: string;
  asrConfig?: Partial<TinyAsrExtendedConfig> | null;
  onConfigSaved?: (saved: TinyAsrExtendedConfig) => void;
  children?: ReactNode;
}

function makeRunId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function isPrimaryPack(
  pack: TinyAsrPackStatus,
  targetLanguage: string,
): boolean {
  if (pack.id === "vad") return true;
  if (pack.installed) return true;
  const norm = targetLanguage.trim().toLowerCase().split(/[-_]/)[0] || "auto";
  if (norm === "auto") {
    return pack.id === "lid" || pack.id === "zh" || pack.id === "en-es-it-pt";
  }
  if (pack.id === "lid") return false;
  return pack.languages.some((l) => l.toLowerCase() === norm);
}

export default function TinyAsrSettingsPanel({
  language,
  activeLanguage,
  asrConfig,
  onConfigSaved,
  children,
}: TinyAsrSettingsPanelProps) {
  const copy = getTinyAsrCopy(language);
  const mirrorInputId = useId();

  const [config, setConfig] = useState<TinyAsrExtendedConfig | null>(null);
  const [status, setStatus] = useState<TinyAsrStatus | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [mirrorBaseUrl, setMirrorBaseUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [savingEngine, setSavingEngine] = useState(false);
  const [packDownloads, setPackDownloads] = useState<
    Record<string, DownloadProgressState>
  >({});
  const [deletingTarget, setDeletingTarget] = useState<string | null>(null);

  const activeEngine: TinyAsrLocalEngine =
    config?.localEngine ??
    (asrConfig?.localEngine === "tinyasr" ? "tinyasr" : "qwen3");

  const effectiveTargetLang =
    activeLanguage ?? asrConfig?.language ?? config?.language ?? "auto";

  const refreshConfigAndStatus = useCallback(async () => {
    setLoadingStatus(true);
    try {
      const [cfg, st] = await Promise.all([
        getTinyAsrConfig(),
        getTinyAsrStatus(),
      ]);
      setConfig(cfg);
      setStatus(st);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoadingStatus(false);
    }
  }, []);

  useEffect(() => {
    void refreshConfigAndStatus();
  }, [refreshConfigAndStatus]);

  const buildBaseConfigPayload = (
    overrides: Partial<{
      localEngine: TinyAsrLocalEngine;
    }>,
  ) => {
    const base = config ?? asrConfig;
    return {
      mode: base?.mode ?? "local",
      language: activeLanguage ?? base?.language ?? "auto",
      cloudProvider: base?.cloudProvider ?? "doubao",
      cloudBaseUrl: base?.cloudBaseUrl ?? "",
      cloudModel: base?.cloudModel ?? "",
      ...overrides,
    } as const;
  };

  const notifyPodcastAsrChanged = () => {
    window.dispatchEvent(new CustomEvent("papr:podcast-asr-changed"));
  };

  const handleEngineSwitch = async (nextEngine: TinyAsrLocalEngine) => {
    if (nextEngine === activeEngine || savingEngine) return;
    setError(null);
    setSavingEngine(true);
    try {
      const saved = await saveTinyAsrConfig(
        buildBaseConfigPayload({ localEngine: nextEngine }),
      );
      setConfig(saved);
      onConfigSaved?.(saved);
      notifyPodcastAsrChanged();
      if (nextEngine === "tinyasr") {
        const st = await getTinyAsrStatus();
        setStatus(st);
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSavingEngine(false);
    }
  };

  const handleDownloadPack = async (packId: string) => {
    if (packDownloads[packId]) return;
    const runId = makeRunId(`tinyasr-pack-${packId}`);
    setError(null);
    setPackDownloads((prev) => ({
      ...prev,
      [packId]: { runId, pct: 0 },
    }));
    try {
      const nextStatus = await downloadTinyAsrPack(
        packId,
        runId,
        (ev: TinyAsrProgressEvent) => {
          setPackDownloads((prev) => ({
            ...prev,
            [packId]: {
              runId,
              pct: Math.round(Math.max(0, Math.min(1, ev.progress)) * 100),
              doneBytes: ev.downloadedBytes,
              totalBytes: ev.totalBytes,
            },
          }));
        },
        mirrorBaseUrl,
      );
      setStatus(nextStatus);
      notifyPodcastAsrChanged();
    } catch (err) {
      if (errorCode(err) !== "asrCancelled") {
        const msg = errorText(err);
        if (!msg.includes("asrCancelled")) {
          setError(msg);
        }
      }
    } finally {
      setPackDownloads((prev) => {
        const next = { ...prev };
        delete next[packId];
        return next;
      });
    }
  };

  const handleCancelPackDownload = async (packId: string) => {
    const active = packDownloads[packId];
    if (!active) return;
    try {
      await cancelTinyAsrRun(active.runId);
    } catch (err) {
      setError(errorText(err));
    }
  };

  const handleDeletePack = async (packId: string) => {
    if (deletingTarget) return;
    setError(null);
    setDeletingTarget(packId);
    try {
      const nextStatus = await deleteTinyAsrPack(packId);
      setStatus(nextStatus);
      notifyPodcastAsrChanged();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setDeletingTarget(null);
    }
  };

  const allPacks = status?.packs ?? [];
  const primaryPacks = allPacks.filter((p) =>
    isPrimaryPack(p, effectiveTargetLang),
  );
  const extraPacks = allPacks.filter(
    (p) => !isPrimaryPack(p, effectiveTargetLang),
  );
  const hasAnyInstalledPack = allPacks.some((p) => p.installed);

  const renderPackItem = (pack: TinyAsrPackStatus) => {
    const dl = packDownloads[pack.id];
    const label = copy.packNames[pack.id] ?? pack.id;
    return (
      <div
        key={pack.id}
        className="tinyasr-pack-item"
        data-testid={`tinyasr-pack-${pack.id}`}
      >
        <div className="tinyasr-pack-main">
          <div className="tinyasr-pack-info">
            <div className="tinyasr-pack-name">{label}</div>
            <div className="tinyasr-pack-meta">
              <span>{pack.localFile}</span>
              <span>
                {pack.installed
                  ? formatBytes(pack.sizeBytes, { decimals: { KB: 1 } })
                  : `~${pack.expectedSizeMb} MB`}
              </span>
              {pack.languages.length > 0 && (
                <span>{pack.languages.join(", ")}</span>
              )}
            </div>
          </div>
          <div className="tinyasr-pack-actions">
            <span
              className={`tinyasr-pill${pack.installed ? " is-ready" : ""}`}
            >
              {pack.installed ? copy.packInstalled : copy.packNotInstalled}
            </span>
            {dl ? (
              <button
                type="button"
                className="s-btn"
                onClick={() => void handleCancelPackDownload(pack.id)}
              >
                {copy.cancel}
              </button>
            ) : pack.installed ? (
              <button
                type="button"
                className="s-btn"
                disabled={deletingTarget !== null}
                onClick={() => void handleDeletePack(pack.id)}
              >
                {copy.packDelete}
              </button>
            ) : (
              <button
                type="button"
                className="s-btn primary"
                onClick={() => void handleDownloadPack(pack.id)}
              >
                {copy.packDownload}
              </button>
            )}
          </div>
        </div>

        {dl && (
          <div className="tinyasr-progress-wrap">
            <div className="tinyasr-progress-meta">
              <span>{copy.packDownloading}</span>
              <span>
                {dl.doneBytes != null && dl.totalBytes != null
                  ? `${formatBytes(dl.doneBytes, { decimals: { KB: 1 } })} / ${formatBytes(dl.totalBytes, { decimals: { KB: 1 } })} · ${dl.pct}%`
                  : `${dl.pct}%`}
              </span>
            </div>
            <div
              className="tinyasr-progress-track"
              role="progressbar"
              aria-label={`${label} ${copy.packDownloading}`}
              aria-valuenow={dl.pct}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div
                className="tinyasr-progress-fill"
                style={{ width: `${Math.max(dl.pct, 4)}%` }}
              />
            </div>
          </div>
        )}
      </div>
    );
  };

  const engineTabsId = useId();
  const qwen3TabId = `${engineTabsId}-tab-qwen3`;
  const tinyasrTabId = `${engineTabsId}-tab-tinyasr`;
  const qwen3PanelId = `${engineTabsId}-panel-qwen3`;
  const tinyasrPanelId = `${engineTabsId}-panel-tinyasr`;
  const engineTabRefs = useRef<
    Record<TinyAsrLocalEngine, HTMLButtonElement | null>
  >({
    qwen3: null,
    tinyasr: null,
  });

  const handleEngineTabKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (savingEngine) return;
    const order: TinyAsrLocalEngine[] = ["qwen3", "tinyasr"];
    const idx = order.indexOf(activeEngine);
    let next: TinyAsrLocalEngine | null = null;
    if (e.key === "ArrowRight") next = order[(idx + 1) % order.length];
    else if (e.key === "ArrowLeft")
      next = order[(idx - 1 + order.length) % order.length];
    else if (e.key === "Home") next = order[0];
    else if (e.key === "End") next = order[order.length - 1];
    if (!next) return;
    e.preventDefault();
    engineTabRefs.current[next]?.focus();
    if (next !== activeEngine) {
      void handleEngineSwitch(next);
    }
  };

  return (
    <div className="tinyasr-panel" data-testid="tinyasr-settings-panel">
      <div className="tinyasr-engine-row">
        <div className="tinyasr-engine-meta">
          <div className="tinyasr-engine-label">{copy.engineLabel}</div>
          <div className="tinyasr-engine-desc">{copy.engineDesc}</div>
        </div>
        <div
          className="tinyasr-engine-seg"
          role="tablist"
          aria-label={copy.engineLabel}
          onKeyDown={handleEngineTabKeyDown}
        >
          <button
            ref={(el) => {
              engineTabRefs.current.qwen3 = el;
            }}
            id={qwen3TabId}
            type="button"
            role="tab"
            aria-selected={activeEngine === "qwen3"}
            aria-controls={activeEngine === "qwen3" ? qwen3PanelId : undefined}
            tabIndex={activeEngine === "qwen3" ? 0 : -1}
            className={`tinyasr-engine-btn${activeEngine === "qwen3" ? " active" : ""}`}
            aria-disabled={savingEngine || undefined}
            onClick={() => void handleEngineSwitch("qwen3")}
          >
            {copy.engineQwen3}
          </button>
          <button
            ref={(el) => {
              engineTabRefs.current.tinyasr = el;
            }}
            id={tinyasrTabId}
            type="button"
            role="tab"
            aria-selected={activeEngine === "tinyasr"}
            aria-controls={
              activeEngine === "tinyasr" ? tinyasrPanelId : undefined
            }
            tabIndex={activeEngine === "tinyasr" ? 0 : -1}
            className={`tinyasr-engine-btn${activeEngine === "tinyasr" ? " active" : ""}`}
            aria-disabled={savingEngine || undefined}
            onClick={() => void handleEngineSwitch("tinyasr")}
          >
            {copy.engineTinyAsr}
          </button>
        </div>
      </div>

      {activeEngine === "qwen3" ? (
        <div role="tabpanel" id={qwen3PanelId} aria-labelledby={qwen3TabId}>
          {children}
        </div>
      ) : (
        <div
          className="tinyasr-card"
          data-testid="tinyasr-manager-card"
          role="tabpanel"
          id={tinyasrPanelId}
          aria-labelledby={tinyasrTabId}
        >
          <div className="tinyasr-section-head">
            <div>
              <div className="tinyasr-title-row">
                <span className="tinyasr-section-title">
                  {copy.packsSectionTitle}
                </span>
                <span className="tinyasr-embedded-badge">
                  {copy.embeddedBadge}
                </span>
              </div>
              <div className="tinyasr-section-desc">
                {copy.packsSectionDesc}
              </div>
            </div>
            {hasAnyInstalledPack && (
              <button
                type="button"
                className="s-btn"
                disabled={deletingTarget !== null}
                onClick={() => void handleDeletePack("all")}
              >
                {copy.clearAll}
              </button>
            )}
          </div>

          {error && (
            <div className="tinyasr-error" role="alert">
              {copy.errorPrefix}
              {error}
            </div>
          )}

          {status && !status.vadInstalled && (
            <div className="tinyasr-hint" role="note">
              {copy.vadRequiredHint}
            </div>
          )}

          <div className="tinyasr-storage-bar">
            <span>
              {copy.totalStorageLabel}:{" "}
              <strong>
                {formatBytes(status?.totalSizeBytes ?? 0, {
                  decimals: { KB: 1 },
                })}
              </strong>
            </span>
          </div>

          {loadingStatus && !status ? (
            <div className="tinyasr-section-desc">{copy.loading}</div>
          ) : (
            <div className="tinyasr-pack-list">
              {primaryPacks.map(renderPackItem)}
            </div>
          )}

          <details
            className="tinyasr-details"
            data-testid="tinyasr-advanced-details"
          >
            <summary className="tinyasr-details-summary">
              {copy.advancedSummary}
            </summary>
            <div className="tinyasr-details-body">
              {extraPacks.length > 0 && (
                <div className="tinyasr-pack-list">
                  {extraPacks.map(renderPackItem)}
                </div>
              )}
              <div>
                <label htmlFor={mirrorInputId} className="tinyasr-inline-label">
                  {copy.mirrorLabel}
                </label>
                <div className="tinyasr-input-row">
                  <input
                    id={mirrorInputId}
                    type="text"
                    className="tinyasr-input"
                    value={mirrorBaseUrl}
                    placeholder={copy.mirrorPlaceholder}
                    onChange={(e) => setMirrorBaseUrl(e.target.value)}
                  />
                </div>
              </div>
            </div>
          </details>
        </div>
      )}
    </div>
  );
}
