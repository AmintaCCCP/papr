import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useDedupJob } from "../dedup";
import { isComposingKey } from "../lib/ime";
import { useUi } from "../store";
import { reportError } from "../toast";
import type { DedupCleanupMode } from "../types";
import ConfirmDialog from "./ConfirmDialog";
import { Row, Select, Slider, Toggle } from "./SettingsControls";

function pickLocaleCopy(
  lang: string,
  copy: { en: string; zh: string; ja: string },
): string {
  const normalized = lang.toLowerCase();
  if (normalized.startsWith("zh")) return copy.zh;
  if (normalized.startsWith("ja")) return copy.ja;
  return copy.en;
}

/** Dedicated Triage & Dedup settings section: AI triage thresholds,
 *  Interest Profile tag weights, and Smart Deduplication controls
 *  (`dedup_enabled` + `dedup_max_candidates`). */
export default function TriageDedupSettingsSection({
  onToast,
}: {
  onToast: (m: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();

  // ── Triage settings & interest profile ──
  const autoQ = useQuery({
    queryKey: ["setting", "triage_auto_on_refresh"],
    queryFn: () => api.getSetting("triage_auto_on_refresh"),
  });
  const highQ = useQuery({
    queryKey: ["setting", "triage_high_threshold"],
    queryFn: () => api.getSetting("triage_high_threshold"),
  });
  const lowQ = useQuery({
    queryKey: ["setting", "triage_low_threshold"],
    queryFn: () => api.getSetting("triage_low_threshold"),
  });
  const signalsQ = useQuery({
    queryKey: ["triage-interest-signals"],
    queryFn: api.triageListInterestSignals,
  });

  const [auto, setAuto] = useState(false);
  const [high, setHigh] = useState(7.5);
  const [low, setLow] = useState(4.0);
  const [seeded, setSeeded] = useState(false);
  const [newTag, setNewTag] = useState("");
  const [confirmReset, setConfirmReset] = useState(false);

  const settingsError = autoQ.isError || highQ.isError || lowQ.isError;
  if (!seeded && autoQ.isSuccess && highQ.isSuccess && lowQ.isSuccess) {
    setAuto(autoQ.data === "1");
    const num = (v: string | null | undefined) =>
      v == null || v === "" ? Number.NaN : Number(v);
    const h = num(highQ.data);
    const l = num(lowQ.data);
    if (Number.isFinite(h)) setHigh(h);
    if (Number.isFinite(l)) setLow(l);
    setSeeded(true);
  }

  const persist = async (key: string, value: string, label?: string) => {
    try {
      await api.setSetting(key, value);
      await qc.invalidateQueries({ queryKey: ["setting", key] });
      onToast(
        t("settings.advanced.aiSaved", {
          label: label ?? t("triage.settingsHeading"),
        }),
      );
      return true;
    } catch (e) {
      reportError(e);
      return false;
    }
  };

  const refreshAfterProfile = () => {
    void qc.invalidateQueries({ queryKey: ["triage-interest-signals"] });
    void qc.invalidateQueries({ queryKey: ["triage-counts"] });
    void qc.invalidateQueries({ queryKey: ["articles"] });
    void qc.invalidateQueries({ queryKey: ["triage-low"] });
  };

  const commitHigh = (v: number) => {
    const nextHigh = Math.min(9, Math.max(6, v));
    const safeLow = Math.min(low, Math.max(2, nextHigh - 1));
    if (nextHigh !== high) setHigh(nextHigh);
    if (safeLow !== low) setLow(safeLow);
    void persist("triage_high_threshold", String(nextHigh));
    void persist("triage_low_threshold", String(safeLow));
  };
  const commitLow = (v: number) => {
    const nextLow = Math.min(high - 1, Math.max(2, v));
    if (nextLow !== low) setLow(nextLow);
    void persist("triage_low_threshold", String(nextLow));
  };

  const addSignal = async (weight: number) => {
    const tag = newTag.trim();
    if (!tag) return;
    try {
      await api.triageUpsertInterestSignal(tag, weight);
      setNewTag((cur) => (cur.trim() === tag ? "" : cur));
      refreshAfterProfile();
    } catch (e) {
      reportError(e);
    }
  };

  // ── Smart deduplication (`dedup_enabled`, `dedup_max_candidates`, digest retention) ──
  const [dedupEnabled, setDedupEnabled] = useState(false);
  const [dedupCap, setDedupCap] = useState("100");
  const [dedupRetention, setDedupRetention] = useState("30");
  const [dedupRetentionReadOnly, setDedupRetentionReadOnly] = useState(false);
  /** False when the retention keys could not be read, so the destructive
   *  "clean expired" action must stay unavailable instead of guessing. */
  const [dedupRetentionKnown, setDedupRetentionKnown] = useState(true);
  const [dedupCapLoaded, setDedupCapLoaded] = useState(false);
  const [cleaningMode, setCleaningMode] = useState<DedupCleanupMode | null>(
    null,
  );
  const cleaningDigests = cleaningMode !== null;
  const [confirmCleanupMode, setConfirmCleanupMode] =
    useState<DedupCleanupMode | null>(null);
  const savedDedupCap = useRef("");
  const dedupCapEdited = useRef(false);
  const dedupSaveChain = useRef<Promise<void>>(Promise.resolve());
  const savedDedupEnabled = useRef(false);
  const dedupEnabledSeq = useRef(0);
  const dedupEnabledSaveChain = useRef<Promise<void>>(Promise.resolve());
  const savedDedupRetention = useRef("30");
  const dedupRetentionSeq = useRef(0);
  const dedupRetentionSaveChain = useRef<Promise<void>>(Promise.resolve());
  const savedDedupRetentionReadOnly = useRef(false);
  const dedupRetentionReadOnlySeq = useRef(0);
  const dedupRetentionReadOnlySaveChain = useRef<Promise<void>>(
    Promise.resolve(),
  );
  const dedupLoadSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const [loadingDedupSettings, setLoadingDedupSettings] = useState(false);

  const digestStatsQ = useQuery({
    queryKey: ["dedup-digest-stats"],
    queryFn: api.dedupDigestStats,
  });

  const loadDedupSettings = useCallback(() => {
    const seq = ++dedupLoadSeqRef.current;
    setLoadingDedupSettings(true);
    // Each key settles independently: one failed read must not leave the whole
    // section on fabricated defaults (a wrong retention window shown next to a
    // destructive "clean expired" button is worse than an unknown state).
    const settle = (p: Promise<string | null>) =>
      p.then(
        (v) => ({ ok: true as const, value: v }),
        (e: unknown) => {
          if (mountedRef.current && dedupLoadSeqRef.current === seq) {
            reportError(e);
          }
          return { ok: false as const, value: null };
        },
      );
    return Promise.all([
      settle(api.getSetting("dedup_enabled")),
      settle(api.getSetting("dedup_max_candidates")),
      settle(api.getSetting("dedup_retention_days")),
      settle(api.getSetting("dedup_retention_read_only")),
    ])
      .then((results) => {
        if (!mountedRef.current || dedupLoadSeqRef.current !== seq) return;
        const [enabledR, capR, retentionR, readOnlyR] = results;
        setDedupRetentionKnown(retentionR.ok && readOnlyR.ok);
        const enabled = enabledR.value;
        const cap = capR.value;
        const retention = retentionR.value;
        const readOnly = readOnlyR.value;
        if (enabled != null && enabled !== "") {
          const next = enabled === "1";
          setDedupEnabled(next);
          savedDedupEnabled.current = next;
        }
        if (cap) {
          setDedupCap(cap);
          savedDedupCap.current = cap;
        }
        if (retention != null && retention !== "") {
          const normalized =
            retention === "7" ||
            retention === "14" ||
            retention === "30" ||
            retention === "90" ||
            retention === "forever"
              ? retention
              : "30";
          setDedupRetention(normalized);
          savedDedupRetention.current = normalized;
        }
        if (readOnly != null && readOnly !== "") {
          const next = readOnly === "1";
          setDedupRetentionReadOnly(next);
          savedDedupRetentionReadOnly.current = next;
        }
      })
      .finally(() => {
        if (!mountedRef.current || dedupLoadSeqRef.current !== seq) return;
        setDedupCapLoaded(true);
        setLoadingDedupSettings(false);
      });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void loadDedupSettings();
    return () => {
      mountedRef.current = false;
    };
  }, [loadDedupSettings]);

  const runDigestCleanup = async (mode: DedupCleanupMode) => {
    if (cleaningDigests) return;
    setCleaningMode(mode);
    try {
      const opts =
        mode === "expired"
          ? {
              days:
                dedupRetention === "forever"
                  ? undefined
                  : Number(dedupRetention),
              readOnly: dedupRetentionReadOnly,
            }
          : undefined;
      const res = await api.dedupCleanupDigests(mode, opts);
      if (res.removedCount > 0) {
        useDedupJob.getState().mergedDigestsRemoved(res.removedArticleIds);
        useUi.getState().removeBackStackEntries(res.removedArticleIds);
        const selectedId = useUi.getState().selectedArticleId;
        if (selectedId != null && res.removedArticleIds.includes(selectedId)) {
          useUi.getState().openArticle(null);
        }
        await Promise.all([
          qc.invalidateQueries({ queryKey: ["articles"] }),
          qc.invalidateQueries({ queryKey: ["counts"] }),
          qc.invalidateQueries({ queryKey: ["feeds"] }),
          qc.invalidateQueries({ queryKey: ["folders"] }),
          qc.invalidateQueries({ queryKey: ["dedup-digest-stats"] }),
          qc.invalidateQueries({ queryKey: ["storage-stats"] }),
        ]);
        onToast(t("dedup.cleanupDoneToast", { count: res.removedCount }));
      } else {
        onToast(t("dedup.cleanupNoneToast"));
      }
    } catch (e) {
      reportError(e);
    } finally {
      setCleaningMode(null);
    }
  };

  const digestStats = digestStatsQ.data;
  const cleanupDesc = digestStatsQ.isLoading
    ? t("common.loading")
    : digestStatsQ.isError
      ? t("common.loadFailed")
      : digestStats && digestStats.total > 0
        ? t("dedup.cleanupStats", {
            total: digestStats.total,
            unread: digestStats.unread,
            protected: digestStats.protected,
          })
        : t("dedup.cleanupEmpty");
  const hasDigests = (digestStats?.total ?? 0) > 0;
  const cleaningLabel = pickLocaleCopy(i18n.language, {
    en: "Cleaning…",
    zh: "正在清理…",
    ja: "クリーンアップ中…",
  });

  return (
    <>
      <div className="settings-group triage-settings">
        <h3 className="settings-group-title">{t("triage.settingsHeading")}</h3>
        {settingsError && (
          <div className="settings-group-desc">
            {t("common.loadFailed")}{" "}
            <button
              type="button"
              className="s-btn"
              onClick={() => {
                if (autoQ.isError) void autoQ.refetch();
                if (highQ.isError) void highQ.refetch();
                if (lowQ.isError) void lowQ.refetch();
              }}
            >
              {t("common.retry")}
            </button>
          </div>
        )}
        <Row
          label={t("triage.autoOnRefresh")}
          desc={t("triage.autoOnRefreshDesc")}
        >
          <Toggle
            checked={auto}
            disabled={!seeded}
            onChange={(v) => {
              setAuto(v);
              void persist("triage_auto_on_refresh", v ? "1" : "0");
            }}
          />
        </Row>
        <Row
          label={t("triage.highThreshold")}
          desc={t("triage.highThresholdDesc")}
        >
          <Slider
            value={high}
            min={6}
            max={9}
            step={0.5}
            disabled={!seeded}
            onChange={(v) => {
              const next = Math.min(9, Math.max(6, v));
              setHigh(next);
              if (next - 1 < low) setLow(Math.max(2, next - 1));
            }}
            onCommit={commitHigh}
          />
        </Row>
        <Row
          label={t("triage.lowThreshold")}
          desc={t("triage.lowThresholdDesc")}
        >
          <Slider
            value={low}
            min={2}
            max={5.5}
            step={0.5}
            disabled={!seeded}
            onChange={(v) => {
              const next = Math.min(high - 1, Math.max(2, v));
              setLow(next);
            }}
            onCommit={commitLow}
          />
        </Row>
        <Row
          label={t("triage.criteria.settingsLabel")}
          desc={t("triage.criteria.settingsDesc")}
        >
          <button
            type="button"
            className="s-btn"
            onClick={() =>
              window.dispatchEvent(new CustomEvent("papr:open-triage-criteria"))
            }
          >
            {t("triage.criteria.openBtn")}
          </button>
        </Row>

        <h4 className="settings-subtitle">
          {t("triage.interestProfileHeading")}
        </h4>
        <div className="triage-signal-list">
          {(signalsQ.data ?? []).map((s) => (
            <span
              key={s.tagNorm}
              className={`triage-signal-chip ${s.weight < 0 ? "negative" : "positive"}`}
            >
              #{s.tagDisplay} {s.weight >= 0 ? "+" : ""}
              {s.weight.toFixed(1)}
              <button
                type="button"
                aria-label={t("triage.removeSignal")}
                title={t("triage.removeSignal")}
                onClick={() => {
                  void api
                    .triageDeleteInterestSignal(s.tagNorm)
                    .then(refreshAfterProfile)
                    .catch(reportError);
                }}
              >
                ×
              </button>
            </span>
          ))}
          {(signalsQ.data ?? []).length === 0 && (
            <span className="settings-group-desc">
              {t("triage.profileEmpty")}
            </span>
          )}
        </div>
        <div className="triage-signal-add">
          <input
            className="s-text-input"
            type="text"
            aria-label={t("triage.addSignalPlaceholder")}
            value={newTag}
            placeholder={t("triage.addSignalPlaceholder")}
            onChange={(e) => setNewTag(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !isComposingKey(e.nativeEvent)) {
                void addSignal(1.5);
              }
            }}
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
          />
          <button
            type="button"
            className="s-btn"
            onClick={() => void addSignal(1.5)}
          >
            {t("triage.addSignal")}
          </button>
          <button
            type="button"
            className="s-btn"
            onClick={() => void addSignal(-2.0)}
          >
            {t("triage.blockSignal")}
          </button>
          <button
            type="button"
            className="s-btn ghost"
            onClick={() => setConfirmReset(true)}
          >
            {t("triage.resetProfile")}
          </button>
        </div>
        {confirmReset && (
          <ConfirmDialog
            title={t("triage.resetProfile")}
            message={t("triage.resetConfirm")}
            confirmLabel={t("triage.resetProfile")}
            onClose={() => setConfirmReset(false)}
            onConfirm={() => {
              setConfirmReset(false);
              void api
                .triageClearInterestSignals()
                .then(refreshAfterProfile)
                .catch(reportError);
            }}
          />
        )}
      </div>

      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.triage.dedupTitle")}
        </h3>
        <Row
          label={t("settings.advanced.dedup")}
          desc={t("settings.advanced.dedupDesc")}
        >
          <Toggle
            checked={dedupEnabled}
            disabled={!dedupCapLoaded}
            onChange={(v) => {
              const seq = dedupEnabledSeq.current + 1;
              dedupEnabledSeq.current = seq;
              setDedupEnabled(v);
              dedupEnabledSaveChain.current =
                dedupEnabledSaveChain.current.then(async () => {
                  const ok = await persist(
                    "dedup_enabled",
                    v ? "1" : "0",
                    t("settings.advanced.dedup"),
                  );
                  if (ok) {
                    savedDedupEnabled.current = v;
                  } else if (dedupEnabledSeq.current === seq) {
                    setDedupEnabled(savedDedupEnabled.current);
                  }
                });
            }}
          />
        </Row>
        <Row
          label={t("settings.advanced.dedupMaxCandidates")}
          desc={t("settings.advanced.dedupMaxCandidatesDesc")}
        >
          <input
            className="s-text-input"
            type="number"
            aria-label={t("settings.advanced.dedupMaxCandidates")}
            min={10}
            max={1000}
            step={1}
            disabled={!dedupCapLoaded}
            value={dedupCap}
            onChange={(e) => {
              dedupCapEdited.current = true;
              setDedupCap(e.target.value);
            }}
            onBlur={(e) => {
              if (!dedupCapLoaded || !dedupCapEdited.current) return;
              const raw = e.currentTarget.valueAsNumber;
              const n = Number.isFinite(raw)
                ? Math.min(1000, Math.max(10, Math.round(raw)))
                : 100;
              const next = String(n);
              setDedupCap(next);
              dedupSaveChain.current = dedupSaveChain.current.then(async () => {
                if (next === savedDedupCap.current) return;
                const ok = await persist(
                  "dedup_max_candidates",
                  next,
                  t("settings.advanced.dedupMaxCandidates"),
                );
                if (ok) savedDedupCap.current = next;
              });
            }}
          />
        </Row>
        <Row label={t("dedup.retentionLabel")} desc={t("dedup.retentionDesc")}>
          <Select
            value={dedupRetention}
            disabled={!dedupCapLoaded}
            options={[
              { value: "7", label: t("dedup.retention7") },
              { value: "14", label: t("dedup.retention14") },
              { value: "30", label: t("dedup.retention30") },
              { value: "90", label: t("dedup.retention90") },
              { value: "forever", label: t("dedup.retentionForever") },
            ]}
            onChange={(v) => {
              const seq = dedupRetentionSeq.current + 1;
              dedupRetentionSeq.current = seq;
              setDedupRetention(v);
              dedupRetentionSaveChain.current =
                dedupRetentionSaveChain.current.then(async () => {
                  const ok = await persist(
                    "dedup_retention_days",
                    v,
                    t("dedup.retentionLabel"),
                  );
                  if (ok) {
                    savedDedupRetention.current = v;
                  } else if (dedupRetentionSeq.current === seq) {
                    setDedupRetention(savedDedupRetention.current);
                  }
                });
            }}
          />
        </Row>
        <Row
          label={t("dedup.retentionReadOnlyLabel")}
          desc={t("dedup.retentionReadOnlyDesc")}
        >
          <Toggle
            checked={dedupRetentionReadOnly}
            disabled={!dedupCapLoaded || dedupRetention === "forever"}
            onChange={(v) => {
              const seq = dedupRetentionReadOnlySeq.current + 1;
              dedupRetentionReadOnlySeq.current = seq;
              setDedupRetentionReadOnly(v);
              dedupRetentionReadOnlySaveChain.current =
                dedupRetentionReadOnlySaveChain.current.then(async () => {
                  const ok = await persist(
                    "dedup_retention_read_only",
                    v ? "1" : "0",
                    t("dedup.retentionReadOnlyLabel"),
                  );
                  if (ok) {
                    savedDedupRetentionReadOnly.current = v;
                  } else if (dedupRetentionReadOnlySeq.current === seq) {
                    setDedupRetentionReadOnly(
                      savedDedupRetentionReadOnly.current,
                    );
                  }
                });
            }}
          />
        </Row>
        <Row label={t("dedup.cleanupLabel")} desc={cleanupDesc}>
          <div className="dedup-cleanup-actions">
            <button
              type="button"
              className="s-btn"
              aria-busy={cleaningMode === "read"}
              disabled={cleaningDigests || !hasDigests}
              onClick={() => setConfirmCleanupMode("read")}
            >
              {cleaningMode === "read"
                ? cleaningLabel
                : t("dedup.cleanReadBtn")}
            </button>
            <button
              type="button"
              className="s-btn"
              aria-busy={cleaningMode === "expired"}
              disabled={
                cleaningDigests ||
                !hasDigests ||
                !dedupRetentionKnown ||
                dedupRetention === "forever"
              }
              onClick={() => setConfirmCleanupMode("expired")}
            >
              {cleaningMode === "expired"
                ? cleaningLabel
                : t("dedup.cleanExpiredBtn")}
            </button>
            <button
              type="button"
              className="s-btn danger"
              aria-busy={cleaningMode === "all"}
              disabled={cleaningDigests || !hasDigests}
              onClick={() => setConfirmCleanupMode("all")}
            >
              {cleaningMode === "all" ? cleaningLabel : t("dedup.cleanAllBtn")}
            </button>
          </div>
        </Row>
        {digestStatsQ.isError && (
          <div
            role="alert"
            className="settings-group-desc"
            style={{
              display: "flex",
              alignItems: "center",
              gap: "8px",
              marginTop: "6px",
              color: "var(--danger)",
            }}
          >
            <span>{t("common.loadFailed")}</span>
            <button
              type="button"
              className="s-btn"
              disabled={digestStatsQ.isFetching}
              aria-busy={digestStatsQ.isFetching || undefined}
              onClick={() => void digestStatsQ.refetch()}
            >
              {t("common.retry")}
            </button>
          </div>
        )}
        {dedupCapLoaded && !dedupRetentionKnown && (
          <div
            role="alert"
            className="settings-group-desc"
            style={{
              display: "flex",
              alignItems: "center",
              gap: "8px",
              marginTop: "6px",
              color: "var(--danger)",
            }}
          >
            <span>
              {pickLocaleCopy(i18n.language, {
                en: "Could not load retention settings, so Clean expired is disabled to avoid removing the wrong digests.",
                zh: "无法读取保留期配置，为避免误删摘要已暂时禁用「清理过期」。",
                ja: "保持期間の設定を読み込めなかったため、誤削除を防ぐために「期限切れを削除」を無効にしています。",
              })}
            </span>
            <button
              type="button"
              className="s-btn"
              disabled={loadingDedupSettings}
              aria-busy={loadingDedupSettings || undefined}
              onClick={() => void loadDedupSettings()}
            >
              {t("common.retry")}
            </button>
          </div>
        )}
      </div>
      {confirmCleanupMode && (
        <ConfirmDialog
          title={
            confirmCleanupMode === "read"
              ? t("dedup.cleanReadConfirmTitle")
              : confirmCleanupMode === "expired"
                ? t("dedup.cleanExpiredConfirmTitle")
                : t("dedup.cleanAllConfirmTitle")
          }
          message={
            confirmCleanupMode === "read"
              ? t("dedup.cleanReadConfirmMessage")
              : confirmCleanupMode === "expired"
                ? `${t("dedup.cleanExpiredConfirmMessage", {
                    days: dedupRetention,
                  })} ${
                    dedupRetentionReadOnly
                      ? pickLocaleCopy(i18n.language, {
                          en: "Only read digests will be removed; unread digests are preserved.",
                          zh: "当前仅清理已读摘要，未读摘要会保留。",
                          ja: "現在は既読のダイジェストのみ削除され、未読は保持されます。",
                        })
                      : pickLocaleCopy(i18n.language, {
                          en: "Includes unread expired digests as well.",
                          zh: "当前包含未读在内的所有过期摘要。",
                          ja: "未読を含むすべての期限切れダイジェストが対象です。",
                        })
                  }`
                : t("dedup.cleanAllConfirmMessage")
          }
          confirmLabel={
            confirmCleanupMode === "read"
              ? t("dedup.cleanReadBtn")
              : confirmCleanupMode === "expired"
                ? t("dedup.cleanExpiredBtn")
                : t("dedup.cleanAllBtn")
          }
          onClose={() => setConfirmCleanupMode(null)}
          onConfirm={() => {
            const mode = confirmCleanupMode;
            setConfirmCleanupMode(null);
            void runDigestCleanup(mode);
          }}
        />
      )}
    </>
  );
}
