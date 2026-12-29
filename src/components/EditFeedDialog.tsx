import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useArticleActions } from "../hooks/articleActions";
import { useBackdropClose } from "../hooks/useBackdropClose";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { copyTextToClipboard } from "../lib/clipboard";
import { getEditFeedHttpStrings } from "../lib/editFeedHttpI18n";
import { errorText } from "../lib/errors";
import { flattenFoldersWithPath } from "../lib/folderTree";
import { NO_AUTOCORRECT } from "../lib/inputProps";
import { registerOverlayEscape } from "../lib/overlay";
import type {
  CustomScriptConfig,
  CustomScriptPreviewResponse,
  Feed,
  FeedHttpFetchOptions,
  FeedHttpHeader,
  FeedProxyMode,
  HtmlPreviewResponse,
  HtmlSelectorRecipe,
  SourceType,
} from "../types";
import "./EditFeedHttpOptions.css";
import FeedPreviewList from "./FeedPreviewList";
import HtmlSelectorFields, {
  type HtmlSelectorField,
} from "./HtmlSelectorFields";
import Icon from "./Icon";

interface Props {
  feed: Feed;
  onToast: (msg: string) => void;
  onClose: () => void;
}

/** The per-feed "open articles" options — identical to the per-feed rows in
 *  Settings → Subscriptions, reusing their labels (`default` = follow global). */
const OPEN_MODE_OPTIONS = [
  { value: "default", key: "settings.subscriptions.openDefault" },
  { value: "reader", key: "settings.subscriptions.openReader" },
  { value: "extracted", key: "settings.subscriptions.openExtracted" },
  { value: "web", key: "settings.subscriptions.openWeb" },
] as const;
type OpenModeChoice = (typeof OPEN_MODE_OPTIONS)[number]["value"];

const VIEW_MODE_OPTIONS = [
  { value: "default", key: "settings.subscriptions.viewDefault" },
  { value: "list", key: "settings.appearance.listStyleList" },
  { value: "card", key: "settings.appearance.listStyleCard" },
  { value: "gallery", key: "settings.appearance.listStyleGallery" },
] as const;
type ViewModeChoice = (typeof VIEW_MODE_OPTIONS)[number]["value"];

const NON_HTTP_SOURCE_TYPES = new Set<SourceType>([
  "newsletter",
  "x",
  "xiaohongshu",
  "kuaishou",
  "rsshub",
  "html_selector",
  "custom_script",
  "ai_dedup",
  "local_document",
  "web_clip",
]);

const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const ALLOWED_PROXY_URL_RE = /^(?:https?|socks5h?):\/\/[^\s/]+/i;

interface HeaderDraftRow {
  id: number;
  name: string;
  value: string;
}

function normalizeHttpOptions(
  raw: FeedHttpFetchOptions | null | undefined,
): FeedHttpFetchOptions | null {
  if (!raw) return null;
  const userAgent = raw.userAgent?.trim() || null;
  const cookie = raw.cookie?.trim() || null;
  const headers: FeedHttpHeader[] = (raw.headers ?? [])
    .map((h) => ({ name: h.name.trim(), value: h.value.trim() }))
    .filter((h) => h.name !== "" || h.value !== "");
  const proxyMode: FeedProxyMode = raw.proxyMode ?? "follow_global";
  const proxyUrl = proxyMode === "custom" ? raw.proxyUrl?.trim() || null : null;
  const ignoreHttpCache = Boolean(raw.ignoreHttpCache);

  if (
    !userAgent &&
    !cookie &&
    headers.length === 0 &&
    proxyMode === "follow_global" &&
    !ignoreHttpCache
  ) {
    return null;
  }

  return {
    ...(userAgent ? { userAgent } : {}),
    ...(cookie ? { cookie } : {}),
    ...(headers.length > 0 ? { headers } : {}),
    proxyMode,
    ...(proxyUrl ? { proxyUrl } : {}),
    ignoreHttpCache,
  };
}

function httpOptionsEqual(
  a: FeedHttpFetchOptions | null,
  b: FeedHttpFetchOptions | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const ah = a.headers ?? [];
  const bh = b.headers ?? [];
  if (ah.length !== bh.length) return false;
  for (let i = 0; i < ah.length; i += 1) {
    if (ah[i].name !== bh[i].name || ah[i].value !== bh[i].value) {
      return false;
    }
  }
  return (
    (a.userAgent ?? null) === (b.userAgent ?? null) &&
    (a.cookie ?? null) === (b.cookie ?? null) &&
    (a.proxyMode ?? "follow_global") === (b.proxyMode ?? "follow_global") &&
    (a.proxyUrl ?? null) === (b.proxyUrl ?? null) &&
    Boolean(a.ignoreHttpCache) === Boolean(b.ignoreHttpCache)
  );
}

function recipesEqual(a: HtmlSelectorRecipe, b: HtmlSelectorRecipe): boolean {
  return (
    a.targetUrl === b.targetUrl &&
    a.itemSelector === b.itemSelector &&
    a.titleSelector === b.titleSelector &&
    (a.linkSelector ?? null) === (b.linkSelector ?? null) &&
    (a.summarySelector ?? null) === (b.summarySelector ?? null) &&
    (a.dateSelector ?? null) === (b.dateSelector ?? null) &&
    (a.imageSelector ?? null) === (b.imageSelector ?? null) &&
    (a.linkAttr ?? null) === (b.linkAttr ?? null)
  );
}

function scriptConfigsEqual(
  a: CustomScriptConfig,
  b: CustomScriptConfig,
): boolean {
  return (
    a.scriptName === b.scriptName &&
    (a.args ?? null) === (b.args ?? null) &&
    a.timeoutSecs === b.timeoutSecs
  );
}

/**
 * Edit one subscription: view/change its feed URL, plus the per-feed
 * auto-translate and open-mode settings that otherwise live only in Settings →
 * Subscriptions. For `html_selector` feeds, also lets the user repair or tune
 * the saved CSS selector recipe with an inline preview. For `custom_script`
 * feeds, lets the user edit script name, arguments, and timeout with an inline
 * test-run preview.
 */
export default function EditFeedDialog({ feed, onToast, onClose }: Props) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const actions = useArticleActions();
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(dialogRef);

  const isHtmlSelector = feed.sourceType === "html_selector";
  const isCustomScript = feed.sourceType === "custom_script";
  const supportsHttpOptions = !NON_HTTP_SOURCE_TYPES.has(feed.sourceType);
  const httpStrings = getEditFeedHttpStrings(
    i18n.resolvedLanguage ?? i18n.language,
  );

  const [url, setUrl] = useState(feed.feedUrl);
  const [folderId, setFolderId] = useState<number | null>(
    feed.folderId ?? null,
  );
  const [autoTranslate, setAutoTranslate] = useState(feed.autoTranslate);
  const [openMode, setOpenMode] = useState<OpenModeChoice>(
    (feed.openMode as OpenModeChoice | null) ?? "default",
  );
  const [viewMode, setViewMode] = useState<ViewModeChoice>(
    (feed.viewMode as ViewModeChoice | null) ?? "default",
  );

  // ── Per-feed advanced HTTP fetch options state (default collapsed) ──
  const initialHttpOptions = normalizeHttpOptions(feed.httpFetchOptions);
  const nextHeaderRowIdRef = useRef(
    (initialHttpOptions?.headers?.length ?? 0) + 1,
  );
  const [httpExpanded, setHttpExpanded] = useState(false);
  const [httpUserAgent, setHttpUserAgent] = useState(
    initialHttpOptions?.userAgent ?? "",
  );
  const [httpCookie, setHttpCookie] = useState(
    initialHttpOptions?.cookie ?? "",
  );
  const [showCookie, setShowCookie] = useState(false);
  const [httpHeaders, setHttpHeaders] = useState<HeaderDraftRow[]>(() =>
    (initialHttpOptions?.headers ?? []).map((h, idx) => ({
      id: idx + 1,
      name: h.name,
      value: h.value,
    })),
  );
  const [httpProxyMode, setHttpProxyMode] = useState<FeedProxyMode>(
    initialHttpOptions?.proxyMode ?? "follow_global",
  );
  const [httpProxyUrl, setHttpProxyUrl] = useState(
    initialHttpOptions?.proxyUrl ?? "",
  );
  const [httpIgnoreCache, setHttpIgnoreCache] = useState(
    Boolean(initialHttpOptions?.ignoreHttpCache),
  );
  const [httpValidationError, setHttpValidationError] = useState<string | null>(
    null,
  );
  const foldersQuery = useQuery({
    queryKey: ["folders"],
    queryFn: () =>
      typeof api.listFolders === "function"
        ? api.listFolders()
        : Promise.resolve([]),
  });
  const flatFolders = flattenFoldersWithPath(foldersQuery.data ?? []);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ── HTML selector recipe state ──
  const recipeQuery = useQuery({
    queryKey: ["html-selector-recipe", feed.id],
    queryFn: () => api.getHtmlSelectorRecipe(feed.id),
    enabled: isHtmlSelector,
  });
  const [itemSel, setItemSel] = useState("");
  const [titleSel, setTitleSel] = useState("");
  const [linkSel, setLinkSel] = useState("");
  const [linkAttr, setLinkAttr] = useState("");
  const [summarySel, setSummarySel] = useState("");
  const [dateSel, setDateSel] = useState("");
  const [imageSel, setImageSel] = useState("");
  const [recipeHydrated, setRecipeHydrated] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [preview, setPreview] = useState<HtmlPreviewResponse | null>(null);

  const handleHtmlSelectorChange = (
    field: HtmlSelectorField,
    value: string,
  ) => {
    switch (field) {
      case "itemSelector":
        setItemSel(value);
        break;
      case "titleSelector":
        setTitleSel(value);
        break;
      case "linkSelector":
        setLinkSel(value);
        break;
      case "linkAttr":
        setLinkAttr(value);
        break;
      case "summarySelector":
        setSummarySel(value);
        break;
      case "dateSelector":
        setDateSel(value);
        break;
      case "imageSelector":
        setImageSel(value);
        break;
    }
  };

  useEffect(() => {
    const r = recipeQuery.data;
    if (!r || recipeHydrated) return;
    setUrl(r.targetUrl);
    setItemSel(r.itemSelector);
    setTitleSel(r.titleSelector);
    setLinkSel(r.linkSelector ?? "");
    setLinkAttr(r.linkAttr ?? "");
    setSummarySel(r.summarySelector ?? "");
    setDateSel(r.dateSelector ?? "");
    setImageSel(r.imageSelector ?? "");
    setRecipeHydrated(true);
  }, [recipeQuery.data, recipeHydrated]);

  const currentRecipe: HtmlSelectorRecipe = {
    targetUrl: url.trim(),
    itemSelector: itemSel.trim(),
    titleSelector: titleSel.trim(),
    linkSelector: linkSel.trim() || null,
    summarySelector: summarySel.trim() || null,
    dateSelector: dateSel.trim() || null,
    imageSelector: imageSel.trim() || null,
    linkAttr: linkAttr.trim() || null,
  };

  // ── Custom script feed state ──
  const scriptConfigQuery = useQuery({
    queryKey: ["custom-script-config", feed.id],
    queryFn: () => api.getCustomScriptConfig(feed.id),
    enabled: isCustomScript,
  });
  const customScriptsQuery = useQuery({
    queryKey: ["custom-scripts"],
    queryFn: api.listCustomScripts,
    enabled: isCustomScript,
  });
  const [scriptName, setScriptName] = useState("");
  const [scriptArgs, setScriptArgs] = useState("");
  const [scriptTimeout, setScriptTimeout] = useState("30");
  const [scriptHydrated, setScriptHydrated] = useState(false);
  const [scriptPreviewing, setScriptPreviewing] = useState(false);
  const [scriptPreview, setScriptPreview] =
    useState<CustomScriptPreviewResponse | null>(null);

  useEffect(() => {
    const cfg = scriptConfigQuery.data;
    if (!cfg || scriptHydrated) return;
    setScriptName(cfg.scriptName);
    setScriptArgs(cfg.args ?? "");
    setScriptTimeout(String(cfg.timeoutSecs));
    setScriptHydrated(true);
  }, [scriptConfigQuery.data, scriptHydrated]);

  const trimmedScriptTimeout = scriptTimeout.trim();
  const parsedScriptTimeout = /^\d+$/.test(trimmedScriptTimeout)
    ? Number(trimmedScriptTimeout)
    : Number.NaN;
  const scriptTimeoutValid =
    Number.isSafeInteger(parsedScriptTimeout) &&
    parsedScriptTimeout >= 1 &&
    parsedScriptTimeout <= 60;
  const currentScriptConfig: CustomScriptConfig = {
    scriptName: scriptName.trim(),
    args: scriptArgs.trim() || null,
    timeoutSecs: parsedScriptTimeout,
  };
  const scriptsDisabled =
    isCustomScript &&
    customScriptsQuery.data != null &&
    !customScriptsQuery.data.enabled;
  const availableScripts = customScriptsQuery.data?.scripts ?? [];
  const configuredScriptMissing =
    scriptName.trim() !== "" &&
    !availableScripts.some((s) => s.name === scriptName.trim());

  // Invalidate a pending save when this dialog instance unmounts.
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (copyResetTimerRef.current !== null) {
        clearTimeout(copyResetTimerRef.current);
        copyResetTimerRef.current = null;
      }
    };
  }, []);

  const feedUrlToCopy = url.trim() || feed.feedUrl.trim();
  const copyFeedUrl = async () => {
    if (!feedUrlToCopy) return;
    const ok = await copyTextToClipboard(feedUrlToCopy);
    if (!aliveRef.current) return;
    if (ok) {
      setCopiedUrl(true);
      if (copyResetTimerRef.current !== null) {
        clearTimeout(copyResetTimerRef.current);
      }
      copyResetTimerRef.current = setTimeout(() => {
        copyResetTimerRef.current = null;
        if (aliveRef.current) setCopiedUrl(false);
      }, 2000);
      onToast(t("editFeed.toastUrlCopied"));
    } else {
      onToast(t("editFeed.toastUrlCopyFailed"));
    }
  };

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const first = dialogRef.current?.querySelector<HTMLElement>(
      "input, select, button",
    );
    (first ?? dialogRef.current)?.focus();
    return () => {
      opener?.focus();
    };
  }, []);

  useEffect(() => registerOverlayEscape(onClose), [onClose]);

  const urlEditable = feed.sourceType === "rss" || isHtmlSelector;
  const urlChanged = feed.sourceType === "rss" && url.trim() !== feed.feedUrl;
  const recipeChanged =
    isHtmlSelector &&
    recipeQuery.data != null &&
    !recipesEqual(currentRecipe, recipeQuery.data);
  const scriptConfigChanged =
    isCustomScript &&
    !scriptsDisabled &&
    scriptConfigQuery.data != null &&
    !scriptConfigsEqual(currentScriptConfig, scriptConfigQuery.data);
  const autoTranslateChanged = autoTranslate !== feed.autoTranslate;
  const openModeChanged = (feed.openMode ?? "default") !== openMode;
  const viewModeChanged = (feed.viewMode ?? "default") !== viewMode;

  const currentHttpOptions = supportsHttpOptions
    ? normalizeHttpOptions({
        userAgent: httpUserAgent,
        cookie: httpCookie,
        headers: httpHeaders.map(({ name, value }) => ({ name, value })),
        proxyMode: httpProxyMode,
        proxyUrl: httpProxyUrl,
        ignoreHttpCache: httpIgnoreCache,
      })
    : null;
  const httpOptionsChanged =
    supportsHttpOptions &&
    !httpOptionsEqual(currentHttpOptions, initialHttpOptions);
  const httpOverrideCount = supportsHttpOptions
    ? Number(httpUserAgent.trim() !== "") +
      Number(httpCookie.trim() !== "") +
      Number(
        httpHeaders.some((h) => h.name.trim() !== "" || h.value.trim() !== ""),
      ) +
      Number(httpProxyMode !== "follow_global") +
      Number(httpIgnoreCache)
    : 0;

  const validateHttpOptions = (): string | null => {
    if (!supportsHttpOptions) return null;
    for (const row of httpHeaders) {
      const name = row.name.trim();
      if (!name) {
        return httpStrings.errEmptyHeaderName;
      }
      if (!HTTP_HEADER_NAME_RE.test(name)) {
        return httpStrings.errInvalidHeaderName(name);
      }
    }
    if (httpProxyMode === "custom") {
      const proxy = httpProxyUrl.trim();
      if (!proxy) {
        return httpStrings.errEmptyProxyUrl;
      }
      if (!ALLOWED_PROXY_URL_RE.test(proxy)) {
        return httpStrings.errInvalidProxyProtocol;
      }
    }
    return null;
  };

  const addHttpHeaderRow = () => {
    const id = nextHeaderRowIdRef.current;
    nextHeaderRowIdRef.current += 1;
    setHttpHeaders((prev) => [...prev, { id, name: "", value: "" }]);
    setHttpValidationError(null);
  };

  const updateHttpHeaderRow = (
    id: number,
    field: "name" | "value",
    value: string,
  ) => {
    setHttpHeaders((prev) =>
      prev.map((row) => (row.id === id ? { ...row, [field]: value } : row)),
    );
    setHttpValidationError(null);
  };

  const removeHttpHeaderRow = (id: number) => {
    setHttpHeaders((prev) => prev.filter((row) => row.id !== id));
    setHttpValidationError(null);
  };
  const canSave = isHtmlSelector
    ? recipeHydrated &&
      url.trim() !== "" &&
      itemSel.trim() !== "" &&
      titleSel.trim() !== ""
    : isCustomScript
      ? scriptsDisabled
        ? true
        : scriptHydrated && scriptName.trim() !== "" && scriptTimeoutValid
      : urlEditable
        ? url.trim() !== ""
        : true;

  const runPreview = async () => {
    if (previewing || !url.trim() || !itemSel.trim() || !titleSel.trim()) {
      return;
    }
    setPreviewing(true);
    setError(null);
    try {
      const res = await api.previewHtmlSelectorFeed(url.trim(), currentRecipe);
      if (aliveRef.current) {
        setPreview(res);
      }
    } catch (e) {
      if (aliveRef.current) {
        setPreview(null);
        setError(e);
      }
    } finally {
      if (aliveRef.current) setPreviewing(false);
    }
  };

  const runScriptPreview = async () => {
    if (
      scriptPreviewing ||
      scriptsDisabled ||
      !scriptName.trim() ||
      !scriptTimeoutValid
    ) {
      return;
    }
    setScriptPreviewing(true);
    setError(null);
    try {
      const res = await api.previewCustomScriptFeed(currentScriptConfig);
      if (aliveRef.current) {
        setScriptPreview(res);
      }
    } catch (e) {
      if (aliveRef.current) {
        setScriptPreview(null);
        setError(e);
      }
    } finally {
      if (aliveRef.current) setScriptPreviewing(false);
    }
  };

  const save = async () => {
    if (saving || !canSave) return;
    const httpErr = validateHttpOptions();
    if (httpErr) {
      setHttpValidationError(httpErr);
      setHttpExpanded(true);
      return;
    }
    setHttpValidationError(null);
    setSaving(true);
    setError(null);
    let applied: "none" | "some" = "none";
    const refreshCaches = () => {
      actions.refreshAfterBulk();
      qc.invalidateQueries({ queryKey: ["feeds"] });
      qc.invalidateQueries({ queryKey: ["feed-health"] });
      if (isHtmlSelector) {
        qc.invalidateQueries({ queryKey: ["html-selector-recipe", feed.id] });
      }
      if (isCustomScript) {
        qc.invalidateQueries({ queryKey: ["custom-script-config", feed.id] });
      }
    };
    try {
      if (urlChanged) {
        await api.editFeedUrl(feed.id, url.trim());
        applied = "some";
      }
      if (recipeChanged) {
        await api.updateHtmlSelectorRecipe(feed.id, currentRecipe);
        applied = "some";
      }
      if (scriptConfigChanged) {
        await api.updateCustomScriptConfig(feed.id, currentScriptConfig);
        applied = "some";
      }
      if (folderId !== (feed.folderId ?? null)) {
        await api.moveFeed(feed.id, folderId);
        applied = "some";
      }
      if (autoTranslateChanged) {
        await api.setFeedAutoTranslate(feed.id, autoTranslate);
        applied = "some";
      }
      if (openModeChanged) {
        await api.setFeedOpenMode(
          feed.id,
          openMode === "default" ? null : openMode,
        );
        applied = "some";
      }
      if (viewModeChanged) {
        await api.setFeedViewMode(
          feed.id,
          viewMode === "default" ? null : viewMode,
        );
        applied = "some";
      }
      if (httpOptionsChanged) {
        await api.setFeedHttpFetchOptions(feed.id, currentHttpOptions);
        applied = "some";
      }
      if (applied === "some") {
        refreshCaches();
        if (aliveRef.current) onToast(t("editFeed.toastSaved"));
      }
      if (aliveRef.current) onClose();
    } catch (e) {
      if (applied === "some") refreshCaches();
      setError(e);
      setSaving(false);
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
        className={`modal${isHtmlSelector || isCustomScript ? " modal-edit-html" : ""}${supportsHttpOptions ? " modal-edit-http" : ""}`}
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="editfeed-dialog-title"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="editfeed-dialog-title">{t("editFeed.title")}</h2>

        {!isCustomScript && (
          <>
            <p className="modal-hint u-mb-2">
              {isHtmlSelector
                ? t("editFeed.htmlRecipeHint")
                : urlEditable
                  ? t("editFeed.urlHint")
                  : t("editFeed.urlHintLocked")}
            </p>
            <div className="modal-input-row">
              <input
                className="modal-input"
                type="text"
                readOnly={saving || !urlEditable}
                value={url}
                placeholder={
                  isHtmlSelector
                    ? t("addFeed.htmlUrlPlaceholder")
                    : t("editFeed.urlLabel")
                }
                aria-label={
                  isHtmlSelector
                    ? t("addFeed.htmlUrlLabel")
                    : t("editFeed.urlLabel")
                }
                {...NO_AUTOCORRECT}
                onChange={(e) => setUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) save();
                }}
                style={urlEditable ? undefined : { opacity: 0.6 }}
              />
              <button
                type="button"
                className={`s-btn modal-copy-btn${copiedUrl ? " copied" : ""}`}
                disabled={!feedUrlToCopy}
                onClick={() => void copyFeedUrl()}
                title={
                  copiedUrl ? t("editFeed.urlCopied") : t("editFeed.copyUrl")
                }
                aria-label={
                  copiedUrl ? t("editFeed.urlCopied") : t("editFeed.copyUrl")
                }
              >
                <Icon name={copiedUrl ? "check" : "copy"} size={14} />
              </button>
            </div>
          </>
        )}

        {isCustomScript && (
          <div className="edit-html-section">
            <p className="modal-hint u-mb-2">{t("editFeed.scriptHint")}</p>

            {scriptsDisabled && (
              <div className="modal-error u-mb-3" role="alert">
                {t("editFeed.scriptDisabledBanner")}
              </div>
            )}

            <div className="edit-html-section-head">
              <span className="html-field-label">
                {t("editFeed.scriptHeading")}
              </span>
              <button
                type="button"
                className="s-btn"
                disabled={
                  scriptPreviewing ||
                  saving ||
                  scriptsDisabled ||
                  !scriptHydrated ||
                  !scriptName.trim() ||
                  !scriptTimeoutValid
                }
                onClick={runScriptPreview}
              >
                <Icon name="play" size={12} />{" "}
                {scriptPreviewing
                  ? t("addFeed.scriptRunning")
                  : t("addFeed.scriptTestPreview")}
              </button>
            </div>

            {scriptConfigQuery.isLoading ? (
              <p className="modal-hint">{t("editFeed.scriptLoading")}</p>
            ) : (
              <div className="html-selector-grid">
                <div className="html-field html-field-wide">
                  <label
                    className="html-field-label"
                    htmlFor="edit-script-name"
                  >
                    {t("addFeed.scriptSelectLabel")}
                  </label>
                  <select
                    id="edit-script-name"
                    className="modal-input"
                    disabled={saving || scriptsDisabled}
                    value={scriptName}
                    onChange={(e) => {
                      setScriptName(e.target.value);
                      setScriptPreview(null);
                      setError(null);
                    }}
                  >
                    <option value="">
                      {t("addFeed.scriptSelectPlaceholder")}
                    </option>
                    {configuredScriptMissing && (
                      <option value={scriptName}>
                        {t("editFeed.scriptMissingOption", {
                          name: scriptName,
                        })}
                      </option>
                    )}
                    {availableScripts.map((s) => (
                      <option key={s.name} value={s.name}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="html-field">
                  <label
                    className="html-field-label"
                    htmlFor="edit-script-args"
                  >
                    {t("addFeed.scriptArgsLabel")}
                  </label>
                  <input
                    id="edit-script-args"
                    className="modal-input html-mono-input"
                    type="text"
                    disabled={saving || scriptsDisabled}
                    placeholder={t("addFeed.scriptArgsPlaceholder")}
                    {...NO_AUTOCORRECT}
                    value={scriptArgs}
                    onChange={(e) => {
                      setScriptArgs(e.target.value);
                      setScriptPreview(null);
                      setError(null);
                    }}
                  />
                </div>
                <div className="html-field">
                  <label
                    className="html-field-label"
                    htmlFor="edit-script-timeout"
                  >
                    {t("addFeed.scriptTimeoutLabel")}
                  </label>
                  <input
                    id="edit-script-timeout"
                    className="modal-input"
                    type="number"
                    min={1}
                    max={60}
                    disabled={saving || scriptsDisabled}
                    aria-invalid={!scriptTimeoutValid}
                    value={scriptTimeout}
                    onChange={(e) => {
                      setScriptTimeout(e.target.value);
                      setScriptPreview(null);
                      setError(null);
                    }}
                  />
                  {!scriptTimeoutValid && (
                    <div className="modal-error" role="alert">
                      {t("addFeed.scriptTimeoutHint")}
                    </div>
                  )}
                </div>
              </div>
            )}

            {scriptPreview && (
              <div className="html-preview-pane edit-html-preview">
                <div className="html-preview-head">
                  <span className="html-preview-heading">
                    {t("addFeed.htmlPreviewHeading")}
                  </span>
                  {scriptPreview.totalItems > 0 && (
                    <span className="html-preview-count">
                      {t("addFeed.scriptPreviewCount", {
                        shown: Math.min(scriptPreview.samples.length, 5),
                        total: scriptPreview.totalItems,
                      })}
                    </span>
                  )}
                </div>
                {scriptPreview.totalItems === 0 ? (
                  <div className="modal-error" role="alert">
                    {t("addFeed.scriptPreviewEmpty")}
                  </div>
                ) : (
                  <FeedPreviewList items={scriptPreview.samples} compact />
                )}
              </div>
            )}
          </div>
        )}

        {isHtmlSelector && (
          <div className="edit-html-section">
            <div className="edit-html-section-head">
              <span className="html-field-label">
                {t("editFeed.htmlRecipeHeading")}
              </span>
              <button
                type="button"
                className="s-btn"
                disabled={
                  previewing ||
                  saving ||
                  !url.trim() ||
                  !itemSel.trim() ||
                  !titleSel.trim()
                }
                onClick={runPreview}
              >
                {previewing
                  ? t("addFeed.htmlLoading")
                  : t("editFeed.htmlPreviewButton")}
              </button>
            </div>

            {recipeQuery.isLoading ? (
              <p className="modal-hint">{t("editFeed.htmlRecipeLoading")}</p>
            ) : (
              <HtmlSelectorFields
                values={{
                  itemSelector: itemSel,
                  titleSelector: titleSel,
                  linkSelector: linkSel,
                  linkAttr,
                  summarySelector: summarySel,
                  dateSelector: dateSel,
                  imageSelector: imageSel,
                }}
                onChange={handleHtmlSelectorChange}
                disabled={saving}
                idPrefix="edit"
              />
            )}

            {preview && (
              <div className="html-preview-pane edit-html-preview">
                <div className="html-preview-head">
                  <span className="html-preview-heading">
                    {t("addFeed.htmlPreviewHeading")}
                  </span>
                  {preview.totalItems > 0 && (
                    <span className="html-preview-count">
                      {t("addFeed.htmlPreviewCount", {
                        shown: Math.min(preview.samples.length, 5),
                        total: preview.totalItems,
                      })}
                    </span>
                  )}
                </div>
                {preview.totalItems === 0 ? (
                  <div className="modal-error" role="alert">
                    {t("addFeed.htmlPreviewZero")}
                  </div>
                ) : (
                  <FeedPreviewList items={preview.samples} compact />
                )}
              </div>
            )}
          </div>
        )}

        {/* Per-feed auto-translate — same setting the Subscriptions panel's
            toggle drives, surfaced here so one dialog covers a feed's setup. */}
        <div className="edit-feed-option-row">
          <label htmlFor="editfeed-autotranslate">
            {t("editFeed.autoTranslate")}
          </label>
          <input
            id="editfeed-autotranslate"
            type="checkbox"
            className="s-toggle"
            checked={autoTranslate}
            disabled={saving}
            onChange={(e) => setAutoTranslate(e.target.checked)}
          />
        </div>
        <p className="modal-hint u-mt-1">
          {t("settings.subscriptions.autoTranslateDesc")}
        </p>

        {/* Folder assignment — shows full hierarchical path for nested folders. */}
        {flatFolders.length > 0 && (
          <div className="edit-feed-option-row">
            <label htmlFor="editfeed-folder">{t("editFeed.folderLabel")}</label>
            <select
              id="editfeed-folder"
              className="s-select"
              value={folderId ?? ""}
              disabled={saving}
              onChange={(e) =>
                setFolderId(e.target.value ? Number(e.target.value) : null)
              }
            >
              <option value="">{t("addFeed.noFolder")}</option>
              {flatFolders.map(({ folder, pathLabel }) => (
                <option key={folder.id} value={folder.id}>
                  {pathLabel}
                </option>
              ))}
            </select>
          </div>
        )}

        {/* Per-feed open mode: how this feed's articles open in the reader. */}
        <div className="edit-feed-option-row">
          <label htmlFor="editfeed-openmode">{t("editFeed.openMode")}</label>
          <select
            id="editfeed-openmode"
            className="s-select"
            value={openMode}
            disabled={saving}
            onChange={(e) => setOpenMode(e.target.value as OpenModeChoice)}
          >
            {OPEN_MODE_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {t(o.key)}
              </option>
            ))}
          </select>
        </div>

        {/* Per-feed list layout override: Default, List, Card, or Gallery. */}
        <div className="edit-feed-option-row">
          <label htmlFor="editfeed-viewmode">{t("editFeed.viewMode")}</label>
          <select
            id="editfeed-viewmode"
            className="s-select"
            value={viewMode}
            disabled={saving}
            onChange={(e) => setViewMode(e.target.value as ViewModeChoice)}
          >
            {VIEW_MODE_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {t(o.key)}
              </option>
            ))}
          </select>
        </div>

        {/* Collapsible per-feed advanced HTTP fetch options (HTTP feeds only). */}
        {supportsHttpOptions && (
          <div className="edit-http-panel">
            <button
              type="button"
              className="edit-http-toggle"
              aria-expanded={httpExpanded}
              aria-controls="editfeed-http-options-body"
              disabled={saving}
              onClick={() => setHttpExpanded((prev) => !prev)}
            >
              <span className="edit-http-toggle-left">
                <span className="edit-http-chevron" aria-hidden="true">
                  <Icon
                    name={httpExpanded ? "chevron-down" : "chevron-right"}
                    size={15}
                  />
                </span>
                <span>{httpStrings.panelTitle}</span>
              </span>
              <span
                className={`edit-http-summary${httpOverrideCount > 0 ? " is-active" : ""}`}
              >
                {httpOverrideCount > 0
                  ? httpStrings.summaryOverridden(httpOverrideCount)
                  : httpStrings.summaryFollowGlobal}
              </span>
            </button>

            {httpExpanded && (
              <div id="editfeed-http-options-body" className="edit-http-body">
                {/* 1. Custom User-Agent */}
                <div className="edit-http-field">
                  <label className="edit-http-label" htmlFor="editfeed-http-ua">
                    {httpStrings.userAgentLabel}
                  </label>
                  <div className="edit-http-input-wrap">
                    <input
                      id="editfeed-http-ua"
                      type="text"
                      className={`edit-http-input${httpUserAgent ? " has-trailing-btn" : ""}`}
                      value={httpUserAgent}
                      disabled={saving}
                      placeholder={httpStrings.userAgentPlaceholder}
                      {...NO_AUTOCORRECT}
                      onChange={(e) => {
                        setHttpUserAgent(e.target.value);
                        setHttpValidationError(null);
                      }}
                    />
                    {httpUserAgent && (
                      <button
                        type="button"
                        className="edit-http-inline-btn"
                        disabled={saving}
                        title={httpStrings.clearUserAgent}
                        aria-label={httpStrings.clearUserAgent}
                        onClick={() => {
                          setHttpUserAgent("");
                          setHttpValidationError(null);
                        }}
                      >
                        <Icon name="x" size={13} />
                      </button>
                    )}
                  </div>
                </div>

                {/* 2. Cookie (masked by default with visibility toggle) */}
                <div className="edit-http-field">
                  <label
                    className="edit-http-label"
                    htmlFor="editfeed-http-cookie"
                  >
                    {httpStrings.cookieLabel}
                  </label>
                  <div className="edit-http-input-wrap">
                    <input
                      id="editfeed-http-cookie"
                      type={showCookie ? "text" : "password"}
                      className="edit-http-input has-trailing-btn"
                      value={httpCookie}
                      disabled={saving}
                      placeholder={httpStrings.cookiePlaceholder}
                      {...NO_AUTOCORRECT}
                      onChange={(e) => {
                        setHttpCookie(e.target.value);
                        setHttpValidationError(null);
                      }}
                    />
                    <button
                      type="button"
                      className="edit-http-inline-btn"
                      disabled={saving}
                      title={
                        showCookie
                          ? httpStrings.hideCookie
                          : httpStrings.showCookie
                      }
                      aria-label={
                        showCookie
                          ? httpStrings.hideCookie
                          : httpStrings.showCookie
                      }
                      aria-pressed={showCookie}
                      onClick={() => setShowCookie((prev) => !prev)}
                    >
                      <Icon name={showCookie ? "eye-off" : "eye"} size={14} />
                    </button>
                  </div>
                </div>

                {/* 3. Additional Custom Headers */}
                <div className="edit-http-field">
                  <span className="edit-http-label">
                    {httpStrings.headersLabel}
                  </span>
                  {httpHeaders.length > 0 && (
                    <div className="edit-http-headers-list">
                      {httpHeaders.map((row, idx) => (
                        <div key={row.id} className="edit-http-header-row">
                          <input
                            type="text"
                            className="edit-http-input edit-http-header-key"
                            value={row.name}
                            disabled={saving}
                            placeholder={httpStrings.headerNamePlaceholder}
                            aria-label={httpStrings.headerNameAria(idx)}
                            {...NO_AUTOCORRECT}
                            onChange={(e) =>
                              updateHttpHeaderRow(
                                row.id,
                                "name",
                                e.target.value,
                              )
                            }
                          />
                          <input
                            type="text"
                            className="edit-http-input edit-http-header-val"
                            value={row.value}
                            disabled={saving}
                            placeholder={httpStrings.headerValuePlaceholder}
                            aria-label={httpStrings.headerValueAria(idx)}
                            {...NO_AUTOCORRECT}
                            onChange={(e) =>
                              updateHttpHeaderRow(
                                row.id,
                                "value",
                                e.target.value,
                              )
                            }
                          />
                          <button
                            type="button"
                            className="edit-http-remove-btn"
                            disabled={saving}
                            title={httpStrings.removeHeader}
                            aria-label={httpStrings.removeHeader}
                            onClick={() => removeHttpHeaderRow(row.id)}
                          >
                            <Icon name="trash" size={14} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                  <button
                    type="button"
                    className="edit-http-add-btn"
                    disabled={saving}
                    onClick={addHttpHeaderRow}
                  >
                    {httpStrings.addHeader}
                  </button>
                </div>

                {/* 4. Per-Feed Proxy Override */}
                <div className="edit-http-field">
                  <span className="edit-http-label">
                    {httpStrings.proxyLabel}
                  </span>
                  <fieldset
                    className="edit-http-segmented"
                    aria-label={httpStrings.proxyLabel}
                  >
                    {(
                      [
                        {
                          mode: "follow_global",
                          label: httpStrings.proxyFollowGlobal,
                        },
                        { mode: "direct", label: httpStrings.proxyDirect },
                        { mode: "custom", label: httpStrings.proxyCustom },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.mode}
                        type="button"
                        className={`edit-http-seg-btn${httpProxyMode === opt.mode ? " is-active" : ""}`}
                        aria-pressed={httpProxyMode === opt.mode}
                        disabled={saving}
                        onClick={() => {
                          setHttpProxyMode(opt.mode);
                          setHttpValidationError(null);
                        }}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </fieldset>
                  {httpProxyMode === "custom" && (
                    <input
                      id="editfeed-http-proxy-url"
                      type="text"
                      className="edit-http-input"
                      value={httpProxyUrl}
                      disabled={saving}
                      placeholder={httpStrings.proxyUrlPlaceholder}
                      aria-label={httpStrings.proxyUrlLabel}
                      {...NO_AUTOCORRECT}
                      onChange={(e) => {
                        setHttpProxyUrl(e.target.value);
                        setHttpValidationError(null);
                      }}
                    />
                  )}
                </div>

                {/* 5. Ignore HTTP Cache */}
                <div className="edit-http-field">
                  <div className="edit-http-cache-row">
                    <label
                      className="edit-http-label"
                      htmlFor="editfeed-http-ignore-cache"
                    >
                      {httpStrings.ignoreCacheLabel}
                    </label>
                    <input
                      id="editfeed-http-ignore-cache"
                      type="checkbox"
                      className="s-toggle"
                      checked={httpIgnoreCache}
                      disabled={saving}
                      onChange={(e) => {
                        setHttpIgnoreCache(e.target.checked);
                        setHttpValidationError(null);
                      }}
                    />
                  </div>
                  <p className="edit-http-cache-desc">
                    {httpStrings.ignoreCacheDesc}
                  </p>
                </div>

                {httpValidationError && (
                  <div className="edit-http-error" role="alert">
                    {httpValidationError}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {(error != null ||
          recipeQuery.isError ||
          scriptConfigQuery.isError) && (
          <div className="modal-error" role="alert">
            {errorText(error ?? recipeQuery.error ?? scriptConfigQuery.error)}
          </div>
        )}

        <div className="modal-actions">
          <button type="button" className="s-btn" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="s-btn primary"
            onClick={save}
            disabled={saving || !canSave}
          >
            {saving ? t("editFeed.saving") : t("common.save")}
          </button>
        </div>
      </div>
    </div>
  );
}
