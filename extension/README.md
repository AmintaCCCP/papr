# Papr — Feed Finder (browser extension)

A dependency-free Manifest V3 extension that detects RSS / Atom / JSON feeds on
the page you are viewing, subscribes to them in the **Papr** desktop app with
one click, and clips any HTTP/HTTPS page directly to Read Later via
`papr://clip`.

## What it does

- **Declared feed discovery** — scans every page for `<link rel="alternate">`
  tags with MIME type `application/rss+xml`, `application/atom+xml`,
  `application/feed+json`, or `application/json` (stripping semicolon MIME
  parameters such as `; charset=utf-8` before matching), resolving relative URLs
  and deduplicating results.
- **Well-known source discovery** — derives feed URLs the same way the Papr
  desktop app does when a site does not declare a `<link>` tag:
  - **YouTube**: `/channel/UC...`, `/playlist?list=...`, and vanity/video pages
    (`/@handle`, `/c/...`, `/user/...`, `/watch`) resolved by prioritizing live
    DOM metadata and visible channel links to extract the `UC...` channel ID,
    falling back to page HTML parsing only on cold loads when live DOM yields no
    result, with localized fallback titles (`youtubeChannelTitle` /
    `youtubePlaylistTitle`).
  - **Reddit**: `/r/<subreddit>` and its `hot`, `new`, `top`, and `rising`
    listings (`/.rss`).
  - **Mastodon**: single-segment `/@handle` profiles, gated on verified
    Mastodon / ActivityPub signals (`<meta name="generator" content="Mastodon ...">`,
    `rel="me"` links, or `<link rel="alternate">` with
    `application/activity+json` / ActivityStreams JSON-LD) to avoid false
    positives on Medium, Substack, Threads, or similar `@handle` sites.
- **Per-tab toolbar badge** — paints the detected feed count on the toolbar
  icon (Editorial Quiet palette: `#A94A2B` background, `#FFFEFA` text) with
  localized hover tooltips.
- **Adaptive, localized popup & graded empty states** — supports light and dark
  themes (`prefers-color-scheme: dark`), displays a source badge (`feed.kind`,
  e.g. `youtube`, `reddit`, `mastodon`) for non-declared feeds, renders
  localized UI strings in English, Simplified Chinese, and Japanese, and
  distinguishes four graded empty states when no feeds are listed:
  - `empty`: page scanned cleanly with no feeds found.
  - `reload`: content script not yet attached (e.g. tab opened before install)
    — shows a one-click **Reload page** action that calls `chrome.tabs.reload`,
    listens on `chrome.tabs.onUpdated` for `status === "complete"` (`8000ms`
    timeout), and automatically invokes `scanTab` with up to `4` rescan retries
    spaced `250ms` apart (restoring the button or switching to `restricted` on
    timeout/failure, and cleaning up listeners and timers on popup `unload`).
  - `unknown`: transient messaging/runtime failure — also offers the same
    one-click **Reload page** auto-rescan recovery flow.
  - `restricted`: browser-internal or restricted pages (`chrome://`,
    `about:`, extension stores) where content scripts cannot run.
- **One-click Web Clipper (`papr://clip`)** — renders a `#clip-bar` / `#clip-btn`
  action at the top of the popup on any HTTP/HTTPS page via `setupClipButton()`,
  building a `papr://clip?url=...` deep link with `PaprDetect.buildClipLink()`
  to save the current page straight to Papr's Read Later queue.
- **Popup accessibility (PR #269)** — wraps popup content in a `<main>`
  landmark, exposes `#subtitle`, `#handoff-hint`, and a visually hidden
  `.sr-only` `#copy-status` (`role="status"`, `aria-live="polite"`,
  `aria-atomic="true"`) live region so screen readers announce scan results,
  reload progress, clipboard status, and handoff guidance cleanly; assigns
  per-feed `aria-label` attributes to action buttons and uses
  `aria-disabled="true"` (instead of native `disabled`) during the sent cooldown
  so keyboard focus is preserved.

## How "Save page to Read Later", "Subscribe in Papr" & "Copy URL" work

- **Save page to Read Later (`#clip-bar` / `#clip-btn`)** — on any HTTP/HTTPS
  tab, `popup.js` resolves the target URL by preferring the content script's
  reported `resp.pageUrl` and falling back to `tab.url`
  (`setupClipButton(resp.pageUrl || tab.url)`), wiring `#clip-btn` to build a
  deep link via `PaprDetect.buildClipLink(pageUrl)`:

  ```
  papr://clip?url=<url-encoded page URL>
  ```

  Clicking the button triggers `launchProtocolUrl()` via the same hidden
  `<iframe>` handoff, switches the button to an `aria-disabled="true"` **Saved
  to Papr** (`clipPageSent`) confirmation state with a checkmark icon for
  `2500ms`, and reveals `#handoff-hint` with the localized `clipHandoffHint`
  guidance message.

Each detected feed in the popup also offers two actions:

- **Subscribe in Papr** — builds a custom-scheme deep link:

  ```
  papr://subscribe?url=<url-encoded feed URL>
  ```

  `launchProtocolUrl()` triggers the deep link via a hidden `<iframe>` (removed
  automatically after `1000ms`), so it never leaves an orphaned blank tab behind
  or navigates the popup itself. The button switches to an
  `aria-disabled="true"` **Sent** confirmation state with a checkmark icon for
  `2500ms` before resetting.
  The Papr desktop app registers `papr://`; opening the link focuses Papr and
  prefills its **Add feed** dialog (Papr must be installed and launched at least
  once for the OS to register the scheme). After triggering a handoff, the
  popup reveals a `#handoff-hint` guidance banner explaining how to handle the
  OS protocol prompt or fall back to copying the URL.

- **Copy URL** — fallback when the desktop handler is unavailable or you want
  the raw feed URL. `copyText()` uses `navigator.clipboard.writeText()` first
  and falls back to a read-only offscreen `<textarea>` with
  `document.execCommand("copy")`, showing a **Copied** confirmation state for
  `1500ms`. If both clipboard paths fail, the button surfaces localized error
  feedback (`.is-error` class and `copyUrlFailed` message) instead of failing
  silently.

## Internationalization (i18n)

- `manifest.json` sets `"default_locale": "en"` and uses MV3 message
  placeholders (`__MSG_extName__`, `__MSG_extDescription__`,
  `__MSG_actionDefaultTitle__`).
- `_locales/{en,zh_CN,ja}/messages.json` provide complete **30-key**
  translations for English, Simplified Chinese, and Japanese (covering toolbar
  tooltips, popup actions, `clipPageButton` / `clipPageSent` /
  `clipHandoffHint` web clipper labels, `#handoff-hint`, `copyUrlFailed`, all
  four graded empty states, and YouTube `youtubeChannelTitle` /
  `youtubePlaylistTitle` labels).
- `popup.js` runs `localizeDocument()` to localize static `[data-i18n]` elements
  and dynamic strings via `chrome.i18n.getMessage` with English fallbacks, and
  synchronizes `document.documentElement.lang` via `resolveUiLanguage()` and
  `normalizeBcp47Lang()` (normalizing MV3 tags such as `zh_CN` to BCP 47
  `zh-CN`).
- `src/background.js` formats localized toolbar tooltips using `badgeTitleOne`,
  `badgeTitleMany`, and `badgeTitleNone`.

## Architecture, SPA detection & zero permissions

The extension requests **no permissions** (`permissions` and `host_permissions`
are both absent/empty in `manifest.json`). Feed detection runs in a declared
content script (`src/detect.js` + `src/content.js`, injected at `document_idle`
on `http://*/*` and `https://*/*`), and `browser_specific_settings.gecko` sets
the Firefox add-on ID (`papr-feed-finder@papr.app`) with
`strict_min_version: "121.0"`. Because `manifest.json` declares zero
permissions, browsers show no install-time permission warning; `popup.js`
prefers the content script's `resp.pageUrl` and falls back to `tab.url`
(`setupClipButton(resp.pageUrl || tab.url)`) solely to construct the local
`papr://clip?url=...` handoff link (falling back cleanly with `#clip-bar` hidden
when neither URL is an HTTP/HTTPS address). All extension scripts use
modern ES2020 syntax (PR #277) while keeping `src/detect.js` a classic browser /
CommonJS dual-mode script with no ES module `import`/`export`.

- **Memoized detection & SPA invalidation (`src/content.js`)**: results are
  cached per `location.href`. On YouTube hosts, `detect()` calls
  `readLiveYoutubeChannelId()` first — inspecting `meta[itemprop="channelId"]`,
  `link[rel="canonical"]`, `link[itemprop="url"]`, and visible (non-`[hidden]`)
  channel links — and tracks `hasSpaNavigated` so it falls back to
  `document.documentElement.outerHTML` **only** on cold loads
  (`!hasSpaNavigated`) when live DOM yields no channel ID (preventing stale SSR
  scripts from a landing page from leaking after SPA navigation). The cache is
  invalidated and re-reported (`300ms` debounce) on `document.head` mutations
  (`MutationObserver`), `popstate`, `hashchange`, `yt-navigate-finish`, and
  Navigation API `navigatesuccess` / `currententrychange` events. In browsers
  without the Navigation API (such as Firefox `< 147`), a `1000ms` URL poll runs
  while the tab is visible. On non-bfcache `pagehide`, all observers, listeners,
  and timers are cleaned up.
- **Zero-permission badge reset (`src/background.js`)**: because zero-permission
  MV3 extensions do not receive `changeInfo.url` in `chrome.tabs.onUpdated`, the
  service worker unconditionally clears the badge (`setBadge(tabId, 0)`) on
  `changeInfo.status === "loading"`; the new page's content script then reports
  its feed count.

```mermaid
sequenceDiagram
  participant C as content.js (Content Script)
  participant B as background.js (Service Worker)
  participant P as popup.js (Toolbar Popup)
  participant D as Papr Desktop (papr://)

  C->>B: chrome.runtime.sendMessage({ type: "feeds-detected", count })
  B-->>B: setBadge(tabId, count) paints count & localized tooltip
  Note over B: tabs.onUpdated(status="loading") unconditionally calls setBadge(tabId, 0)
  P->>C: chrome.tabs.sendMessage(tabId, { type: "get-feeds" })
  C-->>P: { feeds, pageUrl }
  P->>D: Hidden iframe triggers papr://subscribe?url=... or papr://clip?url=... (removed after 1000ms)
```

## Install for development (load unpacked)

### Chrome / Edge / Brave

1. Open `chrome://extensions`.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select this `extension/` directory.
4. The Papr icon appears in the toolbar. Visit a blog or a YouTube channel and
   click it.

### Firefox

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…**.
3. Select the `extension/manifest.json` file.
4. The add-on stays loaded until Firefox is restarted.

## Project layout

```
extension/
  manifest.json            MV3 manifest (Chrome + Firefox, zero permissions, default_locale: en)
  package.json             Marks plain .js scripts as CommonJS for Node/Vitest (ignored by browsers)
  popup.html / popup.js    Toolbar popup UI (light/dark theme, reload auto-rescan, hidden-iframe handoff, Copy URL, a11y & BCP 47 i18n)
  _locales/
    en/messages.json       English UI strings (30 keys)
    zh_CN/messages.json    Simplified Chinese UI strings (30 keys)
    ja/messages.json       Japanese UI strings (30 keys)
  src/
    detect.js              Pure feed-detection logic (MIME parameter stripping, live YouTube ID priority, classic + CommonJS dual-mode)
    content.js             DOM scanning, live YouTube channel lookup, cold-load-only outerHTML fallback, per-URL cache & SPA invalidation
    background.js          Service worker — badge rendering, unconditional loading reset & i18n tooltips
  test/
    detect.test.ts         Node unit tests for src/detect.js (incl. MIME parameter stripping & live YouTube ID precedence)
    extension.test.ts      jsdom integration tests for manifest, locales, background, content SPA & popup reload/a11y
  icons/                   Toolbar icons (16 / 48 / 128 px)
```

## Tests

`src/detect.js` is a pure, environment-agnostic classic script (no
`import`/`export`, no DOM access) that exposes its API both as `module.exports`
(for Node/Vitest via `extension/package.json`'s `"type": "commonjs"`) and as
`globalThis.PaprDetect` (for the browser).

Extension tests live under `extension/test/` and are included in the root
Vitest configuration (`vitest.config.ts`, pattern `extension/test/**/*.test.{js,ts}`):

- `extension/test/detect.test.ts` — Node unit tests loading `src/detect.js` via
  `createRequire`, covering declared feed parsing (including MIME parameter
  stripping such as `application/rss+xml; charset=utf-8`), live
  `signals.youtubeChannelId` precedence over `pageHtml`, and
  YouTube/Reddit/Mastodon discovery rules.
- `extension/test/extension.test.ts` — `@vitest-environment jsdom` integration
  tests covering the `manifest.json` zero-permission and `default_locale`
  guardrails, `_locales/{en,zh_CN,ja}` 30-key parity (including `clipHandoffHint`), `background.js` badge
  reset and localized tooltips, `content.js` live YouTube DOM channel ID
  extraction, SPA no-`outerHTML` fallback, SPA invalidation, and Mastodon signal
  forwarding, and `popup.js` hidden-iframe handoff (`papr://subscribe` and
  `papr://clip`), `#clip-bar` / `#clip-btn` web clipper visibility and cooldown,
  `#handoff-hint` guidance, `2500ms` `aria-disabled="true"` button reset,
  `Copy URL` fallback & `.is-error` / `copyUrlFailed` feedback, all four graded
  empty states (`empty`, `reload`, `unknown`, `restricted`), reload-and-rescan
  recovery (`8000ms` timeout, `4` retries at `250ms`, `unload` cleanup), `<main>`
  landmark, per-feed `aria-label`, `.sr-only` `#copy-status` and `#subtitle`
  live-region accessibility attributes, and BCP 47 `<html lang>` synchronization.

```sh
pnpm test                             # run the full repository test suite
pnpm exec vitest run extension/test/  # run only the extension tests
```
