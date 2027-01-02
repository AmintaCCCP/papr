// Type mirrors of the Rust domain model (see src-tauri/src/models.rs).

export type SourceType =
  | "rss"
  | "youtube"
  | "podcast"
  | "mastodon"
  | "bluesky"
  | "reddit"
  | "newsletter"
  /** An X (Twitter) user timeline served by the built-in X parser. */
  | "x"
  /** A Xiaohongshu (RED) blogger profile served by the built-in
   *  Xiaohongshu parser. */
  | "xiaohongshu"
  /** A Kuaishou creator profile served by the built-in Kuaishou parser. */
  | "kuaishou"
  /** An RSSHub route executed by the bundled local engine. */
  | "rsshub"
  /** A web page scraped via CSS selectors (see ingestion::html_selector). */
  | "html_selector"
  /** A local user-supplied script executed from Papr's `scripts` directory. */
  | "custom_script"
  /** The hidden per-folder / global virtual source that holds AI-deduplicated
   *  merged articles (never listed in the sidebar or refreshed). */
  | "ai_dedup"
  /** Local user-imported Markdown, text, EPUB, and PDF documents. */
  | "local_document"
  /** Hidden virtual source holding standalone clipped web pages. */
  | "web_clip";

export type FeedViewMode = "list" | "card" | "gallery";

export type FeedProxyMode = "follow_global" | "direct" | "custom";

export interface FeedHttpHeader {
  name: string;
  value: string;
}

export interface FeedHttpFetchOptions {
  userAgent?: string | null;
  cookie?: string | null;
  headers?: FeedHttpHeader[];
  proxyMode?: FeedProxyMode;
  proxyUrl?: string | null;
  ignoreHttpCache?: boolean;
}

/** Persisted configuration for a `custom_script` feed. */
export interface CustomScriptConfig {
  scriptName: string;
  args: string | null;
  timeoutSecs: number;
}

/** One discovered script file inside Papr's `scripts` directory. */
export interface CustomScriptEntry {
  name: string;
  extension: string | null;
}

/** Response for `list_custom_scripts`. */
export interface CustomScriptListResponse {
  enabled: boolean;
  scriptsDir: string;
  scripts: CustomScriptEntry[];
}

/** One sample article shown in the custom script preview pane (at most 5). */
export interface CustomScriptPreviewItem {
  title: string;
  url: string | null;
  summary: string | null;
  publishedAt: string | null;
}

/** Result of running and parsing a custom script during preview. */
export interface CustomScriptPreviewResponse {
  feedTitle: string | null;
  siteUrl: string | null;
  totalItems: number;
  samples: CustomScriptPreviewItem[];
}

/** Persisted CSS selector recipe for an `html_selector` feed. */
export interface HtmlSelectorRecipe {
  targetUrl: string;
  itemSelector: string;
  titleSelector: string;
  linkSelector: string | null;
  summarySelector: string | null;
  dateSelector: string | null;
  imageSelector: string | null;
  linkAttr: string | null;
}

/** One auto-suggested repeating container candidate for an HTML page. */
export interface HtmlSelectorSuggestion {
  label: string;
  itemSelector: string;
  titleSelector: string;
  linkSelector: string | null;
  summarySelector: string | null;
  dateSelector: string | null;
  imageSelector: string | null;
  matchCount: number;
}

/** One sample article shown in the HTML selector preview pane (at most 5). */
export interface HtmlPreviewItem {
  title: string;
  url: string | null;
  summary: string | null;
  publishedAt: string | null;
  imageUrl: string | null;
}

/** Result of previewing an HTML page with auto-suggested or user-supplied CSS selectors. */
export interface HtmlPreviewResponse {
  docUrl: string;
  pageTitle: string;
  recipe: HtmlSelectorRecipe | null;
  suggestions: HtmlSelectorSuggestion[];
  totalItems: number;
  samples: HtmlPreviewItem[];
}

/** ── RSSHub route marketplace (mirrors rsshub::catalog + db) ──────────
 *  The wire shape of the bundled catalog snapshot: one entry per namespace,
 *  routes keyed by their canonical full path (`/bilibili/user/video/:id`). */
export interface RsshubConfigItem {
  name: string;
  optional: boolean;
  description?: string | null;
}
/** `false` (nothing required) or the list of required env vars. */
export type RsshubRequireConfig = false | RsshubConfigItem[];
export interface RsshubRouteFeatures {
  requireConfig: RsshubRequireConfig;
  requirePuppeteer: boolean;
  antiCrawler: boolean;
  supportBT: boolean;
  supportPodcast: boolean;
  supportScihub: boolean;
}
export interface RsshubRoute {
  path: string;
  name: string;
  example?: string | null;
  parameters?: Record<string, string> | null;
  description?: string | null;
  features: RsshubRouteFeatures;
}
export interface RsshubNamespace {
  name: string;
  url?: string | null;
  description?: string | null;
  categories: string[];
  heat: number;
  routes: Record<string, RsshubRoute>;
}
export interface RsshubCatalog {
  generatedAt: string;
  namespaces: Record<string, RsshubNamespace>;
}
/** One installed route (mirrors db::RsshubRouteRow). `routePath` is the
 *  template; subscriptions instantiate it with concrete values. */
export interface RsshubRouteRow {
  routePath: string;
  enabled: boolean;
  /** JSON object of string environment variables. */
  envJson: string;
  installedAt: string;
}
/** What engine_status reports (mirrors rsshub::engine::EngineStatus). */
export interface RsshubEngineInfo {
  version: string;
  /** "standard" or "browser" (with patchright Chromium installed). */
  flavor: string;
  rsshubVersion: string;
  bunVersion: string;
  installedAt: string;
}
export interface RsshubEngineStatus {
  installed: boolean;
  running: boolean;
  port: number | null;
  info: RsshubEngineInfo | null;
}
export interface RsshubEngineUpdateInfo {
  currentVersion: string | null;
  latestVersion: string;
  updateAvailable: boolean;
}

/** What webxtract_engine_status reports (mirrors extraction::WebxtractEngineStatus). */
export interface WebxtractEngineInfo {
  version: string;
  webxtractVersion: string;
  bunVersion: string;
  installedAt: string;
  sharedBun: boolean;
}
export interface WebxtractEngineStatus {
  installed: boolean;
  running: boolean;
  port: number | null;
  sharedBun: boolean;
  info: WebxtractEngineInfo | null;
}
export interface WebxtractEngineUpdateInfo {
  currentVersion: string | null;
  latestVersion: string;
  updateAvailable: boolean;
}

/** Payload for add_newsletter_source (mirrors commands::NewsletterInput). */
export interface NewsletterInput {
  title: string | null;
  host: string;
  port: number;
  username: string;
  password: string;
  folder: string;
}

/** Result of the settings "test connection" probe for one parser. */
export interface ParserTestResult {
  articleCount: number;
}

/** A feed-discovery result (mirrors discovery::DiscoveryResult). */
export interface DiscoveryResult {
  title: string;
  feedUrl: string;
  siteUrl: string | null;
  category: string | null;
  description: string | null;
  /** true → curated directory entry, false → live page scrape. */
  fromDirectory: boolean;
}

/** A podcast search result from iTunes Search API (mirrors models::PodcastSearchResult). */
export interface PodcastSearchResult {
  title: string;
  author: string | null;
  feedUrl: string;
  artworkUrl: string | null;
  description: string | null;
  genre: string | null;
  trackCount: number | null;
}

/** One parsed timestamped cue from a podcast transcript (mirrors models::PodcastTranscriptCue). */
export interface PodcastTranscriptCue {
  startSec: number;
  endSec: number | null;
  speaker: string | null;
  text: string;
}

/** Result of fetching and parsing a podcast transcript (mirrors models::PodcastTranscriptResult). */
export interface PodcastTranscriptResult {
  cues: PodcastTranscriptCue[];
  html: string;
  format: string;
}

/** One structured podcast chapter from `<podcast:chapters>` or `<psc:chapters>`
 *  (mirrors models::PodcastChapter). */
export interface PodcastChapter {
  startSec: number;
  title: string;
  url?: string | null;
  img?: string | null;
}

/** Persisted offline podcast download record (mirrors models::PodcastDownload). */
export interface PodcastDownload {
  articleId: number;
  url: string;
  filePath: string;
  mimeType: string | null;
  totalBytes: number | null;
  downloadedBytes: number;
  /** "downloading" | "completed" | "failed" | "cancelled" */
  status: string;
  error: string | null;
  createdAt: string;
  lastAccessedAt: string;
}

/** Progress event emitted on `"podcast-download-progress"` while downloading an episode. */
export interface PodcastDownloadProgressEvent {
  articleId: number;
  downloadedBytes: number;
  totalBytes: number | null;
  status: string;
  error?: string | null;
}

/** Persisted cross-device podcast playback position (mirrors models::PlaybackPosition). */
export interface PlaybackPosition {
  articleId: number;
  positionSecs: number;
  durationSecs: number | null;
  updatedAt: number;
}

/** One feed of a Folo list, as the import preview renders it (mirrors
 * commands::FoloPreviewFeed). */
export interface FoloPreviewFeed {
  /** The URL an import would store — possibly rewritten to the native X
   * parser's form, else Folo's original. */
  url: string;
  title: string;
  /** true → the URL was rewritten to the native X parser's form. */
  mapped: boolean;
  /** true → no papr equivalent; an import skips this feed. */
  unsupported: boolean;
}

/** A Folo shared list fetched for preview (mirrors commands::FoloListPreview).
 * Anonymous requests embed only the list's first few feeds — `truncated`
 * says when Folo's backend cap hid part of it. */
export interface FoloListPreview {
  listId: string;
  title: string;
  description: string | null;
  image: string | null;
  ownerName: string | null;
  subscriptionCount: number;
  /** Total feeds in the list per Folo's own counter. */
  feedCount: number;
  /** How many of the embedded feeds an import would take. */
  importable: number;
  /** How many embedded feeds have no papr equivalent. */
  unsupported: number;
  truncated: boolean;
  feeds: FoloPreviewFeed[];
}

/** Result of importing a Folo list (mirrors commands::FoloImportReport). */
export interface FoloImportReport {
  listTitle: string;
  imported: number;
  skipped: number;
  unsupported: number;
  /** The list's total size when Folo only embedded part of it, null when
   * everything arrived. */
  truncatedTotal: number | null;
}

export interface Folder {
  id: number;
  name: string;
  position: number;
  /** Optional parent folder ID for nested folder hierarchies (`null` = top-level).
   *  Optional for backward compatibility with cached/test fixtures. */
  parentId?: number | null;
  /** Computed by `list_folders` in SQL/Rust across every feed in this folder
   *  and all descendant folders — including the hidden `ai_dedup` virtual
   *  sources, whose unread merged articles would otherwise vanish from the
   *  sidebar badge. Optional for backward compatibility with cached fixtures. */
  unreadCount?: number;
}

export type FeedErrorClass =
  | "not_found"
  | "gone"
  | "rate_limited"
  | "server_error"
  | "tls_error"
  | "timeout"
  | "parse_error"
  | "network_error";

export type FeedHealthCategory =
  "failing" | "lagging" | "dormant" | "high_noise";

export interface Feed {
  id: number;
  feedUrl: string;
  siteUrl: string | null;
  title: string;
  description: string | null;
  faviconUrl: string | null;
  folderId: number | null;
  sourceType: SourceType;
  lastFetchedAt: string | null;
  fetchError: string | null;
  unreadCount: number;
  /** Per-feed refresh interval in minutes. `null` follows the global
   *  setting; the `525600` sentinel means "never". */
  refreshIntervalMin: number | null;
  /** When true, opening an article from this feed auto-translates it into the
   *  configured target language. Defaults to false (show the original). */
  autoTranslate: boolean;
  /** How articles from this feed open: reader view, auto-extracted full text,
   *  or the embedded web view of the original page. `null` follows the default
   *  behaviour (reader view, honouring the global auto-extract preference). */
  openMode: "reader" | "extracted" | "web" | null;
  /** Per-feed list layout override: `"list"`, `"card"`, or `"gallery"`.
   *  `null`/`undefined` follows visual-source defaults / global `viewMode`. */
  viewMode?: FeedViewMode | null;
  /** Consecutive failed fetch/parse attempts since the last success. */
  consecutiveFailures?: number;
  /** Timestamp of the last successful fetch (200 or 304). */
  lastSuccessAt?: string | null;
  /** Structured error class for the latest failure. */
  lastErrorClass?: FeedErrorClass | string | null;
  /** Earliest timestamp when background scheduling may retry this feed. */
  nextRetryAt?: string | null;
  /** Timestamp when this feed was auto-paused after repeated hard failures or HTTP 410. */
  autoPausedAt?: string | null;
  /** Optional per-feed HTTP fetch overrides (User-Agent, Cookie, custom headers,
   *  proxy mode/URL, and HTTP cache bypass). */
  httpFetchOptions?: FeedHttpFetchOptions | null;
}

export interface FeedHealthCounts {
  failing: number;
  autoPaused: number;
  lagging: number;
  dormant: number;
  highNoise: number;
}

export interface FeedHealthItem {
  id: number;
  feedUrl: string;
  siteUrl: string | null;
  title: string;
  faviconUrl: string | null;
  folderId: number | null;
  folderName: string | null;
  sourceType: SourceType;
  lastFetchedAt: string | null;
  lastSuccessAt: string | null;
  fetchError: string | null;
  lastErrorClass: FeedErrorClass | string | null;
  consecutiveFailures: number;
  nextRetryAt: string | null;
  autoPausedAt: string | null;
  refreshIntervalMin: number | null;
  effectiveIntervalMin: number;
  isPaused: boolean;
  unreadCount: number;
  totalArticles: number;
  recentArticleCount: number;
  recentUnreadCount: number;
  lastArticleAt: string | null;
  lagMinutes: number | null;
  categories: FeedHealthCategory[];
}

export interface FeedHealthSummary {
  dormantDays: number;
  highNoiseDays: number;
  highNoiseThreshold: number;
  totalFeeds: number;
  counts: FeedHealthCounts;
  items: FeedHealthItem[];
}

export interface BulkRetryResult {
  attempted: number;
  succeeded: number;
  failed: number;
  newArticles: number;
}

export interface Enclosure {
  url: string;
  mimeType: string | null;
  length: number | null;
}

export interface Tag {
  id: number;
  name: string;
  color: string;
  position: number;
  articleCount: number;
}

export type RuleField = "title" | "author" | "content" | "any" | "url";
export type RuleOperator =
  "contains" | "not_contains" | "eq" | "not_eq" | "regex";
/** What a rule does when it fires. Ingestion-time actions act once as the
 *  article lands (`skip` / `read` / `star` / `tag` / `notify` / `webhook` /
 *  `rewrite`); open-time actions are reader behaviours resolved when a
 *  matching article is opened — see RULE_OPEN_ACTIONS below. */
export type RuleAction =
  | "skip"
  | "read"
  | "star"
  | "tag"
  | "notify"
  | "webhook"
  | "rewrite"
  | "translate"
  | "summarize"
  | "fulltext"
  | "open_original";

/** The open-time subset of RULE_ACTIONS: resolved per article by the
 *  rule_actions_for_article command as the reader opens it, so editing a rule
 *  affects every matching article (old or new) with no backfill. */
export type RuleOpenAction =
  "translate" | "summarize" | "fulltext" | "open_original";
export const RULE_OPEN_ACTIONS: RuleOpenAction[] = [
  "translate",
  "summarize",
  "fulltext",
  "open_original",
];

/** Runtime mirrors of models.rs's RULE_* constants — the Select options for
 *  the rule editor are built from these so the two sides stay in lockstep. */
export const RULE_FIELDS: RuleField[] = [
  "title",
  "author",
  "content",
  "any",
  "url",
];
export const RULE_OPERATORS: RuleOperator[] = [
  "contains",
  "not_contains",
  "eq",
  "not_eq",
  "regex",
];
export const RULE_ACTIONS: RuleAction[] = [
  "skip",
  "read",
  "star",
  "tag",
  "notify",
  "webhook",
  "rewrite",
  "translate",
  "summarize",
  "fulltext",
  "open_original",
];

/** One When-condition: `value` tested against one `field` with one `operator`.
 *  Mirrors models::RuleCondition. */
export interface RuleCondition {
  field: RuleField;
  operator: RuleOperator;
  value: string;
}

/** A literal from→to replacement applied by a `rewrite` rule. */
export interface RuleRewrite {
  from: string;
  to: string;
}

/** Action-specific configuration for `tag` and `webhook` rules.
 *  Mirrors models::RuleActionConfig. */
export interface RuleActionConfig {
  tagName?: string;
  webhookId?: string;
}

/** Dry-run result for a draft filter rule (see preview_rule command). */
export interface RulePreview {
  count: number;
  samples: string[];
}

export interface Rule {
  id: number;
  name: string;
  enabled: boolean;
  feedId: number | null;
  /** When-document: conditions are ANDed within a group, groups ORed across —
   *  the rule fires when every condition of any one group matches. */
  conditions: RuleCondition[][];
  action: RuleAction;
  /** Literal replacements, only used when `action` is "rewrite". */
  rewrites: RuleRewrite[];
  /** Optional UTC RFC3339 expiration timestamp (`null` = permanent). */
  expiresAt: string | null;
  /** Optional action-specific target (`tag` / `webhook`). */
  actionConfig: RuleActionConfig | null;
  position: number;
}

export interface ArticlePreviewTranslation {
  articleId: number;
  title: string;
  snippet: string;
  lang: string;
  engine: string;
}

export interface ArticleSummary {
  id: number;
  feedId: number;
  feedTitle: string;
  sourceType: SourceType;
  title: string;
  author: string | null;
  snippet: string | null;
  imageUrl: string | null;
  url: string | null;
  publishedAt: string | null;
  isRead: boolean;
  isStarred: boolean;
  readLater: boolean;
  /** `"standard"` (ingested) or `"ai_merged"` (AI dedup synthesis). */
  articleKind: "standard" | "ai_merged";
  /** Number of source articles merged into this item (0 for standard ones). */
  mergedSourceCount: number;
  /** AI triage metadata, or null when the article has not been triaged. */
  triage?: ArticleTriageMeta | null;
  /** Podcast episode duration in seconds, if known from `<itunes:duration>`. */
  durationSecs?: number | null;
  /** Native RSS `<comments>` or Atom `<link rel="replies">` discussion URL. */
  commentsUrl?: string | null;
  /** Estimated reading time in minutes (mixed CJK/Latin plain-text estimate). */
  readingTimeMins?: number | null;
}

/** One original article merged into an AI-deduplicated digest (mirrors
 *  models::MergedSourceRef). `articleId` is null when the original was later
 *  deleted or unsubscribed — the snapshot fields still render, and the
 *  `url` fallback opens it externally. */
export interface MergedSourceRef {
  position: number;
  articleId: number | null;
  title: string;
  feedTitle: string;
  url: string | null;
  publishedAt: string | null;
}

/** One translated content block aligned to a deterministic source block key
 *  (`b0`, `b1`, … for standard articles; `t0`, `t1`, … for tweet cards). */
export interface TranslatedBlock {
  key: string;
  html: string;
}

export interface ArticleDetail {
  id: number;
  feedId: number;
  feedTitle: string;
  sourceType: SourceType;
  title: string;
  author: string | null;
  url: string | null;
  contentHtml: string | null;
  extractedHtml: string | null;
  imageUrl: string | null;
  publishedAt: string | null;
  isRead: boolean;
  isStarred: boolean;
  readLater: boolean;
  aiSummary: string | null;
  /** Cached translated body HTML, if a translation has been generated. */
  translatedHtml: string | null;
  /** The target language code the cached translation was produced for. */
  translatedLang: string | null;
  /** Cached translated title, produced by the same translation run as
   *  `translatedHtml`. `null` on rows cached before title translation. */
  translatedTitle: string | null;
  /** Cached block-keyed translation pairs for `translatedLang`, enabling
   *  block-aligned bilingual display. Absent/empty on legacy cached rows. */
  translatedBlocks?: TranslatedBlock[];
  enclosures: Enclosure[];
  tags: Tag[];
  /** `"standard"` or `"ai_merged"`. */
  articleKind: "standard" | "ai_merged";
  /** Non-empty when `articleKind === "ai_merged"`. */
  mergedSources: MergedSourceRef[];
  /** AI triage metadata, or null when the article has not been triaged. */
  triage?: ArticleTriageMeta | null;
  /** Podcast episode duration in seconds, if known from `<itunes:duration>`. */
  durationSecs?: number | null;
  /** Podcasting 2.0 `<podcast:transcript>` URL, if present. */
  transcriptUrl?: string | null;
  /** MIME type of `<podcast:transcript>`, if present. */
  transcriptType?: string | null;
  /** Podcasting 2.0 `<podcast:chapters>` JSON URL, if present. */
  chaptersUrl?: string | null;
  /** Cached structured chapters JSON (inline `<psc:chapters>` or fetched `<podcast:chapters>`). */
  chaptersJson?: string | null;
  podcastGuide?: string | null;
  podcastDeepRead?: string | null;
  /** Native RSS `<comments>` or Atom `<link rel="replies">` discussion URL. */
  commentsUrl?: string | null;
}

export interface SmartCounts {
  unread: number;
  starred: number;
  readLater: number;
  aiDedup: number;
  highlights?: number;
}

/** FSRS recall rating for spaced repetition review. */
export type ReviewRating = "again" | "hard" | "good" | "easy";

/** Summary returned by `export_highlights_ankiconnect`. */
export interface AnkiExportResult {
  added: number;
  duplicates: number;
  total: number;
}

/** A user highlight / annotation (mirrors models::Highlight). */
export interface Highlight {
  id: number;
  articleId: number;
  quote: string;
  prefix: string;
  suffix: string;
  textOffset: number;
  color: string;
  note: string;
  createdAt: string;
  stability?: number | null;
  difficulty?: number | null;
  reps?: number;
  lapses?: number;
  state?: "new" | "learning" | "review" | "relearning" | string;
  lastReviewedAt?: string | null;
  dueAt?: string | null;
  reviewSuspended?: boolean;
}

/** A highlight joined with parent article & feed metadata (mirrors models::HighlightWithArticle). */
export interface HighlightWithArticle extends Highlight {
  articleTitle: string;
  articleUrl: string | null;
  feedId: number;
  feedTitle: string;
  publishedAt: string | null;
}

/** The list filter pill. `all` folds low-score rows into the drawer. */
export type TriageFilter = "all" | "pick" | "untriaged" | "low";

export interface ArticleTriageMeta {
  /** "high" | "normal" | "low" | "rescued" | "failed" */
  status: string;
  baseScore: number | null;
  interestDelta: number;
  finalScore: number | null;
  aiTags: string[];
  reason: string;
  userRescued: boolean;
}

export interface InterestSignal {
  tagNorm: string;
  tagDisplay: string;
  weight: number;
  /** "learned" | "manual" */
  source: string;
  hitCount: number;
  updatedAt: string;
}

export interface TriageCounts {
  allVisible: number;
  pick: number;
  untriaged: number;
  lowReview: number;
  failed: number;
}

export type TriageProgressEvent =
  | { type: "started"; data: { runId: string; total: number } }
  | {
      type: "batchDone";
      data: {
        runId: string;
        done: number;
        total: number;
        high: number;
        low: number;
        failed: number;
      };
    }
  | {
      type: "budgetPaused";
      data: { runId: string; done: number; remaining: number };
    }
  | {
      type: "done";
      data: {
        runId: string;
        done: number;
        high: number;
        low: number;
        failed: number;
        cancelled: boolean;
      };
    };

// Mirrors the adjacently-tagged Rust `ArticleQuery` enum.
export type ArticleQuery =
  | { kind: "all" }
  | { kind: "unread" }
  | { kind: "starred" }
  | { kind: "readLater" }
  | { kind: "aiDedup" }
  | { kind: "feed"; value: number }
  | { kind: "folder"; value: number }
  | { kind: "tag"; value: number }
  | { kind: "topic"; value: number }
  | { kind: "savedView"; value: number };

export interface SavedView {
  id: number;
  name: string;
  icon: string;
  queryText: string;
  searchMode: string;
  sortOrder: number;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SavedViewInput {
  name: string;
  icon?: string | null;
  queryText: string;
  searchMode?: string | null;
  pinned?: boolean | null;
}

export interface SavedViewValidation {
  valid: boolean;
  error: string | null;
  suggestion: string | null;
  invalidToken: string | null;
  operatorCount: number;
  freeTextTerms: number;
}

export interface SavedViewPreview {
  validation: SavedViewValidation;
  totalCount: number;
  unreadCount: number;
}

export interface SavedViewCount {
  id: number;
  totalCount: number;
  unreadCount: number;
}

export type CandidateLifecycleState = "emerging" | "continuing" | "cooling";

export type CandidateTopicStatus =
  "observing" | "promotable" | "promoted" | "dismissed";

export interface CandidateSampleArticle {
  articleId: number;
  title: string;
  feedTitle: string;
  publishedAt: string | null;
}

export interface CandidateTopic {
  id: number;
  label: string;
  normalizedLabel: string;
  seedTags: string[];
  hitCount: number;
  consecutiveDays: number;
  feedCount: number;
  state: CandidateLifecycleState;
  status: CandidateTopicStatus;
  firstSeenDate: string;
  lastSeenDate: string;
  sampleArticles: CandidateSampleArticle[];
}

export interface CandidateTopicsResponse {
  candidates: CandidateTopic[];
  embeddingsEnabled: boolean;
}

export interface TrendScanReport {
  scannedArticles: number;
  clustersFound: number;
  promotableCount: number;
  embeddingsUsed: boolean;
}

export interface DirectoryEntry {
  title: string;
  feedUrl: string;
  siteUrl: string;
  category: string;
  description: string;
  lang: string;
}

export interface ResolvedStarterPack {
  id: string;
  lang: string;
  title: string;
  description: string;
  folderName: string;
  feeds: DirectoryEntry[];
}

export interface StarterPackSubscribeResult {
  packId: string;
  folderId: number;
  added: number;
  skipped: number;
}

export type MarkDirection = "above" | "below";

export type AiEvent =
  | { type: "delta"; data: string }
  | { type: "toolCall"; data: { id: string; name: string; args: string } }
  | { type: "toolResult"; data: { id: string; name: string; summary: string } }
  | { type: "done" }
  | { type: "error"; data: string };

export type AiContextRef =
  | { kind: "article"; articleId: number; title: string }
  | { kind: "selection"; articleId: number; title: string; quote: string }
  | { kind: "feed"; feedId: number; title: string }
  | { kind: "folder"; folderId: number; name: string }
  | { kind: "tag"; tagId: number; name: string }
  | { kind: "view"; query: ArticleQuery; label: string }
  | { kind: "topic"; topicId: number; name: string }
  | { kind: "briefing"; briefingId: number; title: string; content: string };

export interface AiToolTrace {
  id: string;
  name: string;
  args: string;
  summary?: string;
}

export interface AiChatSession {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface AiChatMessageRow {
  id: number;
  sessionId: string;
  role: "user" | "assistant";
  content: string;
  contextsJson: string | null;
  toolsJson: string | null;
  createdAt: string;
}

export interface AiBriefing {
  id: number;
  title: string;
  scopeLabel: string;
  days: number;
  articleCount: number;
  content: string;
  createdAt: string;
  scheduleId?: number | null;
  scheduledDate?: string | null;
}

export type BriefingCadence = "daily" | "weekly";
export type BriefingScopeKind =
  "all" | "unread" | "starred" | "folder" | "feed";

export interface BriefingSchedule {
  id: number;
  name: string;
  cadence: BriefingCadence;
  timeOfDay: string;
  dayOfWeek: number | null;
  scopeKind: BriefingScopeKind;
  folderId: number | null;
  feedId: number | null;
  scopeLabel: string;
  days: number;
  enabled: boolean;
  backfillDays: number;
  autoBackfill: boolean;
  webhookIds: string[];
  emailTo: string;
  lastRunAt: string | null;
  lastRunDate: string | null;
  lastStatus: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BriefingScheduleInput {
  name: string;
  cadence: BriefingCadence;
  timeOfDay: string;
  dayOfWeek: number | null;
  scopeKind: BriefingScopeKind;
  folderId: number | null;
  feedId: number | null;
  scopeLabel: string;
  days: number;
  enabled: boolean;
  backfillDays: number;
  autoBackfill: boolean;
  webhookIds: string[];
  emailTo: string;
}

export interface BriefingDeliveryLog {
  channel: "webhook" | "email" | string;
  targetId: string;
  targetLabel: string;
  status: "ok" | "error" | string;
  error?: string | null;
  deliveredAt: string;
}

export interface BriefingRun {
  id: number;
  scheduleId: number;
  scheduleName: string;
  scheduledDate: string;
  triggerKind: "scheduled" | "backfill" | "manual_retry" | string;
  status: "running" | "succeeded" | "failed" | "skipped_empty" | string;
  briefingId: number | null;
  errorMessage: string | null;
  deliveryLogs: BriefingDeliveryLog[];
  startedAt: string;
  finishedAt: string | null;
}

export interface BriefingGap {
  scheduleId: number;
  scheduleName: string;
  scheduledDate: string;
  scopeLabel: string;
  days: number;
}

export interface BriefingSmtpConfig {
  enabled: boolean;
  host: string;
  port: number;
  username: string;
  password: string;
  from: string;
  useTls: boolean;
  starttls: boolean;
}

export type ImChannelKind =
  "telegram" | "feishu" | "dingtalk" | "discord" | "slack" | "bark";

export interface BriefingImChannel {
  id: string;
  name: string;
  kind: ImChannelKind;
  enabled: boolean;
  webhookUrl: string;
  secret: string;
  botToken: string;
  chatId: string;
  apiBaseUrl: string;
  parseMode: string;
  useCard: boolean;
  useEmbed: boolean;
  barkServerUrl: string;
  barkDeviceKey: string;
  barkGroup: string;
  barkIcon: string;
}

export interface ImChannelTestResult {
  ok: boolean;
  latencyMs: number;
  statusCode: number | null;
  message: string;
  error: string | null;
}

/** Batch-level translation progress (mirrors commands::TranslateEvent). */
export type TranslateEvent =
  | { type: "start"; data: { total: number } }
  | { type: "title"; data: { title: string } }
  | {
      type: "batch";
      data: { html: string; done: number; blocks?: TranslatedBlock[] };
    }
  | { type: "done"; data: { html: string; blocks?: TranslatedBlock[] } }
  | { type: "discarded" }
  | { type: "cancelled"; data: { done: number; total: number } };

export type RefreshProgress =
  | { event: "started"; data: { total: number } }
  | {
      event: "feedDone";
      data: { feedId: number; newArticles: number; error: string | null };
    }
  | { event: "finished"; data: { newArticles: number } };

/** Live progress events streamed from `ai_dedup_articles` over an IPC Channel
 *  (mirrors models::DedupEvent — `tag = "type"`, `content = "data"`, camelCase
 *  field names). `index` is strictly 1-based (`1..=total`). */
export type DedupEvent =
  | { type: "scanning"; data: { runId: string; candidateCount: number } }
  | {
      type: "clustersFound";
      data: { runId: string; clusterCount: number; totalSources: number };
    }
  | {
      type: "clusterStarted";
      data: { runId: string; index: number; total: number; topic: string };
    }
  | {
      type: "clusterMerged";
      data: {
        runId: string;
        index: number;
        total: number;
        mergedArticleId: number;
        title: string;
        sourceArticleIds: number[];
      };
    }
  | {
      type: "clusterFailed";
      data: {
        runId: string;
        index: number;
        total: number;
        topic: string;
        error: string;
      };
    }
  | {
      type: "done";
      data: {
        runId: string;
        candidateCount: number;
        mergedCount: number;
        sourceCount: number;
        failedCount: number;
        cancelled: boolean;
        firstMergedArticleId: number | null;
      };
    };

/** Result of the undo commands (mirrors models::UndoDedupResult). */
export interface UndoDedupResult {
  removedMergedCount: number;
  restoredArticleIds: number[];
}

/** Bulk cleanup mode for AI-merged digests (mirrors models::DedupCleanupMode). */
export type DedupCleanupMode = "read" | "expired" | "all";

/** Result of bulk AI-merged digest cleanup (mirrors models::DedupCleanupResult). */
export interface DedupCleanupResult {
  removedCount: number;
  removedArticleIds: number[];
}

/** Summary counts of AI-merged digests (mirrors models::DedupDigestStats). */
export interface DedupDigestStats {
  total: number;
  unread: number;
  read: number;
  protected: number;
}

// ── AI routing, budget & usage (mirrors models::{AiSlotConfig, AiRoutingConfigDto, …}) ──

export type AiProvider = "anthropic" | "openai" | "deepseek" | "ollama";
export type AiTier = "fast" | "strong";
export type AiTaskKind =
  | "summary"
  | "translate"
  | "triage"
  | "dedup_cluster"
  | "dedup_merge"
  | "chat"
  | "briefing"
  | "topic_synthesize"
  | "compile_note";

export interface AiSlotConfig {
  provider: AiProvider;
  apiKey: string;
  model: string;
  baseUrl: string;
}

export interface AiRoutingConfig {
  strong: AiSlotConfig;
  fastEnabled: boolean;
  fast: AiSlotConfig;
  taskRoutes: Partial<Record<AiTaskKind, AiTier>>;
  monthlyLimitUsd: number;
  warnPct: number;
  exceededPolicy: "block" | "fallback_local";
}

export interface OllamaModelInfo {
  name: string;
  sizeBytes: number;
  parameterSize?: string | null;
  family?: string | null;
}

export interface AiUsageByTask {
  taskKind: string;
  requestCount: number;
  inputTokens: number;
  outputTokens: number;
  estimatedUsd: number;
  localCount: number;
}

export interface AiUsageSummary {
  periodLabel: string;
  totalRequests: number;
  localRequests: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  cloudEstimatedUsd: number;
  monthlyLimitUsd: number;
  warnPct: number;
  exceededPolicy: "block" | "fallback_local";
  byTask: AiUsageByTask[];
}

export interface BudgetStatus {
  state: "ok" | "warning" | "exceeded_fallback" | "exceeded_blocked";
  usedUsd: number;
  limitUsd: number;
  pct: number;
  fallbackModel?: string | null;
}

export type SearchMode = "hybrid" | "exact" | "semantic";

export interface HybridSearchHit {
  article: ArticleSummary;
  matchSource: "both" | "lexical" | "semantic";
  similarityPct?: number | null;
  score: number;
}

export interface RelatedArticle {
  id: number;
  feedId: number;
  feedTitle: string;
  title: string;
  publishedAt?: string | null;
  isRead: boolean;
  isStarred: boolean;
  similarityPct: number;
}

export interface EmbeddingIndexStatus {
  engine: "builtin" | "ollama" | "disabled";
  modelId: string;
  /** False on builds/platforms without the ONNX runtime (Intel macOS). */
  builtinSupported: boolean;
  modelReady: boolean;
  downloading: boolean;
  downloadPct: number;
  indexedCount: number;
  totalEligible: number;
  paused: boolean;
  lastError?: string | null;
}

export type SemanticPreset = "speed" | "balanced" | "quality";
export type SemanticModelSlot =
  "base_speed" | "base_balanced" | "reranker_quality" | "legacy_e5";

export interface SemanticModelStatus {
  slot: SemanticModelSlot;
  modelId: string;
  displayName: string;
  repoId: string;
  dim: number;
  approxSizeMb: number;
  license: string;
  requiresGemmaNotice: boolean;
  isReranker: boolean;
  ready: boolean;
  downloading: boolean;
  diskBytes: number;
}

export interface SemanticOverviewStatus {
  engine: "builtin" | "ollama" | "disabled";
  preset: SemanticPreset;
  modelId: string;
  dim: number;
  builtinSupported: boolean;
  modelReady: boolean;
  downloading: boolean;
  downloadingSlot?: SemanticModelSlot | null;
  downloadPct: number;
  indexedCount: number;
  totalEligible: number;
  paused: boolean;
  lastError?: string | null;
  rerankerEnabled: boolean;
  rerankerReady: boolean;
  rerankerLoaded: boolean;
  needsRebuild: boolean;
  previousIndexedModelId?: string | null;
  previousIndexedCount: number;
  previousIndexedDim?: number | null;
  totalDiskBytes: number;
  models: SemanticModelStatus[];
}

export interface SemanticRetagReport {
  processed: number;
  clearedAutoLinks: number;
  taggedArticles: number;
  addedTags: number;
  l1Hits: number;
  l2Hits: number;
  rerankerUsed: boolean;
}

// ────────────────────── topic swimlanes (PR-04) ──────────────────────

export type TopicColor =
  "clay" | "amber" | "pine" | "teal" | "indigo" | "violet" | "rose" | "slate";

export interface Topic {
  id: number;
  name: string;
  description: string;
  color: TopicColor;
  /** Normalized lowercase tag norms. */
  seedTags: string[];
  mutedTags: string[];
  threshold: number;
  pinned: boolean;
  position: number;
  articleCount: number;
  unreadCount: number;
  milestoneCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface TopicInput {
  name: string;
  description: string;
  color: TopicColor;
  seedTags: string[];
  mutedTags: string[];
  threshold: number;
  pinned: boolean;
}

/** One existing AI tag offered when picking a lane's seed tags. */
export interface TagSuggestion {
  tagNorm: string;
  tagDisplay: string;
  articleCount: number;
  /** `YYYY-MM-DDTHH:MM:SSZ` (UTC), empty when the article has no date. */
  lastUsedAt: string;
  /** Articles carrying this tag together with an already-picked tag. */
  coOccurringCount: number;
}

export interface TopicHealthTag {
  tagNorm: string;
  tagDisplay: string;
  hitCount: number;
  vectorOnlyCount: number;
  avgScore: number;
  role: "seed" | "organic" | "suspect_noise";
  broad: boolean;
}

export interface TopicHealthReport {
  topicId: number;
  totalMatches: number;
  tagMatches: number;
  vectorOnlyMatches: number;
  milestoneCount: number;
  hasVectorEngine: boolean;
  topTags: TopicHealthTag[];
  mutedTags: string[];
}

export interface TopicMilestone {
  id: number;
  topicId: number;
  articleId: number;
  note: string;
  pinnedAt: string;
}

export interface TopicTimelineItem {
  article: ArticleSummary;
  matchScore: number;
  matchSource: "tag" | "vector" | "both";
  matchedTag: string | null;
  milestone: TopicMilestone | null;
}

export interface TopicTimelineDay {
  date: string;
  items: TopicTimelineItem[];
}

/** One AI tag on a matched article, flagged when it is a lane seed tag. */
export interface TopicEvidenceTag {
  tagNorm: string;
  tagDisplay: string;
  isSeed: boolean;
}

/** One row of the topic detail list (mirrors models::TopicArticleRow). */
export interface TopicArticleRow {
  article: ArticleSummary;
  matchScore: number;
  matchSource: "tag" | "vector" | "both" | "milestone";
  matchedTag: string | null;
  /** Seed tags first, then the article's other AI tags. */
  evidenceTags: TopicEvidenceTag[];
  isMilestone: boolean;
  inBriefing: boolean;
}

export interface TopicDetailStats {
  total: number;
  tagMatched: number;
  vectorOnly: number;
  weak: number;
  unread: number;
  milestones: number;
  inBriefing: number;
  notInBriefing: number;
}

export interface TopicArticlePage {
  items: TopicArticleRow[];
  stats: TopicDetailStats;
  /** Rows matching the active filters, before paging. */
  totalFiltered: number;
}

export type TopicEvidenceFilter = "all" | "tag" | "weak" | "unread";
export type TopicBriefingFilter = "all" | "in_briefing" | "not_in_briefing";
export type TopicArticleSort = "score" | "newest";

export interface TopicPreviewResult {
  totalMatches: number;
  tagMatches: number;
  vectorOnlyMatches: number;
  hasVectorEngine: boolean;
  sampleTitles: [number, string, string][];
}

/** A topic an article belongs to (reader chip). */
export interface TopicMatch {
  topicId: number;
  topicName: string;
  color: TopicColor;
  matchScore: number;
  matchSource: "tag" | "vector" | "both";
}

// ── AI clients (MCP setup) ──

export type McpClientId =
  "claude-desktop" | "cursor" | "windsurf" | "claude" | "codex" | "opencode";

export type McpIntegrationKind = "mcp-server" | "session-start-hook";

export type McpAccessMode = "read-only" | "allow-writes";

export type McpTransport = "stdio" | "http";

export type McpClientState =
  "configured" | "needs-update" | "not-configured" | "not-installed";

export interface McpClientStatus {
  id: McpClientId;
  kind: McpIntegrationKind;
  configPath: string;
  installed: boolean;
  configured: boolean;
  binaryValid: boolean;
  needsUpdate: boolean;
  status: McpClientState;
  accessMode: McpAccessMode | null;
  transport: McpTransport | null;
  configuredCommand: string | null;
  configuredUrl: string | null;
  configError: string | null;
}

export interface McpSetupStatus {
  cliDetected: boolean;
  cliPath: string | null;
  clients: McpClientStatus[];
}

export interface McpConnectResult {
  action: string;
  configPath: string;
  detail: string;
  status: McpSetupStatus;
}

export interface McpHttpServerStatus {
  running: boolean;
  host: string;
  port: number;
  url: string;
  allowWrites: boolean;
  lastError: string | null;
}

// ── Podcast Audio ASR (mirrors papr_core::podcast_asr) ──

export type PodcastAsrMode = "local" | "cloud";

export type PodcastAsrLocalEngine = "qwen3" | "tinyasr";

export type PodcastAsrCloudProvider =
  "doubao" | "siliconflow" | "groq" | "openai" | "custom";

export type PodcastAsrStage =
  | "downloading_binary"
  | "downloading_model"
  | "downloading_audio"
  | "decoding"
  | "transcribing"
  | "completed"
  | "error"
  | "cancelled";

export interface PodcastAsrConfig {
  mode: PodcastAsrMode;
  localEngine?: PodcastAsrLocalEngine;
  language: string;
  cloudProvider: PodcastAsrCloudProvider;
  cloudBaseUrl: string;
  cloudModel: string;
  hasCloudApiKey: boolean;
}

export interface PodcastAsrConfigInput {
  mode: PodcastAsrMode;
  localEngine?: PodcastAsrLocalEngine;
  language: string;
  cloudProvider: PodcastAsrCloudProvider;
  cloudBaseUrl: string;
  cloudModel: string;
  cloudApiKey?: string;
}

export interface PodcastAsrStatus {
  modelId: string;
  modelFile: string;
  modelInstalled: boolean;
  modelSizeBytes: number;
  modelExpectedMb: number;
  binaryInstalled: boolean;
  platformSupported: boolean;
  ffmpegAvailable: boolean;
  activeLocalEngine?: PodcastAsrLocalEngine;
  tinyasrReady?: boolean;
}

export interface PodcastAsrProgressEvent {
  runId: string;
  stage: PodcastAsrStage;
  progress: number;
  downloadedBytes?: number | null;
  totalBytes?: number | null;
  elapsedSecs: number;
  message?: string | null;
}

/** Supported platforms managed by the unified in-app auth architecture
 *  (mirrors `platform_auth::PlatformId`). */
export type PlatformId = "xiaohongshu" | "youtube";

/** Public, secret-safe auth and risk-control status snapshot for a platform
 *  (mirrors `platform_auth::PlatformAuthStatus`). */
export interface PlatformAuthStatus {
  platform: PlatformId;
  signedIn: boolean;
  circuitOpen: boolean;
  needsReauth: boolean;
  errorCode: string | null;
  reason: string | null;
  trippedAt: string | null;
  cookieUpdatedAt: string | null;
  recommendAltAccount: boolean;
}

/** Payload emitted on `"platform-auth-changed"` (flattened `PlatformAuthStatus`). */
export type PlatformAuthChangedPayload = PlatformAuthStatus;

/** Payload emitted on `"xiaohongshu-auth-changed"`. */
export interface XiaohongshuAuthChangedPayload {
  signedIn: boolean;
  circuitOpen: boolean;
}

/** Application and runtime environment metadata (mirrors
 *  `papr_core::diagnostics::DiagnosticAppInfo` — serialized in `snake_case`). */
export interface DiagnosticAppInfo {
  name: string;
  version: string;
  os: string;
  arch: string;
  target_family: string;
  build_mode: string;
}

/** Lightweight redacted diagnostic overview returned by `get_diagnostic_summary`
 *  (mirrors `papr_core::diagnostics::DiagnosticSummary` in `camelCase`). */
export interface DiagnosticSummary {
  schemaVersion: number;
  generatedAt: string;
  app: DiagnosticAppInfo;
  totalFeeds: number;
  failingFeeds: number;
  autoPausedFeeds: number;
  errorClassCounts: Record<string, number>;
  recentFetchFailures: number;
  recentPipelineErrors: number;
  recentRuntimeWarnings: number;
  recentRuntimeErrors: number;
  bufferedEvents: number;
  droppedEvents: number;
}

/** Supported export formats for diagnostic bundles. */
export type DiagnosticExportFormat = "json" | "txt";

/** Result returned by `export_diagnostic_report`
 *  (mirrors `papr_core::diagnostics::DiagnosticExportResult` in `camelCase`). */
export interface DiagnosticExportResult {
  format: DiagnosticExportFormat | string;
  suggestedFilename: string;
  content: string;
  byteLen: number;
  writtenPath?: string | null;
}

// ── Local Reading Analytics ──────────────────────────────────────────────

export type ReadingMediaMode = "reading" | "audio" | "tts";

export interface ReadingSessionInput {
  articleId: number;
  mediaMode: ReadingMediaMode;
  durationSecs: number;
  startedAt?: string | null;
  localHour: number;
}

export interface ReadingMediaBreakdown {
  sourceType: SourceType | string;
  durationSecs: number;
  sessionCount: number;
}

export interface ReadingSourceStat {
  feedId: number;
  feedTitle: string;
  sourceType: SourceType | string;
  faviconUrl: string | null;
  durationSecs: number;
  sessionCount: number;
}

export interface ReadingHourlyBucket {
  hour: number;
  durationSecs: number;
}

export interface ReadingAnalytics {
  windowDays: number | null;
  totalDurationSecs: number;
  readingDurationSecs: number;
  audioDurationSecs: number;
  ttsDurationSecs: number;
  completedCount: number;
  sessionCount: number;
  mediaBreakdown: ReadingMediaBreakdown[];
  topSources: ReadingSourceStat[];
  hourlyBuckets: ReadingHourlyBucket[];
}

// ── Local Document Importer & Web Clipping ───────────────────────────────

export interface LocalDocImportItem {
  path: string;
  title: string | null;
  articleId: number | null;
  status: "imported" | "updated" | "skipped" | "error";
  error: string | null;
  isScannedPdf: boolean;
}

export interface ClipUrlResult {
  articleId: number;
  title: string;
  url: string;
  alreadyExisted: boolean;
  isFallbackBookmark: boolean;
}

// ── OPML Selective Import / Export ───────────────────────────────────────

export interface OpmlPreviewItem {
  title: string;
  xmlUrl: string;
  htmlUrl: string | null;
  groupName: string | null;
  folderPath: string[];
  normalizedUrl: string;
  alreadySubscribed: boolean;
}

export interface OpmlPreviewGroup {
  name: string | null;
  items: OpmlPreviewItem[];
}

export interface OpmlPreview {
  groups: OpmlPreviewGroup[];
  totalFeeds: number;
  alreadySubscribedCount: number;
  newFeedsCount: number;
  groupCount: number;
}

export interface OpmlImportSelection {
  xmlUrl: string;
  title: string;
  htmlUrl?: string | null;
  folderPath: string[];
}

export type {
  ArticleInfoCardAspect,
  ArticleInfoCardColumn,
  ArticleInfoCardData,
  ArticleInfoCardMetric,
  ArticleInfoCardSpec,
} from "./lib/articleInfoCard";
