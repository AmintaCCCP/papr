import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useUi } from "../store";
import { reportError } from "../toast";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useBackdropClose } from "../hooks/useBackdropClose";
import { isComposingKey } from "../lib/ime";
import { NO_AUTOCORRECT } from "../lib/inputProps";
import { TAG_PALETTE } from "../lib/tagColors";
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

  // Live, zero-write preview. Debounced so typing a name does not fire an
  // embedding call per keystroke.
  useEffect(() => {
    const trimmed = name.trim();
    if (!trimmed) {
      setPreview(null);
      // The debounced request (if any) is cancelled below; nothing else will
      // clear the flag, and the spinner would run forever on an empty name.
      setPreviewLoading(false);
      return;
    }
    let cancelled = false;
    setPreviewLoading(true);
    const handle = window.setTimeout(() => {
      api
        .topicPreviewMatches(input)
        .then((result) => {
          if (!cancelled) setPreview(result);
        })
        .catch(() => {
          if (!cancelled) setPreview(null);
        })
        .finally(() => {
          if (!cancelled) setPreviewLoading(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [input, name]);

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
    <div className="modal-backdrop" {...backdropProps}>
      <div
        className="modal topic-editor"
        role="dialog"
        aria-modal="true"
        aria-label={topic ? t("topics.editTitle") : t("topics.createNew")}
        ref={dialogRef}
      >
        <div className="modal-head">
          <h2>{topic ? t("topics.editTitle") : t("topics.createNew")}</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={t("common.close")}>
            ×
          </button>
        </div>
        <div className="modal-body topic-editor-body">
          <label className="topic-field">
            <span>{t("topics.nameLabel")}</span>
            <input
              ref={inputRef}
              value={name}
              placeholder={t("topics.namePlaceholder")}
              onChange={(e) => setName(e.target.value)}
              {...NO_AUTOCORRECT}
            />
          </label>

          <div className="topic-field">
            <span>{t("topics.colorLabel")}</span>
            <div className="topic-color-row" role="radiogroup">
              {COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={`topic-color-dot ${color === c ? "on" : ""}`}
                  style={{ background: TAG_PALETTE[c] }}
                  aria-label={c}
                  aria-pressed={color === c}
                  onClick={() => setColor(c)}
                />
              ))}
            </div>
          </div>

          <div className="topic-field">
            <span>{t("topics.seedTagsLabel")}</span>
            <div className="topic-tag-input">
              {seedTags.map((tag, idx) => (
                <span key={`${tag}-${idx}`} className="topic-tag-chip">
                  #{tag}
                  <button type="button" aria-label={t("common.remove")} onClick={() => removeTag(idx)}>
                    ×
                  </button>
                </span>
              ))}
              <input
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
              <div className="topic-recommended">
                {recommendedTags.map((tag) => (
                  <button key={tag} type="button" onClick={() => addTag(tag)}>
                    + {tag}
                  </button>
                ))}
              </div>
            )}
          </div>

          <label className="topic-field">
            <span>{t("topics.descriptionLabel")}</span>
            <textarea
              value={description}
              placeholder={t("topics.descriptionPlaceholder")}
              rows={3}
              onChange={(e) => setDescription(e.target.value)}
              {...NO_AUTOCORRECT}
            />
          </label>

          <div className="topic-field">
            <span>{t("topics.sensitivityLabel")}</span>
            <div className="topic-sensitivity" role="radiogroup">
              {SENSITIVITY.map((s) => (
                <button
                  key={s.key}
                  type="button"
                  className={`triage-pill ${Math.abs(threshold - s.value) < 0.001 ? "on" : ""}`}
                  aria-pressed={Math.abs(threshold - s.value) < 0.001}
                  onClick={() => setThreshold(s.value)}
                >
                  {t(`topics.sensitivity${s.key[0].toUpperCase()}${s.key.slice(1)}`)}
                </button>
              ))}
            </div>
          </div>

          <label className="topic-field topic-checkbox">
            <input
              type="checkbox"
              checked={pinned}
              onChange={(e) => setPinned(e.target.checked)}
            />
            <span>{t("topics.pinnedToBriefing")}</span>
          </label>

          <div className="topic-preview" aria-live="polite">
            {previewLoading && <span className="topic-preview-muted">{t("common.loading")}</span>}
            {!previewLoading && preview && preview.totalMatches > 0 && (
              <>
                <span>
                  {t("topics.previewCount", {
                    count: preview.totalMatches,
                    tag: preview.tagMatches,
                    vector: preview.vectorOnlyMatches,
                  })}
                </span>
                <ul>
                  {preview.sampleTitles.map(([id, title, feed]) => (
                    <li key={id}>
                      <span className="topic-preview-feed">{feed}</span> {title}
                    </li>
                  ))}
                </ul>
              </>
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
                    window.dispatchEvent(new CustomEvent("papr:open-settings", { detail: "search" }))
                  }
                >
                  {t("topics.enableVectorCta")}
                </button>
              </div>
            )}
          </div>
          {error && <div className="topic-error" role="alert">{error}</div>}
        </div>
        <div className="modal-foot">
          <button type="button" className="btn" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button type="button" className="btn primary" disabled={saving} onClick={save}>
            {topic ? t("topics.saveUpdate") : t("topics.saveCreate")}
          </button>
        </div>
      </div>
    </div>
  );
}
