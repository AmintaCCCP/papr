/**
 * Papr content script.
 *
 * Runs in every page. It reads the `<link rel="alternate">` tags off the DOM,
 * hands them (plus the page URL and HTML) to the pure `PaprDetect` module,
 * and reports the result to the background service worker so it can paint the
 * toolbar badge. It also answers `get-feeds` requests from the popup.
 *
 * `detect.js` is listed before this file in the manifest's `content_scripts`,
 * so `globalThis.PaprDetect` is already defined here.
 */
(() => {
  "use strict";

  /** Snapshot the page's `<link>` tags as plain descriptors. */
  function readLinks() {
    const out = [];
    const nodes = document.querySelectorAll('link[rel~="alternate"]');
    for (const el of nodes) {
      out.push({
        rel: el.getAttribute("rel") || "",
        type: el.getAttribute("type") || "",
        href: el.getAttribute("href") || "",
        title: el.getAttribute("title") || "",
      });
    }
    return out;
  }

  /** Read the `<meta name="generator">` content, if present. */
  function readGenerator() {
    const meta = document.querySelector('meta[name="generator"]');
    return meta ? meta.getAttribute("content") || "" : "";
  }

  /** True if the document contains a `rel="me"` link or anchor. */
  function hasRelMeLink() {
    return document.querySelector('link[rel~="me"], a[rel~="me"]') !== null;
  }

  // Memoized last detection — `detect()` is called by both `report()` and the
  // popup's `get-feeds` request; cleared on <head> mutations and SPA route
  // changes (and whenever `location.href` changes) so stale feeds are never
  // served.
  let cached = null;
  let cachedHref = "";

  /** Run detection against the current document (memoized per URL). */
  function detect() {
    const currentHref = location.href;
    if (cached && cachedHref === currentHref) return cached;
    // `pageHtml` is consulted on YouTube hosts — resolving vanity URLs
    // (`@handle`, `/c/`, `/user/`) and `/watch` pages to a channel id.
    // Serializing `outerHTML` on other sites is unnecessary overhead.
    const isYoutube = PaprDetect.isYoutubeHost(location.hostname);
    cachedHref = currentHref;
    cached = PaprDetect.detectFeeds({
      pageUrl: currentHref,
      links: readLinks(),
      pageHtml:
        isYoutube && document.documentElement
          ? document.documentElement.outerHTML
          : "",
      generator: readGenerator(),
      hasRelMe: hasRelMeLink(),
    });
    return cached;
  }

  /** Tell the background worker how many feeds this page has. */
  function report() {
    try {
      chrome.runtime.sendMessage({
        type: "feeds-detected",
        count: detect().length,
      });
    } catch (_) {
      /* the service worker may be asleep — harmless */
    }
  }

  // The popup asks the active tab for its feeds on open. The response is
  // synchronous, so the listener does not return `true`.
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === "get-feeds") {
      sendResponse({ feeds: detect(), pageUrl: location.href });
    }
  });

  // Debounce: a busy page (analytics, lazy CSS, an SPA router) can mutate
  // its <head> or trigger navigation events in rapid bursts. Coalesce a burst
  // into a single trailing report.
  let timer = 0;
  function invalidateAndReport() {
    cached = null;
    cachedHref = "";
    clearTimeout(timer);
    timer = setTimeout(report, 300);
  }

  // Report once now, and again on <head> mutations or SPA route changes.
  report();

  let observer = null;
  if (document.head) {
    observer = new MutationObserver(invalidateAndReport);
    observer.observe(document.head, { childList: true, subtree: true });
  }

  window.addEventListener("popstate", invalidateAndReport);
  window.addEventListener("hashchange", invalidateAndReport);
  window.addEventListener("yt-navigate-finish", invalidateAndReport);

  const nav =
    typeof window !== "undefined" &&
    window.navigation &&
    typeof window.navigation.addEventListener === "function"
      ? window.navigation
      : null;
  if (nav) {
    nav.addEventListener("navigatesuccess", invalidateAndReport);
    nav.addEventListener("currententrychange", invalidateAndReport);
  }

  // Firefox before the Navigation API (< 147) fires no event for
  // history.pushState/replaceState. Poll the URL at a low frequency while the
  // tab is visible so pushState-only SPAs still invalidate the cached badge.
  let hrefWatch = 0;
  let watchedHref = location.href;
  if (!nav) {
    hrefWatch = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      if (location.href === watchedHref) return;
      watchedHref = location.href;
      invalidateAndReport();
    }, 1000);
  }

  // Clean up observers, listeners, and timers when the page is torn down.
  window.addEventListener("pagehide", (event) => {
    // A persisted page is entering the back/forward cache, not going away —
    // keep its listeners and interval alive for the restore.
    if (event.persisted) return;
    if (observer) observer.disconnect();
    window.removeEventListener("popstate", invalidateAndReport);
    window.removeEventListener("hashchange", invalidateAndReport);
    window.removeEventListener("yt-navigate-finish", invalidateAndReport);
    if (nav) {
      nav.removeEventListener("navigatesuccess", invalidateAndReport);
      nav.removeEventListener("currententrychange", invalidateAndReport);
    }
    window.clearInterval(hrefWatch);
    clearTimeout(timer);
  });
})();
