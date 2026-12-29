<div align="right">

[简体中文](README.md) · **English**

</div>

<div align="center">

<img src="docs/logo.svg" alt="Papr" width="88" height="88" />

# Papr

**A quiet, fast, local-first AI space for reading, listening, and learning.**

Bring your articles, podcasts, videos, research papers, and daily briefings into one calm local library — no account required, your data stays on your device, and you spend less time sorting and more time reading what matters.

<p>
  <a href="https://github.com/AmintaCCCP/papr/releases"><strong>Download</strong></a> ·
  <a href="#core-experience">Core Experience</a> ·
  <a href="#fork-vs-upstream">Fork vs Upstream</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#documentation--guides">Guides</a>
</p>

<p>
  <img src="https://img.shields.io/badge/Data_Storage-100%25_Local-2ea44f?style=flat-square&logo=sqlite&logoColor=white" alt="100% Local Data" />
  <img src="https://img.shields.io/badge/Platform-macOS_%7C_Windows_%7C_Linux-6e40c9?style=flat-square&logo=rust&logoColor=white" alt="All Platforms" />
  <img src="https://img.shields.io/badge/AI-Multi--Model_%2B_Ollama_%2B_MCP-0969da?style=flat-square&logo=openai&logoColor=white" alt="Multi-Model AI & MCP" />
  <a href="https://linux.do"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg?style=flat-square&logo=data:image/svg+xml;base64,DQo8c3ZnIHhtbG5zPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyIgd2lkdGg9IjEwMCIgaGVpZ2h0PSIxMDAiPjxwYXRoIGQ9Ik00Ni44Mi0uMDU1aDYuMjVxMjMuOTY5IDIuMDYyIDM4IDIxLjQyNmM1LjI1OCA3LjY3NiA4LjIxNSAxNi4xNTYgOC44NzUgMjUuNDV2Ni4yNXEtMi4wNjQgMjMuOTY4LTIxLjQzIDM4LTExLjUxMiA3Ljg4NS0yNS40NDUgOC44NzRoLTYuMjVxLTIzLjk3LTIuMDY0LTM4LjAwNC0yMS40M1EuOTcxIDY3LjA1Ni0uMDU0IDUzLjE4di02LjQ3M0MxLjM2MiAzMC43ODEgOC41MDMgMTguMTQ4IDIxLjM3IDguODE3IDI5LjA0NyAzLjU2MiAzNy41MjcuNjA0IDQ2LjgyMS0uMDU2IiBzdHlsZT0ic3Ryb2tlOm5vbmU7ZmlsbC1ydWxlOmV2ZW5vZGQ7ZmlsbDojZWNlY2VjO2ZpbGwtb3BhY2l0eToxIi8+PHBhdGggZD0iTTQ3LjI2NiAyLjk1N3EyMi41My0uNjUgMzcuNzc3IDE1LjczOGE0OS43IDQ5LjcgMCAwIDEgNi44NjcgMTAuMTU3cS00MS45NjQuMjIyLTgzLjkzIDAgOS43NS0xOC42MTYgMzAuMDI0LTI0LjM4N2E2MSA2MSAwIDAgMSA5LjI2Mi0xLjUwOCIgc3R5bGU9InN0cm9rZTpub25lO2ZmlsbC1ydWxlOmV2ZW5vZGQ7ZmlsbDojMTkxOTE5O2ZpbGwtb3BhY2l0eToxIi8+PHBhdGggZD0iTTcuOTggNzAuOTI2YzI3Ljk3Ny0uMDM1IDU1Ljk1NCAwIDgzLjkzLjExM1E4My40MjYgODcuNDczIDY2LjEzIDk0LjA4NnEtMTguODEgNi41NDQtMzYuODMyLTEuODk4LTE0LjIwMy03LjA5LTIxLjMxNy0yMS4yNjIiBzdHlsZT0ic3Ryb2tlOm5vbmU7ZmlsbC1ydWxlOmV2ZW5vZGQ7ZmlsbDojZjlhZjAwO2ZpbGwtb3BhY2l0eToxIi8+PC9zdmc+" alt="LINUX DO" /></a>
</p>

<br />

<img src="assets/screenshot/reader-bilingual.webp" alt="Papr three-pane reader: bilingual view, theme highlights, Topics, and AI Triage" width="880" />

</div>

<br />

> [!NOTE]
> **Fork Notice**: This repository is a personal fork of [Papr](https://github.com/l0ng-ai/papr), built on upstream v0.16.1 as a self-hosted, independent alternative to premium features of paid readers such as Folo. You are welcome to use, fork, and adapt it for your own workflow. **This fork is maintained for personal use only — external issues and pull requests are not accepted.** For general bugs or feature suggestions, please head to the upstream repository [l0ng-ai/papr](https://github.com/l0ng-ai/papr).

---

## Why Papr

There has never been more to read — and fewer calm places to read it. We are genuinely grateful to upstream [l0ng-ai/papr](https://github.com/l0ng-ai/papr) (MIT, v0.16.1) for building such a clean, fast, local-first native foundation. Building on that great groundwork after upstream stopped updating at v0.16.1, this fork continues evolving the same philosophy — growing a nimble RSS reader into a complete daily space for reading, listening, and capturing knowledge:

- **Your library stays yours** — Every feed, article, highlight, and note lives in a local SQLite database on your machine. No account, no mandatory cloud, and smooth offline reading.
- **Seamless across your devices** — A native desktop app, a QR-paired mobile PWA over LAN, a zero-permission browser extension, and AI companions all share the exact same local library.
- **AI that helps without taking over** — Use AI for deduplication, triage, daily briefings, bilingual reading, and podcast transcription, while keeping every decision transparent and reversible.

| Surface | What it does for you |
| --- | --- |
| **Desktop Reader** | Fast, native experience on macOS, Windows, and Linux with offline image caching, background full-text prefetch, and offline podcast downloads. |
| **Mobile Web + PWA** | Scan a QR code from your phone to read, highlight, study podcasts with synced playback progress, and catch up on AI briefings straight from your desktop library. |
| **Browser Extension** | Zero-permission feed detector for RSS/Atom/JSON, YouTube, Reddit, and Mastodon with one-click subscribe and one-click web clipping (`papr://clip`) into Papr. |
| **AI Clients & CLI** | Built-in MCP server and token-efficient `papr` CLI so Claude, Cursor, Codex, and other AI tools can search and read your feeds on demand. |

**Gratefully inherited from upstream (v0.16.1 baseline), out of the box**: feeds & flat folders (OPML), basic Smart Views, auto-tagging, full-text extraction, inline AI summary / ask-the-article / digest, an audio player, FreshRSS / Miniflux / Google Reader sync, link-based dedup, a browser extension, and the agent-facing `papr-cli`. On top of that solid foundation, this fork adds substantial day-to-day upgrades (including **multi-level nested folders & multi-level OPML import/export**, a composable Smart Views Query DSL, Article AI Info Cards, and strictly redacted diagnostics export) — see [Core Experience](#core-experience) and [Fork vs Upstream](#fork-vs-upstream) below.

---

## Core Experience

### 1. Reading, Curated Themes, E-Ink & Reflective LCD Modes

Great writing deserves a calm, comfortable page. Papr polishes typography, themes, and full-text extraction down to the finest detail:

- **8 Built-in Visual Themes with Interactive Preview** — Alongside the 3 classic base themes (*Paper*, *Frost*, *Contrast*), explore **5 curated multi-dimensional theme presets** — **Ink Workbench**, **Frosted Bento**, **Broadsheet Print**, **Botanical Study**, and **Obsidian Nocturne** — each supporting light/dark modes with a live visual preview panel in Settings.
- **Optional E-Ink & Reflective LCD Reading Modes** — Overlay a **300 PPI Carta paper micro-texture & optical layer** without changing your main theme, complete with **3 ambient lighting presets** (*Window*, *Sunlight*, *Desk Lamp*), **frontlight brightness and cool-to-warm color temperature sliders**, and hardened **matte monochrome images**; from the same control popover, switch to the mutually exclusive **Reflective LCD mode** with **3 panel presets** (`olive-stn`, `silver-fstn`, and `el-backlit`).
- **Typography Presets, Inline Footnote Previews, Safe SVG/Math, Lightbox Filmstrip & Resilient Bilingual Reading** — Switch between curated typography presets or tune font size, line height, reading width, and local system fonts live; preview footnotes inline via **hover popovers** and track **real-time remaining reading time**; safely render **inline SVG vector graphics and MathJax/KaTeX SVG math formulas** (with ID namespace isolation) on both desktop and mobile; switch seamlessly between *Original*, *Bilingual*, and *Translation* powered by a **4-endpoint keyless auto-failover chain with per-endpoint cooldown circuit breakers** (dual Google mirrors, Bing/Edge, DeepL, plus LLM providers such as DeepSeek), complete with syntax highlighting, an article outline (TOC), a reading progress bar, and a **keyboard-accessible lightbox viewer with thumbnail filmstrip and fullscreen toggle**.
- **Desktop Close-to-Tray, Sidebar Filtering & Quick Actions** — Keep background refreshes alive with **close-to-tray minimization**, filter subscriptions live and **collapse/expand all folders** in the sidebar, skim faster using **minimal article list scanning with scroll/hover auto-mark-read**, and copy any subscription's **Feed URL in one click** from the sidebar.
- **Custom Keyboard Shortcuts (WCAG 2.1.4) & Live Custom CSS** — Remap or individually disable 24 desktop actions with live key recording, cross-action conflict detection, and **WCAG 2.1.4 3-tier character-key modes** (`single` / `alt` / `off`); author or import `.css` stylesheets (up to `256 KiB`) with `?safeCss=1` safe recovery mode.
- **Per-Feed Gallery View & Local Reading Analytics (with Feed Signal-to-Noise Rankings)** — Toggle **Gallery View** per feed for visual, design, and photography sources (with `view_mode` synced across devices); review reading duration, articles read, streaks, and top feeds in the 100% local **Reading Analytics** dialog, plus dual **Feed Signal-to-Noise rankings** (*High-Value Reads* & *High-Noise, Low-Read* cleanup candidates) with **one-click Pause, Slow to Daily, or Unsubscribe noise-reduction controls** and one-click history reset.
- **Upgraded Full-Text Extraction & 8 Built-in Site Denoising Rules** — Enhanced native extraction ships with dedicated body selectors and denoising rules for **8 major sites** (**WeChat Official Accounts, Zhihu Column, The Verge, TechCrunch, Cloudflare Blog, BBC, Ars Technica, and Wired**), cleanly handles modern Streaming SSR pages, community discussion threads (Hacker News, Reddit, GitHub, X), and academic LaTeX & footnotes. For complex JS-heavy sites, you can opt into the local **`webxtract` fallback engine** in Settings.

<table>
  <tr>
    <td width="50%"><img src="assets/screenshot/eink-reading-mode.webp" alt="Standalone 300 PPI Carta E-Ink reading mode (with refined micro-texture) and ambient lighting / frontlight control popover" /></td>
    <td width="50%"><img src="assets/screenshot/reflective-lcd-mode.webp" alt="Reflective LCD reading mode with olive-stn, silver-fstn, and el-backlit panel presets and mutually exclusive E-Ink control popover" /></td>
  </tr>
  <tr>
    <td width="50%"><img src="assets/screenshot/curated-themes-preview.webp" alt="Seamless multi-strip preview of the 5 curated themes: Ink Workbench, Frosted Bento, Broadsheet Print, Botanical Study, and Obsidian Nocturne" /></td>
    <td width="50%"><img src="assets/screenshot/article-gallery.webp" alt="Per-feed Gallery View displaying a responsive cover-image card grid for visual feeds" /></td>
  </tr>
  <tr>
    <td width="50%"><img src="assets/screenshot/reading-analytics.webp" alt="Local Reading Analytics dialog showing dual Feed Signal-to-Noise rankings (High-Value Reads and High-Noise Low-Read feeds) with one-click Pause, Daily, and Unsubscribe controls" /></td>
    <td width="50%"><img src="assets/screenshot/custom-shortcuts-css.webp" alt="Desktop Custom Keyboard Shortcuts settings with WCAG 2.1.4 single-character shortcut modes and live keybinding editor" /></td>
  </tr>
</table>

---

### 2. Podcasts, Video & Natural Read-Aloud

Go beyond text — listen, watch, and study in one unified workspace:

- **Podcast Discovery, Chapters, Study Workspace & Fine Playback Controls** — Search Apple Podcasts, or paste an Apple Podcasts, Xiaoyuzhou, or Ximalaya link (or a direct RSS feed). Jump through structured RSS chapters, download episodes for offline listening, click timestamped transcripts to seek, toggle one-click bilingual subtitles, and generate AI **Episode Guides** and **Deep Read** study notes. The persistent player bar includes **persisted volume & mute controls** alongside a **`0.5×–2.5×` (`0.05` step) fine playback speed popover**.
- **In-Process TinyASR & Cloud ASR Transcription** — Official `<podcast:transcript>` files are always used first. When a show lacks a transcript, transcribe offline using the **in-process lightweight `TinyASR` engine** (no external binary, 8 on-demand language packs + Silero VAD, audio never leaves your machine) or `Qwen3-ASR`, or switch to cloud presets including Doubao, SiliconFlow, Groq, OpenAI, or custom endpoints.
- **Zero-Telemetry Local Neural TTS (NeuTTS Mini 1) & Dual Cloud TTS** — Alongside free built-in Web Speech read-aloud, synthesize expressive 24 kHz WAV speech completely offline with **zero-telemetry `NeuTTS Mini 1`** (**22 preset voices across 9 languages**, pinned Hugging Face commit & `SHA256SUMS` verification, on-demand sidecar download for both article read-aloud and briefing audio export); cloud TTS explicitly splits **OpenAI-compatible** and **Fish Audio** provider slots (with dedicated credentials and live model/voice fetching), backed by an `Auto` (`Cloud → Local NeuTTS → OS`) failover chain.
- **YouTube Watch & Read, Platform Auth UI & Multi-Client Captions** — Automatically extracts video captions via **InnerTube multi-client failover, PO-Token filtering, original audio track selection, bounded HLS-VTT retries**, and optional authenticated **`SAPISIDHASH`** fetching for full-text search and AI summaries; built-in **YouTube Platform Auth UI** in Settings and the reader surfaces sign-in status and one-click re-authentication; displays an inline click-to-seek transcript bar inside the reader and docks a mini-player as you scroll.

<table>
  <tr>
    <td width="50%"><img src="assets/screenshot/podcast-study.webp" alt="Podcast listen-and-read workspace and persistent player bar with chapters, volume slider, mute toggle, and 0.5×–2.5× (0.05 step) fine playback speed popover" /></td>
    <td width="50%"><img src="assets/screenshot/local-asr-tts-settings.webp" alt="Local Neural TTS (NeuTTS Mini 1) and Speech Engine settings panel with zero-telemetry offline sidecar, 22 multilingual preset voices, and on-demand asset management" /></td>
  </tr>
</table>

---

### 3. AI Triage, Daily Briefings & Smart Dedup

Let AI quiet the noise and merge duplicate coverage so your attention goes to the pieces that actually matter:

- **Non-Destructive AI Triage & Multi-Facet Review Drawer** — Tailor scoring with **4-layer rating criteria** (*Base → Editable Reader Profile → Folder overrides → Feed overrides*) and **adaptive low-score revote** to prevent batch-scoring drift. Low-relevance articles are gently tucked into a review drawer with **3-way intersection filtering (score tier, feed, keyword) and live facet counts** — **never auto-deleted or auto-marked read** — with one-click Rescue, plus a docked bulk triage toolbar with undo.
- **AI Daily Briefings, 6-Platform Native IM Push & Spoken Audio** — Generate structured 24-hour, 3-day, or 7-day briefings with clickable citations and one-click follow-up in the assistant. The upgraded briefing engine adds **4 domain processing profiles** (*Auto*, *News Digest*, *Tech Deep Dive*, *Finance Brief*), **lossless balanced quotas** (3/feed, 8/folder, 24 total + zero-drop overflow), **local BM25 historical briefing search**, and **45%/30%/25% head-middle-tail long-article sampling**. Filter briefing history (*All / Scheduled / Manual*), copy or export **YAML Frontmatter Markdown**, and batch mark cited articles as read. Set up recurring daily or weekly schedules with missed-day backfill, **6 native IM push channels (Telegram, Feishu, DingTalk, Discord, Slack, and Bark — including Feishu & DingTalk HMAC-SHA256 signing and instant per-channel testing)**, custom Webhooks, and **RFC 2046 `multipart/alternative` HTML email delivery**, or synthesize **spoken audio briefings (WAV)** to listen on the go.
- **AI Dedup & Digest Management** — Automatically cluster and merge overlapping unread stories (including across languages, with adaptive HTTP 429 rate-limit coordination and circuit breaking) into one lossless read while marking originals read with full undo. Manage merged digests cleanly with **manual deletion, batch cleanup, and opt-in auto-retention policies** (starred, read-later, and highlighted digests are always protected).
- **Topics, Muted Tags, Zero-LLM Emerging Trends & Note-Ready Global AI Assistant** — Zero-LLM local Topic categorization (with **muted-tag noise filtering**) and 14/30-day timelines plus **zero-LLM 14-day cross-feed Emerging Trends discovery** (with one-click promote to Topic), **6-category cross-library Command Palette search** (`all` / `article` / `highlight` / `topic` / `tag` / `briefing`), hybrid CJK + semantic search, a persistent AI Assistant sidebar with cross-library search, **conversation archiving**, **custom quick prompts and a `/` slash command menu**, **collapsible `<think>` reasoning cards**, **one-click Save as Highlight per Q&A turn**, and **multi-select merged export to Obsidian**, plus zero-key **Ollama** support and monthly spend guardrails.

<p align="center">
  <img src="assets/screenshot/lightbox-filmstrip-chat-slash.webp" alt="Global AI Assistant custom quick prompts and slash command menu" width="840" />
</p>

<p align="center">
  <img src="assets/screenshot/smart-views-trends.webp" alt="Pinned Smart Views with live sidebar counts, 11-operator Query DSL, and the zero-LLM local Emerging Trends discovery panel" width="840" />
</p>

<table>
  <tr>
    <td width="50%"><img src="assets/screenshot/ai-briefing.webp" alt="AI Daily Briefing with history filters, YAML Frontmatter Markdown export, batch mark-read, and spoken audio export" /></td>
    <td width="50%"><img src="assets/screenshot/briefing-schedules.webp" alt="Scheduled AI Briefings modal with daily/weekly plans, missed-day backfill, and Webhook / email delivery" /></td>
  </tr>
  <tr>
    <td width="50%"><img src="assets/screenshot/bulk-triage.webp" alt="Article list bulk triage toolbar" /></td>
    <td width="50%"><img src="assets/screenshot/ai-merge.webp" alt="AI Dedup: smart merge of similar articles" /></td>
  </tr>
  <tr>
    <td width="50%"><img src="assets/screenshot/copilot.webp" alt="Global AI Assistant sidebar showing collapsible <think> reasoning card, per-turn Save note, and multi-select Merge / Export to Obsidian bar" /></td>
    <td width="50%"><img src="assets/screenshot/summary-timeline.webp" alt="Timeline batch summary" /></td>
  </tr>
</table>

<p align="center">
  <img src="assets/screenshot/briefing-im-channels.webp" alt="6-platform Native IM Push Channels panel for scheduled briefings: Telegram, Feishu, DingTalk, Discord, Slack, and Bark with HMAC-SHA256 signing and instant test send" width="840" />
</p>

---

### 4. Highlights, Spaced Repetition & Knowledge Capture

Great ideas shouldn't vanish once you close an article. Turn daily reading into lasting knowledge:

- **Local Obsidian Vault Wiki Compilation & Human Approval** — Compile selected highlights and notes straight from the Highlights view into structured local Markdown wiki pages, guarded by **programmatic verbatim quote verification**, `.drafts/` interruption recovery, merge diff preview, `.drafts/.backups/` pre-overwrite backups, atomic writes, and automatic `index.md` / `meta/sources.json` rebuilding.
- **Highlights Library & FSRS Spaced Repetition** — Browse all highlights by article or color, jump straight back to the original passage, and review with built-in **FSRS spaced repetition**, **Random Walk**, and briefing highlight resurface.
- **Article AI Info Cards & Offline QR Studio** — Generate structured **Teenage Engineering paper-instrument** AI Info Cards right from the reader toolbar (3 judgment columns, 4 key metrics, 2–6 specs, core claim, and closing line) with a built-in zero-dependency **ISO/IEC 18004 offline QR encoder**; live-edit any field, switch between **`1:1` (`2400×2400`), `3:4` (`2400×3200`), and `5:2` (`3000×1200`)** `@2x` presets, and copy/save crisp **PNG** or export a self-contained **standalone offline HTML** file.
- **Offline Quote Poster Studio & Local Export** — Render publication-grade quote posters completely offline (multiple visual styles, 3:4 / 1:1 / 16:9 aspect ratios, optional personal note, copy or save PNG). Export full articles as **A4 PDF** or **Markdown**, and copy or save article images directly.
- **11 Built-in Export Connectors** — Send articles or highlights in one click to **Notion, SiYuan, Obsidian, AnkiConnect, Eagle** (including hover-to-save on any image), **Readwise Reader, Cubox, Instapaper, Outline, Readeck, and Zotero**, alongside custom HTTP Webhooks and URL schemes.

<p align="center">
  <img src="assets/screenshot/vault-wiki.webp" alt="Local Obsidian Vault Wiki compilation and human approval dialog with verbatim quote verification, merge diff preview, and draft recovery" width="840" />
</p>

<p align="center">
  <img src="assets/screenshot/article-info-card.webp" alt="Article AI Info Card modal with Teenage Engineering paper-instrument preview, offline QR code, and @2x PNG / standalone HTML export" width="840" />
</p>

<table>
  <tr>
    <td width="50%"><img src="assets/screenshot/fsrs-highlights.webp" alt="Highlights library with FSRS spaced repetition review" /></td>
    <td width="50%"><img src="assets/screenshot/quote-poster.webp" alt="Offline Quote Poster Studio" /></td>
  </tr>
</table>

<p align="center">
  <img src="assets/screenshot/integration.webp" alt="11 built-in export connectors and custom webhooks" width="760" />
</p>

---

### 5. Sync, Offline Reading & Mobile PWA

Whether you're at your desk, commuting, or offline on a flight, your reading state stays in sync:

- **Zero-Server Multi-Device Sync** — Sync subscriptions, read/star/later states, tags, highlights, and rules across devices via **WebDAV** or a **local cloud-sync folder** (auto-detecting iCloud Drive, Dropbox, OneDrive, or Syncthing). Only compact metadata is synced — article HTML and credentials never leave your machine. FreshRSS, Miniflux, and Google Reader API are also supported.
- **Offline Media Cache & Background Prefetch** — Automatically caches article images and prefetches full text within configurable disk and retention budgets.
- **LAN Mobile Web + PWA, Swipe Triage & Cross-Surface Accessibility** — Toggle the built-in LAN web server on desktop and scan a QR code from your phone for bilingual reading, inline highlights, podcast study tabs with synced playback position, and AI briefings. Triage faster on touchscreens with **swipe-right to toggle read, swipe-left for Star/Read Later actions, and pull-to-refresh** (with accessible button fallbacks), alongside unified accessibility hardening across both the Mobile PWA and Browser Extension (live status regions, BCP 47 language sync, and keyboard navigation).

<table>
  <tr>
    <td width="72%"><img src="assets/screenshot/cloud-sync.webp" alt="Zero-server WebDAV and cloud-folder delta sync plus Mobile Web Service settings" /></td>
    <td width="28%"><img src="assets/screenshot/mobile-pwa.webp" alt="Mobile web reader and PWA with swipe triage action tray and pull-to-refresh" /></td>
  </tr>
</table>

---

### 6. Smart Sources, Rules & AI Automation

From blogs and newsletters to social feeds, preprints, and custom scripts, gather everything you follow in one place:

- **Multi-Level Nested Folders, Selective OPML Tree & 11-Operator Smart Views Query DSL** — Organize subscriptions into **arbitrarily nested folder hierarchies** with drag-and-drop moves, path-keyed cloud sync, and a **unified selective OPML import preview & export checkbox tree** (with live search, subscribed deduplication badges, and per-folder selection); compose saved views with **11 structured operators** (`state:`, `tag:`, `feed:`, recursive `folder:`, 6-value `has:`, `saved:`, `triage:`, `score:`, `type:`, `author:`, `site:`/`domain:`) and `-` negation, pinned to the sidebar with live counts; onboard in one click with **10 curated EN / ZH / JA Starter Packs** featuring idempotent folder & feed subscription.
- **Smarter URL Discovery, 10-Tab Add Source, Per-Feed HTTP Options & Dynamic Local Feed Export** — Paste almost any link to subscribe: built-in URL normalizers for **Bluesky, GitHub, ArXiv, Bilibili**, YouTube, Reddit, Mastodon, X (including long-form Articles), **Xiaohongshu** (powered by a managed Bun + Patchright browser runtime, **in-app anti-bot sign-in window, top-of-shell circuit breaker banner**, and bounded parser guardrails), Kuaishou, and podcasts. The **10-tab Add Source** dialog spans Feed/URL, Explore, RSSHub, **IMAP Newsletter** (with `cid:` inline image restoration, tracking pixel stripping, and web-version/unsubscribe link extraction), Import, visual **HTML CSS selector builder**, **sandboxed local custom scripts**, Podcasts, **Local Documents (MD / TXT / EPUB / PDF with "Read Now")**, and **Web Clipper (`papr://clip`)**; fine-tune stubborn feeds with **per-feed advanced HTTP fetch options** (`ignoreHttpCache`, custom headers, proxy, User-Agent, cookies) and stream curated **Topics, Tags, and Starred** articles to external tools via standard **RSS 2.0 / JSON Feed 1.1** (`/feeds/{topic,tag,starred}.{xml,json}` with weak ETag / `304` and one-click copy popover) — plus the built-in **local RSSHub engine** (4,000 routes) and Folo shared lists.
- **Adaptive Staggered Refresh, Categorized Feed Health Auditor & Redacted Diagnostics Export** — Background polling automatically adapts intervals (**5 min – 24 h**) with **deterministic 300-second staggering** and 24-hour stale decay; the upgraded **Feed Health Auditor** classifies failures into **6 error categories** (404/410 broken, 429/403 rate-limited, timeout/network, parse error, etc.) with actionable advice and expandable raw errors; export strictly **`[REDACTED]` diagnostic bundles (JSON / TXT)** in one click from Settings or the Feed Health dialog; automate tagging, auto-translate/summarize, desktop notifications, webhooks, and **timed mute rules** (with undo) using the When / Then rule engine.
- **Connect Your AI Tools (MCP & CLI)** — One-click setup in **Settings → Integrations → AI Clients (MCP)** for **Claude Desktop, Cursor, Windsurf, Claude Code, Codex, and OpenCode** over `stdio` or local Streamable HTTP (read-only by default), alongside the token-efficient `papr` CLI and on-demand `papr-rss` Agent Skill.

<table>
  <tr>
    <td width="50%"><img src="assets/screenshot/nested-folders-sidebar.webp" alt="Multi-level nested folders expanded in the sidebar with categorized subscriptions" /></td>
    <td width="50%"><img src="assets/screenshot/platform-auth-banner.webp" alt="Xiaohongshu risk-control circuit breaker banner and YouTube / Xiaohongshu Platform Authentication settings" /></td>
  </tr>
</table>

<p align="center">
  <img src="assets/screenshot/diagnostics-export.webp" alt="Redacted Diagnostic Logs summary and one-click JSON / TXT export in Settings Advanced" width="840" />
</p>

<p align="center">
  <img src="assets/screenshot/starter-packs.webp" alt="Curated multilingual Starter Packs onboarding screen with one-click Subscribe Pack buttons" width="840" />
</p>

<p align="center">
  <img src="assets/screenshot/mcp-clients.webp" alt="Interactive AI Clients (MCP) setup and built-in Streamable HTTP server" width="840" />
</p>

<table>
  <tr>
    <td width="50%"><img src="assets/screenshot/feed-health.webp" alt="Upgraded Feed Health Auditor with 6 error category filters, actionable advice, expandable raw errors, and diagnostic export" /></td>
    <td width="50%"><img src="assets/screenshot/opml-selective-tree.webp" alt="Unified selective OPML import preview and export checkbox tree modal with live search, subscribed badges, and per-folder toggles" /></td>
  </tr>
  <tr>
    <td width="50%"><img src="assets/screenshot/dynamic-feed-export.webp" alt="Local dynamic feed export popover streaming a Topic as RSS 2.0 and JSON Feed 1.1 with localhost/LAN host selector and access token toggle" /></td>
    <td width="50%"><img src="assets/screenshot/custom-script.webp" alt="10-tab Add Source dialog (including Local Documents and Web Clipper) with Custom Script preview" /></td>
  </tr>
</table>

---

## Fork vs Upstream

Upstream [l0ng-ai/papr](https://github.com/l0ng-ai/papr) (v0.16.1, MIT) laid a wonderfully clean, fast, local-first foundation, and we remain sincerely grateful to the original author for open-sourcing it. **While grateful for that solid upstream base, upstream stopped updating after v0.16.1 — this fork is built for you if you want an actively maintained, end-to-end daily reading and knowledge companion:**

- **Elevated reading, gallery view, themes, customization & accessibility** — Goes beyond upstream's base themes and extraction with **5 curated style themes**, a standalone **300 PPI E-Ink reading mode** (with refined micro-texture, leaving your main theme untouched, plus 3 ambient lighting presets, dual frontlight sliders, and hardened monochrome image linkage) and a mutually exclusive **Reflective LCD mode** (`olive-stn`, `silver-fstn`, `el-backlit` panel presets), per-feed **Gallery View** and **local Reading Analytics** (including **dual Feed Signal-to-Noise rankings with one-click noise reduction**), safe **inline SVG & MathJax/KaTeX SVG math rendering**, one-click **bilingual reading** (backed by a 4-endpoint keyless auto-failover chain and cooldown circuit breaker), a **local system font picker**, **lightbox thumbnail filmstrip & fullscreen toggle**, **desktop close-to-tray, minimal scanning with scroll/hover auto-mark-read & one-click copy Feed URL**, **custom keyboard shortcuts (WCAG 2.1.4 modes) & Custom CSS safe mode**, cross-surface accessibility hardening, and upgraded native extraction (**8 built-in site denoising rules** for WeChat, Zhihu Column, The Verge, TechCrunch, Cloudflare Blog, BBC, Ars Technica, and Wired) plus an optional local **`webxtract` fallback**.
- **Smarter, non-destructive AI intelligence** — Expands upstream's basic summaries and Q&A into **4-layer AI triage** (with an editable reader profile and adaptive low-score revote), **undoable bulk triage**, **scheduled & spoken AI briefings** (with 4 processing profiles, lossless balanced quotas, local BM25 history search, head-middle-tail sampling, hierarchical folder scopes, history filters & YAML Frontmatter export, batch mark-read, missed-day backfill, **6 native IM push channels — Telegram, Feishu, DingTalk, Discord, Slack, Bark — with HMAC-SHA256 signing & testing**, plus Webhook / HTML email delivery), **zero-LLM local Emerging Trends discovery**, cross-lingual **AI dedup & digest cleanup/retention**, **6-category cross-library Command Palette search**, a **global AI assistant with custom quick prompts, `/` slash commands, collapsible `<think>` reasoning cards, single-turn Save as Highlight, and merged conversation export to Obsidian**, and **hybrid semantic search**.
- **Full podcast, offline local ASR/TTS, video & natural read-aloud experience** — Turns upstream's basic audio player into a complete **podcast workspace** (discovery, structured chapters, offline downloads, in-process **`TinyASR`** / `Qwen3-ASR` local & cloud ASR transcription, bilingual study, **persisted volume/mute & `0.5×–2.5×` (`0.05` step) fine playback speed popover**), adds **zero-telemetry local neural TTS (`NeuTTS Mini 1`, 24 kHz WAV / 22 voices)** alongside explicitly split **OpenAI-compatible & Fish Audio** cloud TTS, and brings **YouTube InnerTube multi-client captions (with PO-Token filtering, original audio track selection, HLS-VTT retries, `SAPISIDHASH` authenticated fetching & Settings/Reader Platform Auth UI), an inline transcript bar, and a docked mini-player**.
- **Turn reading into lasting knowledge** — Adds a **local Obsidian Vault Wiki compilation & approval workflow** (verbatim quote verification, merge diff preview, pre-overwrite backups, and atomic writes), a dedicated Highlights library with **FSRS spaced-repetition review**, an **Article AI Info Card studio** (Teenage Engineering paper-instrument renderer, offline QR codes, live editing, `@2x` PNG & standalone HTML export), an **offline Quote Poster Studio**, PDF / Markdown export, and **11 built-in export connectors** (Notion, SiYuan, AnkiConnect, Obsidian, Eagle, and more) so great ideas never get lost after you mark an item read.
- **Zero-server multi-device sync & offline freedom** — Adds **zero-server WebDAV & cloud-folder delta sync** (auto-detecting iCloud Drive, Dropbox, OneDrive, and Syncthing, with nested folder path keys, per-feed `view_mode` sync, and local document/web clip isolation), **offline media caching & background prefetch**, and a QR-paired **LAN Mobile Web + PWA** with **swipe triage & pull-to-refresh**.
- **Nested folders, local library, adaptive scheduling, redacted diagnostics & effortless upkeep** — Upgrades upstream's flat folders and basic Smart Views with **multi-level nested folders & multi-level OPML**, an **11-operator composable Query DSL (recursive `folder:`) and pinned sidebar counts**, adds **10 multilingual Curated Starter Packs**, a **10-tab Add Source** flow (with **Local Documents MD/TXT/EPUB/PDF**, **`papr://clip` Web Clipper**, and **sanitized IMAP Newsletters**), built-in **Bluesky / GitHub / ArXiv / Bilibili** URL normalizers, **Xiaohongshu Bun + Patchright runtime, in-app anti-bot sign-in & circuit breaker banner**, visual **CSS selector feeds** and **sandboxed custom scripts**, a built-in **local RSSHub engine**, **adaptive refresh intervals with deterministic staggering**, **strictly `[REDACTED]` diagnostic logs with one-click JSON/TXT export**, plus the **Feed Health Auditor** and automation rule engine.
- **Ready-to-use AI ecosystem** — Extends upstream's `papr-cli` with a built-in **MCP server** (`stdio` + Streamable HTTP) and **one-click AI Clients setup** in Settings (Claude Desktop, Cursor, Windsurf, Claude Code, Codex, OpenCode).

Here is a quick side-by-side look at upstream v0.16.1 vs. this fork:

| Capability | Upstream l0ng-ai/papr | This fork |
| --- | --- | --- |
| Desktop reader, auto-tagging, full-text extraction, sync, CLI, browser extension | ✅ | ✅ Fully inherited & refined (with close-to-tray, minimal scanning auto-mark-read, copy Feed URL & cross-surface a11y hardening) |
| Folders & OPML, Smart Views & Starter Packs | ⚠️ Flat folders & basic Smart Views only | ✅ Multi-level nested folders, unified selective OPML import/export tree, 11-operator composable Query DSL (recursive `folder:`), 6-category Command Palette search & 10 curated EN/ZH/JA Starter Packs |
| Themes, reading, gallery view, analytics, lightbox filmstrip, custom shortcuts/CSS & extraction (5 curated themes, typography presets, inline footnote popovers & remaining reading time, optional E-Ink with micro-texture, Reflective LCD `olive-stn`/`silver-fstn`/`el-backlit` presets, per-feed Gallery View, local Reading Analytics with dual Feed Signal rankings & one-click noise reduction, safe SVG/math, 4-endpoint keyless translation failover, lightbox filmstrip & fullscreen, WCAG 2.1.4 shortcuts, Custom CSS, 8-site built-in denoising extraction + `webxtract`) | ⚠️ Basic themes & extraction | ✅ Upgraded end to end |
| Podcast discovery, structured RSS chapters, offline cache, bilingual subtitles, study workspace, in-process `TinyASR` / `Qwen3-ASR` local & cloud ASR, persisted volume/mute & `0.5×–2.5×` fine speed popover, zero-telemetry local `NeuTTS Mini 1` neural TTS & OpenAI-compatible / Fish Audio cloud TTS | ⚠️ Basic audio player only | ✅ Full listen-and-read & offline/cloud voice |
| YouTube InnerTube multi-client captions (PO-Token filter / original audio / `SAPISIDHASH` auth / Platform Auth UI), inline transcript bar & docked mini-player | ❌ | ✅ Built in |
| Local Vault Wiki compilation & approval, Highlights library, FSRS spaced repetition, Article AI Info Cards (TE renderer + offline QR + PNG/HTML), offline Quote Poster Studio, PDF / Markdown export & image save | ❌ | ✅ Built in |
| AI dedup & merge (semantic + cross-lingual pre-clustering + 429 rate-limit circuit breaker + digest deletion, batch cleanup & auto-retention) | ❌ (link-based dedup only) | ✅ Smart merge & management |
| Topics, zero-LLM Emerging Trends, 4-layer non-destructive AI triage (with adaptive low-score revote) & bulk triage toolbar | ❌ | ✅ Built in |
| Hybrid semantic search (CJK trigram FTS5 + ONNX / Ollama RRF) | ⚠️ Basic FTS only | ✅ Hybrid semantic search |
| Daily, scheduled & spoken AI briefings (4 profiles / balanced quotas / BM25 history / head-middle-tail sampling / history filters & Frontmatter export / backfill / 6 native IM push channels with HMAC-SHA256 signing & testing, Webhook & HTML email), global assistant (`/` slash quick prompts / `<think>` folding / save-as-highlight / Obsidian export), Ollama & budget guardrails | ⚠️ Basic summary / Q&A | ✅ Enhanced end to end |
| 10-tab Add Source (including Local Docs MD/TXT/EPUB/PDF, `papr://clip` Web Clipper & sanitized Newsletters), per-feed HTTP fetch options, local dynamic RSS 2.0 / JSON Feed 1.1 export, Bluesky / GitHub / ArXiv / Bilibili URL normalizers, CSS selector feeds, custom scripts, adaptive staggered refresh, 6-category feed health diagnostics, redacted diagnostics export & rule engine | ❌ | ✅ Built in |
| Built-in X / Xiaohongshu (Bun + Patchright runtime, in-app anti-bot sign-in, circuit breaker banner & bounded parser guardrails) / Kuaishou parsers, local RSSHub engine & route marketplace | ❌ | ✅ Built in |
| 11 built-in export connectors (Notion / SiYuan / AnkiConnect / Obsidian / Eagle, etc.) & custom webhooks | ❌ | ✅ Built in |
| Offline media cache, background full-text prefetch & zero-server WebDAV / cloud-folder delta sync | ❌ | ✅ Built in |
| LAN Mobile Web + PWA (bilingual mode, highlights, swipe triage & pull-to-refresh, podcast study sync, AI briefing/dedup) | ❌ | ✅ Built in |
| One-click AI Clients setup & built-in MCP server (`stdio` + Streamable HTTP) | ❌ | ✅ Built in |

---

## Quick Start

### 1. Download & Install

Grab the installer for your platform from the **[Releases](https://github.com/AmintaCCCP/papr/releases)** page:

| Platform | Installer | Notes |
| --- | --- | --- |
| **macOS** | `.dmg` | Drag Papr into Applications |
| **Windows** | `.msi` | Run the installer wizard |
| **Linux** | `.AppImage` / `.deb` | Run directly or install with your package manager |

> The desktop app includes built-in auto-update — install once and new versions arrive automatically. Prebuilt `papr` CLI archives are published on the same Releases page.

<details>
<summary>Optional: Verify download integrity (SHA256 & build provenance)</summary>

Every release includes a `SHA256SUMS.txt` checksum manifest and GitHub SLSA build provenance attestations:

```sh
# macOS
shasum -a 256 -c SHA256SUMS.txt --ignore-missing

# Linux
sha256sum -c SHA256SUMS.txt --ignore-missing

# Build provenance via GitHub CLI
gh attestation verify <downloaded-file> --repo AmintaCCCP/papr
```

</details>

### 2. Start Reading in Minutes

1. **Add your sources** — Subscribe in one click to any of the **10 curated multilingual Starter Packs**, or click **Add Source** to import an OPML file or paste any blog, YouTube, Bilibili, GitHub, ArXiv, Bluesky, Xiaohongshu, or podcast URL.
2. **Make it yours** — Pick a curated theme in Appearance settings, or toggle **E-Ink Mode**, **Reflective LCD Mode** (`olive-stn` / `silver-fstn` / `el-backlit`), and bilingual reading right from the reader toolbar.
3. **Unlock optional superpowers** — Connect a cloud AI key or local Ollama for daily briefings and non-destructive triage; turn on WebDAV / cloud-folder sync or LAN Mobile PWA whenever you're ready.

---

## Documentation & Guides

Looking for step-by-step setup or deeper reference material? Explore the guides:

- **Feature Guides**
  - [Local Obsidian Vault Wiki Compilation & Approval (ZH)](docs/guides/vault-wiki.md)
  - [Local Reading Analytics, Local Library, Web Clipper & Gallery View (ZH)](docs/guides/reading-analytics-and-local-library.md)
  - [LAN Mobile PWA, Offline Media & Swipe Triage (ZH)](docs/guides/mobile-pwa.md)
  - [Article AI Info Cards, TE Renderer & Offline QR Engine (ZH)](docs/guides/article-info-card.md)
  - [Diagnostic Logs, Strict Redaction & One-Click Export (ZH)](docs/guides/diagnostics-and-logging.md)
  - [Smart Views Query DSL, Zero-LLM Emerging Trends & Curated Starter Packs (ZH)](docs/guides/smart-views-and-trends.md)
  - [Custom Shortcuts (WCAG 2.1.4), Custom CSS Safe Mode & Free Translation Failover (ZH)](docs/guides/shortcuts-and-translation.md)
  - [4-Layer AI Triage Criteria, Adaptive Revote & Dedup Retention (ZH)](docs/guides/triage-and-dedup.md)
  - [5-Stage Native Extraction, `webxtract` Fallback & URL Normalization (ZH)](docs/guides/extraction-and-sources.md)
  - [Curated Themes & 300 PPI E-Ink Reading Mode (ZH)](docs/guides/themes-and-eink.md)
  - [Scheduled AI Briefings, Outbound Delivery & Spoken Audio](docs/guides/briefing-and-audio.md)
  - [On-Device Offline Voice: TinyASR Podcast Transcription & NeuTTS Mini 1 Local Neural TTS (ZH)](docs/guides/local-asr-and-tts.md)
  - [Zero-Server WebDAV & Cloud-Folder Delta Sync](docs/guides/cloud-sync.md)
  - [FSRS Highlight Review, Notion / SiYuan / Anki & Offline Export](docs/guides/highlights-and-export.md)
  - [Custom Script Feeds Authoring Guide](docs/guides/custom-script-feeds.md)
- **Extensions & AI Ecosystem**
  - [Browser Extension (Feed Finder)](extension/README.md)
  - [`papr` CLI & MCP Server Reference](docs/cli.md)
  - [`papr-rss` Agent Skill](skills/papr-rss/SKILL.md)
- **Architecture**
  - [System Architecture & Core Data Flows](docs/architecture.md)

---

## For Developers

<details>
<summary>Expand for build-from-source instructions, checks, and Agent Skill install</summary>

Prerequisites: Node.js 22+, pnpm 9+, and the Rust toolchain (standard Tauri v2 requirements).

```sh
# Install frontend dependencies
pnpm install

# Run desktop app in dev mode / build release bundle
pnpm tauri dev
pnpm tauri build

# Build the standalone papr CLI / MCP binary
cargo build --release -p papr-cli
```

Quality checks & tests (CI parity):

```sh
# Script checks & tests
python3 scripts/check-workflow-pinning.py
python3 -m unittest discover -s scripts -p 'test_*.py' -v

# Frontend checks & tests
pnpm check && pnpm check:tokens && pnpm check:a11y-labels && pnpm build && pnpm test

# Rust checks & tests
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

Install the on-demand `papr-rss` Agent Skill for Claude Code, Codex, and compatible agents:

```sh
npx skills add https://github.com/AmintaCCCP/papr/tree/main/skills/papr-rss
```

For crate layout, module responsibilities, and data flows, see [docs/architecture.md](docs/architecture.md).

</details>

---

## Acknowledgments

This fork is built on upstream [l0ng-ai/papr](https://github.com/l0ng-ai/papr) (MIT), baselined at v0.16.1 — heartfelt thanks to the upstream author for crafting such a clean, fast, local-first foundation that made every reading, podcast, AI, and multi-device extension here possible.

## License

[MIT](LICENSE)
