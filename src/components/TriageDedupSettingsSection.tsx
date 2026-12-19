import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { isComposingKey } from "../lib/ime";
import { reportError } from "../toast";
import ConfirmDialog from "./ConfirmDialog";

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

  const commitHigh = () => {
    const safeLow = Math.min(low, Math.max(2, high - 1));
    if (safeLow !== low) setLow(safeLow);
    void persist("triage_high_threshold", String(high));
    void persist("triage_low_threshold", String(safeLow));
  };
  const commitLow = () => {
    void persist("triage_low_threshold", String(low));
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

  useEffect(() => {
    Promise.all([
      api.getSetting("dedup_enabled"),
      api.getSetting("dedup_max_candidates"),
    ])
      .then(([enabled, cap]) => {
        if (enabled != null && enabled !== "") {
          setDedupEnabled(enabled === "1");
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
        <div className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">
              {t("triage.autoOnRefresh")}
            </div>
            <div className="settings-row-desc">
              {t("triage.autoOnRefreshDesc")}
            </div>
          </div>
          <div className="settings-row-control">
            <input
              type="checkbox"
              className="s-toggle"
              aria-label={t("triage.autoOnRefresh")}
              checked={auto}
              disabled={!seeded}
              onChange={(e) => {
                const v = e.target.checked;
                setAuto(v);
                void persist("triage_auto_on_refresh", v ? "1" : "0");
              }}
            />
          </div>
        </div>
        <div className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">
              {t("triage.highThreshold")}
            </div>
            <div className="settings-row-desc">
              {t("triage.highThresholdDesc")}
            </div>
          </div>
          <div className="settings-row-control">
            <input
              type="range"
              className="s-slider"
              aria-label={t("triage.highThreshold")}
              min={6}
              max={9}
              step={0.5}
              value={high}
              disabled={!seeded}
              onChange={(e) => {
                const next = Math.min(9, Math.max(6, Number(e.target.value)));
                setHigh(next);
                if (next - 1 < low) setLow(Math.max(2, next - 1));
              }}
              onMouseUp={commitHigh}
              onTouchEnd={commitHigh}
              onKeyUp={(e) => {
                if (
                  e.key.startsWith("Arrow") ||
                  e.key === "Home" ||
                  e.key === "End"
                ) {
                  commitHigh();
                }
              }}
            />
          </div>
        </div>
        <div className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">{t("triage.lowThreshold")}</div>
            <div className="settings-row-desc">
              {t("triage.lowThresholdDesc")}
            </div>
          </div>
          <div className="settings-row-control">
            <input
              type="range"
              className="s-slider"
              aria-label={t("triage.lowThreshold")}
              min={2}
              max={5.5}
              step={0.5}
              value={low}
              disabled={!seeded}
              onChange={(e) => {
                const next = Math.min(
                  high - 1,
                  Math.max(2, Number(e.target.value)),
                );
                setLow(next);
              }}
              onMouseUp={commitLow}
              onTouchEnd={commitLow}
              onKeyUp={(e) => {
                if (
                  e.key.startsWith("Arrow") ||
                  e.key === "Home" ||
                  e.key === "End"
                ) {
                  commitLow();
                }
              }}
            />
          </div>
        </div>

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
        <div className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">
              {t("settings.advanced.dedup")}
            </div>
            <div className="settings-row-desc">
              {t("settings.advanced.dedupDesc")}
            </div>
          </div>
          <div className="settings-row-control">
            <input
              type="checkbox"
              className="s-toggle"
              aria-label={t("settings.advanced.dedup")}
              checked={dedupEnabled}
              onChange={(e) => {
                const v = e.target.checked;
                setDedupEnabled(v);
                api.setSetting("dedup_enabled", v ? "1" : "0").catch(() => {});
              }}
            />
          </div>
        </div>
        <div className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">
              {t("settings.advanced.dedupMaxCandidates")}
            </div>
            <div className="settings-row-desc">
              {t("settings.advanced.dedupMaxCandidatesDesc")}
            </div>
          </div>
          <div className="settings-row-control">
            <input
              className="s-text-input"
              aria-label={t("settings.advanced.dedupMaxCandidates")}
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
                dedupSaveChain.current = dedupSaveChain.current.then(
                  async () => {
                    if (next === savedDedupCap.current) return;
                    const ok = await persist(
                      "dedup_max_candidates",
                      next,
                      t("settings.advanced.dedupMaxCandidates"),
                    );
                    if (ok) savedDedupCap.current = next;
                  },
                );
              }}
            />
          </div>
        </div>
      </div>
    </>
  );
}
