import { useQuery, useQueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useArticleActions } from "../hooks/articleActions";
import { useStreamDeltaBatcher } from "../hooks/useStreamDeltaBatcher";
import {
  BRIEFING_HISTORY_FILTERS,
  type BriefingHistoryFilter,
  buildBriefingExportFilename,
  buildBriefingExportMarkdown,
  extractBriefingArticleIds,
  filterBriefings,
  getBriefingActionsCopy,
} from "../lib/briefingActions";
import {
  type BriefingEngineConfig,
  type BriefingProfileId,
  defaultBriefingEngineConfig,
  normalizeProfileId,
  sanitizeFocusInstruction,
} from "../lib/briefingProfiles";
import { getBriefingProfilesCopy } from "../lib/briefingProfilesI18n";
import {
  BRIEFING_DAY_OPTIONS,
  resolveBriefingScope,
} from "../lib/briefingScope";
import { parseBriefingSections } from "../lib/briefingSectionFold";
import {
  type BriefingCitationRef,
  extractBriefingCitations,
  parseBriefingCitationHref,
} from "../lib/briefingSourcePreview";
import { getBriefingSourcePreviewCopy } from "../lib/briefingSourcePreviewI18n";
import { pushMarkReadUndoToast } from "../lib/bulkUndo";
import { copyTextToClipboard } from "../lib/clipboard";
import { errorCode, errorText, persistedErrorText } from "../lib/errors";
import { NO_AUTOCORRECT } from "../lib/inputProps";
import { renderMarkdown } from "../lib/markdown";
import { isMac } from "../lib/platform";
import { isSafeExternalUrl } from "../lib/safeUrl";
import { saveTextFile } from "../lib/save";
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
import "../briefingUi.css";
import { BriefingProfilePopover } from "./BriefingProfilePopover";
import BriefingScheduleModal from "./BriefingScheduleModal";
import { computeNextRunLabel } from "./BriefingSchedulesPanel";
import { BriefingScopeOptions } from "./BriefingScopeOptions";
import BriefingSourcePreview from "./BriefingSourcePreview";
import Icon from "./Icon";
import { ListSkeleton, StateView } from "./StateView";

const LEGACY_BRIEFING_ERROR_CODES: Record<string, string> = {
  "AI response was incomplete": "aiIncompleteResponse",
  "AI returned an empty briefing": "aiEmptyResponse",
};

function formatBriefingError(
  raw: string,
  translate: (key: string, opts?: Record<string, unknown>) => string,
): string {
  const mapped = LEGACY_BRIEFING_ERROR_CODES[raw.trim()] ?? raw;
  return persistedErrorText(mapped, translate);
}

const UI_LANG_TO_BCP47: Record<string, string> = {
  zh: "zh-CN",
  ja: "ja-JP",
  en: "en-US",
};

/** Infer a BCP-47 language hint for Web Speech from the spoken briefing text,
 *  falling back to the active UI locale when the script is ambiguous. */
function detectBriefingLang(text: string, uiLang: string): string {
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

function openCitationFull(
  citation: BriefingCitationRef,
  briefing?: { id: number; title: string } | null,
) {
  if (citation.highlightId != null) {
    useUi.getState().openHighlight(
      citation.articleId,
      citation.highlightId,
      briefing
        ? {
            articleId: 0,
            briefingId: briefing.id,
            title: briefing.title,
            scrollTop: 0,
            isMergedDigest: false,
          }
        : undefined,
    );
    return;
  }
  useUi.getState().openArticle(citation.articleId);
}

function handleBriefingLinkClick(
  e: React.MouseEvent,
  briefing?: { id: number; title: string } | null,
  onPreviewCitation?: (citation: BriefingCitationRef) => void,
) {
  const link = (e.target as HTMLElement).closest("a");
  if (!link) return;
  const href = link.getAttribute("href");
  if (!href) return;
  e.preventDefault();
  const citation = parseBriefingCitationHref(href);
  if (citation) {
    if (e.metaKey || e.ctrlKey || !onPreviewCitation) {
      openCitationFull(citation, briefing);
    } else {
      onPreviewCitation(citation);
    }
    return;
  }
  if (isSafeExternalUrl(link.href)) {
    openUrl(link.href).catch(() => {});
  }
}

export default function AIBriefingView() {
  const { t, i18n } = useTranslation();
  const actionsCopy = getBriefingActionsCopy(i18n.language);
  const previewCopy = getBriefingSourcePreviewCopy(i18n.language);
  const profilesCopy = getBriefingProfilesCopy(i18n.language);
  const qc = useQueryClient();
  const { refreshAfterBulk } = useArticleActions();
  const askAiAboutBriefing = useUi((s) => s.askAiAboutBriefing);
  const [historyQuery, setHistoryQuery] = useState("");
  const [historyFilter, setHistoryFilter] =
    useState<BriefingHistoryFilter>("all");
  const [markingRead, setMarkingRead] = useState(false);
  const [previewCitation, setPreviewCitation] =
    useState<BriefingCitationRef | null>(null);
  const [sourcesExpanded, setSourcesExpanded] = useState(true);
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
  const engineConfigQuery = useQuery({
    queryKey: ["briefing-engine-config"],
    queryFn: async () => {
      try {
        return await api.briefingGetEngineConfig();
      } catch {
        return defaultBriefingEngineConfig();
      }
    },
  });
  const [selectedProfile, setSelectedProfile] =
    useState<BriefingProfileId>("default");
  const [focusInstruction, setFocusInstruction] = useState("");
  const profileHydratedRef = useRef(false);
  const profileSaveSeqRef = useRef(0);

  useEffect(() => {
    if (!engineConfigQuery.data || profileHydratedRef.current) return;
    profileHydratedRef.current = true;
    setSelectedProfile(
      normalizeProfileId(engineConfigQuery.data.defaultProfile),
    );
    setFocusInstruction(engineConfigQuery.data.defaultFocusInstruction ?? "");
  }, [engineConfigQuery.data]);

  const persistProfileConfig = useCallback(
    (nextProfile: BriefingProfileId, nextFocus: string) => {
      profileHydratedRef.current = true;
      const base =
        qc.getQueryData<BriefingEngineConfig>(["briefing-engine-config"]) ??
        defaultBriefingEngineConfig();
      const cleanedFocus = sanitizeFocusInstruction(nextFocus);
      const nextConfig = {
        ...base,
        defaultProfile: nextProfile,
        defaultFocusInstruction: cleanedFocus || null,
      };
      const seq = ++profileSaveSeqRef.current;
      qc.setQueryData(["briefing-engine-config"], nextConfig);
      api
        .briefingSaveEngineConfig(nextConfig)
        .then((saved) => {
          if (seq === profileSaveSeqRef.current) {
            qc.setQueryData(["briefing-engine-config"], saved);
          }
        })
        .catch(() => {
          // Keep local selection responsive if backend persistence fails.
        });
    },
    [qc],
  );
  const resurfaceEnabled =
    resurfaceSetting.data !== "false" && resurfaceSetting.data !== "0";

  const toggleResurface = () => {
    const next = !resurfaceEnabled;
    const val = next ? "true" : "false";
    qc.setQueryData(["setting", "briefing_resurface_highlights"], val);
    api
      .setSetting("briefing_resurface_highlights", val)
      .then(() => {
        toast.show(
          next
            ? t("briefing.resurfaceEnabledToast")
            : t("briefing.resurfaceDisabledToast"),
        );
        return qc.invalidateQueries({
          queryKey: ["setting", "briefing_resurface_highlights"],
        });
      })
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
  const deltaBatcher = useStreamDeltaBatcher();
  const proseRef = useRef<HTMLDivElement>(null);
  const ttsSpansRef = useRef<DomSentence[]>([]);

  useEffect(() => {
    if (selectedBriefingId != null) {
      setSelectedId(selectedBriefingId);
    }
  }, [selectedBriefingId]);

  const selectBriefing = useCallback((id: number) => {
    setSelectedId(id);
    useUi.getState().openBriefing(id);
  }, []);
  const closeSchedules = useCallback(() => setSchedulesOpen(false), []);

  const list = briefings.data ?? [];
  const filteredList = useMemo(
    () => filterBriefings(list, historyQuery, historyFilter),
    [list, historyQuery, historyFilter],
  );
  const isHistoryFiltering =
    historyQuery.trim().length > 0 || historyFilter !== "all";
  const activeBriefing: AiBriefing | null = useMemo(() => {
    if (selectedId != null) {
      return list.find((b) => b.id === selectedId) ?? list[0] ?? null;
    }
    return list[0] ?? null;
  }, [list, selectedId]);
  const coveredArticleIds = useMemo(
    () =>
      activeBriefing ? extractBriefingArticleIds(activeBriefing.content) : [],
    [activeBriefing],
  );
  const briefingCitations = useMemo(
    () =>
      activeBriefing ? extractBriefingCitations(activeBriefing.content) : [],
    [activeBriefing],
  );

  // Close stale source preview when switching to a different briefing.
  const activeBriefingId = activeBriefing?.id ?? null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset preview drawer when active briefing changes
  useEffect(() => {
    setPreviewCitation(null);
  }, [activeBriefingId]);

  const handleCopyMarkdown = async () => {
    if (!activeBriefing) return;
    const md = buildBriefingExportMarkdown(activeBriefing);
    const ok = await copyTextToClipboard(md);
    if (ok) {
      toast.show(actionsCopy.copiedToast);
    } else {
      toast.error(actionsCopy.copyFailedToast);
    }
  };

  const handleExportMarkdown = async () => {
    if (!activeBriefing) return;
    try {
      const md = buildBriefingExportMarkdown(activeBriefing);
      const filename = buildBriefingExportFilename(activeBriefing);
      const saved = await saveTextFile(md, filename, "Markdown", ["md"]);
      if (saved) {
        toast.show(actionsCopy.exportedToast);
      }
    } catch (e) {
      reportError(e);
    }
  };

  const handleMarkCoveredRead = async () => {
    if (!activeBriefing || coveredArticleIds.length === 0 || markingRead) {
      return;
    }
    setMarkingRead(true);
    try {
      const changedIds = await api.markArticlesReadIds(coveredArticleIds, true);
      if (changedIds.length > 0) {
        refreshAfterBulk();
        pushMarkReadUndoToast({
          text: actionsCopy.markedReadToast(changedIds.length),
          changedIds,
          onAfterRestore: refreshAfterBulk,
        });
      } else {
        toast.show(actionsCopy.alreadyReadToast);
      }
    } catch (e) {
      reportError(e);
    } finally {
      setMarkingRead(false);
    }
  };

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

  useEffect(() => {
    return () => {
      if (runIdRef.current) {
        api.aiChatAbort(runIdRef.current).catch(() => {});
        runIdRef.current = null;
      }
    };
  }, []);

  const generate = async () => {
    if (streaming) return;
    const scope = resolveBriefingScope(
      scopeKey,
      folders.data ?? [],
      feeds.data ?? [],
      t,
    );
    const runId = `briefing-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    runIdRef.current = runId;
    setStreaming(true);
    setStreamText("");
    let sawError = false;
    const deltaRun = deltaBatcher.begin((chunk) =>
      setStreamText((prev) => prev + chunk),
    );

    try {
      const cleanedFocus = sanitizeFocusInstruction(focusInstruction);
      const saved = await api.aiGenerateBriefing(
        {
          runId,
          days,
          folderId: scope.folderId,
          feedId: scope.feedId,
          unreadOnly: scope.unreadOnly,
          starredOnly: scope.starredOnly,
          scopeLabel: scope.scopeLabel,
          profile: selectedProfile === "default" ? null : selectedProfile,
          focusInstruction: cleanedFocus || null,
        },
        (ev) => {
          if (runIdRef.current !== runId) return;
          if (ev.type === "delta") {
            if (!ev.data) return;
            deltaRun.push(ev.data);
          } else if (ev.type === "done") {
            deltaRun.flush();
          } else if (ev.type === "error") {
            deltaRun.flush();
            sawError = true;
            toast.error(persistedErrorText(ev.data));
          }
        },
        // A "Allow Once" from the budget banner bypasses the cap for this run.
        useUi.getState().takeBudgetBypass(),
      );
      if (runIdRef.current !== runId) return;
      deltaRun.flush();
      if (saved) {
        await qc.invalidateQueries({ queryKey: ["ai-briefings"] });
        if (runIdRef.current === runId) {
          setSelectedId(saved.id);
        }
      }
    } catch (e) {
      if (runIdRef.current === runId) {
        deltaRun.flush();
        if (!sawError) reportError(e);
      }
    } finally {
      if (runIdRef.current === runId) {
        deltaRun.flush();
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
  const proseHtml = useMemo(() => ({ __html: renderedHtml }), [renderedHtml]);

  const parsedSections = useMemo(
    () => parseBriefingSections(displayMarkdown),
    [displayMarkdown],
  );
  const canFoldSections = !streaming && parsedSections.sections.length >= 2;
  const renderedLeadHtml = useMemo(
    () =>
      canFoldSections && parsedSections.leadMarkdown
        ? renderMarkdown(parsedSections.leadMarkdown)
        : "",
    [canFoldSections, parsedSections.leadMarkdown],
  );
  const renderedSectionItems = useMemo(
    () =>
      canFoldSections
        ? parsedSections.sections.map((sec) => ({
            ...sec,
            bodyHtml: sec.bodyMarkdown ? renderMarkdown(sec.bodyMarkdown) : "",
          }))
        : [],
    [canFoldSections, parsedSections.sections],
  );
  const [collapsedSectionIds, setCollapsedSectionIds] = useState<Set<string>>(
    () => new Set(),
  );
  const activeBriefingKey = activeBriefing?.id ?? null;

  // Reset collapsed state when switching briefings or starting a new stream.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset fold state on briefing switch or stream start
  useEffect(() => {
    setCollapsedSectionIds(new Set());
  }, [activeBriefingKey, streaming]);

  const allSectionsCollapsed =
    canFoldSections &&
    renderedSectionItems.length > 0 &&
    renderedSectionItems.every((sec) => collapsedSectionIds.has(sec.id));

  const toggleSectionFold = useCallback((sectionId: string) => {
    setCollapsedSectionIds((prev) => {
      const next = new Set(prev);
      if (next.has(sectionId)) {
        next.delete(sectionId);
      } else {
        next.add(sectionId);
      }
      return next;
    });
  }, []);

  const toggleAllSectionsFold = useCallback(() => {
    if (allSectionsCollapsed) {
      setCollapsedSectionIds(new Set());
    } else {
      setCollapsedSectionIds(
        new Set(renderedSectionItems.map((sec) => sec.id)),
      );
    }
  }, [allSectionsCollapsed, renderedSectionItems]);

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

  // Rebuild cached sentence spans whenever the rendered briefing HTML or fold state changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: renderedHtml and collapsedSectionIds trigger re-extraction when visible briefing DOM changes
  useEffect(() => {
    ttsSpansRef.current = [];
  }, [renderedHtml, collapsedSectionIds]);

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

  // Softly highlight the currently previewed citation link(s) in briefing prose.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-apply active link highlight whenever rendered HTML or preview target changes
  useEffect(() => {
    const root = proseRef.current;
    if (!root) return;
    const links = root.querySelectorAll<HTMLAnchorElement>("a[href]");
    for (const a of links) {
      const parsed = parseBriefingCitationHref(a.getAttribute("href"));
      const isMatch =
        parsed != null &&
        previewCitation != null &&
        parsed.articleId === previewCitation.articleId;
      a.classList.toggle("is-preview-active", isMatch);
    }
  }, [previewCitation, renderedHtml]);

  const handleProseClick = (e: React.MouseEvent) => {
    handleBriefingLinkClick(
      e,
      activeBriefing
        ? {
            id: activeBriefing.id,
            title: activeBriefing.title || t("briefing.title"),
          }
        : null,
      (citation) => setPreviewCitation(citation),
    );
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
            {BRIEFING_DAY_OPTIONS.map((d) => (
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
            <BriefingScopeOptions
              folders={folders.data ?? []}
              feeds={feeds.data ?? []}
              t={t}
            />
          </select>

          <BriefingProfilePopover
            profile={selectedProfile}
            focusInstruction={focusInstruction}
            locale={i18n.language}
            disabled={streaming}
            onProfileChange={setSelectedProfile}
            onFocusInstructionChange={setFocusInstruction}
            onCommit={persistProfileConfig}
          />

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
            aria-haspopup="dialog"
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
        <BriefingScheduleModal
          defaultDays={days}
          defaultScopeKey={scopeKey}
          onClose={closeSchedules}
        />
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
          <div className="briefing-history-head">
            <span>{t("briefing.history")}</span>
            {isHistoryFiltering && list.length > 0 && (
              <span className="briefing-history-count">
                {filteredList.length} / {list.length}
              </span>
            )}
          </div>
          {!briefings.isLoading && !briefings.isError && list.length > 0 && (
            <div className="briefing-history-controls">
              <div className="briefing-history-search">
                <Icon name="search" size={13} />
                <input
                  type="text"
                  value={historyQuery}
                  onChange={(e) => setHistoryQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape" && historyQuery) {
                      e.preventDefault();
                      setHistoryQuery("");
                    }
                  }}
                  placeholder={actionsCopy.searchPlaceholder}
                  aria-label={actionsCopy.searchLabel}
                  {...NO_AUTOCORRECT}
                />
                {historyQuery && (
                  <button
                    type="button"
                    className="briefing-history-clear"
                    aria-label={actionsCopy.clearSearch}
                    title={actionsCopy.clearSearch}
                    onClick={() => setHistoryQuery("")}
                  >
                    <Icon name="x" size={12} />
                  </button>
                )}
              </div>
              {/* biome-ignore lint/a11y/useSemanticElements: segmented filter matches Papr editorial filter pattern */}
              <div
                className="briefing-history-filter"
                role="group"
                aria-label={actionsCopy.filterGroupLabel}
              >
                {BRIEFING_HISTORY_FILTERS.map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    className={`briefing-history-filter-btn ${historyFilter === mode ? "on" : ""}`}
                    aria-pressed={historyFilter === mode}
                    onClick={() => setHistoryFilter(mode)}
                  >
                    {actionsCopy.filters[mode]}
                  </button>
                ))}
              </div>
            </div>
          )}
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
                      {run.errorMessage &&
                        (() => {
                          const localizedError = formatBriefingError(
                            run.errorMessage,
                            t,
                          );
                          return (
                            <span
                              className="briefing-failed-reason"
                              title={localizedError}
                            >
                              {localizedError}
                            </span>
                          );
                        })()}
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
              {filteredList.length === 0 && isHistoryFiltering ? (
                <div className="briefing-history-filter-empty">
                  <span>{actionsCopy.noFilteredResults}</span>
                  <button
                    type="button"
                    className="s-btn"
                    onClick={() => {
                      setHistoryQuery("");
                      setHistoryFilter("all");
                    }}
                  >
                    {actionsCopy.resetFilters}
                  </button>
                </div>
              ) : (
                filteredList.map((b) => {
                  const isSel = !streaming && activeBriefing?.id === b.id;
                  return (
                    <div
                      key={b.id}
                      className={`briefing-history-item ${isSel ? "active" : ""}`}
                    >
                      <button
                        type="button"
                        className="briefing-history-select"
                        disabled={streaming}
                        aria-disabled={streaming}
                        onClick={() => selectBriefing(b.id)}
                      >
                        <span
                          className="briefing-history-title"
                          title={b.title}
                        >
                          {b.title}
                        </span>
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
                })
              )}
            </div>
          )}
        </aside>

        <div className="briefing-main-split">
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
                className="briefing-empty-offset"
              />
            ) : (
              <article className="article reader-content briefing-article">
                {!streaming && activeBriefing ? (
                  <div className="briefing-article-head">
                    <div className="briefing-article-title-block">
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
                          {activeRun.deliveryLogs.map((log) => {
                            const errorLabel = log.error
                              ? persistedErrorText(log.error, t)
                              : t("briefing.delivery.failed");
                            return (
                              <span
                                key={`${log.channel}-${log.targetId}-${log.deliveredAt}`}
                                className={`briefing-status-pill ${log.status === "ok" ? "ok" : "error"}`}
                                title={log.error ? errorLabel : log.deliveredAt}
                              >
                                {log.channel === "email"
                                  ? t("briefing.delivery.emailBadge")
                                  : log.targetLabel}
                                :{" "}
                                {log.status === "ok"
                                  ? t("briefing.delivery.ok")
                                  : errorLabel}
                              </span>
                            );
                          })}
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
                            isTtsForBriefing && playerPlaying
                              ? "pause"
                              : "volume"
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
                    <div className="briefing-article-utility-actions">
                      {canFoldSections && (
                        <button
                          type="button"
                          className="s-btn"
                          onClick={toggleAllSectionsFold}
                        >
                          <Icon
                            name={
                              allSectionsCollapsed
                                ? "chevron-down"
                                : "chevron-right"
                            }
                            size={13}
                          />
                          {allSectionsCollapsed
                            ? profilesCopy.expandAll
                            : profilesCopy.collapseAll}
                        </button>
                      )}
                      <button
                        type="button"
                        className="s-btn"
                        onClick={() => void handleCopyMarkdown()}
                      >
                        <Icon name="copy" size={13} />
                        {actionsCopy.copyMarkdown}
                      </button>
                      <button
                        type="button"
                        className="s-btn"
                        onClick={() => void handleExportMarkdown()}
                      >
                        <Icon name="download" size={13} />
                        {actionsCopy.exportMarkdown}
                      </button>
                      <button
                        type="button"
                        className="s-btn"
                        disabled={coveredArticleIds.length === 0 || markingRead}
                        title={
                          coveredArticleIds.length === 0
                            ? actionsCopy.markReadDisabledHint
                            : undefined
                        }
                        onClick={() => void handleMarkCoveredRead()}
                      >
                        <Icon name="check-all" size={13} />
                        {markingRead
                          ? actionsCopy.markingRead
                          : actionsCopy.markReadLabel(coveredArticleIds.length)}
                      </button>
                    </div>
                    {briefingCitations.length > 0 && (
                      <div className="briefing-sources-bar">
                        <button
                          type="button"
                          className="briefing-sources-toggle"
                          aria-expanded={sourcesExpanded}
                          aria-label={
                            sourcesExpanded
                              ? previewCopy.collapseSources
                              : previewCopy.expandSources
                          }
                          onClick={() => setSourcesExpanded((v) => !v)}
                        >
                          <Icon
                            name={
                              sourcesExpanded ? "chevron-down" : "chevron-right"
                            }
                            size={12}
                          />
                          <span>
                            {previewCopy.sourcesBarLabel(
                              briefingCitations.length,
                            )}
                          </span>
                        </button>
                        {sourcesExpanded && (
                          <div className="briefing-sources-chips">
                            {briefingCitations.map((cite, idx) => {
                              const isActive =
                                previewCitation?.articleId === cite.articleId;
                              const label =
                                cite.label ||
                                previewCopy.sourceItemFallback(idx + 1);
                              return (
                                <button
                                  key={cite.articleId}
                                  type="button"
                                  className={`briefing-source-chip${isActive ? " active" : ""}`}
                                  aria-pressed={isActive}
                                  title={label}
                                  onClick={() => setPreviewCitation(cite)}
                                >
                                  <span className="briefing-source-chip-num">
                                    {idx + 1}
                                  </span>
                                  <span className="briefing-source-chip-label">
                                    {label}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ) : (
                  <h1 className="sr-only">{t("briefing.title")}</h1>
                )}
                {streaming && !streamText && (
                  <div className="ai-loading ai-loading--padded">
                    <span className="ai-dot" />
                    <span className="ai-dot" />
                    <span className="ai-dot" />
                  </div>
                )}
                {renderedHtml &&
                  (canFoldSections ? (
                    // biome-ignore lint/a11y/noStaticElementInteractions: pre-existing accessibility pattern preserved for delegated citation links and TTS click-to-jump
                    // biome-ignore lint/a11y/useKeyWithClickEvents: pre-existing accessibility pattern preserved for delegated citation links and TTS click-to-jump
                    <div
                      ref={proseRef}
                      className="ai-prose briefing-prose briefing-prose-folded"
                      onClick={handleProseClick}
                    >
                      {renderedLeadHtml && (
                        <div
                          className="briefing-lead-block"
                          // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized HTML content rendered intentionally
                          dangerouslySetInnerHTML={{ __html: renderedLeadHtml }}
                        />
                      )}
                      <div className="briefing-sections">
                        {renderedSectionItems.map((sec) => {
                          const isCollapsed = collapsedSectionIds.has(sec.id);
                          return (
                            <section
                              key={sec.id}
                              className={`briefing-section-card${isCollapsed ? " is-collapsed" : ""}`}
                            >
                              <button
                                type="button"
                                className="briefing-section-toggle"
                                aria-expanded={!isCollapsed}
                                aria-label={
                                  isCollapsed
                                    ? profilesCopy.sectionToggleExpand(
                                        sec.title,
                                      )
                                    : profilesCopy.sectionToggleCollapse(
                                        sec.title,
                                      )
                                }
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleSectionFold(sec.id);
                                }}
                              >
                                <span
                                  className="briefing-section-chevron"
                                  aria-hidden="true"
                                >
                                  <Icon
                                    name={
                                      isCollapsed
                                        ? "chevron-right"
                                        : "chevron-down"
                                    }
                                    size={14}
                                  />
                                </span>
                                <span className="briefing-section-head-text">
                                  <span className="briefing-section-title">
                                    {sec.title}
                                  </span>
                                  {isCollapsed && sec.previewText && (
                                    <span className="briefing-section-preview">
                                      {sec.previewText}
                                    </span>
                                  )}
                                </span>
                              </button>
                              {!isCollapsed && sec.bodyHtml && (
                                <div
                                  className="briefing-section-body"
                                  // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized HTML content rendered intentionally
                                  dangerouslySetInnerHTML={{
                                    __html: sec.bodyHtml,
                                  }}
                                />
                              )}
                            </section>
                          );
                        })}
                      </div>
                    </div>
                  ) : (
                    // biome-ignore lint/a11y/noStaticElementInteractions: pre-existing accessibility pattern preserved during Biome adoption
                    // biome-ignore lint/a11y/useKeyWithClickEvents: pre-existing accessibility pattern preserved during Biome adoption
                    <div
                      ref={proseRef}
                      className="ai-prose briefing-prose"
                      onClick={handleProseClick}
                      // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized HTML content rendered intentionally
                      dangerouslySetInnerHTML={proseHtml}
                    />
                  ))}
              </article>
            )}
          </div>
          {!streaming && previewCitation && (
            <BriefingSourcePreview
              citation={previewCitation}
              citations={briefingCitations}
              onSelectCitation={setPreviewCitation}
              onClose={() => setPreviewCitation(null)}
              onOpenFull={(cite) =>
                openCitationFull(
                  cite,
                  activeBriefing
                    ? {
                        id: activeBriefing.id,
                        title: activeBriefing.title || t("briefing.title"),
                      }
                    : null,
                )
              }
            />
          )}
        </div>
      </div>
    </main>
  );
}
