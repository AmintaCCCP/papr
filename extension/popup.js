/**
 * Papr popup.
 *
 * Asks the active tab's content script for its detected feeds, renders them,
 * and wires each "Subscribe in Papr" button to launch a `papr://subscribe?url=…`
 * deep link via a hidden iframe (never leaving an orphaned browser tab behind)
 * alongside a "Copy URL" fallback button.
 */
"use strict";

(() => {
  const SENT_RESET_MS = 2500;
  const COPIED_RESET_MS = 1500;
  const HANDOFF_CLEANUP_MS = 1000;
  const RELOAD_TIMEOUT_MS = 8000;
  const RESCAN_RETRY_DELAY_MS = 250;
  const RESCAN_MAX_RETRIES = 4;

  let cleanupReloadWatcher = null;
  let rescanRetryTimer = 0;
  let clipResetTimer = 0;

  /** Clean up any in-flight clip button cooldown timer. */
  function clearClipResetTimer() {
    if (clipResetTimer) {
      clearTimeout(clipResetTimer);
      clipResetTimer = 0;
    }
  }

  /** Clean up any in-flight reload listener or retry timer. */
  function clearReloadWatcher() {
    if (rescanRetryTimer) {
      clearTimeout(rescanRetryTimer);
      rescanRetryTimer = 0;
    }
    if (typeof cleanupReloadWatcher === "function") {
      const fn = cleanupReloadWatcher;
      cleanupReloadWatcher = null;
      fn();
    }
  }

  /** Read a localized MV3 message with a safe English fallback. */
  function t(key, substitutions, fallback) {
    if (
      typeof chrome !== "undefined" &&
      chrome.i18n &&
      typeof chrome.i18n.getMessage === "function"
    ) {
      const translated = chrome.i18n.getMessage(key, substitutions);
      if (translated) return translated;
    }
    return fallback;
  }

  /** Normalize a browser/MV3 locale string (e.g. `zh_CN`) to a BCP 47 tag (`zh-CN`). */
  function normalizeBcp47Lang(raw) {
    if (typeof raw !== "string") return "en";
    const normalized = raw.trim().replace(/_/g, "-");
    return normalized || "en";
  }

  /** Resolve the active UI language from MV3 i18n or browser defaults. */
  function resolveUiLanguage() {
    if (typeof chrome !== "undefined" && chrome.i18n) {
      if (typeof chrome.i18n.getUILanguage === "function") {
        const uiLang = chrome.i18n.getUILanguage();
        if (uiLang) return normalizeBcp47Lang(uiLang);
      }
      if (typeof chrome.i18n.getMessage === "function") {
        const uiLocale = chrome.i18n.getMessage("@@ui_locale");
        if (uiLocale) return normalizeBcp47Lang(uiLocale);
      }
    }
    if (typeof navigator !== "undefined" && navigator.language) {
      return normalizeBcp47Lang(navigator.language);
    }
    return "en";
  }

  /** Apply localized strings to static elements marked with `data-i18n`. */
  function localizeDocument() {
    if (document.documentElement) {
      document.documentElement.lang = resolveUiLanguage();
    }
    const nodes = document.querySelectorAll("[data-i18n]");
    for (const el of nodes) {
      const key = el.getAttribute("data-i18n");
      if (!key) continue;
      const translated = t(key, undefined, el.textContent || "");
      if (translated) el.textContent = translated;
    }
  }

  /**
   * Hand off a `papr://` deep link without opening an orphaned browser tab or
   * navigating the popup document itself.
   */
  function launchProtocolUrl(url) {
    const frame = document.createElement("iframe");
    frame.style.display = "none";
    frame.setAttribute("aria-hidden", "true");
    frame.src = url;
    document.body.appendChild(frame);
    setTimeout(() => {
      frame.remove();
    }, HANDOFF_CLEANUP_MS);
  }

  /** Copy text to the clipboard, falling back to execCommand when unavailable. */
  async function copyText(text) {
    if (
      typeof navigator !== "undefined" &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === "function"
    ) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_) {
        /* fall through to textarea fallback */
      }
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok =
        typeof document.execCommand === "function" &&
        document.execCommand("copy");
      ta.remove();
      return ok;
    } catch (_) {
      return false;
    }
  }

  /** Build an inline SVG checkmark icon for the transient Sent confirmation. */
  function createCheckIcon() {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("class", "check-icon");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("fill", "none");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", "M3.5 8.5L6.5 11.5L12.5 4.5");
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", "1.75");
    path.setAttribute("stroke-linecap", "round");
    path.setAttribute("stroke-linejoin", "round");
    svg.appendChild(path);
    return svg;
  }

  /**
   * Classify a tab URL when the content script does not respond:
   * - normal `http:`/`https:` pages (excluding browser extension stores) can be
   *   reloaded to inject the content script;
   * - missing URLs (the default under zero-permission MV3, where browsers omit
   *   `tab.url`) return "unknown" so the popup stays honest while still
   *   offering a one-click reload;
   * - browser internal protocols, invalid URLs, and extension store pages are
   *   restricted.
   */
  function classifyUnavailableTab(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return "unknown";
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch (_) {
      return "restricted";
    }
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== "http:" && protocol !== "https:") {
      return "restricted";
    }
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    if (
      host === "chromewebstore.google.com" ||
      host === "addons.mozilla.org" ||
      (host === "chrome.google.com" &&
        (pathname === "/webstore" || pathname.startsWith("/webstore/"))) ||
      (host === "microsoftedge.microsoft.com" &&
        (pathname === "/addons" || pathname.startsWith("/addons/")))
    ) {
      return "restricted";
    }
    return "reload";
  }

  /**
   * Render one of the graded empty states:
   * "empty", "reload", "unknown", or "restricted".
   */
  function renderEmptyState(kind, tabId, tabUrl) {
    const list = document.getElementById("feeds");
    const empty = document.getElementById("empty");
    const emptyText = document.getElementById("empty-text");
    const emptyActions = document.getElementById("empty-actions");
    const reloadBtn = document.getElementById("reload-btn");
    const handoffHint = document.getElementById("handoff-hint");
    const copyStatus = document.getElementById("copy-status");
    const subtitle = document.getElementById("subtitle");

    clearReloadWatcher();
    list.textContent = "";
    if (handoffHint) {
      handoffHint.hidden = true;
      handoffHint.textContent = "";
    }
    if (copyStatus) {
      copyStatus.textContent = "";
    }
    empty.hidden = false;
    empty.dataset.state = kind;

    if (kind === "reload" || kind === "unknown") {
      if (kind === "unknown") {
        subtitle.textContent = t(
          "popupUnavailableSubtitle",
          undefined,
          "Could not scan page",
        );
        emptyText.textContent = t(
          "popupUnavailable",
          undefined,
          "This page couldn't be scanned. If it's a regular website opened before Papr loaded, reload it to detect feeds. Browser internal pages and extension stores cannot be scanned.",
        );
      } else {
        subtitle.textContent = t(
          "popupReloadSubtitle",
          undefined,
          "Reload needed",
        );
        emptyText.textContent = t(
          "popupReload",
          undefined,
          "This tab was opened before Papr loaded. Reload the page to detect feeds.",
        );
      }
      if (emptyActions) emptyActions.hidden = false;
      if (reloadBtn) {
        reloadBtn.hidden = false;
        reloadBtn.disabled = false;
        reloadBtn.textContent = t(
          "popupReloadButton",
          undefined,
          "Reload page",
        );
        reloadBtn.onclick = () => {
          if (
            typeof chrome === "undefined" ||
            !chrome.tabs ||
            typeof chrome.tabs.reload !== "function" ||
            typeof tabId !== "number"
          ) {
            renderEmptyState("restricted");
            return;
          }

          clearReloadWatcher();
          reloadBtn.disabled = true;
          reloadBtn.textContent = t("popupReloading", undefined, "Reloading…");

          let settled = false;
          let timeoutId = 0;

          const restoreAfterFailure = () => {
            const fallbackState = classifyUnavailableTab(tabUrl);
            if (fallbackState === "restricted") {
              renderEmptyState("restricted");
              return;
            }
            reloadBtn.disabled = false;
            reloadBtn.textContent = t(
              "popupReloadButton",
              undefined,
              "Reload page",
            );
          };

          const hasOnUpdated = Boolean(
            chrome.tabs.onUpdated &&
              typeof chrome.tabs.onUpdated.addListener === "function" &&
              typeof chrome.tabs.onUpdated.removeListener === "function",
          );

          const onUpdated = (updatedTabId, changeInfo, updatedTab) => {
            if (settled || updatedTabId !== tabId) return;
            if (changeInfo?.status !== "complete") return;
            settled = true;
            clearReloadWatcher();
            const targetTab =
              updatedTab && typeof updatedTab.id === "number"
                ? updatedTab
                : { id: tabId, url: tabUrl };
            scanTab(targetTab, RESCAN_MAX_RETRIES);
          };

          if (hasOnUpdated) {
            chrome.tabs.onUpdated.addListener(onUpdated);
          }

          timeoutId = setTimeout(() => {
            if (settled) return;
            settled = true;
            clearReloadWatcher();
            restoreAfterFailure();
          }, RELOAD_TIMEOUT_MS);

          cleanupReloadWatcher = () => {
            clearTimeout(timeoutId);
            if (hasOnUpdated) {
              try {
                chrome.tabs.onUpdated.removeListener(onUpdated);
              } catch (_) {
                /* ignore */
              }
            }
          };

          try {
            chrome.tabs.reload(tabId, {}, () => {
              if (settled) return;
              if (chrome.runtime?.lastError) {
                settled = true;
                clearReloadWatcher();
                restoreAfterFailure();
              }
            });
          } catch (_) {
            if (!settled) {
              settled = true;
              clearReloadWatcher();
              restoreAfterFailure();
            }
          }
        };
      }
      return;
    }

    if (emptyActions) emptyActions.hidden = true;
    if (reloadBtn) {
      reloadBtn.hidden = true;
      reloadBtn.onclick = null;
    }

    if (kind === "restricted") {
      subtitle.textContent = t(
        "popupRestrictedSubtitle",
        undefined,
        "Page unavailable",
      );
      emptyText.textContent = t(
        "popupRestricted",
        undefined,
        "Browser internal pages and extension stores cannot be scanned for feeds.",
      );
      return;
    }

    subtitle.textContent = t("popupNoFeeds", undefined, "No feeds found");
    emptyText.textContent = t(
      "popupEmpty",
      undefined,
      "No feeds on this page. Try a blog, a YouTube channel, or a subreddit.",
    );
  }

  /** Render the list of detected feeds. */
  function render(feeds) {
    clearReloadWatcher();
    const list = document.getElementById("feeds");
    const empty = document.getElementById("empty");
    const handoffHint = document.getElementById("handoff-hint");
    const copyStatus = document.getElementById("copy-status");
    const subtitle = document.getElementById("subtitle");
    list.textContent = "";

    if (!feeds || feeds.length === 0) {
      renderEmptyState("empty");
      return;
    }
    empty.hidden = true;
    if (handoffHint) {
      handoffHint.hidden = true;
      handoffHint.textContent = "";
    }
    if (copyStatus) {
      copyStatus.textContent = "";
    }
    subtitle.textContent =
      feeds.length === 1
        ? t("popupFeedsOne", undefined, "1 feed on this page")
        : t(
            "popupFeedsMany",
            [String(feeds.length)],
            `${feeds.length} feeds on this page`,
          );

    const subscribeLabel = t("subscribeButton", undefined, "Subscribe in Papr");
    const sentLabel = t("subscribeSent", undefined, "Sent");
    const handoffHintText = t(
      "subscribeHandoffHint",
      undefined,
      "Sent to Papr. If the desktop app didn't open, make sure Papr is installed and running, or use Copy URL.",
    );
    const copyLabel = t("copyUrlButton", undefined, "Copy URL");
    const copiedLabel = t("copyUrlCopied", undefined, "Copied");
    const copyFailedLabel = t("copyUrlFailed", undefined, "Copy failed");

    for (const feed of feeds) {
      const feedName = feed.title || feed.feedUrl;
      const li = document.createElement("li");

      const rowHead = document.createElement("div");
      rowHead.className = "row-head";

      const title = document.createElement("h2");
      title.className = "title";
      title.textContent = feedName;
      rowHead.appendChild(title);

      if (feed.kind && feed.kind !== "declared") {
        const kind = document.createElement("span");
        kind.className = "kind";
        kind.textContent = feed.kind;
        rowHead.appendChild(kind);
      }

      const url = document.createElement("p");
      url.className = "url";
      url.textContent = feed.feedUrl;
      url.title = feed.feedUrl;

      const actions = document.createElement("div");
      actions.className = "actions";

      const subBtn = document.createElement("button");
      subBtn.type = "button";
      subBtn.className = "sub";
      subBtn.textContent = subscribeLabel;
      subBtn.setAttribute("aria-label", `${subscribeLabel}: ${feedName}`);
      let sentTimer = 0;
      subBtn.addEventListener("click", () => {
        if (subBtn.getAttribute("aria-disabled") === "true") {
          return;
        }
        const link = PaprDetect.buildSubscribeLink(feed.feedUrl);
        launchProtocolUrl(link);
        if (handoffHint) {
          handoffHint.textContent = handoffHintText;
          handoffHint.hidden = false;
        }
        subBtn.textContent = "";
        subBtn.appendChild(createCheckIcon());
        const label = document.createElement("span");
        label.textContent = sentLabel;
        subBtn.appendChild(label);
        subBtn.classList.add("is-sent");
        subBtn.setAttribute("aria-disabled", "true");
        subBtn.setAttribute("aria-label", `${sentLabel}: ${feedName}`);
        clearTimeout(sentTimer);
        sentTimer = setTimeout(() => {
          subBtn.classList.remove("is-sent");
          subBtn.textContent = subscribeLabel;
          subBtn.removeAttribute("aria-disabled");
          subBtn.setAttribute("aria-label", `${subscribeLabel}: ${feedName}`);
        }, SENT_RESET_MS);
      });

      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "copy";
      copyBtn.textContent = copyLabel;
      copyBtn.setAttribute("aria-label", `${copyLabel}: ${feedName}`);
      let copyTimer = 0;
      copyBtn.addEventListener("click", () => {
        copyText(feed.feedUrl).then((ok) => {
          clearTimeout(copyTimer);
          if (!ok) {
            const failStatus = `${copyFailedLabel}: ${feedName}`;
            copyBtn.classList.remove("is-copied");
            copyBtn.classList.add("is-error");
            copyBtn.textContent = copyFailedLabel;
            copyBtn.setAttribute("aria-label", failStatus);
            if (copyStatus) {
              copyStatus.textContent = failStatus;
            }
            copyTimer = setTimeout(() => {
              copyBtn.classList.remove("is-error");
              copyBtn.textContent = copyLabel;
              copyBtn.setAttribute("aria-label", `${copyLabel}: ${feedName}`);
              if (copyStatus && copyStatus.textContent === failStatus) {
                copyStatus.textContent = "";
              }
            }, COPIED_RESET_MS);
            return;
          }
          const okStatus = `${copiedLabel}: ${feedName}`;
          copyBtn.classList.remove("is-error");
          copyBtn.textContent = copiedLabel;
          copyBtn.classList.add("is-copied");
          copyBtn.setAttribute("aria-label", okStatus);
          if (copyStatus) {
            copyStatus.textContent = okStatus;
          }
          copyTimer = setTimeout(() => {
            copyBtn.classList.remove("is-copied");
            copyBtn.textContent = copyLabel;
            copyBtn.setAttribute("aria-label", `${copyLabel}: ${feedName}`);
            if (copyStatus && copyStatus.textContent === okStatus) {
              copyStatus.textContent = "";
            }
          }, COPIED_RESET_MS);
        });
      });

      actions.appendChild(subBtn);
      actions.appendChild(copyBtn);

      li.appendChild(rowHead);
      li.appendChild(url);
      li.appendChild(actions);
      list.appendChild(li);
    }
  }

  /** Ask a tab's content script for its detected feeds, retrying briefly if needed. */
  function scanTab(tab, retriesRemaining) {
    if (!tab || typeof tab.id !== "number") {
      setupClipButton(null);
      renderEmptyState("restricted");
      return;
    }
    const remaining =
      typeof retriesRemaining === "number" && retriesRemaining > 0
        ? retriesRemaining
        : 0;
    chrome.tabs.sendMessage(tab.id, { type: "get-feeds" }, (resp) => {
      // No content script on this tab: distinguish reloadable http(s) pages
      // from restricted browser/store pages.
      if (chrome.runtime?.lastError || !resp) {
        if (remaining > 0) {
          rescanRetryTimer = setTimeout(() => {
            rescanRetryTimer = 0;
            scanTab(tab, remaining - 1);
          }, RESCAN_RETRY_DELAY_MS);
          return;
        }
        setupClipButton(tab.url);
        const state = classifyUnavailableTab(tab.url);
        renderEmptyState(state, tab.id, tab.url);
        return;
      }
      setupClipButton(resp.pageUrl || tab.url);
      render(resp.feeds);
    });
  }

  /** True when `rawUrl` is a clippable HTTP/HTTPS page URL. */
  function isClippableUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return false;
    try {
      const parsed = new URL(rawUrl);
      const protocol = parsed.protocol.toLowerCase();
      return protocol === "http:" || protocol === "https:";
    } catch (_) {
      return false;
    }
  }

  /** Show and wire the "Save page to Read Later" button for any HTTP/HTTPS tab. */
  function setupClipButton(pageUrl) {
    const clipBar = document.getElementById("clip-bar");
    const clipBtn = document.getElementById("clip-btn");
    if (!clipBar || !clipBtn) return;
    clearClipResetTimer();
    clipBtn.classList.remove("is-sent");
    clipBtn.removeAttribute("aria-disabled");
    if (!isClippableUrl(pageUrl)) {
      clipBar.hidden = true;
      clipBtn.onclick = null;
      return;
    }
    clipBar.hidden = false;
    const defaultLabel = t(
      "clipPageButton",
      undefined,
      "Save page to Read Later",
    );
    const sentLabel = t("clipPageSent", undefined, "Saved to Papr");
    clipBtn.textContent = defaultLabel;
    clipBtn.onclick = () => {
      if (clipBtn.getAttribute("aria-disabled") === "true") {
        return;
      }
      const link =
        globalThis.PaprDetect &&
        typeof globalThis.PaprDetect.buildClipLink === "function"
          ? globalThis.PaprDetect.buildClipLink(pageUrl)
          : `papr://clip?url=${encodeURIComponent(pageUrl)}`;
      launchProtocolUrl(link);
      clearClipResetTimer();
      clipBtn.setAttribute("aria-disabled", "true");
      clipBtn.classList.add("is-sent");
      clipBtn.textContent = "";
      clipBtn.appendChild(createCheckIcon());
      clipBtn.appendChild(document.createTextNode(sentLabel));
      const handoffHint = document.getElementById("handoff-hint");
      if (handoffHint) {
        handoffHint.textContent = t(
          "clipHandoffHint",
          undefined,
          "Sent to Papr Read Later. If the desktop app didn't open, make sure Papr is installed and running.",
        );
        handoffHint.hidden = false;
      }
      clipResetTimer = setTimeout(() => {
        clipResetTimer = 0;
        clipBtn.classList.remove("is-sent");
        clipBtn.textContent = defaultLabel;
        clipBtn.removeAttribute("aria-disabled");
      }, SENT_RESET_MS);
    };
  }

  /** Query the active tab's content script and render the result. */
  function init() {
    localizeDocument();
    if (
      typeof chrome === "undefined" ||
      !chrome.tabs ||
      typeof chrome.tabs.query !== "function"
    ) {
      return;
    }
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs?.[0];
      if (!tab?.id) {
        setupClipButton(null);
        renderEmptyState("restricted");
        return;
      }
      setupClipButton(tab.url);
      scanTab(tab, 0);
    });
  }

  document.addEventListener("DOMContentLoaded", init);
  window.addEventListener("unload", () => {
    clearReloadWatcher();
    clearClipResetTimer();
  });
})();
