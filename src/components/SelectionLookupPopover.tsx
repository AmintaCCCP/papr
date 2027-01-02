import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useOverlaySurface } from "../hooks/useOverlaySurface";
import {
  abortSelectionLookup,
  createLookupRunId,
  defaultTargetLang,
  getCachedLookup,
  LOOKUP_TARGET_LANGS,
  type LookupMode,
  type LookupTargetLang,
  MAX_LOOKUP_CHARS,
  makeLookupCacheKey,
  runSelectionLookup,
  setCachedLookup,
  truncateSelectionQuote,
} from "../lib/selectionLookup";
import { getSelectionLookupCopy } from "../lib/selectionLookupI18n";
import { clampAxis } from "../lib/viewport";
import { reportError } from "../toast";
import type { AiEvent } from "../types";
import Icon from "./Icon";
import "./SelectionLookupPopover.css";

export interface SelectionLookupPopoverProps {
  articleId: number;
  articleTitle: string;
  quote: string;
  anchorPos: { x: number; y: number };
  initialMode: LookupMode;
  onClose: () => void;
  onSaveAsNote: (mode: LookupMode, result: string) => Promise<void>;
  onContinueInChat: () => void;
}

type LookupStatus = "loading" | "streaming" | "done" | "error";

export default function SelectionLookupPopover({
  articleId,
  articleTitle,
  quote,
  anchorPos,
  initialMode,
  onClose,
  onSaveAsNote,
  onContinueInChat,
}: SelectionLookupPopoverProps) {
  const { i18n } = useTranslation();
  const copy = useMemo(
    () => getSelectionLookupCopy(i18n.language),
    [i18n.language],
  );
  const truncated = useMemo(() => truncateSelectionQuote(quote), [quote]);

  const [mode, setMode] = useState<LookupMode>(initialMode);
  const [targetLang, setTargetLang] = useState<LookupTargetLang>(() =>
    defaultTargetLang(i18n.language),
  );
  const [status, setStatus] = useState<LookupStatus>("loading");
  const [result, setResult] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [regenerateNonce, setRegenerateNonce] = useState(0);
  const [copied, setCopied] = useState(false);
  const [savingNote, setSavingNote] = useState(false);
  const [savedNote, setSavedNote] = useState(false);

  const ref = useRef<HTMLDivElement>(null);
  const activeRunIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<number | null>(null);

  const [place, setPlace] = useState({ left: anchorPos.x, top: anchorPos.y });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const abortActiveRun = useCallback(() => {
    const runId = activeRunIdRef.current;
    if (!runId) return;
    activeRunIdRef.current = null;
    void abortSelectionLookup(runId).catch(() => {});
  }, []);

  const handleClose = useCallback(() => {
    abortActiveRun();
    onClose();
  }, [abortActiveRun, onClose]);

  useOverlaySurface({
    ref,
    onClose: handleClose,
    dismissOnOutsideClick: true,
    trapFocus: true,
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: recompute position when content size changes
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const left = clampAxis(
      anchorPos.x - r.width / 2,
      r.width,
      window.innerWidth,
      8,
    );
    let top = anchorPos.y + 18;
    if (top + r.height > window.innerHeight - 8) {
      top = anchorPos.y - r.height - 10;
    }
    setPlace({ left, top: Math.max(8, top) });
  }, [anchorPos.x, anchorPos.y, mode, status]);

  useEffect(() => {
    abortActiveRun();
    setSavedNote(false);
    setCopied(false);

    const cacheKey = makeLookupCacheKey({
      articleId,
      mode,
      targetLang,
      uiLang: i18n.language,
      quote: truncated.text,
    });

    if (regenerateNonce === 0) {
      const cached = getCachedLookup(cacheKey);
      if (cached !== undefined) {
        setResult(cached);
        setErrorMsg(null);
        setStatus("done");
        return;
      }
    }

    const runId = createLookupRunId();
    activeRunIdRef.current = runId;
    setResult("");
    setErrorMsg(null);
    setStatus("loading");

    let accumulated = "";

    const handleEvent = (ev: AiEvent) => {
      if (!mountedRef.current || activeRunIdRef.current !== runId) return;
      if (ev.type === "delta") {
        accumulated += ev.data;
        setResult(accumulated);
        setStatus("streaming");
      } else if (ev.type === "done") {
        activeRunIdRef.current = null;
        setStatus("done");
        if (accumulated.trim()) {
          setCachedLookup(cacheKey, accumulated);
        }
      } else if (ev.type === "error") {
        activeRunIdRef.current = null;
        setErrorMsg(ev.data?.trim() || copy.errorFallback);
        setStatus("error");
      }
    };

    runSelectionLookup({
      runId,
      articleId,
      articleTitle,
      quote: truncated.text,
      mode,
      targetLang,
      uiLang: i18n.language,
      onEvent: handleEvent,
    })
      .then(() => {
        if (!mountedRef.current || activeRunIdRef.current !== runId) return;
        activeRunIdRef.current = null;
        setStatus("done");
        if (accumulated.trim()) {
          setCachedLookup(cacheKey, accumulated);
        }
      })
      .catch((err: unknown) => {
        if (!mountedRef.current || activeRunIdRef.current !== runId) return;
        activeRunIdRef.current = null;
        const msg =
          err instanceof Error && err.message.trim()
            ? err.message
            : typeof err === "string" && err.trim()
              ? err
              : copy.errorFallback;
        setErrorMsg(msg);
        setStatus("error");
      });

    return () => {
      if (activeRunIdRef.current === runId) {
        activeRunIdRef.current = null;
        void abortSelectionLookup(runId).catch(() => {});
      }
    };
  }, [
    abortActiveRun,
    articleId,
    articleTitle,
    copy.errorFallback,
    i18n.language,
    mode,
    regenerateNonce,
    targetLang,
    truncated.text,
  ]);

  const handleModeSwitch = (nextMode: LookupMode) => {
    if (nextMode === mode) return;
    setRegenerateNonce(0);
    setMode(nextMode);
  };

  const handleTargetLangChange = (nextLang: LookupTargetLang) => {
    if (nextLang === targetLang) return;
    setRegenerateNonce(0);
    setTargetLang(nextLang);
  };

  const handleRegenerate = () => {
    setRegenerateNonce((n) => n + 1);
  };

  const handleCopy = async () => {
    if (!result.trim()) return;
    try {
      await navigator.clipboard.writeText(result);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 1800);
    } catch (e) {
      reportError(e);
    }
  };

  const handleSaveAsNote = async () => {
    if (!result.trim() || savingNote) return;
    setSavingNote(true);
    try {
      await onSaveAsNote(mode, result);
      if (mountedRef.current) {
        setSavedNote(true);
      }
    } finally {
      if (mountedRef.current) {
        setSavingNote(false);
      }
    }
  };

  const handleContinueInChat = () => {
    abortActiveRun();
    onContinueInChat();
  };

  const hasContent = result.trim().length > 0;
  const isBusy = status === "loading" || status === "streaming";
  const tabsId = useId();
  const translateTabId = `${tabsId}-tab-translate`;
  const explainTabId = `${tabsId}-tab-explain`;
  const panelId = `${tabsId}-panel`;
  const tabRefs = useRef<Record<LookupMode, HTMLButtonElement | null>>({
    translate: null,
    explain: null,
  });

  const handleTabsKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const order: LookupMode[] = ["translate", "explain"];
    const idx = order.indexOf(mode);
    let next: LookupMode | null = null;
    if (e.key === "ArrowRight") next = order[(idx + 1) % order.length];
    else if (e.key === "ArrowLeft")
      next = order[(idx - 1 + order.length) % order.length];
    else if (e.key === "Home") next = order[0];
    else if (e.key === "End") next = order[order.length - 1];
    if (!next) return;
    e.preventDefault();
    tabRefs.current[next]?.focus();
    if (next !== mode) {
      handleModeSwitch(next);
    }
  };

  return (
    <div
      ref={ref}
      className="sel-lookup-popover"
      data-papr-overlay="popover"
      role="dialog"
      aria-label={copy.dialogLabel}
      style={{ left: place.left, top: place.top }}
    >
      <div className="sel-lookup-header">
        <div
          className="sel-lookup-tabs"
          role="tablist"
          aria-label={copy.modeTabsLabel}
          onKeyDown={handleTabsKeyDown}
        >
          <button
            ref={(el) => {
              tabRefs.current.translate = el;
            }}
            id={translateTabId}
            type="button"
            role="tab"
            aria-selected={mode === "translate"}
            aria-controls={panelId}
            tabIndex={mode === "translate" ? 0 : -1}
            className={`sel-lookup-tab${mode === "translate" ? " active" : ""}`}
            onClick={() => handleModeSwitch("translate")}
          >
            <Icon name="globe" size={12} />
            <span>{copy.tabTranslate}</span>
          </button>
          <button
            ref={(el) => {
              tabRefs.current.explain = el;
            }}
            id={explainTabId}
            type="button"
            role="tab"
            aria-selected={mode === "explain"}
            aria-controls={panelId}
            tabIndex={mode === "explain" ? 0 : -1}
            className={`sel-lookup-tab${mode === "explain" ? " active" : ""}`}
            onClick={() => handleModeSwitch("explain")}
          >
            <Icon name="book-open" size={12} />
            <span>{copy.tabExplain}</span>
          </button>
        </div>

        <div className="sel-lookup-controls">
          {mode === "translate" && (
            <select
              className="sel-lookup-lang"
              aria-label={copy.targetLangLabel}
              value={targetLang}
              onChange={(e) =>
                handleTargetLangChange(e.target.value as LookupTargetLang)
              }
            >
              {LOOKUP_TARGET_LANGS.map((lang) => (
                <option key={lang.code} value={lang.code}>
                  {lang.label}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            className="sel-lookup-icon-btn"
            title={copy.regenerate}
            aria-label={copy.regenerate}
            onClick={handleRegenerate}
          >
            <Icon name="refresh" size={13} />
          </button>
          <button
            type="button"
            className="sel-lookup-icon-btn"
            title={copy.close}
            aria-label={copy.close}
            onClick={handleClose}
          >
            <Icon name="x" size={13} />
          </button>
        </div>
      </div>

      <blockquote className="sel-lookup-quote" title={quote}>
        {truncated.text}
      </blockquote>

      {truncated.truncated && (
        <div className="sel-lookup-truncated" role="note">
          <Icon name="info" size={12} />
          <span>
            {copy.truncatedNotice(MAX_LOOKUP_CHARS, truncated.originalLength)}
          </span>
        </div>
      )}

      <div
        id={panelId}
        role="tabpanel"
        aria-labelledby={mode === "translate" ? translateTabId : explainTabId}
        className="sel-lookup-body"
        aria-live="polite"
      >
        {status === "loading" && !hasContent && (
          <div className="sel-lookup-loading">
            <Icon name="sparkle" size={13} />
            <span>
              {mode === "translate"
                ? copy.loadingTranslate
                : copy.loadingExplain}
            </span>
          </div>
        )}
        {hasContent && <p className="sel-lookup-result">{result}</p>}
        {status === "error" && (
          <div className="sel-lookup-error" role="alert">
            <div className="sel-lookup-error-head">
              <Icon name="alert" size={13} />
              <span>{errorMsg ?? copy.errorFallback}</span>
            </div>
            <button
              type="button"
              className="sel-lookup-action-btn"
              onClick={handleRegenerate}
            >
              <Icon name="refresh" size={12} />
              <span>{copy.retry}</span>
            </button>
          </div>
        )}
      </div>

      <div className="sel-lookup-footer">
        <div className="sel-lookup-footer-left">
          <button
            type="button"
            className="sel-lookup-action-btn"
            disabled={!hasContent}
            onClick={() => void handleCopy()}
          >
            <Icon name={copied ? "check" : "copy"} size={12} />
            <span>{copied ? copy.copied : copy.copy}</span>
          </button>
          <button
            type="button"
            className="sel-lookup-action-btn"
            disabled={!hasContent || isBusy || savingNote}
            onClick={() => void handleSaveAsNote()}
          >
            <Icon name={savedNote ? "check" : "highlighter"} size={12} />
            <span>
              {savingNote
                ? copy.savingNote
                : savedNote
                  ? copy.savedAsNote
                  : copy.saveAsNote}
            </span>
          </button>
        </div>
        <button
          type="button"
          className="sel-lookup-action-btn primary"
          onClick={handleContinueInChat}
        >
          <Icon name="chat" size={12} />
          <span>{copy.continueInChat}</span>
        </button>
      </div>
    </div>
  );
}
