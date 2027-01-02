import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useArticleActions } from "../hooks/articleActions";
import { useBackdropClose } from "../hooks/useBackdropClose";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { errorCode, errorText, persistedErrorText } from "../lib/errors";
import { flattenFoldersWithPath } from "../lib/folderTree";
import { NO_AUTOCORRECT } from "../lib/inputProps";
import { registerOverlayEscape } from "../lib/overlay";
import type {
  ClipUrlResult,
  CustomScriptConfig,
  CustomScriptPreviewResponse,
  DiscoveryResult,
  FoloListPreview,
  HtmlPreviewResponse,
  HtmlSelectorRecipe,
  HtmlSelectorSuggestion,
  LocalDocImportItem,
  PodcastSearchResult,
} from "../types";
import CustomScriptGuide from "./CustomScriptGuide";
import { ExplorePanel } from "./ExploreDialog";
import FeedPreviewList from "./FeedPreviewList";
import FeedQuickPreviewPopover from "./FeedQuickPreviewPopover";
import HtmlSelectorFields, {
  type HtmlSelectorField,
} from "./HtmlSelectorFields";
import Icon from "./Icon";
import { RsshubMarketplacePanel } from "./RsshubMarketplaceDialog";

/** Which kind of source the unified Add Source dialog is currently showing. */
export type AddSourceTab =
  | "feed"
  | "podcasts"
  | "explore"
  | "rsshub"
  | "newsletter"
  | "import"
  | "local"
  | "clip"
  | "webpage"
  | "script";

interface Props {
  onClose: () => void;
  onToast: (msg: string) => void;
  /** Feed URL to prefill the feed tab with — set by a `papr://` deep link. */
  initialUrl?: string;
  /** Which tab to open initially (deep links with `initialUrl` always force `"feed"`). */
  initialTab?: AddSourceTab;
  /** Open a newly imported or clipped article directly in the reader. */
  onOpenArticle?: (articleId: number) => void;
  /** Jump to Settings → Parsers where the local RSSHub browser engine is managed. */
  onOpenEngineSettings?: () => void;
}

/** Parse a strict integer within [min, max]; returns null when invalid. */
function parseStrictIntInRange(
  raw: string,
  min: number,
  max: number,
): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < min || n > max) return null;
  return n;
}

/** Unified Add Source modal: Feed / URL, Explore, RSSHub, Newsletter, and Import. */
export default function AddFeedDialog({
  onClose,
  onToast,
  initialUrl,
  initialTab,
  onOpenArticle,
  onOpenEngineSettings,
}: Props) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const actions = useArticleActions();
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(dialogRef);
  const [tab, setTab] = useState<AddSourceTab>(
    initialUrl ? "feed" : (initialTab ?? "feed"),
  );

  // ── feed tab state ──
  const [url, setUrl] = useState(initialUrl ?? "");
  // Track whether `url` came from a `papr://subscribe` deep link and has not
  // yet been explicitly edited by the user; suppresses automatic live page
  // scraping via `searchFeedDirectory` until user interaction.
  const [urlFromDeepLink, setUrlFromDeepLink] = useState(Boolean(initialUrl));
  const [folderId, setFolderId] = useState<number | null>(null);
  const [feedPreviewTarget, setFeedPreviewTarget] = useState<{
    feedUrl: string;
    title?: string | null;
    siteUrl?: string | null;
  } | null>(null);
  const folders = useQuery({ queryKey: ["folders"], queryFn: api.listFolders });
  const feedsQuery = useQuery({ queryKey: ["feeds"], queryFn: api.listFeeds });
  const subscribedUrls = useMemo(
    () => new Set((feedsQuery.data ?? []).map((f) => f.feedUrl)),
    [feedsQuery.data],
  );
  const isZh = i18n.language.toLowerCase().startsWith("zh");
  const previewContentLabel = isZh ? "预览内容" : "Preview";
  const previewShortLabel = isZh ? "预览" : "Preview";

  // A `papr://subscribe` deep link can arrive while the dialog is already
  // open (the user opened it manually first). `useState(initialUrl)` only
  // reads the prop on mount, so without this the new feed URL would be
  // silently dropped. Sync prop changes into the input and surface the feed
  // tab so the prefilled URL is visible.
  useEffect(() => {
    if (initialUrl) {
      setUrl(initialUrl);
      setUrlFromDeepLink(true);
      setTab("feed");
    } else if (initialTab) {
      setTab(initialTab);
    }
  }, [initialUrl, initialTab]);

  // ── discovery (feature F6): debounced search of the curated directory
  // plus a live page scrape when the query looks like a URL. ──
  const [debounced, setDebounced] = useState("");
  useEffect(() => {
    if (urlFromDeepLink) {
      setDebounced("");
      return;
    }
    const handle = window.setTimeout(() => setDebounced(url.trim()), 280);
    return () => window.clearTimeout(handle);
  }, [url, urlFromDeepLink]);

  const discovery = useQuery({
    queryKey: ["discover", debounced, i18n.language],
    queryFn: () => api.searchFeedDirectory(debounced, i18n.language),
    // Only search once there's a meaningful user-entered query; never
    // auto-scrape an unconfirmed deep-link URL.
    enabled: tab === "feed" && !urlFromDeepLink && debounced.length >= 2,
    staleTime: 60_000,
  });

  // ── podcast discovery tab state (iTunes Search API) ──
  const [podcastQuery, setPodcastQuery] = useState("");
  const [debouncedPodcast, setDebouncedPodcast] = useState("");
  useEffect(() => {
    const handle = window.setTimeout(
      () => setDebouncedPodcast(podcastQuery.trim()),
      280,
    );
    return () => window.clearTimeout(handle);
  }, [podcastQuery]);

  const podcastSearch = useQuery({
    queryKey: ["podcast-search", debouncedPodcast, i18n.language],
    queryFn: () => api.searchPodcasts(debouncedPodcast, i18n.language),
    enabled: tab === "podcasts" && debouncedPodcast.length >= 2,
    staleTime: 60_000,
  });

  // Group directory results by category; live page-scrape results (no
  // category) are kept in their own leading group.
  const grouped = useMemo(() => {
    const results = discovery.data ?? [];
    const scraped: DiscoveryResult[] = [];
    const byCategory = new Map<string, DiscoveryResult[]>();
    for (const r of results) {
      if (!r.fromDirectory || !r.category) {
        scraped.push(r);
      } else {
        const list = byCategory.get(r.category) ?? [];
        list.push(r);
        byCategory.set(r.category, list);
      }
    }
    return { scraped, byCategory };
  }, [discovery.data]);

  // ── newsletter tab state ──
  const [nlTitle, setNlTitle] = useState("");
  const [nlHost, setNlHost] = useState("");
  const [nlPort, setNlPort] = useState("993");
  const [nlUser, setNlUser] = useState("");
  const [nlPass, setNlPass] = useState("");
  const [nlFolder, setNlFolder] = useState("INBOX");

  // ── local files tab state ──
  const [localResults, setLocalResults] = useState<LocalDocImportItem[]>([]);
  const importLocalDocs = useMutation({
    mutationFn: async () => {
      const paths = await api.pickLocalDocuments();
      if (!paths || paths.length === 0) return null;
      return api.importLocalDocuments(paths, folderId);
    },
    onSuccess: (results) => {
      if (!results) return;
      setLocalResults(results);
      actions.refreshAfterBulk();
      void qc.invalidateQueries({ queryKey: ["feeds"] });
      void qc.invalidateQueries({ queryKey: ["articles"] });
      void qc.invalidateQueries({ queryKey: ["counts"] });
      const ok = results.filter((r) => !r.error).length;
      const failed = results.length - ok;
      if (ok > 0 && failed === 0) {
        onToast(t("localDocs.importedToast", { count: ok }));
      } else if (ok > 0) {
        onToast(t("localDocs.importedPartialToast", { ok, failed }));
      } else if (failed > 0) {
        onToast(t("localDocs.importFailedToast"));
      }
    },
  });

  // ── web clip tab state ──
  const [clipUrlInput, setClipUrlInput] = useState("");
  const [clipResult, setClipResult] = useState<ClipUrlResult | null>(null);
  const clipPage = useMutation({
    mutationFn: (targetUrl: string) => api.clipUrl(targetUrl),
    onSuccess: (res) => {
      setClipResult(res);
      setClipUrlInput("");
      actions.refreshAfterBulk();
      void qc.invalidateQueries({ queryKey: ["feeds"] });
      void qc.invalidateQueries({ queryKey: ["articles"] });
      void qc.invalidateQueries({ queryKey: ["counts"] });
      if (res.isFallbackBookmark) {
        onToast(t("clip.savedBookmarkToast", { title: res.title }));
      } else if (res.alreadyExisted) {
        onToast(t("clip.updatedToast", { title: res.title }));
      } else {
        onToast(t("clip.savedToast", { title: res.title }));
      }
    },
  });

  // ── web page (HTML selector) tab state ──
  const [htmlUrl, setHtmlUrl] = useState("");
  const [htmlTitle, setHtmlTitle] = useState("");
  const [htmlItemSel, setHtmlItemSel] = useState("");
  const [htmlTitleSel, setHtmlTitleSel] = useState("");
  const [htmlLinkSel, setHtmlLinkSel] = useState("");
  const [htmlLinkAttr, setHtmlLinkAttr] = useState("");
  const [htmlSummarySel, setHtmlSummarySel] = useState("");
  const [htmlDateSel, setHtmlDateSel] = useState("");
  const [htmlImageSel, setHtmlImageSel] = useState("");
  const [htmlPreview, setHtmlPreview] = useState<HtmlPreviewResponse | null>(
    null,
  );
  const [htmlRecipeDirty, setHtmlRecipeDirty] = useState(false);
  const htmlReqSeqRef = useRef(0);

  // ── custom script tab state ──
  const [scriptName, setScriptName] = useState("");
  const [scriptTitle, setScriptTitle] = useState("");
  const [scriptArgs, setScriptArgs] = useState("");
  const [scriptTimeout, setScriptTimeout] = useState("30");
  const [scriptPreview, setScriptPreview] =
    useState<CustomScriptPreviewResponse | null>(null);
  const [scriptConfigDirty, setScriptConfigDirty] = useState(false);
  const [scriptDirCopied, setScriptDirCopied] = useState(false);
  const scriptDirCopyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (scriptDirCopyTimerRef.current !== null) {
        window.clearTimeout(scriptDirCopyTimerRef.current);
      }
    };
  }, []);

  const copyScriptsDir = async (dir: string) => {
    try {
      if (!navigator.clipboard?.writeText) return;
      await navigator.clipboard.writeText(dir);
      setScriptDirCopied(true);
      if (scriptDirCopyTimerRef.current !== null) {
        window.clearTimeout(scriptDirCopyTimerRef.current);
      }
      scriptDirCopyTimerRef.current = window.setTimeout(() => {
        setScriptDirCopied(false);
        scriptDirCopyTimerRef.current = null;
      }, 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts; ignore silently.
    }
  };

  const customScripts = useQuery({
    queryKey: ["custom-scripts"],
    queryFn: () => api.listCustomScripts(),
    enabled: tab === "script",
  });

  useEffect(() => {
    const list = customScripts.data?.scripts ?? [];
    if (list.length > 0 && !scriptName) {
      setScriptName(list[0].name);
    }
  }, [customScripts.data?.scripts, scriptName]);

  const enableCustomScripts = useMutation({
    mutationFn: () => api.setSetting("custom_scripts_enabled", "true"),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["custom-scripts"] });
    },
  });

  const parsedNlPort = parseStrictIntInRange(nlPort, 1, 65535);
  const nlPortValid = parsedNlPort != null;
  const parsedScriptTimeout = parseStrictIntInRange(scriptTimeout, 1, 60);
  const scriptTimeoutValid = parsedScriptTimeout != null;

  const buildScriptConfig = (): CustomScriptConfig => ({
    scriptName: scriptName.trim(),
    args: scriptArgs.trim() || null,
    timeoutSecs: parsedScriptTimeout ?? 30,
  });

  const previewScript = useMutation({
    mutationFn: (config: CustomScriptConfig) =>
      api.previewCustomScriptFeed(config),
    onSuccess: (res) => {
      setScriptPreview(res);
      setScriptConfigDirty(false);
      if (!scriptTitle.trim() && res.feedTitle) {
        setScriptTitle(res.feedTitle);
      }
    },
    onError: () => {
      setScriptPreview(null);
    },
  });

  const addScriptFeed = useMutation({
    mutationFn: () =>
      api.addCustomScriptFeed(
        scriptTitle.trim() || null,
        buildScriptConfig(),
        folderId,
      ),
    onSuccess: (feed) => {
      actions.refreshAfterBulk();
      onToast(t("addFeed.subscribed", { title: feed.title }));
      onClose();
    },
  });

  const buildHtmlRecipe = (overrideUrl?: string): HtmlSelectorRecipe => ({
    targetUrl: (overrideUrl ?? htmlUrl).trim(),
    itemSelector: htmlItemSel.trim(),
    titleSelector: htmlTitleSel.trim(),
    linkSelector: htmlLinkSel.trim() || null,
    summarySelector: htmlSummarySel.trim() || null,
    dateSelector: htmlDateSel.trim() || null,
    imageSelector: htmlImageSel.trim() || null,
    linkAttr: htmlLinkAttr.trim() || null,
  });

  const applyHtmlRecipeFields = (recipe: HtmlSelectorRecipe) => {
    setHtmlUrl(recipe.targetUrl);
    setHtmlItemSel(recipe.itemSelector);
    setHtmlTitleSel(recipe.titleSelector);
    setHtmlLinkSel(recipe.linkSelector ?? "");
    setHtmlSummarySel(recipe.summarySelector ?? "");
    setHtmlDateSel(recipe.dateSelector ?? "");
    setHtmlImageSel(recipe.imageSelector ?? "");
    setHtmlLinkAttr(recipe.linkAttr ?? "");
  };

  const previewHtml = useMutation({
    mutationFn: (req: {
      url: string;
      recipe: HtmlSelectorRecipe | null;
      seq: number;
    }) =>
      api
        .previewHtmlSelectorFeed(req.url, req.recipe)
        .then((res) => ({ res, seq: req.seq, wasAuto: req.recipe === null })),
    onSuccess: ({ res, seq, wasAuto }) => {
      if (htmlReqSeqRef.current !== seq) return;
      setHtmlPreview(res);
      setHtmlRecipeDirty(false);
      if (wasAuto && res.recipe) {
        applyHtmlRecipeFields(res.recipe);
      } else if (res.docUrl && !htmlUrl.trim()) {
        setHtmlUrl(res.docUrl);
      }
      if (!htmlTitle.trim() && res.pageTitle) {
        setHtmlTitle(res.pageTitle);
      }
    },
    onError: (_err, req) => {
      if (htmlReqSeqRef.current !== req.seq) return;
      setHtmlPreview(null);
    },
  });

  const addHtmlFeed = useMutation({
    mutationFn: () =>
      api.addHtmlSelectorFeed(
        htmlTitle.trim() || null,
        buildHtmlRecipe(),
        folderId,
      ),
    onSuccess: (feed) => {
      actions.refreshAfterBulk();
      onToast(t("addFeed.subscribed", { title: feed.title }));
      onClose();
    },
  });

  const runHtmlPreview = (
    targetUrl: string,
    recipe: HtmlSelectorRecipe | null,
  ) => {
    const trimmed = targetUrl.trim();
    if (!trimmed) return;
    const seq = htmlReqSeqRef.current + 1;
    htmlReqSeqRef.current = seq;
    addHtmlFeed.reset();
    previewHtml.mutate({ url: trimmed, recipe, seq });
  };

  const openHtmlBuilder = (targetUrl: string) => {
    setHtmlUrl(targetUrl);
    setHtmlTitle("");
    setHtmlItemSel("");
    setHtmlTitleSel("");
    setHtmlLinkSel("");
    setHtmlLinkAttr("");
    setHtmlSummarySel("");
    setHtmlDateSel("");
    setHtmlImageSel("");
    setHtmlPreview(null);
    setHtmlRecipeDirty(false);
    setTab("webpage");
    runHtmlPreview(targetUrl, null);
  };

  const applySuggestion = (s: HtmlSelectorSuggestion) => {
    const nextRecipe: HtmlSelectorRecipe = {
      targetUrl: (htmlPreview?.docUrl || htmlUrl).trim(),
      itemSelector: s.itemSelector,
      titleSelector: s.titleSelector,
      linkSelector: s.linkSelector,
      summarySelector: s.summarySelector,
      dateSelector: s.dateSelector,
      imageSelector: s.imageSelector,
      linkAttr: htmlLinkAttr.trim() || null,
    };
    applyHtmlRecipeFields(nextRecipe);
    runHtmlPreview(nextRecipe.targetUrl, nextRecipe);
  };

  const handleHtmlSelectorChange = (
    field: HtmlSelectorField,
    value: string,
  ) => {
    switch (field) {
      case "itemSelector":
        setHtmlItemSel(value);
        break;
      case "titleSelector":
        setHtmlTitleSel(value);
        break;
      case "linkSelector":
        setHtmlLinkSel(value);
        break;
      case "linkAttr":
        setHtmlLinkAttr(value);
        break;
      case "summarySelector":
        setHtmlSummarySel(value);
        break;
      case "dateSelector":
        setHtmlDateSel(value);
        break;
      case "imageSelector":
        setHtmlImageSel(value);
        break;
    }
    setHtmlRecipeDirty(true);
    addHtmlFeed.reset();
  };

  const add = useMutation({
    mutationFn: (target: string) => api.addFeed(target, folderId),
    onSuccess: (feed) => {
      // Adding a feed touches only the article-bearing caches — refreshing
      // unrelated ones (AI summaries, settings, storage) is wasted work.
      actions.refreshAfterBulk();
      onToast(t("addFeed.subscribed", { title: feed.title }));
      onClose();
    },
  });

  const [subscribedPodcastUrls, setSubscribedPodcastUrls] = useState<
    Set<string>
  >(() => new Set());
  const podcastAdd = useMutation({
    mutationFn: (target: string) => api.addFeed(target, folderId),
    onSuccess: (feed, target) => {
      actions.refreshAfterBulk();
      onToast(t("addFeed.subscribed", { title: feed.title }));
      setSubscribedPodcastUrls((prev) => {
        const next = new Set(prev);
        next.add(target);
        if (feed.feedUrl) next.add(feed.feedUrl);
        return next;
      });
    },
  });

  const selectTab = (nextTab: AddSourceTab) => {
    setTab(nextTab);
    setFeedPreviewTarget(null);
    add.reset();
    podcastAdd.reset();
  };

  const addNewsletter = useMutation({
    mutationFn: () =>
      api.addNewsletterSource({
        title: nlTitle.trim() || null,
        host: nlHost.trim(),
        port: parsedNlPort ?? 993,
        username: nlUser.trim(),
        password: nlPass,
        folder: nlFolder.trim() || "INBOX",
      }),
    onSuccess: (feed) => {
      actions.refreshAfterBulk();
      onToast(t("addFeed.subscribed", { title: feed.title }));
      onClose();
    },
  });

  // ── import tab state (OPML file + Folo shared list) ──
  const opmlFileRef = useRef<HTMLInputElement>(null);
  const importOpml = useMutation({
    mutationFn: async (file: File) => api.importOpml(await file.text()),
    onSuccess: (count) => {
      actions.refreshAfterBulk();
      void qc.invalidateQueries();
      onToast(t("settings.subscriptions.opmlImported", { count }));
      onClose();
    },
  });

  const [foloUrl, setFoloUrl] = useState("");
  // Rewrite `rsshub://twitter/user/*` to the native X parser — on by
  // default, since this fork's X parser only needs its own credentials while
  // RSSHub's Twitter routes need extra environment variables.
  const [foloMapTwitter, setFoloMapTwitter] = useState(true);
  const [foloPreview, setFoloPreview] = useState<FoloListPreview | null>(null);
  // Identity of the request currently allowed to land. TanStack mutations
  // settle whenever the response arrives — if the user retyped the URL or
  // flipped the mapping while a fetch was in flight, that response describes
  // inputs the form no longer holds, so it must be dropped, not rendered
  // (otherwise the card would show list A under input B, and a non-empty
  // preview would block ever fetching B).
  const foloReqRef = useRef<{ url: string; mapTwitter: boolean } | null>(null);

  // The preview is fetched on demand (button / Enter), not while typing —
  // each call hits Folo's API, and the import only ever runs against a
  // preview the user has actually seen.
  const fetchPreview = useMutation({
    mutationFn: (req: { url: string; mapTwitter: boolean }) => {
      foloReqRef.current = req;
      return api
        .fetchFoloList(req.url, req.mapTwitter)
        .then((p) => ({ p, req }));
    },
    onSuccess: ({ p, req }) => {
      // Land only when this exact request is still the one the form wants —
      // a newer fetch (or an edit / toggle) has meanwhile taken over.
      if (foloReqRef.current === req) {
        foloReqRef.current = null;
        setFoloPreview(p);
      }
    },
    onError: (_e, req) => {
      if (foloReqRef.current === req) {
        foloReqRef.current = null;
        setFoloPreview(null);
      }
    },
  });

  const importFolo = useMutation({
    mutationFn: () =>
      api.importFoloList(foloUrl.trim(), folderId, foloMapTwitter),
    onSuccess: (r) => {
      actions.refreshAfterBulk();
      // Compose the toast from the report — the truncation and unsupported
      // segments only apply when non-zero, and plain concatenation of
      // locale fragments reads badly, so each is its own full sentence.
      const parts = [
        t("addFeed.foloImported", { imported: r.imported, skipped: r.skipped }),
      ];
      if (r.unsupported > 0)
        parts.push(t("addFeed.foloUnsupportedNote", { count: r.unsupported }));
      if (r.truncatedTotal != null)
        parts.push(t("addFeed.foloTruncatedNote", { total: r.truncatedTotal }));
      onToast(parts.join(" "));
      onClose();
    },
  });

  /** Editing the reference invalidates the shown preview — and drops any
   *  in-flight fetch for the previous input, so its late response can't
   *  masquerade as this one's. */
  const editFoloUrl = (v: string) => {
    setFoloUrl(v);
    setFoloPreview(null);
    foloReqRef.current = null;
  };

  /** Re-fetch the preview when the mapping toggle changes, so the card never
   *  shows a rewrite the import won't do. An in-flight fetch for the old
   *  option is dropped (its result would be accepted against inputs it
   *  wasn't asked for); a preview shown or a fetch running gets redone. */
  // biome-ignore lint/correctness/useExhaustiveDependencies: deliberate — only the foloMapTwitter toggle re-triggers this, not the preview it re-reads
  useEffect(() => {
    foloReqRef.current = null;
    if (foloUrl.trim() && (foloPreview || fetchPreview.isPending)) {
      fetchPreview.mutate({ url: foloUrl.trim(), mapTwitter: foloMapTwitter });
    }
  }, [foloMapTwitter]);

  const submit = () => {
    if (tab === "feed") {
      if (url.trim() && !add.isPending) add.mutate(url.trim());
    } else if (tab === "import") {
      // Before a preview exists, Enter / the primary button fetches it; once
      // shown, they run the import itself (the folo section therefore never
      // submits a blind import). The pending guard matches the button's
      // disabled condition exactly: while a mapping-toggle refetch is in
      // flight the shown preview is stale, so Enter must not import against
      // it either.
      if (foloPreview) {
        if (
          foloPreview.importable > 0 &&
          !importFolo.isPending &&
          !fetchPreview.isPending
        )
          importFolo.mutate();
      } else if (foloUrl.trim() && !fetchPreview.isPending) {
        fetchPreview.mutate({
          url: foloUrl.trim(),
          mapTwitter: foloMapTwitter,
        });
      }
    } else if (tab === "newsletter") {
      if (newsletterReady && !addNewsletter.isPending) addNewsletter.mutate();
    } else if (tab === "webpage") {
      if (htmlCanSubscribe) {
        addHtmlFeed.mutate();
      } else if (htmlUrl.trim() && !previewHtml.isPending) {
        const hasManual =
          htmlItemSel.trim() !== "" || htmlTitleSel.trim() !== "";
        runHtmlPreview(htmlUrl, hasManual ? buildHtmlRecipe() : null);
      }
    } else if (tab === "script") {
      if (scriptCanSubscribe) {
        addScriptFeed.mutate();
      }
    } else if (tab === "clip") {
      if (clipUrlInput.trim() && !clipPage.isPending) {
        clipPage.mutate(clipUrlInput.trim());
      }
    }
  };

  // Enter submits the newsletter form from any of its fields — matching the
  // feed tab, where Enter in the URL input subscribes. Previously only the
  // password field carried a submit handler, so a keyboard user filling the
  // form top-to-bottom (host → username → …) found Enter dead everywhere
  // except the last field. The `isComposing` guard skips the Enter that only
  // confirms an IME candidate (CJK input in the title/host/folder fields), the
  // same guard the feed URL input uses.
  const nlKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.nativeEvent.isComposing) submit();
  };

  /** Subscribe directly from a discovery result row. */
  const subscribeResult = (r: DiscoveryResult) => {
    if (!add.isPending) add.mutate(r.feedUrl);
  };

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Escape closes the dialog from anywhere inside it, not just the input.
  // `registerOverlayEscape` skips IME composition cancels in capture phase.
  // An inner modal (e.g. RSSHub env editor or uninstall confirm) renders its
  // own `.modal-backdrop` inside this dialog — while one is up it owns Escape,
  // so the outer close stands down rather than tearing down both layers at once.
  useEffect(
    () =>
      registerOverlayEscape(() => {
        if (dialogRef.current?.querySelector(".modal-backdrop")) return;
        onCloseRef.current();
      }),
    [],
  );

  const newsletterReady =
    nlHost.trim() !== "" &&
    nlUser.trim() !== "" &&
    nlPass !== "" &&
    nlPortValid;

  const htmlCanSubscribe =
    htmlUrl.trim() !== "" &&
    htmlItemSel.trim() !== "" &&
    htmlTitleSel.trim() !== "" &&
    htmlPreview != null &&
    htmlPreview.totalItems > 0 &&
    !htmlRecipeDirty &&
    !previewHtml.isPending &&
    !addHtmlFeed.isPending;

  const scriptCanSubscribe =
    Boolean(customScripts.data?.enabled) &&
    scriptName.trim() !== "" &&
    scriptTimeoutValid &&
    !previewScript.isPending &&
    !addScriptFeed.isPending;

  const showDiscovery = tab === "feed" && debounced.length >= 2;
  const hasResults = grouped.scraped.length > 0 || grouped.byCategory.size > 0;
  const showFolderSelect =
    tab !== "newsletter" && tab !== "clip" && (folders.data?.length ?? 0) > 0;

  const tabBaseId = useId();
  const tabRefs = useRef<
    Partial<Record<AddSourceTab, HTMLButtonElement | null>>
  >({});
  const pendingTabFocusRef = useRef<AddSourceTab | null>(null);
  const addSourceTabs: AddSourceTab[] = [
    "feed",
    "explore",
    "rsshub",
    "newsletter",
    "import",
    "webpage",
    "script",
    "podcasts",
    "local",
    "clip",
  ];
  const tabId = (id: AddSourceTab) => `${tabBaseId}-tab-${id}`;
  const panelId = (id: AddSourceTab) => `${tabBaseId}-panel-${id}`;
  useEffect(() => {
    const target = pendingTabFocusRef.current;
    if (!target || target !== tab) return;
    pendingTabFocusRef.current = null;
    tabRefs.current[target]?.focus();
  }, [tab]);
  const handleTabKeyDown = (
    e: React.KeyboardEvent<HTMLButtonElement>,
    current: AddSourceTab,
  ) => {
    const idx = addSourceTabs.indexOf(current);
    if (idx < 0) return;
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") {
      nextIdx = (idx + 1) % addSourceTabs.length;
    } else if (e.key === "ArrowLeft") {
      nextIdx = (idx - 1 + addSourceTabs.length) % addSourceTabs.length;
    } else if (e.key === "Home") {
      nextIdx = 0;
    } else if (e.key === "End") {
      nextIdx = addSourceTabs.length - 1;
    }
    if (nextIdx !== null) {
      e.preventDefault();
      const nextTab = addSourceTabs[nextIdx];
      pendingTabFocusRef.current = nextTab;
      selectTab(nextTab);
      tabRefs.current[nextTab]?.focus();
    }
  };

  return (
    <div
      className="modal-backdrop"
      data-papr-overlay="modal"
      {...useBackdropClose(onClose)}
    >
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: pre-existing accessibility pattern preserved during Biome adoption */}
      <div
        className="modal modal-explore modal-add-source"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="addfeed-dialog-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="explore-header add-source-header">
          <div className="explore-header-text">
            <h2 id="addfeed-dialog-title">{t("addFeed.title")}</h2>
          </div>
          <button
            type="button"
            className="explore-close"
            onClick={onClose}
            aria-label={t("common.close")}
          >
            <Icon name="x" size={16} />
          </button>
        </div>

        {/* Eight-tab segmented bar: Feed / URL, Explore, RSSHub, Newsletter, Import, Web Page, Script, Podcasts */}
        <div
          className="add-source-tabs u-scroll-x"
          style={{ overflowX: "auto", maxWidth: "100%" }}
        >
          <div
            className="seg add-source-seg u-scroll-x"
            role="tablist"
            aria-label={t("addFeed.title")}
            style={{ overflowX: "auto" }}
          >
            {(
              [
                ["feed", t("addFeed.tabFeed")],
                ["explore", t("addFeed.tabExplore")],
                ["rsshub", t("addFeed.tabRsshub")],
                ["newsletter", t("addFeed.tabNewsletter")],
                ["import", t("addFeed.tabImport")],
                ["webpage", t("addFeed.tabWebPage")],
                ["script", t("addFeed.tabScript")],
                ["podcasts", t("addFeed.tabPodcasts")],
                ["local", t("localDocs.tabTitle")],
                ["clip", t("clip.tabTitle")],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                ref={(el) => {
                  tabRefs.current[id] = el;
                }}
                id={tabId(id)}
                type="button"
                role="tab"
                aria-selected={tab === id}
                aria-controls={tab === id ? panelId(id) : undefined}
                tabIndex={tab === id ? 0 : -1}
                className={`seg-btn${tab === id ? " active" : ""}`}
                onClick={() => selectTab(id)}
                onKeyDown={(e) => handleTabKeyDown(e, id)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div
          role="tabpanel"
          id={panelId(tab)}
          aria-labelledby={tabId(tab)}
          style={{
            flex: 1,
            minHeight: 0,
            display: "flex",
            flexDirection: "column",
          }}
        >
          {tab === "feed" ? (
            <div className="add-source-form-body">
              <div className="add-source-form-inner">
                <p className="modal-hint">{t("addFeed.hint")}</p>
                <div className="feed-url-input-row">
                  <input
                    className="modal-input"
                    type="text"
                    // biome-ignore lint/a11y/noAutofocus: intentional focus management for dialog input
                    autoFocus
                    placeholder={t("addFeed.discoverPlaceholder")}
                    aria-label={t("addFeed.urlLabel")}
                    {...NO_AUTOCORRECT}
                    value={url}
                    onChange={(e) => {
                      setUrlFromDeepLink(false);
                      setUrl(e.target.value);
                    }}
                    onKeyDown={(e) => {
                      // Ignore the Enter that only confirms an IME candidate.
                      if (e.key === "Enter" && !e.nativeEvent.isComposing)
                        submit();
                    }}
                  />
                  <button
                    type="button"
                    className="s-btn feed-url-preview-btn"
                    disabled={!url.trim()}
                    onClick={() =>
                      setFeedPreviewTarget({
                        feedUrl: url.trim(),
                      })
                    }
                  >
                    <Icon name="eye" size={12} />
                    {previewContentLabel}
                  </button>
                </div>

                {/* Discovery results — curated directory + live page scrape. */}
                {showDiscovery && (
                  <div className="discover-results" role="listbox">
                    {discovery.isLoading && (
                      <div className="discover-empty">
                        {t("addFeed.discoverSearching")}
                      </div>
                    )}
                    {/* A failed search must not masquerade as "no feeds found". */}
                    {!discovery.isLoading && discovery.isError && (
                      <div className="discover-empty">
                        {t("addFeed.discoverError")}
                      </div>
                    )}
                    {!discovery.isLoading &&
                      !discovery.isError &&
                      !hasResults && (
                        <div className="discover-empty">
                          {t("addFeed.discoverNoResults")}
                        </div>
                      )}
                    {grouped.scraped.length > 0 && (
                      <div className="discover-group">
                        <div className="discover-group-label">
                          {t("addFeed.discoverFromPage")}
                        </div>
                        {grouped.scraped.map((r) => (
                          <DiscoverRow
                            key={r.feedUrl}
                            result={r}
                            disabled={add.isPending}
                            onPreview={() =>
                              setFeedPreviewTarget({
                                feedUrl: r.feedUrl,
                                title: r.title,
                                siteUrl: r.siteUrl,
                              })
                            }
                            onSubscribe={() => subscribeResult(r)}
                            previewLabel={previewShortLabel}
                            addLabel={t("addFeed.discoverAdd")}
                          />
                        ))}
                      </div>
                    )}
                    {[...grouped.byCategory.entries()].map(([cat, rows]) => (
                      <div className="discover-group" key={cat}>
                        <div className="discover-group-label">{cat}</div>
                        {rows.map((r) => (
                          <DiscoverRow
                            key={r.feedUrl}
                            result={r}
                            disabled={add.isPending}
                            onPreview={() =>
                              setFeedPreviewTarget({
                                feedUrl: r.feedUrl,
                                title: r.title,
                                siteUrl: r.siteUrl,
                              })
                            }
                            onSubscribe={() => subscribeResult(r)}
                            previewLabel={previewShortLabel}
                            addLabel={t("addFeed.discoverAdd")}
                          />
                        ))}
                      </div>
                    ))}
                  </div>
                )}

                {add.isError && (
                  <div className="modal-error modal-error-row">
                    <span>{errorText(add.error)}</span>
                    {errorCode(add.error) === "noFeedFound" && url.trim() && (
                      <button
                        type="button"
                        className="s-btn modal-error-action"
                        onClick={() => openHtmlBuilder(url.trim())}
                      >
                        {t("addFeed.buildHtmlFeed")}
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          ) : tab === "podcasts" ? (
            <div className="add-source-form-body">
              <div className="add-source-form-inner">
                <p className="modal-hint">{t("addFeed.podcastHint")}</p>
                <input
                  className="modal-input"
                  type="text"
                  // biome-ignore lint/a11y/noAutofocus: intentional focus management for podcast search input
                  autoFocus
                  placeholder={t("addFeed.podcastPlaceholder")}
                  aria-label={t("addFeed.podcastSearchLabel")}
                  {...NO_AUTOCORRECT}
                  value={podcastQuery}
                  onChange={(e) => setPodcastQuery(e.target.value)}
                />

                {debouncedPodcast.length >= 2 && (
                  <div
                    className="discover-results podcast-search-results"
                    role="listbox"
                  >
                    {podcastSearch.isLoading && (
                      <div className="discover-empty">
                        {t("addFeed.podcastSearching")}
                      </div>
                    )}
                    {!podcastSearch.isLoading && podcastSearch.isError && (
                      <div className="discover-empty">
                        {t("addFeed.podcastError")}
                      </div>
                    )}
                    {!podcastSearch.isLoading &&
                      !podcastSearch.isError &&
                      (podcastSearch.data?.length ?? 0) === 0 && (
                        <div className="discover-empty">
                          {t("addFeed.podcastNoResults")}
                        </div>
                      )}
                    {(podcastSearch.data ?? []).map((p) => {
                      const isAdding =
                        podcastAdd.isPending &&
                        podcastAdd.variables === p.feedUrl;
                      const isSubscribed = subscribedPodcastUrls.has(p.feedUrl);
                      return (
                        <PodcastResultRow
                          key={p.feedUrl}
                          result={p}
                          disabled={podcastAdd.isPending || isSubscribed}
                          isAdding={isAdding}
                          isSubscribed={isSubscribed}
                          onSubscribe={() => {
                            if (!podcastAdd.isPending && !isSubscribed) {
                              podcastAdd.mutate(p.feedUrl);
                            }
                          }}
                          addLabel={t("addFeed.discoverAdd")}
                          addingLabel={t("addFeed.adding")}
                          subscribedLabel={t("settings.rsshub.subscribed")}
                          episodesLabel={
                            p.trackCount != null
                              ? t("addFeed.podcastEpisodes", {
                                  count: p.trackCount,
                                })
                              : null
                          }
                        />
                      );
                    })}
                  </div>
                )}

                {podcastAdd.isError && (
                  <div className="modal-error u-mt-2">
                    {errorText(podcastAdd.error)}
                  </div>
                )}
              </div>
            </div>
          ) : tab === "explore" ? (
            <ExplorePanel folderId={folderId} onToast={onToast} />
          ) : tab === "rsshub" ? (
            <RsshubMarketplacePanel
              folderId={folderId}
              onToast={onToast}
              onOpenEngineSettings={onOpenEngineSettings ?? (() => {})}
              inlineTabs
            />
          ) : tab === "import" ? (
            <div className="add-source-form-body">
              <div className="add-source-form-inner">
                <div className="import-section">
                  <h3 className="import-section-title">
                    {t("addFeed.importOpmlTitle")}
                  </h3>
                  <p className="modal-hint">{t("addFeed.importOpmlHint")}</p>
                  <input
                    ref={opmlFileRef}
                    type="file"
                    accept=".opml,.xml"
                    aria-label={t("settings.subscriptions.importOpml")}
                    className="u-hidden-input"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f && !importOpml.isPending) importOpml.mutate(f);
                      e.target.value = "";
                    }}
                  />
                  <button
                    type="button"
                    className="s-btn"
                    disabled={importOpml.isPending}
                    onClick={() => opmlFileRef.current?.click()}
                  >
                    <Icon name="arrow-down" size={12} />
                    {importOpml.isPending
                      ? t("addFeed.importOpmlImporting")
                      : t("addFeed.importOpmlChoose")}
                  </button>
                  {importOpml.isError && (
                    <div className="modal-error u-mt-2">
                      {errorText(importOpml.error)}
                    </div>
                  )}
                </div>

                <div className="import-section import-section-divider">
                  <h3 className="import-section-title">
                    {t("addFeed.importFoloTitle")}
                  </h3>
                  <p className="modal-hint">{t("addFeed.foloHint")}</p>
                  <input
                    className="modal-input"
                    type="text"
                    placeholder={t("addFeed.foloUrlPlaceholder")}
                    aria-label={t("addFeed.foloUrlLabel")}
                    {...NO_AUTOCORRECT}
                    value={foloUrl}
                    onChange={(e) => editFoloUrl(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing)
                        submit();
                    }}
                  />
                  {fetchPreview.isError && (
                    <div className="modal-error">
                      {errorText(fetchPreview.error)}
                    </div>
                  )}
                  {foloPreview && (
                    <div className="folo-preview">
                      <div className="folo-head">
                        <span className="folo-title">{foloPreview.title}</span>
                        {foloPreview.ownerName && (
                          <span className="folo-sub">
                            {t("addFeed.foloBy", {
                              owner: foloPreview.ownerName,
                            })}
                          </span>
                        )}
                        <span className="folo-sub">
                          {t("addFeed.foloStats", {
                            feeds: foloPreview.feedCount,
                            subscribers: foloPreview.subscriptionCount,
                          })}
                        </span>
                      </div>
                      {foloPreview.truncated && (
                        <div className="folo-warning">
                          {t("addFeed.foloTruncated", {
                            visible: foloPreview.feeds.length,
                            total: foloPreview.feedCount,
                          })}
                        </div>
                      )}
                      <div className="folo-feed-list">
                        {foloPreview.feeds.map((f, i) => (
                          <div
                            // biome-ignore lint/suspicious/noArrayIndexKey: pre-existing static/ordered list key preserved during Biome adoption
                            key={`${i}-${f.url}`}
                            className={`discover-row${f.unsupported ? " folo-unsupported" : ""}`}
                          >
                            <div className="discover-text">
                              <span className="discover-title">{f.title}</span>
                              <span className="discover-desc discover-url">
                                {f.url}
                              </span>
                            </div>
                            {f.mapped && (
                              <span className="folo-badge">
                                {t("addFeed.foloMappedBadge")}
                              </span>
                            )}
                            {f.unsupported && (
                              <span className="folo-badge">
                                {t("addFeed.foloUnsupportedBadge")}
                              </span>
                            )}
                          </div>
                        ))}
                      </div>
                      {foloPreview.unsupported > 0 && (
                        <div className="folo-warning">
                          {t("addFeed.foloUnsupported", {
                            count: foloPreview.unsupported,
                          })}
                        </div>
                      )}
                    </div>
                  )}
                  <label className="folo-map-row">
                    <input
                      type="checkbox"
                      checked={foloMapTwitter}
                      onChange={(e) => setFoloMapTwitter(e.target.checked)}
                    />
                    {t("addFeed.foloMapTwitter")}
                  </label>
                  {importFolo.isError && (
                    <div className="modal-error">
                      {errorText(importFolo.error)}
                    </div>
                  )}
                </div>
              </div>
            </div>
          ) : tab === "webpage" ? (
            <div className="add-source-form-body">
              <div className="html-builder">
                <p className="modal-hint">{t("addFeed.htmlHint")}</p>
                <div className="html-builder-url-row">
                  <input
                    className="modal-input"
                    type="url"
                    // biome-ignore lint/a11y/noAutofocus: intentional focus management for dialog input
                    autoFocus
                    placeholder={t("addFeed.htmlUrlPlaceholder")}
                    aria-label={t("addFeed.htmlUrlLabel")}
                    {...NO_AUTOCORRECT}
                    value={htmlUrl}
                    onChange={(e) => {
                      setHtmlUrl(e.target.value);
                      setHtmlRecipeDirty(true);
                      addHtmlFeed.reset();
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && htmlUrl.trim()) {
                        e.preventDefault();
                        const hasRecipe =
                          htmlItemSel.trim().length > 0 &&
                          htmlTitleSel.trim().length > 0;
                        runHtmlPreview(
                          htmlUrl,
                          hasRecipe ? buildHtmlRecipe() : null,
                        );
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="s-btn"
                    disabled={!htmlUrl.trim() || previewHtml.isPending}
                    onClick={() => {
                      const hasRecipe =
                        htmlItemSel.trim().length > 0 &&
                        htmlTitleSel.trim().length > 0;
                      runHtmlPreview(
                        htmlUrl,
                        hasRecipe ? buildHtmlRecipe() : null,
                      );
                    }}
                  >
                    {previewHtml.isPending
                      ? t("addFeed.htmlLoading")
                      : htmlItemSel.trim() && htmlTitleSel.trim()
                        ? t("addFeed.htmlRefreshPreview")
                        : t("addFeed.htmlLoadPage")}
                  </button>
                </div>

                <div className="html-builder-columns">
                  <div className="html-builder-controls">
                    <label className="html-field">
                      <span className="html-field-label">
                        {t("addFeed.htmlTitleLabel")}
                      </span>
                      <input
                        className="modal-input"
                        type="text"
                        placeholder={t("addFeed.htmlTitlePlaceholder")}
                        {...NO_AUTOCORRECT}
                        value={htmlTitle}
                        onChange={(e) => setHtmlTitle(e.target.value)}
                      />
                    </label>

                    {htmlPreview && htmlPreview.suggestions.length > 0 && (
                      <div className="html-suggestions">
                        <span className="html-field-label">
                          {t("addFeed.htmlSuggestionsLabel")}
                        </span>
                        <div className="html-suggestion-list">
                          {htmlPreview.suggestions.map((s) => {
                            const active =
                              htmlItemSel.trim() === s.itemSelector &&
                              htmlTitleSel.trim() === s.titleSelector;
                            return (
                              <button
                                key={`${s.itemSelector}::${s.titleSelector}`}
                                type="button"
                                className={`html-suggestion-btn${active ? " active" : ""}`}
                                onClick={() => applySuggestion(s)}
                              >
                                {s.itemSelector} ({s.matchCount})
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    <HtmlSelectorFields
                      values={{
                        itemSelector: htmlItemSel,
                        titleSelector: htmlTitleSel,
                        linkSelector: htmlLinkSel,
                        linkAttr: htmlLinkAttr,
                        summarySelector: htmlSummarySel,
                        dateSelector: htmlDateSel,
                        imageSelector: htmlImageSel,
                      }}
                      onChange={handleHtmlSelectorChange}
                    />

                    {previewHtml.isError && (
                      <div className="modal-error">
                        {errorText(previewHtml.error)}
                      </div>
                    )}
                    {addHtmlFeed.isError && (
                      <div className="modal-error">
                        {errorText(addHtmlFeed.error)}
                      </div>
                    )}
                  </div>

                  <div className="html-preview-pane">
                    <div className="html-preview-head">
                      <span className="html-preview-heading">
                        {t("addFeed.htmlPreviewHeading")}
                      </span>
                      {htmlPreview && htmlPreview.totalItems > 0 && (
                        <span className="html-preview-count">
                          {t("addFeed.htmlPreviewCount", {
                            shown: Math.min(htmlPreview.samples.length, 5),
                            total: htmlPreview.totalItems,
                          })}
                        </span>
                      )}
                    </div>

                    {htmlRecipeDirty && htmlPreview && (
                      <div className="html-preview-stale">
                        {t("addFeed.htmlPreviewStale")}
                      </div>
                    )}

                    {!htmlPreview ? (
                      <div className="html-preview-stale">
                        {previewHtml.isPending
                          ? t("addFeed.htmlLoading")
                          : t("addFeed.htmlHint")}
                      </div>
                    ) : htmlPreview.samples.length === 0 ? (
                      <div className="modal-error">
                        {htmlPreview.suggestions.length === 0 &&
                        !htmlItemSel.trim()
                          ? t("addFeed.htmlPreviewNoSuggestions")
                          : t("addFeed.htmlPreviewZero")}
                      </div>
                    ) : (
                      <FeedPreviewList items={htmlPreview.samples} />
                    )}
                  </div>
                </div>
              </div>
            </div>
          ) : tab === "script" ? (
            <div className="add-source-form-body">
              <div className="html-builder script-panel">
                <p className="modal-hint script-intro">
                  {t("addFeed.scriptHint")}
                </p>

                {customScripts.data && !customScripts.data.enabled ? (
                  <div className="script-gate" role="alert">
                    <div className="script-gate-head">
                      <span className="script-gate-icon" aria-hidden="true">
                        <Icon name="terminal" size={14} />
                      </span>
                      <span className="script-gate-title">
                        {t("addFeed.scriptDisabledTitle")}
                      </span>
                    </div>
                    <p className="script-gate-desc">
                      {t("addFeed.scriptDisabledDesc")}
                    </p>
                    <div className="script-dir-bar">
                      <span className="script-dir-label">
                        {t("addFeed.scriptDirLabel")}
                      </span>
                      <code className="script-dir-path">
                        {customScripts.data.scriptsDir}
                      </code>
                      <button
                        type="button"
                        className="s-btn script-copy-btn"
                        onClick={() =>
                          copyScriptsDir(customScripts.data.scriptsDir)
                        }
                      >
                        <Icon
                          name={scriptDirCopied ? "check" : "copy"}
                          size={12}
                        />
                        {scriptDirCopied
                          ? t("addFeed.scriptCopied")
                          : t("addFeed.scriptCopyPath")}
                      </button>
                    </div>
                    <div className="script-gate-actions">
                      <button
                        type="button"
                        className="s-btn primary"
                        disabled={enableCustomScripts.isPending}
                        onClick={() => enableCustomScripts.mutate()}
                      >
                        <Icon name="terminal" size={12} />
                        {enableCustomScripts.isPending
                          ? t("addFeed.scriptEnabling")
                          : t("addFeed.scriptEnableBtn")}
                      </button>
                    </div>
                    {enableCustomScripts.isError && (
                      <div className="modal-error script-gate-error">
                        {errorText(enableCustomScripts.error)}
                      </div>
                    )}
                  </div>
                ) : (
                  <>
                    <div className="html-builder-url-row script-select-row">
                      <select
                        className="modal-input"
                        aria-label={t("addFeed.scriptSelectLabel")}
                        value={scriptName}
                        onChange={(e) => {
                          setScriptName(e.target.value);
                          setScriptConfigDirty(true);
                          addScriptFeed.reset();
                        }}
                      >
                        <option value="">
                          {t("addFeed.scriptSelectPlaceholder")}
                        </option>
                        {(customScripts.data?.scripts ?? []).map((s) => (
                          <option key={s.name} value={s.name}>
                            {s.name}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="s-btn"
                        disabled={customScripts.isFetching}
                        onClick={() => customScripts.refetch()}
                      >
                        <Icon name="refresh" size={12} />
                        {t("addFeed.scriptRefreshList")}
                      </button>
                      <button
                        type="button"
                        className="s-btn"
                        disabled={
                          !customScripts.data?.enabled ||
                          !scriptName.trim() ||
                          !scriptTimeoutValid ||
                          previewScript.isPending
                        }
                        onClick={() => {
                          if (!scriptTimeoutValid) return;
                          addScriptFeed.reset();
                          previewScript.mutate(buildScriptConfig());
                        }}
                      >
                        <Icon name="play" size={12} />
                        {previewScript.isPending
                          ? t("addFeed.scriptRunning")
                          : t("addFeed.scriptTestPreview")}
                      </button>
                    </div>

                    {customScripts.data?.scriptsDir && (
                      <div className="script-dir-bar">
                        <span className="script-dir-label">
                          {t("addFeed.scriptDirLabel")}
                        </span>
                        <code className="script-dir-path">
                          {customScripts.data.scriptsDir}
                        </code>
                        <button
                          type="button"
                          className="s-btn script-copy-btn"
                          onClick={() =>
                            copyScriptsDir(customScripts.data.scriptsDir)
                          }
                        >
                          <Icon
                            name={scriptDirCopied ? "check" : "copy"}
                            size={12}
                          />
                          {scriptDirCopied
                            ? t("addFeed.scriptCopied")
                            : t("addFeed.scriptCopyPath")}
                        </button>
                      </div>
                    )}

                    {customScripts.data &&
                      customScripts.data.scripts.length === 0 && (
                        <div className="script-empty-banner">
                          {t("addFeed.scriptEmptyDir")}
                        </div>
                      )}

                    <div className="html-builder-columns">
                      <div className="html-builder-controls">
                        <label className="html-field">
                          <span className="html-field-label">
                            {t("addFeed.scriptTitleLabel")}
                          </span>
                          <input
                            className="modal-input"
                            type="text"
                            placeholder={t("addFeed.scriptTitlePlaceholder")}
                            {...NO_AUTOCORRECT}
                            value={scriptTitle}
                            onChange={(e) => setScriptTitle(e.target.value)}
                          />
                        </label>
                        <label className="html-field">
                          <span className="html-field-label">
                            {t("addFeed.scriptArgsLabel")}
                          </span>
                          <input
                            className="modal-input html-mono-input"
                            type="text"
                            placeholder={t("addFeed.scriptArgsPlaceholder")}
                            {...NO_AUTOCORRECT}
                            value={scriptArgs}
                            onChange={(e) => {
                              setScriptArgs(e.target.value);
                              setScriptConfigDirty(true);
                              addScriptFeed.reset();
                            }}
                          />
                          <span className="script-field-hint">
                            {t("addFeed.scriptArgsHint")}
                          </span>
                        </label>
                        <label className="html-field">
                          <span className="html-field-label">
                            {t("addFeed.scriptTimeoutLabel")}
                          </span>
                          <input
                            className="modal-input"
                            type="number"
                            min={1}
                            max={60}
                            aria-invalid={!scriptTimeoutValid}
                            value={scriptTimeout}
                            onChange={(e) => {
                              setScriptTimeout(e.target.value);
                              setScriptConfigDirty(true);
                              addScriptFeed.reset();
                            }}
                          />
                          {scriptTimeoutValid ? (
                            <span className="script-field-hint">
                              {t("addFeed.scriptTimeoutHint")}
                            </span>
                          ) : (
                            <div className="modal-error" role="alert">
                              {t("addFeed.scriptTimeoutHint")}
                            </div>
                          )}
                        </label>

                        {previewScript.isError && (
                          <div className="modal-error">
                            {errorText(previewScript.error)}
                          </div>
                        )}
                        {addScriptFeed.isError && (
                          <div className="modal-error">
                            {errorText(addScriptFeed.error)}
                          </div>
                        )}
                      </div>

                      <div className="html-preview-pane">
                        <div className="html-preview-head">
                          <span className="html-preview-heading">
                            {t("addFeed.htmlPreviewHeading")}
                          </span>
                          {scriptPreview && scriptPreview.totalItems > 0 && (
                            <span className="html-preview-count">
                              {t("addFeed.scriptPreviewCount", {
                                shown: Math.min(
                                  scriptPreview.samples.length,
                                  5,
                                ),
                                total: scriptPreview.totalItems,
                              })}
                            </span>
                          )}
                        </div>

                        {scriptConfigDirty && scriptPreview && (
                          <div className="html-preview-stale">
                            {t("addFeed.scriptPreviewStale")}
                          </div>
                        )}

                        {!scriptPreview ? (
                          <div className="html-preview-stale">
                            {previewScript.isPending
                              ? t("addFeed.scriptRunning")
                              : t("addFeed.scriptPreviewIdle")}
                          </div>
                        ) : scriptPreview.samples.length === 0 ? (
                          <div className="html-preview-stale">
                            {t("addFeed.scriptPreviewEmpty")}
                          </div>
                        ) : (
                          <FeedPreviewList items={scriptPreview.samples} />
                        )}
                      </div>
                    </div>
                  </>
                )}

                <CustomScriptGuide />
              </div>
            </div>
          ) : tab === "newsletter" ? (
            <div className="add-source-form-body">
              <div className="add-source-form-inner">
                <p className="modal-hint">{t("addFeed.newsletterHint")}</p>
                <label className="html-field">
                  <span className="html-field-label">
                    {t("addFeed.nlTitleLabel")}
                  </span>
                  <input
                    className="modal-input"
                    type="text"
                    // biome-ignore lint/a11y/noAutofocus: intentional focus management for dialog input
                    autoFocus
                    placeholder={t("addFeed.nlTitlePlaceholder")}
                    aria-label={t("addFeed.nlTitleLabel")}
                    {...NO_AUTOCORRECT}
                    value={nlTitle}
                    onChange={(e) => setNlTitle(e.target.value)}
                    onKeyDown={nlKeyDown}
                  />
                </label>
                <div className="u-row">
                  <label className="html-field u-flex-2">
                    <span className="html-field-label">
                      {t("addFeed.nlHostLabel")}
                    </span>
                    <input
                      className="modal-input"
                      type="text"
                      placeholder={t("addFeed.nlHostPlaceholder")}
                      aria-label={t("addFeed.nlHostLabel")}
                      {...NO_AUTOCORRECT}
                      value={nlHost}
                      onChange={(e) => setNlHost(e.target.value)}
                      onKeyDown={nlKeyDown}
                    />
                  </label>
                  <label className="html-field u-flex-1">
                    <span className="html-field-label">
                      {t("addFeed.nlPortLabel")}
                    </span>
                    <input
                      className="modal-input"
                      type="text"
                      placeholder="993"
                      aria-label={t("addFeed.nlPortLabel")}
                      aria-invalid={!nlPortValid}
                      {...NO_AUTOCORRECT}
                      value={nlPort}
                      onChange={(e) => setNlPort(e.target.value)}
                      onKeyDown={nlKeyDown}
                    />
                  </label>
                </div>
                {!nlPortValid && (
                  <div className="modal-error" role="alert">
                    {t("addFeed.nlPortLabel")}: 1–65535
                  </div>
                )}
                <label className="html-field">
                  <span className="html-field-label">
                    {t("addFeed.nlUserLabel")}
                  </span>
                  <input
                    className="modal-input"
                    type="text"
                    placeholder={t("addFeed.nlUserPlaceholder")}
                    aria-label={t("addFeed.nlUserLabel")}
                    {...NO_AUTOCORRECT}
                    value={nlUser}
                    onChange={(e) => setNlUser(e.target.value)}
                    onKeyDown={nlKeyDown}
                  />
                </label>
                <label className="html-field">
                  <span className="html-field-label">
                    {t("addFeed.nlPassLabel")}
                  </span>
                  <input
                    className="modal-input"
                    type="password"
                    placeholder={t("addFeed.nlPassPlaceholder")}
                    aria-label={t("addFeed.nlPassLabel")}
                    {...NO_AUTOCORRECT}
                    value={nlPass}
                    onChange={(e) => setNlPass(e.target.value)}
                    onKeyDown={nlKeyDown}
                  />
                </label>
                <label className="html-field">
                  <span className="html-field-label">
                    {t("addFeed.nlFolderLabel")}
                  </span>
                  <input
                    className="modal-input"
                    type="text"
                    placeholder="INBOX"
                    aria-label={t("addFeed.nlFolderLabel")}
                    {...NO_AUTOCORRECT}
                    value={nlFolder}
                    onChange={(e) => setNlFolder(e.target.value)}
                    onKeyDown={nlKeyDown}
                  />
                </label>
                {addNewsletter.isError && (
                  <div className="modal-error">
                    {errorText(addNewsletter.error)}
                  </div>
                )}
              </div>
            </div>
          ) : tab === "local" ? (
            <div className="add-source-form-body">
              <div className="add-source-form-inner">
                <p className="modal-hint">{t("localDocs.hint")}</p>
                <div className="u-row">
                  <button
                    type="button"
                    className="s-btn primary"
                    disabled={importLocalDocs.isPending}
                    onClick={() => importLocalDocs.mutate()}
                  >
                    <Icon name="doc" size={13} />
                    {importLocalDocs.isPending
                      ? t("localDocs.importing")
                      : t("localDocs.chooseFiles")}
                  </button>
                </div>
                <p className="modal-hint u-mt-2">{t("localDocs.dropHint")}</p>
                {importLocalDocs.isError && (
                  <div className="modal-error">
                    {errorText(importLocalDocs.error)}
                  </div>
                )}
                {localResults.length > 0 && (
                  <div className="discover-list u-mt-3">
                    {localResults.map((item) => {
                      const isError =
                        Boolean(item.error) || item.status === "error";
                      return (
                        <div key={item.path} className="discover-row">
                          <div className="discover-text">
                            <span className="discover-title">
                              {item.title || item.path}
                            </span>
                            {isError ? (
                              <span
                                className="discover-desc modal-error"
                                role="alert"
                              >
                                {item.error
                                  ? persistedErrorText(item.error)
                                  : t("localDocs.importFailedToast")}
                              </span>
                            ) : (
                              <span className="discover-desc">
                                {item.isScannedPdf
                                  ? t("localDocs.statusScannedPdf")
                                  : item.status === "skipped"
                                    ? t("localDocs.statusSkipped")
                                    : item.status === "updated"
                                      ? t("localDocs.statusUpdated")
                                      : t("localDocs.statusImported")}
                              </span>
                            )}
                          </div>
                          {!isError &&
                            item.articleId != null &&
                            onOpenArticle && (
                              <button
                                type="button"
                                className="s-btn sm"
                                onClick={() => {
                                  onOpenArticle(item.articleId as number);
                                }}
                              >
                                {t("localDocs.readNow")}
                              </button>
                            )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="add-source-form-body">
              <div className="add-source-form-inner">
                <p className="modal-hint">{t("clip.hint")}</p>
                <input
                  className="modal-input"
                  type="url"
                  placeholder={t("clip.urlPlaceholder")}
                  aria-label={t("clip.urlLabel")}
                  {...NO_AUTOCORRECT}
                  value={clipUrlInput}
                  onChange={(e) => setClipUrlInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                      submit();
                    }
                  }}
                />
                {clipPage.isError && (
                  <div className="modal-error" role="alert">
                    {errorText(clipPage.error)}
                  </div>
                )}
                {clipResult && !clipPage.isPending && (
                  <div className="discover-row u-mt-2">
                    <div className="discover-text">
                      <span className="discover-desc">
                        {clipResult.isFallbackBookmark
                          ? t("clip.savedBookmarkToast", {
                              title: clipResult.title,
                            })
                          : clipResult.alreadyExisted
                            ? t("clip.updatedToast", {
                                title: clipResult.title,
                              })
                            : t("clip.savedToast", { title: clipResult.title })}
                      </span>
                    </div>
                    {clipResult.articleId != null && onOpenArticle && (
                      <button
                        type="button"
                        className="s-btn sm"
                        onClick={() => {
                          onOpenArticle(clipResult.articleId);
                        }}
                      >
                        {t("clip.readNow")}
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        <div className="explore-footer">
          {showFolderSelect ? (
            <select
              className="s-select"
              aria-label={t("addFeed.folderLabel")}
              value={folderId ?? ""}
              onChange={(e) =>
                setFolderId(e.target.value ? Number(e.target.value) : null)
              }
            >
              <option value="">{t("addFeed.noFolder")}</option>
              {flattenFoldersWithPath(folders.data ?? []).map(
                ({ folder: f, pathLabel }) => (
                  <option key={f.id} value={f.id}>
                    {pathLabel}
                  </option>
                ),
              )}
            </select>
          ) : (
            <span />
          )}

          <div className="add-source-footer-actions">
            {tab === "explore" ||
            tab === "rsshub" ||
            tab === "podcasts" ||
            tab === "local" ? (
              <button type="button" className="s-btn" onClick={onClose}>
                {t("common.done")}
              </button>
            ) : (
              <>
                <button type="button" className="s-btn" onClick={onClose}>
                  {t("common.cancel")}
                </button>
                {tab === "feed" ? (
                  <button
                    type="button"
                    className="s-btn primary"
                    onClick={submit}
                    disabled={!url.trim() || add.isPending}
                  >
                    <Icon name="plus" size={12} />
                    {add.isPending
                      ? t("addFeed.adding")
                      : t("addFeed.subscribe")}
                  </button>
                ) : tab === "import" ? (
                  <button
                    type="button"
                    className="s-btn primary"
                    onClick={submit}
                    disabled={
                      foloPreview
                        ? foloPreview.importable === 0 ||
                          importFolo.isPending ||
                          fetchPreview.isPending
                        : !foloUrl.trim() || fetchPreview.isPending
                    }
                  >
                    <Icon name="plus" size={12} />
                    {foloPreview
                      ? importFolo.isPending
                        ? t("addFeed.foloImporting")
                        : t("addFeed.foloImport", {
                            count: foloPreview.importable,
                          })
                      : fetchPreview.isPending
                        ? t("addFeed.foloFetching")
                        : t("addFeed.foloFetch")}
                  </button>
                ) : tab === "webpage" ? (
                  <button
                    type="button"
                    className="s-btn primary"
                    onClick={submit}
                    disabled={!htmlCanSubscribe}
                  >
                    <Icon name="plus" size={12} />
                    {addHtmlFeed.isPending
                      ? t("addFeed.adding")
                      : t("addFeed.subscribe")}
                  </button>
                ) : tab === "script" ? (
                  <button
                    type="button"
                    className="s-btn primary"
                    onClick={submit}
                    disabled={!scriptCanSubscribe}
                  >
                    <Icon name="plus" size={12} />
                    {addScriptFeed.isPending
                      ? t("addFeed.adding")
                      : t("addFeed.subscribe")}
                  </button>
                ) : tab === "clip" ? (
                  <button
                    type="button"
                    className="s-btn primary"
                    onClick={submit}
                    disabled={!clipUrlInput.trim() || clipPage.isPending}
                  >
                    <Icon name="bookmark" size={12} />
                    {clipPage.isPending
                      ? t("clip.clipping")
                      : t("clip.saveButton")}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="s-btn primary"
                    onClick={submit}
                    disabled={!newsletterReady || addNewsletter.isPending}
                  >
                    <Icon name="plus" size={12} />
                    {addNewsletter.isPending
                      ? t("addFeed.connecting")
                      : t("addFeed.connect")}
                  </button>
                )}
              </>
            )}
          </div>
        </div>

        {feedPreviewTarget && (
          <FeedQuickPreviewPopover
            url={feedPreviewTarget.feedUrl}
            initialTitle={feedPreviewTarget.title}
            initialSiteUrl={feedPreviewTarget.siteUrl}
            isSubscribed={subscribedUrls.has(feedPreviewTarget.feedUrl)}
            subscribedUrls={subscribedUrls}
            isSubscribing={
              add.isPending && add.variables === feedPreviewTarget.feedUrl
            }
            subscribeDisabled={add.isPending}
            onSubscribe={(targetUrl) => add.mutate(targetUrl)}
            onClose={() => setFeedPreviewTarget(null)}
          />
        )}
      </div>
    </div>
  );
}

/** One discovery result row with preview and quick-subscribe buttons. */
function DiscoverRow({
  result,
  disabled,
  onPreview,
  onSubscribe,
  previewLabel,
  addLabel,
}: {
  result: DiscoveryResult;
  disabled: boolean;
  onPreview: () => void;
  onSubscribe: () => void;
  previewLabel: string;
  addLabel: string;
}) {
  return (
    // biome-ignore lint/a11y/useFocusableInteractive: pre-existing accessibility pattern preserved during Biome adoption
    <div className="discover-row" role="option" aria-selected={false}>
      <div className="discover-text">
        <span className="discover-title">{result.title}</span>
        {result.description && (
          <span className="discover-desc">{result.description}</span>
        )}
        {!result.description && (
          <span className="discover-desc discover-url">{result.feedUrl}</span>
        )}
      </div>
      <div className="discover-row-actions">
        <button
          type="button"
          className="s-btn discover-preview"
          onClick={onPreview}
          aria-label={`${previewLabel} — ${result.title}`}
        >
          <Icon name="eye" size={11} />
          {previewLabel}
        </button>
        <button
          type="button"
          className="s-btn discover-add"
          onClick={onSubscribe}
          disabled={disabled}
          aria-label={`${addLabel} — ${result.title}`}
        >
          <Icon name="plus" size={11} />
          {addLabel}
        </button>
      </div>
    </div>
  );
}

/** One podcast search result row with artwork, author, episode count, and subscribe button. */
function PodcastResultRow({
  result,
  disabled,
  isAdding = false,
  isSubscribed = false,
  onSubscribe,
  addLabel,
  addingLabel,
  subscribedLabel,
  episodesLabel,
}: {
  result: PodcastSearchResult;
  disabled: boolean;
  isAdding?: boolean;
  isSubscribed?: boolean;
  onSubscribe: () => void;
  addLabel: string;
  addingLabel: string;
  subscribedLabel: string;
  episodesLabel: string | null;
}) {
  const metaParts = [result.author, result.description, episodesLabel].filter(
    Boolean,
  );
  const buttonLabel = isSubscribed
    ? subscribedLabel
    : isAdding
      ? addingLabel
      : addLabel;
  return (
    // biome-ignore lint/a11y/useFocusableInteractive: matches DiscoverRow listbox option semantics
    <div
      className="discover-row podcast-result-row"
      role="option"
      aria-selected={false}
    >
      {result.artworkUrl ? (
        <img
          className="podcast-result-art"
          src={result.artworkUrl}
          alt=""
          width={40}
          height={40}
          loading="lazy"
        />
      ) : (
        <span className="podcast-result-art podcast-result-art-fallback">
          <Icon name="headphones" size={16} />
        </span>
      )}
      <div className="discover-text">
        <span className="discover-title">{result.title}</span>
        {metaParts.length > 0 && (
          <span className="discover-desc">{metaParts.join(" · ")}</span>
        )}
      </div>
      <button
        type="button"
        className="s-btn discover-add"
        onClick={onSubscribe}
        disabled={disabled}
        aria-busy={isAdding || undefined}
        aria-label={`${buttonLabel} — ${result.title}`}
      >
        {isSubscribed ? (
          <Icon name="check" size={11} />
        ) : !isAdding ? (
          <Icon name="plus" size={11} />
        ) : null}
        {buttonLabel}
      </button>
    </div>
  );
}
