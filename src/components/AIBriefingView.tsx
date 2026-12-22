import { useQuery, useQueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { errorCode, errorText } from "../lib/errors";
import { renderMarkdown } from "../lib/markdown";
import { registerOverlayEscape } from "../lib/overlay";
import { isMac } from "../lib/platform";
import {
  dispatchOpenSettings,
  requestSettingsScrollTarget,
} from "../lib/settingsNav";
import {
  applyTtsHighlight,
  clearTtsHighlight,
  type DomSentence,
  extractSentencesFromElement,
  findSentenceAtPoint,
} from "../lib/tts";
import { usePlayer } from "../player";
import { useUi } from "../store";
import { reportError, toast, useToasts, withUndo } from "../toast";
import type { AiBriefing, BriefingRun } from "../types";
import BriefingSchedulesPanel, {
  computeNextRunLabel,
} from "./BriefingSchedulesPanel";
import Icon from "./Icon";
import { ListSkeleton, StateView } from "./StateView";

const DAY_OPTIONS = [1, 3, 7] as const;

const UI_LANG_TO_BCP47: Record<string, string> = {
  zh: "zh-CN",
  ja: "ja-JP",
  en: "en-US",
};

/** Infer a BCP-47 language hint for Web Speech from the spoken briefing text,
 *  falling back to the active UI locale when the script is ambiguous. */
export function detectBriefingLang(text: string, uiLang: string): string {
  const sample = text.slice(0, 1200);
  if (/[\u3040-\u30ff]/.test(sample)) return "ja-JP";
  const cjkCount = (sample.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latinCount = (sample.match(/[A-Za-z]/g) ?? []).length;
  if (cjkCount >= 8 && cjkCount * 2 >= latinCount) return "zh-CN";
  if (latinCount >= 12) return "en-US";
  const short = uiLang.split("-")[0]?.toLowerCase() ?? "en";
  return UI_LANG_TO_BCP47[short] ?? "en-US";
}

const TTS_SETTINGS_ERROR_CODES = new Set([
  "ttsNoOsEngine",
  "ttsCloudFailed",
  "ttsCloudKeyMissing",
]);

function handleBriefingLinkClick(e: React.MouseEvent) {
  const link = (e.target as HTMLElement).closest("a");
  if (!link) return;
  const href = link.getAttribute("href");
  if (!href) return;
  e.preventDefault();
  const hlMatch = /^papr:\/\/highlight\/(\d+)\/(\d+)$/i.exec(href);
  if (hlMatch) {
    useUi.getState().openHighlight(Number(hlMatch[1]), Number(hlMatch[2]));
    return;
  }
  const m = /^papr:\/\/article\/(\d+)$/i.exec(href);
  if (m) {
    useUi.getState().openArticle(Number(m[1]));
    return;
  }
  if (/^(https?:|mailto:)/i.test(link.href)) {
    openUrl(link.href).catch(() => {});
  }
}

export default function AIBriefingView() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const askAiAboutBriefing = useUi((s) => s.askAiAboutBriefing);
  const selectedBriefingId = useUi((s) => s.selectedBriefingId);
  const playerTrack = usePlayer((s) => s.track);
  const playerPlaying = usePlayer((s) => s.playing);
  const playerSentenceIndex = usePlayer((s) => s.sentenceIndex);
  const playerAutoScroll = usePlayer((s) => s.autoScroll);
  const playTrack = usePlayer((s) => s.play);
  const togglePlayer = usePlayer((s) => s.toggle);
  const jumpToSentence = usePlayer((s) => s.jumpToSentence);

  const folders = useQuery({ queryKey: ["folders"], queryFn: api.listFolders });
  const feeds = useQuery({ queryKey: ["feeds"], queryFn: api.listFeeds });
  const briefings = useQuery({
    queryKey: ["ai-briefings"],
    queryFn: api.aiListBriefings,
  });
  const schedules = useQuery({
    queryKey: ["briefing-schedules"],
    queryFn: api.briefingListSchedules,
  });
  const runs = useQuery({
    queryKey: ["briefing-runs"],
    queryFn: () => api.briefingListRuns(null, 40),
  });
  const gaps = useQuery({
    queryKey: ["briefing-gaps"],
    queryFn: api.briefingListGaps,
  });
  const resurfaceSetting = useQuery({
    queryKey: ["setting", "briefing_resurface_highlights"],
    queryFn: () => api.getSetting("briefing_resurface_highlights"),
  });
  const resurfaceEnabled =
    resurfaceSetting.data !== "false" && resurfaceSetting.data !== "0";

  const toggleResurface = () => {
    const next = !resurfaceEnabled;
    const val = next ? "true" : "false";
    qc.setQueryData(["setting", "briefing_resurface_highlights"], val);
    api
      .setSetting("briefing_resurface_highlights", val)
      .then(() =>
        qc.invalidateQueries({
          queryKey: ["setting", "briefing_resurface_highlights"],
        }),
      )
      .catch((e) => {
        reportError(e);
        void qc.invalidateQueries({
          queryKey: ["setting", "briefing_resurface_highlights"],
        });
      });
  };

  const [days, setDays] = useState<number>(1);
  const [scopeKey, setScopeKey] = useState<string>("all");
  const [selectedId, setSelectedId] = useState<number | null>(
    selectedBriefingId,
  );
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const [backfilling, setBackfilling] = useState(false);
  const [retryingKey, setRetryingKey] = useState<string | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [streamText, setStreamText] = useState("");
  const [exportingBriefingId, setExportingBriefingId] = useState<number | null>(
    null,
  );
  const [exportProgress, setExportProgress] = useState<{
    briefingId: number;
    current: number;
    total: number;
  } | null>(null);
  const [pendingDeleteIds, setPendingDeleteIds] = useState<Set<number>>(
    () => new Set(),
  );
  const pendingDeleteRef = useRef<Set<number>>(new Set());
  const runIdRef = useRef<string | null>(null);
  const pendingDeltaRef = useRef("");
  const rafIdRef = useRef<number | null>(null);
  const proseRef = useRef<HTMLDivElement>(null);
  const ttsSpansRef = useRef<DomSentence[]>([]);

  useEffect(() => {
    if (selectedBriefingId != null) {
      setSelectedId(selectedBriefingId);
    }
  }, [selectedBriefingId]);

  useEffect(() => {
    if (!schedulesOpen) return;
    return registerOverlayEscape(() => setSchedulesOpen(false));
  }, [schedulesOpen]);

  const selectBriefing = useCallback((id: number) => {
    setSelectedId(id);
    useUi.getState().openBriefing(id);
  }, []);

  const cancelPendingDelta = () => {
    if (rafIdRef.current !== null) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    pendingDeltaRef.current = "";
  };

  const list = briefings.data ?? [];
  const activeBriefing: AiBriefing | null = useMemo(() => {
    if (selectedId != null) {
      return list.find((b) => b.id === selectedId) ?? list[0] ?? null;
    }
    return list[0] ?? null;
  }, [list, selectedId]);

  const scheduleList = schedules.data ?? [];
  const enabledSchedules = useMemo(
    () => scheduleList.filter((s) => s.enabled),
    [scheduleList],
  );
  const nextRunSummary = useMemo(() => {
    const first = enabledSchedules[0];
    return first ? computeNextRunLabel(first, t) : null;
  }, [enabledSchedules, t]);

  const failedRuns = useMemo(
    () => (runs.data ?? []).filter((r) => r.status === "failed"),
    [runs.data],
  );
  const runByBriefingId = useMemo(() => {
    const map = new Map<number, BriefingRun>();
    for (const r of runs.data ?? []) {
      if (r.briefingId != null) {
        map.set(r.briefingId, r);
      }
    }
    return map;
  }, [runs.data]);
  const activeRun = activeBriefing
    ? (runByBriefingId.get(activeBriefing.id) ?? null)
    : null;
  const gapList = gaps.data ?? [];

  // Auto-refresh briefing history, schedules, runs, and gaps when background
  // scheduler or backfill completes or updates delivery logs.
  useEffect(() => {
    let disposed = false;
    const unlisteners: Array<() => void> = [];
    const register = (p: Promise<() => void>) => {
      void p
        .then((fn) => {
          if (disposed) fn();
          else unlisteners.push(fn);
        })
        .catch(() => {});
    };
    register(
      listen<{ briefingId?: number | null }>("briefings-updated", (ev) => {
        if (disposed) return;
        void qc.invalidateQueries({ queryKey: ["ai-briefings"] });
        void qc.invalidateQueries({ queryKey: ["briefing-schedules"] });
        void qc.invalidateQueries({ queryKey: ["briefing-runs"] });
        void qc.invalidateQueries({ queryKey: ["briefing-gaps"] });
        if (ev.payload?.briefingId && !streaming) {
          setSelectedId(ev.payload.briefingId);
        }
      }),
    );
    register(
      listen<{ briefingId?: number | null }>("open-briefing", (ev) => {
        if (disposed) return;
        if (ev.payload?.briefingId) {
          selectBriefing(ev.payload.briefingId);
        }
      }),
    );
    register(
      listen<{
        briefingId: number;
        currentSection: number;
        totalSections: number;
      }>("briefing-audio-progress", (ev) => {
        if (disposed || !ev.payload) return;
        setExportProgress({
          briefingId: ev.payload.briefingId,
          current: ev.payload.currentSection,
          total: ev.payload.totalSections,
        });
      }),
    );
    return () => {
      disposed = true;
      for (const fn of unlisteners) fn();
    };
  }, [qc, streaming, selectBriefing]);

  const runBackfill = async () => {
    if (backfilling) return;
    setBackfilling(true);
    try {
      const created = await api.briefingBackfillGaps(null);
      await qc.invalidateQueries({ queryKey: ["ai-briefings"] });
      await qc.invalidateQueries({ queryKey: ["briefing-runs"] });
      await qc.invalidateQueries({ queryKey: ["briefing-gaps"] });
      toast.show(t("briefing.backfill.done", { count: created.length }));
    } catch (e) {
      reportError(e);
    } finally {
      setBackfilling(false);
    }
  };

  const retryFailedRun = async (run: BriefingRun) => {
    const key = `${run.scheduleId}:${run.scheduledDate}`;
    if (retryingKey === key) return;
    setRetryingKey(key);
    try {
      const updated = await api.briefingRetryRun(
        run.scheduleId,
        run.scheduledDate,
      );
      await qc.invalidateQueries({ queryKey: ["ai-briefings"] });
      await qc.invalidateQueries({ queryKey: ["briefing-runs"] });
      await qc.invalidateQueries({ queryKey: ["briefing-schedules"] });
      if (updated.briefingId != null) {
        setSelectedId(updated.briefingId);
      }
    } catch (e) {
      reportError(e);
    } finally {
      setRetryingKey(null);
    }
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: unmount-only cleanup
  useEffect(() => {
    return () => {
      cancelPendingDelta();
      if (runIdRef.current) {
        api.aiChatAbort(runIdRef.current).catch(() => {});
        runIdRef.current = null;
      }
    };
  }, []);

  const resolveScope = (): {
    folderId: number | null;
    feedId: number | null;
    unreadOnly: boolean;
    starredOnly: boolean;
    label: string;
  } => {
    if (scopeKey === "unread") {
      return {
        folderId: null,
        feedId: null,
        unreadOnly: true,
        starredOnly: false,
        label: t("smart.unread"),
      };
    }
    if (scopeKey === "starred") {
      return {
        folderId: null,
        feedId: null,
        unreadOnly: false,
        starredOnly: true,
        label: t("smart.starred"),
      };
    }
    if (scopeKey.startsWith("folder:")) {
      const fid = Number(scopeKey.slice(7));
      const f = (folders.data ?? []).find((x) => x.id === fid);
      return {
        folderId: fid,
        feedId: null,
        unreadOnly: false,
        starredOnly: false,
        label: f?.name ?? t("smart.all"),
      };
    }
    if (scopeKey.startsWith("feed:")) {
      const fid = Number(scopeKey.slice(5));
      const f = (feeds.data ?? []).find((x) => x.id === fid);
      return {
        folderId: null,
        feedId: fid,
        unreadOnly: false,
        starredOnly: false,
        label: f?.title ?? t("smart.all"),
      };
    }
    return {
      folderId: null,
      feedId: null,
      unreadOnly: false,
      starredOnly: false,
      label: t("smart.all"),
    };
  };

  const generate = async () => {
    if (streaming) return;
    cancelPendingDelta();
    const scope = resolveScope();
    const runId = `briefing-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    runIdRef.current = runId;
    setStreaming(true);
    setStreamText("");
    let sawError = false;

    const flushDelta = () => {
      // A stale run must not touch the shared frame id or buffer: they belong
      // to the current run now. cancelPendingDelta() already cleared this run.
      if (runIdRef.current !== runId) return;
      if (rafIdRef.current !== null) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      const chunk = pendingDeltaRef.current;
      if (!chunk) return;
      pendingDeltaRef.current = "";
      setStreamText((prev) => prev + chunk);
    };

    const scheduleDeltaFlush = () => {
      if (rafIdRef.current !== null) return;
      rafIdRef.current = window.requestAnimationFrame(() => {
        if (runIdRef.current !== runId) return;
        rafIdRef.current = null;
        const chunk = pendingDeltaRef.current;
        if (!chunk) return;
        pendingDeltaRef.current = "";
        setStreamText((prev) => prev + chunk);
      });
    };

    try {
      const saved = await api.aiGenerateBriefing(
        {
          runId,
          days,
          folderId: scope.folderId,
          feedId: scope.feedId,
          unreadOnly: scope.unreadOnly,
          starredOnly: scope.starredOnly,
          scopeLabel: scope.label,
        },
        (ev) => {
          if (runIdRef.current !== runId) return;
          if (ev.type === "delta") {
            if (!ev.data) return;
            pendingDeltaRef.current += ev.data;
            scheduleDeltaFlush();
          } else if (ev.type === "done") {
            flushDelta();
          } else if (ev.type === "error") {
            flushDelta();
            sawError = true;
            toast.error(ev.data);
          }
        },
        // A "Allow Once" from the budget banner bypasses the cap for this run.
        useUi.getState().takeBudgetBypass(),
      );
      if (runIdRef.current !== runId) return;
      flushDelta();
      if (saved) {
        await qc.invalidateQueries({ queryKey: ["ai-briefings"] });
        if (runIdRef.current === runId) {
          setSelectedId(saved.id);
        }
      }
    } catch (e) {
      if (runIdRef.current === runId) {
        flushDelta();
        if (!sawError) reportError(e);
      }
    } finally {
      if (runIdRef.current === runId) {
        flushDelta();
        runIdRef.current = null;
        setStreaming(false);
      }
    }
  };

  const stop = () => {
    if (runIdRef.current) {
      api.aiChatAbort(runIdRef.current).catch(() => {});
    }
  };

  const remove = (id: number) => {
    if (pendingDeleteRef.current.has(id)) return;
    pendingDeleteRef.current.add(id);
    setPendingDeleteIds(new Set(pendingDeleteRef.current));

    const prev = qc.getQueryData<AiBriefing[]>(["ai-briefings"]);
    const prevSelected = selectedId;
    const clearPending = () => {
      pendingDeleteRef.current.delete(id);
      setPendingDeleteIds(new Set(pendingDeleteRef.current));
    };

    withUndo({
      text: t("briefing.deletedToast"),
      apply: () => {
        qc.setQueryData<AiBriefing[]>(["ai-briefings"], (old) =>
          old?.filter((b) => b.id !== id),
        );
        setSelectedId((cur) => (cur === id ? null : cur));
        const player = usePlayer.getState();
        if (player.track?.kind === "tts" && player.track.briefingId === id) {
          player.close();
        }
      },
      revert: () => {
        if (prev) qc.setQueryData(["ai-briefings"], prev);
        if (prevSelected === id) setSelectedId(id);
        clearPending();
      },
      commit: () => {
        api
          .aiDeleteBriefing(id)
          .then(() => qc.invalidateQueries({ queryKey: ["ai-briefings"] }))
          .catch((e) => {
            if (prev) qc.setQueryData(["ai-briefings"], prev);
            reportError(e);
          })
          .finally(clearPending);
      },
    });
  };

  const displayMarkdown = streaming
    ? streamText
    : (activeBriefing?.content ?? "");
  const renderedHtml = useMemo(
    () => (displayMarkdown ? renderMarkdown(displayMarkdown) : ""),
    [displayMarkdown],
  );

  const briefingBodyVersion = activeBriefing
    ? `briefing:${activeBriefing.id}:${activeBriefing.content.length}`
    : "";
  const isTtsForBriefing = Boolean(
    !streaming &&
      activeBriefing &&
      playerTrack?.kind === "tts" &&
      playerTrack.briefingId === activeBriefing.id &&
      playerTrack.bodyVersion === briefingBodyVersion,
  );

  // Rebuild cached sentence spans whenever the rendered briefing HTML changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: renderedHtml triggers re-extraction when briefing content changes
  useEffect(() => {
    ttsSpansRef.current = [];
  }, [renderedHtml]);

  // Highlight active TTS sentence in `.briefing-prose` using CSS Custom Highlight API.
  useEffect(() => {
    const root = proseRef.current;
    if (!isTtsForBriefing || !root) {
      clearTtsHighlight();
      return;
    }
    if (ttsSpansRef.current.length === 0) {
      ttsSpansRef.current = extractSentencesFromElement(root);
    }
    const span = ttsSpansRef.current[playerSentenceIndex];
    if (!span) {
      clearTtsHighlight();
      return;
    }
    const range = span.toRange();
    applyTtsHighlight(range);
    if (playerAutoScroll) {
      const el = span.startNode.parentElement;
      if (el && typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    }
    return () => {
      clearTtsHighlight();
    };
  }, [isTtsForBriefing, playerSentenceIndex, playerAutoScroll]);

  const handleListen = () => {
    if (!activeBriefing || streaming) return;
    if (isTtsForBriefing) {
      togglePlayer();
      return;
    }
    const root = proseRef.current;
    if (!root) return;
    const langHint = detectBriefingLang(
      `${activeBriefing.title} ${activeBriefing.content}`,
      i18n.language,
    );
    const spans = extractSentencesFromElement(root, langHint);
    ttsSpansRef.current = spans;
    if (spans.length === 0) {
      toast.show(t("briefing.noSpeakableText"));
      return;
    }
    playTrack({
      kind: "tts",
      briefingId: activeBriefing.id,
      title: activeBriefing.title,
      feedTitle: t("briefing.title"),
      sentences: spans.map((s) => s.text),
      lang: langHint,
      bodyVersion: briefingBodyVersion,
    });
  };

  const isExportingActive =
    activeBriefing != null && exportingBriefingId === activeBriefing.id;
  const activeExportProgress =
    isExportingActive && exportProgress?.briefingId === activeBriefing.id
      ? exportProgress
      : null;

  const handleExportAudio = async () => {
    if (
      !activeBriefing ||
      streaming ||
      exportingBriefingId === activeBriefing.id
    )
      return;
    const targetId = activeBriefing.id;
    setExportingBriefingId(targetId);
    setExportProgress(null);
    try {
      const savedPath = await api.exportBriefingAudio(targetId);
      if (savedPath) {
        useToasts.getState().push({
          text: t("briefing.exportAudioSuccess"),
          tone: "default",
          priority: "high",
          duration: 6000,
          action: {
            label: t("briefing.revealAudioFile"),
            run: () => {
              void revealItemInDir(savedPath).catch(reportError);
            },
          },
        });
      }
    } catch (e) {
      const code = errorCode(e);
      if (code && TTS_SETTINGS_ERROR_CODES.has(code)) {
        useToasts.getState().push({
          text: errorText(e),
          tone: "error",
          priority: "high",
          duration: 8000,
          action: {
            label: t("briefing.openTtsSettings"),
            run: () => {
              requestSettingsScrollTarget("briefing-tts-section");
              dispatchOpenSettings("ai");
            },
          },
        });
      } else {
        reportError(e);
      }
    } finally {
      setExportingBriefingId((cur) => (cur === targetId ? null : cur));
      setExportProgress((cur) => (cur?.briefingId === targetId ? null : cur));
    }
  };

  const handleProseClick = (e: React.MouseEvent) => {
    handleBriefingLinkClick(e);
    if (e.defaultPrevented || !isTtsForBriefing || !proseRef.current) return;
    const spans =
      ttsSpansRef.current.length > 0
        ? ttsSpansRef.current
        : extractSentencesFromElement(proseRef.current);
    ttsSpansRef.current = spans;
    const hit = findSentenceAtPoint(
      spans,
      e.clientX,
      e.clientY,
      e.target as Node,
    );
    if (hit) {
      jumpToSentence(hit.index);
    }
  };

  return (
    <main
      className="briefing-view"
      id="main-content"
      tabIndex={-1}
      aria-label={t("briefing.title")}
    >
      <div
        className="briefing-header"
        {...(isMac && { "data-tauri-drag-region": true })}
      >
        <div className="briefing-title-group">
          <span className="accent-ico">
            <Icon name="sparkle" size={16} />
          </span>
          <span className="briefing-title-text">{t("briefing.title")}</span>
        </div>

        <div className="briefing-controls">
          {/* biome-ignore lint/a11y/useSemanticElements: pre-existing accessibility pattern preserved during Biome adoption */}
          <div
            className="briefing-days"
            role="group"
            aria-label={t("briefing.timeRange")}
          >
            {DAY_OPTIONS.map((d) => (
              <button
                key={d}
                type="button"
                className={`briefing-pill ${days === d ? "active" : ""}`}
                onClick={() => setDays(d)}
                disabled={streaming}
              >
                {t(`briefing.days${d}`)}
              </button>
            ))}
          </div>

          <select
            className="s-select briefing-scope"
            value={scopeKey}
            disabled={streaming}
            aria-label={t("briefing.scope")}
            onChange={(e) => setScopeKey(e.target.value)}
          >
            <option value="all">{t("smart.all")}</option>
            <option value="unread">{t("smart.unread")}</option>
            <option value="starred">{t("smart.starred")}</option>
            {(folders.data ?? []).map((f) => (
              <option key={`folder-${f.id}`} value={`folder:${f.id}`}>
                {f.name}
              </option>
            ))}
            {(feeds.data ?? []).map((f) => (
              <option key={`feed-${f.id}`} value={`feed:${f.id}`}>
                {f.title}
              </option>
            ))}
          </select>

          <button
            type="button"
            className={`s-btn ${resurfaceEnabled ? "active" : ""}`}
            aria-pressed={resurfaceEnabled}
            disabled={streaming}
            title={t("briefing.resurfaceHint")}
            onClick={toggleResurface}
          >
            <Icon name="highlighter" size={13} />
            {t("briefing.resurfaceToggle")}
          </button>

          <button
            type="button"
            className={`s-btn ${schedulesOpen ? "active" : ""}`}
            aria-expanded={schedulesOpen}
            title={nextRunSummary ?? t("briefing.schedule.title")}
            onClick={() => setSchedulesOpen((v) => !v)}
          >
            <Icon name="clock" size={13} />
            {t("briefing.schedule.button")}
            {enabledSchedules.length > 0 && (
              <span className="briefing-count-badge">
                {enabledSchedules.length}
              </span>
            )}
          </button>

          {streaming ? (
            <button type="button" className="s-btn" onClick={stop}>
              <Icon name="x" size={13} />
              {t("ai.stop")}
            </button>
          ) : (
            <button type="button" className="s-btn primary" onClick={generate}>
              <Icon name="sparkle" size={13} />
              {t("briefing.generate")}
            </button>
          )}
        </div>
      </div>

      {schedulesOpen && (
        <div className="briefing-schedules-drawer" data-papr-overlay="popover">
          <BriefingSchedulesPanel
            defaultDays={days}
            defaultScopeKey={scopeKey}
            onClose={() => setSchedulesOpen(false)}
          />
        </div>
      )}

      {gapList.length > 0 && (
        <div className="briefing-gap-banner" role="status">
          <div className="briefing-gap-text">
            <Icon name="clock" size={14} />
            <span>
              {t("briefing.backfill.banner", { count: gapList.length })}
            </span>
          </div>
          <button
            type="button"
            className="s-btn primary"
            disabled={backfilling}
            onClick={runBackfill}
          >
            {backfilling
              ? t("briefing.backfill.running")
              : t("briefing.backfill.action")}
          </button>
        </div>
      )}

      <div className="briefing-body">
        <aside className="briefing-history" aria-label={t("briefing.history")}>
          <div className="briefing-history-head">{t("briefing.history")}</div>
          {briefings.isLoading ? (
            <ListSkeleton rows={5} variant="compact" />
          ) : briefings.isError ? (
            <StateView
              variant="error"
              compact
              icon="alert"
              title={t("briefing.historyLoadError")}
              action={{
                label: t("common.retry"),
                onClick: () => void briefings.refetch(),
                disabled: briefings.isFetching,
              }}
            />
          ) : list.length === 0 && failedRuns.length === 0 ? (
            <div className="briefing-history-empty">
              {t("briefing.noHistory")}
            </div>
          ) : (
            <div className="briefing-history-list">
              {failedRuns.map((run) => {
                const key = `${run.scheduleId}:${run.scheduledDate}`;
                return (
                  <div
                    key={`failed-${run.id}`}
                    className="briefing-history-item briefing-history-failed"
                  >
                    <div className="briefing-failed-info">
                      <span className="briefing-history-title">
                        {run.scheduleName || t("briefing.title")}
                      </span>
                      <span className="briefing-history-meta">
                        <span>{run.scheduledDate}</span>
                        <span>·</span>
                        <span className="briefing-failed-label">
                          {t("briefing.schedule.statusError")}
                        </span>
                      </span>
                      {run.errorMessage && (
                        <span
                          className="briefing-failed-reason"
                          title={run.errorMessage}
                        >
                          {run.errorMessage}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      className="s-btn briefing-retry-btn"
                      disabled={retryingKey === key}
                      onClick={() => retryFailedRun(run)}
                    >
                      {t("common.retry")}
                    </button>
                  </div>
                );
              })}
              {list.map((b) => {
                const isSel = !streaming && activeBriefing?.id === b.id;
                return (
                  <div
                    key={b.id}
                    className={`briefing-history-item ${isSel ? "active" : ""}`}
                  >
                    <button
                      type="button"
                      className="briefing-history-select"
                      onClick={() => selectBriefing(b.id)}
                    >
                      <span className="briefing-history-title">{b.title}</span>
                      <span className="briefing-history-meta">
                        <span>{b.createdAt.slice(0, 16)}</span>
                        <span>·</span>
                        <span>
                          {t("briefing.articleCount", {
                            count: b.articleCount,
                          })}
                        </span>
                        {b.scheduledDate && (
                          <>
                            <span>·</span>
                            <span>{t("briefing.schedule.autoTag")}</span>
                          </>
                        )}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="briefing-history-del icon-btn-sm"
                      title={t("common.delete")}
                      aria-label={t("common.delete")}
                      disabled={pendingDeleteIds.has(b.id)}
                      onClick={() => remove(b.id)}
                    >
                      <Icon name="trash" size={12} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </aside>

        <div className="briefing-content-scroll">
          {!streaming && briefings.isLoading ? (
            <>
              <h1 className="sr-only">{t("briefing.title")}</h1>
              <ListSkeleton variant="article" />
            </>
          ) : !streaming && briefings.isError ? (
            <StateView
              variant="error"
              framed
              icon="alert"
              title={t("briefing.loadError")}
              titleAs="h1"
              description={t("briefing.loadErrorDesc")}
              action={{
                label: t("common.retry"),
                icon: "refresh",
                primary: true,
                onClick: () => void briefings.refetch(),
                disabled: briefings.isFetching,
              }}
              secondaryAction={{
                label: t("briefing.generateNew"),
                onClick: generate,
              }}
            />
          ) : !displayMarkdown && !streaming ? (
            <StateView
              variant="empty"
              icon="sparkle"
              title={t("briefing.emptyTitle")}
              titleAs="h1"
              description={t("briefing.emptyDesc")}
              action={{
                label: t("briefing.generateNow"),
                icon: "sparkle",
                primary: true,
                onClick: generate,
              }}
              style={{ marginTop: 48 }}
            />
          ) : (
            <article className="article reader-content briefing-article">
              {!streaming && activeBriefing ? (
                <div className="briefing-article-head">
                  <div>
                    <h1 className="article-title">{activeBriefing.title}</h1>
                    <div className="article-meta">
                      <span>{activeBriefing.createdAt.slice(0, 16)}</span>
                      <span>·</span>
                      <span>
                        {t("briefing.articleCount", {
                          count: activeBriefing.articleCount,
                        })}
                      </span>
                    </div>
                    {activeRun && activeRun.deliveryLogs.length > 0 && (
                      <div className="briefing-delivery-logs">
                        {activeRun.deliveryLogs.map((log) => (
                          <span
                            key={`${log.channel}-${log.targetId}-${log.deliveredAt}`}
                            className={`briefing-status-pill ${log.status === "ok" ? "ok" : "error"}`}
                            title={log.error ?? log.deliveredAt}
                          >
                            {log.channel === "email"
                              ? t("briefing.delivery.emailBadge")
                              : log.targetLabel}
                            :{" "}
                            {log.status === "ok"
                              ? t("briefing.delivery.ok")
                              : log.error || t("briefing.delivery.failed")}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="briefing-article-actions">
                    <button
                      type="button"
                      className={`s-btn${isTtsForBriefing && playerPlaying ? " primary" : ""}`}
                      onClick={handleListen}
                      disabled={!renderedHtml}
                    >
                      <Icon
                        name={
                          isTtsForBriefing && playerPlaying ? "pause" : "volume"
                        }
                        size={13}
                      />
                      {isTtsForBriefing && playerPlaying
                        ? t("briefing.pauseListening")
                        : t("briefing.listen")}
                    </button>
                    <button
                      type="button"
                      className="s-btn"
                      onClick={handleExportAudio}
                      disabled={!renderedHtml || isExportingActive}
                    >
                      <Icon name="download" size={13} />
                      {isExportingActive
                        ? activeExportProgress
                          ? t("briefing.exportingAudioProgress", {
                              current: activeExportProgress.current,
                              total: activeExportProgress.total,
                            })
                          : t("briefing.exportingAudio")
                        : t("briefing.exportAudio")}
                    </button>
                    <button
                      type="button"
                      className="s-btn"
                      onClick={() => askAiAboutBriefing(activeBriefing)}
                    >
                      <Icon name="chat" size={13} />
                      {t("briefing.askFollowUp")}
                    </button>
                  </div>
                </div>
              ) : (
                <h1 className="sr-only">{t("briefing.title")}</h1>
              )}
              {streaming && !streamText && (
                <div className="ai-loading" style={{ padding: "24px 0" }}>
                  <span className="ai-dot" />
                  <span className="ai-dot" />
                  <span className="ai-dot" />
                </div>
              )}
              {renderedHtml && (
                // biome-ignore lint/a11y/noStaticElementInteractions: pre-existing accessibility pattern preserved during Biome adoption
                // biome-ignore lint/a11y/useKeyWithClickEvents: pre-existing accessibility pattern preserved during Biome adoption
                <div
                  ref={proseRef}
                  className="ai-prose briefing-prose"
                  onClick={handleProseClick}
                  // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized HTML content rendered intentionally
                  dangerouslySetInnerHTML={{ __html: renderedHtml }}
                />
              )}
            </article>
          )}
        </div>
      </div>
    </main>
  );
}
