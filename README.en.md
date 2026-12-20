[简体中文](README.md) | [English](README.en.md)

<div align="center">

<img src="docs/logo.svg" alt="Papr" width="96" height="96" />

# Papr

**A local-first RSS & podcast reader, built for reading in the AI era.**

Upstream [l0ng-ai/papr](https://github.com/l0ng-ai/papr) went dormant after v0.16.1; **this fork keeps actively building on the same baseline** — MCP server (`stdio` + Streamable HTTP) with interactive AI client setup, podcast discovery & bilingual study (with local/cloud ASR fallback), YouTube inline transcript & native mini-player, block-aligned bilingual reading & local font picker, AI dedup & merge, automatic topic categorization, non-destructive AI triage, hybrid semantic search, daily briefings & global AI assistant, CSS selector HTML feeds, timed mute rules, Eagle one-click image saving & export integrations, and full mobile PWA parity.

<p>
  <img src="https://img.shields.io/badge/Data_Storage-100%25_Local-2ea44f?style=flat&logo=sqlite&logoColor=white" alt="100% Local Data" />
  <img src="https://img.shields.io/badge/AI-Multi--Model_%2B_MCP-0969da?style=flat&logo=openai&logoColor=white" alt="Multi-Model AI & MCP" />
  <img src="https://img.shields.io/badge/Platform-macOS_%7C_Windows_%7C_Linux-6e40c9?style=flat&logo=rust&logoColor=white" alt="All Platforms" />
  <a href="https://linux.do"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg?logo=data:image/svg+xml;base64,DQo8c3ZnIHhtbG5zPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyIgd2lkdGg9IjEwMCIgaGVpZ2h0PSIxMDAiPjxwYXRoIGQ9Ik00Ni44Mi0uMDU1aDYuMjVxMjMuOTY5IDIuMDYyIDM4IDIxLjQyNmM1LjI1OCA3LjY3NiA4LjIxNSAxNi4xNTYgOC44NzUgMjUuNDV2Ni4yNXEtMi4wNjQgMjMuOTY4LTIxLjQzIDM4LTExLjUxMiA3Ljg4NS0yNS40NDUgOC44NzRoLTYuMjVxLTIzLjk3LTIuMDY0LTM4LjAwNC0yMS40M1EuOTcxIDY3LjA1Ni0uMDU0IDUzLjE4di02LjQ3M0MxLjM2MiAzMC43ODEgOC41MDMgMTguMTQ4IDIxLjM3IDguODE3IDI5LjA0NyAzLjU2MiAzNy41MjcuNjA0IDQ2LjgyMS0uMDU2IiBzdHlsZT0ic3Ryb2tlOm5vbmU7ZmlsbC1ydWxlOmV2ZW5vZGQ7ZmlsbDojZWNlY2VjO2ZpbGwtb3BhY2l0eToxIi8+PHBhdGggZD0iTTQ3LjI2NiAyLjk1N3EyMi41My0uNjUgMzcuNzc3IDE1LjczOGE0OS43IDQ5LjcgMCAwIDEgNi44NjcgMTAuMTU3cS00MS45NjQuMjIyLTgzLjkzIDAgOS43NS0xOC42MTYgMzAuMDI0LTI0LjM4N2E2MSA2MSAwIDAgMSA5LjI2Mi0xLjUwOCIgc3R5bGU9InN0cm9rZTpub25lO2ZpbGwtcnVsZTpldmVub2RkO2ZpbGw6IzE5MTkxOTtmaWxsLW9wYWNpdHk6MSIvPjxwYXRoIGQ9Ik03Ljk4IDcwLjkyNmMyNy45NzctLjAzNSA1NS45NTQgMCA4My45My4xMTNRODMuNDI2IDg3LjQ3MyA2Ni4xMyA5NC4wODZxLTE4LjgxIDYuNTQ0LTM2LjgzMi0xLjg5OC0xNC4yMDMtNy4wOS0yMS4zMTctMjEuMjYyIiBzdHlsZT0ic3Ryb2tlOm5vbmU7ZmlsbC1ydWxlOmV2ZW5vZGQ7ZmlsbDojZjlhZjAwO2ZpbGwtb3BhY2l0eToxIi8+PC9zdmc+" alt="LINUX DO" /></a>
</p>

<img src="assets/screenshot/reader-bilingual.webp" alt="Papr three-pane reader: bilingual view, theme-token highlights, Topics, and AI Triage" width="880" />

</div>

> [!NOTE]
> **Fork Notice**: This repository is a personal fork of [Papr](https://github.com/l0ng-ai/papr), built on upstream v0.16.1 as a self-hosted, independent alternative to premium features of paid readers such as Folo. You are welcome to use, fork, and adapt it for your own workflow. **This fork is maintained for personal use only — external issues and pull requests are not accepted.** For general bugs or feature suggestions, please head to the upstream repository [l0ng-ai/papr](https://github.com/l0ng-ai/papr).

## What is Papr

A multi-surface reader and agent companion sharing **one local SQLite database** — your data never leaves your machine, no account, no cloud:

- **Desktop reader** — fast, native, offline-first (Tauri v2 + Rust + React 19).
- **`papr` CLI & MCP server** — lets AI clients and autonomous agents (Claude Desktop, Cursor, Windsurf, Claude Code, Codex, OpenCode) query and work your feeds over the shell or MCP (`stdio` / Streamable HTTP). [Jump to it ↓](#papr--your-feeds-handed-to-ai-agents--mcp-clients)
- **LAN Mobile Web + PWA** — pair your phone over LAN to read and write straight against the same local database with bilingual reading, highlights, AI briefings, and dedup.
- **Browser extension (MV3)** — zero-permission feed finder for RSS/Atom/JSON, YouTube, Reddit, and Mastodon with one-click `papr://` subscribe.

Inherited from upstream, out of the box: feeds & folders (OPML), Smart Views, auto-tagging, full-text extraction, inline AI summary / ask-the-article / digest, an audio player, FreshRSS / Miniflux / Google Reader sync, link-based dedup, a browser extension, and the agent-facing `papr-cli`.

**On top of that baseline, this fork adds the following.**

## Fork Enhancements

The core user-facing enhancements over upstream, organized from AI & agents to podcasts/video, reading experience, discovery/automation, and multi-device workflows:

### 🔌 1. AI Clients & MCP Server (`stdio` + Streamable HTTP) ([#70](https://github.com/AmintaCCCP/papr/pull/70), [#116](https://github.com/AmintaCCCP/papr/pull/116), [#125](https://github.com/AmintaCCCP/papr/pull/125))

- **Built-in MCP JSON-RPC 2.0 server**: supports both `stdio` (default) and **Streamable HTTP** (`POST/GET/DELETE /mcp`, bound to `127.0.0.1:14321/mcp` by default with strict `Host` and `Origin` validation against DNS rebinding).
- **Read-only by default, writes on demand**: `--read-only` exposes read-only search, reading, briefing, topic, and highlight tools/resources; `--allow-writes` explicitly enables marking articles, tagging, creating highlights, and refreshing feeds.
- **Interactive AI Clients setup**: in **Settings → Integrations → AI Clients (MCP)**, auto-detect `papr` CLI and installed clients to connect or repair **Claude Desktop, Cursor, Windsurf** (MCP server) and **Claude Code, Codex, OpenCode** (SessionStart hooks) in one click, toggle the built-in desktop **Local HTTP server**, and copy ready-to-paste stdio or HTTP JSON snippets.

<p align="center">
  <img src="assets/screenshot/mcp-clients.webp" alt="Interactive AI Clients (MCP) setup and built-in Streamable HTTP server in Settings" width="840" />
</p>

### 🎙️ 2. Podcast Discovery, Listen-and-Read & Local/Cloud ASR Fallback ([#124](https://github.com/AmintaCCCP/papr/pull/124), [#129](https://github.com/AmintaCCCP/papr/pull/129))

- **Discovery & Podcasting 2.0**: search Apple Podcasts / iTunes, resolve show URLs and `feed://` / `podcast://` / `pcast://` / `itpc://` schemes, and parse `<podcast:transcript>` (WebVTT, SRT, JSON).
- **Listen-and-read study workspace**: click-to-seek timestamped transcript cues, one-click **bilingual subtitles**, AI-generated **Episode Guide** (chapters & takeaways) and **Deep Read** study panels, plus dedicated Podcast settings.
- **Local & Cloud ASR transcript fallback**: when an episode has no official `<podcast:transcript>` (official transcripts are always preferred first), transcribe audio on demand:
  - **Local on-device default (audio stays local)**: runs **Qwen3-ASR 0.6B GGUF** via the prebuilt CrispASR binary with an isolated audio decode worker (`symphonia`, with `ffmpeg` fallback).
  - **Configurable Cloud ASR**: built-in presets for **Doubao, SiliconFlow, Groq, OpenAI**, and **Custom OpenAI-compatible** endpoints with chunked uploads, retry backoff, and cancellation.

<p align="center">
  <img src="assets/screenshot/podcast-study.webp" alt="Podcast listen-and-read workspace with Episode Guide, Transcript, and Deep Read" width="840" />
</p>

### 📺 3. YouTube Captions, Inline Transcript Bar & Native Child Webview Player ([#75](https://github.com/AmintaCCCP/papr/pull/75), [#114](https://github.com/AmintaCCCP/papr/pull/114), [#128](https://github.com/AmintaCCCP/papr/pull/128), [#130](https://github.com/AmintaCCCP/papr/pull/130))

- **Native Rust caption extractor**: parses YouTube caption tracks (preferring manual captions and your target language) into timestamped paragraphs ready for FTS5 search and AI summaries.
- **Inline transcript bar & docked mini-player**: inspect and click-to-seek captions inline inside the reader, with an automatic **docked mini-player** when scrolling through the transcript.
- **Native child Webview player**: hosts YouTube embeds in an isolated native child Webview over a loopback HTTP bridge to eliminate macOS WKWebView Error 153 with clean lifecycle management.

### 📖 4. Reader Typography, Bilingual Mode, Highlights Library & Read-Aloud ([#71](https://github.com/AmintaCCCP/papr/pull/71)–[#74](https://github.com/AmintaCCCP/papr/pull/74), [#77](https://github.com/AmintaCCCP/papr/pull/77), [#108](https://github.com/AmintaCCCP/papr/pull/108)–[#110](https://github.com/AmintaCCCP/papr/pull/110), [#113](https://github.com/AmintaCCCP/papr/pull/113), [#127](https://github.com/AmintaCCCP/papr/pull/127))

- **Live typography & desktop local font picker**: tune font size, line height, and reading width live; pick any installed system font on desktop via pure-Rust `fontdb` (with keyboard navigation) and automatic safe fallback stacks on mobile.
- **Block-aligned bilingual reading & rich rendering**: toggle `Original | Bilingual | Translation` inline with stacked bilingual list titles; lazy-load syntax highlighting (`highlight.js`) and math (`KaTeX`).
- **Outline, Highlights library & Read-Aloud**: article outline (TOC), scroll progress bar, and back-to-top; dedicated **Highlights library** with Markdown / Obsidian vault export and smart jump-to-highlight; zero-key **Web Speech read-aloud** integrated with Reader & PlayerBar (bilingual-aware).
- **Editorial Quiet polish**: WCAG 2.2 AA contrast-calibrated theme-token highlight washes, softened decorative borders, and thin auto-hiding scrollbars.

### 🧩 5. AI Dedup — Smart Merge of Similar Articles ([#30](https://github.com/AmintaCCCP/papr/pull/30)–[#32](https://github.com/AmintaCCCP/papr/pull/32), [#89](https://github.com/AmintaCCCP/papr/pull/89))

- Run a two-stage LLM + hybrid cross-lingual pre-clustering pipeline (with configurable `dedup_max_candidates`, 10–1000) that merges similar unread articles into one lossless long-form piece, marking originals read with per-article or full-batch undo.
- Browse results in a dedicated **AI Dedup** smart view with **Prev / Next** navigation and clickable `papr://` citations back to source articles (preserving back-stack and scroll position).

<p align="center">
  <img src="assets/screenshot/aiMerge.png" alt="AI Dedup: smart merge of similar articles" width="840" />
</p>

### 🗂️ 6. Topics, Non-Destructive AI Triage & Hybrid Semantic Search ([#35](https://github.com/AmintaCCCP/papr/pull/35), [#36](https://github.com/AmintaCCCP/papr/pull/36), [#38](https://github.com/AmintaCCCP/papr/pull/38))

- **Topics (zero-LLM local categorization)**: hybrid matcher combining muted-tag exclusion, seed-tag intersection, title fallback, and local vector z-score sensitivity; includes 30-day **Topic Health Check**, **14/30-day timeline view** (`T` key, `M` to pin milestones, AI synthesis), and `+1.0` pin boost in triage & briefings.
- **Non-destructive AI Triage & interest profile**: LLM scores articles and Rust combines them with your deterministic interest profile; low-score items collapse into a review drawer (never auto-deleted or auto-marked read) with one-click **Rescue** and `All | Pick | Untriaged | Low` filter pills.
- **Hybrid semantic search & CJK trigram FTS5**: combines CJK trigram FTS5 with offline multilingual ONNX embeddings (`multilingual-e5-small`, on targets other than Intel macOS & Linux) or Ollama embeddings via **Hybrid RRF**, plus a **Related Articles** strip while reading.

### 📰 7. AI Briefing, Global AI Assistant & Zero-Key Ollama / Budget Guardrails ([#3](https://github.com/AmintaCCCP/papr/pull/3), [#15](https://github.com/AmintaCCCP/papr/pull/15), [#17](https://github.com/AmintaCCCP/papr/pull/17), [#33](https://github.com/AmintaCCCP/papr/pull/33))

- **AI Briefing**: generate structured **24h / 3-day / 7-day** briefings scoped to all feeds, one feed, or a folder, with clickable citations and one-click **Follow up** into the global assistant; includes reworked inline summary cards, a visual prompt editor, and selection **Ask AI**.
- **Global AI Assistant sidebar**: persistent right-hand sidebar with cross-library read-only retrieval tools, explicit `+ Context` scoping, and timeline batch summarization.
- **Zero-key Ollama, Fast/Strong routing & budget guardrails**: auto-probe local Ollama models (`/api/tags`), route tasks across Fast/Strong models, and enforce monthly spend limits with soft warnings, hard blocks (with **Allow Once**), token ledger, and CSV export.

<p align="center">
  <img src="assets/screenshot/aiBriefing.png" alt="AI Briefing" width="840" />
</p>

<table>
  <tr>
    <td width="50%"><img src="assets/screenshot/copilot.png" alt="Global AI Assistant sidebar" /></td>
    <td width="50%"><img src="assets/screenshot/summaryTimeline.png" alt="Timeline batch summary" /></td>
  </tr>
</table>

### ⚙️ 8. Discovery, CSS Selector HTML Feeds, Rule Engine & Built-in Parsers ([#5](https://github.com/AmintaCCCP/papr/pull/5)–[#16](https://github.com/AmintaCCCP/papr/pull/16), [#19](https://github.com/AmintaCCCP/papr/pull/19), [#68](https://github.com/AmintaCCCP/papr/pull/68), [#76](https://github.com/AmintaCCCP/papr/pull/76), [#78](https://github.com/AmintaCCCP/papr/pull/78), [#117](https://github.com/AmintaCCCP/papr/pull/117), [#121](https://github.com/AmintaCCCP/papr/pull/121))

- **Unified 5-tab Add Source & CSS selector HTML feed engine**: subscribe to RSS, podcasts, social profiles, RSSHub routes, or turn any non-RSS web page into a feed with auto-suggested CSS selectors and live preview.
- **When / Then rule engine & timed mute rules**: compose AND / OR condition groups with regex, text rewrites, and open-time actions (auto-translate, auto-summarize, auto full-text, open original); supports **timed mute rules**, tag / desktop notification / webhook actions, **immediate unread mute backfill with undo toast**, and a webhook jump button.
- **Built-in social parsers & fetch hardening**: native X (Twitter, incl. long-form Articles), Xiaohongshu (anonymous or cookie), and Kuaishou parsers; per-site serial jittered fetching, rustls, and WAF cookie-challenge fallback.
- **Local RSSHub engine & route marketplace**: installs `rsshub@latest` via Bun + npm in **standard** or **browser** (bundled headless Chromium) mode with China mirror support; offline catalog of **4,000+ routes** with full GFM Markdown route & parameter descriptions.
- **Keyless full-text translation**: Google batch endpoint, Bing / Edge keyless API, and DeepSeek with per-feed auto-translation.

<table>
  <tr>
    <td width="50%"><img src="assets/screenshot/rule.png" alt="When/Then rule engine with open-time actions" /></td>
    <td width="50%"><img src="assets/screenshot/rsshub.png" alt="Local RSSHub engine and route marketplace" /></td>
  </tr>
  <tr>
    <td width="50%"><img src="assets/screenshot/scraper.png" alt="Built-in parsers and fetch hardening" /></td>
    <td width="50%"><img src="assets/screenshot/translate.png" alt="Keyless full-text translation" /></td>
  </tr>
</table>

### 📤 9. Eagle One-Click Image Saving & Export Integrations ([#1](https://github.com/AmintaCCCP/papr/pull/1), [#31](https://github.com/AmintaCCCP/papr/pull/31), [#126](https://github.com/AmintaCCCP/papr/pull/126))

- **Zero-config Eagle integration**: connects to local Eagle (`http://localhost:41595`, customizable) out of the box; adds a floating **Save to Eagle** button on image hover, right-click image context menu, Lightbox action, and toolbar batch save for all images in an article.
- **One-click export & custom webhooks**: send articles to **Eagle, Cubox, Readwise Reader, Instapaper, Outline, Readeck, Zotero, and Obsidian**, with 24 preset icons or custom icon uploads (≤150 KB), plus custom HTTP webhooks and URL schemes (8 template variables, optional on-demand AI summary).

<p align="center">
  <img src="assets/screenshot/integration.png" alt="One-click export and integrations" width="760" />
</p>

### 📱 10. Mobile Web + PWA Parity ([#18](https://github.com/AmintaCCCP/papr/pull/18), [#20](https://github.com/AmintaCCCP/papr/pull/20), [#61](https://github.com/AmintaCCCP/papr/pull/61), [#67](https://github.com/AmintaCCCP/papr/pull/67), [#115](https://github.com/AmintaCCCP/papr/pull/115))

- Start the LAN web server from desktop with persistent token/URL pairing, in-app QR refresh, and a disconnect/retry banner — reading and writing directly against your local SQLite database with no cloud relay.
- Aligned with Editorial Quiet and a 6-slot reader bar: **bilingual reading mode**, **Highlights & annotations**, working `papr://` **citations**, AI summary/briefing/dedup, Eagle & export integrations, safe custom font fallback, and accessibility remediation.

<p align="center">
  <img src="assets/screenshot/mobile-pwa.webp" alt="Mobile web reader and PWA with bilingual reading, AI summary, and 6-slot reader bar" width="320" />
</p>

### 🧩 11. Browser Extension, Command Palette & Folo Import ([#11](https://github.com/AmintaCCCP/papr/pull/11), [#111](https://github.com/AmintaCCCP/papr/pull/111), [#112](https://github.com/AmintaCCCP/papr/pull/112))

- **Browser Extension (Manifest V3)**: zero-permission feed finder with Editorial Quiet popup UI, improved detection & `papr://` handoff lifecycle. See [extension/README.md](extension/README.md).
- **Command Palette & unified shortcuts**: centralized shortcut registry (`Cmd/Ctrl+K` search & commands, `Cmd/Ctrl+J` AI assistant, `Cmd/Ctrl+,` settings) and unified overlay Escape stack.
- **Folo shared-list import**: `papr folo import <share-link>` previews and batch-imports shared Folo lists into a folder, auto-rewriting `rsshub://twitter/user/*` to the native X parser.

## Fork vs Upstream

This fork fully inherits every upstream capability; the table below summarizes the key differences:

| Capability | Upstream l0ng-ai/papr | This fork |
| --- | --- | --- |
| Desktop reader, Smart Views, auto-tagging, full-text extraction, sync, CLI, browser extension | ✅ | ✅ fully inherited & refined |
| AI Clients setup & MCP server (`stdio` + Streamable HTTP) | ❌ | ✅ [#70](https://github.com/AmintaCCCP/papr/pull/70), [#116](https://github.com/AmintaCCCP/papr/pull/116), [#125](https://github.com/AmintaCCCP/papr/pull/125) |
| Podcast discovery, bilingual subtitles, Episode Guide / Deep Read & local/cloud ASR | ⚠️ basic audio player only | ✅ [#124](https://github.com/AmintaCCCP/papr/pull/124), [#129](https://github.com/AmintaCCCP/papr/pull/129) |
| YouTube caption extractor, inline transcript bar, docked mini-player & native Webview | ❌ | ✅ [#75](https://github.com/AmintaCCCP/papr/pull/75), [#114](https://github.com/AmintaCCCP/papr/pull/114), [#128](https://github.com/AmintaCCCP/papr/pull/128), [#130](https://github.com/AmintaCCCP/papr/pull/130) |
| Bilingual reader, local system font picker, Highlights library, outline & Web Speech TTS | ❌ | ✅ [#71](https://github.com/AmintaCCCP/papr/pull/71)–[#74](https://github.com/AmintaCCCP/papr/pull/74), [#77](https://github.com/AmintaCCCP/papr/pull/77), [#108](https://github.com/AmintaCCCP/papr/pull/108), [#127](https://github.com/AmintaCCCP/papr/pull/127) |
| AI dedup & merge (semantic + cross-lingual pre-clustering + smart view) | ❌ (link-based dedup only) | ✅ [#30](https://github.com/AmintaCCCP/papr/pull/30)–[#32](https://github.com/AmintaCCCP/papr/pull/32), [#89](https://github.com/AmintaCCCP/papr/pull/89) |
| Topics (zero-LLM categorization / 14-day timeline) & non-destructive AI triage | ❌ | ✅ [#36](https://github.com/AmintaCCCP/papr/pull/36), [#38](https://github.com/AmintaCCCP/papr/pull/38) |
| Hybrid semantic search (CJK trigram FTS5 + ONNX / Ollama RRF) | ⚠️ basic FTS only | ✅ [#35](https://github.com/AmintaCCCP/papr/pull/35) |
| AI Briefing, global AI assistant sidebar, zero-key Ollama & budget guardrails | ⚠️ basic summary / Q&A | ✅ [#3](https://github.com/AmintaCCCP/papr/pull/3), [#17](https://github.com/AmintaCCCP/papr/pull/17), [#33](https://github.com/AmintaCCCP/papr/pull/33) |
| When / Then rule engine, timed mute rules & CSS selector HTML feeds | ❌ | ✅ [#12](https://github.com/AmintaCCCP/papr/pull/12), [#13](https://github.com/AmintaCCCP/papr/pull/13), [#76](https://github.com/AmintaCCCP/papr/pull/76), [#78](https://github.com/AmintaCCCP/papr/pull/78), [#117](https://github.com/AmintaCCCP/papr/pull/117) |
| Built-in X / Xiaohongshu / Kuaishou parsers, local RSSHub & route marketplace | ❌ | ✅ [#5](https://github.com/AmintaCCCP/papr/pull/5)–[#16](https://github.com/AmintaCCCP/papr/pull/16), [#19](https://github.com/AmintaCCCP/papr/pull/19), [#121](https://github.com/AmintaCCCP/papr/pull/121) |
| Eagle one-click image saving & export integrations (Cubox / Readwise / Obsidian / webhooks) | ❌ | ✅ [#1](https://github.com/AmintaCCCP/papr/pull/1), [#31](https://github.com/AmintaCCCP/papr/pull/31), [#126](https://github.com/AmintaCCCP/papr/pull/126) |
| LAN Mobile Web + PWA (bilingual mode, highlights, citations, AI briefing/dedup) | ❌ | ✅ [#18](https://github.com/AmintaCCCP/papr/pull/18), [#20](https://github.com/AmintaCCCP/papr/pull/20), [#61](https://github.com/AmintaCCCP/papr/pull/61), [#67](https://github.com/AmintaCCCP/papr/pull/67), [#115](https://github.com/AmintaCCCP/papr/pull/115) |

## Architecture & Packages

| Path | Role |
| --- | --- |
| `src/` | React 19 + TypeScript + Vite desktop UI (Editorial Quiet design system) |
| `src-tauri/` | Tauri v2 desktop host, IPC commands, native child Webview bridge, export integrations, and LAN mobile web server |
| `src-tauri/mobile-web/` | Embedded zero-build Mobile Web + PWA served directly by `web_server.rs` |
| `crates/papr-core/` | Shared Rust library used by both desktop and CLI: SQLite storage, ingestion/parsers, AI pipelines, MCP (`stdio` & HTTP), podcast/ASR, YouTube captions, hybrid search, system font discovery |
| `crates/papr-cli/` | Agent-facing `papr` CLI and standalone MCP server |
| `extension/` | Zero-permission Manifest V3 browser extension (Chrome / Edge / Brave / Firefox) |
| `skills/papr-rss/` | On-demand Agent Skill for Claude Code, Codex, and compatible agents |

## Install

Official builds are published on this repository's **[Releases](https://github.com/AmintaCCCP/papr/releases)** page:

| Platform | Artifact |
| --- | --- |
| **macOS** | `.dmg` |
| **Windows** | `.msi` |
| **Linux** | `.AppImage` / `.deb` |

> The desktop app ships with built-in auto-update pointed at this repository — install once and future versions arrive automatically.

### Verify downloads

Every release publishes a `SHA256SUMS.txt` checksum manifest and GitHub SLSA build provenance attestations covering all desktop installers and `papr` CLI archives:

```sh
# Linux
sha256sum -c SHA256SUMS.txt --ignore-missing

# macOS
shasum -a 256 -c SHA256SUMS.txt --ignore-missing

# Build provenance via GitHub CLI (https://cli.github.com/)
gh attestation verify <downloaded-file> --repo AmintaCCCP/papr
```

### Build & test from source

Prerequisites: Node.js 22+, pnpm 9+, and the Rust toolchain (standard Tauri requirements).

```sh
pnpm install            # install frontend dependencies

pnpm tauri dev          # run the desktop app in dev mode
pnpm tauri build        # package the desktop app
```

CLI build, quality checks, and tests:

```sh
cargo build --release -p papr-cli   # build the CLI

# Frontend checks & tests (CI parity)
pnpm check                          # Biome lint + format
pnpm check:tokens                   # design token verification
pnpm build                          # TypeScript type-check + Vite build
pnpm test                           # Vitest frontend tests

# Rust checks & tests (CI parity)
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

## `papr` — Your Feeds, Handed to AI Agents & MCP Clients

`papr` is a command-line companion and MCP server built **for autonomous agents and AI desktop clients**, backed by the exact same `papr-core` library and local SQLite database as the desktop app:

- **Read & Search** — `feeds`, `list` (`--topic`, `--triage`), `read`, hybrid/exact/semantic `search`, `related`, `index`
- **Triage & Organize** — `mark`, `mark-all`, `triage`, `topics`, `extract`, `refresh`
- **Manage & Import** — subscriptions, folders, tags, rules, highlights, newsletters, OPML, `folo import`, `ai status|usage`
- **Sync & Connect** — FreshRSS / Miniflux `sync`, `setup`, `mcp`

Run bare `papr` and it prints your unread dashboard *plus the next useful commands*, so an agent orients with zero manual. Output is [TOON](https://toonformat.dev) — ~40% fewer tokens than JSON — with definitive counts and structured exit codes.

```console
$ papr
unread: 206   starred: 17   later: 0   feeds: 15
articles[10]{id,feed,title,flags,date}:
  3664,V2EX,[Java] 使用 kkRepo 搭建 Maven 私服,unread.star,"2026-06-25"
  ...
help[4]: Run `papr read <id>` to read an article's full text, ...
```

### Run as an MCP server (`stdio` / Streamable HTTP)

```sh
# stdio transport (read-only by default; ideal for Claude Desktop / Cursor / Windsurf)
papr mcp --read-only

# Opt-in write tools (marking articles, tagging, creating highlights, refreshing)
papr mcp --allow-writes

# Streamable HTTP transport (defaults to http://127.0.0.1:14321/mcp)
papr mcp --transport http --host 127.0.0.1 --port 14321
```

You can also start/stop the built-in desktop MCP HTTP server and connect clients interactively from **Settings → Integrations → AI Clients (MCP)**, or wire configs from the CLI:

```sh
papr setup --app mcp               # wire up Claude Desktop / Cursor / Windsurf
papr setup --app all               # wire up MCP clients + SessionStart hooks
papr setup --app mcp --print       # print a copyable JSON config snippet only
```

### Install the Agent Skill — one line

The bundled **[`papr-rss` skill](skills/papr-rss/SKILL.md)** loads *on demand* when an agent recognizes a feed-related task, costing zero context until used:

```sh
npx skills add https://github.com/AmintaCCCP/papr/tree/main/skills/papr-rss
```

### Install the CLI

CLI builds are attached to this repository's **[Releases](https://github.com/AmintaCCCP/papr/releases)** page:

| Platform | How |
| --- | --- |
| **macOS / Linux** | Download `papr-<target>.tar.gz`, unzip, drop `papr` on your `PATH` |
| **Windows** | Download `papr-<target>.zip`, unzip, drop `papr.exe` on your `PATH` |
| **Any** | `cargo build --release -p papr-cli` |

> Full command reference, MCP setup, and agent install options → [docs/cli.md](docs/cli.md)

## Enhancement PR Index

<details>
<summary>Expand for the user-facing enhancement PRs relative to upstream (v0.16.1 baseline)</summary>

| Area | PRs |
| --- | --- |
| AI Clients & MCP server (`stdio` + Streamable HTTP) | [#70](https://github.com/AmintaCCCP/papr/pull/70), [#116](https://github.com/AmintaCCCP/papr/pull/116), [#125](https://github.com/AmintaCCCP/papr/pull/125) |
| Podcast discovery, bilingual subtitles, Episode Guide / Deep Read & ASR | [#124](https://github.com/AmintaCCCP/papr/pull/124), [#129](https://github.com/AmintaCCCP/papr/pull/129) |
| YouTube captions, inline transcript bar, mini-player & native Webview | [#75](https://github.com/AmintaCCCP/papr/pull/75), [#114](https://github.com/AmintaCCCP/papr/pull/114), [#128](https://github.com/AmintaCCCP/papr/pull/128), [#130](https://github.com/AmintaCCCP/papr/pull/130) |
| Reader typography, local font picker, bilingual view, outline, highlights & TTS | [#71](https://github.com/AmintaCCCP/papr/pull/71)–[#74](https://github.com/AmintaCCCP/papr/pull/74), [#77](https://github.com/AmintaCCCP/papr/pull/77), [#108](https://github.com/AmintaCCCP/papr/pull/108)–[#110](https://github.com/AmintaCCCP/papr/pull/110), [#113](https://github.com/AmintaCCCP/papr/pull/113), [#127](https://github.com/AmintaCCCP/papr/pull/127) |
| AI dedup & merge, Topics, AI triage & hybrid semantic search | [#30](https://github.com/AmintaCCCP/papr/pull/30)–[#32](https://github.com/AmintaCCCP/papr/pull/32), [#35](https://github.com/AmintaCCCP/papr/pull/35), [#36](https://github.com/AmintaCCCP/papr/pull/36), [#38](https://github.com/AmintaCCCP/papr/pull/38), [#89](https://github.com/AmintaCCCP/papr/pull/89) |
| Global AI assistant, briefings, Ollama routing & budget guardrails | [#3](https://github.com/AmintaCCCP/papr/pull/3), [#15](https://github.com/AmintaCCCP/papr/pull/15), [#17](https://github.com/AmintaCCCP/papr/pull/17), [#33](https://github.com/AmintaCCCP/papr/pull/33) |
| Discovery, CSS selector HTML feeds & rule engine | [#12](https://github.com/AmintaCCCP/papr/pull/12), [#13](https://github.com/AmintaCCCP/papr/pull/13), [#68](https://github.com/AmintaCCCP/papr/pull/68), [#69](https://github.com/AmintaCCCP/papr/pull/69), [#76](https://github.com/AmintaCCCP/papr/pull/76), [#78](https://github.com/AmintaCCCP/papr/pull/78), [#117](https://github.com/AmintaCCCP/papr/pull/117) |
| Built-in social parsers, local RSSHub & keyless translation | [#2](https://github.com/AmintaCCCP/papr/pull/2), [#4](https://github.com/AmintaCCCP/papr/pull/4)–[#10](https://github.com/AmintaCCCP/papr/pull/10), [#14](https://github.com/AmintaCCCP/papr/pull/14)–[#16](https://github.com/AmintaCCCP/papr/pull/16), [#19](https://github.com/AmintaCCCP/papr/pull/19), [#121](https://github.com/AmintaCCCP/papr/pull/121) |
| Eagle image saving & export integrations | [#1](https://github.com/AmintaCCCP/papr/pull/1), [#31](https://github.com/AmintaCCCP/papr/pull/31), [#126](https://github.com/AmintaCCCP/papr/pull/126) |
| Mobile Web + PWA parity | [#18](https://github.com/AmintaCCCP/papr/pull/18), [#20](https://github.com/AmintaCCCP/papr/pull/20), [#61](https://github.com/AmintaCCCP/papr/pull/61), [#67](https://github.com/AmintaCCCP/papr/pull/67), [#115](https://github.com/AmintaCCCP/papr/pull/115) |
| Browser extension, Command Palette, Folo import & accessibility | [#11](https://github.com/AmintaCCCP/papr/pull/11), [#25](https://github.com/AmintaCCCP/papr/pull/25), [#79](https://github.com/AmintaCCCP/papr/pull/79), [#84](https://github.com/AmintaCCCP/papr/pull/84), [#86](https://github.com/AmintaCCCP/papr/pull/86), [#111](https://github.com/AmintaCCCP/papr/pull/111), [#112](https://github.com/AmintaCCCP/papr/pull/112) |

</details>

## Acknowledgments

This fork is built on upstream [l0ng-ai/papr](https://github.com/l0ng-ai/papr) (MIT), baselined at v0.16.1 — thanks to the upstream author for the excellent foundation.

## License

[MIT](LICENSE)
