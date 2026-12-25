import { useMutation, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useArticleActions } from "../hooks/articleActions";
import { NO_AUTOCORRECT } from "../lib/inputProps";
import { reportError } from "../toast";
import type { ResolvedStarterPack } from "../types";
import FeedAvatar from "./FeedAvatar";
import Icon from "./Icon";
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

  const directory = useQuery({
    // Keyed by language: switching the UI locale fetches that locale's slice.
    queryKey: ["directory", i18n.language],
    queryFn: () => api.searchFeedDirectory("", i18n.language),
    // The directory is a compile-time constant bundled into the binary, so
    // it never goes stale within a session.
    staleTime: Infinity,
  });
  const starterPacks = useQuery({
    queryKey: ["starter-packs", i18n.language],
    queryFn: () => api.listStarterPacks(i18n.language),
    staleTime: Infinity,
  });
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

  const [pendingPackId, setPendingPackId] = useState<string | null>(null);
  const subscribePack = useMutation({
    mutationFn: (pack: ResolvedStarterPack) =>
      api.subscribeStarterPack(pack.id, folderId),
    onMutate: (pack) => setPendingPackId(pack.id),
    onSuccess: (res, pack) => {
      actions.refreshAfterBulk();
      if (res.skipped > 0) {
        onToast(
          t("starterPacks.subscribedWithSkippedToast", {
            title: pack.title,
            added: res.added,
            skipped: res.skipped,
          }),
        );
      } else {
        onToast(
          t("starterPacks.subscribedToast", {
            title: pack.title,
            added: res.added,
          }),
        );
      }
    },
    onError: (e) => reportError(e),
    onSettled: () => setPendingPackId(null),
  });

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
        <div
          className="explore-chips"
          role="tablist"
          aria-label={t("explore.categories")}
        >
          <button
            type="button"
            role="tab"
            aria-selected={category === null}
            className={`explore-chip${category === null ? " active" : ""}`}
            onClick={() => setCategory(null)}
          >
            {t("explore.all")}
          </button>
          {categories.map((c) => (
            <button
              type="button"
              key={c}
              role="tab"
              aria-selected={category === c}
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
          <div className="starter-packs-grid">
            {visiblePacks.map((pack) => {
              const allSubscribed =
                pack.feeds.length > 0 &&
                pack.feeds.every((f) => subscribedUrls.has(f.feedUrl));
              const isPending = pendingPackId === pack.id;
              return (
                <article key={pack.id} className="starter-pack-card">
                  <div className="starter-pack-head">
                    <h4 className="starter-pack-title">{pack.title}</h4>
                    <span className="starter-pack-count">
                      {t("starterPacks.feedCount", {
                        count: pack.feeds.length,
                      })}
                    </span>
                  </div>
                  <p className="starter-pack-desc">{pack.description}</p>
                  <div className="starter-pack-feeds">
                    {pack.feeds.slice(0, 4).map((f) => (
                      <span key={f.feedUrl} className="starter-pack-feed-pill">
                        {f.title}
                      </span>
                    ))}
                    {pack.feeds.length > 4 && (
                      <span className="starter-pack-feed-pill is-more">
                        +{pack.feeds.length - 4}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    className={`s-btn starter-pack-btn${
                      allSubscribed ? "" : " primary"
                    }`}
                    disabled={allSubscribed || pendingPackId !== null}
                    onClick={() => subscribePack.mutate(pack)}
                  >
                    {allSubscribed ? (
                      <>
                        <Icon name="check" size={12} />
                        <span>{t("explore.subscribed")}</span>
                      </>
                    ) : isPending ? (
                      <span>{t("starterPacks.subscribing")}</span>
                    ) : (
                      <>
                        <Icon name="plus" size={12} />
                        <span>{t("starterPacks.subscribePack")}</span>
                      </>
                    )}
                  </button>
                </article>
              );
            })}
          </div>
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
          return (
            <div className="explore-card" key={r.feedUrl}>
              <div className="explore-card-head">
                <FeedAvatar
                  title={r.title}
                  faviconUrl={faviconFor(r.siteUrl)}
                  seed={r.feedUrl}
                  style={{
                    width: 34,
                    height: 34,
                    borderRadius: 9,
                    fontSize: 14,
                  }}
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
              <button
                type="button"
                className={`s-btn explore-card-add${
                  subscribed ? "" : " primary"
                }`}
                disabled={subscribed || pendingUrl !== null}
                onClick={() => add.mutate(r.feedUrl)}
                aria-label={`${t("explore.add")} — ${r.title}`}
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
          );
        })}
      </div>
    </>
  );
}
