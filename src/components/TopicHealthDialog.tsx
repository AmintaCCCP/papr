import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { reportError } from "../toast";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useBackdropClose } from "../hooks/useBackdropClose";
import { useUi } from "../store";
import { isComposingKey } from "../lib/ime";
import type { TopicHealthReport } from "../types";

interface Props {
  topicId: number;
  topicName: string;
  onClose: () => void;
}

type TagAction = "promote_seed" | "remove_seed" | "mute" | "unmute";

/** "Topic health check": the top contributing tags of one swimlane, with
 *  one-click seed promotion / noise muting. Every action is a zero-LLM
 *  local rematch. */
export default function TopicHealthDialog({ topicId, topicName, onClose }: Props) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const pushTopicModal = useUi((s) => s.pushTopicModal);
  const popTopicModal = useUi((s) => s.popTopicModal);
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(dialogRef);
  const backdropProps = useBackdropClose(onClose);

  const [busyTag, setBusyTag] = useState<string | null>(null);
  const [savingThreshold, setSavingThreshold] = useState(false);
  const [lastFeedback, setLastFeedback] = useState<string | null>(null);
  const [thresholdDraft, setThresholdDraft] = useState<number | null>(null);

  useEffect(() => {
    pushTopicModal();
    return () => popTopicModal();
  }, [pushTopicModal, popTopicModal]);

  const report = useQuery({
    queryKey: ["topic-health", topicId],
    queryFn: () => api.topicGetHealth(topicId, 30),
  });

  // The health report doesn't carry the topic's own definition; subscribe to
  // the (shared, cached) topic list so the slider follows the saved threshold
  // and never commits a default before the row has loaded.
  const topicsQuery = useQuery({ queryKey: ["topics"], queryFn: api.listTopics });
  const topic = topicsQuery.data?.find((x) => x.id === topicId);
  const savedThreshold = topic?.threshold ?? null;

  const threshold = thresholdDraft ?? savedThreshold;
  // A tag rule changing seed/muted tags must land (and the topic row refresh)
  // before a threshold write reuses those lists — and vice versa: the threshold
  // write sends the whole definition, so it must not race a tag rule either.
  const thresholdReady = savedThreshold != null && busyTag == null && !savingThreshold;

  // Escape closes the dialog wherever focus sits inside it; an IME candidate
  // cancel (isComposingKey) must not.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || isComposingKey(e) || e.defaultPrevented) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const refreshAll = async () => {
    await qc.invalidateQueries({ queryKey: ["topics"] });
    void qc.invalidateQueries({ queryKey: ["articles"] });
    void qc.invalidateQueries({ queryKey: ["topic-timeline", topicId] });
    void qc.invalidateQueries({ queryKey: ["triage-counts"] });
  };

  const applyTag = async (tag: string, action: TagAction) => {
    // A threshold save in flight carries the pre-edit tag lists; refusing here
    // keeps it from overwriting this rule when it lands.
    if (busyTag || savingThreshold) return;
    setBusyTag(tag);
    try {
      const updated: TopicHealthReport = await api.topicToggleTagRule(topicId, tag, action);
      qc.setQueryData(["topic-health", topicId], updated);
      setLastFeedback(
        action === "mute"
          ? t("topics.mutedToast", { tag })
          : action === "promote_seed"
            ? t("topics.promotedToast", { tag })
            : null,
      );
      // Await the refetch: `busyTag` stays set until the topic row reflects the
      // new seed/muted lists, so a slider release cannot write stale ones.
      await refreshAll();
    } catch (e) {
      reportError(e);
    } finally {
      setBusyTag(null);
    }
  };

  const commitThreshold = async (value: number) => {
    if (busyTag || savingThreshold || !topic) return;
    setSavingThreshold(true);
    setThresholdDraft(value);
    try {
      await api.updateTopic(topicId, {
        name: topic.name,
        description: topic.description,
        color: topic.color,
        seedTags: topic.seedTags,
        mutedTags: topic.mutedTags,
        threshold: value,
        pinned: topic.pinned,
      });
      // Await the refetch: the flag stays set until the topic row reflects the
      // saved threshold, so a tag action cannot race a stale list meanwhile.
      await refreshAll();
      void qc.invalidateQueries({ queryKey: ["topic-health", topicId] });
    } catch (e) {
      reportError(e);
    } finally {
      setSavingThreshold(false);
    }
  };

  const data = report.data;
  const total = data?.totalMatches ?? 0;
  const pct = (n: number) => (total > 0 ? Math.round((n / total) * 100) : 0);

  return (
    <div className="modal-backdrop" {...backdropProps}>
      <div
        className="modal topic-health"
        role="dialog"
        aria-modal="true"
        aria-label={t("topics.healthTitle")}
        ref={dialogRef}
      >
        <div className="modal-head">
          <h2>
            {t("topics.healthTitle")} · {topicName}
          </h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={t("common.close")}>
            ×
          </button>
        </div>
        <div className="modal-body topic-health-body">
          <p className="topic-health-subtitle">{t("topics.healthSubtitle")}</p>

          {report.isLoading && <div className="topic-preview-muted">{t("common.loading")}</div>}

          {data && (
            <>
              <div className="topic-health-stats">
                <div>
                  <strong>{data.totalMatches}</strong>
                  <span>{t("topics.previewCount", { count: data.totalMatches, tag: data.tagMatches, vector: data.vectorOnlyMatches })}</span>
                </div>
                <div>
                  <strong>{data.milestoneCount}</strong>
                  <span>{t("topics.milestoneBadge")}</span>
                </div>
              </div>

              <ul className="topic-health-tags">
                {data.topTags.map((tag) => {
                  const isMuted = data.mutedTags.includes(tag.tagNorm);
                  const isSeed = tag.role === "seed";
                  return (
                    <li key={tag.tagNorm} className={`topic-health-tag role-${tag.role}`}>
                      <div className="topic-health-tag-head">
                        <span className="topic-health-tag-name">#{tag.tagDisplay}</span>
                        <span className="topic-health-tag-count">{tag.hitCount}</span>
                      </div>
                      <div className="topic-health-bar">
                        <span
                          className={`topic-health-bar-fill ${tag.role}`}
                          style={{ width: `${pct(tag.hitCount)}%` }}
                        />
                      </div>
                      <div className="topic-health-tag-actions">
                        <span className="topic-health-role">
                          {isMuted
                            ? "✕"
                            : isSeed
                              ? t("topics.roleSeed")
                              : tag.role === "suspect_noise"
                                ? t("topics.roleNoise")
                                : t("topics.roleOrganic")}
                        </span>
                        {isMuted ? (
                          <button
                            type="button"
                            disabled={busyTag === tag.tagNorm}
                            onClick={() => applyTag(tag.tagNorm, "unmute")}
                          >
                            {t("topics.unmuteTag")}
                          </button>
                        ) : (
                          <>
                            {isSeed ? (
                              <button
                                type="button"
                                disabled={busyTag === tag.tagNorm}
                                onClick={() => applyTag(tag.tagNorm, "remove_seed")}
                              >
                                {t("topics.removeSeed")}
                              </button>
                            ) : (
                              <button
                                type="button"
                                disabled={busyTag === tag.tagNorm}
                                onClick={() => applyTag(tag.tagNorm, "promote_seed")}
                              >
                                {t("topics.promoteSeed")}
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={busyTag === tag.tagNorm}
                              onClick={() => applyTag(tag.tagNorm, "mute")}
                            >
                              {t("topics.muteTag")}
                            </button>
                          </>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>

              {data.mutedTags.length > 0 && (
                <div className="topic-muted-section">
                  <span>{t("topics.mutedSection")}</span>
                  {data.mutedTags.map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      className="topic-muted-chip"
                      onClick={() => applyTag(tag, "unmute")}
                    >
                      #{tag} ×
                    </button>
                  ))}
                </div>
              )}

              <label className="topic-field">
                <span>{t("topics.sensitivityLabel")}</span>
                <input
                  type="range"
                  min={0.45}
                  max={0.8}
                  step={0.02}
                  value={threshold ?? 0.6}
                  disabled={!thresholdReady}
                  onChange={(e) => setThresholdDraft(Number(e.target.value))}
                  onMouseUp={(e) => commitThreshold(Number((e.target as HTMLInputElement).value))}
                  onKeyUp={(e) => commitThreshold(Number((e.target as HTMLInputElement).value))}
                />
              </label>

              {!data.hasVectorEngine && (
                <div className="topic-preview-muted">
                  {t("topics.noVectorFallbackHint")}{" "}
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() =>
                      window.dispatchEvent(
                        new CustomEvent("papr:open-settings", { detail: "search" }),
                      )
                    }
                  >
                    {t("topics.enableVectorCta")}
                  </button>
                </div>
              )}
            </>
          )}

          {lastFeedback && (
            <div className="topic-feedback" role="status">
              {lastFeedback}
            </div>
          )}
        </div>
        <div className="modal-foot">
          <button type="button" className="s-btn" onClick={onClose}>
            {t("common.close")}
          </button>
        </div>
      </div>
    </div>
  );
}
