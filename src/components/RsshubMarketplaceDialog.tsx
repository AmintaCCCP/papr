import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { openUrl } from "@tauri-apps/plugin-opener";
import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useArticleActions } from "../hooks/articleActions";
import { useBackdropClose } from "../hooks/useBackdropClose";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { errorText } from "../lib/errors";
import { isComposingKey } from "../lib/ime";
import { NO_AUTOCORRECT } from "../lib/inputProps";
import { renderRsshubMarkdown } from "../lib/markdown";
import { registerOverlayEscape } from "../lib/overlay";
import {
  catalogCategories,
  catalogHits,
  concretePath,
  extractParams,
  filterHits,
  formatNamespaceDomain,
  groupHitsByNamespace,
  paramsFromExample,
  parseCatalog,
  parseEnvJson,
  type RsshubHit,
  requiredEnv,
  resolveRouteSite,
} from "../lib/rsshub";
import { reportError } from "../toast";
import type { RsshubRouteRow } from "../types";
import ConfirmDialog from "./ConfirmDialog";
import Icon from "./Icon";
import { Toggle } from "./SettingsControls";
import { ListSkeleton, StateView } from "./StateView";

interface Props {
  onClose: () => void;
  onToast: (msg: string) => void;
  /** Jump to the settings page's engine card — the route detail's
   *  "install the browser engine" action for requirePuppeteer routes when
   *  the installed engine has no bundled browser. */
  onOpenEngineSettings: () => void;
}

/**
 * Reusable RSSHub marketplace panel (Market + Installed sub-views) embedded in
 * both the unified Add Source modal and the standalone RsshubMarketplaceDialog.
 */
export function RsshubMarketplacePanel({
  folderId = null,
  onToast,
  onOpenEngineSettings,
  inlineTabs = false,
}: {
  folderId?: number | null;
  onToast: (msg: string) => void;
  onOpenEngineSettings: () => void;
  /** When true, render Market / Installed as a compact segmented sub-toggle
   *  inline inside the toolbar rather than a separate chip strip below the
   *  dialog header. */
  inlineTabs?: boolean;
}) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<"market" | "installed">("market");
  const installed = useQuery({
    queryKey: ["rsshub-routes"],
    queryFn: api.rsshubRoutesInstalled,
  });
  const installedCount = installed.data?.length ?? 0;

  const subToggle = inlineTabs ? (
    <div className="seg rsshub-sub-seg" role="tablist">
      <button
        type="button"
        role="tab"
        aria-selected={tab === "market"}
        className={`seg-btn${tab === "market" ? " active" : ""}`}
        onClick={() => setTab("market")}
      >
        {t("settings.rsshub.tabMarket")}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={tab === "installed"}
        className={`seg-btn${tab === "installed" ? " active" : ""}`}
        onClick={() => setTab("installed")}
      >
        {t("settings.rsshub.tabInstalled")}
        {installedCount > 0 && ` (${installedCount})`}
      </button>
    </div>
  ) : (
    <div className="rsshub-tabs" role="tablist">
      <button
        type="button"
        role="tab"
        aria-selected={tab === "market"}
        className={`explore-chip${tab === "market" ? " active" : ""}`}
        onClick={() => setTab("market")}
      >
        {t("settings.rsshub.tabMarket")}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={tab === "installed"}
        className={`explore-chip${tab === "installed" ? " active" : ""}`}
        onClick={() => setTab("installed")}
      >
        {t("settings.rsshub.tabInstalled")}
        {installedCount > 0 && (
          <span className="rsshub-tab-count">{installedCount}</span>
        )}
      </button>
    </div>
  );

  return (
    <>
      {!inlineTabs && subToggle}
      {tab === "market" ? (
        <MarketTab
          folderId={folderId}
          onToast={onToast}
          onOpenEngineSettings={onOpenEngineSettings}
          inlineToggle={inlineTabs ? subToggle : undefined}
        />
      ) : (
        <>
          {inlineTabs && (
            <div className="explore-toolbar rsshub-toolbar-inline">
              <span className="rsshub-installed-summary">
                {t("settings.rsshub.tabInstalled")}
                {installedCount > 0 ? ` (${installedCount})` : ""}
              </span>
              {subToggle}
            </div>
          )}
          <InstalledTab onToast={onToast} />
        </>
      )}
    </>
  );
}

/**
 * The RSSHub route marketplace. Two tabs:
 *
 *  - Market: the bundled route catalog, filtered client-side (search box,
 *    category dropdown, heat order, NSFW hidden by default) with a detail
 *    pane for filling the route's parameters and environment variables
 *    before installing / subscribing.
 *  - Installed: the route registry — per-route enable toggle, environment
 *    editor and uninstall.
 *
 * Routes run through the bundled local engine; nothing here touches a
 * hosted RSSHub instance.
 */
export default function RsshubMarketplaceDialog({
  onClose,
  onToast,
  onOpenEngineSettings,
}: Props) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(dialogRef);

  // Escape closes the dialog from anywhere inside it. `isComposingKey`
  // skips the Escape that only cancels an IME candidate window (CJK input
  // mid-typing would otherwise tear the whole dialog down). An inner modal
  // (the env editor / the uninstall confirm) renders its own backdrop
  // inside this dialog — while one is up it owns Escape, so the outer
  // close stands down rather than tearing down both layers at once.
  useEffect(() => {
    const unregisterEscape = registerOverlayEscape(() => {
      if (dialogRef.current?.querySelector(".modal-backdrop")) return;
      onClose();
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || isComposingKey(e) || e.defaultPrevented) return;
      if (dialogRef.current?.querySelector(".modal-backdrop")) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      unregisterEscape();
    };
  }, [onClose]);

  return (
    <div
      className="modal-backdrop"
      data-papr-overlay="modal"
      {...useBackdropClose(onClose)}
    >
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: pre-existing accessibility pattern preserved during Biome adoption */}
      <div
        className="modal modal-explore"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="rsshub-dialog-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="explore-header">
          <div className="explore-header-text">
            <h2 id="rsshub-dialog-title">{t("settings.rsshub.marketTitle")}</h2>
            <p className="explore-sub">{t("settings.rsshub.marketSub")}</p>
          </div>
          <button
            type="button"
            className="explore-close"
            onClick={onClose}
            aria-label={t("common.close")}
            title={t("common.close")}
          >
            <Icon name="x" size={16} />
          </button>
        </div>
        <RsshubMarketplacePanel
          onToast={onToast}
          onOpenEngineSettings={onOpenEngineSettings}
        />
      </div>
    </div>
  );
}

/* ── market tab ─────────────────────────────────────────────── */

/** The installed engine's flavor decides whether requirePuppeteer routes are
 *  installable: the browser flavor (Patchright Chromium installed in Settings)
 *  supports headless browser routes, while the standard one gates them. Shared
 *  by the row badges and the route detail; cached under the same key the
 *  settings dialog uses, so updating the engine in settings updates here. */
function useEngineFlavor() {
  const engine = useQuery({
    queryKey: ["rsshub-engine"],
    queryFn: api.engineStatus,
  });
  return engine.data?.info?.flavor === "browser";
}

function MarketTab({
  folderId,
  onToast,
  onOpenEngineSettings,
  inlineToggle,
}: {
  folderId: number | null;
  onToast: (msg: string) => void;
  onOpenEngineSettings: () => void;
  inlineToggle?: React.ReactNode;
}) {
  const { t } = useTranslation();
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<string | null>(null);
  const [hideNsfw, setHideNsfw] = useState(true);
  const [selected, setSelected] = useState<RsshubHit | null>(null);
  const browserEngine = useEngineFlavor();

  const catalog = useQuery({
    queryKey: ["rsshub-catalog"],
    queryFn: api.rsshubMarketplaceCatalog,
    // The catalog is a compile-time constant bundled into the binary — it
    // never goes stale within a session.
    staleTime: Infinity,
    select: parseCatalog,
  });
  const installed = useQuery({
    queryKey: ["rsshub-routes"],
    queryFn: api.rsshubRoutesInstalled,
  });

  const hits = useMemo(
    () => catalogHits(catalog.data ?? { generatedAt: "", namespaces: {} }),
    [catalog.data],
  );
  const filtered = useMemo(
    () => filterHits(hits, { query: search, category, hideNsfw }),
    [hits, search, category, hideNsfw],
  );
  const rows = useMemo(() => groupHitsByNamespace(filtered), [filtered]);
  const categories = useMemo(
    () =>
      catalogCategories(catalog.data ?? { generatedAt: "", namespaces: {} }),
    [catalog.data],
  );

  const installedPaths = useMemo(
    () => new Set((installed.data ?? []).map((r) => r.routePath)),
    [installed.data],
  );

  // Virtualized route list — the catalog has thousands of routes.
  const scrollRef = useRef<HTMLDivElement>(null);
  const virt = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => (rows[index]?.kind === "group" ? 44 : 66),
    getItemKey: (index) => {
      const row = rows[index];
      if (!row) return index;
      if (row.kind === "group") {
        const next = rows[index + 1];
        return `g:${row.namespace}:${next?.kind === "route" ? next.hit.routePath : index}`;
      }
      return `r:${row.hit.routePath}`;
    },
    overscan: 10,
  });

  return (
    <>
      <div
        className={`explore-toolbar${inlineToggle ? " rsshub-toolbar-inline" : ""}`}
      >
        <div className="rsshub-toolbar-controls">
          <div className="explore-search">
            <Icon name="search" size={14} />
            <input
              type="text"
              placeholder={t("settings.rsshub.searchPlaceholder")}
              aria-label={t("settings.rsshub.searchPlaceholder")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              {...NO_AUTOCORRECT}
            />
          </div>
          <div className="rsshub-filters">
            <select
              className="s-select"
              aria-label={t("settings.rsshub.category")}
              value={category ?? ""}
              onChange={(e) => setCategory(e.target.value || null)}
            >
              <option value="">{t("settings.rsshub.allCategories")}</option>
              {categories.map(({ tag, count }) => (
                <option key={tag} value={tag}>
                  {`${tag} (${count})`}
                </option>
              ))}
            </select>
            <label className="rsshub-nsfw">
              <input
                type="checkbox"
                checked={hideNsfw}
                onChange={(e) => setHideNsfw(e.target.checked)}
              />
              {t("settings.rsshub.hideNsfw")}
            </label>
          </div>
        </div>
        {inlineToggle}
      </div>
      <div className="rsshub-body">
        <div className="rsshub-list" ref={scrollRef}>
          {catalog.isLoading && (
            <ListSkeleton
              rows={6}
              variant="compact"
              ariaLabel={t("settings.rsshub.loading")}
            />
          )}
          {catalog.isError && (
            <StateView
              variant="error"
              compact
              title={t("settings.rsshub.loadError")}
              action={{
                label: t("common.retry"),
                icon: "refresh",
                onClick: () => void catalog.refetch(),
                disabled: catalog.isFetching,
              }}
            />
          )}
          {catalog.isSuccess && rows.length === 0 && (
            <StateView
              variant="empty"
              compact
              icon="search"
              title={t("settings.rsshub.noResults")}
              action={
                search.trim() !== "" || category !== null
                  ? {
                      label: t("common.resetFilters"),
                      onClick: () => {
                        setSearch("");
                        setCategory(null);
                      },
                    }
                  : undefined
              }
            />
          )}
          {catalog.isSuccess && rows.length > 0 && (
            <div
              style={{
                height: virt.getTotalSize(),
                position: "relative",
                width: "100%",
              }}
            >
              {virt.getVirtualItems().map((vi) => {
                const row = rows[vi.index];
                if (row.kind === "group") {
                  const domain = formatNamespaceDomain(row.namespaceUrl);
                  return (
                    <div
                      key={vi.key}
                      ref={virt.measureElement}
                      data-index={vi.index}
                      className={`rsshub-group-slot${vi.index === 0 ? " is-first" : ""}`}
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: "100%",
                        transform: `translateY(${vi.start}px)`,
                      }}
                    >
                      <div className="rsshub-group-header">
                        <span className="rsshub-group-name">
                          {row.namespaceName}
                        </span>
                        {domain && (
                          <span className="rsshub-group-domain">{domain}</span>
                        )}
                        <span className="rsshub-group-count">
                          {t(
                            row.count === 1
                              ? "settings.rsshub.routeCountOne"
                              : "settings.rsshub.routeCount",
                            { count: row.count },
                          )}
                        </span>
                      </div>
                    </div>
                  );
                }
                const { hit } = row;
                const isInstalled = installedPaths.has(hit.routePath);
                const active = selected?.routePath === hit.routePath;
                return (
                  <button
                    type="button"
                    key={vi.key}
                    ref={virt.measureElement}
                    data-index={vi.index}
                    className={`rsshub-row${active ? " active" : ""}`}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      transform: `translateY(${vi.start}px)`,
                    }}
                    onClick={() => setSelected(hit)}
                  >
                    <span className="rsshub-row-main">
                      <span className="rsshub-row-title">
                        {hit.route.name || hit.routePath}
                        {isInstalled && (
                          <Icon name="check" size={12} color="var(--success)" />
                        )}
                      </span>
                      <span className="rsshub-row-path">{hit.routePath}</span>
                    </span>
                    <span className="rsshub-row-meta">
                      <span className="rsshub-ns">{hit.namespaceName}</span>
                      {requiredEnv(hit.route.features).length > 0 && (
                        <Icon name="settings" size={12} color="var(--muted)" />
                      )}
                      {hit.route.features.antiCrawler && (
                        <Icon name="info" size={12} color="var(--muted)" />
                      )}
                      {/* Same condition the detail pane gates install on —
                          with the browser engine these routes are ordinary
                          routes, so no badge. */}
                      {hit.route.features.requirePuppeteer &&
                        !browserEngine && (
                          <span className="rsshub-unsupported">
                            {t("settings.rsshub.unsupported")}
                          </span>
                        )}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
        {selected && (
          <RouteDetail
            hit={selected}
            folderId={folderId}
            onToast={onToast}
            browserEngine={browserEngine}
            onOpenEngineSettings={onOpenEngineSettings}
          />
        )}
      </div>
    </>
  );
}

/** Open external links inside RSSHub Markdown descriptions via Tauri's opener
 *  instead of navigating the webview in place. */
function rsshubLinkClick(e: React.MouseEvent) {
  const link = (e.target as HTMLElement).closest("a");
  if (!link) return;
  const href = link.getAttribute("href");
  if (!href) return;
  e.preventDefault();
  if (/^(https?:|mailto:)/i.test(link.href)) {
    openUrl(link.href).catch(() => {});
  }
}

const RsshubMarkdown = memo(function RsshubMarkdown({
  content,
  className,
}: {
  content: string;
  className: string;
}) {
  const html = useMemo(() => renderRsshubMarkdown(content), [content]);
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: delegated external link click handler matching AIChatPanel/AIBriefingView
    // biome-ignore lint/a11y/noStaticElementInteractions: delegated external link click handler matching AIChatPanel/AIBriefingView
    <div
      className={`rsshub-md ${className}`}
      onClick={rsshubLinkClick}
      // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized HTML content rendered intentionally
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});

/** Only use short single-line text as an `<input>` placeholder; multi-line
 *  Markdown tables/docs belong in the rendered description below the input. */
function inputPlaceholder(text: string | null | undefined): string {
  if (!text) return "";
  const trimmed = text.trim();
  if (trimmed.includes("\n") || trimmed.includes("|")) return "";
  return trimmed;
}

/** The detail pane: description, parameter form, environment form, and the
 *  install / install-and-subscribe / test actions. */
function RouteDetail({
  hit,
  folderId,
  onToast,
  browserEngine,
  onOpenEngineSettings,
}: {
  hit: RsshubHit;
  folderId: number | null;
  onToast: (msg: string) => void;
  browserEngine: boolean;
  onOpenEngineSettings: () => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const actions = useArticleActions();
  const idPrefix = useId();

  const params = useMemo(() => extractParams(hit.routePath), [hit.routePath]);
  const [paramValues, setParamValues] = useState<Record<string, string>>({});
  const [envValues, setEnvValues] = useState<Record<string, string>>({});
  // Reset the forms when a different route is selected; the example URL
  // prefills the parameters it can.
  useEffect(() => {
    setParamValues(paramsFromExample(hit.routePath, hit.route.example));
    setEnvValues({});
  }, [hit.routePath, hit.route.example]);

  const installed = useQuery({
    queryKey: ["rsshub-routes"],
    queryFn: api.rsshubRoutesInstalled,
  });
  const feeds = useQuery({ queryKey: ["feeds"], queryFn: api.listFeeds });
  const isInstalled = (installed.data ?? []).some(
    (r) => r.routePath === hit.routePath,
  );

  const concrete = concretePath(hit.routePath, paramValues);
  const subscribeUrl = concrete ? `rsshub://${concrete}` : null;
  const alreadySubscribed =
    subscribeUrl != null &&
    (feeds.data ?? []).some((f) => f.feedUrl === subscribeUrl);
  const envItems = requiredEnv(hit.route.features);
  // A requirePuppeteer route runs only when the installed engine bundles the
  // headless Chromium (the browser flavor). With it, the route is an
  // ordinary route — same install/test/subscribe flow.
  const unsupported = hit.route.features.requirePuppeteer && !browserEngine;

  const install = useMutation({
    mutationFn: async (alsoSubscribe: boolean) => {
      if (!concrete) throw new Error("missing parameters");
      await api.rsshubRouteInstall(hit.routePath);
      if (envItems.length > 0) {
        await api.rsshubRouteSetEnv(hit.routePath, cleanEnv(envValues));
      }
      if (!alsoSubscribe) return null;
      return api.addFeed(`rsshub://${concrete}`, folderId);
    },
    onSuccess: (feed, alsoSubscribe) => {
      qc.invalidateQueries({ queryKey: ["rsshub-routes"] });
      if (alsoSubscribe && feed) {
        actions.refreshAfterBulk();
        onToast(t("settings.rsshub.subscribedToast", { title: feed.title }));
      } else {
        onToast(t("settings.rsshub.installedToast"));
      }
    },
    onError: (e) => reportError(e),
  });

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [testOk, setTestOk] = useState(false);
  const runTest = async () => {
    if (!concrete || testing) return;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.rsshubTestRoute(concrete);
      setTestOk(true);
      setTestResult(t("settings.rsshub.testOk", { count: res.articleCount }));
    } catch (e) {
      setTestOk(false);
      setTestResult(errorText(e));
    } finally {
      setTesting(false);
    }
  };

  const siteDomain = formatNamespaceDomain(hit.namespaceUrl);

  return (
    <aside
      className="rsshub-detail"
      aria-label={hit.route.name || hit.routePath}
    >
      <div className="rsshub-detail-head">
        <div className="rsshub-detail-site">
          <span className="rsshub-ns">{hit.namespaceName}</span>
          {siteDomain && (
            <span className="rsshub-detail-domain">{siteDomain}</span>
          )}
        </div>
        <h3>{hit.route.name || hit.routePath}</h3>
      </div>
      {hit.route.description && (
        <RsshubMarkdown
          content={hit.route.description}
          className="rsshub-detail-desc"
        />
      )}
      {unsupported && (
        <p className="rsshub-detail-warn">
          <Icon name="alert" size={13} />
          {t("settings.rsshub.unsupportedDesc")}
          <button
            type="button"
            className="s-btn"
            style={{ marginLeft: 8, verticalAlign: "middle" }}
            onClick={onOpenEngineSettings}
          >
            {t("settings.rsshub.unsupportedAction")}
          </button>
        </p>
      )}
      {hit.route.features.antiCrawler && (
        <p className="rsshub-detail-note">
          <Icon name="info" size={13} />
          {t("settings.rsshub.antiCrawlerNote")}
        </p>
      )}

      {params.length > 0 && (
        <div className="rsshub-form">
          <h4>{t("settings.rsshub.paramsTitle")}</h4>
          {params.map((p) => {
            const inputId = `${idPrefix}-param-${p.name}`;
            const paramDesc = hit.route.parameters?.[p.name];
            return (
              <div key={p.name} className="rsshub-field">
                <label htmlFor={inputId} className="rsshub-field-label">
                  {p.name}
                  {p.optional && (
                    <em className="rsshub-optional">
                      {t("settings.rsshub.optional")}
                    </em>
                  )}
                </label>
                <input
                  id={inputId}
                  value={paramValues[p.name] ?? ""}
                  onChange={(e) =>
                    setParamValues((v) => ({ ...v, [p.name]: e.target.value }))
                  }
                  placeholder={inputPlaceholder(paramDesc)}
                  {...NO_AUTOCORRECT}
                />
                {paramDesc && (
                  <RsshubMarkdown
                    content={paramDesc}
                    className="rsshub-field-hint"
                  />
                )}
              </div>
            );
          })}
        </div>
      )}

      {envItems.length > 0 && (
        <div className="rsshub-form">
          <h4>
            {t("settings.rsshub.envTitle")}
            <Icon name="settings" size={12} />
          </h4>
          {envItems.map((item) => {
            const inputId = `${idPrefix}-env-${item.name}`;
            return (
              <div key={item.name} className="rsshub-field">
                <label htmlFor={inputId} className="rsshub-field-label">
                  {item.name}
                  {item.optional && (
                    <em className="rsshub-optional">
                      {t("settings.rsshub.optional")}
                    </em>
                  )}
                </label>
                <input
                  id={inputId}
                  type="password"
                  value={envValues[item.name] ?? ""}
                  onChange={(e) =>
                    setEnvValues((v) => ({ ...v, [item.name]: e.target.value }))
                  }
                  placeholder={inputPlaceholder(item.description)}
                  {...NO_AUTOCORRECT}
                />
                {item.description && (
                  <RsshubMarkdown
                    content={item.description}
                    className="rsshub-field-hint"
                  />
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="rsshub-actions">
        <button
          type="button"
          className="s-btn"
          disabled={unsupported || testing || !concrete}
          onClick={runTest}
        >
          {t(testing ? "settings.rsshub.testing" : "settings.rsshub.test")}
        </button>
        <button
          type="button"
          className="s-btn"
          disabled={unsupported || install.isPending}
          onClick={() => install.mutate(false)}
        >
          {isInstalled ? (
            <>
              <Icon name="check" size={12} /> {t("settings.rsshub.installed")}
            </>
          ) : (
            <>
              <Icon name="plus" size={12} /> {t("settings.rsshub.install")}
            </>
          )}
        </button>
        <button
          type="button"
          className="s-btn primary"
          disabled={
            unsupported || install.isPending || !concrete || alreadySubscribed
          }
          onClick={() => install.mutate(true)}
        >
          {alreadySubscribed ? (
            <>
              <Icon name="check" size={12} /> {t("settings.rsshub.subscribed")}
            </>
          ) : (
            <>
              <Icon name="rss" size={12} />
              {t("settings.rsshub.installAndSubscribe")}
            </>
          )}
        </button>
      </div>
      {!concrete && !unsupported && (
        <p className="rsshub-field-hint">
          {t("settings.rsshub.missingParams")}
        </p>
      )}
      {testResult && (
        <p
          className="rsshub-field-hint"
          style={{
            color: testOk ? "var(--success)" : "var(--danger)",
          }}
        >
          {testResult}
        </p>
      )}
      {subscribeUrl && (
        <p className="rsshub-field-hint rsshub-url">{subscribeUrl}</p>
      )}
    </aside>
  );
}

/** Strip blank keys/values so a half-filled form never persists noise. */
function cleanEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (k.trim() !== "" && v.trim() !== "") out[k.trim()] = v.trim();
  }
  return out;
}

/* ── installed tab ──────────────────────────────────────────── */

function InstalledTab({ onToast }: { onToast: (msg: string) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const installed = useQuery({
    queryKey: ["rsshub-routes"],
    queryFn: api.rsshubRoutesInstalled,
  });
  const catalog = useQuery({
    queryKey: ["rsshub-catalog"],
    queryFn: api.rsshubMarketplaceCatalog,
    staleTime: Infinity,
    select: parseCatalog,
  });
  const [editing, setEditing] = useState<RsshubRouteRow | null>(null);
  const [removing, setRemoving] = useState<RsshubRouteRow | null>(null);

  const toggle = useMutation({
    mutationFn: (r: RsshubRouteRow) =>
      api.rsshubRouteSetEnabled(r.routePath, !r.enabled),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["rsshub-routes"] }),
    onError: (e) => reportError(e),
  });
  const remove = useMutation({
    mutationFn: (r: RsshubRouteRow) => api.rsshubRouteUninstall(r.routePath),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["rsshub-routes"] });
      onToast(t("settings.rsshub.uninstalledToast"));
    },
    onError: (e) => reportError(e),
  });

  const rows = installed.data ?? [];

  return (
    <div className="rsshub-body">
      <div className="rsshub-list rsshub-installed">
        {installed.isLoading && (
          <ListSkeleton
            rows={4}
            variant="compact"
            ariaLabel={t("settings.rsshub.loading")}
          />
        )}
        {installed.isError && (
          <StateView
            variant="error"
            compact
            title={t("settings.rsshub.installedLoadError")}
            action={{
              label: t("common.retry"),
              icon: "refresh",
              onClick: () => void installed.refetch(),
              disabled: installed.isFetching,
            }}
          />
        )}
        {installed.isSuccess && rows.length === 0 && (
          <StateView
            variant="empty"
            compact
            icon="rss"
            title={t("settings.rsshub.noInstalled")}
          />
        )}
        {rows.map((r) => {
          const site = resolveRouteSite(catalog.data, r.routePath);
          const dateStr = t("settings.rsshub.installedAt", {
            date: r.installedAt.slice(0, 10),
          });
          return (
            <div key={r.routePath} className="rsshub-row static">
              <span className="rsshub-row-main">
                <span className="rsshub-row-title">
                  {site.routeName || r.routePath}
                </span>
                <span className="rsshub-row-path">
                  {site.routeName ? `${r.routePath} · ${dateStr}` : dateStr}
                </span>
              </span>
              <span className="rsshub-row-meta">
                {site.namespaceName && (
                  <span className="rsshub-ns">{site.namespaceName}</span>
                )}
                <button
                  type="button"
                  className="icon-btn"
                  title={t("settings.rsshub.editEnv")}
                  onClick={() => setEditing(r)}
                >
                  <Icon name="settings" size={13} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  title={t("settings.rsshub.uninstall")}
                  onClick={() => setRemoving(r)}
                >
                  <Icon name="trash" size={13} />
                </button>
                <Toggle
                  checked={r.enabled}
                  onChange={() => toggle.mutate(r)}
                  className="rsshub-toggle"
                  aria-label={`${r.routePath} — ${t("settings.rsshub.enabled")}`}
                />
              </span>
            </div>
          );
        })}
      </div>
      {editing && (
        <EnvEditorModal
          route={editing}
          onClose={() => setEditing(null)}
          onToast={onToast}
        />
      )}
      {removing && (
        <ConfirmDialog
          title={t("settings.rsshub.uninstall")}
          message={t("settings.rsshub.uninstallConfirm", {
            path: removing.routePath,
          })}
          confirmLabel={t("settings.rsshub.uninstall")}
          onConfirm={() => remove.mutate(removing)}
          onClose={() => setRemoving(null)}
        />
      )}
    </div>
  );
}

/** The per-route environment variable editor (installed tab's gear). Rows
 *  for the stored variables plus an add-row; saves the whole map. */
function EnvEditorModal({
  route,
  onClose,
  onToast,
}: {
  route: RsshubRouteRow;
  onClose: () => void;
  onToast: (msg: string) => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(dialogRef);
  const [rows, setRows] = useState<{ key: string; value: string }[]>(
    Object.entries(parseEnvJson(route.envJson)).map(([key, value]) => ({
      key,
      value,
    })),
  );

  useEffect(() => {
    const unregisterEscape = registerOverlayEscape(onClose);
    const onKey = (e: KeyboardEvent) => {
      // The inner-most modal: close only itself. The `isComposingKey` guard
      // skips the Escape that merely cancels an IME candidate window.
      if (e.key !== "Escape" || isComposingKey(e) || e.defaultPrevented) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      unregisterEscape();
    };
  }, [onClose]);

  const save = () => {
    const env: Record<string, string> = {};
    for (const { key, value } of rows) {
      if (key.trim() !== "" && value.trim() !== "") {
        env[key.trim()] = value.trim();
      }
    }
    api
      .rsshubRouteSetEnv(route.routePath, env)
      .then(() => {
        qc.invalidateQueries({ queryKey: ["rsshub-routes"] });
        onToast(t("settings.rsshub.envSaved"));
        onClose();
      })
      .catch((e) => reportError(e));
  };

  return (
    <div
      className="modal-backdrop"
      data-papr-overlay="modal"
      {...useBackdropClose(onClose)}
    >
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: pre-existing accessibility pattern preserved during Biome adoption */}
      <div
        className="modal"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="rsshub-env-title"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="rsshub-env-title">{t("settings.rsshub.editEnvTitle")}</h2>
        <p className="modal-hint">{t("settings.rsshub.editEnvHint")}</p>
        {rows.map((row, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: pre-existing static/ordered list key preserved during Biome adoption
          <div key={i} className="rsshub-env-row">
            <input
              value={row.key}
              placeholder={t("settings.rsshub.envName")}
              aria-label={t("settings.rsshub.envName")}
              onChange={(e) =>
                setRows((rs) =>
                  rs.map((r, j) =>
                    j === i ? { ...r, key: e.target.value } : r,
                  ),
                )
              }
              spellCheck={false}
            />
            <input
              value={row.value}
              placeholder={t("settings.rsshub.envValue")}
              aria-label={t("settings.rsshub.envValue")}
              type="password"
              onChange={(e) =>
                setRows((rs) =>
                  rs.map((r, j) =>
                    j === i ? { ...r, value: e.target.value } : r,
                  ),
                )
              }
              spellCheck={false}
            />
            <button
              type="button"
              className="icon-btn"
              title={t("settings.rsshub.envRemove")}
              onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))}
            >
              <Icon name="x" size={13} />
            </button>
          </div>
        ))}
        <button
          type="button"
          className="s-btn"
          onClick={() => setRows((rs) => [...rs, { key: "", value: "" }])}
        >
          <Icon name="plus" size={12} /> {t("settings.rsshub.envAdd")}
        </button>
        <div
          style={{
            display: "flex",
            gap: 8,
            justifyContent: "flex-end",
            marginTop: 16,
          }}
        >
          <button type="button" className="s-btn primary" onClick={save}>
            {t("common.save")}
          </button>
          <button type="button" className="s-btn" onClick={onClose}>
            {t("common.cancel")}
          </button>
        </div>
      </div>
    </div>
  );
}
