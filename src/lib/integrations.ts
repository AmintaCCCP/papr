// Integration configuration model + activation rules.
//
// The whole configuration persists as one JSON blob in the backend settings
// table (key `integrations`). Built-ins are singleton service configs toggled
// on with their credentials; custom integrations are a list of webhook /
// URL-scheme templates the reader runs per article. The Rust side
// (`src-tauri/src/integrations.rs`) executes each run — this module only
// shapes, validates and activates what the settings UI edits and the reader
// toolbar renders.

import type { IconName } from "../components/Icon";

/** The built-in services, in settings-page display order. */
export type BuiltinKey =
  | "cubox"
  | "readwise"
  | "instapaper"
  | "outline"
  | "readeck"
  | "zotero"
  | "obsidian"
  | "notion"
  | "siyuan"
  | "eagle"
  | "ankiconnect";

export const BUILTIN_KEYS: BuiltinKey[] = [
  "cubox",
  "readwise",
  "instapaper",
  "outline",
  "readeck",
  "zotero",
  "obsidian",
  "notion",
  "siyuan",
  "eagle",
  "ankiconnect",
];

/** The two custom-integration kinds. */
export type CustomKind = "webhook" | "urlScheme";

export type IntegrationKind = BuiltinKey | CustomKind;

/** Optional Notion database property names mapped from Papr article fields. */
export interface NotionFieldMapping {
  title?: string;
  url?: string;
  author?: string;
  publishedAt?: string;
  summary?: string;
  feedTitle?: string;
  tags?: string;
}

export const NOTION_MAPPING_FIELDS = [
  "title",
  "url",
  "author",
  "publishedAt",
  "summary",
  "feedTitle",
  "tags",
] as const;

export type NotionMappingField = (typeof NOTION_MAPPING_FIELDS)[number];

/** One built-in service's configuration. Only the fields its kind needs are
 *  ever written; the rest stay undefined. */
export interface BuiltinConfig {
  enabled: boolean;
  /** Icon override: an `IconName`, or a `data:` URL of an uploaded image. */
  icon?: string;
  /** Cubox personal API URL. */
  apiUrl?: string;
  /** Readwise / Outline / Readeck / Zotero / Notion / SiYuan token. */
  token?: string;
  /** Instapaper credentials. */
  username?: string;
  password?: string;
  /** Outline / Readeck / Eagle / SiYuan server root. */
  endpoint?: string;
  /** Outline collection name or UUID. */
  collection?: string;
  /** Zotero user id. */
  userId?: string;
  /** Obsidian vault directory. */
  vaultPath?: string;
  /** Notion target database ID. */
  databaseId?: string;
  /** Persisted Notion database display title so reopening settings shows a readable name. */
  databaseTitle?: string;
  /** Notion article-field to database-property name mapping. */
  fieldMapping?: NotionFieldMapping;
  /** SiYuan target notebook ID. */
  notebookId?: string;
  /** Persisted SiYuan notebook display name so reopening settings shows a readable name. */
  notebookName?: string;
  /** SiYuan optional document folder path inside the notebook (e.g. `/Papr`). */
  folderPath?: string;
  /** AnkiConnect target deck name (defaults to `Papr`). */
  deckName?: string;
  /** AnkiConnect target note type / model (defaults to `Basic`). */
  noteType?: string;
}

/** A user-defined webhook or URL-scheme integration. */
export interface CustomIntegration {
  id: string;
  name: string;
  kind: CustomKind;
  enabled: boolean;
  /** Icon override: an `IconName`, or a `data:` URL of an uploaded image. */
  icon?: string;
  /** Webhook: HTTP method, URL template, headers, body template. */
  method?: string;
  url?: string;
  headers?: Record<string, string>;
  body?: string;
  /** URL scheme: the scheme template (e.g. `obsidian://new?…`). */
  scheme?: string;
}

export interface IntegrationSettings {
  /** Use the article's AI summary as the description services receive. */
  useAiSummary: boolean;
  builtins: Record<BuiltinKey, BuiltinConfig>;
  customs: CustomIntegration[];
}

/** Display metadata: localized name/description keys, toolbar icon, brand
 *  colour (the settings logo chip only — toolbar icons stay monochrome). */
export const BUILTIN_META: Record<
  BuiltinKey,
  { nameKey: string; descKey: string; icon: IconName; color: string }
> = {
  cubox: {
    nameKey: "settings.integrations.cubox.name",
    descKey: "settings.integrations.cubox.desc",
    icon: "cubox",
    color: "#3B82F6",
  },
  readwise: {
    nameKey: "settings.integrations.readwise.name",
    descKey: "settings.integrations.readwise.desc",
    icon: "readwise",
    color: "#E4573D",
  },
  instapaper: {
    nameKey: "settings.integrations.instapaper.name",
    descKey: "settings.integrations.instapaper.desc",
    icon: "instapaper",
    color: "#1F2328",
  },
  outline: {
    nameKey: "settings.integrations.outline.name",
    descKey: "settings.integrations.outline.desc",
    icon: "outline",
    color: "#3E5EEA",
  },
  readeck: {
    nameKey: "settings.integrations.readeck.name",
    descKey: "settings.integrations.readeck.desc",
    icon: "readeck",
    color: "#2E7D4F",
  },
  zotero: {
    nameKey: "settings.integrations.zotero.name",
    descKey: "settings.integrations.zotero.desc",
    icon: "zotero",
    color: "#CC2936",
  },
  obsidian: {
    nameKey: "settings.integrations.obsidian.name",
    descKey: "settings.integrations.obsidian.desc",
    icon: "obsidian",
    color: "#8B5CF6",
  },
  notion: {
    nameKey: "settings.integrations.notion.name",
    descKey: "settings.integrations.notion.desc",
    icon: "notion",
    color: "#191919",
  },
  siyuan: {
    nameKey: "settings.integrations.siyuan.name",
    descKey: "settings.integrations.siyuan.desc",
    icon: "siyuan",
    color: "#D23F31",
  },
  eagle: {
    nameKey: "settings.integrations.eagle.name",
    descKey: "settings.integrations.eagle.desc",
    icon: "eagle",
    color: "#0072EF",
  },
  ankiconnect: {
    nameKey: "settings.integrations.ankiconnect.name",
    descKey: "settings.integrations.ankiconnect.desc",
    icon: "ankiconnect",
    color: "#2563EB",
  },
};

/** The eight template tokens a custom integration may interpolate, with the
 *  i18n key describing each. Mirrors the Rust placeholder engine. */
export const PLACEHOLDERS: { token: string; descKey: string }[] = [
  { token: "[title]", descKey: "settings.integrations.ph.title" },
  { token: "[url]", descKey: "settings.integrations.ph.url" },
  { token: "[content_html]", descKey: "settings.integrations.ph.contentHtml" },
  {
    token: "[content_markdown]",
    descKey: "settings.integrations.ph.contentMarkdown",
  },
  { token: "[summary]", descKey: "settings.integrations.ph.summary" },
  { token: "[description]", descKey: "settings.integrations.ph.description" },
  { token: "[author]", descKey: "settings.integrations.ph.author" },
  { token: "[published_at]", descKey: "settings.integrations.ph.publishedAt" },
];

/** The HTTP methods a webhook may declare (mirrors the Rust allowlist). */
export const WEBHOOK_METHODS = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
] as const;

/** Scheme families the OS handler must never open (mirrors the Rust
 *  blocklist in integrations.rs). */
const BLOCKED_SCHEMES = [
  "data",
  "file",
  "blob",
  "javascript",
  "vbscript",
  "jar",
  "view-source",
  "ms-msdt",
  "search-ms",
  "smb",
];

/**
 * Static (pre-substitution) check that a scheme template can produce a
 * runnable URL: a syntactically valid, non-blocklisted scheme and a non-empty
 * remainder. A `[token]` inside the scheme prefix marks a dynamic template —
 * what it expands to can only be validated by the Rust side after
 * substitution, so it is accepted here. Mirrors `validate_scheme_url`.
 */
export function schemeStaticallyValid(scheme: string): boolean {
  const idx = scheme.indexOf("://");
  if (idx < 1) return false; // no "://" or an empty scheme
  const prefix = scheme.slice(0, idx);
  if (prefix.includes("[")) return true; // dynamic — validated in Rust
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*$/.test(prefix)) return false;
  if (scheme.slice(idx + 3).length === 0) return false;
  return !BLOCKED_SCHEMES.includes(prefix.toLowerCase());
}

const emptyBuiltin = (): BuiltinConfig => ({ enabled: false });

/** Largest raw image file the picker accepts (bytes). */
export const MAX_ICON_BYTES = 150_000;

/** Longest icon string we persist. Base64 inflates a raw file by ~4/3, plus
 *  the `data:image/...;base64,` prefix, so the encoded cap must exceed the raw
 *  cap or a file that passes the size check would be dropped on reload. */
export const MAX_ICON_LENGTH = Math.ceil((MAX_ICON_BYTES * 4) / 3) + 256;

/** Runtime list of valid icon names. `Icon.tsx` exports only the type, so the
 *  union is mirrored here to validate persisted values. */
const ICON_NAMES: ReadonlySet<string> = new Set<IconName>([
  "inbox",
  "circle",
  "unread",
  "star",
  "star-fill",
  "bookmark",
  "bookmark-fill",
  "clock",
  "tag",
  "folder",
  "rss",
  "search",
  "plus",
  "check",
  "check-all",
  "sort",
  "sparkle",
  "sparkle-fill",
  "open",
  "share",
  "send",
  "more",
  "refresh",
  "settings",
  "chevron-down",
  "chevron-right",
  "globe",
  "focus",
  "arrow-down",
  "arrow-up",
  "arrow-left",
  "eye",
  "eye-off",
  "trash",
  "mute",
  "pin",
  "x",
  "command",
  "copy",
  "list",
  "grid",
  "text",
  "alert",
  "papr",
  "layers",
  "play",
  "pause",
  "skip-back",
  "skip-fwd",
  "headphones",
  "box",
  "book",
  "book-open",
  "doc",
  "info",
  "flask",
  "gem",
  "cubox",
  "readwise",
  "instapaper",
  "outline",
  "readeck",
  "zotero",
  "obsidian",
  "eagle",
  "notion",
  "siyuan",
  "ankiconnect",
  "link",
  "terminal",
  "chat",
  "send-fill",
]);

/** A persisted icon string, or undefined when absent / malformed / oversized.
 *  Uploaded icons must be `data:image/*` — the picker only produces those, and
 *  any other `data:` payload has no business being stored as an image src. */
function cleanIcon(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  if (t === "" || t.length > MAX_ICON_LENGTH) return undefined;
  if (/^data:image\//i.test(t)) return t;
  return ICON_NAMES.has(t) ? t : undefined;
}

/** Resolve a stored icon override for rendering: an uploaded image comes back
 *  as its `data:` URL, a library name as-is, and anything unusable falls back
 *  to the integration's default icon. */
export function resolveIntegrationIcon(
  icon: string | undefined,
  fallback: IconName,
): { kind: "builtin"; name: IconName } | { kind: "image"; src: string } {
  const cleaned = cleanIcon(icon);
  if (!cleaned) return { kind: "builtin", name: fallback };
  if (cleaned.startsWith("data:image/")) return { kind: "image", src: cleaned };
  return { kind: "builtin", name: cleaned as IconName };
}

/** Default configuration — everything off, no customs. */
export function defaultIntegrations(): IntegrationSettings {
  const builtins = {} as Record<BuiltinKey, BuiltinConfig>;
  for (const key of BUILTIN_KEYS) builtins[key] = emptyBuiltin();
  return { useAiSummary: false, builtins, customs: [] };
}

/** A non-empty trimmed string, or undefined — the shape configs persist. */
function cleanStr(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t === "" ? undefined : t;
}

/** Parse a Notion field mapping defensively: keep only known keys with
 *  non-empty trimmed strings; returns undefined when empty. */
function parseNotionFieldMapping(raw: unknown): NotionFieldMapping | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const o = raw as Record<string, unknown>;
  const out: NotionFieldMapping = {};
  let hasAny = false;
  for (const field of NOTION_MAPPING_FIELDS) {
    const val = cleanStr(o[field]);
    if (val) {
      out[field] = val;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

/** Parse one built-in config defensively: only known keys survive, strings
 *  are trimmed, everything else falls back to the default shape. */
function parseBuiltin(raw: unknown): BuiltinConfig {
  const cfg = emptyBuiltin();
  if (typeof raw !== "object" || raw === null) return cfg;
  const o = raw as Record<string, unknown>;
  const out: BuiltinConfig = {
    enabled: o.enabled === true,
    icon: cleanIcon(o.icon),
    apiUrl: cleanStr(o.apiUrl),
    token: cleanStr(o.token),
    username: cleanStr(o.username),
    password: cleanStr(o.password),
    endpoint: cleanStr(o.endpoint),
    collection: cleanStr(o.collection),
    userId: cleanStr(o.userId),
    vaultPath: cleanStr(o.vaultPath),
    databaseId: cleanStr(o.databaseId),
    databaseTitle: cleanStr(o.databaseTitle),
    fieldMapping: parseNotionFieldMapping(o.fieldMapping),
    notebookId: cleanStr(o.notebookId),
    notebookName: cleanStr(o.notebookName),
    folderPath: cleanStr(o.folderPath),
    deckName: cleanStr(o.deckName),
    noteType: cleanStr(o.noteType),
  };
  return { ...cfg, ...out };
}

/** Normalize a pasted Notion database ID or Notion URL into standard hyphenated
 *  UUID format (`8-4-4-4-12`). Returns the trimmed input unchanged if no 32-hex
 *  UUID is found so manual/custom values are preserved. */
export function normalizeNotionDatabaseId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const hyphenated = trimmed.match(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
  );
  if (hyphenated) {
    return hyphenated[0].toLowerCase();
  }
  const compact = trimmed.match(/[0-9a-f]{32}/i);
  if (compact) {
    const h = compact[0].toLowerCase();
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
  return trimmed;
}

/** Parse the customs list defensively — unknown kinds drop to `webhook`,
 *  malformed entries are skipped, the list is capped. */
function parseCustoms(raw: unknown): CustomIntegration[] {
  if (!Array.isArray(raw)) return [];
  const out: CustomIntegration[] = [];
  for (const item of raw.slice(0, 50)) {
    if (typeof item !== "object" || item === null) continue;
    const o = item as Record<string, unknown>;
    const id = typeof o.id === "string" && o.id ? o.id : null;
    if (!id) continue;
    const headers: Record<string, string> = {};
    if (typeof o.headers === "object" && o.headers !== null) {
      for (const [k, v] of Object.entries(
        o.headers as Record<string, unknown>,
      )) {
        const key = k.trim();
        // Header values coerce from JSON scalars; anything else drops.
        const str =
          typeof v === "string" ||
          typeof v === "number" ||
          typeof v === "boolean"
            ? String(v)
            : undefined;
        if (key && str !== undefined) headers[key] = str;
      }
    }
    out.push({
      id,
      name: typeof o.name === "string" ? o.name.slice(0, 80) : "",
      kind: o.kind === "urlScheme" ? "urlScheme" : "webhook",
      enabled: o.enabled === true,
      icon: cleanIcon(o.icon),
      method:
        typeof o.method === "string" &&
        (WEBHOOK_METHODS as readonly string[]).includes(o.method.toUpperCase())
          ? o.method.toUpperCase()
          : "POST",
      url: cleanStr(o.url),
      headers,
      body: typeof o.body === "string" ? o.body.slice(0, 100_000) : undefined,
      scheme: cleanStr(o.scheme),
    });
  }
  return out;
}

/** Parse the stored settings blob. Any corrupt or partial payload falls back
 *  field-by-field to defaults — a malformed blob must never crash Settings or
 *  the reader toolbar. */
export function parseIntegrations(raw: string | null): IntegrationSettings {
  const base = defaultIntegrations();
  if (!raw) return base;
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    return base;
  }
  if (typeof o !== "object" || o === null) return base;
  const obj = o as Record<string, unknown>;
  const builtins = {} as Record<BuiltinKey, BuiltinConfig>;
  for (const key of BUILTIN_KEYS) {
    builtins[key] = parseBuiltin(
      typeof obj.builtins === "object" && obj.builtins !== null
        ? (obj.builtins as Record<string, unknown>)[key]
        : undefined,
    );
  }
  return {
    useAiSummary: obj.useAiSummary === true,
    builtins,
    customs: parseCustoms(obj.customs),
  };
}

/** The credentials/URLs a built-in kind requires before it can run. Missing
 *  fields come back as undefined — `builtinReady` only checks presence. */
function builtinRequired(
  key: BuiltinKey,
  cfg: BuiltinConfig,
): (string | undefined)[] {
  switch (key) {
    case "cubox":
      return [cfg.apiUrl];
    case "readwise":
      return [cfg.token];
    case "instapaper":
      return [cfg.username, cfg.password];
    case "outline":
      return [cfg.endpoint, cfg.token, cfg.collection];
    case "readeck":
      return [cfg.endpoint, cfg.token];
    case "zotero":
      return [cfg.userId, cfg.token];
    case "obsidian":
      return [cfg.vaultPath];
    case "notion":
      return [cfg.token, cfg.databaseId];
    case "siyuan":
      return [cfg.token, cfg.notebookId];
    case "eagle":
      // Zero-config by default (connects to local Eagle on http://localhost:41595).
      return [];
    case "ankiconnect":
      // Zero-config by default (connects to local AnkiConnect on http://127.0.0.1:8765,
      // deck "Papr", note type "Basic").
      return [];
  }
}

/** A built-in is usable when enabled and every required field is filled. */
export function builtinReady(key: BuiltinKey, cfg: BuiltinConfig): boolean {
  return cfg.enabled && builtinRequired(key, cfg).every((v) => !!v);
}

/** A custom integration is usable when enabled and its kind's template is
 *  complete (webhook needs method + URL; a scheme must pass the static
 *  scheme rules — the final substituted URL is validated in Rust). */
export function customReady(c: CustomIntegration): boolean {
  if (!c.enabled) return false;
  return c.kind === "webhook"
    ? !!(c.method && c.url)
    : !!c.scheme && schemeStaticallyValid(c.scheme);
}

/** What the reader toolbar needs to render and run one integration. */
export interface ActiveIntegration {
  id: string;
  kind: IntegrationKind;
  /** Built-ins carry their i18n name key (localized at render time); customs
   *  carry the user's own label in `name`. */
  nameKey: string | null;
  name: string;
  /** The default icon; `iconOverride` wins when set. */
  icon: IconName;
  /** Raw stored icon override (library name or `data:` URL), if any. */
  iconOverride?: string;
  /** The config payload `run_integration` receives for this integration. */
  config: Record<string, unknown>;
}

/** Every enabled, fully-configured integration, built-ins first (in display
 *  order) then customs (in list order) — the toolbar renders this verbatim. */
export function activeIntegrations(
  settings: IntegrationSettings,
): ActiveIntegration[] {
  const out: ActiveIntegration[] = [];
  for (const key of BUILTIN_KEYS) {
    // AnkiConnect exports highlights from the Highlights hub rather than
    // adding an article-level send button to the Reader toolbar.
    if (key === "ankiconnect") continue;
    const cfg = settings.builtins[key];
    if (!builtinReady(key, cfg)) continue;
    const { enabled: _enabled, icon, ...config } = cfg;
    const meta = BUILTIN_META[key];
    out.push({
      id: key,
      kind: key,
      nameKey: meta.nameKey,
      name: "",
      icon: meta.icon,
      iconOverride: icon,
      config,
    });
  }
  for (const c of settings.customs) {
    if (!customReady(c)) continue;
    const config: Record<string, unknown> =
      c.kind === "webhook"
        ? {
            method: c.method,
            url: c.url,
            headers: c.headers ?? {},
            body: c.body,
          }
        : { scheme: c.scheme };
    out.push({
      id: c.id,
      kind: c.kind,
      nameKey: null,
      name: c.name,
      icon: "send",
      iconOverride: c.icon,
      config,
    });
  }
  return out;
}

/** A fresh custom-integration id. */
export function newIntegrationId(): string {
  return typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : `int-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}
