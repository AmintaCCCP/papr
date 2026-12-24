import { useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { isComposingKey } from "../lib/ime";
import { reportError } from "../toast";
import ConfirmDialog from "./ConfirmDialog";
import { Row, Slider, Toggle } from "./SettingsControls";

const TriageCriteriaDialog = lazy(() => import("./TriageCriteriaDialog"));

/** Dedicated Triage & Dedup settings section: AI triage thresholds,
 *  Interest Profile tag weights, and Smart Deduplication controls
 *  (`dedup_enabled` + `dedup_max_candidates`). */
export default function TriageDedupSettingsSection({
  onToast,
}: {
  onToast: (m: string) => void;
}) {
  const { t } = useTranslation();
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
  const [criteriaOpen, setCriteriaOpen] = useState(false);
  const criteriaBtnRef = useRef<HTMLButtonElement>(null);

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

  // ── Smart deduplication (`dedup_enabled` + `dedup_max_candidates`) ──
  const [dedupEnabled, setDedupEnabled] = useState(false);
  const [dedupCap, setDedupCap] = useState("100");
  const [dedupCapLoaded, setDedupCapLoaded] = useState(false);
  const savedDedupCap = useRef("");
  const dedupCapEdited = useRef(false);
  const dedupSaveChain = useRef<Promise<void>>(Promise.resolve());
  const savedDedupEnabled = useRef(false);
  const dedupEnabledSeq = useRef(0);
  const dedupEnabledSaveChain = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    Promise.all([
      api.getSetting("dedup_enabled"),
      api.getSetting("dedup_max_candidates"),
    ])
      .then(([enabled, cap]) => {
        if (enabled != null && enabled !== "") {
          const next = enabled === "1";
          setDedupEnabled(next);
          savedDedupEnabled.current = next;
        }
        if (cap) {
          setDedupCap(cap);
          savedDedupCap.current = cap;
        }
      })
      .catch(reportError)
      .finally(() => setDedupCapLoaded(true));
  }, []);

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
            ref={criteriaBtnRef}
            type="button"
            className="s-btn"
            onClick={() => setCriteriaOpen(true)}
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
      </div>
      {criteriaOpen && (
        <Suspense fallback={null}>
          <TriageCriteriaDialog
            onClose={() => {
              setCriteriaOpen(false);
              requestAnimationFrame(() => criteriaBtnRef.current?.focus());
            }}
          />
        </Suspense>
      )}
    </>
  );
}
