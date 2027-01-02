// Thin typed wrappers over the Tauri command surface (src-tauri/src/commands.rs).

import { Channel, invoke } from "@tauri-apps/api/core";
import type {
  BriefingEngineConfig,
  BriefingProfileId,
} from "./lib/briefingProfiles";
import type { RssFeedPreviewResponse } from "./lib/feedPreviewTypes";
import { type ImageBytesResponse, imageBytes } from "./lib/imageBytes";
import type {
  AiBriefing,
  AiChatMessageRow,
  AiChatSession,
  AiContextRef,
  AiEvent,
  AiRoutingConfig,
  AiUsageSummary,
  AnkiExportResult,
  ArticleDetail,
  ArticleInfoCardData,
  ArticlePreviewTranslation,
  ArticleQuery,
  ArticleSummary,
  BriefingGap,
  BriefingImChannel,
  BriefingRun,
  BriefingSchedule,
  BriefingScheduleInput,
  BriefingSmtpConfig,
  BulkRetryResult,
  CandidateTopicsResponse,
  ClipUrlResult,
  CustomScriptConfig,
  CustomScriptListResponse,
  CustomScriptPreviewResponse,
  DedupCleanupMode,
  DedupCleanupResult,
  DedupDigestStats,
  DedupEvent,
  DiagnosticExportFormat,
  DiagnosticExportResult,
  DiagnosticSummary,
  DiscoveryResult,
  EmbeddingIndexStatus,
  Feed,
  FeedHealthSummary,
  FeedHttpFetchOptions,
  FeedViewMode,
  Folder,
  FoloImportReport,
  FoloListPreview,
  Highlight,
  HighlightWithArticle,
  HtmlPreviewResponse,
  HtmlSelectorRecipe,
  HybridSearchHit,
  ImChannelTestResult,
  InterestSignal,
  LocalDocImportItem,
  MarkDirection,
  McpClientId,
  McpConnectResult,
  McpHttpServerStatus,
  McpSetupStatus,
  NewsletterInput,
  OllamaModelInfo,
  OpmlImportSelection,
  OpmlPreview,
  ParserTestResult,
  PlatformAuthStatus,
  PlatformId,
  PlaybackPosition,
  PodcastAsrConfig,
  PodcastAsrConfigInput,
  PodcastAsrProgressEvent,
  PodcastAsrStatus,
  PodcastChapter,
  PodcastDownload,
  PodcastSearchResult,
  PodcastTranscriptResult,
  ReadingAnalytics,
  ReadingSessionInput,
  RefreshProgress,
  RelatedArticle,
  ResolvedStarterPack,
  ReviewRating,
  RsshubCatalog,
  RsshubEngineInfo,
  RsshubEngineStatus,
  RsshubEngineUpdateInfo,
  RsshubRouteRow,
  Rule,
  RuleAction,
  RuleActionConfig,
  RuleCondition,
  RulePreview,
  RuleRewrite,
  SavedView,
  SavedViewCount,
  SavedViewInput,
  SavedViewPreview,
  SavedViewValidation,
  SearchMode,
  SemanticModelSlot,
  SemanticOverviewStatus,
  SemanticPreset,
  SemanticRetagReport,
  SmartCounts,
  StarterPackSubscribeResult,
  Tag,
  TagSuggestion,
  Topic,
  TopicArticlePage,
  TopicArticleSort,
  TopicBriefingFilter,
  TopicEvidenceFilter,
  TopicHealthReport,
  TopicInput,
  TopicMatch,
  TopicMilestone,
  TopicPreviewResult,
  TopicTimelineDay,
  TranslateEvent,
  TrendScanReport,
  TriageCounts,
  TriageFilter,
  TriageProgressEvent,
  UndoDedupResult,
  WebxtractEngineInfo,
  WebxtractEngineStatus,
  WebxtractEngineUpdateInfo,
} from "./types";

// ── folders ──
export const listSystemFonts = () => invoke<string[]>("list_system_fonts");
export const listFolders = () => invoke<Folder[]>("list_folders");
export const createFolder = (name: string, parentId?: number | null) =>
  invoke<number>("create_folder", { name, parentId: parentId ?? null });
export const moveFolder = (id: number, parentId: number | null) =>
  invoke<void>("move_folder", { id, parentId });
export const renameFolder = (id: number, name: string) =>
  invoke<void>("rename_folder", { id, name });
export const deleteFolder = (id: number) =>
  invoke<void>("delete_folder", { id });

// ── images ──
/** Fetch an image's raw bytes via the backend, which walks Referer fallbacks
 *  (none → image origin → article URL) until the host serves it — hotlink
 *  protection demands different Referers on different hosts. Used by the
 *  reader's "Save image" action and to retry images the webview itself failed
 *  to load. `pageUrl` is the embedding article's link. */
export const fetchImage = (url: string, pageUrl?: string | null) =>
  invoke<ImageBytesResponse>("fetch_image", {
    url,
    pageUrl: pageUrl ?? null,
  }).then(imageBytes);

/** Copy an article image's decoded bitmap to the native system clipboard in
 *  Rust (fetch/cache + Referer walk or data: URL → decode → clipboard). */
export const copyImage = (url: string, pageUrl?: string | null) =>
  invoke<void>("copy_image", { url, pageUrl: pageUrl ?? null });

/** "Save to local" via a native save dialog, entirely in Rust (fetch → dialog →
 *  write). Returns whether a file was actually written — false when the user
 *  cancels. Kept in Rust so a large image never round-trips the JSON IPC
 *  channel as a number array. */
export const saveImage = (
  url: string,
  pageUrl?: string | null,
  alt?: string | null,
) =>
  invoke<boolean>("save_image", {
    url,
    pageUrl: pageUrl ?? null,
    alt: alt ?? null,
  });

/** Return the local loopback HTTP bridge origin (`http://localhost:<port>`)
 *  used to host embedded YouTube players with a valid HTTP `Referer` header
 *  when running under Tauri's `tauri://localhost` origin. */
export const getYoutubeEmbedOrigin = () =>
  invoke<string>("get_youtube_embed_origin");

export interface YoutubeViewBoundsPayload {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
}

/** Open (or navigate and reposition) the native child webview hosting the
 *  loopback YouTube embed page (`http://localhost:<port>/embed/<videoId>`). */
export const openYoutubeView = (videoId: string, b: YoutubeViewBoundsPayload) =>
  invoke<void>("open_youtube_view", { videoId, ...b });

/** Reposition, resize, and toggle visibility of the YouTube child webview. */
export const setYoutubeViewBounds = (b: YoutubeViewBoundsPayload) =>
  invoke<void>("set_youtube_view_bounds", { ...b });

/** Seek and resume playback in the YouTube child webview (transcript jump). */
export const seekYoutubeView = (seconds: number) =>
  invoke<void>("seek_youtube_view", { seconds });

/** Tear down the YouTube child webview. */
export const closeYoutubeView = () => invoke<void>("close_youtube_view");

/** Reload the active YouTube child webview. */
export const reloadYoutubeView = () => invoke<void>("reload_youtube_view");

/** Open (or focus) the in-app YouTube sign-in window sharing the player's
 *  persistent WebView cookie store. */
export const openYoutubeSignin = () => invoke<void>("open_youtube_signin");

/** Check whether Papr's shared WebView cookie store currently holds a signed-in
 *  YouTube/Google session cookie. */
export const getYoutubeAuthStatus = () =>
  invoke<boolean>("get_youtube_auth_status");

// ── unified platform auth (Xiaohongshu / YouTube) ──
export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function defaultPlatformAuthStatus(
  platform: PlatformId,
): PlatformAuthStatus {
  return {
    platform,
    signedIn: false,
    circuitOpen: false,
    needsReauth: false,
    errorCode: null,
    reason: null,
    trippedAt: null,
    cookieUpdatedAt: null,
    recommendAltAccount: platform === "xiaohongshu",
  };
}

/** Open (or focus) the in-app Xiaohongshu sign-in / captcha verification window
 *  sharing Papr's persistent WebView cookie store. */
export const openXiaohongshuSignin = (targetUrl?: string | null) => {
  if (!isTauriRuntime()) return Promise.resolve();
  return invoke<void>("open_xiaohongshu_signin", {
    targetUrl: targetUrl ?? null,
  });
};

/** Query the current auth and circuit-breaker status for one platform. */
export const getPlatformAuthStatus = (platform: PlatformId) => {
  if (!isTauriRuntime()) {
    return Promise.resolve(defaultPlatformAuthStatus(platform));
  }
  return invoke<PlatformAuthStatus>("get_platform_auth_status", { platform });
};

/** Query auth and circuit-breaker statuses for all managed platforms. */
export const listPlatformAuthStatuses = () => {
  if (!isTauriRuntime()) {
    return Promise.resolve([
      defaultPlatformAuthStatus("xiaohongshu"),
      defaultPlatformAuthStatus("youtube"),
    ]);
  }
  return invoke<PlatformAuthStatus[]>("list_platform_auth_statuses");
};

/** Clear stored platform auth credentials / re-auth flags. */
export const clearPlatformAuth = (platform: PlatformId) => {
  if (!isTauriRuntime()) {
    return Promise.resolve(defaultPlatformAuthStatus(platform));
  }
  return invoke<PlatformAuthStatus>("clear_platform_auth", { platform });
};

/** Manually reset a platform's circuit breaker / re-auth pause state. */
export const resetPlatformCircuitBreaker = (platform: PlatformId) => {
  if (!isTauriRuntime()) {
    return Promise.resolve(defaultPlatformAuthStatus(platform));
  }
  return invoke<PlatformAuthStatus>("reset_platform_circuit_breaker", {
    platform,
  });
};

/** Explicitly sync cookies from Papr's shared WebView cookie store. */
export const syncPlatformCookies = (platform: PlatformId) => {
  if (!isTauriRuntime()) {
    return Promise.resolve(defaultPlatformAuthStatus(platform));
  }
  return invoke<PlatformAuthStatus>("sync_platform_cookies", { platform });
};

// ── feeds ──
export const listFeeds = () => invoke<Feed[]>("list_feeds");
export const addFeed = (url: string, folderId: number | null) =>
  invoke<Feed>("add_feed", { url, folderId });
export const previewRssFeed = (url: string, maxItems?: number) =>
  invoke<RssFeedPreviewResponse>("preview_rss_feed", {
    url,
    maxItems: maxItems ?? null,
  });
export const previewHtmlSelectorFeed = (
  url: string,
  recipe: HtmlSelectorRecipe | null = null,
) => invoke<HtmlPreviewResponse>("preview_html_selector_feed", { url, recipe });
export const addHtmlSelectorFeed = (
  title: string | null,
  recipe: HtmlSelectorRecipe,
  folderId: number | null,
) => invoke<Feed>("add_html_selector_feed", { title, recipe, folderId });
export const getHtmlSelectorRecipe = (feedId: number) =>
  invoke<HtmlSelectorRecipe>("get_html_selector_recipe", { feedId });
export const updateHtmlSelectorRecipe = (
  feedId: number,
  recipe: HtmlSelectorRecipe,
) => invoke<Feed>("update_html_selector_recipe", { feedId, recipe });
export const listCustomScripts = () =>
  invoke<CustomScriptListResponse>("list_custom_scripts");
export const previewCustomScriptFeed = (config: CustomScriptConfig) =>
  invoke<CustomScriptPreviewResponse>("preview_custom_script_feed", { config });
export const addCustomScriptFeed = (
  title: string | null,
  config: CustomScriptConfig,
  folderId: number | null,
) => invoke<Feed>("add_custom_script_feed", { title, config, folderId });
export const getCustomScriptConfig = (feedId: number) =>
  invoke<CustomScriptConfig>("get_custom_script_config", { feedId });
export const updateCustomScriptConfig = (
  feedId: number,
  config: CustomScriptConfig,
) => invoke<Feed>("update_custom_script_config", { feedId, config });
/**
 * Discover feeds matching a query — curated directory + live page scrape.
 * `lang` is the UI language; the curated directory is scoped to it so the
 * recommendations are in a language the user reads.
 */
export const searchFeedDirectory = (query: string, lang: string) =>
  invoke<DiscoveryResult[]>("search_feed_directory", { query, lang });
/** Search Apple's iTunes Podcast directory for podcasts with RSS feeds. */
export const searchPodcasts = (query: string, lang: string) =>
  invoke<PodcastSearchResult[]>("search_podcasts", { query, lang });
/** Load the synced podcast playback position for an article from SQLite. */
export const getPlaybackPosition = (articleId: number) =>
  invoke<PlaybackPosition | null>("get_playback_position", { articleId });
/** Persist (or near-end clear) a podcast playback position in SQLite. */
export const savePlaybackPosition = (
  articleId: number,
  positionSecs: number,
  durationSecs?: number | null,
  updatedAt?: number,
) =>
  invoke<PlaybackPosition | null>("save_playback_position", {
    articleId,
    positionSecs,
    durationSecs: durationSecs ?? null,
    updatedAt: updatedAt ?? null,
  });
/** Fetch, parse, and cache a podcast episode's `<podcast:transcript>` cues. */
export const fetchPodcastTranscript = (articleId: number) =>
  invoke<PodcastTranscriptResult>("fetch_podcast_transcript", { articleId });

/** Fetch, parse, and cache a podcast episode's structured `<podcast:chapters>` JSON. */
export const fetchPodcastChapters = (articleId: number) =>
  invoke<PodcastChapter[]>("fetch_podcast_chapters", { articleId });

/** Download a podcast episode's enclosure into the local offline cache. */
export const downloadPodcastEpisode = (articleId: number) =>
  invoke<PodcastDownload>("download_podcast_episode", { articleId });

/** Cancel an active podcast episode download and remove any partial file. */
export const cancelPodcastDownload = (articleId: number) =>
  invoke<boolean>("cancel_podcast_download", { articleId });

/** Delete a cached podcast episode file and remove its database record. */
export const deletePodcastDownload = (articleId: number) =>
  invoke<boolean>("delete_podcast_download", { articleId });

/** Fetch offline download metadata for a single podcast episode. */
export const getPodcastDownload = (articleId: number) =>
  invoke<PodcastDownload | null>("get_podcast_download", { articleId });

/** List all offline podcast download records. */
export const listPodcastDownloads = () =>
  invoke<PodcastDownload[]>("list_podcast_downloads");

/** Resolve a local HTTP Range-capable playback URL for an offline-cached episode. */
export const getPodcastAudioUrl = (articleId: number) =>
  invoke<string | null>("get_podcast_audio_url", { articleId });

/** Inspect local Qwen3-ASR 0.6B model & CrispASR binary install status. */
export const getPodcastAsrStatus = () =>
  invoke<PodcastAsrStatus>("get_podcast_asr_status");

/** Download the CrispASR binary and Qwen3-ASR 0.6B GGUF model on demand. */
export function downloadPodcastAsrModel(
  runId: string,
  onEvent?: (ev: PodcastAsrProgressEvent) => void,
): Promise<PodcastAsrStatus> {
  const channel = new Channel<PodcastAsrProgressEvent>();
  if (onEvent) channel.onmessage = onEvent;
  return invoke<PodcastAsrStatus>("download_podcast_asr_model", {
    runId,
    onEvent: channel,
  });
}

/** Delete cached local Qwen3-ASR model and CrispASR binary files. */
export const deletePodcastAsrModel = () =>
  invoke<PodcastAsrStatus>("delete_podcast_asr_model");

/** Read persisted Podcast ASR configuration from SQLite settings. */
export const getPodcastAsrConfig = () =>
  invoke<PodcastAsrConfig>("get_podcast_asr_config");

/** Save Podcast ASR configuration (mode, language, cloud provider & key). */
export const savePodcastAsrConfig = (config: PodcastAsrConfigInput) =>
  invoke<PodcastAsrConfig>("save_podcast_asr_config", { config });

/** Transcribe a podcast episode's audio into Papr's transcript HTML format. */
export function transcribePodcastAudio(
  articleId: number,
  runId: string,
  onEvent?: (ev: PodcastAsrProgressEvent) => void,
  forceAsr?: boolean,
): Promise<PodcastTranscriptResult> {
  const channel = new Channel<PodcastAsrProgressEvent>();
  if (onEvent) channel.onmessage = onEvent;
  return invoke<PodcastTranscriptResult>("transcribe_podcast_audio", {
    articleId,
    runId,
    forceAsr: forceAsr ?? null,
    onEvent: channel,
  });
}

/** Cancel an active podcast ASR transcription or model download run. */
export const cancelPodcastAsr = (runId: string) =>
  invoke<void>("cancel_podcast_asr", { runId });
export const deleteFeed = (id: number) => invoke<void>("delete_feed", { id });
export const moveFeed = (id: number, folderId: number | null) =>
  invoke<void>("move_feed", { id, folderId });
export const getFeedHealthSummary = (opts?: {
  dormantDays?: number;
  highNoiseDays?: number;
  highNoiseThreshold?: number;
}) =>
  invoke<FeedHealthSummary>("get_feed_health_summary", {
    dormantDays: opts?.dormantDays ?? null,
    highNoiseDays: opts?.highNoiseDays ?? null,
    highNoiseThreshold: opts?.highNoiseThreshold ?? null,
  });
export const bulkRetryFeeds = (feedIds: number[]) =>
  invoke<BulkRetryResult>("bulk_retry_feeds", { feedIds });
export const bulkSetFeedsPaused = (feedIds: number[], paused: boolean) =>
  invoke<number>("bulk_set_feeds_paused", { feedIds, paused });
export const bulkMoveFeeds = (feedIds: number[], folderId: number | null) =>
  invoke<number>("bulk_move_feeds", { feedIds, folderId });
export const bulkDeleteFeeds = (feedIds: number[]) =>
  invoke<number>("bulk_delete_feeds", { feedIds });
export const renameFeed = (id: number, title: string) =>
  invoke<void>("rename_feed", { id, title });
/** Re-point a subscription at a new feed URL (the edit-feed dialog). The
 *  backend validates the new address (fetch + parse, like adding a feed)
 *  before writing; the feed keeps its id, articles and per-feed settings. */
export const editFeedUrl = (id: number, url: string) =>
  invoke<Feed>("edit_feed_url", { id, url });
/** Set a feed's refresh interval (minutes). `null` follows the global
 *  setting; `525600` opts the feed out of automatic refresh. */
export const setFeedRefreshInterval = (id: number, minutes: number | null) =>
  invoke<void>("set_feed_refresh_interval", { id, minutes });
/** Read a feed's per-feed HTTP fetch overrides (`null` = follow global). */
export const getFeedHttpFetchOptions = async (
  id: number,
): Promise<FeedHttpFetchOptions | null> => {
  const raw = await invoke<string | null>("get_setting", {
    key: `feed_http_options:${id}`,
  });
  if (!raw) return null;
  try {
    return JSON.parse(raw) as FeedHttpFetchOptions;
  } catch {
    return null;
  }
};
/** Persist (or clear) a feed's per-feed HTTP fetch overrides. */
export const setFeedHttpFetchOptions = (
  id: number,
  options: FeedHttpFetchOptions | null,
) =>
  invoke<void>("set_setting", {
    key: `feed_http_options:${id}`,
    value: options ? JSON.stringify(options) : "",
  });
/** Toggle a feed's auto-translate flag. When on, opening an article from the
 *  feed translates it into the configured target language straight away. */
export const setFeedAutoTranslate = (id: number, enabled: boolean) =>
  invoke<void>("set_feed_auto_translate", { id, enabled });
/** Set a feed's per-feed open mode. `null` reverts to the default behaviour
 *  (reader view, honouring the global auto-extract preference). */
export const setFeedOpenMode = (
  id: number,
  mode: "reader" | "extracted" | "web" | null,
) => invoke<void>("set_feed_open_mode", { id, mode });

/** Set a feed's per-feed list layout override (`"list"`, `"card"`, `"gallery"`).
 *  `null` reverts to visual-source default / global viewMode. */
export const setFeedViewMode = (id: number, mode: FeedViewMode | null) =>
  invoke<void>("set_feed_view_mode", { id, mode });

// ── local reading analytics ──
export const recordReadingSession = (input: ReadingSessionInput) =>
  invoke<boolean>("record_reading_session", { input });

export const getReadingAnalytics = (windowDays: number | null) =>
  invoke<ReadingAnalytics>("get_reading_analytics", { windowDays });

export const clearReadingSessions = () =>
  invoke<number>("clear_reading_sessions");

// ── local documents & web clipping ──
export const pickLocalDocuments = () =>
  invoke<string[]>("pick_local_documents");

export const importLocalDocuments = (
  paths: string[],
  folderId: number | null = null,
) =>
  invoke<LocalDocImportItem[]>("import_local_documents", { paths, folderId });

export const reimportLocalDocument = (articleId: number) =>
  invoke<LocalDocImportItem>("reimport_local_document", { articleId });

export const openLocalDocumentFile = (articleId: number) =>
  invoke<void>("open_local_document_file", { articleId });

export const clipUrl = (url: string) =>
  invoke<ClipUrlResult>("clip_url", { url });

/** Refresh feeds, reporting progress through the supplied callback. With no
 *  `scope` this refreshes every feed; pass `{ feedId }` for a single feed or
 *  `{ folderId }` for every feed in one folder. */
export function refreshFeeds(
  onProgress?: (p: RefreshProgress) => void,
  scope?: { feedId?: number; folderId?: number },
): Promise<number> {
  const channel = new Channel<RefreshProgress>();
  if (onProgress) channel.onmessage = onProgress;
  return invoke<number>("refresh_feeds", {
    onProgress: channel,
    feedId: scope?.feedId ?? null,
    folderId: scope?.folderId ?? null,
  });
}

// ── articles ──
export const listArticles = (
  query: ArticleQuery,
  unreadOnly: boolean,
  search: string | null,
  oldestFirst: boolean,
  limit: number,
  offset: number,
  triageFilter: TriageFilter = "all",
) =>
  invoke<ArticleSummary[]>("list_articles", {
    query,
    unreadOnly,
    search,
    oldestFirst,
    limit,
    offset,
    triageFilter,
  });

// ── AI triage (PR-03) ──
export function triageRunBatch(
  runId: string,
  query: ArticleQuery,
  unreadOnly: boolean,
  includeFailed: boolean,
  limit: number,
  onEvent: (e: TriageProgressEvent) => void,
): Promise<void> {
  const channel = new Channel<TriageProgressEvent>();
  channel.onmessage = onEvent;
  return invoke<void>("triage_run_batch", {
    runId,
    query,
    unreadOnly,
    includeFailed,
    limit,
    onEvent: channel,
  });
}

export const triageCancelRun = (runId: string) =>
  invoke<void>("triage_cancel_run", { runId });

export const triageGetCounts = (query: ArticleQuery, unreadOnly: boolean) =>
  invoke<TriageCounts>("triage_get_counts", { query, unreadOnly });

export const triageListLowReview = (
  query: ArticleQuery,
  unreadOnly: boolean,
  limit = 100,
) =>
  invoke<ArticleSummary[]>("triage_list_low_review", {
    query,
    unreadOnly,
    limit,
  });

export const triageRescueArticle = (articleId: number) =>
  invoke<string[]>("triage_rescue_article", { articleId });

export const triageDismissLowBatch = (articleIds: number[]) =>
  invoke<number>("triage_dismiss_low_batch", { articleIds });

export const triageListInterestSignals = () =>
  invoke<InterestSignal[]>("triage_list_interest_signals");

export const triageUpsertInterestSignal = (tag: string, weight: number) =>
  invoke<void>("triage_upsert_interest_signal", { tag, weight });

export const triageDeleteInterestSignal = (tagNorm: string) =>
  invoke<void>("triage_delete_interest_signal", { tagNorm });

export const triageClearInterestSignals = () =>
  invoke<void>("triage_clear_interest_signals");

/** Hybrid / keyword / semantic search: returns article summaries with the leg
 *  that surfaced each hit, so ⌘K can label it. Empty query → empty list. */
export const searchArticlesHybrid = (
  query: string,
  mode: SearchMode,
  limit = 10,
) =>
  invoke<HybridSearchHit[]>("search_articles_hybrid", { query, mode, limit });

/** Related older articles from cached vectors (empty until the index is warm). */
export const getRelatedArticles = (articleId: number, limit = 5) =>
  invoke<RelatedArticle[]>("get_related_articles", { articleId, limit });

export const embeddingGetStatus = () =>
  invoke<EmbeddingIndexStatus>("embedding_get_status");
export const embeddingDownloadModel = () =>
  invoke<void>("embedding_download_model");
export const embeddingDeleteModel = () =>
  invoke<void>("embedding_delete_model");
export const embeddingSetPaused = (paused: boolean) =>
  invoke<void>("embedding_set_paused", { paused });
export const embeddingRebuildIndex = () =>
  invoke<void>("embedding_rebuild_index");

export const semanticGetOverview = () =>
  invoke<SemanticOverviewStatus>("semantic_get_overview");
export const semanticSetPreset = (preset: SemanticPreset) =>
  invoke<SemanticOverviewStatus>("semantic_set_preset", { preset });
export const semanticSetRerankerEnabled = (enabled: boolean) =>
  invoke<SemanticOverviewStatus>("semantic_set_reranker_enabled", { enabled });
export const semanticDownloadModel = (slot?: SemanticModelSlot | null) =>
  invoke<SemanticOverviewStatus>("semantic_download_model", {
    slot: slot ?? null,
  });
export const semanticDeleteModel = (slot: SemanticModelSlot) =>
  invoke<SemanticOverviewStatus>("semantic_delete_model", { slot });
export const semanticRebuildIndex = () =>
  invoke<SemanticOverviewStatus>("semantic_rebuild_index");
export const semanticRetagArticles = (clearOldAutoTags: boolean, limit = 200) =>
  invoke<SemanticRetagReport>("semantic_retag_articles", {
    clearOldAutoTags,
    limit,
  });

/** 0-based position of `articleId` in the list these filters produce, or null
 *  when it isn't in that list (filtered out / different feed). Drives paging the
 *  middle pane down to an article opened from search. */
export const articleIndex = (
  query: ArticleQuery,
  unreadOnly: boolean,
  oldestFirst: boolean,
  articleId: number,
  triageFilter: TriageFilter = "all",
) =>
  invoke<number | null>("article_index", {
    query,
    unreadOnly,
    oldestFirst,
    articleId,
    triageFilter,
  });

export const getArticle = (id: number) =>
  invoke<ArticleDetail>("get_article", { id });
export const markRead = (id: number, read: boolean) =>
  invoke<void>("mark_read", { id, read });
export const markArticlesRead = (ids: number[], read: boolean) =>
  invoke<number>("mark_articles_read", { ids, read });
export const markArticlesReadIds = (ids: number[], read: boolean) =>
  invoke<number[]>("mark_articles_read_ids", { ids, read });
export const markArticlesStarred = (ids: number[], starred: boolean) =>
  invoke<number>("mark_articles_starred", { ids, starred });
export const markArticlesReadLater = (ids: number[], value: boolean) =>
  invoke<number>("mark_articles_read_later", { ids, value });
export const markStarred = (id: number, starred: boolean) =>
  invoke<void>("mark_starred", { id, starred });
export const markReadLater = (id: number, value: boolean) =>
  invoke<void>("mark_read_later", { id, value });
export const markAllRead = (query: ArticleQuery) =>
  invoke<number[]>("mark_all_read", { query });
export const markDirectionRead = (
  query: ArticleQuery,
  unreadOnly: boolean,
  oldestFirst: boolean,
  triageFilter: TriageFilter,
  anchorArticleId: number,
  direction: MarkDirection,
) =>
  invoke<number[]>("mark_direction_read", {
    query,
    unreadOnly,
    oldestFirst,
    triageFilter,
    anchorArticleId,
    direction,
  });
export const smartCounts = () => invoke<SmartCounts>("smart_counts");

// ── full-text extraction ──
export const extractFulltext = (articleId: number) =>
  invoke<string>("extract_fulltext", { articleId });

// ── OPML ──
export const importOpml = (content: string) =>
  invoke<number>("import_opml", { content });
export const exportOpml = () => invoke<string>("export_opml");
export const previewOpml = (content: string) =>
  invoke<OpmlPreview>("preview_opml", { content });
export const importOpmlSelected = (items: OpmlImportSelection[]) =>
  invoke<number>("import_opml_selected", { items });
export const exportOpmlSelected = (feedIds: number[]) =>
  invoke<string>("export_opml_selected", { feedIds });

// ── Folo lists ──
/** Fetch a Folo shared list for the import tab's preview. `mapTwitter`
 *  mirrors the import checkbox so the preview shows the same rewrite the
 *  import would apply. The stored `folo_token` setting (if any) is applied
 *  backend-side. */
export const fetchFoloList = (url: string, mapTwitter: boolean) =>
  invoke<FoloListPreview>("preview_folo_list", {
    url,
    mapTwitter,
    token: null,
  });
/** Import a Folo shared list's feeds into the chosen folder. */
export const importFoloList = (
  url: string,
  folderId: number | null,
  mapTwitter: boolean,
) =>
  invoke<FoloImportReport>("import_folo_list", {
    url,
    folderId,
    mapTwitter,
    token: null,
  });

// ── AI (streaming over a Channel) ──
export function aiSummarize(
  articleId: number,
  onToken: (e: AiEvent) => void,
  bypassBudgetOnce?: boolean,
): Promise<void> {
  const channel = new Channel<AiEvent>();
  channel.onmessage = onToken;
  return invoke<void>("ai_summarize", {
    articleId,
    onToken: channel,
    bypassBudgetOnce: bypassBudgetOnce ?? null,
  });
}

/** Generate a structured TE paper-instrument Article AI Info Card payload. */
export const generateArticleInfoCard = (
  articleId: number,
  targetLang?: string | null,
  bypassBudgetOnce?: boolean,
  runId?: string | null,
) =>
  invoke<ArticleInfoCardData>("generate_article_info_card", {
    articleId,
    targetLang: targetLang ?? null,
    bypassBudgetOnce: bypassBudgetOnce ?? null,
    runId: runId ?? null,
  });

/** Stream and cache an AI-generated Episode Guide (导读) for a podcast episode. */
export function aiPodcastGuide(
  articleId: number,
  onToken: (e: AiEvent) => void,
  bypassBudgetOnce?: boolean,
): Promise<void> {
  const channel = new Channel<AiEvent>();
  channel.onmessage = onToken;
  return invoke<void>("ai_podcast_guide", {
    articleId,
    onToken: channel,
    bypassBudgetOnce: bypassBudgetOnce ?? null,
  });
}

/** Stream and cache an AI-generated Intensive / Deep Read (精读) article for a podcast episode. */
export function aiPodcastDeepRead(
  articleId: number,
  onToken: (e: AiEvent) => void,
  bypassBudgetOnce?: boolean,
): Promise<void> {
  const channel = new Channel<AiEvent>();
  channel.onmessage = onToken;
  return invoke<void>("ai_podcast_deep_read", {
    articleId,
    onToken: channel,
    bypassBudgetOnce: bypassBudgetOnce ?? null,
  });
}

/** One prior turn of the article-chat conversation (`role` is `"user"` or
 *  `"assistant"`); mirrors the backend's `ChatTurn`. */
export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export function aiGlobalChat(
  runId: string,
  sessionId: string | null,
  contexts: AiContextRef[],
  history: ChatTurn[],
  question: string,
  onToken: (e: AiEvent) => void,
  bypassBudgetOnce?: boolean,
): Promise<void> {
  const channel = new Channel<AiEvent>();
  channel.onmessage = onToken;
  return invoke<void>("ai_global_chat", {
    runId,
    sessionId,
    contexts,
    history,
    question,
    bypassBudgetOnce: bypassBudgetOnce ?? null,
    onToken: channel,
  });
}

export const aiChatAbort = (runId: string) =>
  invoke<void>("ai_chat_abort", { runId });
export const aiChatListSessions = () =>
  invoke<AiChatSession[]>("ai_chat_list_sessions");
export const aiChatDeleteSession = (id: string) =>
  invoke<void>("ai_chat_delete_session", { id });
export const aiChatGetMessages = (sessionId: string) =>
  invoke<AiChatMessageRow[]>("ai_chat_get_messages", { sessionId });

/** One article handed to the importance scorer — summary fields only. */
export interface AiRateInput {
  id: number;
  title: string;
  feedTitle: string;
  snippet: string;
}
/** One returned importance score (0-10). `null` marks an id the model never
 *  actually scored — the backend still covers every input id exactly once,
 *  and the reader's `?? -1` fallback ranks unrated rows below real scores. */
export interface AiRating {
  id: number;
  score: number | null;
}
/** Score article importance for the reader's empty-state "sort by
 *  importance" quick action. One one-shot completion; the strict-JSON reply
 *  is parsed backend-side so callers get clean typed data. */
export const aiRateArticles = (
  articles: AiRateInput[],
  bypassBudgetOnce?: boolean,
) =>
  invoke<AiRating[]>("ai_rate_articles", {
    articles,
    bypassBudgetOnce: bypassBudgetOnce ?? null,
  });

export const aiListBriefings = () => invoke<AiBriefing[]>("ai_list_briefings");
export const aiDeleteBriefing = (id: number) =>
  invoke<void>("ai_delete_briefing", { id });
export const briefingGetEngineConfig = () =>
  invoke<BriefingEngineConfig>("briefing_get_engine_config");
export const briefingSaveEngineConfig = (config: BriefingEngineConfig) =>
  invoke<BriefingEngineConfig>("briefing_save_engine_config", { config });
export const briefingListSchedules = () =>
  invoke<BriefingSchedule[]>("briefing_list_schedules");
export const briefingCreateSchedule = (input: BriefingScheduleInput) =>
  invoke<BriefingSchedule>("briefing_create_schedule", { input });
export const briefingUpdateSchedule = (
  id: number,
  input: BriefingScheduleInput,
) => invoke<BriefingSchedule>("briefing_update_schedule", { id, input });
export const briefingToggleSchedule = (id: number, enabled: boolean) =>
  invoke<BriefingSchedule>("briefing_toggle_schedule", { id, enabled });
export const briefingDeleteSchedule = (id: number) =>
  invoke<void>("briefing_delete_schedule", { id });
export const briefingListRuns = (scheduleId?: number | null, limit?: number) =>
  invoke<BriefingRun[]>("briefing_list_runs", {
    scheduleId: scheduleId ?? null,
    limit: limit ?? 50,
  });
export const briefingListGaps = () =>
  invoke<BriefingGap[]>("briefing_list_gaps");
export const briefingBackfillGaps = (scheduleId?: number | null) =>
  invoke<BriefingRun[]>("briefing_backfill_gaps", {
    scheduleId: scheduleId ?? null,
  });
export const briefingRetryRun = (scheduleId: number, scheduledDate: string) =>
  invoke<BriefingRun>("briefing_retry_run", { scheduleId, scheduledDate });
export const briefingGetSmtpConfig = () =>
  invoke<BriefingSmtpConfig>("briefing_get_smtp_config");
export const briefingSaveSmtpConfig = (config: BriefingSmtpConfig) =>
  invoke<void>("briefing_save_smtp_config", { config });
export const briefingTestSmtp = (
  config: BriefingSmtpConfig,
  testTo?: string | null,
) =>
  invoke<void>("briefing_test_smtp", {
    config,
    testTo: testTo ?? null,
  });
export const briefingListImChannels = () =>
  invoke<BriefingImChannel[]>("briefing_list_im_channels");
export const briefingSaveImChannels = (channels: BriefingImChannel[]) =>
  invoke<BriefingImChannel[]>("briefing_save_im_channels", { channels });
export const briefingTestImChannel = (channel: BriefingImChannel) =>
  invoke<ImChannelTestResult>("briefing_test_im_channel", { channel });
export type CloudTtsProvider = "openai_compat" | "fish_audio";

export interface TtsEngineStatus {
  useCloud: boolean;
  useLocal?: boolean;
  mode: "auto" | "cloud" | "local" | "os";
  model: string | null;
  voice: string | null;
  missingCloudKey: boolean;
  missingLocalAssets?: boolean;
}

export interface SynthesizedTtsAudio {
  audioBase64: string;
  mimeType: string;
}

export interface CloudTtsModelItem {
  id: string;
  label: string;
  detail?: string | null;
}

export interface CloudTtsModelsResult {
  provider: CloudTtsProvider;
  models: CloudTtsModelItem[];
  voices: CloudTtsModelItem[];
}

export interface FetchCloudTtsModelsInput {
  provider?: CloudTtsProvider;
  apiKey?: string;
  baseUrl?: string;
}

export const getTtsEngineStatus = () =>
  invoke<TtsEngineStatus>("get_tts_engine_status");

export const synthesizeTtsSpeech = (text: string) =>
  invoke<SynthesizedTtsAudio>("synthesize_tts_speech", { text });

export const fetchCloudTtsModels = (input?: FetchCloudTtsModelsInput) =>
  invoke<CloudTtsModelsResult>("fetch_cloud_tts_models", { input });

/** Synthesize an AI Briefing to a playable WAV file via native Save dialog.
 *  Returns the saved file path, or `null` when the user cancels the dialog. */
export const exportBriefingAudio = (briefingId: number) =>
  invoke<string | null>("export_briefing_audio", { briefingId });
export function aiGenerateBriefing(
  args: {
    runId: string;
    days: number;
    folderId: number | null;
    feedId: number | null;
    unreadOnly: boolean;
    starredOnly: boolean;
    scopeLabel: string;
    profile?: BriefingProfileId | null;
    focusInstruction?: string | null;
  },
  onToken: (e: AiEvent) => void,
  bypassBudgetOnce?: boolean,
): Promise<AiBriefing | null> {
  const channel = new Channel<AiEvent>();
  channel.onmessage = onToken;
  return invoke<AiBriefing | null>("ai_generate_briefing", {
    ...args,
    profile: args.profile ?? null,
    focusInstruction: args.focusInstruction ?? null,
    onToken: channel,
    bypassBudgetOnce: bypassBudgetOnce ?? null,
  });
}

// ── AI dedup & merge (streamed progress over a Channel) ──
/** Merge similar unread articles of `query` into consolidated long-form
 *  digests. Progress streams over `onEvent` (scanning → clustersFound →
 *  clusterStarted/clusterMerged/clusterFailed* → done); the command resolves
 *  when the run finishes. Scoped server-side to the last `windowHours` and
 *  capped at 100 candidates / 8 sources per cluster. */
export function aiDedupArticles(
  args: {
    runId: string;
    query: ArticleQuery;
    windowHours?: number;
    bypassBudgetOnce?: boolean;
  },
  onEvent: (ev: DedupEvent) => void,
): Promise<void> {
  const ch = new Channel<DedupEvent>();
  ch.onmessage = onEvent;
  return invoke("ai_dedup_articles", {
    runId: args.runId,
    query: args.query,
    windowHours: args.windowHours ?? 72,
    bypassBudgetOnce: args.bypassBudgetOnce ?? null,
    onEvent: ch,
  });
}

/** Undo one AI-dedup merge: delete the merged article and restore its original
 *  sources to unread. */
export function dedupUndoMerge(
  mergedArticleId: number,
): Promise<UndoDedupResult> {
  return invoke("dedup_undo_merge", { mergedArticleId });
}

/** Undo a whole AI-dedup run: delete every article the run merged and restore
 *  all of their original sources to unread. */
export function dedupUndoRun(runId: string): Promise<UndoDedupResult> {
  return invoke("dedup_undo_run", { runId });
}

/** Permanently delete a single AI-merged digest article without restoring its
 *  original sources to unread. */
export function dedupDeleteDigest(mergedArticleId: number): Promise<number> {
  return invoke("dedup_delete_digest", { mergedArticleId });
}

/** Bulk-clean AI-merged digests (`read` / `expired` / `all`), always keeping
 *  starred, read-later, highlighted, and topic-milestone digests. */
export function dedupCleanupDigests(
  mode: DedupCleanupMode,
  opts?: { days?: number; readOnly?: boolean },
): Promise<DedupCleanupResult> {
  return invoke("dedup_cleanup_digests", {
    mode,
    days: opts?.days ?? null,
    readOnly: opts?.readOnly ?? null,
  });
}

/** Summary counts of AI-merged digest articles currently stored in the library. */
export function dedupDigestStats(): Promise<DedupDigestStats> {
  return invoke("dedup_digest_stats");
}

/** Translate the article body into `lang` using `engine` (`llm` / `google` /
 *  `deepl` / `bing`). Progress is reported per batch over `onEvent` (start →
 *  batch* → done); the full result is also persisted and returned via the final
 *  `done` event. */
export function aiTranslate(
  articleId: number,
  lang: string,
  engine: string,
  onEvent: (e: TranslateEvent) => void,
  bypassBudgetOnce?: boolean,
  force?: boolean,
): Promise<void> {
  const channel = new Channel<TranslateEvent>();
  channel.onmessage = onEvent;
  return invoke<void>("ai_translate", {
    articleId,
    lang,
    engine,
    onEvent: channel,
    bypassBudgetOnce: bypassBudgetOnce ?? null,
    force: force ?? null,
  });
}

/** Request graceful inter-batch cancellation for an in-flight article
 *  translation. Returns `true` if an active run was signalled. */
export function aiCancelTranslation(articleId: number): Promise<boolean> {
  return invoke<boolean>("ai_cancel_translation", { articleId });
}

/** Translate only the list preview fields for an article and persist them in the
 *  preview cache. */
export const translateArticlePreview = (
  articleId: number,
  lang: string,
  engine: string,
  bypassBudgetOnce?: boolean,
) =>
  invoke<ArticlePreviewTranslation>("translate_article_preview", {
    articleId,
    lang,
    engine,
    bypassBudgetOnce: bypassBudgetOnce ?? null,
  });

// ── RSSHub route marketplace ──
/** The whole bundled route catalog (slim JSON). Cached for the session —
 *  it is a compile-time snapshot, so it never goes stale. */
export const rsshubMarketplaceCatalog = () =>
  invoke<RsshubCatalog>("rsshub_marketplace_catalog");
export const rsshubRoutesInstalled = () =>
  invoke<RsshubRouteRow[]>("rsshub_routes_installed");
/** Install a route template from the catalog (keeps config on re-install). */
export const rsshubRouteInstall = (path: string) =>
  invoke<void>("rsshub_route_install", { path });
/** Uninstall a route template. Subscriptions stay but stop refreshing. */
export const rsshubRouteUninstall = (path: string) =>
  invoke<void>("rsshub_route_uninstall", { path });
export const rsshubRouteSetEnabled = (path: string, enabled: boolean) =>
  invoke<void>("rsshub_route_set_enabled", { path, enabled });
/** Replace a route's environment variables. */
export const rsshubRouteSetEnv = (path: string, env: Record<string, string>) =>
  invoke<void>("rsshub_route_set_env", { path, env });
/** Probe one route through the local engine (the marketplace "test" button).
 *  Throws a coded error the caller localises. */
export const rsshubTestRoute = (path: string) =>
  invoke<ParserTestResult>("rsshub_test_route", { path });

export const engineStatus = () => invoke<RsshubEngineStatus>("engine_status");
export const engineCheckUpdate = (useCnMirror: boolean) =>
  invoke<RsshubEngineUpdateInfo>("engine_check_update", { useCnMirror });
export const engineInstallOrUpdate = (
  useCnMirror: boolean,
  targetVersion?: string,
) =>
  invoke<RsshubEngineInfo>("engine_install_or_update", {
    useCnMirror,
    targetVersion: targetVersion ?? null,
  });
export const engineInstallBrowser = () =>
  invoke<RsshubEngineInfo>("engine_install_browser");
export const engineUninstallBrowser = () =>
  invoke<RsshubEngineInfo>("engine_uninstall_browser");
export const engineUninstall = () => invoke<void>("engine_uninstall");

export const webxtractEngineStatus = () =>
  invoke<WebxtractEngineStatus>("webxtract_engine_status");
export const webxtractEngineCheckUpdate = (useCnMirror: boolean) =>
  invoke<WebxtractEngineUpdateInfo>("webxtract_engine_check_update", {
    useCnMirror,
  });
export const webxtractEngineInstallOrUpdate = (
  useCnMirror: boolean,
  targetVersion?: string,
) =>
  invoke<WebxtractEngineInfo>("webxtract_engine_install_or_update", {
    useCnMirror,
    targetVersion: targetVersion ?? null,
  });
export const webxtractEngineUninstall = () =>
  invoke<void>("webxtract_engine_uninstall");
export const extractFulltextDeep = (articleId: number) =>
  invoke<string>("extract_fulltext_deep", { articleId });

// ── settings ──
export const getSetting = (key: string) =>
  invoke<string | null>("get_setting", { key });
export const setSetting = (key: string, value: string) =>
  invoke<void>("set_setting", { key, value });

/** Probe one parser's configuration with a real upstream round-trip
 *  (`test_parser`). Throws a coded error the caller localises. */
export const testParser = (id: string, handle: string) =>
  invoke<ParserTestResult>("test_parser", { id, handle });

/** The built-in article-summary system prompt — the prompt editor's
 *  placeholder, so the user can see (and start from) the default. */
export const defaultSummaryPrompt = () =>
  invoke<string>("default_summary_prompt");

// ── AI ──
/** What a successful `testAi` round trip saw (mirrors `ai::TestOutcome`). */
export interface AiTestOutcome {
  model: string;
  baseUrl: string;
  latencyMs: number;
  reply: string;
}

/**
 * Send one minimal request to the configured provider and report what came
 * back. Takes the values currently in the settings form so the test works
 * before saving; empty model/URL fields use provider defaults.
 */
export const testAi = (args: {
  provider: string;
  apiKey: string;
  model: string;
  baseUrl: string;
  /** `"fast"` tests the Fast slot's stored values as its fallback. */
  slot?: "fast" | "strong";
}) => invoke<AiTestOutcome>("ai_test", { slot: null, ...args });

// ── AI routing, budget & usage ledger ──
/** Probe a local Ollama server for its installed models (3s timeout). */
export const detectOllamaModels = (baseUrl?: string) =>
  invoke<OllamaModelInfo[]>("ai_detect_ollama_models", {
    baseUrl: baseUrl ?? null,
    includeEmbeddings: false,
  });

/** The routing/budget configuration. The only call that returns API keys —
 *  the backend never logs or exports them. */
export const getAiRoutingConfig = () =>
  invoke<AiRoutingConfig>("ai_get_routing_config");

export const saveAiRoutingConfig = (config: AiRoutingConfig) =>
  invoke<void>("ai_save_routing_config", { config });

/** Usage ledger summary: `days` of 0 = the current calendar month. */
export const getAiUsageSummary = (days = 0) =>
  invoke<AiUsageSummary>("ai_get_usage_summary", { days });

export const clearAiUsageLogs = () => invoke<number>("ai_clear_usage_logs");

/** The ledger as CSV text, ready for `saveTextFile`. */
export const exportAiUsageCsv = (days = 0) =>
  invoke<string>("ai_export_usage_csv", { days });

// ── storage ──
export interface StorageStats {
  dbBytes: number;
  articleCount: number;
  feedCount: number;
  mediaCacheBytes?: number;
  mediaCacheFiles?: number;
}
export const storageStats = () => invoke<StorageStats>("storage_stats");
export const clearMediaCache = () => invoke<number>("clear_media_cache");
export const pruneMediaCache = () => invoke<number>("prune_media_cache");
export const cleanupArticles = (days: number) =>
  invoke<number>("cleanup_articles", { days });
export const vacuumDb = () => invoke<void>("vacuum_db");
export const resetSettings = () => invoke<void>("reset_settings");
export const clearAllData = () => invoke<void>("clear_all_data");

// ── network ──
export const applyNetworkSettings = () =>
  invoke<void>("apply_network_settings");

// ── GReader sync (FreshRSS / Miniflux) ──
export type GReaderProvider = "freshrss" | "miniflux";
export interface FreshRssStatus {
  connected: boolean;
  url: string | null;
  provider: GReaderProvider;
}
export const freshrssStatus = () => invoke<FreshRssStatus>("freshrss_status");
export const freshrssConnect = (
  url: string,
  username: string,
  password: string,
  provider: GReaderProvider = "freshrss",
) => invoke<void>("freshrss_connect", { url, username, password, provider });
export const freshrssDisconnect = () => invoke<void>("freshrss_disconnect");
export const freshrssSync = () => invoke<number>("freshrss_sync");

// ── Serverless delta sync (Cloud Folder / WebDAV) ──
export type CloudSyncProvider = "none" | "folder" | "webdav";
export interface CloudSyncConfigInput {
  provider: CloudSyncProvider;
  folderPath?: string | null;
  webdavUrl?: string | null;
  webdavUsername?: string | null;
  webdavPassword?: string | null;
  allowInsecureHttp?: boolean;
}
export interface CloudSyncStatus {
  provider: CloudSyncProvider;
  configured: boolean;
  folderPath: string | null;
  webdavUrl: string | null;
  webdavUsername: string | null;
  hasPassword: boolean;
  allowInsecureHttp: boolean;
  lastSyncAt: string | null;
  lastError: string | null;
}
export interface CloudSyncTestResult {
  ok: boolean;
  message: string;
}
export interface CloudSyncReport {
  syncedAt: string;
  skippedUnchanged: boolean;
  domainsDownloaded: number;
  domainsUploaded: number;
  changesApplied: number;
}
export interface DetectedCloudFolder {
  provider: string;
  label: string;
  path: string;
}
export const cloudSyncStatus = () =>
  invoke<CloudSyncStatus>("cloud_sync_status");
export const cloudSyncDetectFolders = () =>
  invoke<DetectedCloudFolder[]>("cloud_sync_detect_folders");
export const cloudSyncPickFolder = () =>
  invoke<string | null>("cloud_sync_pick_folder");
export const cloudSyncTest = (config: CloudSyncConfigInput) =>
  invoke<CloudSyncTestResult>("cloud_sync_test", { config });
export const cloudSyncSave = (config: CloudSyncConfigInput) =>
  invoke<CloudSyncStatus>("cloud_sync_save", { config });
export const cloudSyncDisconnect = () => invoke<void>("cloud_sync_disconnect");
export const cloudSyncNow = () => invoke<CloudSyncReport>("cloud_sync_now");

// ── tray ──
export const refreshTray = () => invoke<void>("refresh_tray");

// ── deep links ──
/** Drain a `papr://subscribe` URL delivered before the webview could receive
 *  the `deep-link-subscribe` event (a cold-start launch). */
export const takePendingDeepLink = () =>
  invoke<string | null>("take_pending_deep_link");

/** Drain a `papr://clip?url=…` URL delivered before the webview mounted. */
export const takePendingClipLink = () =>
  invoke<string | null>("take_pending_clip_link");

// ── tags ──
export const listTags = () => invoke<Tag[]>("list_tags");
export const createTag = (name: string) =>
  invoke<number>("create_tag", { name });
export const renameTag = (id: number, name: string) =>
  invoke<void>("rename_tag", { id, name });
export const setTagColor = (id: number, color: string) =>
  invoke<void>("set_tag_color", { id, color });
export const deleteTag = (id: number) => invoke<void>("delete_tag", { id });
export const reorderTags = (ids: number[]) =>
  invoke<void>("reorder_tags", { ids });
export const setArticleTag = (articleId: number, tagId: number, on: boolean) =>
  invoke<void>("set_article_tag", { articleId, tagId, on });

// ── filter rules ──
export const listRules = () => invoke<Rule[]>("list_rules");
export const createRule = (
  name: string,
  feedId: number | null,
  conditions: RuleCondition[][],
  action: RuleAction,
  rewrites: RuleRewrite[],
  expiresAt: string | null = null,
  actionConfig: RuleActionConfig | null = null,
) =>
  invoke<number>("create_rule", {
    name,
    feedId,
    conditions,
    action,
    rewrites,
    expiresAt,
    actionConfig,
  });
export const updateRule = (
  id: number,
  name: string,
  enabled: boolean,
  feedId: number | null,
  conditions: RuleCondition[][],
  action: RuleAction,
  rewrites: RuleRewrite[],
  expiresAt: string | null = null,
  actionConfig: RuleActionConfig | null = null,
) =>
  invoke<void>("update_rule", {
    id,
    name,
    enabled,
    feedId,
    conditions,
    action,
    rewrites,
    expiresAt,
    actionConfig,
  });
export const deleteRule = (id: number) => invoke<void>("delete_rule", { id });
export const previewRule = (
  feedId: number | null,
  conditions: RuleCondition[][],
) => invoke<RulePreview>("preview_rule", { feedId, conditions });
/** Apply a rule's action to the already-stored articles it matches; returns the
 *  number acted on. Run once after saving so the rule affects the existing
 *  backlog. A `skip` rule deletes its matches — confirm before calling. */
export const applyRuleToExisting = (
  feedId: number | null,
  conditions: RuleCondition[][],
  action: RuleAction,
  rewrites: RuleRewrite[],
  actionConfig: RuleActionConfig | null = null,
) =>
  invoke<number>("apply_rule_to_existing", {
    feedId,
    conditions,
    action,
    rewrites,
    actionConfig,
  });
/** Mark matching existing unread articles as read (never deleting them) and
 *  return the exact IDs transitioned so Undo can restore only those articles. */
export const markRuleMatchesRead = (
  feedId: number | null,
  conditions: RuleCondition[][],
) =>
  invoke<number[]>("mark_rule_matches_read", {
    feedId,
    conditions,
  });
/** The open-time rule actions (`translate` / `summarize` / `fulltext` /
 *  `open_original`) matching this article — the reader asks once per open and
 *  merges them with the per-feed / global behaviour flags. */
export const getRuleActions = (id: number) =>
  invoke<RuleAction[]>("rule_actions_for_article", { id });

// ── highlights / annotations (F7) ──
export interface NewHighlight {
  articleId: number;
  quote: string;
  prefix: string;
  suffix: string;
  textOffset: number;
  color: string;
  note: string;
}
export const createHighlight = (h: NewHighlight) =>
  invoke<number>("create_highlight", { ...h });
export const listHighlights = (articleId: number) =>
  invoke<Highlight[]>("list_highlights", { articleId });
export const listAllHighlights = () =>
  invoke<HighlightWithArticle[]>("list_all_highlights");
export const updateHighlightNote = (id: number, note: string) =>
  invoke<void>("update_highlight_note", { id, note });
export const setHighlightColor = (id: number, color: string) =>
  invoke<void>("set_highlight_color", { id, color });
export const deleteHighlight = (id: number) =>
  invoke<void>("delete_highlight", { id });
export const listDueHighlights = (limit?: number) =>
  invoke<HighlightWithArticle[]>("list_due_highlights", {
    limit: limit ?? null,
  });
export interface HighlightReviewPreview {
  againDays: number;
  hardDays: number;
  goodDays: number;
  easyDays: number;
}

export interface HighlightReviewSnapshot {
  stability: number | null;
  difficulty: number | null;
  reps: number | null;
  lapses: number | null;
  state: string | null;
  lastReviewedAt: string | null;
  dueAt: string | null;
}

export const reviewHighlight = (id: number, rating: ReviewRating) =>
  invoke<Highlight>("review_highlight", { id, rating });
export const previewHighlightReview = (id: number) =>
  invoke<HighlightReviewPreview>("preview_highlight_review", { id });
export const restoreHighlightReview = (
  id: number,
  snapshot: HighlightReviewSnapshot,
) => invoke<Highlight>("restore_highlight_review", { id, snapshot });
export const setHighlightReviewSuspended = (id: number, suspended: boolean) =>
  invoke<void>("set_highlight_review_suspended", { id, suspended });
export const exportHighlightsObsidian = (
  vaultPath: string,
  filename: string,
  content: string,
) =>
  invoke<string>("export_highlights_obsidian", {
    vaultPath,
    filename,
    content,
  });

export interface NotionDatabaseProperty {
  name: string;
  propType: string;
}

export interface NotionDatabaseInfo {
  id: string;
  title: string;
  properties: NotionDatabaseProperty[];
}

export interface SiYuanNotebook {
  id: string;
  name: string;
  closed: boolean;
}

export const listNotionDatabases = (token: string) =>
  invoke<NotionDatabaseInfo[]>("list_notion_databases", { token });

export const exportHighlightsNotion = (args: {
  token: string;
  databaseId: string;
  title: string;
  content: string;
  url?: string | null;
  fieldMapping?: Record<string, string | undefined>;
}) => invoke<RunIntegrationOutcome>("export_highlights_notion", args);

export const listSiyuanNotebooks = (
  endpoint: string | undefined,
  token: string,
) =>
  invoke<SiYuanNotebook[]>("list_siyuan_notebooks", {
    endpoint: endpoint || null,
    token,
  });

export const exportHighlightsSiyuan = (args: {
  endpoint?: string | null;
  token: string;
  notebookId: string;
  folderPath?: string | null;
  title: string;
  content: string;
}) => invoke<string>("export_highlights_siyuan", args);

export interface AnkiHighlightPayload {
  id: number;
  quote: string;
  note: string;
  articleTitle: string;
  articleUrl: string | null;
  feedTitle: string;
}

export interface AnkiProbeResult {
  version: number;
  decks: string[];
  noteTypes: string[];
}

export const probeAnkiConnect = (endpoint?: string) =>
  invoke<AnkiProbeResult>("probe_ankiconnect", {
    endpoint: endpoint ?? null,
  });

export const exportHighlightsAnkiConnect = (args: {
  endpoint?: string;
  deckName?: string;
  noteType?: string;
  highlights: AnkiHighlightPayload[];
}) =>
  invoke<AnkiExportResult>("export_highlights_ankiconnect", {
    endpoint: args.endpoint ?? null,
    deckName: args.deckName ?? null,
    noteType: args.noteType ?? null,
    highlights: args.highlights,
  });
// ── newsletter sources (IMAP-polled email newsletters) ──
export const addNewsletterSource = (input: NewsletterInput) =>
  invoke<Feed>("add_newsletter_source", { input });

// ── in-app original-page view (issue #49) ──
// A native child webview overlaid on the reading area. Bounds are logical
// (CSS) pixels relative to the window content top-left — i.e. what
// getBoundingClientRect returns inside the main webview.
export interface PageViewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}
export const openPageView = (url: string, b: PageViewBounds) =>
  invoke<void>("open_page_view", { url, ...b });
export const setPageViewBounds = (b: PageViewBounds) =>
  invoke<void>("set_page_view_bounds", { ...b });
export const setPageViewVisible = (visible: boolean) =>
  invoke<void>("set_page_view_visible", { visible });
export const closePageView = () => invoke<void>("close_page_view");

// ── integrations ──
/** What a successful `runIntegration` reports back: a "view it" link when the
 *  target service returned one, else null. */
export interface RunIntegrationOutcome {
  url: string | null;
}

/** Send the article to one integration. `kind` selects the sender (cubox /
 *  readwise / instapaper / outline / readeck / zotero / obsidian / eagle /
 *  webhook / urlScheme) and `config` carries exactly the fields that kind
 *  needs; the Rust side loads the article and performs the call (see
 *  integrations.rs). */
export const runIntegration = (args: {
  kind: string;
  useAiSummary: boolean;
  config: Record<string, unknown>;
  articleId: number;
}) => invoke<RunIntegrationOutcome>("run_integration", args);

/** Save one or more image URLs directly to the local Eagle app via
 *  `POST http://localhost:41595/api/item/addFromURLs` (or a custom endpoint). */
export const saveImagesToEagle = (args: {
  urls: string[];
  website?: string | null;
  title?: string | null;
  referer?: string | null;
  endpoint?: string | null;
}) =>
  invoke<number>("save_images_to_eagle", {
    urls: args.urls,
    website: args.website ?? null,
    title: args.title ?? null,
    referer: args.referer ?? null,
    endpoint: args.endpoint ?? null,
  });

// ── mobile web server ──
export interface WebServerStatus {
  running: boolean;
  port: number;
  token: string | null;
  url: string | null;
  urls: string[];
  pairCodeExpiresInSecs: number | null;
}
export const webServerStatus = () =>
  invoke<WebServerStatus>("web_server_status");
export const webServerStart = (port?: number) =>
  invoke<WebServerStatus>("web_server_start", { port: port ?? null });
export const webServerStop = () => invoke<WebServerStatus>("web_server_stop");
export const webServerRefreshPairCode = () =>
  invoke<WebServerStatus>("web_server_refresh_pair_code");

// ── topics (PR-04) ──
export const listTopics = () => invoke<Topic[]>("list_topics");
export const createTopic = (input: TopicInput) =>
  invoke<Topic>("create_topic", { input });
export const updateTopic = (id: number, input: TopicInput) =>
  invoke<Topic>("update_topic", { id, input });
export const deleteTopic = (id: number) => invoke<void>("delete_topic", { id });
export const reorderTopics = (ids: number[]) =>
  invoke<void>("reorder_topics", { ids });
export const topicPreviewMatches = (input: TopicInput) =>
  invoke<TopicPreviewResult>("topic_preview_matches", { input });
export const topicSuggestTags = (
  query: string | undefined,
  selectedTags: string[],
  limit = 40,
) =>
  invoke<TagSuggestion[]>("topic_suggest_tags", { query, selectedTags, limit });
export const topicGetHealth = (topicId: number, windowDays = 30) =>
  invoke<TopicHealthReport>("topic_get_health", { topicId, windowDays });
export const topicToggleTagRule = (
  topicId: number,
  tag: string,
  action: "promote_seed" | "remove_seed" | "mute" | "unmute",
) =>
  invoke<TopicHealthReport>("topic_toggle_tag_rule", { topicId, tag, action });
export const topicListTimeline = (topicId: number, days: number) =>
  invoke<TopicTimelineDay[]>("topic_list_timeline", { topicId, days });
export const topicListArticles = (
  topicId: number,
  evidenceFilter: TopicEvidenceFilter,
  briefingFilter: TopicBriefingFilter,
  sortBy: TopicArticleSort,
  limit = 60,
  offset = 0,
) =>
  invoke<TopicArticlePage>("topic_list_articles", {
    topicId,
    evidenceFilter,
    briefingFilter,
    sortBy,
    limit,
    offset,
  });
export const topicListForArticle = (articleId: number) =>
  invoke<TopicMatch[]>("topic_list_for_article", { articleId });
export const topicPinMilestone = (
  topicId: number,
  articleId: number,
  note: string,
) =>
  invoke<TopicMilestone>("topic_pin_milestone", { topicId, articleId, note });
export const topicUnpinMilestone = (topicId: number, articleId: number) =>
  invoke<void>("topic_unpin_milestone", { topicId, articleId });
export const topicBuildTimelinePrompt = (topicId: number, days: number) =>
  invoke<string>("topic_build_timeline_prompt", { topicId, days });

// ── AI clients (MCP setup) ──
export const mcpGetStatus = () => invoke<McpSetupStatus>("mcp_get_status");
export const mcpConnectClient = (client: McpClientId, allowWrites: boolean) =>
  invoke<McpConnectResult>("mcp_connect_client", { client, allowWrites });
export const mcpGetConfigSnippet = (allowWrites: boolean) =>
  invoke<string>("mcp_get_config_snippet", { allowWrites });
export const mcpHttpStatus = () =>
  invoke<McpHttpServerStatus>("mcp_http_status");
export const mcpHttpStart = (port: number | null, allowWrites: boolean) =>
  invoke<McpHttpServerStatus>("mcp_http_start", { port, allowWrites });
export const mcpHttpStop = () => invoke<McpHttpServerStatus>("mcp_http_stop");

// ── Saved Views (Smart Views & Query DSL) ──
export const listSavedViews = () => invoke<SavedView[]>("list_saved_views");
export const createSavedView = (input: SavedViewInput) =>
  invoke<SavedView>("create_saved_view", { input });
export const updateSavedView = (id: number, input: SavedViewInput) =>
  invoke<SavedView>("update_saved_view", { id, input });
export const deleteSavedView = (id: number) =>
  invoke<void>("delete_saved_view", { id });
export const reorderSavedViews = (ids: number[]) =>
  invoke<void>("reorder_saved_views", { ids });
export const validateSavedViewQuery = (queryText: string) =>
  invoke<SavedViewValidation>("validate_saved_view_query", { queryText });
export const previewSavedView = (queryText: string) =>
  invoke<SavedViewPreview>("preview_saved_view", { queryText });
export const listPinnedSavedViewCounts = () =>
  invoke<SavedViewCount[]>("list_pinned_saved_view_counts");
export const searchArticlesDsl = (queryText: string, limit = 10) =>
  invoke<ArticleSummary[]>("search_articles_dsl", { queryText, limit });

// ── Emerging Trends (Zero-LLM Local Candidate Topics) ──
export const listCandidateTopics = () =>
  invoke<CandidateTopicsResponse>("list_candidate_topics");
export const scanCandidateTopics = () =>
  invoke<TrendScanReport>("scan_candidate_topics");
export const promoteCandidateTopic = (candidateId: number) =>
  invoke<Topic>("promote_candidate_topic", { candidateId });
export const dismissCandidateTopic = (candidateId: number) =>
  invoke<void>("dismiss_candidate_topic", { candidateId });

// ── Curated Starter Packs ──
export const listStarterPacks = (lang: string) =>
  invoke<ResolvedStarterPack[]>("list_starter_packs", { lang });
export const subscribeStarterPack = (
  packId: string,
  folderId: number | null = null,
) =>
  invoke<StarterPackSubscribeResult>("subscribe_starter_pack", {
    packId,
    folderId,
  });

// ── Diagnostics & Log Export ──
/** Fetch a lightweight redacted diagnostic overview for UI preview. */
export const getDiagnosticSummary = (): Promise<DiagnosticSummary> => {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("Diagnostic summary is only available in the desktop app."),
    );
  }
  return invoke<DiagnosticSummary>("get_diagnostic_summary");
};

/** Generate a strictly redacted diagnostic report in `"json"` or `"txt"` format.
 *  Callers persisting to disk pass `content` and `suggestedFilename` to
 *  `saveTextFile` (`save_text_file`), which owns destination selection. */
export const exportDiagnosticReport = (
  format: DiagnosticExportFormat,
): Promise<DiagnosticExportResult> => {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("Diagnostic export is only available in the desktop app."),
    );
  }
  return invoke<DiagnosticExportResult>("export_diagnostic_report", {
    format,
  });
};
