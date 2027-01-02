import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { getAutoTagCopy } from "../lib/autoTagI18n";
import {
  type AutoTagBackfillReport,
  type AutoTagMode,
  type AutoTagSettings,
  type AutoTagSourceScope,
  DEFAULT_AUTO_TAG_SETTINGS,
  getAutoTagSettings,
  runAutoTagBackfill,
  saveAutoTagSettings,
} from "../lib/autoTagTypes";
import { errorText } from "../lib/errors";
import type { SemanticRetagReport } from "../types";
import { Row, Segmented, Select, Slider, Toggle } from "./SettingsControls";
import TagManagerPanel from "./TagManagerPanel";
import "./AutoTagSettingsSection.css";
import "./SemanticSettingsSection.css";

interface AutoTagSettingsSectionProps {
  onToast: (message: string) => void;
}

/** Dedicated low-cost article auto-tagging settings card mounted inside
 *  Settings -> Semantic Search. Operates on L1 rules/metadata + L2 local
 *  embeddings ($0 API spend) and never overwrites or removes manual tags. */
export default function AutoTagSettingsSection({
  onToast,
}: AutoTagSettingsSectionProps) {
  const { i18n } = useTranslation();
  const copy = getAutoTagCopy(i18n.language);
  const qc = useQueryClient();

  const snapshotQuery = useQuery({
    queryKey: ["auto-tag-settings"],
    queryFn: getAutoTagSettings,
  });

  const [saving, setSaving] = useState(false);
  const [backfilling, setBackfilling] = useState(false);
  const [lastReport, setLastReport] = useState<AutoTagBackfillReport | null>(
    null,
  );
  const [backfillError, setBackfillError] = useState<string | null>(null);
  const [retagOpen, setRetagOpen] = useState(false);
  const [clearOldAutoTags, setClearOldAutoTags] = useState(false);
  const [retagging, setRetagging] = useState(false);
  const [retagReport, setRetagReport] = useState<SemanticRetagReport | null>(
    null,
  );

  const snapshot = snapshotQuery.data;
  const settings: AutoTagSettings =
    snapshot?.settings ?? DEFAULT_AUTO_TAG_SETTINGS;
  const embeddingReady = snapshot?.embeddingReady ?? false;
  const untaggedCount = snapshot?.untaggedCount ?? 0;

  const updateSettings = async (patch: Partial<AutoTagSettings>) => {
    const next: AutoTagSettings = { ...settings, ...patch };
    setSaving(true);
    try {
      const updated = await saveAutoTagSettings(next);
      qc.setQueryData(["auto-tag-settings"], updated);
      onToast(copy.savedToast);
    } catch (err) {
      onToast(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const handleBackfill = async () => {
    if (backfilling) return;
    setBackfilling(true);
    setBackfillError(null);
    try {
      const report = await runAutoTagBackfill(200);
      setLastReport(report);
      await qc.invalidateQueries({ queryKey: ["auto-tag-settings"] });
      await qc.invalidateQueries({ queryKey: ["tags"] });
      await qc.invalidateQueries({ queryKey: ["articles"] });
    } catch (err) {
      const msg = errorText(err);
      setBackfillError(msg);
      onToast(msg);
    } finally {
      setBackfilling(false);
    }
  };

  const handleRetag = async () => {
    if (retagging) return;
    setRetagging(true);
    setBackfillError(null);
    setRetagReport(null);
    try {
      const report = await api.semanticRetagArticles(clearOldAutoTags, 200);
      setRetagReport(report);
      await qc.invalidateQueries({ queryKey: ["auto-tag-settings"] });
      await qc.invalidateQueries({ queryKey: ["tags"] });
      await qc.invalidateQueries({ queryKey: ["articles"] });
    } catch (err) {
      const msg = errorText(err);
      setBackfillError(msg);
      onToast(msg);
    } finally {
      setRetagging(false);
    }
  };

  const usesEmbeddings =
    settings.mode === "local_embedding" || settings.mode === "hybrid";

  return (
    <section
      className="settings-group auto-tag-section"
      aria-labelledby="auto-tag-section-title"
    >
      <div className="auto-tag-header">
        <h3 className="settings-group-title" id="auto-tag-section-title">
          {copy.title}
        </h3>
        {snapshot && (
          <span
            className={`auto-tag-status-pill${embeddingReady ? " is-ready" : ""}`}
          >
            <span className="auto-tag-status-dot" aria-hidden="true" />
            {embeddingReady
              ? copy.embeddingReadyBadge(
                  snapshot.embeddingEngine,
                  snapshot.embeddingIndexedCount,
                  snapshot.embeddingTotalEligible,
                )
              : copy.embeddingFallbackBadge}
          </span>
        )}
      </div>

      <p className="settings-group-desc">{copy.desc}</p>

      {snapshotQuery.isError && (
        <p className="settings-group-desc" role="alert">
          {errorText(snapshotQuery.error)}{" "}
          <button
            type="button"
            className="s-btn"
            onClick={() => void snapshotQuery.refetch()}
          >
            {copy.retry}
          </button>
        </p>
      )}

      <div className="auto-tag-controls-body">
        <Row label={copy.enableLabel} desc={copy.enableDesc}>
          <Toggle
            checked={settings.enabled}
            disabled={saving}
            onChange={(checked) => void updateSettings({ enabled: checked })}
          />
        </Row>

        {settings.enabled && (
          <>
            <Row label={copy.modeLabel} desc={copy.modeDesc}>
              <Select
                value={settings.mode === "off" ? "rules_only" : settings.mode}
                options={[
                  { value: "rules_only", label: copy.modeRulesOnly },
                  { value: "local_embedding", label: copy.modeLocalEmbedding },
                  { value: "hybrid", label: copy.modeHybrid },
                ]}
                onChange={(v) =>
                  void updateSettings({ mode: v as AutoTagMode })
                }
              />
            </Row>

            <Row label={copy.scopeLabel} desc={copy.scopeDesc}>
              <Segmented
                value={settings.sourceScope}
                options={[
                  { value: "existing_only", label: copy.scopeExistingOnly },
                  {
                    value: "existing_and_builtin",
                    label: copy.scopeExistingAndBuiltin,
                  },
                ]}
                onChange={(v) =>
                  void updateSettings({ sourceScope: v as AutoTagSourceScope })
                }
              />
            </Row>

            <Row label={copy.maxTagsLabel} desc={copy.maxTagsDesc}>
              <Slider
                value={settings.maxTagsPerArticle}
                min={1}
                max={5}
                step={1}
                onChange={(v) =>
                  void updateSettings({ maxTagsPerArticle: Math.round(v) })
                }
              />
            </Row>

            {usesEmbeddings && (
              <Row label={copy.thresholdLabel} desc={copy.thresholdDesc}>
                <Slider
                  value={Number(settings.similarityThreshold.toFixed(2))}
                  min={0.6}
                  max={0.92}
                  step={0.02}
                  onChange={(v) =>
                    void updateSettings({
                      similarityThreshold: Number(v.toFixed(2)),
                    })
                  }
                />
              </Row>
            )}

            <Row label={copy.autoOnIngestLabel} desc={copy.autoOnIngestDesc}>
              <Toggle
                checked={settings.autoOnIngest}
                disabled={saving}
                onChange={(checked) =>
                  void updateSettings({ autoOnIngest: checked })
                }
              />
            </Row>

            <Row
              label={copy.backfillLabel}
              desc={copy.backfillDesc(untaggedCount)}
              controlClassName="auto-tag-backfill-control"
            >
              <button
                type="button"
                className="s-btn"
                disabled={backfilling || saving}
                aria-busy={backfilling || undefined}
                onClick={() => void handleBackfill()}
              >
                {backfilling ? copy.backfillRunning : copy.backfillButton}
              </button>
            </Row>

            {settings.mode === "hybrid" && (
              <p className="auto-tag-note">{copy.hybridReservedNote}</p>
            )}

            <div className="semantic-disclosures">
              <div className="semantic-disclosure">
                <button
                  type="button"
                  className="semantic-disclosure-trigger"
                  aria-expanded={retagOpen}
                  aria-controls="auto-tag-retag-panel"
                  onClick={() => setRetagOpen((prev) => !prev)}
                >
                  <span>{copy.retagDisclosureTitle}</span>
                  <span
                    className="semantic-disclosure-chevron"
                    aria-hidden="true"
                  >
                    ▸
                  </span>
                </button>
                {retagOpen && (
                  <div
                    id="auto-tag-retag-panel"
                    className="semantic-disclosure-body"
                  >
                    <p className="semantic-banner-desc">{copy.retagDesc}</p>
                    <label className="semantic-checkbox-label">
                      <input
                        type="checkbox"
                        className="semantic-checkbox-input"
                        checked={clearOldAutoTags}
                        disabled={retagging || saving}
                        onChange={(e) => setClearOldAutoTags(e.target.checked)}
                      />
                      <span
                        className="semantic-checkbox-box"
                        aria-hidden="true"
                      />
                      <span>{copy.retagClearAutoCheckbox}</span>
                    </label>
                    <div className="semantic-model-actions">
                      <button
                        type="button"
                        className="s-btn semantic-primary-btn"
                        disabled={retagging || saving}
                        aria-busy={retagging || undefined}
                        onClick={() => void handleRetag()}
                      >
                        {retagging ? copy.retagRunning : copy.retagButton}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </>
        )}

        <p className="auto-tag-note">{copy.manualSafetyNote}</p>
        <p className="auto-tag-note">{copy.controlledTaxonomyNote}</p>

        {lastReport && (
          <div className="auto-tag-feedback is-success" role="status">
            {lastReport.taggedArticles > 0
              ? copy.backfillSummary(lastReport)
              : copy.backfillEmpty}
          </div>
        )}

        {retagReport && (
          <div className="auto-tag-feedback is-success" role="status">
            {copy.retagSummary(retagReport)}
          </div>
        )}

        {backfillError && (
          <div className="auto-tag-feedback" role="alert">
            {backfillError}
          </div>
        )}

        <TagManagerPanel copy={copy} onToast={onToast} />
      </div>
    </section>
  );
}
