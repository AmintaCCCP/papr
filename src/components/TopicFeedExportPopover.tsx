import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useAnchoredPopover } from "../hooks/useAnchoredPopover";
import { getTopicFeedExportCopy } from "../lib/topicFeedExportI18n";
import Icon from "./Icon";
import "./TopicFeedExportPopover.css";

interface Props {
  topicId: number;
  topicName: string;
}

interface HostOption {
  origin: string;
  label: string;
  isLocal: boolean;
}

const POPOVER_WIDTH = 348;

function extractOrigin(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin;
  } catch {
    return null;
  }
}

function buildHostOptions(
  status: api.WebServerStatus,
  localLabel: string,
  lanLabel: string,
): HostOption[] {
  const seen = new Set<string>();
  const options: HostOption[] = [];

  const localOrigin = `http://127.0.0.1:${status.port}`;
  seen.add(localOrigin);
  options.push({
    origin: localOrigin,
    label: `${localLabel} (127.0.0.1)`,
    isLocal: true,
  });

  const rawUrls =
    status.urls.length > 0 ? status.urls : status.url ? [status.url] : [];
  for (const raw of rawUrls) {
    const origin = extractOrigin(raw);
    if (!origin || seen.has(origin)) continue;
    seen.add(origin);
    let hostDisplay = origin.replace(/^https?:\/\//, "");
    try {
      hostDisplay = new URL(origin).hostname;
    } catch {
      // keep stripped origin
    }
    const isLocal = hostDisplay === "127.0.0.1" || hostDisplay === "localhost";
    options.push({
      origin,
      label: isLocal
        ? `${localLabel} (${hostDisplay})`
        : `${lanLabel} (${hostDisplay})`,
      isLocal,
    });
  }

  return options;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy textarea fallback.
    }
  }
  if (typeof document === "undefined") return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  document.body.removeChild(textarea);
  return ok;
}

export default function TopicFeedExportPopover({ topicId, topicName }: Props) {
  const { i18n } = useTranslation();
  const copy = useMemo(
    () => getTopicFeedExportCopy(i18n?.language),
    [i18n?.language],
  );

  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<api.WebServerStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [starting, setStarting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [includeToken, setIncludeToken] = useState(true);
  const [selectedOrigin, setSelectedOrigin] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<"rss" | "json" | null>(null);

  const anchorRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<number | null>(null);

  const closePopover = useCallback(() => setOpen(false), []);

  const pos = useAnchoredPopover({
    open,
    anchorRef,
    popoverRef: popRef,
    onClose: closePopover,
    fallbackWidth: POPOVER_WIDTH,
    fallbackHeight: 320,
  });

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const next = await api.webServerStatus();
      setStatus(next);
    } catch {
      setErrorMsg(copy.loadError);
    } finally {
      setLoading(false);
    }
  }, [copy.loadError]);

  useEffect(() => {
    if (!open) return;
    void loadStatus();
  }, [open, loadStatus]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const hostOptions = useMemo(() => {
    if (!status?.running) return [];
    return buildHostOptions(status, copy.hostLocal, copy.hostLan);
  }, [status, copy.hostLocal, copy.hostLan]);

  const activeOrigin = useMemo(() => {
    if (hostOptions.length === 0) return "";
    if (
      selectedOrigin &&
      hostOptions.some((opt) => opt.origin === selectedOrigin)
    ) {
      return selectedOrigin;
    }
    return hostOptions[0].origin;
  }, [hostOptions, selectedOrigin]);

  const tokenQuery = useMemo(() => {
    if (!includeToken || !status?.token) return "";
    return `?token=${encodeURIComponent(status.token)}`;
  }, [includeToken, status?.token]);

  const rssUrl = activeOrigin
    ? `${activeOrigin}/feeds/topic/${topicId}.xml${tokenQuery}`
    : "";
  const jsonUrl = activeOrigin
    ? `${activeOrigin}/feeds/topic/${topicId}.json${tokenQuery}`
    : "";

  const handleStartServer = async () => {
    if (starting) return;
    setStarting(true);
    setErrorMsg(null);
    try {
      const started = await api.webServerStart();
      setStatus(started);
    } catch {
      setErrorMsg(copy.startError);
    } finally {
      setStarting(false);
    }
  };

  const handleCopy = async (kind: "rss" | "json", url: string) => {
    if (!url) return;
    const ok = await copyTextToClipboard(url);
    if (!ok) return;
    setCopiedKey(kind);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedKey(null);
      copyTimerRef.current = null;
    }, 2000);
  };

  const running = status?.running === true;

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={`s-btn topic-feed-export-trigger ${open ? "is-open" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={copy.triggerLabel}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name="rss" size={13} />
        <span>{copy.triggerLabel}</span>
      </button>

      {open && (
        <div
          ref={popRef}
          className="topic-feed-export-pop"
          data-papr-overlay="popover"
          data-papr-overlay-id="topic-feed-export"
          role="dialog"
          aria-label={copy.popoverTitle}
          style={{ left: pos.left, top: pos.top }}
        >
          <div className="topic-feed-export-head">
            <div className="topic-feed-export-title-wrap">
              <span className="topic-feed-export-title">
                {copy.popoverTitle}
              </span>
              <span className="topic-feed-export-subtitle">
                {copy.popoverSubtitle(topicName)}
              </span>
            </div>
            {status && (
              <span
                className={`topic-feed-export-status ${running ? "is-running" : "is-stopped"}`}
              >
                <span className="topic-feed-export-dot" aria-hidden="true" />
                {running ? copy.statusRunning : copy.statusStopped}
              </span>
            )}
          </div>

          {errorMsg && (
            <div className="topic-feed-export-error" role="alert">
              <span>{errorMsg}</span>
              <button
                type="button"
                className="s-btn"
                onClick={() => void loadStatus()}
              >
                {copy.retry}
              </button>
            </div>
          )}

          {loading && !status && (
            <div className="topic-feed-export-muted">{copy.loading}</div>
          )}

          {status && !running && (
            <div className="topic-feed-export-stopped">
              <p className="topic-feed-export-stopped-title">
                {copy.stoppedTitle}
              </p>
              <p className="topic-feed-export-stopped-desc">
                {copy.stoppedDesc}
              </p>
              <button
                type="button"
                className="s-btn primary topic-feed-export-start-btn"
                disabled={starting}
                onClick={() => void handleStartServer()}
              >
                {starting ? copy.startingServer : copy.startServer}
              </button>
            </div>
          )}

          {running && (
            <>
              {hostOptions.length > 1 && (
                <div className="topic-feed-export-hosts">
                  <span className="topic-feed-export-hosts-label">
                    {copy.hostLabel}
                  </span>
                  <div className="topic-feed-export-host-pills">
                    {hostOptions.map((opt) => {
                      const active = opt.origin === activeOrigin;
                      return (
                        <button
                          key={opt.origin}
                          type="button"
                          className={`topic-feed-export-host-pill ${active ? "is-active" : ""}`}
                          aria-pressed={active}
                          onClick={() => setSelectedOrigin(opt.origin)}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="topic-feed-export-rows">
                <div className="topic-feed-export-row">
                  <div className="topic-feed-export-row-head">
                    <span className="topic-feed-export-format">
                      {copy.rssLabel}
                    </span>
                  </div>
                  <div className="topic-feed-export-url-wrap">
                    <input
                      type="text"
                      readOnly
                      className="topic-feed-export-url"
                      aria-label={copy.rssUrlAria}
                      value={rssUrl}
                      onFocus={(e) => e.currentTarget.select()}
                    />
                    <button
                      type="button"
                      className={`topic-feed-export-copy-btn ${copiedKey === "rss" ? "is-copied" : ""}`}
                      onClick={() => void handleCopy("rss", rssUrl)}
                    >
                      <Icon
                        name={copiedKey === "rss" ? "check" : "copy"}
                        size={12}
                      />
                      <span>
                        {copiedKey === "rss" ? copy.copied : copy.copy}
                      </span>
                    </button>
                  </div>
                </div>

                <div className="topic-feed-export-row">
                  <div className="topic-feed-export-row-head">
                    <span className="topic-feed-export-format">
                      {copy.jsonLabel}
                    </span>
                  </div>
                  <div className="topic-feed-export-url-wrap">
                    <input
                      type="text"
                      readOnly
                      className="topic-feed-export-url"
                      aria-label={copy.jsonUrlAria}
                      value={jsonUrl}
                      onFocus={(e) => e.currentTarget.select()}
                    />
                    <button
                      type="button"
                      className={`topic-feed-export-copy-btn ${copiedKey === "json" ? "is-copied" : ""}`}
                      onClick={() => void handleCopy("json", jsonUrl)}
                    >
                      <Icon
                        name={copiedKey === "json" ? "check" : "copy"}
                        size={12}
                      />
                      <span>
                        {copiedKey === "json" ? copy.copied : copy.copy}
                      </span>
                    </button>
                  </div>
                </div>
              </div>

              {status.token && (
                <div className="topic-feed-export-toggle-row">
                  <div className="topic-feed-export-toggle-copy">
                    <span className="topic-feed-export-toggle-label">
                      {copy.includeTokenLabel}
                    </span>
                    <span className="topic-feed-export-toggle-hint">
                      {copy.includeTokenHint}
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={includeToken}
                    aria-label={copy.includeTokenLabel}
                    className="topic-feed-export-switch"
                    onClick={() => setIncludeToken((v) => !v)}
                  >
                    <span
                      className="topic-feed-export-switch-thumb"
                      aria-hidden="true"
                    />
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </>
  );
}
