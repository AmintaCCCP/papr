import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useUi } from "../store";
import { reportError } from "../toast";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useBackdropClose } from "../hooks/useBackdropClose";
import { isComposingKey } from "../lib/ime";
import { NO_AUTOCORRECT } from "../lib/inputProps";
import { TAG_PALETTE } from "../lib/tagColors";
import Icon from "./Icon";
import type { Topic, TopicColor, TopicInput, TopicPreviewResult } from "../types";

interface Props {
  topic?: Topic | null;
  initialName?: string;
  initialSeedTag?: string;
  recommendedTags?: string[];
  onSaved: (topic: Topic) => void;
  onClose: () => void;
}

const COLORS = Object.keys(TAG_PALETTE) as TopicColor[];

/** Long enough that ordinary typing settles first: each preview scans the whole
 *  candidate window, so firing per paused keystroke would queue up re-ranks. */
const PREVIEW_DEBOUNCE_MS = 400;

const SENSITIVITY: { key: "loose" | "balanced" | "strict"; value: number }[] = [
  { key: "loose", value: 0.52 },
  { key: "balanced", value: 0.6 },
  { key: "strict", value: 0.68 },
];

export default function TopicEditorDialog({
  topic,
  initialName,
  initialSeedTag,
  recommendedTags,
  onSaved,
  onClose,
}: Props) {
  const { t } = useTranslation();
  const pushTopicModal = useUi((s) => s.pushTopicModal);
  const popTopicModal = useUi((s) => s.popTopicModal);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const title = topic ? t("topics.editTitle") : t("topics.createNew");
  useFocusTrap(dialogRef);
  const backdropProps = useBackdropClose(onClose);

  const [name, setName] = useState(topic?.name ?? initialName ?? "");
  const [color, setColor] = useState<TopicColor>(topic?.color ?? "clay");
  const [seedTags, setSeedTags] = useState<string[]>(
    topic?.seedTags ?? (initialSeedTag ? [initialSeedTag] : []),
  );
  const [tagDraft, setTagDraft] = useState("");
  const [description, setDescription] = useState(topic?.description ?? "");
  const [threshold, setThreshold] = useState(topic?.threshold ?? 0.6);
  const [pinned, setPinned] = useState(topic?.pinned ?? true);
  const [preview, setPreview] = useState<TopicPreviewResult | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Let the reader tear down its native original-page webview while we are up
  // (issue #54).
  useEffect(() => {
    pushTopicModal();
    return () => popTopicModal();
  }, [pushTopicModal, popTopicModal]);

  useEffect(() => {
    if (!topic) inputRef.current?.focus();
  }, [topic]);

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

  const input = useMemo<TopicInput>(
    () => ({
      name,
      description,
      color,
      seedTags,
      mutedTags: topic?.mutedTags ?? [],
      threshold,
      pinned,
    }),
    [name, description, color, seedTags, threshold, pinned, topic],
  );

  // Preview pipeline state: latest payload for the debounced fire, one request
  // in flight at a time (a newer payload queues in its place), and a sequence
  // number so a slow answer never overwrites a newer one.
  const latestInputRef = useRef(input);
  latestInputRef.current = input;
  const previewSeq = useRef(0);
  const previewBusy = useRef(false);
  const previewQueued = useRef<TopicInput | null>(null);
  const seedTagsKey = seedTags.join("\u0000");

  const enqueuePreview = useCallback(function run(next: TopicInput) {
    if (previewBusy.current) {
      previewQueued.current = next;
      return;
    }
    previewBusy.current = true;
    const seq = ++previewSeq.current;
    api
      .topicPreviewMatches(next)
      .then((result) => {
        if (seq === previewSeq.current) setPreview(result);
      })
      .catch(() => {
        if (seq === previewSeq.current) setPreview(null);
      })
      .finally(() => {
        previewBusy.current = false;
        const queued = previewQueued.current;
        previewQueued.current = null;
        if (queued) run(queued);
        else if (seq === previewSeq.current) setPreviewLoading(false);
      });
  }, []);

  // Live, zero-write preview. Each call scans the candidate window and re-ranks
  // it, so it must never run once per keystroke and never run twice at once:
  // requests are debounced, coalesced to a single in-flight call, and stale
  // answers are dropped by sequence number. Only fields that change the match
  // set (name / description / tags / threshold) trigger it — recolouring or
  // pinning the lane must not re-rank anything.
  useEffect(() => {
    const trimmed = name.trim();
    if (!trimmed) {
      // Invalidate anything in flight; nothing else would clear the flag and
      // the status would stay "loading" forever on an empty name.
      previewSeq.current += 1;
      previewQueued.current = null;
      setPreview(null);
      setPreviewLoading(false);
      return;
    }
    setPreviewLoading(true);
    const handle = window.setTimeout(() => {
      // The payload carries the latest non-triggering fields too (colour,
      // pinned), so read them at fire time rather than at effect time.
      enqueuePreview(latestInputRef.current);
    }, PREVIEW_DEBOUNCE_MS);
    return () => window.clearTimeout(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, description, seedTagsKey, threshold]);

  const addTag = (raw: string) => {
    const tag = raw.trim().replace(/^#/, "");
    if (!tag) return;
    setSeedTags((prev) =>
      prev.some((x) => x.toLowerCase() === tag.toLowerCase()) ? prev : [...prev, tag],
    );
    setTagDraft("");
  };

  const removeTag = (idx: number) =>
    setSeedTags((prev) => prev.filter((_, i) => i !== idx));

  const save = async () => {
    if (saving) return;
    if (!name.trim()) {
      setError(t("error.emptyTopicName"));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const saved = topic
        ? await api.updateTopic(topic.id, input)
        : await api.createTopic(input);
      onSaved(saved);
      onClose();
    } catch (e) {
      setError(String(e));
      reportError(e);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="settings-backdrop" {...backdropProps}>
      <div
        className="settings-window topic-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="settings-content">
          <div className="settings-header">
            <h2>{title}</h2>
          </div>
          <button
            type="button"
            className="settings-close"
            onClick={onClose}
            title={t("common.close")}
            aria-label={t("common.close")}
          >
            <Icon name="x" size={15} />
          </button>

          <div className="settings-scroll topic-dialog-body">
            <label className="integ-field">
              <span>{t("topics.nameLabel")}</span>
              <input
                ref={inputRef}
                className="s-text-input"
                value={name}
                placeholder={t("topics.namePlaceholder")}
                onChange={(e) => setName(e.target.value)}
                {...NO_AUTOCORRECT}
              />
            </label>

            <div className="integ-field">
              <span>{t("topics.colorLabel")}</span>
              <div className="hl-swatch-row" role="radiogroup">
                {COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    className={`hl-swatch ${color === c ? "active" : ""}`}
                    style={{ background: TAG_PALETTE[c] }}
                    aria-label={c}
                    aria-pressed={color === c}
                    onClick={() => setColor(c)}
                  />
                ))}
              </div>
            </div>

            <div className="integ-field">
              <span>{t("topics.seedTagsLabel")}</span>
              <div className="topic-dialog-tags">
                {seedTags.map((tag, idx) => (
                  <span key={`${tag}-${idx}`} className="tag">
                    #{tag}
                    <button
                      type="button"
                      aria-label={t("common.remove")}
                      onClick={() => removeTag(idx)}
                    >
                      ×
                    </button>
                  </span>
                ))}
                <input
                  className="s-text-input"
                  value={tagDraft}
                  placeholder={t("topics.seedTagsPlaceholder")}
                  onChange={(e) => setTagDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
                    e.preventDefault();
                    addTag(tagDraft);
                  }}
                  {...NO_AUTOCORRECT}
                />
              </div>
              {recommendedTags && recommendedTags.length > 0 && seedTags.length === 0 && (
                <div className="topic-dialog-tags">
                  {recommendedTags.map((tag) => (
                    <button key={tag} type="button" className="tag" onClick={() => addTag(tag)}>
                      + {tag}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <label className="integ-field">
              <span>{t("topics.descriptionLabel")}</span>
              <textarea
                className="s-text-input topic-dialog-textarea"
                value={description}
                placeholder={t("topics.descriptionPlaceholder")}
                rows={3}
                onChange={(e) => setDescription(e.target.value)}
                {...NO_AUTOCORRECT}
              />
            </label>

            <div className="integ-field">
              <span>{t("topics.sensitivityLabel")}</span>
              <div className="s-seg" role="group">
                {SENSITIVITY.map((s) => (
                  <button
                    key={s.key}
                    type="button"
                    className={Math.abs(threshold - s.value) < 0.001 ? "on" : ""}
                    aria-pressed={Math.abs(threshold - s.value) < 0.001}
                    onClick={() => setThreshold(s.value)}
                  >
                    {t(`topics.sensitivity${s.key[0].toUpperCase()}${s.key.slice(1)}`)}
                  </button>
                ))}
              </div>
            </div>

            <label className="topic-dialog-check">
              <input
                type="checkbox"
                className="s-toggle"
                checked={pinned}
                onChange={(e) => setPinned(e.target.checked)}
              />
              <span>{t("topics.pinnedToBriefing")}</span>
            </label>

            {/* Fixed-height slot: the previous result stays on screen while the
                next one computes (stale-while-fetching), so the dialog neither
                resizes nor blanks out mid-typing. */}
            <div className="topic-preview" aria-live="polite" aria-busy={previewLoading}>
              <div className="topic-preview-head">
                <span>
                  {preview && preview.totalMatches > 0
                    ? t("topics.previewCount", {
                        count: preview.totalMatches,
                        tag: preview.tagMatches,
                        vector: preview.vectorOnlyMatches,
                      })
                    : t("topics.previewHint")}
                </span>
                {previewLoading && <span className="topic-preview-status">{t("common.loading")}</span>}
              </div>
              {preview && preview.totalMatches > 0 && (
                <ul>
                  {preview.sampleTitles.map(([id, sampleTitle, feed]) => (
                    <li key={id}>
                      <span className="topic-preview-feed">{feed}</span> {sampleTitle}
                    </li>
                  ))}
                </ul>
              )}
              {!previewLoading && preview && preview.totalMatches === 0 && (
                <span className="topic-preview-muted">{t("topics.previewEmpty")}</span>
              )}
              {!previewLoading && preview && !preview.hasVectorEngine && (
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
            </div>
            {error && <div className="topic-error" role="alert">{error}</div>}
          </div>

          <div className="topic-dialog-actions">
            <button type="button" className="s-btn" onClick={onClose}>
              {t("common.cancel")}
            </button>
            <button type="button" className="s-btn primary" disabled={saving} onClick={save}>
              {topic ? t("topics.saveUpdate") : t("topics.saveCreate")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
