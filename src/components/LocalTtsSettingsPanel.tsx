import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { decodeBase64ToBlobUrl } from "../lib/base64";
import { errorText } from "../lib/errors";
import { NO_AUTOCORRECT } from "../lib/inputProps";
import {
  cancelLocalTtsDownload,
  deleteLocalTtsAssets,
  downloadLocalTtsJaDict,
  downloadLocalTtsModels,
  downloadLocalTtsRuntime,
  getLocalTtsConfig,
  getLocalTtsStatus,
  LOCAL_TTS_LANG_ORDER,
  LOCAL_TTS_VOICES,
  type LocalTtsConfig,
  type LocalTtsProgressEvent,
  type LocalTtsStatus,
  pickLocalTtsModelDir,
  saveLocalTtsConfig,
  testLocalTtsVoice,
} from "../lib/localTtsApi";
import { getLocalTtsCopy } from "../lib/localTtsI18n";
import { openExternalUrl } from "../lib/openExternalUrl";
import Icon from "./Icon";
import { Row } from "./SettingsControls";
import "./LocalTtsSettingsPanel.css";

const HF_REPO_URL = "https://huggingface.co/neuphonic/neutts-mini-1";
const HF_TOKENS_URL = "https://huggingface.co/settings/tokens";

const DEFAULT_STATUS: LocalTtsStatus = {
  ready: false,
  runtimeInstalled: false,
  modelsInstalled: false,
  jaDictInstalled: false,
  diskUsageBytes: 0,
  runtimeDir: "",
  modelsDir: "",
  usingCustomModelDir: false,
  voiceCount: 0,
  activeVoice: "wei",
  activeVoiceNeedsJaDict: false,
  missingItems: ["runtime", "models"],
  hfRepo: "neuphonic/neutts-mini-1",
  hfCommit: "0d00c58515ae2063ef41a9781a64005a0bab6ed0",
};

const DEFAULT_CONFIG: LocalTtsConfig = {
  voice: "wei",
  hasHfToken: false,
  hfEndpoint: "",
  customModelDir: "",
};

function formatBytes(n: number): string {
  if (n >= 1 << 30) return `${(n / (1 << 30)).toFixed(2)} GB`;
  if (n >= 1 << 20) return `${(n / (1 << 20)).toFixed(1)} MB`;
  if (n >= 1 << 10) return `${(n / (1 << 10)).toFixed(0)} KB`;
  return `${n} B`;
}

export default function LocalTtsSettingsPanel({
  onToast,
  onReadyChange,
}: {
  onToast?: (message: string) => void;
  onReadyChange?: (ready: boolean) => void;
}) {
  const { i18n } = useTranslation();
  const copy = getLocalTtsCopy(i18n.language);

  const [status, setStatus] = useState<LocalTtsStatus>(DEFAULT_STATUS);
  const [config, setConfig] = useState<LocalTtsConfig>(DEFAULT_CONFIG);
  const [tokenDraft, setTokenDraft] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [endpointDraft, setEndpointDraft] = useState("");
  const [customDirDraft, setCustomDirDraft] = useState("");
  const [activeRun, setActiveRun] = useState<{
    runId: string;
    kind: "runtime" | "models" | "ja_dict";
  } | null>(null);
  const [progress, setProgress] = useState<LocalTtsProgressEvent | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [previewResult, setPreviewResult] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);

  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const previewBlobUrlRef = useRef<string | null>(null);
  const previewRevisionRef = useRef(0);

  const stopPreviewAudio = useCallback(() => {
    const el = previewAudioRef.current;
    if (el) {
      el.onended = null;
      el.onerror = null;
      el.pause();
      el.removeAttribute("src");
      previewAudioRef.current = null;
    }
    if (previewBlobUrlRef.current) {
      URL.revokeObjectURL(previewBlobUrlRef.current);
      previewBlobUrlRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      previewRevisionRef.current += 1;
      stopPreviewAudio();
    };
  }, [stopPreviewAudio]);

  const refreshState = useCallback(async () => {
    try {
      const [nextStatus, nextConfig] = await Promise.all([
        getLocalTtsStatus(),
        getLocalTtsConfig(),
      ]);
      setStatus(nextStatus);
      setConfig(nextConfig);
      setEndpointDraft(nextConfig.hfEndpoint);
      setCustomDirDraft(nextConfig.customModelDir);
      onReadyChange?.(nextStatus.ready);
    } catch {
      // Non-Tauri environments (e.g. unit tests mocking only ../api) stay on defaults.
    }
  }, [onReadyChange]);

  useEffect(() => {
    void refreshState();
  }, [refreshState]);

  const notifyTtsConfigChanged = () => {
    window.dispatchEvent(new CustomEvent("papr:tts-config-changed"));
  };

  const applySavedConfig = async (
    patch: Parameters<typeof saveLocalTtsConfig>[0],
    clearTokenDraft = false,
  ) => {
    setActionError(null);
    try {
      const saved = await saveLocalTtsConfig(patch);
      setConfig(saved);
      setEndpointDraft(saved.hfEndpoint);
      setCustomDirDraft(saved.customModelDir);
      if (clearTokenDraft) {
        setTokenDraft("");
      }
      const nextStatus = await getLocalTtsStatus();
      setStatus(nextStatus);
      onReadyChange?.(nextStatus.ready);
      notifyTtsConfigChanged();
      onToast?.(copy.savedToast);
    } catch (err) {
      setActionError(errorText(err));
    }
  };

  const startDownload = async (kind: "runtime" | "models" | "ja_dict") => {
    const runId = `local-tts-${kind}-${Date.now()}`;
    setActionError(null);
    setActiveRun({ runId, kind });
    setProgress({
      runId,
      stage: kind,
      progress: 0,
      downloadedBytes: 0,
      totalBytes: null,
      elapsedSecs: 0,
      message: null,
    });

    const onEvent = (ev: LocalTtsProgressEvent) => {
      setProgress(ev);
    };

    try {
      const nextStatus =
        kind === "runtime"
          ? await downloadLocalTtsRuntime(runId, onEvent)
          : kind === "models"
            ? await downloadLocalTtsModels(runId, onEvent)
            : await downloadLocalTtsJaDict(runId, onEvent);
      setStatus(nextStatus);
      onReadyChange?.(nextStatus.ready);
      notifyTtsConfigChanged();
    } catch (err) {
      const msg = errorText(err);
      if (kind === "runtime" && /\b404\b/.test(msg)) {
        setActionError(copy.runtimeNotPublishedHint(status.runtimeDir));
      } else {
        setActionError(msg);
      }
    } finally {
      setActiveRun(null);
    }
  };

  const handleCancelDownload = async () => {
    if (!activeRun) return;
    try {
      await cancelLocalTtsDownload(activeRun.runId);
    } catch {
      // Ignore cancel race if download already settled.
    }
  };

  const handleDeleteAll = async () => {
    setDeleting(true);
    setActionError(null);
    try {
      const nextStatus = await deleteLocalTtsAssets("all");
      setStatus(nextStatus);
      onReadyChange?.(nextStatus.ready);
      notifyTtsConfigChanged();
      onToast?.(copy.deletedToast);
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setDeleting(false);
    }
  };

  const handlePickCustomDir = async () => {
    setActionError(null);
    try {
      const picked = await pickLocalTtsModelDir();
      if (picked) {
        await applySavedConfig({ customModelDir: picked });
      }
    } catch (err) {
      setActionError(errorText(err));
    }
  };

  const handlePreviewVoice = async () => {
    const rev = ++previewRevisionRef.current;
    stopPreviewAudio();
    setPreviewing(true);
    setPreviewResult(null);
    try {
      const startedAt = performance.now();
      const audio = await testLocalTtsVoice(config.voice);
      if (rev !== previewRevisionRef.current) return;
      const ms = Math.max(1, Math.round(performance.now() - startedAt));
      const blobUrl = decodeBase64ToBlobUrl(audio.audioBase64, audio.mimeType);
      if (rev !== previewRevisionRef.current) {
        URL.revokeObjectURL(blobUrl);
        return;
      }
      previewBlobUrlRef.current = blobUrl;
      const el = new Audio(blobUrl);
      previewAudioRef.current = el;
      const cleanup = () => {
        if (previewAudioRef.current === el) {
          previewAudioRef.current = null;
        }
        if (previewBlobUrlRef.current === blobUrl) {
          URL.revokeObjectURL(blobUrl);
          previewBlobUrlRef.current = null;
        }
      };
      el.onended = cleanup;
      el.onerror = cleanup;
      await el.play();
      if (rev !== previewRevisionRef.current) {
        stopPreviewAudio();
        return;
      }
      setPreviewResult({ ok: true, text: copy.previewOk(ms) });
    } catch (err) {
      if (rev === previewRevisionRef.current) {
        stopPreviewAudio();
        setPreviewResult({ ok: false, text: errorText(err) });
      }
    } finally {
      if (rev === previewRevisionRef.current) {
        setPreviewing(false);
      }
    }
  };

  const activeVoicePreset =
    LOCAL_TTS_VOICES.find((v) => v.id === config.voice) ?? LOCAL_TTS_VOICES[0];
  const needsJaDict =
    activeVoicePreset.requiresJaDict && !status.jaDictInstalled;
  const pct = progress ? Math.round(progress.progress * 100) : 0;

  return (
    <div id="local-tts-panel" className="local-tts-panel">
      <div className="local-tts-header">
        <div className="local-tts-title-wrap">
          <h4 className="local-tts-title">{copy.title}</h4>
          <p className="local-tts-subtitle">{copy.subtitle}</p>
        </div>
        <div className="local-tts-badges">
          <span className="local-tts-badge">{copy.zeroTelemetryBadge}</span>
          <span
            className={`local-tts-badge ${status.ready ? "is-ready" : "is-warn"}`}
          >
            {status.ready ? copy.statusReady : copy.statusSetupNeeded}
          </span>
        </div>
      </div>

      <Row label={copy.voiceLabel} desc={copy.voiceDesc}>
        <div className="local-tts-voice-row">
          <select
            id="local-tts-voice-select"
            aria-label={copy.voiceLabel}
            className="local-tts-voice-select"
            value={config.voice}
            onChange={(e) => {
              const nextVoice = e.target.value;
              setPreviewResult(null);
              void applySavedConfig({ voice: nextVoice });
            }}
          >
            {LOCAL_TTS_LANG_ORDER.map((lang) => (
              <optgroup key={lang} label={copy.langNames[lang]}>
                {LOCAL_TTS_VOICES.filter((v) => v.lang === lang).map(
                  (voice) => (
                    <option key={voice.id} value={voice.id}>
                      {voice.name} ({voice.id})
                    </option>
                  ),
                )}
              </optgroup>
            ))}
          </select>
          <button
            id="local-tts-preview-btn"
            type="button"
            className="s-btn"
            disabled={previewing || !status.ready}
            onClick={() => void handlePreviewVoice()}
          >
            {previewing ? copy.previewingVoice : copy.previewVoice}
          </button>
          {previewResult && (
            <span
              className={
                previewResult.ok ? "local-tts-test-ok" : "local-tts-test-err"
              }
              role="status"
            >
              {previewResult.text}
            </span>
          )}
        </div>
      </Row>

      {needsJaDict && (
        <div className="local-tts-ja-alert" role="status">
          <span>{copy.jaDictRequiredHint}</span>
          <button
            type="button"
            className="s-btn"
            disabled={activeRun !== null}
            onClick={() => void startDownload("ja_dict")}
          >
            {activeRun?.kind === "ja_dict"
              ? copy.downloadingBtn
              : copy.downloadBtn}
          </button>
        </div>
      )}

      <div className="local-tts-card">
        <h5 className="local-tts-card-title">{copy.assetsHeading}</h5>
        <div className="local-tts-asset-list">
          <div className="local-tts-asset-row">
            <div className="local-tts-asset-info">
              <div className="local-tts-asset-name">
                <span>{copy.runtimeLabel}</span>
                <span
                  className={`local-tts-badge ${status.runtimeInstalled ? "is-ready" : ""}`}
                >
                  {status.runtimeInstalled
                    ? copy.installedBadge
                    : copy.notInstalledBadge}
                </span>
              </div>
              <span className="local-tts-asset-desc">{copy.runtimeDesc}</span>
            </div>
            <button
              id="local-tts-download-runtime"
              type="button"
              className="s-btn"
              disabled={activeRun !== null}
              onClick={() => void startDownload("runtime")}
            >
              {activeRun?.kind === "runtime"
                ? copy.downloadingBtn
                : status.runtimeInstalled
                  ? copy.redownloadBtn
                  : copy.downloadBtn}
            </button>
          </div>

          <div className="local-tts-asset-row">
            <div className="local-tts-asset-info">
              <div className="local-tts-asset-name">
                <span>{copy.modelsLabel}</span>
                <span
                  className={`local-tts-badge ${status.modelsInstalled ? "is-ready" : ""}`}
                >
                  {status.modelsInstalled
                    ? status.usingCustomModelDir
                      ? copy.modelsCustomBadge
                      : copy.installedBadge
                    : copy.notInstalledBadge}
                </span>
              </div>
              <span className="local-tts-asset-desc">{copy.modelsDesc}</span>
            </div>
            <button
              id="local-tts-download-models"
              type="button"
              className="s-btn"
              disabled={activeRun !== null}
              onClick={() => void startDownload("models")}
            >
              {activeRun?.kind === "models"
                ? copy.downloadingBtn
                : status.modelsInstalled
                  ? copy.redownloadBtn
                  : copy.downloadBtn}
            </button>
          </div>
        </div>

        {activeRun && progress && (
          <div className="local-tts-progress-box">
            <div className="local-tts-progress-head">
              <span>
                {copy.stageLabels[progress.stage] ?? progress.stage} ({pct}%)
                {progress.downloadedBytes != null &&
                progress.downloadedBytes > 0
                  ? ` · ${formatBytes(progress.downloadedBytes)}${
                      progress.totalBytes
                        ? ` / ${formatBytes(progress.totalBytes)}`
                        : ""
                    }`
                  : ""}
              </span>
              <button
                id="local-tts-cancel-download"
                type="button"
                className="s-btn"
                onClick={() => void handleCancelDownload()}
              >
                {copy.cancelBtn}
              </button>
            </div>
            <div
              className="local-tts-progress-track"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={pct}
            >
              <div
                className="local-tts-progress-fill"
                style={{ width: `${pct}%` }}
              />
            </div>
          </div>
        )}

        {actionError && (
          <div className="local-tts-test-err" role="alert">
            {actionError}
          </div>
        )}

        <div className="local-tts-disk-row">
          <span>
            {copy.diskUsageLabel}:{" "}
            <strong>{formatBytes(status.diskUsageBytes)}</strong>
          </span>
          <button
            id="local-tts-delete-assets"
            type="button"
            className="s-btn danger"
            disabled={
              deleting ||
              activeRun !== null ||
              (status.diskUsageBytes === 0 &&
                !status.runtimeInstalled &&
                !status.modelsInstalled &&
                !status.jaDictInstalled)
            }
            onClick={() => void handleDeleteAll()}
          >
            {deleting ? copy.deletingBtn : copy.deleteAllBtn}
          </button>
        </div>
      </div>

      <div className="local-tts-card">
        <h5 className="local-tts-card-title">{copy.hfGuideTitle}</h5>
        <ol className="local-tts-guide-steps">
          <li>
            {copy.hfStep1}
            <a
              className="local-tts-link"
              href={HF_REPO_URL}
              onClick={(e) => {
                e.preventDefault();
                void openExternalUrl(HF_REPO_URL);
              }}
            >
              {copy.hfStep1Link}
            </a>
          </li>
          <li>
            {copy.hfStep2}
            <a
              className="local-tts-link"
              href={HF_TOKENS_URL}
              onClick={(e) => {
                e.preventDefault();
                void openExternalUrl(HF_TOKENS_URL);
              }}
            >
              {copy.hfStep2Link}
            </a>
          </li>
        </ol>

        <Row
          label={copy.hfTokenLabel}
          desc={copy.hfTokenDesc}
          className="local-tts-stacked-row"
        >
          <div className="local-tts-inline-controls">
            <input
              id="local-tts-hf-token"
              aria-label={copy.hfTokenLabel}
              className="s-text-input"
              type={showToken ? "text" : "password"}
              {...NO_AUTOCORRECT}
              value={tokenDraft}
              placeholder={
                config.hasHfToken
                  ? copy.hfTokenSavedPlaceholder
                  : copy.hfTokenPlaceholder
              }
              onChange={(e) => setTokenDraft(e.target.value)}
            />
            <button
              type="button"
              className="icon-btn-sm"
              aria-label={showToken ? copy.hfTokenHide : copy.hfTokenShow}
              title={showToken ? copy.hfTokenHide : copy.hfTokenShow}
              onClick={() => setShowToken((v) => !v)}
            >
              <Icon name={showToken ? "eye-off" : "eye"} size={14} />
            </button>
            <button
              id="local-tts-save-token"
              type="button"
              className="s-btn"
              disabled={!tokenDraft.trim()}
              onClick={() =>
                void applySavedConfig({ hfToken: tokenDraft.trim() }, true)
              }
            >
              {copy.hfTokenSaveBtn}
            </button>
            {config.hasHfToken && (
              <button
                id="local-tts-clear-token"
                type="button"
                className="s-btn"
                onClick={() => void applySavedConfig({ hfToken: "" }, true)}
              >
                {copy.hfTokenClearBtn}
              </button>
            )}
            <span
              className={`local-tts-badge ${config.hasHfToken ? "is-ready" : ""}`}
            >
              {config.hasHfToken
                ? copy.hfTokenSavedBadge
                : copy.hfTokenNotSetBadge}
            </span>
          </div>
        </Row>
      </div>

      <details
        className="local-tts-details"
        data-testid="local-tts-advanced-details"
      >
        <summary className="local-tts-details-summary">
          {copy.advancedSummary}
        </summary>
        <div className="local-tts-details-body">
          <div className="local-tts-card">
            <div className="local-tts-asset-row">
              <div className="local-tts-asset-info">
                <div className="local-tts-asset-name">
                  <span>{copy.jaDictLabel}</span>
                  <span
                    className={`local-tts-badge ${status.jaDictInstalled ? "is-ready" : needsJaDict ? "is-warn" : ""}`}
                  >
                    {status.jaDictInstalled
                      ? copy.installedBadge
                      : copy.notInstalledBadge}
                  </span>
                </div>
                <span className="local-tts-asset-desc">{copy.jaDictDesc}</span>
              </div>
              <button
                id="local-tts-download-ja-dict"
                type="button"
                className="s-btn"
                disabled={activeRun !== null}
                onClick={() => void startDownload("ja_dict")}
              >
                {activeRun?.kind === "ja_dict"
                  ? copy.downloadingBtn
                  : status.jaDictInstalled
                    ? copy.redownloadBtn
                    : copy.downloadBtn}
              </button>
            </div>

            <Row
              label={copy.hfEndpointLabel}
              desc={copy.hfEndpointDesc}
              className="local-tts-stacked-row"
            >
              <input
                id="local-tts-hf-endpoint"
                aria-label={copy.hfEndpointLabel}
                className="s-text-input"
                type="text"
                {...NO_AUTOCORRECT}
                value={endpointDraft}
                placeholder={copy.hfEndpointPlaceholder}
                onChange={(e) => setEndpointDraft(e.target.value)}
                onBlur={() => {
                  const trimmed = endpointDraft.trim();
                  if (trimmed !== config.hfEndpoint) {
                    void applySavedConfig({ hfEndpoint: trimmed });
                  }
                }}
              />
            </Row>

            <Row
              label={copy.customDirLabel}
              desc={copy.customDirDesc}
              className="local-tts-stacked-row"
            >
              <div className="local-tts-inline-controls">
                <input
                  id="local-tts-custom-dir"
                  aria-label={copy.customDirLabel}
                  className="s-text-input"
                  type="text"
                  {...NO_AUTOCORRECT}
                  value={customDirDraft}
                  placeholder={copy.customDirPlaceholder}
                  onChange={(e) => setCustomDirDraft(e.target.value)}
                  onBlur={() => {
                    const trimmed = customDirDraft.trim();
                    if (trimmed !== config.customModelDir) {
                      void applySavedConfig({ customModelDir: trimmed });
                    }
                  }}
                />
                <button
                  id="local-tts-pick-dir"
                  type="button"
                  className="s-btn"
                  onClick={() => void handlePickCustomDir()}
                >
                  {copy.customDirBrowse}
                </button>
                {config.customModelDir && (
                  <button
                    id="local-tts-clear-dir"
                    type="button"
                    className="s-btn"
                    onClick={() =>
                      void applySavedConfig({ customModelDir: "" })
                    }
                  >
                    {copy.customDirClear}
                  </button>
                )}
              </div>
            </Row>
          </div>

          <div className="local-tts-license">
            <strong>{copy.licenseTitle}</strong> — {copy.licenseBody}
          </div>
        </div>
      </details>
    </div>
  );
}
