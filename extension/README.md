# Papr — Feed Finder (browser extension)

A dependency-free Manifest V3 extension that detects RSS / Atom / JSON feeds on
the page you are viewing and subscribes to them in the **Papr** desktop app
with one click.

## What it does

- **Declared feed discovery** — scans every page for `<link rel="alternate">`
  tags with MIME type `application/rss+xml`, `application/atom+xml`,
  `application/feed+json`, or `application/json`, resolving relative URLs and
  deduplicating results.
- **Well-known source discovery** — derives feed URLs the same way the Papr
  desktop app does when a site does not declare a `<link>` tag:
  - **YouTube**: `/channel/UC...`, `/playlist?list=...`, and vanity/video pages
    (`/@handle`, `/c/...`, `/user/...`, `/watch`) resolved by extracting the
    `UC...` channel ID from page HTML, with localized fallback titles
    (`youtubeChannelTitle` / `youtubePlaylistTitle`).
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
    — shows a one-click **Reload page** action.
  - `unknown`: transient messaging/runtime failure — also offers a one-click
    **Reload page** recovery button.
  - `restricted`: browser-internal or restricted pages (`chrome://`,
    `about:`, extension stores) where content scripts cannot run.

## How "Subscribe in Papr" & "Copy URL" work

Each detected feed in the popup offers two actions:

- **Subscribe in Papr** — builds a custom-scheme deep link:

  ```
  papr://subscribe?url=<url-encoded feed URL>
  ```

  `launchProtocolUrl()` triggers the deep link via a hidden `<iframe>` (removed
  automatically after `1000ms`), so it never leaves an orphaned blank tab behind
  or navigates the popup itself. The button switches to a disabled **Sent**
  confirmation state with a checkmark icon for `2500ms` before resetting.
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
- `_locales/{en,zh_CN,ja}/messages.json` provide complete 27-key translations
  for English, Simplified Chinese, and Japanese (covering toolbar tooltips,
  popup actions, `#handoff-hint`, `copyUrlFailed`, all four graded empty
  states, and YouTube `youtubeChannelTitle` / `youtubePlaylistTitle` labels).
- `popup.js` localizes static `[data-i18n]` elements and dynamic strings via
  `chrome.i18n.getMessage` with English fallbacks.
- `src/background.js` formats localized toolbar tooltips using `badgeTitleOne`,
  `badgeTitleMany`, and `badgeTitleNone`.

## Architecture, SPA detection & zero permissions

The extension requests **no permissions** (`permissions` and `host_permissions`
are both absent/empty in `manifest.json`). Feed detection runs in a declared
content script (`src/detect.js` + `src/content.js`, injected at `document_idle`
on `http://*/*` and `https://*/*`), and `browser_specific_settings.gecko` sets
the Firefox add-on ID (`papr-feed-finder@papr.app`) with
`strict_min_version: "121.0"`. Because the extension never reads `tab.url` or
`tab.title` (only `tab.id`), browsers show no install-time permission warning.

- **Memoized detection & SPA invalidation (`src/content.js`)**: results are
  cached per `location.href` (reading `document.documentElement.outerHTML` only
  on YouTube hosts). The cache is invalidated and re-reported (`300ms` debounce)
  on `document.head` mutations (`MutationObserver`), `popstate`, `hashchange`,
  `yt-navigate-finish`, and Navigation API `navigatesuccess` /
  `currententrychange` events. In browsers without the Navigation API (such as
  Firefox `< 147`), a `1000ms` URL poll runs while the tab is visible. On
  non-bfcache `pagehide`, all observers, listeners, and timers are cleaned up.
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
  P->>D: Hidden iframe triggers papr://subscribe?url=... (removed after 1000ms)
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
  popup.html / popup.js    Toolbar popup UI (light/dark theme, hidden-iframe handoff, Copy URL, i18n)
  _locales/
    en/messages.json       English UI strings (27 keys)
    zh_CN/messages.json    Simplified Chinese UI strings (27 keys)
    ja/messages.json       Japanese UI strings (27 keys)
  src/
    detect.js              Pure feed-detection logic (classic script + CommonJS dual-mode)
    content.js             DOM scanning, per-URL cache, SPA invalidation & pagehide cleanup
    background.js          Service worker — badge rendering, unconditional loading reset & i18n tooltips
  test/
    detect.test.ts         Node unit tests for src/detect.js
    extension.test.ts      jsdom integration tests for manifest, locales, background, content & popup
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
  `createRequire`, covering declared feed parsing and YouTube/Reddit/Mastodon
  discovery rules.
- `extension/test/extension.test.ts` — `@vitest-environment jsdom` integration
  tests covering the `manifest.json` zero-permission and `default_locale`
  guardrails, `_locales/{en,zh_CN,ja}` 27-key parity, `background.js` badge
  reset and localized tooltips, `content.js` SPA invalidation and Mastodon
  signal forwarding, and `popup.js` hidden-iframe handoff, `#handoff-hint`
  guidance, `2500ms` button reset, `Copy URL` fallback & `.is-error` /
  `copyUrlFailed` feedback, all four graded empty states (`empty`, `reload`,
  `unknown`, `restricted`), and i18n rendering.

```sh
pnpm test                             # run the full repository test suite
pnpm exec vitest run extension/test/  # run only the extension tests
```
