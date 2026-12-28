import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useBackdropClose } from "../hooks/useBackdropClose";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { errorText } from "../lib/errors";
import { NO_AUTOCORRECT } from "../lib/inputProps";
import { registerOverlayEscape } from "../lib/overlay";
import { dispatchOpenSettings } from "../lib/settingsNav";
import { TAG_PALETTE } from "../lib/tagColors";
import {
  getTopicMutedTagsCopy,
  normalizeMutedTagsList,
  normalizeTopicTagToken,
  pickMutedTagSuggestions,
} from "../lib/topicMutedTagsI18n";
import { useUi } from "../store";
import { reportError } from "../toast";
import type {
  TagSuggestion,
  Topic,
  TopicColor,
  TopicInput,
  TopicPreviewResult,
} from "../types";
import Icon from "./Icon";
import { Segmented, Toggle } from "./SettingsControls";
import "./TopicMutedTags.css";

interface Props {
  topic?: Topic | null;
  initialName?: string;
  initialSeedTag?: string;
  onSaved: (topic: Topic) => void;
  onClose: () => void;
}

const COLORS = Object.keys(TAG_PALETTE) as TopicColor[];

/** Long enough that ordinary typing settles first: each preview scans the whole
 *  candidate window, so firing per paused keystroke would queue up re-ranks. */
const PREVIEW_DEBOUNCE_MS = 400;

/** A lane with more seeds than this stops being a lane and starts being a
 *  second feed list; the backend caps nothing, so the editor does. */
const MAX_SEED_TAGS = 20;

/** Short: the tag list is a cheap indexed aggregation, and the previous rows
 *  stay on screen while the next query lands. */
const TAG_SEARCH_DEBOUNCE_MS = 180;

/** Keep in step with `topics::{MIN,MAX,DEFAULT}_THRESHOLD`: the backend
 *  clamps every write into this band, so a preset below the floor would save
 *  as 0.84 and stop matching the button that produced it. */
export const TOPIC_SENSITIVITY_MIN = 0.84;
export const TOPIC_SENSITIVITY_MAX = 0.88;
export const TOPIC_SENSITIVITY_STEP = 0.02;
export const TOPIC_SENSITIVITY_DEFAULT = 0.86;

const SENSITIVITY: {
  key: "loose" | "balanced" | "strict";
  value: number;
}[] = [
  { key: "loose", value: TOPIC_SENSITIVITY_MIN },
  { key: "balanced", value: TOPIC_SENSITIVITY_DEFAULT },
  { key: "strict", value: TOPIC_SENSITIVITY_MAX },
];

export function clampTopicThreshold(value: number): number {
  if (!Number.isFinite(value)) return TOPIC_SENSITIVITY_DEFAULT;
  return Math.min(
    TOPIC_SENSITIVITY_MAX,
    Math.max(TOPIC_SENSITIVITY_MIN, value),
  );
}

export function sensitivityKeyForThreshold(
  value: number,
): "loose" | "balanced" | "strict" {
  const clamped = clampTopicThreshold(value);
  const exact = SENSITIVITY.find((s) => Math.abs(clamped - s.value) < 0.001);
  if (exact) return exact.key;
  if (clamped <= 0.845) return "loose";
  if (clamped < 0.875) return "balanced";
  return "strict";
}

export default function TopicEditorDialog({
  topic,
  initialName,
  initialSeedTag,
  onSaved,
  onClose,
}: Props) {
  const { t, i18n } = useTranslation();
  const pinnedId = useId();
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
  const [mutedTags, setMutedTags] = useState<string[]>(() =>
    normalizeMutedTagsList(topic?.mutedTags ?? []),
  );
  const [mutedInput, setMutedInput] = useState("");
  const [tagConflictNotice, setTagConflictNotice] = useState<string | null>(
    null,
  );
  const baselineMatchesRef = useRef<number | null>(null);
  const [tagSearch, setTagSearch] = useState("");
  // Settled search text: what the visible suggestion list was ranked for.
  const [tagQuery, setTagQuery] = useState("");
  const [suggestions, setSuggestions] = useState<TagSuggestion[] | null>(null);
  // The query the settled `suggestions` were ranked for. The first answer to a
  // new query arrives asynchronously, so between the debounce firing and that
  // response landing the rows on screen still belong to the previous query —
  // Enter must not pick one of them.
  const [suggestionsFor, setSuggestionsFor] = useState("");
  const [suggestLoading, setSuggestLoading] = useState(false);
  const [suggestError, setSuggestError] = useState(false);
  const [suggestRetry, setSuggestRetry] = useState(0);
  const [activeTagIndex, setActiveTagIndex] = useState(0);
  // Display spelling per norm, so a chip picked from the list keeps the
  // library's casing instead of the normalized key.
  const [tagDisplay, setTagDisplay] = useState<Record<string, string>>({});
  const [description, setDescription] = useState(topic?.description ?? "");
  const [threshold, setThreshold] = useState(topic?.threshold ?? 0.86);
  const [pinned, setPinned] = useState(topic?.pinned ?? true);
  const [preview, setPreview] = useState<TopicPreviewResult | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A save can outlive this instance: the user closes the editor and opens a
  // new one while it is in flight. The old answer may still refresh the cache,
  // but must not close the editor that replaced this instance.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Let the reader tear down its native original-page webview while we are up
  // (issue #54).
  useEffect(() => {
    pushTopicModal();
    return () => popTopicModal();
  }, [pushTopicModal, popTopicModal]);

  // Focus the name field on open, for a new lane and for an edit alike — the
  // focus trap's own "focus the first control" would otherwise land on the
  // header close button.
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Escape closes the dialog wherever focus sits inside it;
  // `registerOverlayEscape` skips IME composition cancels in capture phase.
  useEffect(() => registerOverlayEscape(onClose), [onClose]);

  const mutedCopy = useMemo(
    () => getTopicMutedTagsCopy(i18n.language),
    [i18n.language],
  );

  const normalizedMutedTags = useMemo(
    () => normalizeMutedTagsList(mutedTags),
    [mutedTags],
  );

  const input = useMemo<TopicInput>(
    () => ({
      name,
      description,
      color,
      seedTags,
      mutedTags: normalizedMutedTags,
      threshold,
      pinned,
    }),
    [
      name,
      description,
      color,
      seedTags,
      normalizedMutedTags,
      threshold,
      pinned,
    ],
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
  const mutedTagsKey = normalizedMutedTags.join("\u0000");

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
        if (seq === previewSeq.current) {
          if (next.mutedTags.length === 0) {
            baselineMatchesRef.current = result.totalMatches;
          }
          setPreview(result);
        }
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
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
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
  }, [name, description, seedTagsKey, mutedTagsKey, threshold]);

  // Tag suggestions: typing is debounced, and the picked tags are part of the
  // query because they decide which tags co-occur. The previous rows stay on
  // screen while the next answer lands, and a late answer for an older query
  // is dropped, so the 148px list never blanks or reflows mid-typing.
  useEffect(() => {
    const handle = window.setTimeout(
      () => setTagQuery(tagSearch.trim()),
      TAG_SEARCH_DEBOUNCE_MS,
    );
    return () => window.clearTimeout(handle);
  }, [tagSearch]);

  const suggestSeq = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    const seq = ++suggestSeq.current;
    setSuggestLoading(true);
    setSuggestError(false);
    api
      .topicSuggestTags(tagQuery || undefined, seedTags, 40)
      .then((rows) => {
        if (seq !== suggestSeq.current) return;
        setSuggestions(rows);
        setSuggestionsFor(tagQuery);
        setTagDisplay((prev) => {
          const next = { ...prev };
          for (const row of rows) next[row.tagNorm] = row.tagDisplay;
          return next;
        });
      })
      .catch(() => {
        if (seq === suggestSeq.current) setSuggestError(true);
      })
      .finally(() => {
        if (seq === suggestSeq.current) setSuggestLoading(false);
      });
  }, [tagQuery, seedTags, suggestRetry]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => setActiveTagIndex(0), [tagQuery]);
  // Keyboard navigation moves the active option without moving focus (focus
  // stays in the input). Keep the active row in the list's scroll viewport so
  // the tag Enter would toggle is the one the user can see.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    const option = document.getElementById(
      `topic-tag-option-${tagRows[activeTagIndex]?.tagNorm ?? ""}`,
    );
    // jsdom (tests) has no scrollIntoView; optional call keeps the effect a
    // no-op there instead of throwing from a passive effect.
    option?.scrollIntoView?.({ block: "nearest" });
  }, [activeTagIndex, suggestionsFor]);

  // Tag identity is case-insensitive everywhere (the library stores one norm
  // per casing variant); only the display spelling varies.
  const sameTag = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

  const addTag = (raw: string) => {
    const display = raw.trim().replace(/^#+/, "").trim();
    if (!display) return;
    const norm = display.toLowerCase();
    setTagDisplay((prev) => ({ ...prev, [norm]: display }));
    const alreadySeed = seedTags.some((x) => sameTag(x, norm));
    const canBecomeSeed = alreadySeed || seedTags.length < MAX_SEED_TAGS;
    if (canBecomeSeed && mutedTags.some((x) => sameTag(x, norm))) {
      setMutedTags((prev) => prev.filter((x) => !sameTag(x, norm)));
      setTagConflictNotice(mutedCopy.conflictMovedToSeed(display));
    } else {
      setTagConflictNotice(null);
    }
    setSeedTags((prev) =>
      prev.length >= MAX_SEED_TAGS || prev.some((x) => sameTag(x, norm))
        ? prev
        : [...prev, norm],
    );
  };

  const removeTag = (norm: string) =>
    setSeedTags((prev) => prev.filter((tag) => !sameTag(tag, norm)));

  const toggleSeedTag = (norm: string) => {
    const isCurrentlySelected = seedTags.some((tag) => sameTag(tag, norm));
    const canBecomeSeed =
      !isCurrentlySelected && seedTags.length < MAX_SEED_TAGS;
    if (canBecomeSeed && mutedTags.some((tag) => sameTag(tag, norm))) {
      setMutedTags((prev) => prev.filter((tag) => !sameTag(tag, norm)));
      setTagConflictNotice(
        mutedCopy.conflictMovedToSeed(tagDisplay[norm] ?? norm),
      );
    } else {
      setTagConflictNotice(null);
    }
    setSeedTags((prev) => {
      if (prev.some((tag) => sameTag(tag, norm))) {
        return prev.filter((tag) => !sameTag(tag, norm));
      }
      if (prev.length >= MAX_SEED_TAGS) return prev;
      return [...prev, norm];
    });
  };

  const addMutedTagsFromRaw = (raw: string) => {
    const parts = raw
      .split(/[,，]/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length === 0) return;

    let movedTag: string | null = null;
    const nextNorms: string[] = [];
    for (const part of parts) {
      const display = part.replace(/^#+/, "").trim();
      const norm = normalizeTopicTagToken(display);
      if (!norm) continue;
      setTagDisplay((prev) => ({ ...prev, [norm]: prev[norm] ?? display }));
      if (seedTags.some((x) => sameTag(x, norm))) {
        movedTag = display;
      }
      nextNorms.push(norm);
    }
    if (nextNorms.length === 0) return;

    if (movedTag) {
      const movedSet = new Set(nextNorms);
      setSeedTags((prev) =>
        prev.filter((tag) => !movedSet.has(tag.toLowerCase())),
      );
      setTagConflictNotice(mutedCopy.conflictMovedToMuted(movedTag));
    } else {
      setTagConflictNotice(null);
    }

    setMutedTags((prev) => normalizeMutedTagsList([...prev, ...nextNorms]));
  };

  const removeMutedTag = (norm: string) => {
    setMutedTags((prev) => prev.filter((tag) => !sameTag(tag, norm)));
    setTagConflictNotice(null);
  };

  const onMutedInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter" || e.key === "," || e.key === "，") {
      e.preventDefault();
      if (mutedInput.trim()) {
        addMutedTagsFromRaw(mutedInput);
        setMutedInput("");
      }
    } else if (
      e.key === "Backspace" &&
      mutedInput === "" &&
      normalizedMutedTags.length > 0
    ) {
      e.preventDefault();
      removeMutedTag(normalizedMutedTags[normalizedMutedTags.length - 1]);
    }
  };

  const quickMuteSuggestions = useMemo(
    () =>
      pickMutedTagSuggestions(
        suggestions ?? [],
        seedTags,
        normalizedMutedTags,
        i18n.language,
        4,
      ),
    [suggestions, seedTags, normalizedMutedTags, i18n.language],
  );

  const addCustomTag = () => {
    addTag(tagSearch);
    setTagSearch("");
    setTagQuery("");
  };

  const trimmedSearch = tagSearch.trim();
  // The visible list belongs to the query actually rendered, i.e. the one whose
  // answer has landed. While a newer query is in flight, keep showing the old
  // rows but do not let Enter pick them and do not claim "no match".
  const listCurrent = trimmedSearch === tagQuery && tagQuery === suggestionsFor;
  const tagRows = suggestions ?? [];
  const activeTag =
    tagRows.length > 0
      ? tagRows[Math.min(activeTagIndex, tagRows.length - 1)]
      : null;
  const draftNorm = trimmedSearch.replace(/^#+/, "").trim().toLowerCase();
  const maxSeedReached = seedTags.length >= MAX_SEED_TAGS;
  const showCustomAdd =
    listCurrent &&
    trimmedSearch.length > 0 &&
    !tagRows.some((row) => row.tagNorm === draftNorm);

  const onTagSearchKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    // An IME candidate window owns the arrow keys and Enter until it closes.
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveTagIndex((i) =>
        Math.min(i + 1, Math.max(tagRows.length - 1, 0)),
      );
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveTagIndex((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (!listCurrent) {
        // The visible rows are ranked for an older query; Enter must not pick
        // one of them. Add the text actually typed instead.
        if (trimmedSearch) addCustomTag();
      } else if (activeTag) {
        toggleSeedTag(activeTag.tagNorm);
      } else if (trimmedSearch) {
        addCustomTag();
      }
    }
  };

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
      // The cache refresh is wanted either way; closing is not, when this
      // instance has been replaced by a newer editor.
      onSaved(saved);
      if (mountedRef.current) onClose();
    } catch (e) {
      if (mountedRef.current) {
        setError(errorText(e));
        reportError(e);
      }
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  return (
    <div
      className="settings-backdrop"
      data-papr-overlay="modal"
      {...backdropProps}
    >
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: pre-existing accessibility pattern preserved during Biome adoption */}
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
            <p className="integ-hint">{t("topics.editorIntro")}</p>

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
            <p className="integ-hint">{t("topics.nameHint")}</p>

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
              <p className="integ-hint">{t("topics.colorHint")}</p>
            </div>

            <div className="integ-field">
              <span>{t("topics.seedTagsLabel")}</span>
              <p className="integ-hint">{t("topics.seedTagsHint")}</p>
              <p className="integ-hint">{t("topics.muteHint")}</p>
              <div className="topic-dialog-tags">
                {seedTags.map((tag) => (
                  <span key={tag} className="tag">
                    #{tagDisplay[tag] ?? tag}
                    <button
                      type="button"
                      aria-label={t("common.remove")}
                      title={t("common.remove")}
                      onClick={() => removeTag(tag)}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>

              <div className="topic-tag-picker">
                <div className="topic-tag-search">
                  <input
                    className="s-text-input"
                    aria-label={t("topics.seedTagsSearchPlaceholder")}
                    value={tagSearch}
                    placeholder={t("topics.seedTagsSearchPlaceholder")}
                    role="combobox"
                    aria-expanded={true}
                    aria-controls="topic-tag-listbox"
                    aria-autocomplete="list"
                    aria-activedescendant={
                      activeTag
                        ? `topic-tag-option-${activeTag.tagNorm}`
                        : undefined
                    }
                    onChange={(e) => setTagSearch(e.target.value)}
                    onKeyDown={onTagSearchKeyDown}
                    {...NO_AUTOCORRECT}
                  />
                  {tagSearch.length > 0 && (
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={t("common.clear")}
                      title={t("common.clear")}
                      onClick={() => {
                        setTagSearch("");
                        setTagQuery("");
                      }}
                    >
                      <Icon name="x" size={12} />
                    </button>
                  )}
                </div>

                <div
                  id="topic-tag-listbox"
                  className="topic-tag-list"
                  role="listbox"
                  aria-multiselectable="true"
                  aria-busy={suggestLoading}
                  aria-label={
                    suggestLoading
                      ? t("topics.seedTagsLoading")
                      : t("topics.seedTagsLabel")
                  }
                >
                  {suggestLoading &&
                    suggestions === null &&
                    [0, 1, 2, 3].map((i) => (
                      <div
                        key={i}
                        className="sk-line"
                        style={{ width: `${88 - i * 12}%` }}
                      />
                    ))}
                  {suggestions !== null && tagRows.length === 0 && (
                    <p className="topic-tag-empty">
                      {trimmedSearch
                        ? t("topics.seedTagsNoMatch")
                        : t("topics.seedTagsEmptyDb")}
                    </p>
                  )}
                  {tagRows.map((row) => {
                    const selected = seedTags.includes(row.tagNorm);
                    const disabled = !selected && maxSeedReached;
                    return (
                      <button
                        key={row.tagNorm}
                        id={`topic-tag-option-${row.tagNorm}`}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        aria-disabled={disabled || undefined}
                        className={`topic-tag-option ${selected ? "is-selected" : ""} ${
                          row === activeTag ? "is-active" : ""
                        }`}
                        onClick={() => {
                          // The rows belong to the settled query: while a newer
                          // search is still running, a click (or Enter, via the
                          // keyboard handler's own guard) must not pick a tag
                          // the user is no longer looking for.
                          if (!disabled && listCurrent)
                            toggleSeedTag(row.tagNorm);
                        }}
                      >
                        <span className="topic-tag-label">
                          #{row.tagDisplay}
                        </span>
                        <span className="topic-tag-meta">
                          {row.articleCount}
                          {t("topics.seedTagsCountUnit")}
                          {row.lastUsedAt
                            ? ` · ${row.lastUsedAt.slice(0, 10)}`
                            : ""}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {showCustomAdd && (
                  <button
                    type="button"
                    className="topic-tag-custom"
                    disabled={maxSeedReached}
                    onClick={addCustomTag}
                  >
                    + {t("topics.seedTagsAddCustom", { tag: draftNorm })}
                  </button>
                )}
                {maxSeedReached && (
                  <p className="integ-hint">{t("topics.seedTagsMaxHint")}</p>
                )}
                {suggestError && (
                  <div className="topic-error" role="alert">
                    {t("articleList.loadError")}{" "}
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => setSuggestRetry((n) => n + 1)}
                    >
                      {t("common.retry")}
                    </button>
                  </div>
                )}
              </div>
            </div>

            <div
              className="integ-field topic-muted-section"
              data-testid="topic-muted-tags-section"
            >
              <span>{mutedCopy.label}</span>
              <p className="integ-hint">{mutedCopy.hint}</p>

              {normalizedMutedTags.length > 0 && (
                <div className="topic-muted-chips">
                  {normalizedMutedTags.map((tag) => {
                    const label = tagDisplay[tag] ?? tag;
                    return (
                      <span
                        key={tag}
                        className="topic-muted-chip"
                        data-muted-tag={tag}
                      >
                        <span>#{label}</span>
                        <button
                          type="button"
                          className="topic-muted-chip-remove"
                          aria-label={mutedCopy.removeAriaLabel(label)}
                          title={mutedCopy.removeAriaLabel(label)}
                          onClick={() => removeMutedTag(tag)}
                        >
                          ×
                        </button>
                      </span>
                    );
                  })}
                </div>
              )}

              <input
                type="text"
                className="s-text-input topic-muted-input"
                aria-label={mutedCopy.inputAriaLabel}
                placeholder={mutedCopy.placeholder}
                value={mutedInput}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val.includes(",") || val.includes("，")) {
                    addMutedTagsFromRaw(val);
                    setMutedInput("");
                  } else {
                    setMutedInput(val);
                  }
                }}
                onKeyDown={onMutedInputKeyDown}
                {...NO_AUTOCORRECT}
              />

              {quickMuteSuggestions.length > 0 && (
                <div className="topic-muted-suggestions">
                  <span className="topic-muted-suggestions-label">
                    {mutedCopy.quickLabel}
                  </span>
                  {quickMuteSuggestions.map((item) => (
                    <button
                      key={item.tagNorm}
                      type="button"
                      className="topic-muted-suggestion"
                      data-muted-suggestion={item.tagNorm}
                      onClick={() => addMutedTagsFromRaw(item.tagDisplay)}
                    >
                      + {item.tagDisplay}
                    </button>
                  ))}
                </div>
              )}

              {tagConflictNotice && (
                <div className="topic-muted-conflict" role="status">
                  {tagConflictNotice}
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
            <p className="integ-hint">{t("topics.descriptionHint")}</p>

            <div className="integ-field">
              <span>{t("topics.sensitivityLabel")}</span>
              <Segmented
                value={sensitivityKeyForThreshold(threshold)}
                aria-label={t("topics.sensitivityLabel")}
                options={SENSITIVITY.map((s) => ({
                  value: s.key,
                  label: t(
                    `topics.sensitivity${s.key[0].toUpperCase()}${s.key.slice(1)}`,
                  ),
                }))}
                onChange={(key) => {
                  const match = SENSITIVITY.find((s) => s.key === key);
                  if (match) setThreshold(match.value);
                }}
              />
              <p className="integ-hint">{t("topics.sensitivityHint")}</p>
            </div>

            <label className="topic-dialog-check" htmlFor={pinnedId}>
              <Toggle id={pinnedId} checked={pinned} onChange={setPinned} />
              <span>{t("topics.pinnedToBriefing")}</span>
            </label>
            <p className="integ-hint">{t("topics.pinnedHint")}</p>

            {/* Fixed-height slot: the previous result stays on screen while the
                next one computes (stale-while-fetching), so the dialog neither
                resizes nor blanks out mid-typing. */}
            <div
              className="topic-preview"
              aria-live="polite"
              aria-busy={previewLoading}
            >
              <div className="topic-preview-head">
                <span>
                  {preview && preview.totalMatches > 0
                    ? t("topics.previewCount", {
                        count: preview.totalMatches,
                        tag: preview.tagMatches,
                        vector: preview.vectorOnlyMatches,
                      })
                    : t("topics.previewHint")}
                  {normalizedMutedTags.length > 0 && (
                    <span
                      className="topic-muted-preview-badge"
                      data-testid="topic-muted-preview-badge"
                    >
                      {preview &&
                      baselineMatchesRef.current != null &&
                      baselineMatchesRef.current > preview.totalMatches
                        ? mutedCopy.excludedCountNote(
                            baselineMatchesRef.current - preview.totalMatches,
                          )
                        : mutedCopy.activeMutedBadge(
                            normalizedMutedTags.length,
                          )}
                    </span>
                  )}
                </span>
                {previewLoading && (
                  <span className="topic-preview-status">
                    {t("common.loading")}
                  </span>
                )}
              </div>
              {preview && preview.totalMatches > 0 && (
                <ul>
                  {preview.sampleTitles.map(([id, sampleTitle, feed]) => (
                    <li key={id}>
                      <span className="topic-preview-feed">{feed}</span>{" "}
                      {sampleTitle}
                    </li>
                  ))}
                </ul>
              )}
              {!previewLoading && preview && preview.totalMatches === 0 && (
                <span className="topic-preview-muted">
                  {t("topics.previewEmpty")}
                </span>
              )}
              {!previewLoading && preview && !preview.hasVectorEngine && (
                <div className="topic-preview-muted">
                  {t("topics.noVectorFallbackHint")}{" "}
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => {
                      // Close this dialog, then let its host open Settings: the
                      // two must never hold a focus trap at once.
                      onClose();
                      dispatchOpenSettings("semantic");
                    }}
                  >
                    {t("topics.enableVectorCta")}
                  </button>
                </div>
              )}
            </div>
            {error && (
              <div className="topic-error" role="alert">
                {error}
              </div>
            )}
          </div>

          <div className="topic-dialog-actions">
            <button type="button" className="s-btn" onClick={onClose}>
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="s-btn primary"
              disabled={saving}
              onClick={save}
            >
              {topic ? t("topics.saveUpdate") : t("topics.saveCreate")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
