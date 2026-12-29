import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { decodeBase64ToBlobUrl } from "../lib/base64";
import { errorText } from "../lib/errors";
import { NO_AUTOCORRECT } from "../lib/inputProps";
import { getLocalTtsStatus } from "../lib/localTtsApi";
import { getLocalTtsCopy } from "../lib/localTtsI18n";
import { saveTextFile } from "../lib/save";
import {
  consumeSettingsScrollTarget,
  SETTINGS_OPEN_EVENT,
} from "../lib/settingsNav";
import { useUi } from "../store";
import { reportError } from "../toast";
import type {
  AiProvider,
  AiRoutingConfig,
  AiSlotConfig,
  AiTaskKind,
  AiTier,
  OllamaModelInfo,
} from "../types";
import BriefingSchedulesPanel from "./BriefingSchedulesPanel";
import ConfirmDialog from "./ConfirmDialog";
import Icon from "./Icon";
import LocalTtsSettingsPanel from "./LocalTtsSettingsPanel";
import { Row, Select, Toggle } from "./SettingsControls";

type TtsMode = "auto" | "cloud" | "local" | "os";

const TTS_VOICES = [
  "alloy",
  "ash",
  "coral",
  "echo",
  "fable",
  "nova",
  "onyx",
  "sage",
  "shimmer",
] as const;

const PROVIDERS: AiProvider[] = ["anthropic", "openai", "deepseek", "ollama"];

// Module-scoped so every instance (and a remount) serialises writes to the one
// routing config instead of racing on separate per-component chains.
let aiRoutingSaveChain: Promise<void> = Promise.resolve();

const TASKS: AiTaskKind[] = [
  "summary",
  "translate",
  "triage",
  "dedup_cluster",
  "dedup_merge",
  "chat",
  "briefing",
  "topic_synthesize",
  "compile_note",
];

/** The default routing table (mirrors `AiTaskKind::default_tier`). */
const DEFAULT_TIER: Record<AiTaskKind, AiTier> = {
  summary: "fast",
  translate: "fast",
  triage: "fast",
  dedup_cluster: "fast",
  dedup_merge: "strong",
  chat: "strong",
  briefing: "strong",
  topic_synthesize: "strong",
  compile_note: "strong",
};

/** A loopback endpoint may legitimately run without an API key. */
function isLoopbackUrl(url: string): boolean {
  try {
    const h = new URL(url).hostname;
    return (
      h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]"
    );
  } catch {
    return false;
  }
}

/** Locality mirrors the Rust `is_local`: it depends on the endpoint, not the
 *  provider. A blank URL means the provider default, which is loopback for
 *  Ollama and remote for the cloud providers. */
function slotIsLocal(slot: AiSlotConfig): boolean {
  const url = slot.baseUrl.trim();
  if (!url) return slot.provider === "ollama";
  return isLoopbackUrl(url);
}

function needsKey(slot: AiSlotConfig): boolean {
  return !slotIsLocal(slot);
}

/** Whether any slot can serve as the `fallback_local` budget fallback
 *  (mirrors `local_ollama_config` on the Rust side). */
function hasLocalSlot(config: AiRoutingConfig): boolean {
  return [config.strong, config.fast].some(slotIsLocal);
}

function formatUsd(v: number): string {
  return `$${v.toFixed(2)}`;
}

function formatTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}K` : String(n);
}

function formatBytes(n: number): string {
  if (n >= 1 << 30) return `${(n / (1 << 30)).toFixed(1)} GB`;
  if (n >= 1 << 20) return `${(n / (1 << 20)).toFixed(0)} MB`;
  return `${n} B`;
}

/** AI & Models — provider slots, Fast/Strong routing, budget and the usage
 *  ledger, plus the summary/translation/dedup preferences that used to live
 *  in Advanced. */
export default function AiSettingsSection({
  onToast,
}: {
  onToast: (m: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const localTtsCopy = getLocalTtsCopy(i18n.language);
  const qc = useQueryClient();

  const routing = useQuery({
    queryKey: ["ai-routing-config"],
    queryFn: api.getAiRoutingConfig,
  });
  const usage = useQuery({
    queryKey: ["ai-usage-summary"],
    queryFn: () => api.getAiUsageSummary(0),
  });

  const [config, setConfig] = useState<AiRoutingConfig | null>(null);
  const configRef = useRef<AiRoutingConfig | null>(null);

  useEffect(() => {
    if (!routing.data) return;
    // Seed once: a background refetch must not clobber an in-progress edit.
    if (configRef.current) return;
    configRef.current = routing.data;
    setConfig(routing.data);
  }, [routing.data]);

  /** Replace the draft and persist it, serialised so writes land in order. */
  const commit = (next: AiRoutingConfig) => {
    configRef.current = next;
    setConfig(next);
    aiRoutingSaveChain = aiRoutingSaveChain
      .then(() => api.saveAiRoutingConfig(next))
      .then(() => {
        // Keep the cached routing config in step with what was just persisted;
        // otherwise a remount can re-seed the form from the stale pre-save copy.
        qc.setQueryData(["ai-routing-config"], next);
        window.dispatchEvent(new CustomEvent("papr:tts-config-changed"));
        onToast(
          t("settings.advanced.aiSaved", { label: t("settings.nav.ai") }),
        );
      })
      .catch(reportError);
  };

  /** Replace the draft without writing (typing in a text field). */
  const patch = (next: AiRoutingConfig) => {
    configRef.current = next;
    setConfig(next);
  };

  /** Commit a single top-level field, reading the latest draft. */
  const commitField = <K extends keyof AiRoutingConfig>(
    field: K,
    value: AiRoutingConfig[K],
  ) => {
    const cur = configRef.current;
    if (cur) commit({ ...cur, [field]: value });
  };

  const setSlot = (
    which: "strong" | "fast",
    field: keyof AiSlotConfig,
    value: string,
    persist: boolean,
  ) => {
    const cur = configRef.current;
    if (!cur) return;
    const next = { ...cur, [which]: { ...cur[which], [field]: value } };
    // Editing a slot invalidates any shown or in-flight connection test for
    // the old values; bump the revision so a late response cannot land, and
    // clear the busy state too or the button stays disabled forever.
    testRevision.current += 1;
    setTesting(null);
    setTestResult(null);
    persist ? commit(next) : patch(next);
  };

  const setTaskTier = (task: AiTaskKind, tier: AiTier) => {
    const cur = configRef.current;
    if (!cur) return;
    const taskRoutes = { ...cur.taskRoutes };
    if (tier === DEFAULT_TIER[task]) delete taskRoutes[task];
    else taskRoutes[task] = tier;
    commit({ ...cur, taskRoutes });
  };

  const resetRoutes = () => {
    const cur = configRef.current;
    if (!cur) return;
    commit({ ...cur, taskRoutes: {} });
  };

  // ── slot connection test ──
  const [testing, setTesting] = useState<"strong" | "fast" | null>(null);
  const [testResult, setTestResult] = useState<{
    which: "strong" | "fast";
    ok: boolean;
    text: string;
  } | null>(null);
  const testRevision = useRef(0);

  const runTest = (which: "strong" | "fast") => {
    const cur = configRef.current;
    if (!cur) return;
    const slot = cur[which];
    const revision = ++testRevision.current;
    setTesting(which);
    setTestResult(null);
    api
      .testAi({
        provider: slot.provider,
        apiKey: slot.apiKey.trim(),
        model: slot.model.trim(),
        baseUrl: slot.baseUrl.trim(),
        slot: which,
      })
      .then((r) => {
        if (revision !== testRevision.current) return;
        setTestResult({
          which,
          ok: true,
          text: t("settings.advanced.aiTestOk", {
            model: r.model,
            ms: r.latencyMs,
          }),
        });
      })
      .catch((e) => {
        if (revision === testRevision.current)
          setTestResult({ which, ok: false, text: errorText(e) });
      })
      .finally(() => {
        // Only the current request may clear the busy state: an earlier
        // Strong test finishing must not re-enable a Fast test still running.
        if (revision === testRevision.current) setTesting(null);
      });
  };

  // ── Ollama model probe ──
  const [models, setModels] = useState<
    Record<"strong" | "fast", OllamaModelInfo[]>
  >({
    strong: [],
    fast: [],
  });
  const [detecting, setDetecting] = useState<"strong" | "fast" | null>(null);
  const [detectError, setDetectError] = useState<"strong" | "fast" | null>(
    null,
  );
  const [detectEmpty, setDetectEmpty] = useState<"strong" | "fast" | null>(
    null,
  );

  const detect = async (which: "strong" | "fast") => {
    const cur = configRef.current;
    if (!cur) return;
    setDetecting(which);
    setDetectError(null);
    setDetectEmpty(null);
    try {
      const found = await api.detectOllamaModels(
        cur[which].baseUrl.trim() || undefined,
      );
      setModels((m) => ({ ...m, [which]: found }));
      // A valid empty list means Ollama is up but has no models — distinct
      // from an unreachable/invalid endpoint, which rejects above.
      setDetectEmpty(found.length === 0 ? which : null);
      // Spec §5.1 chain A step 4: an empty model field adopts the first
      // non-embedding model the server reports, so the slot is usable at once.
      // Re-read the live draft: the user may have typed a model or switched
      // provider while the probe was in flight, and must not be clobbered.
      const live = configRef.current;
      const sameSlot =
        live &&
        live[which].provider === cur[which].provider &&
        live[which].baseUrl.trim() === cur[which].baseUrl.trim();
      if (sameSlot && !live[which].model.trim()) {
        const first = found.find((m) => !/embed/i.test(m.name));
        if (first) setSlot(which, "model", first.name, true);
      }
    } catch {
      setModels((m) => ({ ...m, [which]: [] }));
      setDetectEmpty(null);
      setDetectError(which);
    } finally {
      setDetecting(null);
    }
  };

  // ── summary preferences ──
  const autoSummarize = useUi((s) => s.prefs.autoSummarize);
  const setPref = useUi((s) => s.setPref);
  const [prompt, setPrompt] = useState("");
  const [savedPrompt, setSavedPrompt] = useState("");
  // The baseline as last persisted, read inside the serialised save chain so a
  // blur compares against what the previous save actually wrote.
  const savedPromptRef = useRef("");
  // Set on the first keystroke: a late init callback must not overwrite text
  // the user already typed (and possibly saved) while settings were loading.
  const promptEdited = useRef(false);
  // Whether `savedPromptRef` holds the stored value yet. Before the init read
  // returns the baseline is UNKNOWN, not "", so a blur that clears the field
  // must still write the empty string instead of matching the placeholder.
  const promptLoaded = useRef(false);
  // Serialises prompt writes: only a persisted value becomes the new baseline,
  // and an older save can never complete after (and clobber) a newer one.
  const promptSaveChain = useRef<Promise<void>>(Promise.resolve());
  const [defaultPrompt, setDefaultPrompt] = useState("");

  useEffect(() => {
    Promise.all([
      api.getSetting("ai_summary_prompt"),
      api.defaultSummaryPrompt().catch(() => ""),
    ])
      .then(([sp, dp]) => {
        if (sp && !promptEdited.current) {
          setPrompt(sp);
          setSavedPrompt(sp);
          savedPromptRef.current = sp;
        }
        // Whether or not the user already edited, the stored value is now
        // known: a later blur may safely treat an equal value as "no change".
        promptLoaded.current = true;
        if (typeof dp === "string") setDefaultPrompt(dp);
      })
      .catch(reportError);
  }, []);

  const saveSetting = (key: string, value: string, label: string) =>
    api
      .setSetting(key, value)
      .then(() => {
        if (key.startsWith("tts_")) {
          window.dispatchEvent(new CustomEvent("papr:tts-config-changed"));
        }
        onToast(t("settings.advanced.aiSaved", { label }));
        return true;
      })
      .catch((e) => {
        reportError(e);
        return false;
      });

  // ── Spoken Briefing TTS settings ──
  const [ttsMode, setTtsMode] = useState<TtsMode>("auto");
  const [localTtsReady, setLocalTtsReady] = useState(false);

  useEffect(() => {
    let active = true;
    const refreshLocalReady = () => {
      getLocalTtsStatus()
        .then((st) => {
          if (active) setLocalTtsReady(st.ready);
        })
        .catch(() => {});
    };
    refreshLocalReady();
    window.addEventListener("papr:tts-config-changed", refreshLocalReady);
    return () => {
      active = false;
      window.removeEventListener("papr:tts-config-changed", refreshLocalReady);
    };
  }, []);
  const [ttsApiKey, setTtsApiKey] = useState("");
  const [ttsBaseUrl, setTtsBaseUrl] = useState("");
  const [ttsModel, setTtsModel] = useState("");
  const [ttsVoice, setTtsVoice] = useState("");
  const [showTtsKey, setShowTtsKey] = useState(false);
  const [ttsTesting, setTtsTesting] = useState(false);
  const [ttsTestResult, setTtsTestResult] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);
  const ttsTestRevision = useRef(0);
  const ttsTestAudioRef = useRef<HTMLAudioElement | null>(null);
  const ttsTestBlobUrlRef = useRef<string | null>(null);
  const ttsSectionRef = useRef<HTMLDivElement>(null);

  const stopTtsTestAudio = () => {
    const el = ttsTestAudioRef.current;
    if (el) {
      el.onended = null;
      el.onerror = null;
      el.pause();
      el.removeAttribute("src");
      ttsTestAudioRef.current = null;
    }
    if (ttsTestBlobUrlRef.current) {
      URL.revokeObjectURL(ttsTestBlobUrlRef.current);
      ttsTestBlobUrlRef.current = null;
    }
  };

  const invalidateTtsTest = () => {
    ttsTestRevision.current += 1;
    setTtsTesting(false);
    setTtsTestResult(null);
    stopTtsTestAudio();
  };

  useEffect(() => {
    return () => {
      ttsTestRevision.current += 1;
      const el = ttsTestAudioRef.current;
      if (el) {
        el.onended = null;
        el.onerror = null;
        el.pause();
        el.removeAttribute("src");
        ttsTestAudioRef.current = null;
      }
      if (ttsTestBlobUrlRef.current) {
        URL.revokeObjectURL(ttsTestBlobUrlRef.current);
        ttsTestBlobUrlRef.current = null;
      }
    };
  }, []);

  const runTtsTest = async () => {
    const revision = ++ttsTestRevision.current;
    stopTtsTestAudio();
    setTtsTesting(true);
    setTtsTestResult(null);

    const trimmedKey = ttsApiKey.trim();
    const trimmedBaseUrl = ttsBaseUrl.trim();
    const trimmedModel = ttsModel.trim();
    const trimmedVoice = ttsVoice.trim();
    if (trimmedKey !== ttsApiKey) setTtsApiKey(trimmedKey);
    if (trimmedBaseUrl !== ttsBaseUrl) setTtsBaseUrl(trimmedBaseUrl);
    if (trimmedModel !== ttsModel) setTtsModel(trimmedModel);
    if (trimmedVoice !== ttsVoice) setTtsVoice(trimmedVoice);

    try {
      await Promise.all([
        api.setSetting("tts_mode", ttsMode),
        api.setSetting("tts_api_key", trimmedKey),
        api.setSetting("tts_base_url", trimmedBaseUrl),
        api.setSetting("tts_model", trimmedModel),
        api.setSetting("tts_voice", trimmedVoice),
      ]);
      window.dispatchEvent(new CustomEvent("papr:tts-config-changed"));
      if (revision !== ttsTestRevision.current) return;

      const startedAt = performance.now();
      const audio = await api.synthesizeTtsSpeech(
        t("settings.ai.ttsTestSample"),
      );
      if (revision !== ttsTestRevision.current) return;

      const ms = Math.max(1, Math.round(performance.now() - startedAt));
      const blobUrl = decodeBase64ToBlobUrl(audio.audioBase64, audio.mimeType);
      if (revision !== ttsTestRevision.current) {
        URL.revokeObjectURL(blobUrl);
        return;
      }
      ttsTestBlobUrlRef.current = blobUrl;
      const el = new Audio(blobUrl);
      ttsTestAudioRef.current = el;
      const cleanupAudio = () => {
        if (ttsTestAudioRef.current === el) {
          ttsTestAudioRef.current = null;
        }
        if (ttsTestBlobUrlRef.current === blobUrl) {
          URL.revokeObjectURL(blobUrl);
          ttsTestBlobUrlRef.current = null;
        }
      };
      el.onended = cleanupAudio;
      el.onerror = cleanupAudio;
      await el.play();
      if (revision !== ttsTestRevision.current) {
        stopTtsTestAudio();
        return;
      }
      setTtsTestResult({
        ok: true,
        text: t("settings.ai.ttsTestOk", { ms }),
      });
    } catch (e) {
      if (revision === ttsTestRevision.current) {
        stopTtsTestAudio();
        setTtsTestResult({ ok: false, text: errorText(e) });
      }
    } finally {
      if (revision === ttsTestRevision.current) {
        setTtsTesting(false);
      }
    }
  };

  useEffect(() => {
    Promise.all([
      api.getSetting("tts_mode"),
      api.getSetting("tts_api_key"),
      api.getSetting("tts_base_url"),
      api.getSetting("tts_model"),
      api.getSetting("tts_voice"),
    ])
      .then(([mode, key, baseUrl, model, voice]) => {
        if (
          mode === "cloud" ||
          mode === "local" ||
          mode === "os" ||
          mode === "auto"
        ) {
          setTtsMode(mode);
        }
        if (typeof key === "string") setTtsApiKey(key);
        if (typeof baseUrl === "string") setTtsBaseUrl(baseUrl);
        if (typeof model === "string") setTtsModel(model);
        if (typeof voice === "string") setTtsVoice(voice);
      })
      .catch(reportError);
  }, []);

  useEffect(() => {
    if (!config) return;
    const scrollIfRequested = () => {
      if (!consumeSettingsScrollTarget("briefing-tts-section")) return;
      const el = ttsSectionRef.current;
      if (el && typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    };
    scrollIfRequested();
    window.addEventListener(SETTINGS_OPEN_EVENT, scrollIfRequested);
    return () => {
      window.removeEventListener(SETTINGS_OPEN_EVENT, scrollIfRequested);
    };
  }, [config]);

  // ── ledger ──
  const [confirmClear, setConfirmClear] = useState(false);

  const exportCsv = async () => {
    try {
      const csv = await api.exportAiUsageCsv(0);
      await saveTextFile(csv, "ai-usage.csv", "CSV", ["csv"]);
    } catch (e) {
      reportError(e);
    }
  };

  const clearLogs = async () => {
    try {
      await api.clearAiUsageLogs();
      await qc.invalidateQueries({ queryKey: ["ai-usage-summary"] });
    } catch (e) {
      reportError(e);
    }
  };

  if (!config) {
    // Distinguish "still loading" from "failed to load": the latter needs a
    // visible error and a retry instead of a silently blank section.
    if (routing.isError) {
      return (
        <div className="settings-group">
          <p className="settings-group-desc">{errorText(routing.error)}</p>
          <button
            className="s-btn"
            type="button"
            onClick={() => routing.refetch()}
          >
            {t("common.retry")}
          </button>
        </div>
      );
    }
    return null;
  }

  const usageData = usage.data;
  // Prefer the config being edited: the usage summary is a separate query and
  // still holds the pre-save limit/warn values until it refetches.
  const limit = config.monthlyLimitUsd;
  const used = usageData?.cloudEstimatedUsd ?? 0;
  const warnPct = config.warnPct;
  const pct = limit > 0 ? Math.min(100, (used / limit) * 100) : 0;
  const barClass = pct >= 100 ? "is-danger" : pct >= warnPct ? "is-warn" : "";
  const maxTaskUsd = Math.max(
    0,
    ...(usageData?.byTask ?? []).map((b) => b.estimatedUsd),
  );

  return (
    <>
      <p className="settings-group-desc">{t("settings.ai.intro")}</p>
      <SlotSection
        which="strong"
        title={t("settings.ai.strongTitle")}
        slot={config.strong}
        testing={testing === "strong"}
        testResult={testResult?.which === "strong" ? testResult : null}
        models={models.strong}
        detecting={detecting === "strong"}
        detectError={detectError === "strong"}
        detectEmpty={detectEmpty === "strong"}
        onDetect={() => detect("strong")}
        onTest={() => runTest("strong")}
        onChange={(field, value, persist) =>
          setSlot("strong", field, value, persist)
        }
      />

      <div className="settings-group">
        <h3 className="settings-group-title">{t("settings.ai.fastTitle")}</h3>
        <Row
          label={t("settings.ai.fastEnabled")}
          desc={t("settings.ai.fastEnabledDesc")}
        >
          <Toggle
            id="ai-fast-toggle"
            checked={config.fastEnabled}
            onChange={(v) => commitField("fastEnabled", v)}
          />
        </Row>
        {config.fastEnabled ? (
          <SlotSection
            which="fast"
            nested
            title=""
            slot={config.fast}
            testing={testing === "fast"}
            testResult={testResult?.which === "fast" ? testResult : null}
            models={models.fast}
            detecting={detecting === "fast"}
            detectError={detectError === "fast"}
            detectEmpty={detectEmpty === "fast"}
            onDetect={() => detect("fast")}
            onTest={() => runTest("fast")}
            onChange={(field, value, persist) =>
              setSlot("fast", field, value, persist)
            }
          />
        ) : (
          <p className="settings-group-desc">
            {t("settings.ai.fastFallbackHint")}
          </p>
        )}
      </div>

      <div className="settings-group">
        <div className="ai-group-head">
          <h3 className="settings-group-title">
            {t("settings.ai.routingTitle")}
          </h3>
          <button className="s-btn" type="button" onClick={resetRoutes}>
            {t("settings.ai.routingReset")}
          </button>
        </div>
        <div className="ai-route-grid">
          {TASKS.map((task) => (
            <Row key={task} label={t(`settings.ai.task.${task}`)}>
              <Select
                id={`ai-route-select-${task}`}
                value={config.taskRoutes[task] ?? DEFAULT_TIER[task]}
                options={[
                  { value: "fast", label: t("settings.ai.tierFast") },
                  { value: "strong", label: t("settings.ai.tierStrong") },
                ]}
                onChange={(v) => setTaskTier(task, v)}
              />
            </Row>
          ))}
        </div>
      </div>

      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.ai.budgetTitle")}
          {usageData?.periodLabel ? ` · ${usageData.periodLabel}` : ""}
        </h3>
        <div className="ai-budget-card">
          <div className="ai-budget-head">
            <span>
              {t("settings.ai.budgetUsedLabel", {
                used: formatUsd(used),
                limit:
                  limit > 0
                    ? formatUsd(limit)
                    : t("settings.ai.budgetUnlimited"),
              })}
            </span>
            {usageData && usageData.localRequests > 0 && (
              <span className="ai-budget-local">
                {t("settings.ai.budgetLocalSaved", {
                  count: usageData.localRequests,
                })}
              </span>
            )}
          </div>
          <div
            className="ai-budget-bar"
            id="ai-budget-bar"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(pct)}
          >
            <div
              className={`ai-budget-fill ${barClass}`}
              style={{ width: `${pct}%` }}
            />
          </div>
          <div className="ai-budget-meta">
            {limit > 0 ? `${pct.toFixed(1)}%` : "—"}
            {usageData && (
              <span>
                {t("settings.ai.budgetTotals", {
                  input: formatTokens(usageData.totalInputTokens),
                  output: formatTokens(usageData.totalOutputTokens),
                  count: usageData.totalRequests,
                })}
              </span>
            )}
          </div>
          {usageData && usageData.totalRequests === 0 && (
            <div className="ai-budget-empty">
              {t("settings.ai.budgetEmpty")}
            </div>
          )}
          {usage.isPending && (
            <div className="ai-usage-skeleton" aria-hidden="true">
              <div className="ai-budget-bar" />
              <div className="ai-budget-bar" />
            </div>
          )}
          {usageData && usageData.byTask.length > 0 && (
            <div className="ai-usage-bars">
              {[...usageData.byTask]
                .sort((a, b) => b.estimatedUsd - a.estimatedUsd)
                .map((b) => (
                  <div className="ai-usage-row" key={b.taskKind}>
                    <span className="ai-usage-name">
                      {t(`settings.ai.task.${b.taskKind}`, {
                        defaultValue: b.taskKind,
                      })}
                    </span>
                    <div className="ai-budget-bar">
                      <div
                        className="ai-budget-fill"
                        style={{
                          width:
                            maxTaskUsd > 0
                              ? `${(b.estimatedUsd / maxTaskUsd) * 100}%`
                              : "0%",
                        }}
                      />
                    </div>
                    <span className="ai-usage-num">
                      {formatUsd(b.estimatedUsd)} · {b.requestCount}
                    </span>
                  </div>
                ))}
            </div>
          )}
          <div className="ai-budget-actions">
            <button className="s-btn" type="button" onClick={exportCsv}>
              {t("settings.ai.budgetExportCsv")}
            </button>
            <button
              className="s-btn danger"
              type="button"
              onClick={() => setConfirmClear(true)}
            >
              {t("settings.ai.budgetClear")}
            </button>
          </div>
        </div>
        <Row
          label={t("settings.ai.budgetMonthlyLimit")}
          desc={t("settings.ai.budgetMonthlyLimitDesc")}
        >
          <input
            className="s-text-input"
            type="number"
            aria-label={t("settings.ai.budgetMonthlyLimit")}
            min={0}
            step={0.5}
            value={config.monthlyLimitUsd}
            onChange={(e) =>
              patch({ ...config, monthlyLimitUsd: Number(e.target.value) || 0 })
            }
            onBlur={() =>
              commitField(
                "monthlyLimitUsd",
                Math.max(0, configRef.current?.monthlyLimitUsd ?? 0),
              )
            }
          />
        </Row>
        <Row label={t("settings.ai.budgetWarnPct")}>
          <input
            className="s-text-input"
            type="number"
            aria-label={t("settings.ai.budgetWarnPct")}
            min={50}
            max={99}
            step={1}
            value={config.warnPct}
            onChange={(e) =>
              patch({ ...config, warnPct: Number(e.target.value) || 80 })
            }
            onBlur={() =>
              commitField(
                "warnPct",
                Math.min(
                  99,
                  Math.max(50, Math.round(configRef.current?.warnPct ?? 80)),
                ),
              )
            }
          />
        </Row>
        <Row label={t("settings.ai.budgetPolicy")}>
          <Select
            id="ai-budget-policy"
            value={config.exceededPolicy}
            options={[
              { value: "block", label: t("settings.ai.budgetPolicyBlock") },
              {
                value: "fallback_local",
                label: t("settings.ai.budgetPolicyFallback"),
              },
            ]}
            onChange={(v) => commitField("exceededPolicy", v)}
          />
        </Row>
        {config.exceededPolicy === "fallback_local" &&
          !hasLocalSlot(config) && (
            <div className="ai-budget-hint">
              {t("settings.ai.budgetPolicyFallbackHint")}
            </div>
          )}
      </div>

      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.advanced.aiSummary")}
        </h3>
        <Row
          label={t("settings.advanced.autoSummarize")}
          desc={t("settings.advanced.autoSummarizeDesc")}
        >
          <Toggle
            checked={autoSummarize}
            onChange={(v) => setPref({ autoSummarize: v })}
          />
        </Row>
        <div className="ai-prompt">
          <div className="ai-prompt-label">
            <span>{t("settings.advanced.aiPromptLabel")}</span>
            <button
              className="s-btn"
              type="button"
              disabled={!prompt && savedPrompt === ""}
              onClick={() => {
                promptEdited.current = true;
                setPrompt("");
                promptSaveChain.current = promptSaveChain.current.then(
                  async () => {
                    // Only a persisted clear moves the baseline; on failure the
                    // old text stays so a refocus+blur retries the reset.
                    const ok = await saveSetting(
                      "ai_summary_prompt",
                      "",
                      t("settings.advanced.aiPromptLabel"),
                    );
                    if (ok) {
                      savedPromptRef.current = "";
                      setSavedPrompt("");
                    }
                  },
                );
              }}
            >
              {t("settings.advanced.aiPromptReset")}
            </button>
          </div>
          <p className="settings-group-desc">
            {t("settings.advanced.aiPromptDesc")}
          </p>
          <textarea
            className="rule-input ai-prompt-input"
            aria-label={t("settings.advanced.aiPromptLabel")}
            {...NO_AUTOCORRECT}
            value={prompt}
            placeholder={defaultPrompt}
            onChange={(e) => {
              promptEdited.current = true;
              setPrompt(e.target.value);
            }}
            onBlur={() => {
              // A blur is user interaction too: clearing the field back to ""
              // leaves the value unchanged, so `onChange` may never fire, yet a
              // late init callback must still not resurrect the stored text.
              promptEdited.current = true;
              const trimmed = prompt.trim();
              if (trimmed !== prompt) setPrompt(trimmed);
              promptSaveChain.current = promptSaveChain.current.then(
                async () => {
                  // Compare inside the chain: a previous save may have just moved
                  // the baseline, and this one must not re-send its own text.
                  // Before the init read returns the baseline is unknown (not ""),
                  // so an explicit clear must still be written rather than
                  // matching the placeholder baseline and being dropped.
                  if (
                    promptLoaded.current &&
                    trimmed === savedPromptRef.current
                  )
                    return;
                  const ok = await saveSetting(
                    "ai_summary_prompt",
                    trimmed,
                    t("settings.advanced.aiPromptLabel"),
                  );
                  // Keep the old baseline on failure so the same text can be
                  // submitted again; move it only once the write landed.
                  if (ok) {
                    savedPromptRef.current = trimmed;
                    setSavedPrompt(trimmed);
                  }
                },
              );
            }}
            rows={6}
          />
        </div>
      </div>

      <div
        id="briefing-tts-section"
        ref={ttsSectionRef}
        className="settings-group"
      >
        <h3 className="settings-group-title">{t("settings.ai.ttsTitle")}</h3>
        <p className="settings-group-desc">{t("settings.ai.ttsDesc")}</p>
        <Row label={t("settings.ai.ttsMode")}>
          <Select
            id="ai-tts-mode"
            value={ttsMode}
            options={[
              { value: "auto", label: t("settings.ai.ttsModeAuto") },
              { value: "cloud", label: t("settings.ai.ttsModeCloud") },
              { value: "local", label: localTtsCopy.modeOptionLabel },
              { value: "os", label: t("settings.ai.ttsModeOs") },
            ]}
            onChange={(v) => {
              const next = v as TtsMode;
              setTtsMode(next);
              invalidateTtsTest();
              void saveSetting("tts_mode", next, t("settings.ai.ttsMode"));
            }}
          />
        </Row>
        <div className="briefing-tts-status" role="status">
          {ttsMode === "os"
            ? t("settings.ai.ttsSourceOs")
            : ttsMode === "local"
              ? localTtsReady
                ? localTtsCopy.modeStatusReady
                : localTtsCopy.modeStatusMissing
              : ttsApiKey.trim()
                ? t("settings.ai.ttsSourceDedicated")
                : config.strong.provider === "openai" &&
                    config.strong.apiKey.trim()
                  ? t("settings.ai.ttsSourceInherited")
                  : ttsMode === "cloud"
                    ? t("settings.ai.ttsSourceMissingKey")
                    : localTtsReady
                      ? localTtsCopy.modeStatusReady
                      : t("settings.ai.ttsSourceOs")}
        </div>
        {ttsMode === "auto" && (
          <div className="tts-auto-summary" data-testid="tts-auto-summary">
            <div className="tts-auto-summary-head">
              <span className="tts-auto-summary-title">
                {localTtsCopy.autoSummaryTitle}
              </span>
              <span className="tts-auto-summary-desc">
                {localTtsCopy.autoSummaryDesc}
              </span>
            </div>
            <div className="tts-auto-steps">
              <div className="tts-auto-step">
                <div className="tts-auto-step-main">
                  <span className="tts-auto-step-name">
                    {localTtsCopy.autoStepCloud}
                  </span>
                  <span
                    className={`local-tts-badge ${
                      ttsApiKey.trim() ||
                      (
                        config.strong.provider === "openai" &&
                          config.strong.apiKey.trim()
                      )
                        ? "is-ready"
                        : ""
                    }`}
                  >
                    {ttsApiKey.trim() ||
                    (config.strong.provider === "openai" &&
                      config.strong.apiKey.trim())
                      ? localTtsCopy.autoConfigured
                      : localTtsCopy.autoNotConfigured}
                  </span>
                </div>
                <button
                  type="button"
                  className="s-btn"
                  data-testid="tts-auto-jump-cloud"
                  onClick={() => {
                    setTtsMode("cloud");
                    invalidateTtsTest();
                    void saveSetting(
                      "tts_mode",
                      "cloud",
                      t("settings.ai.ttsMode"),
                    );
                  }}
                >
                  {localTtsCopy.autoConfigureBtn}
                </button>
              </div>
              <div className="tts-auto-step">
                <div className="tts-auto-step-main">
                  <span className="tts-auto-step-name">
                    {localTtsCopy.autoStepLocal}
                  </span>
                  <span
                    className={`local-tts-badge ${localTtsReady ? "is-ready" : ""}`}
                  >
                    {localTtsReady
                      ? localTtsCopy.statusReady
                      : localTtsCopy.statusSetupNeeded}
                  </span>
                </div>
                <button
                  type="button"
                  className="s-btn"
                  data-testid="tts-auto-jump-local"
                  onClick={() => {
                    setTtsMode("local");
                    invalidateTtsTest();
                    void saveSetting(
                      "tts_mode",
                      "local",
                      t("settings.ai.ttsMode"),
                    );
                  }}
                >
                  {localTtsCopy.autoConfigureBtn}
                </button>
              </div>
              <div className="tts-auto-step">
                <div className="tts-auto-step-main">
                  <span className="tts-auto-step-name">
                    {localTtsCopy.autoStepOs}
                  </span>
                  <span className="local-tts-badge is-ready">
                    {localTtsCopy.autoAlwaysAvailable}
                  </span>
                </div>
              </div>
            </div>
          </div>
        )}
        {ttsMode === "cloud" && (
          <>
            <Row
              label={t("settings.ai.ttsApiKey")}
              desc={t("settings.ai.ttsApiKeyDesc")}
            >
              <div className="briefing-tts-key-row">
                <input
                  id="ai-tts-apikey"
                  aria-label={t("settings.ai.ttsApiKey")}
                  className="s-text-input"
                  type={showTtsKey ? "text" : "password"}
                  {...NO_AUTOCORRECT}
                  value={ttsApiKey}
                  placeholder={
                    config.strong.provider === "openai" &&
                    config.strong.apiKey.trim()
                      ? t("settings.ai.ttsSourceInherited")
                      : "sk-…"
                  }
                  onChange={(e) => {
                    setTtsApiKey(e.target.value);
                    invalidateTtsTest();
                  }}
                  onBlur={() => {
                    const trimmed = ttsApiKey.trim();
                    if (trimmed !== ttsApiKey) setTtsApiKey(trimmed);
                    void saveSetting(
                      "tts_api_key",
                      trimmed,
                      t("settings.ai.ttsApiKey"),
                    );
                  }}
                />
                <button
                  type="button"
                  className="icon-btn-sm"
                  aria-label={
                    showTtsKey
                      ? t("settings.ai.ttsHideKey")
                      : t("settings.ai.ttsShowKey")
                  }
                  title={
                    showTtsKey
                      ? t("settings.ai.ttsHideKey")
                      : t("settings.ai.ttsShowKey")
                  }
                  onClick={() => setShowTtsKey((v) => !v)}
                >
                  <Icon name={showTtsKey ? "eye-off" : "eye"} size={14} />
                </button>
              </div>
            </Row>
            <Row
              label={t("settings.ai.ttsBaseUrl")}
              desc={t("settings.ai.ttsBaseUrlDesc")}
            >
              <input
                id="ai-tts-baseurl"
                aria-label={t("settings.ai.ttsBaseUrl")}
                className="s-text-input"
                type="text"
                {...NO_AUTOCORRECT}
                value={ttsBaseUrl}
                placeholder={
                  config.strong.provider === "openai" &&
                  config.strong.baseUrl.trim()
                    ? config.strong.baseUrl.trim()
                    : "https://api.openai.com/v1"
                }
                onChange={(e) => {
                  setTtsBaseUrl(e.target.value);
                  invalidateTtsTest();
                }}
                onBlur={() => {
                  const trimmed = ttsBaseUrl.trim();
                  if (trimmed !== ttsBaseUrl) setTtsBaseUrl(trimmed);
                  void saveSetting(
                    "tts_base_url",
                    trimmed,
                    t("settings.ai.ttsBaseUrl"),
                  );
                }}
              />
            </Row>
            <Row
              label={t("settings.ai.ttsModel")}
              desc={t("settings.ai.ttsModelDesc")}
            >
              <input
                id="ai-tts-model"
                aria-label={t("settings.ai.ttsModel")}
                className="s-text-input"
                type="text"
                {...NO_AUTOCORRECT}
                value={ttsModel}
                placeholder="tts-1"
                onChange={(e) => {
                  setTtsModel(e.target.value);
                  invalidateTtsTest();
                }}
                onBlur={() => {
                  const trimmed = ttsModel.trim();
                  if (trimmed !== ttsModel) setTtsModel(trimmed);
                  void saveSetting(
                    "tts_model",
                    trimmed,
                    t("settings.ai.ttsModel"),
                  );
                }}
              />
            </Row>
            <Row
              label={t("settings.ai.ttsVoice")}
              desc={t("settings.ai.ttsVoiceDesc")}
            >
              <>
                <input
                  id="ai-tts-voice"
                  aria-label={t("settings.ai.ttsVoice")}
                  className="s-text-input"
                  type="text"
                  list="ai-tts-voice-presets"
                  {...NO_AUTOCORRECT}
                  value={ttsVoice}
                  placeholder="alloy"
                  onChange={(e) => {
                    setTtsVoice(e.target.value);
                    invalidateTtsTest();
                  }}
                  onBlur={() => {
                    const trimmed = ttsVoice.trim();
                    if (trimmed !== ttsVoice) setTtsVoice(trimmed);
                    void saveSetting(
                      "tts_voice",
                      trimmed,
                      t("settings.ai.ttsVoice"),
                    );
                  }}
                />
                <datalist id="ai-tts-voice-presets">
                  {TTS_VOICES.map((v) => (
                    <option key={v} value={v} />
                  ))}
                </datalist>
              </>
            </Row>
            <Row
              label={t("settings.ai.ttsTest")}
              desc={t("settings.ai.ttsTestDesc")}
            >
              <div className="ai-test">
                <button
                  id="ai-tts-test"
                  className="s-btn"
                  type="button"
                  disabled={
                    ttsTesting ||
                    (!ttsApiKey.trim() &&
                      !(
                        config.strong.provider === "openai" &&
                        config.strong.apiKey.trim()
                      ))
                  }
                  onClick={() => void runTtsTest()}
                >
                  {ttsTesting
                    ? t("settings.ai.ttsTesting")
                    : t("settings.ai.ttsTest")}
                </button>
                {ttsTestResult && (
                  <span
                    className={ttsTestResult.ok ? "ai-test-ok" : "ai-test-err"}
                    role="status"
                  >
                    {ttsTestResult.text}
                  </span>
                )}
              </div>
            </Row>
          </>
        )}
        {ttsMode === "local" && (
          <LocalTtsSettingsPanel
            onToast={onToast}
            onReadyChange={setLocalTtsReady}
          />
        )}
      </div>

      <div className="settings-group">
        <BriefingSchedulesPanel showSmtp />
      </div>

      {confirmClear && (
        <ConfirmDialog
          title={t("settings.ai.budgetClear")}
          message={t("settings.ai.budgetClearConfirm")}
          confirmLabel={t("settings.ai.budgetClear")}
          onConfirm={clearLogs}
          onClose={() => setConfirmClear(false)}
        />
      )}
    </>
  );
}

/** One provider slot: provider, key, model (+ Ollama probe), Base URL, test. */
function SlotSection({
  which,
  title,
  slot,
  testing,
  testResult,
  models,
  detecting,
  detectError,
  detectEmpty,
  onDetect,
  onTest,
  onChange,
  nested,
}: {
  which: "strong" | "fast";
  title: string;
  slot: AiSlotConfig;
  testing: boolean;
  testResult: { ok: boolean; text: string } | null;
  models: OllamaModelInfo[];
  detecting: boolean;
  detectError: boolean;
  detectEmpty: boolean;
  onDetect: () => void;
  onTest: () => void;
  onChange: (
    field: keyof AiSlotConfig,
    value: string,
    persist: boolean,
  ) => void;
  nested?: boolean;
}) {
  const { t } = useTranslation();
  // Last model/baseUrl seen per provider, so switching away and back restores
  // a custom value instead of wiping it to the provider default.
  const remembered = useRef<
    Partial<Record<string, { model: string; baseUrl: string }>>
  >({});
  const isOllama = slot.provider === "ollama";
  const canTest = !testing && (!needsKey(slot) || slot.apiKey.trim() !== "");

  const modelPlaceholder =
    slot.provider === "openai"
      ? t("settings.advanced.aiModelPlaceholderOpenai")
      : slot.provider === "deepseek"
        ? t("settings.advanced.aiModelPlaceholderDeepseek")
        : slot.provider === "ollama"
          ? "qwen2.5:7b"
          : t("settings.advanced.aiModelPlaceholderAnthropic");

  return (
    <div className={nested ? "ai-slot nested" : "settings-group"}>
      {title && <h3 className="settings-group-title">{title}</h3>}
      <Row label={t("settings.advanced.aiProvider")}>
        <Select
          id={`ai-${which}-provider`}
          value={slot.provider}
          options={PROVIDERS.map((p) => ({
            value: p,
            label:
              p === "ollama"
                ? t("settings.ai.providerOllama")
                : p === "openai"
                  ? "OpenAI"
                  : p === "deepseek"
                    ? "DeepSeek"
                    : "Anthropic",
          }))}
          onChange={(v) => {
            // A provider switch loads its defaults; a blank Base URL / model
            // then resolves to the new provider's own defaults backend-side.
            const defaults: Record<
              AiProvider,
              { model: string; baseUrl: string }
            > = {
              anthropic: { model: "", baseUrl: "" },
              openai: { model: "", baseUrl: "" },
              deepseek: { model: "", baseUrl: "" },
              // Leave the model blank: the field's placeholder shows the
              // suggested tag, and the probe fills the first installed model.
              // Pre-filling a tag that may not be pulled makes a "working"
              // config that 404s on the first call.
              ollama: { model: "", baseUrl: "http://127.0.0.1:11434/v1" },
            };
            // A key belongs to one provider — carrying a cloud key over to a
            // local Ollama slot (or vice versa) would send the wrong credential.
            remembered.current[slot.provider] = {
              model: slot.model,
              baseUrl: slot.baseUrl,
            };
            const back = remembered.current[v];
            onChange("provider", v, false);
            onChange("apiKey", "", false);
            onChange(
              "model",
              back?.model ?? defaults[v as AiProvider].model,
              false,
            );
            onChange(
              "baseUrl",
              back?.baseUrl ?? defaults[v as AiProvider].baseUrl,
              true,
            );
            // Spec §5.1 chain A: switching to Ollama probes the local server
            // straight away so the model picker fills without a second click.
            if (v === "ollama") onDetect();
          }}
        />
      </Row>
      <Row
        label={t("settings.advanced.aiApiKey")}
        desc={t("settings.advanced.aiApiKeyDesc")}
      >
        <input
          className="s-text-input"
          id={`ai-${which}-apikey`}
          aria-label={t("settings.advanced.aiApiKey")}
          type="password"
          {...NO_AUTOCORRECT}
          value={slot.apiKey}
          placeholder={
            isOllama ? t("settings.ai.apiKeyLocalPlaceholder") : "sk-…"
          }
          onChange={(e) => onChange("apiKey", e.target.value, false)}
          onBlur={() => onChange("apiKey", slot.apiKey.trim(), true)}
        />
      </Row>
      <Row
        label={t("settings.advanced.aiModel")}
        desc={t("settings.advanced.aiModelDesc")}
      >
        <div className="ai-slot-row">
          <input
            className="s-text-input"
            type="text"
            {...NO_AUTOCORRECT}
            // The Row's aria-label lands on the layout wrapper, not this input,
            // so name the control itself.
            aria-label={t("settings.advanced.aiModel")}
            value={slot.model}
            placeholder={modelPlaceholder}
            onChange={(e) => onChange("model", e.target.value, false)}
            onBlur={() => onChange("model", slot.model.trim(), true)}
          />
          {isOllama && (
            <button
              className="s-btn"
              id={
                which === "strong"
                  ? "ai-ollama-detect-btn"
                  : "ai-ollama-detect-btn-fast"
              }
              type="button"
              disabled={detecting}
              onClick={onDetect}
            >
              {detecting
                ? t("settings.ai.detectingOllama")
                : t("settings.ai.detectOllama")}
            </button>
          )}
        </div>
      </Row>
      {isOllama && models.length > 0 && (
        <Row
          label={t("settings.ai.ollamaModelsFound", { count: models.length })}
        >
          <Select
            value={slot.model}
            options={models.map((m) => ({
              value: m.name,
              label: `${m.name} (${formatBytes(m.sizeBytes)})`,
            }))}
            onChange={(v) => onChange("model", v, true)}
          />
        </Row>
      )}
      {isOllama && detectError && (
        <Row label={t("settings.ai.ollamaNotRunning")}>
          <span className="ai-test-err" role="status">
            {t("settings.ai.ollamaNotRunning")}
            {slot.baseUrl.trim() ? ` (${slot.baseUrl.trim()})` : ""}
          </span>
        </Row>
      )}
      {isOllama && detectEmpty && (
        <Row label={t("settings.ai.ollamaEmpty")}>
          <span className="ai-test-hint" role="status">
            {slot.baseUrl.trim() || "http://127.0.0.1:11434"}
          </span>
        </Row>
      )}
      <Row
        label={t("settings.advanced.aiBaseUrl")}
        desc={t("settings.advanced.aiBaseUrlDesc")}
      >
        <input
          className="s-text-input"
          type="text"
          aria-label={t("settings.advanced.aiBaseUrl")}
          {...NO_AUTOCORRECT}
          value={slot.baseUrl}
          placeholder={
            isOllama ? "http://127.0.0.1:11434/v1" : "https://api.openai.com/v1"
          }
          onChange={(e) => onChange("baseUrl", e.target.value, false)}
          onBlur={() => onChange("baseUrl", slot.baseUrl.trim(), true)}
        />
      </Row>
      <Row
        label={t("settings.advanced.aiTest")}
        desc={t("settings.advanced.aiTestDesc")}
      >
        <div className="ai-test">
          <button
            className="s-btn"
            type="button"
            disabled={!canTest}
            onClick={onTest}
          >
            {testing
              ? t("settings.advanced.aiTesting")
              : t("settings.advanced.aiTest")}
          </button>
          {testResult && (
            <span
              className={testResult.ok ? "ai-test-ok" : "ai-test-err"}
              role="status"
            >
              {testResult.text}
            </span>
          )}
        </div>
      </Row>
    </div>
  );
}
