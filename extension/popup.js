/**
 * Papr popup.
 *
 * Asks the active tab's content script for its detected feeds, renders them,
 * and wires each "Subscribe in Papr" button to launch a `papr://subscribe?url=…`
 * deep link via a hidden iframe (never leaving an orphaned browser tab behind)
 * alongside a "Copy URL" fallback button.
 */
"use strict";

const SENT_RESET_MS = 2500;
const COPIED_RESET_MS = 1500;
const HANDOFF_CLEANUP_MS = 1000;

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

/** Apply localized strings to static elements marked with `data-i18n`. */
function localizeDocument() {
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

/** Render the list of detected feeds. */
function render(feeds) {
  const list = document.getElementById("feeds");
  const empty = document.getElementById("empty");
  const subtitle = document.getElementById("subtitle");
  list.textContent = "";

  if (!feeds || feeds.length === 0) {
    empty.hidden = false;
    subtitle.textContent = t("popupNoFeeds", undefined, "No feeds found");
    return;
  }
  empty.hidden = true;
  subtitle.textContent =
    feeds.length === 1
      ? t("popupFeedsOne", undefined, "1 feed on this page")
      : t(
          "popupFeedsMany",
          [String(feeds.length)],
          feeds.length + " feeds on this page",
        );

  const subscribeLabel = t("subscribeButton", undefined, "Subscribe in Papr");
  const sentLabel = t("subscribeSent", undefined, "Sent");
  const copyLabel = t("copyUrlButton", undefined, "Copy URL");
  const copiedLabel = t("copyUrlCopied", undefined, "Copied");

  for (const feed of feeds) {
    const li = document.createElement("li");

    const rowHead = document.createElement("div");
    rowHead.className = "row-head";

    const title = document.createElement("h2");
    title.className = "title";
    title.textContent = feed.title || feed.feedUrl;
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
    let sentTimer = 0;
    subBtn.addEventListener("click", () => {
      const link = PaprDetect.buildSubscribeLink(feed.feedUrl);
      launchProtocolUrl(link);
      subBtn.textContent = "";
      subBtn.appendChild(createCheckIcon());
      const label = document.createElement("span");
      label.textContent = sentLabel;
      subBtn.appendChild(label);
      subBtn.classList.add("is-sent");
      subBtn.disabled = true;
      clearTimeout(sentTimer);
      sentTimer = setTimeout(() => {
        subBtn.classList.remove("is-sent");
        subBtn.textContent = subscribeLabel;
        subBtn.disabled = false;
      }, SENT_RESET_MS);
    });

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "copy";
    copyBtn.textContent = copyLabel;
    let copyTimer = 0;
    copyBtn.addEventListener("click", () => {
      copyText(feed.feedUrl).then((ok) => {
        if (!ok) return;
        copyBtn.textContent = copiedLabel;
        copyBtn.classList.add("is-copied");
        clearTimeout(copyTimer);
        copyTimer = setTimeout(() => {
          copyBtn.classList.remove("is-copied");
          copyBtn.textContent = copyLabel;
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
    const tab = tabs && tabs[0];
    if (!tab || !tab.id) {
      render([]);
      return;
    }
    chrome.tabs.sendMessage(tab.id, { type: "get-feeds" }, (resp) => {
      // No content script on this tab (chrome:// pages, etc.).
      if (chrome.runtime.lastError || !resp) {
        render([]);
        return;
      }
      render(resp.feeds);
    });
  });
}

document.addEventListener("DOMContentLoaded", init);
