import { useMutation, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useArticleActions } from "../hooks/articleActions";
import { NO_AUTOCORRECT } from "../lib/inputProps";
import { reportError } from "../toast";
import FeedAvatar from "./FeedAvatar";
import FeedQuickPreviewPopover from "./FeedQuickPreviewPopover";
import Icon from "./Icon";
import { StarterPacksGrid, useStarterPacksQuery } from "./StarterPacksGrid";
import { ListSkeleton, StateView } from "./StateView";

/**
 * A favicon URL for a directory entry, derived from its site URL via the
 * same Google s2 service `add_feed` uses on the backend. `FeedAvatar`
 * gracefully falls back to a coloured letter when the icon fails to load.
 */
function faviconFor(siteUrl: string | null | undefined): string | null {
  if (!siteUrl) return null;
  try {
    const host = new URL(siteUrl).hostname;
    return `https://www.google.com/s2/favicons?domain=${host}&sz=64`;
  } catch {
    return null;
  }
}

/**
 * Reusable Explore panel — curated feed directory search, category chips, and
 * card grid. Subscribing keeps the surrounding dialog open so the user can add
 * several feeds in one session.
 */
export function ExplorePanel({
  folderId,
  onToast,
  autoFocus = true,
}: {
  folderId: number | null;
  onToast: (msg: string) => void;
  autoFocus?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const actions = useArticleActions();

  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<string | null>(null);
  const [previewTarget, setPreviewTarget] = useState<{
    feedUrl: string;
    title: string;
    siteUrl: string | null;
    faviconUrl: string | null;
  } | null>(null);
  const isZh = i18n.language.toLowerCase().startsWith("zh");
  const previewLabel = isZh ? "预览" : "Preview";

  const directory = useQuery({
    // Keyed by language: switching the UI locale fetches that locale's slice.
    queryKey: ["directory", i18n.language],
    queryFn: () => api.searchFeedDirectory("", i18n.language),
    // The directory is a compile-time constant bundled into the binary, so
    // it never goes stale within a session.
    staleTime: Infinity,
  });
  const starterPacks = useStarterPacksQuery();
  const feeds = useQuery({ queryKey: ["feeds"], queryFn: api.listFeeds });

  // Already-subscribed feed URLs — entries the user has added flip to a
  // disabled "Subscribed" state on their card.
  const subscribedUrls = useMemo(
    () => new Set((feeds.data ?? []).map((f) => f.feedUrl)),
    [feeds.data],
  );

  // `refreshAfterBulk` invalidates the `feeds` query, so the card just added
  // re-renders as "Subscribed" without any extra bookkeeping here.
  const add = useMutation({
    mutationFn: (feedUrl: string) => api.addFeed(feedUrl, folderId),
    onSuccess: (feed) => {
      actions.refreshAfterBulk();
      onToast(t("explore.subscribedToast", { title: feed.title }));
    },
    onError: (e) => reportError(e),
  });
  const pendingUrl = add.isPending ? (add.variables ?? null) : null;

  const visiblePacks = useMemo(() => {
    if (category !== null) return [];
    const list = starterPacks.data ?? [];
    const needle = search.trim().toLowerCase();
    if (!needle) return list;
    return list.filter(
      (p) =>
        p.title.toLowerCase().includes(needle) ||
        p.description.toLowerCase().includes(needle) ||
        p.feeds.some((f) => f.title.toLowerCase().includes(needle)),
    );
  }, [starterPacks.data, category, search]);

  const entries = directory.data ?? [];

  // Categories in the directory's authored order, de-duplicated.
  const categories = useMemo(() => {
    const seen: string[] = [];
    for (const e of entries) {
      if (e.category && !seen.includes(e.category)) seen.push(e.category);
    }
    return seen;
  }, [entries]);

  // Filter by the selected category chip and a free-text search over the
  // title, description and category.
  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return entries.filter((e) => {
      if (category && e.category !== category) return false;
      if (!needle) return true;
      return (
        e.title.toLowerCase().includes(needle) ||
        (e.description ?? "").toLowerCase().includes(needle) ||
        (e.category ?? "").toLowerCase().includes(needle)
      );
    });
  }, [entries, category, search]);

  return (
    <>
      <div className="explore-toolbar">
        <div className="explore-search">
          <Icon name="search" size={14} />
          <input
            type="text"
            // biome-ignore lint/a11y/noAutofocus: intentional focus management for dialog input
            autoFocus={autoFocus}
            placeholder={t("explore.searchPlaceholder")}
            aria-label={t("explore.searchLabel")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            {...NO_AUTOCORRECT}
          />
        </div>
        {/* biome-ignore lint/a11y/useSemanticElements: category filter chip group matches existing UI pattern */}
        <div
          className="explore-chips"
          role="group"
          aria-label={t("explore.categories")}
        >
          <button
            type="button"
            aria-pressed={category === null}
            className={`explore-chip${category === null ? " active" : ""}`}
            onClick={() => setCategory(null)}
          >
            {t("explore.all")}
          </button>
          {categories.map((c) => (
            <button
              type="button"
              key={c}
              aria-pressed={category === c}
              className={`explore-chip${category === c ? " active" : ""}`}
              onClick={() => setCategory(c)}
            >
              {c}
            </button>
          ))}
        </div>
      </div>

      {visiblePacks.length > 0 && (
        <section
          className="explore-packs"
          aria-label={t("starterPacks.sectionTitle")}
        >
          <div className="explore-packs-header">
            <h3 className="explore-packs-title">
              {t("starterPacks.sectionTitle")}
            </h3>
            <span className="explore-packs-sub">
              {t("starterPacks.sectionSubtitle")}
            </span>
          </div>
          <StarterPacksGrid
            packs={visiblePacks}
            folderId={folderId}
            onToast={onToast}
            subscribedUrls={subscribedUrls}
            headingLevel="h4"
            showButtonIcons
          />
        </section>
      )}

      <div className="explore-grid">
        {directory.isLoading && (
          <ListSkeleton
            rows={6}
            variant="compact"
            className="explore-state"
            ariaLabel={t("explore.loading")}
          />
        )}
        {directory.isError && (
          <StateView
            variant="error"
            compact
            className="explore-state"
            title={t("explore.error")}
            action={{
              label: t("common.retry"),
              icon: "refresh",
              onClick: () => void directory.refetch(),
              disabled: directory.isFetching,
            }}
          />
        )}
        {directory.isSuccess && filtered.length === 0 && (
          <StateView
            variant="empty"
            compact
            icon="search"
            className="explore-state"
            title={t("explore.noResults")}
            action={
              search.trim() !== "" || category !== null
                ? {
                    label: t("common.clearFilters"),
                    onClick: () => {
                      setSearch("");
                      setCategory(null);
                    },
                  }
                : undefined
            }
          />
        )}
        {filtered.map((r) => {
          const subscribed = subscribedUrls.has(r.feedUrl);
          const pending = pendingUrl === r.feedUrl;
          const isPreviewing = previewTarget?.feedUrl === r.feedUrl;
          const actionLabel = subscribed
            ? t("explore.subscribed")
            : pending
              ? t("explore.adding")
              : t("explore.add");
          const faviconUrl = faviconFor(r.siteUrl);
          return (
            <div
              className={`explore-card${isPreviewing ? " is-previewing" : ""}`}
              key={r.feedUrl}
            >
              <div className="explore-card-head">
                <FeedAvatar
                  title={r.title}
                  faviconUrl={faviconUrl}
                  seed={r.feedUrl}
                  className="feed-avatar--explore"
                />
                <div className="explore-card-meta">
                  <span className="explore-card-title">{r.title}</span>
                  {r.category && (
                    <span className="explore-card-cat">{r.category}</span>
                  )}
                </div>
              </div>
              {r.description && (
                <p className="explore-card-desc">{r.description}</p>
              )}
              <div className="explore-card-actions">
                <button
                  type="button"
                  className={`s-btn explore-card-preview${isPreviewing ? " active" : ""}`}
                  onClick={() =>
                    setPreviewTarget({
                      feedUrl: r.feedUrl,
                      title: r.title,
                      siteUrl: r.siteUrl,
                      faviconUrl,
                    })
                  }
                  aria-label={`${previewLabel} — ${r.title}`}
                >
                  <Icon name="eye" size={12} />
                  {previewLabel}
                </button>
                <button
                  type="button"
                  className={`s-btn explore-card-add${
                    subscribed ? "" : " primary"
                  }`}
                  disabled={subscribed || pendingUrl !== null}
                  onClick={() => add.mutate(r.feedUrl)}
                  aria-label={`${actionLabel} — ${r.title}`}
                >
                  {subscribed ? (
                    <>
                      <Icon name="check" size={12} />
                      {t("explore.subscribed")}
                    </>
                  ) : (
                    <>
                      <Icon name="plus" size={12} />
                      {pending ? t("explore.adding") : t("explore.add")}
                    </>
                  )}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {previewTarget && (
        <FeedQuickPreviewPopover
          url={previewTarget.feedUrl}
          initialTitle={previewTarget.title}
          initialSiteUrl={previewTarget.siteUrl}
          initialFaviconUrl={previewTarget.faviconUrl}
          isSubscribed={subscribedUrls.has(previewTarget.feedUrl)}
          subscribedUrls={subscribedUrls}
          isSubscribing={pendingUrl === previewTarget.feedUrl}
          subscribeDisabled={pendingUrl !== null}
          onSubscribe={(feedUrl) => add.mutate(feedUrl)}
          onClose={() => setPreviewTarget(null)}
        />
      )}
    </>
  );
}
