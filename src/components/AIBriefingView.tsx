import { useQuery, useQueryClient } from "@tanstack/react-query";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { renderMarkdown } from "../lib/markdown";
import { isMac } from "../lib/platform";
import { useUi } from "../store";
import { reportError, toast, withUndo } from "../toast";
import type { AiBriefing } from "../types";
import Icon from "./Icon";
import { ListSkeleton, StateView } from "./StateView";

const DAY_OPTIONS = [1, 3, 7] as const;

function handleBriefingLinkClick(e: React.MouseEvent) {
  const link = (e.target as HTMLElement).closest("a");
  if (!link) return;
  const href = link.getAttribute("href");
  if (!href) return;
  e.preventDefault();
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
  const { t } = useTranslation();
  const qc = useQueryClient();
  const askAiAboutBriefing = useUi((s) => s.askAiAboutBriefing);

  const folders = useQuery({ queryKey: ["folders"], queryFn: api.listFolders });
  const feeds = useQuery({ queryKey: ["feeds"], queryFn: api.listFeeds });
  const briefings = useQuery({
    queryKey: ["ai-briefings"],
    queryFn: api.aiListBriefings,
  });

  const [days, setDays] = useState<number>(1);
  const [scopeKey, setScopeKey] = useState<string>("all");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [streamText, setStreamText] = useState("");
  const [pendingDeleteIds, setPendingDeleteIds] = useState<Set<number>>(
    () => new Set(),
  );
  const pendingDeleteRef = useRef<Set<number>>(new Set());
  const runIdRef = useRef<string | null>(null);
  const pendingDeltaRef = useRef("");
  const rafIdRef = useRef<number | null>(null);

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
          ) : list.length === 0 ? (
            <div className="briefing-history-empty">
              {t("briefing.noHistory")}
            </div>
          ) : (
            <div className="briefing-history-list">
              {list.map((b) => {
                const isSel = !streaming && activeBriefing?.id === b.id;
                return (
                  // biome-ignore lint/a11y/useSemanticElements: pre-existing accessibility pattern preserved during Biome adoption
                  <div
                    key={b.id}
                    className={`briefing-history-item ${isSel ? "active" : ""}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => setSelectedId(b.id)}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget) return;
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setSelectedId(b.id);
                      }
                    }}
                  >
                    <div className="briefing-history-title">{b.title}</div>
                    <div className="briefing-history-meta">
                      <span>{b.createdAt.slice(0, 16)}</span>
                      <span>·</span>
                      <span>
                        {t("briefing.articleCount", { count: b.articleCount })}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="briefing-history-del"
                      title={t("common.delete")}
                      aria-label={t("common.delete")}
                      disabled={pendingDeleteIds.has(b.id)}
                      onClick={(e) => {
                        e.stopPropagation();
                        remove(b.id);
                      }}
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
                  </div>
                  <button
                    type="button"
                    className="s-btn"
                    onClick={() => askAiAboutBriefing(activeBriefing)}
                  >
                    <Icon name="chat" size={13} />
                    {t("briefing.askFollowUp")}
                  </button>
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
                  className="ai-prose briefing-prose"
                  onClick={handleBriefingLinkClick}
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
