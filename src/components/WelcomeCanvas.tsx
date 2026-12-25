import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useArticleActions } from "../hooks/articleActions";
import { errorText } from "../lib/errors";
import { feedAvatar } from "../lib/feedMeta";
import { NO_AUTOCORRECT } from "../lib/inputProps";
import { importOpmlFile } from "../lib/opml";
import { isMac } from "../lib/platform";
import { reportError } from "../toast";
import type { DiscoveryResult, ResolvedStarterPack } from "../types";

interface Props {
  onOpenExplore: () => void;
  onToast: (msg: string) => void;
}

const FEATURED_EN_CATEGORIES = [
  "Tech",
  "Science",
  "Design",
  "Programming",
  "Culture",
];

const FEATURED_EN_TITLES = [
  "Quanta Magazine",
  "The Rust Blog",
  "Smashing Magazine",
  "Kottke.org",
  "Hacker News",
];

const STARTER_LIMIT = 5;
const CATEGORY_TAB_LIMIT = 5;

/**
 * Pick up to 5 starter feeds for the "All" tab: prefers curated flagship
 * publications when present in the directory, then fills any remaining slots
 * with one feed per distinct category so every locale gets a diverse sample.
 */
function pickAllStarterFeeds(
  entries: DiscoveryResult[],
  featuredCategories: string[],
): DiscoveryResult[] {
  const picked: DiscoveryResult[] = [];
  const seenUrls = new Set<string>();

  for (const title of FEATURED_EN_TITLES) {
    const match = entries.find((e) => e.title === title);
    if (match && !seenUrls.has(match.feedUrl)) {
      picked.push(match);
      seenUrls.add(match.feedUrl);
    }
  }
  if (picked.length >= STARTER_LIMIT) {
    return picked.slice(0, STARTER_LIMIT);
  }

  for (const cat of featuredCategories) {
    if (picked.length >= STARTER_LIMIT) break;
    const match = entries.find(
      (e) => e.category === cat && !seenUrls.has(e.feedUrl),
    );
    if (match) {
      picked.push(match);
      seenUrls.add(match.feedUrl);
    }
  }

  for (const entry of entries) {
    if (picked.length >= STARTER_LIMIT) break;
    if (!seenUrls.has(entry.feedUrl)) {
      picked.push(entry);
      seenUrls.add(entry.feedUrl);
    }
  }

  return picked;
}

/**
 * Unified editorial welcome canvas shown in place of ArticleList + Reader
 * when the user has zero subscribed feeds.
 */
export default function WelcomeCanvas({ onOpenExplore, onToast }: Props) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const actions = useArticleActions();
  const fileRef = useRef<HTMLInputElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);

  const [url, setUrl] = useState("");
  const [urlError, setUrlError] = useState<string | null>(null);
  const [category, setCategory] = useState<string | null>(null);
  const [importingOpml, setImportingOpml] = useState(false);

  const directory = useQuery({
    queryKey: ["directory", i18n.language],
    queryFn: () => api.searchFeedDirectory("", i18n.language),
    staleTime: Infinity,
  });

  const starterPacks = useQuery({
    queryKey: ["starter-packs", i18n.language],
    queryFn: () => api.listStarterPacks(i18n.language),
    staleTime: Infinity,
  });

  const [pendingPackId, setPendingPackId] = useState<string | null>(null);
  const subscribePack = useMutation({
    mutationFn: (pack: ResolvedStarterPack) =>
      api.subscribeStarterPack(pack.id, null),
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

  const entries = directory.data ?? [];

  const categories = useMemo(() => {
    const allCats: string[] = [];
    for (const e of entries) {
      if (e.category && !allCats.includes(e.category)) {
        allCats.push(e.category);
      }
    }
    const enMatches = FEATURED_EN_CATEGORIES.filter((c) => allCats.includes(c));
    if (enMatches.length >= 3) {
      return enMatches;
    }
    return allCats.slice(0, CATEGORY_TAB_LIMIT);
  }, [entries]);

  const activeCategory =
    category && categories.includes(category) ? category : null;

  const starterFeeds = useMemo(() => {
    if (activeCategory === null) {
      return pickAllStarterFeeds(entries, categories);
    }
    return entries
      .filter((e) => e.category === activeCategory)
      .slice(0, STARTER_LIMIT);
  }, [entries, activeCategory, categories]);

  const addByUrl = useMutation({
    mutationFn: (target: string) => api.addFeed(target, null),
    onSuccess: (feed) => {
      setUrl("");
      setUrlError(null);
      actions.refreshAfterBulk();
      onToast(t("addFeed.subscribed", { title: feed.title }));
    },
    onError: (e) => {
      setUrlError(errorText(e));
    },
  });

  const [pendingCuratedUrls, setPendingCuratedUrls] = useState<Set<string>>(
    () => new Set(),
  );

  const subscribeCurated = useMutation({
    mutationFn: (feedUrl: string) => api.addFeed(feedUrl, null),
    onMutate: (feedUrl) => {
      setPendingCuratedUrls((prev) => {
        const next = new Set(prev);
        next.add(feedUrl);
        return next;
      });
    },
    onSuccess: (feed) => {
      actions.refreshAfterBulk();
      onToast(t("addFeed.subscribed", { title: feed.title }));
    },
    onError: (e) => reportError(e),
    onSettled: (_data, _error, feedUrl) => {
      setPendingCuratedUrls((prev) => {
        if (!prev.has(feedUrl)) return prev;
        const next = new Set(prev);
        next.delete(feedUrl);
        return next;
      });
    },
  });

  const handleSubmitUrl = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = url.trim();
    if (!trimmed) {
      urlInputRef.current?.focus();
      return;
    }
    if (addByUrl.isPending) return;
    setUrlError(null);
    addByUrl.mutate(trimmed);
  };

  const handleOpmlChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || importingOpml) return;
    setImportingOpml(true);
    try {
      await importOpmlFile(file, qc, t, onToast);
    } finally {
      setImportingOpml(false);
    }
  };

  return (
    <main
      className="welcome-canvas"
      id="main-content"
      tabIndex={-1}
      aria-label={t("welcome.title")}
    >
      {isMac && <div className="welcome-drag-bar" data-tauri-drag-region />}
      <input
        ref={fileRef}
        type="file"
        accept=".opml,.xml"
        aria-label={t("settings.subscriptions.importOpml")}
        style={{ display: "none" }}
        onChange={(e) => void handleOpmlChange(e)}
      />

      <div className="welcome-inner">
        <header className="welcome-header">
          <h1 className="welcome-title">{t("welcome.title")}</h1>
          <p className="welcome-subtitle">
            {directory.isSuccess && entries.length > 0
              ? t("welcome.subtitle", { count: entries.length })
              : t("welcome.subtitleFallback")}
          </p>
        </header>

        <form className="welcome-form" onSubmit={handleSubmitUrl}>
          <input
            ref={urlInputRef}
            type="text"
            inputMode="url"
            className="welcome-input"
            placeholder={t("welcome.urlPlaceholder")}
            aria-label={t("welcome.urlPlaceholder")}
            value={url}
            onChange={(e) => {
              setUrl(e.target.value);
              if (urlError) setUrlError(null);
            }}
            {...NO_AUTOCORRECT}
          />
          <button
            type="submit"
            className="welcome-submit"
            disabled={addByUrl.isPending}
          >
            {addByUrl.isPending ? t("addFeed.adding") : t("welcome.addFeed")}
          </button>
        </form>
        {urlError && (
          <div className="welcome-error" role="alert">
            {urlError}
          </div>
        )}

        {starterPacks.data && starterPacks.data.length > 0 && (
          <section
            className="welcome-section"
            aria-labelledby="welcome-starter-packs-heading"
          >
            <h2
              id="welcome-starter-packs-heading"
              className="welcome-section-title"
            >
              {t("starterPacks.sectionTitle")}
            </h2>
            <p className="starter-packs-subtitle">
              {t("starterPacks.sectionSubtitle")}
            </p>
            <div className="starter-packs-grid">
              {starterPacks.data.map((pack) => {
                const isPending = pendingPackId === pack.id;
                return (
                  <article key={pack.id} className="starter-pack-card">
                    <div className="starter-pack-head">
                      <h3 className="starter-pack-title">{pack.title}</h3>
                      <span className="starter-pack-count">
                        {t("starterPacks.feedCount", {
                          count: pack.feeds.length,
                        })}
                      </span>
                    </div>
                    <p className="starter-pack-desc">{pack.description}</p>
                    <div className="starter-pack-feeds">
                      {pack.feeds.slice(0, 4).map((f) => (
                        <span
                          key={f.feedUrl}
                          className="starter-pack-feed-pill"
                        >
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
                      className="s-btn primary starter-pack-btn"
                      disabled={pendingPackId !== null}
                      onClick={() => subscribePack.mutate(pack)}
                    >
                      {isPending
                        ? t("starterPacks.subscribing")
                        : t("starterPacks.subscribePack")}
                    </button>
                  </article>
                );
              })}
            </div>
          </section>
        )}

        <section
          className="welcome-section"
          aria-labelledby="welcome-starter-picks-heading"
        >
          <h2
            id="welcome-starter-picks-heading"
            className="welcome-section-title"
          >
            {t("welcome.starterPicks")}
          </h2>

          {categories.length > 0 && (
            <div
              className="welcome-tabs"
              role="tablist"
              aria-label={t("explore.categories")}
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeCategory === null}
                className={`welcome-tab${activeCategory === null ? " active" : ""}`}
                onClick={() => setCategory(null)}
              >
                {t("explore.all")}
              </button>
              {categories.map((cat) => (
                <button
                  key={cat}
                  type="button"
                  role="tab"
                  aria-selected={activeCategory === cat}
                  className={`welcome-tab${activeCategory === cat ? " active" : ""}`}
                  onClick={() => setCategory(cat)}
                >
                  {cat}
                </button>
              ))}
            </div>
          )}

          <div className="welcome-list">
            {directory.isLoading && (
              <div className="welcome-list-state">{t("explore.loading")}</div>
            )}
            {directory.isError && (
              <div className="welcome-list-state" role="alert">
                <span>{t("explore.error")}</span>
                <button
                  type="button"
                  className="welcome-subscribe"
                  style={{ marginLeft: 10 }}
                  disabled={directory.isFetching}
                  onClick={() => void directory.refetch()}
                >
                  {directory.isFetching
                    ? t("common.loading")
                    : t("common.retry")}
                </button>
              </div>
            )}
            {directory.isSuccess &&
              starterFeeds.map((entry) => {
                const isPending = pendingCuratedUrls.has(entry.feedUrl);
                return (
                  <div key={entry.feedUrl} className="welcome-row">
                    <div className="welcome-row-info">
                      <span className="welcome-monogram" aria-hidden="true">
                        {feedAvatar(entry.title)}
                      </span>
                      <div className="welcome-row-text">
                        <div className="welcome-row-head">
                          <span className="welcome-row-title">
                            {entry.title}
                          </span>
                          {entry.category && (
                            <span className="welcome-row-cat">
                              {entry.category}
                            </span>
                          )}
                        </div>
                        {entry.description && (
                          <p className="welcome-row-desc">
                            {entry.description}
                          </p>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="welcome-subscribe"
                      disabled={isPending}
                      onClick={() => {
                        if (pendingCuratedUrls.has(entry.feedUrl)) return;
                        subscribeCurated.mutate(entry.feedUrl);
                      }}
                    >
                      {isPending ? t("addFeed.adding") : t("welcome.subscribe")}
                    </button>
                  </div>
                );
              })}
          </div>

          <div className="welcome-browse-row">
            <button
              type="button"
              className="welcome-browse-btn"
              onClick={onOpenExplore}
            >
              <span>
                {directory.isSuccess && entries.length > 0
                  ? t("welcome.browseAll", { count: entries.length })
                  : t("welcome.browseAllFallback")}
              </span>
              <span aria-hidden="true">→</span>
            </button>
          </div>
        </section>

        <div className="welcome-opml-row">
          <span className="welcome-opml-label">{t("welcome.movingHint")}</span>
          <button
            type="button"
            className="welcome-opml-btn"
            disabled={importingOpml}
            onClick={() => fileRef.current?.click()}
          >
            {importingOpml
              ? t("common.loading")
              : t("settings.subscriptions.importOpml")}
          </button>
        </div>
      </div>
    </main>
  );
}
