/**
 * Papr background service worker (Manifest V3).
 *
 * Its only job is the toolbar badge: when a content script reports that the
 * current page has feeds, it shows the feed count on the action icon for that
 * tab. The badge is per-tab, so switching tabs shows the right state.
 */
"use strict";

/** Editorial Quiet terracotta clay (`oklch(0.53 0.13 38)` in sRGB). */
const BADGE_BG = "#A94A2B";
const BADGE_FG = "#FFFEFA";

/** Read a localized MV3 message with a safe English fallback. */
function msg(key, substitutions, fallback) {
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

/** Paint (or clear) the badge for one tab. */
function setBadge(tabId, count) {
  const text = count > 0 ? String(count) : "";
  chrome.action.setBadgeText({ tabId: tabId, text: text });
  if (count > 0) {
    chrome.action.setBadgeBackgroundColor({ tabId: tabId, color: BADGE_BG });
    if (typeof chrome.action.setBadgeTextColor === "function") {
      chrome.action.setBadgeTextColor({ tabId: tabId, color: BADGE_FG });
    }
    const title =
      count === 1
        ? msg("badgeTitleOne", undefined, "1 feed found — open Papr")
        : msg(
            "badgeTitleMany",
            [String(count)],
            count + " feeds found — open Papr",
          );
    chrome.action.setTitle({ tabId: tabId, title: title });
  } else {
    chrome.action.setTitle({
      tabId: tabId,
      title: msg("badgeTitleNone", undefined, "Papr — no feeds on this page"),
    });
  }
}

// Content scripts report their feed count here.
chrome.runtime.onMessage.addListener((message, sender) => {
  if (message && message.type === "feeds-detected" && sender.tab) {
    setBadge(sender.tab.id, message.count || 0);
  }
});

// Clear the badge unconditionally whenever a tab starts loading a new
// document — the new page's content script will re-report if it has feeds.
// Do not gate on `changeInfo.url`: with zero declared permissions in MV3,
// browsers omit `changeInfo.url`.
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo && changeInfo.status === "loading") {
    setBadge(tabId, 0);
  }
});
