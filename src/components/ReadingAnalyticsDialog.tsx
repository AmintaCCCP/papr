import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type KeyboardEvent as ReactKeyboardEvent,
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
import {
  buildFeedSignalRankings,
  DAILY_REFRESH_INTERVAL_MIN,
} from "../lib/feedSignalStats";
import { registerOverlayEscape } from "../lib/overlay";
import { getReadingAnalyticsSignalCopy } from "../lib/readingAnalyticsI18n";
import { useUi } from "../store";
import { reportError, toast, withUndo } from "../toast";
import type { FeedHealthItem } from "../types";
import Icon from "./Icon";
import { ListSkeleton } from "./StateView";
import "./ReadingAnalyticsDialog.css";

interface Props {
  onClose: () => void;
}

type SignalWindowChoice = 7 | 30 | 90;
type WindowChoice = SignalWindowChoice | null;
type AnalyticsView = "duration" | "signal";

const DURATION_WINDOW_CHOICES: readonly WindowChoice[] = [7, 30, 90, null];
const SIGNAL_WINDOW_CHOICES: readonly SignalWindowChoice[] = [7, 30, 90];

function formatDurationCompact(totalSecs: number): string {
  const secs = Math.max(0, Math.round(totalSecs));
  if (secs < 60) return `${secs}s`;
  const totalMins = Math.floor(secs / 60);
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours === 0) return `${mins}m`;
  if (mins === 0) return `${hours}h`;
  return `${hours}h ${mins}m`;
}

function sourceTypeLabel(
  sourceType: string,
  t: (key: string) => string,
): string {
  switch (sourceType) {
    case "rss":
      return t("analytics.sourceRss");
    case "youtube":
      return t("analytics.sourceYoutube");
    case "podcast":
      return t("analytics.sourcePodcast");
    case "mastodon":
      return t("analytics.sourceMastodon");
    case "bluesky":
      return t("analytics.sourceBluesky");
    case "reddit":
      return t("analytics.sourceReddit");
    case "newsletter":
      return t("analytics.sourceNewsletter");
    case "x":
      return t("analytics.sourceX");
    case "xiaohongshu":
      return t("analytics.sourceXiaohongshu");
    case "kuaishou":
      return t("analytics.sourceKuaishou");
    case "rsshub":
      return t("analytics.sourceRsshub");
    case "html_selector":
      return t("analytics.sourceHtmlSelector");
    case "custom_script":
      return t("analytics.sourceCustomScript");
    case "local_document":
      return t("analytics.sourceLocalDocument");
    case "web_clip":
      return t("analytics.sourceWebClip");
    default:
      return sourceType;
  }
}

export default function ReadingAnalyticsDialog({ onClose }: Props) {
  const { t, i18n } = useTranslation();
  const signalCopy = getReadingAnalyticsSignalCopy(i18n.language);
  const qc = useQueryClient();
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(dialogRef);
  const backdropProps = useBackdropClose(onClose);
  const pauseId = useId();

  const [activeView, setActiveView] = useState<AnalyticsView>("duration");
  const [windowDays, setWindowDays] = useState<WindowChoice>(30);
  const [signalWindowDays, setSignalWindowDays] =
    useState<SignalWindowChoice>(30);
  const durationTabRef = useRef<HTMLButtonElement>(null);
  const signalTabRef = useRef<HTMLButtonElement>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [busyFeedIds, setBusyFeedIds] = useState<Set<number>>(() => new Set());
  const [pendingDeleteIds, setPendingDeleteIds] = useState<Set<number>>(
    () => new Set(),
  );
  const [sessionTouchedNoiseIds, setSessionTouchedNoiseIds] = useState<
    Set<number>
  >(() => new Set());
  const [feedOverrides, setFeedOverrides] = useState<
    Record<
      number,
      Partial<
        Pick<
          FeedHealthItem,
          "isPaused" | "refreshIntervalMin" | "effectiveIntervalMin"
        >
      >
    >
  >({});

  const paused = useUi((s) => s.readingAnalyticsPaused);
  const setPaused = useUi((s) => s.setReadingAnalyticsPaused);

  useEffect(() => registerOverlayEscape(onClose), [onClose]);

  const highNoiseDays = signalWindowDays;

  const analyticsQuery = useQuery({
    queryKey: ["reading-analytics", windowDays],
    queryFn: () => api.getReadingAnalytics(windowDays),
  });

  const signalQuery = useQuery({
    queryKey: ["reading-analytics-feed-signal", highNoiseDays],
    queryFn: () => api.getFeedHealthSummary({ highNoiseDays }),
    enabled: activeView === "signal",
  });

  const data = analyticsQuery.data;

  const signalRankings = useMemo(() => {
    const rawItems = signalQuery.data?.items ?? [];
    const visibleItems = rawItems
      .filter((item) => !pendingDeleteIds.has(item.id))
      .map((item) => {
        const override = feedOverrides[item.id];
        return override ? { ...item, ...override } : item;
      });
    return buildFeedSignalRankings(visibleItems, 8, sessionTouchedNoiseIds);
  }, [
    signalQuery.data?.items,
    pendingDeleteIds,
    feedOverrides,
    sessionTouchedNoiseIds,
  ]);

  const setFeedBusy = (feedId: number, busy: boolean) => {
    setBusyFeedIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(feedId);
      else next.delete(feedId);
      return next;
    });
  };

  const handleTogglePause = async (feed: FeedHealthItem) => {
    if (busyFeedIds.has(feed.id)) return;
    const nextPaused = !feed.isPaused;
    setFeedBusy(feed.id, true);
    try {
      await api.bulkSetFeedsPaused([feed.id], nextPaused);
      setSessionTouchedNoiseIds((prev) => new Set(prev).add(feed.id));
      setFeedOverrides((prev) => ({
        ...prev,
        [feed.id]: { ...prev[feed.id], isPaused: nextPaused },
      }));
      void qc.invalidateQueries({
        queryKey: ["reading-analytics-feed-signal"],
      });
      void qc.invalidateQueries({ queryKey: ["feeds"] });
      void qc.invalidateQueries({ queryKey: ["feed-health"] });
      toast.show(
        nextPaused
          ? signalCopy.pausedToast(feed.title)
          : signalCopy.resumedToast(feed.title),
      );
    } catch (err) {
      reportError(err);
    } finally {
      setFeedBusy(feed.id, false);
    }
  };

  const handleSlowToDaily = async (feed: FeedHealthItem) => {
    if (busyFeedIds.has(feed.id)) return;
    setFeedBusy(feed.id, true);
    try {
      await api.setFeedRefreshInterval(feed.id, DAILY_REFRESH_INTERVAL_MIN);
      setFeedOverrides((prev) => ({
        ...prev,
        [feed.id]: {
          ...prev[feed.id],
          refreshIntervalMin: DAILY_REFRESH_INTERVAL_MIN,
          effectiveIntervalMin: Math.max(
            feed.effectiveIntervalMin,
            DAILY_REFRESH_INTERVAL_MIN,
          ),
        },
      }));
      void qc.invalidateQueries({
        queryKey: ["reading-analytics-feed-signal"],
      });
      void qc.invalidateQueries({ queryKey: ["feeds"] });
      void qc.invalidateQueries({ queryKey: ["feed-health"] });
      toast.show(signalCopy.slowedToDailyToast(feed.title));
    } catch (err) {
      reportError(err);
    } finally {
      setFeedBusy(feed.id, false);
    }
  };

  const handleUnsubscribe = (feed: FeedHealthItem) => {
    if (busyFeedIds.has(feed.id) || pendingDeleteIds.has(feed.id)) return;
    withUndo({
      text: signalCopy.unsubscribedToast(feed.title),
      apply: () => {
        setPendingDeleteIds((prev) => new Set(prev).add(feed.id));
      },
      revert: () => {
        setPendingDeleteIds((prev) => {
          const next = new Set(prev);
          next.delete(feed.id);
          return next;
        });
      },
      commit: () => {
        setFeedBusy(feed.id, true);
        void api
          .bulkDeleteFeeds([feed.id])
          .then(() => {
            void qc.invalidateQueries({ queryKey: ["feeds"] });
            void qc.invalidateQueries({ queryKey: ["feed-health"] });
            void qc.invalidateQueries({
              queryKey: ["reading-analytics-feed-signal"],
            });
          })
          .catch((err) => {
            setPendingDeleteIds((prev) => {
              const next = new Set(prev);
              next.delete(feed.id);
              return next;
            });
            reportError(err);
          })
          .finally(() => {
            setFeedBusy(feed.id, false);
          });
      },
    });
  };

  const handleClear = async () => {
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    setClearing(true);
    try {
      await api.clearReadingSessions();
      setConfirmClear(false);
      await qc.invalidateQueries({ queryKey: ["reading-analytics"] });
      toast.show(t("analytics.clearedToast"));
    } catch (err) {
      reportError(err);
    } finally {
      setClearing(false);
    }
  };

  const maxMedia = Math.max(
    1,
    ...(data?.mediaBreakdown.map((m) => m.durationSecs) ?? [1]),
  );
  const maxSource = Math.max(
    1,
    ...(data?.topSources.map((s) => s.durationSecs) ?? [1]),
  );
  const maxHour = Math.max(
    1,
    ...(data?.hourlyBuckets.map((b) => b.durationSecs) ?? [1]),
  );

  const windowLabel = (w: WindowChoice) => {
    if (w === 7) return t("analytics.window7d");
    if (w === 30) return t("analytics.window30d");
    if (w === 90) return t("analytics.window90d");
    return t("analytics.windowAll");
  };

  const handleTabListKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
    let targetView: AnalyticsView | null = null;
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      targetView = activeView === "duration" ? "signal" : "duration";
    } else if (e.key === "Home") {
      targetView = "duration";
    } else if (e.key === "End") {
      targetView = "signal";
    }
    if (!targetView) return;
    e.preventDefault();
    setActiveView(targetView);
    if (targetView === "duration") {
      durationTabRef.current?.focus();
    } else {
      signalTabRef.current?.focus();
    }
  };

  const activeWindowChoices: readonly WindowChoice[] =
    activeView === "signal" ? SIGNAL_WINDOW_CHOICES : DURATION_WINDOW_CHOICES;
  const activeWindowValue: WindowChoice =
    activeView === "signal" ? signalWindowDays : windowDays;

  return (
    <div
      className="modal-backdrop"
      data-papr-overlay="modal"
      data-papr-overlay-id="reading-analytics"
      {...backdropProps}
    >
      <div
        ref={dialogRef}
        className="settings-window reading-analytics-window"
        role="dialog"
        aria-modal="true"
        aria-labelledby="reading-analytics-title"
      >
        <div className="settings-header">
          <h2 id="reading-analytics-title">{t("analytics.title")}</h2>
          <button
            type="button"
            className="modal-close"
            onClick={onClose}
            aria-label={t("common.close")}
          >
            <Icon name="x" size={16} />
          </button>
        </div>

        <div className="settings-content">
          <div className="reading-analytics-body">
            <div className="reading-analytics-toolbar">
              <div className="reading-analytics-toolbar-left">
                <div
                  className="reading-analytics-windows"
                  role="tablist"
                  aria-label={signalCopy.viewSwitchAria}
                  onKeyDown={handleTabListKeyDown}
                >
                  <button
                    ref={durationTabRef}
                    type="button"
                    role="tab"
                    tabIndex={activeView === "duration" ? 0 : -1}
                    aria-selected={activeView === "duration"}
                    className={`reading-analytics-window-btn${activeView === "duration" ? " is-active" : ""}`}
                    onClick={() => setActiveView("duration")}
                    title={signalCopy.viewDuration}
                  >
                    {signalCopy.viewDuration}
                  </button>
                  <button
                    ref={signalTabRef}
                    type="button"
                    role="tab"
                    tabIndex={activeView === "signal" ? 0 : -1}
                    aria-selected={activeView === "signal"}
                    className={`reading-analytics-window-btn${activeView === "signal" ? " is-active" : ""}`}
                    onClick={() => setActiveView("signal")}
                    title={signalCopy.viewSignal}
                  >
                    {signalCopy.viewSignal}
                  </button>
                </div>

                <div
                  className="reading-analytics-windows"
                  role="toolbar"
                  aria-label={t("analytics.timeRange")}
                >
                  {activeWindowChoices.map((w) => (
                    <button
                      key={w ?? "all"}
                      type="button"
                      className={`reading-analytics-window-btn${activeWindowValue === w ? " is-active" : ""}`}
                      aria-pressed={activeWindowValue === w}
                      onClick={() => {
                        setWindowDays(w);
                        if (w !== null) {
                          setSignalWindowDays(w);
                        }
                        setConfirmClear(false);
                      }}
                    >
                      {windowLabel(w)}
                    </button>
                  ))}
                </div>
              </div>

              {activeView === "duration" && (
                <div className="reading-analytics-controls">
                  <label
                    htmlFor={pauseId}
                    className="reading-analytics-pause-label"
                  >
                    <input
                      id={pauseId}
                      type="checkbox"
                      checked={paused}
                      onChange={(e) => setPaused(e.target.checked)}
                    />
                    <span>{t("analytics.pauseTracking")}</span>
                  </label>

                  {confirmClear ? (
                    <>
                      <button
                        type="button"
                        className="s-btn sm danger"
                        disabled={clearing}
                        onClick={() => void handleClear()}
                      >
                        {t("analytics.confirmClear")}
                      </button>
                      <button
                        type="button"
                        className="s-btn sm"
                        disabled={clearing}
                        onClick={() => setConfirmClear(false)}
                      >
                        {t("common.cancel")}
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="s-btn sm"
                      disabled={clearing || (data?.sessionCount ?? 0) === 0}
                      onClick={() => setConfirmClear(true)}
                    >
                      {t("analytics.clearHistory")}
                    </button>
                  )}
                </div>
              )}
            </div>

            {activeView === "signal" ? (
              signalQuery.isLoading ? (
                <ListSkeleton rows={4} />
              ) : signalQuery.isError ? (
                <div className="reading-analytics-empty" role="alert">
                  <p className="reading-analytics-empty-title">
                    {signalCopy.signalErrorTitle}
                  </p>
                  <p className="reading-analytics-empty-desc">
                    {signalCopy.signalErrorDesc}
                  </p>
                  <button
                    type="button"
                    className="s-btn sm"
                    onClick={() => void signalQuery.refetch()}
                  >
                    {signalCopy.retry}
                  </button>
                </div>
              ) : (
                <div className="reading-analytics-signal-grid">
                  <section className="reading-analytics-signal-card">
                    <div className="reading-analytics-signal-head">
                      <h3 className="reading-analytics-section-title">
                        {signalCopy.highNoiseTitle}
                      </h3>
                      <p className="reading-analytics-signal-sub">
                        {signalCopy.highNoiseSubtitle}
                      </p>
                    </div>
                    {signalRankings.highNoise.length === 0 ? (
                      <div className="reading-analytics-signal-empty">
                        {signalCopy.highNoiseEmpty}
                      </div>
                    ) : (
                      <ul className="reading-analytics-signal-list">
                        {signalRankings.highNoise.map((row) => {
                          const { feed, readRate, isAlreadyDaily } = row;
                          const pct = Math.round(readRate * 100);
                          const isBusy = busyFeedIds.has(feed.id);
                          return (
                            <li
                              key={feed.id}
                              className="reading-analytics-signal-row"
                            >
                              <div className="reading-analytics-signal-meta">
                                <div className="reading-analytics-signal-title-row">
                                  <span
                                    className="reading-analytics-signal-name"
                                    title={feed.title}
                                  >
                                    {feed.title}
                                  </span>
                                  {feed.isPaused && (
                                    <span className="reading-analytics-signal-badge">
                                      {signalCopy.pausedBadge}
                                    </span>
                                  )}
                                </div>
                                <div className="reading-analytics-signal-stats">
                                  <span>
                                    {signalCopy.recentSummary(
                                      feed.recentArticleCount,
                                      feed.recentUnreadCount,
                                      highNoiseDays,
                                    )}
                                  </span>
                                  <span className="reading-analytics-signal-rate is-noise">
                                    {signalCopy.readRateLabel(pct)}
                                  </span>
                                </div>
                              </div>
                              <div className="reading-analytics-signal-actions">
                                <button
                                  type="button"
                                  className="reading-analytics-signal-btn"
                                  disabled={isBusy}
                                  onClick={() => void handleTogglePause(feed)}
                                  title={
                                    feed.isPaused
                                      ? signalCopy.resumeFeed
                                      : signalCopy.pauseFeed
                                  }
                                  aria-label={`${feed.isPaused ? signalCopy.resumeFeed : signalCopy.pauseFeed}: ${feed.title}`}
                                >
                                  {feed.isPaused
                                    ? signalCopy.resumeFeed
                                    : signalCopy.pauseFeed}
                                </button>
                                <button
                                  type="button"
                                  className="reading-analytics-signal-btn"
                                  disabled={isBusy || isAlreadyDaily}
                                  onClick={() => void handleSlowToDaily(feed)}
                                  title={
                                    isAlreadyDaily
                                      ? signalCopy.alreadyDaily
                                      : signalCopy.slowToDaily
                                  }
                                  aria-label={`${isAlreadyDaily ? signalCopy.alreadyDaily : signalCopy.slowToDaily}: ${feed.title}`}
                                >
                                  {isAlreadyDaily
                                    ? signalCopy.alreadyDaily
                                    : signalCopy.slowToDaily}
                                </button>
                                <button
                                  type="button"
                                  className="reading-analytics-signal-btn is-danger"
                                  disabled={isBusy}
                                  onClick={() => handleUnsubscribe(feed)}
                                  title={signalCopy.unsubscribe}
                                  aria-label={`${signalCopy.unsubscribe}: ${feed.title}`}
                                >
                                  {signalCopy.unsubscribe}
                                </button>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </section>

                  <section className="reading-analytics-signal-card">
                    <div className="reading-analytics-signal-head">
                      <h3 className="reading-analytics-section-title">
                        {signalCopy.highValueTitle}
                      </h3>
                      <p className="reading-analytics-signal-sub">
                        {signalCopy.highValueSubtitle}
                      </p>
                    </div>
                    {signalRankings.highValue.length === 0 ? (
                      <div className="reading-analytics-signal-empty">
                        {signalCopy.highValueEmpty}
                      </div>
                    ) : (
                      <ul className="reading-analytics-signal-list">
                        {signalRankings.highValue.map((row) => {
                          const { feed, readRate } = row;
                          const pct = Math.round(readRate * 100);
                          return (
                            <li
                              key={feed.id}
                              className="reading-analytics-signal-row is-value"
                            >
                              <div className="reading-analytics-signal-meta">
                                <div className="reading-analytics-signal-title-row">
                                  <span
                                    className="reading-analytics-signal-name"
                                    title={feed.title}
                                  >
                                    {feed.title}
                                  </span>
                                  <span className="reading-analytics-signal-rate is-value">
                                    {pct}%
                                  </span>
                                </div>
                                <div className="reading-analytics-bar-track">
                                  <div
                                    className="reading-analytics-bar-fill is-value"
                                    style={{
                                      width: `${Math.max(6, pct)}%`,
                                    }}
                                  />
                                </div>
                                <div className="reading-analytics-signal-stats">
                                  <span>
                                    {row.rateSource === "all_time"
                                      ? signalCopy.allTimeSummary(
                                          feed.totalArticles,
                                          feed.unreadCount,
                                        )
                                      : signalCopy.recentSummary(
                                          feed.recentArticleCount,
                                          feed.recentUnreadCount,
                                          highNoiseDays,
                                        )}
                                  </span>
                                </div>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </section>
                </div>
              )
            ) : analyticsQuery.isLoading ? (
              <ListSkeleton rows={4} />
            ) : analyticsQuery.isError ? (
              <div className="reading-analytics-empty" role="alert">
                <p className="reading-analytics-empty-title">
                  {t("analytics.loadErrorTitle")}
                </p>
                <p className="reading-analytics-empty-desc">
                  {t("analytics.loadErrorDesc")}
                </p>
                <button
                  type="button"
                  className="s-btn sm"
                  onClick={() => void analyticsQuery.refetch()}
                >
                  {t("analytics.retry")}
                </button>
              </div>
            ) : !data || data.totalDurationSecs === 0 ? (
              <div className="reading-analytics-empty">
                <p className="reading-analytics-empty-title">
                  {t("analytics.emptyTitle")}
                </p>
                <p className="reading-analytics-empty-desc">
                  {paused
                    ? t("analytics.emptyPausedDesc")
                    : t("analytics.emptyDesc")}
                </p>
              </div>
            ) : (
              <>
                <div className="reading-analytics-summary">
                  <div className="reading-analytics-metric">
                    <span className="reading-analytics-metric-label">
                      {t("analytics.totalTime")}
                    </span>
                    <span className="reading-analytics-metric-value">
                      {formatDurationCompact(data.totalDurationSecs)}
                    </span>
                    <span className="reading-analytics-metric-sub">
                      {t("analytics.sessionsCount", {
                        count: data.sessionCount,
                      })}
                    </span>
                  </div>

                  <div className="reading-analytics-metric">
                    <span className="reading-analytics-metric-label">
                      {t("analytics.completed")}
                    </span>
                    <span className="reading-analytics-metric-value">
                      {data.completedCount}
                    </span>
                    <span className="reading-analytics-metric-sub">
                      {t("analytics.completedHint")}
                    </span>
                  </div>

                  <div className="reading-analytics-metric">
                    <span className="reading-analytics-metric-label">
                      {t("analytics.readingTime")}
                    </span>
                    <span className="reading-analytics-metric-value">
                      {formatDurationCompact(data.readingDurationSecs)}
                    </span>
                    <span className="reading-analytics-metric-sub">
                      {t("analytics.audioTtsSummary", {
                        audio: formatDurationCompact(data.audioDurationSecs),
                        tts: formatDurationCompact(data.ttsDurationSecs),
                      })}
                    </span>
                  </div>
                </div>

                {data.mediaBreakdown.length > 0 && (
                  <section className="reading-analytics-section">
                    <h3 className="reading-analytics-section-title">
                      {t("analytics.mediaBreakdown")}
                    </h3>
                    <div className="reading-analytics-bars">
                      {data.mediaBreakdown.map((item) => (
                        <div
                          key={item.sourceType}
                          className="reading-analytics-bar-row"
                        >
                          <span className="reading-analytics-bar-name">
                            {sourceTypeLabel(item.sourceType, t)}
                          </span>
                          <div className="reading-analytics-bar-track">
                            <div
                              className="reading-analytics-bar-fill"
                              style={{
                                width: `${Math.max(4, Math.round((item.durationSecs / maxMedia) * 100))}%`,
                              }}
                            />
                          </div>
                          <span className="reading-analytics-bar-value">
                            {formatDurationCompact(item.durationSecs)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </section>
                )}

                {data.topSources.length > 0 && (
                  <section className="reading-analytics-section">
                    <h3 className="reading-analytics-section-title">
                      {t("analytics.topSources")}
                    </h3>
                    <div className="reading-analytics-bars">
                      {data.topSources.map((src) => {
                        const displaySourceTitle =
                          src.sourceType === "local_document" &&
                          src.feedTitle === "Local Library"
                            ? t("analytics.sourceLocalDocument")
                            : src.sourceType === "web_clip" &&
                                src.feedTitle === "Saved Web Pages"
                              ? t("analytics.sourceWebClip")
                              : src.feedTitle;
                        return (
                          <div
                            key={src.feedId}
                            className="reading-analytics-bar-row"
                          >
                            <span
                              className="reading-analytics-bar-name"
                              title={displaySourceTitle}
                            >
                              {displaySourceTitle}
                            </span>
                            <div className="reading-analytics-bar-track">
                              <div
                                className="reading-analytics-bar-fill"
                                style={{
                                  width: `${Math.max(4, Math.round((src.durationSecs / maxSource) * 100))}%`,
                                }}
                              />
                            </div>
                            <span className="reading-analytics-bar-value">
                              {formatDurationCompact(src.durationSecs)}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                )}

                <section className="reading-analytics-section">
                  <h3 className="reading-analytics-section-title">
                    {t("analytics.hourlyClock")}
                  </h3>
                  <div
                    className="reading-analytics-clock"
                    role="img"
                    aria-label={t("analytics.hourlyClock")}
                  >
                    {data.hourlyBuckets.map((bucket) => {
                      const pct =
                        bucket.durationSecs > 0
                          ? Math.max(
                              8,
                              Math.round((bucket.durationSecs / maxHour) * 100),
                            )
                          : 3;
                      return (
                        <div
                          key={bucket.hour}
                          className="reading-analytics-clock-col"
                          title={`${String(bucket.hour).padStart(2, "0")}:00 — ${formatDurationCompact(bucket.durationSecs)}`}
                        >
                          <div
                            className={`reading-analytics-clock-bar${bucket.durationSecs === 0 ? " is-empty" : ""}`}
                            style={{ height: `${pct}%` }}
                          />
                          <span className="reading-analytics-clock-hour">
                            {bucket.hour % 6 === 0
                              ? String(bucket.hour).padStart(2, "0")
                              : ""}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </section>
              </>
            )}

            <p className="reading-analytics-privacy-note">
              {t("analytics.localOnlyNote")}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
