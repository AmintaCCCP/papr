import type { ReactNode } from "react";
import { useCallback, useEffect, useId, useState } from "react";
import {
  cancelTinyAsrRun,
  deleteTinyAsrPack,
  downloadTinyAsrBinary,
  downloadTinyAsrPack,
  getTinyAsrConfig,
  getTinyAsrStatus,
  saveTinyAsrConfig,
  type TinyAsrExtendedConfig,
  type TinyAsrLocalEngine,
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
  asrConfig?: Partial<TinyAsrExtendedConfig> | null;
  onConfigSaved?: (saved: TinyAsrExtendedConfig) => void;
  children?: ReactNode;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function makeRunId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  return String(err);
}

export default function TinyAsrSettingsPanel({
  language,
  asrConfig,
  onConfigSaved,
  children,
}: TinyAsrSettingsPanelProps) {
  const copy = getTinyAsrCopy(language);
  const customPathInputId = useId();
  const mirrorInputId = useId();

  const [config, setConfig] = useState<TinyAsrExtendedConfig | null>(null);
  const [status, setStatus] = useState<TinyAsrStatus | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [customBinaryPath, setCustomBinaryPath] = useState("");
  const [mirrorBaseUrl, setMirrorBaseUrl] = useState("");
  const [pathNotice, setPathNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savingEngine, setSavingEngine] = useState(false);
  const [savingPath, setSavingPath] = useState(false);
  const [binaryDownload, setBinaryDownload] =
    useState<DownloadProgressState | null>(null);
  const [packDownloads, setPackDownloads] = useState<
    Record<string, DownloadProgressState>
  >({});
  const [deletingTarget, setDeletingTarget] = useState<string | null>(null);

  const activeEngine: TinyAsrLocalEngine =
    config?.localEngine ??
    (asrConfig?.localEngine === "tinyasr" ? "tinyasr" : "qwen3");

  const refreshConfigAndStatus = useCallback(async () => {
    setLoadingStatus(true);
    try {
      const [cfg, st] = await Promise.all([
        getTinyAsrConfig(),
        getTinyAsrStatus(),
      ]);
      setConfig(cfg);
      setCustomBinaryPath(cfg.tinyasrBinaryPath ?? "");
      setStatus(st);
    } catch (err) {
      setError(errorMessage(err));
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
      tinyasrBinaryPath: string;
    }>,
  ) => {
    const base = config ?? asrConfig;
    return {
      mode: base?.mode ?? "local",
      language: base?.language ?? "auto",
      cloudProvider: base?.cloudProvider ?? "doubao",
      cloudBaseUrl: base?.cloudBaseUrl ?? "",
      cloudModel: base?.cloudModel ?? "",
      ...overrides,
    } as const;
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
      if (nextEngine === "tinyasr") {
        const st = await getTinyAsrStatus();
        setStatus(st);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSavingEngine(false);
    }
  };

  const handleSaveCustomPath = async (nextPath: string) => {
    if (savingPath) return;
    setError(null);
    setPathNotice(null);
    setSavingPath(true);
    try {
      const saved = await saveTinyAsrConfig(
        buildBaseConfigPayload({ tinyasrBinaryPath: nextPath.trim() }),
      );
      setConfig(saved);
      setCustomBinaryPath(saved.tinyasrBinaryPath ?? "");
      onConfigSaved?.(saved);
      const st = await getTinyAsrStatus();
      setStatus(st);
      setPathNotice(copy.binaryPathSaved);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSavingPath(false);
    }
  };

  const handleDownloadBinary = async () => {
    if (binaryDownload) return;
    const runId = makeRunId("tinyasr-bin");
    setError(null);
    setBinaryDownload({ runId, pct: 0 });
    try {
      const nextStatus = await downloadTinyAsrBinary(
        runId,
        (ev: TinyAsrProgressEvent) => {
          setBinaryDownload({
            runId,
            pct: Math.round(Math.max(0, Math.min(1, ev.progress)) * 100),
            doneBytes: ev.downloadedBytes,
            totalBytes: ev.totalBytes,
          });
        },
      );
      setStatus(nextStatus);
    } catch (err) {
      const msg = errorMessage(err);
      if (!msg.includes("asrCancelled")) {
        setError(msg);
      }
    } finally {
      setBinaryDownload(null);
    }
  };

  const handleCancelBinaryDownload = async () => {
    if (!binaryDownload) return;
    try {
      await cancelTinyAsrRun(binaryDownload.runId);
    } catch (err) {
      setError(errorMessage(err));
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
    } catch (err) {
      const msg = errorMessage(err);
      if (!msg.includes("asrCancelled")) {
        setError(msg);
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
      setError(errorMessage(err));
    }
  };

  const handleDeletePack = async (packId: string) => {
    if (deletingTarget) return;
    setError(null);
    setDeletingTarget(packId);
    try {
      const nextStatus = await deleteTinyAsrPack(packId);
      setStatus(nextStatus);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setDeletingTarget(null);
    }
  };

  const hasAnyInstalledPack = Boolean(status?.packs.some((p) => p.installed));
  const binarySourceLabel =
    status?.binarySource === "custom"
      ? copy.binarySourceCustom
      : status?.binarySource === "managed"
        ? copy.binarySourceManaged
        : status?.binarySource === "path"
          ? copy.binarySourcePath
          : null;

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
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeEngine === "qwen3"}
            className={`tinyasr-engine-btn${activeEngine === "qwen3" ? " active" : ""}`}
            disabled={savingEngine}
            onClick={() => void handleEngineSwitch("qwen3")}
          >
            {copy.engineQwen3}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeEngine === "tinyasr"}
            className={`tinyasr-engine-btn${activeEngine === "tinyasr" ? " active" : ""}`}
            disabled={savingEngine}
            onClick={() => void handleEngineSwitch("tinyasr")}
          >
            {copy.engineTinyAsr}
          </button>
        </div>
      </div>

      {activeEngine === "qwen3" ? (
        children
      ) : (
        <div className="tinyasr-card" data-testid="tinyasr-manager-card">
          <div className="tinyasr-gpl-notice" role="note">
            <div className="tinyasr-gpl-head">
              <span className="tinyasr-gpl-badge">{copy.gplBadge}</span>
              <span className="tinyasr-gpl-title">{copy.gplNoticeTitle}</span>
            </div>
            <div className="tinyasr-gpl-body">{copy.gplNoticeBody}</div>
          </div>

          {error && (
            <div className="tinyasr-error" role="alert">
              {copy.errorPrefix}
              {error}
            </div>
          )}

          {/* Sidecar Binary Section */}
          <div className="tinyasr-section">
            <div className="tinyasr-section-head">
              <div>
                <div className="tinyasr-section-title">
                  {copy.binarySectionTitle}
                </div>
                <div className="tinyasr-section-desc">
                  {copy.binarySectionDesc}
                </div>
              </div>
              <div className="tinyasr-status-group">
                <span
                  className={`tinyasr-pill${status?.binaryInstalled ? " is-ready" : ""}`}
                >
                  {status?.binaryInstalled
                    ? copy.binaryInstalled
                    : copy.binaryNotInstalled}
                </span>
                {binarySourceLabel && (
                  <span className="tinyasr-pill">{binarySourceLabel}</span>
                )}
              </div>
            </div>

            {status?.binaryPath && (
              <code className="tinyasr-path-code">{status.binaryPath}</code>
            )}

            {binaryDownload ? (
              <div className="tinyasr-progress-wrap">
                <div className="tinyasr-progress-meta">
                  <span>{copy.binaryDownloading}</span>
                  <span>
                    {binaryDownload.doneBytes != null &&
                    binaryDownload.totalBytes != null
                      ? `${formatBytes(binaryDownload.doneBytes)} / ${formatBytes(binaryDownload.totalBytes)} · ${binaryDownload.pct}%`
                      : `${binaryDownload.pct}%`}
                  </span>
                </div>
                <div
                  className="tinyasr-progress-track"
                  role="progressbar"
                  aria-label={copy.binaryDownloading}
                  aria-valuenow={binaryDownload.pct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className="tinyasr-progress-fill"
                    style={{ width: `${Math.max(binaryDownload.pct, 4)}%` }}
                  />
                </div>
                <div>
                  <button
                    type="button"
                    className="s-btn"
                    onClick={() => void handleCancelBinaryDownload()}
                  >
                    {copy.cancel}
                  </button>
                </div>
              </div>
            ) : (
              <div>
                <button
                  type="button"
                  className={`s-btn${status?.binaryInstalled ? "" : " primary"}`}
                  onClick={() => void handleDownloadBinary()}
                >
                  {status?.binaryInstalled
                    ? copy.binaryRedownload
                    : copy.binaryDownload}
                </button>
              </div>
            )}

            <div>
              <label
                htmlFor={customPathInputId}
                className="tinyasr-inline-label"
              >
                {copy.binaryCustomPathLabel}
              </label>
              <div className="tinyasr-input-row">
                <input
                  id={customPathInputId}
                  type="text"
                  className="tinyasr-input"
                  value={customBinaryPath}
                  placeholder={copy.binaryCustomPathPlaceholder}
                  onChange={(e) => {
                    setCustomBinaryPath(e.target.value);
                    setPathNotice(null);
                  }}
                />
                <button
                  type="button"
                  className="s-btn"
                  disabled={savingPath}
                  onClick={() => void handleSaveCustomPath(customBinaryPath)}
                >
                  {copy.binarySavePath}
                </button>
                {customBinaryPath.trim().length > 0 && (
                  <button
                    type="button"
                    className="s-btn"
                    disabled={savingPath}
                    onClick={() => void handleSaveCustomPath("")}
                  >
                    {copy.binaryClearPath}
                  </button>
                )}
              </div>
              {pathNotice && (
                <div className="tinyasr-notice" role="status">
                  {pathNotice}
                </div>
              )}
            </div>
          </div>

          {/* Language Packs Section */}
          <div className="tinyasr-section">
            <div className="tinyasr-section-head">
              <div>
                <div className="tinyasr-section-title">
                  {copy.packsSectionTitle}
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

            <div className="tinyasr-storage-bar">
              <span>
                {copy.totalStorageLabel}:{" "}
                <strong>{formatBytes(status?.totalSizeBytes ?? 0)}</strong>
              </span>
            </div>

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

            {loadingStatus && !status ? (
              <div className="tinyasr-section-desc">{copy.loading}</div>
            ) : (
              <div className="tinyasr-pack-list">
                {(status?.packs ?? []).map((pack) => {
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
                                ? formatBytes(pack.sizeBytes)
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
                            {pack.installed
                              ? copy.packInstalled
                              : copy.packNotInstalled}
                          </span>
                          {dl ? (
                            <button
                              type="button"
                              className="s-btn"
                              onClick={() =>
                                void handleCancelPackDownload(pack.id)
                              }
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
                                ? `${formatBytes(dl.doneBytes)} / ${formatBytes(dl.totalBytes)} · ${dl.pct}%`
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
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
