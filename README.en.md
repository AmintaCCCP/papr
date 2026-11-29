[简体中文](README.md) | [English](README.en.md)

<div align="center">

<img src="docs/logo.svg" alt="Papr" width="96" height="96" />

# Papr

**A local-first RSS reader, built for reading in the AI era.**

Upstream [l0ng-ai/papr](https://github.com/l0ng-ai/papr) went dormant after v0.16.1; **this fork keeps actively building on the same baseline** — AI dedup & merge, daily briefings, a global AI assistant, a rule engine, native social parsers, a local RSSHub engine, keyless translation, mobile PWA, and one-click export.

<p>
  <img src="https://img.shields.io/badge/Data_Storage-100%25_Local-2ea44f?style=flat&logo=sqlite&logoColor=white" alt="100% Local Data" />
  <img src="https://img.shields.io/badge/AI-Multi--Model-0969da?style=flat&logo=openai&logoColor=white" alt="Multi-Model AI" />
  <img src="https://img.shields.io/badge/Platform-macOS_%7C_Windows_%7C_Linux-6e40c9?style=flat&logo=rust&logoColor=white" alt="All Platforms" />
  <a href="https://linux.do"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg?logo=data:image/svg%2bxml;base64,DQo8c3ZnIHhtbG5zPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyIgd2lkdGg9IjEwMCIgaGVpZ2h0PSIxMDAiPjxwYXRoIGQ9Ik00Ni44Mi0uMDU1aDYuMjVxMjMuOTY5IDIuMDYyIDM4IDIxLjQyNmM1LjI1OCA3LjY3NiA4LjIxNSAxNi4xNTYgOC44NzUgMjUuNDV2Ni4yNXEtMi4wNjQgMjMuOTY4LTIxLjQzIDM4LTExLjUxMiA3Ljg4NS0yNS40NDUgOC44NzRoLTYuMjVxLTIzLjk3LTIuMDY0LTM4LjAwNC0yMS40M1EuOTcxIDY3LjA1Ni0uMDU0IDUzLjE4di02LjQ3M0MxLjM2MiAzMC43ODEgOC41MDMgMTguMTQ4IDIxLjM3IDguODE3IDI5LjA0NyAzLjU2MiAzNy41MjcuNjA0IDQ2LjgyMS0uMDU2IiBzdHlsZT0ic3Ryb2tlOm5vbmU7ZmlsbC1ydWxlOmV2ZW5vZGQ7ZmlsbDojZWNlY2VjO2ZpbGwtb3BhY2l0eToxIi8+PHBhdGggZD0iTTQ3LjI2NiAyLjk1N3EyMi41My0uNjUgMzcuNzc3IDE1LjczOGE0OS43IDQ5LjcgMCAwIDEgNi44NjcgMTAuMTU3cS00MS45NjQuMjIyLTgzLjkzIDAgOS43NS0xOC42MTYgMzAuMDI0LTI0LjM4N2E2MSA2MSAwIDAgMSA5LjI2Mi0xLjUwOCIgc3R5bGU9InN0cm9rZTpub25lO2ZpbGwtcnVsZTpldmVub2RkO2ZpbGw6IzE5MTkxOTtmaWxsLW9wYWNpdHk6MSIvPjxwYXRoIGQ9Ik03Ljk4IDcwLjkyNmMyNy45NzctLjAzNSA1NS45NTQgMCA4My45My4xMTNRODMuNDI2IDg3LjQ3MyA2Ni4xMyA5NC4wODZxLTE4LjgxIDYuNTQ0LTM2LjgzMi0xLjg5OC0xNC4yMDMtNy4wOS0yMS4zMTctMjEuMjYyIiBzdHlsZT0ic3Ryb2tlOm5vbmU7ZmlsbC1ydWxlOmV2ZW5vZGQ7ZmlsbDojZjlhZjAwO2ZpbGwtb3BhY2l0eToxIi8+PC9zdmc+" alt="LINUX DO" /></a>
</p>

<img src="assets/screenshot/aiMerge.png" alt="AI Dedup: smart merge of similar articles" width="880" />

</div>

> [!NOTE]
> **Fork Notice**: This repository is a personal fork of [Papr](https://github.com/l0ng-ai/papr), built on upstream v0.16.1 as a self-hosted, independent alternative to premium features of paid readers such as Folo. You are welcome to use, fork, and adapt it for your own workflow. **This fork is maintained for personal use only — external issues and pull requests are not accepted.** For general bugs or feature suggestions, please head to the upstream repository [l0ng-ai/papr](https://github.com/l0ng-ai/papr).

## What is Papr

Two front-ends sharing **one local SQLite database** — your data never leaves your machine, no account, no cloud:

- **A desktop reader** — fast, native, offline-first (Tauri + Rust + React).
- **The `papr` CLI** — lets AI agents (Claude Code, Codex, …) drive your feeds straight from the shell. [Jump to it ↓](#papr--your-feeds-handed-to-your-agent)

Inherited from upstream, out of the box: feeds & folders (OPML), Smart Views, auto-tagging, full-text extraction, inline AI summary / ask-the-article / digest, an audio player, FreshRSS / Miniflux / Google Reader sync, link-based dedup, a browser extension, and the agent-facing `papr-cli`.

**On top of that baseline, this fork adds the following.**

## Fork Enhancements

The core enhancements over upstream, following the storyline "subscribe → read → AI → multi-device & export" (each item cites its PR as evidence):

### 🧩 1. AI Dedup — Smart Merge of Similar Articles ([#30](https://github.com/AmintaCCCP/papr/pull/30))

- Run a two-stage LLM pipeline (cluster first, merge second) that collapses similar unread articles into one lossless long-form piece — no information dropped.
- Mark the original articles as read automatically once merged, and undo merges per article or revert an entire batch.
- Follow embedded `papr://` citations back to any source article, with the back-stack and scroll position preserved.
- Complement upstream's link-based Smart Dedup with semantic deduplication for "same story, different outlets".

*The hero image above shows this feature.*

### 📰 2. AI Briefing ([#17](https://github.com/AmintaCCCP/papr/pull/17), [#3](https://github.com/AmintaCCCP/papr/pull/3))

- Generate structured briefings for the last **24 hours / 3 days / 7 days**, auto-grouped by topic, with clickable citations back to the source articles.
- Scope each briefing freely: everything, a single feed, or a whole folder; revisit past briefings anytime.
- Hand the entire briefing to the global AI assistant with one click (**Follow up**).
- Get a fully reworked inline AI summary card and a visual prompt editor ([#3](https://github.com/AmintaCCCP/papr/pull/3)), plus **Ask AI** on any text selection in the reader ([#15](https://github.com/AmintaCCCP/papr/pull/15)).

<p align="center">
  <img src="assets/screenshot/aiBriefing.png" alt="AI Briefing" width="840" />
</p>

### 🤖 3. AI Assistant — Global Sidebar ([#17](https://github.com/AmintaCCCP/papr/pull/17))

- Keep a persistent AI sidebar on the right that goes beyond the current article: read-only retrieval tools search across your subscriptions, folders, tags, highlights, and notes.
- Attach context explicitly with `+ Context`: scope exactly what the model can see, by feed / folder / tag.
- Summarize whole timeline batches in one pass.

<table>
  <tr>
    <td width="50%"><img src="assets/screenshot/copilot.png" alt="Global AI Assistant sidebar" /></td>
    <td width="50%"><img src="assets/screenshot/summaryTimeline.png" alt="Timeline batch summary" /></td>
  </tr>
</table>

### ⚙️ 4. Rule Engine — When / Then Automation ([#12](https://github.com/AmintaCCCP/papr/pull/12), [#13](https://github.com/AmintaCCCP/papr/pull/13))

- Compose rules from AND / OR condition groups across title, author, content, URL, or any field, with full regex support.
- Rewrite text: apply exact replacements to matched titles / summaries / bodies, with backfill over existing articles.
- Trigger open-time actions — auto-translate, auto-summarize, auto full-text, or open the original — the moment a matched article opens.

<p align="center">
  <img src="assets/screenshot/rule.png" alt="When/Then rule engine with open-time actions" width="760" />
</p>

### 📡 5. Built-in Parsers & Fetch Hardening ([#5](https://github.com/AmintaCCCP/papr/pull/5), [#10](https://github.com/AmintaCCCP/papr/pull/10), [#14](https://github.com/AmintaCCCP/papr/pull/14), [#15](https://github.com/AmintaCCCP/papr/pull/15), [#9](https://github.com/AmintaCCCP/papr/pull/9), [#16](https://github.com/AmintaCCCP/papr/pull/16))

- Parse X (Twitter) natively via the official GraphQL API — tweet cards, videos, retweets / quotes, pinned tweets, and full-text X long-form Articles.
- Parse Xiaohongshu (RED) natively — anonymous mode works without cookies; an optional login cookie unlocks full text, image sets, and videos.
- Parse Kuaishou natively over its live GraphQL endpoint, with cookie support and clear risk-control diagnostics.
- Harden fetching: per-site serial requests with jittered pacing, rustls + browser User-Agent + WAF cookie-challenge fallback for the stubborn feeds.

<p align="center">
  <img src="assets/screenshot/scraper.png" alt="Built-in parsers and fetch hardening" width="760" />
</p>

### 🌐 6. Local RSSHub Engine & Route Marketplace ([#6](https://github.com/AmintaCCCP/papr/pull/6), [#7](https://github.com/AmintaCCCP/papr/pull/7), [#8](https://github.com/AmintaCCCP/papr/pull/8), [#19](https://github.com/AmintaCCCP/papr/pull/19))

- Install `rsshub@latest` live via Bun + npm with one-click updates — replacing the stale prebuilt CI engine and public-instance rate limits.
- Switch between **standard** and **browser** modes: the latter bundles a headless Chromium, so anti-bot routes run without a system Chrome.
- Browse an offline marketplace of **4,000+ routes** with search, category filters, pre-filled parameter forms, and one-click test / install / subscribe.
- Configure the npm China mirror out of the box for smooth installs in mainland China.

<p align="center">
  <img src="assets/screenshot/rsshub.png" alt="Local RSSHub engine and route marketplace" width="760" />
</p>

### 🌍 7. Keyless Full-Text Translation ([#4](https://github.com/AmintaCCCP/papr/pull/4), [#2](https://github.com/AmintaCCCP/papr/pull/2), [#9](https://github.com/AmintaCCCP/papr/pull/9))

- Translate through Google's batch endpoint, the Bing / Edge keyless API, or DeepSeek — no API keys required.
- Translate both titles and bodies; enable per-feed auto-translation for hands-free reading.

<p align="center">
  <img src="assets/screenshot/translate.png" alt="Keyless full-text translation" width="760" />
</p>

### 📱 8. Mobile Web + PWA ([#18](https://github.com/AmintaCCCP/papr/pull/18), [#20](https://github.com/AmintaCCCP/papr/pull/20))

- Start the LAN web server on your desktop and pair your phone via QR code + token — reading and writing straight against the same local database, with no cloud relay.
- Add to the iPhone home screen (PWA) and get a mobile bottom toolbar: translate, summarize, save, copy link, open in browser, and export integrations.

<p align="center">
  <img src="assets/screenshot/mobile.png" alt="Mobile web reader and PWA" width="760" />
</p>

### 📤 9. One-Click Export & Integrations ([#1](https://github.com/AmintaCCCP/papr/pull/1))

- Send articles to **Cubox, Readwise Reader, Instapaper, Outline, Readeck, Zotero, and Obsidian** straight from the toolbar.
- Build custom webhooks and URL schemes with full HTTP method support, custom headers, and 8 template variables — optionally attaching the AI summary as the description, generated on demand.

<p align="center">
  <img src="assets/screenshot/integration.png" alt="One-click export and integrations" width="760" />
</p>

### 📥 10. Folo Shared-List Import ([#11](https://github.com/AmintaCCCP/papr/pull/11))

- Import shared Folo lists with one CLI command, `papr folo import <share-link>`, previewing and batch-importing them into a folder.
- Auto-rewrite `rsshub://twitter/user/*` routes to the native X parser so imported feeds just work.

### ✨ 11. UX & Engineering ([#25](https://github.com/AmintaCCCP/papr/pull/25), [#21](https://github.com/AmintaCCCP/papr/pull/21), and the dependency-security series #22–#24, #26–#29)

- Polish five UX details ([#25](https://github.com/AmintaCCCP/papr/pull/25)): list scroll retention, briefing typography, Folo-style empty states, mobile quick switching, and updates pointed at this repository.
- Speed up and harden CI ([#21](https://github.com/AmintaCCCP/papr/pull/21)); clear dependency-security debt (#22–#24, #26–#29, incl. rustls 0.23.46, ammonia 4.1.4).

## Fork vs Upstream

This fork fully inherits every upstream capability; the table below summarizes the key differences:

| Capability | Upstream l0ng-ai/papr | This fork |
| --- | --- | --- |
| Desktop reader, Smart Views, auto-tagging, full-text extraction, audio player, sync, CLI, browser extension | ✅ | ✅ fully inherited |
| Inline AI summary / ask-the-article / digest | ✅ | ✅ plus a reworked summary card ([#3](https://github.com/AmintaCCCP/papr/pull/3)) |
| AI dedup & merge (semantic, LLM) | ❌ (link-based dedup only) | ✅ [#30](https://github.com/AmintaCCCP/papr/pull/30) |
| AI Briefing page (time windows / scope / topics / history / follow-up) | ⚠️ partial (basic digest) | ✅ [#17](https://github.com/AmintaCCCP/papr/pull/17), [#3](https://github.com/AmintaCCCP/papr/pull/3) |
| Global AI assistant sidebar (cross-library retrieval) | ⚠️ partial (current article only) | ✅ [#17](https://github.com/AmintaCCCP/papr/pull/17) |
| When / Then rule engine + open-time actions | ❌ | ✅ [#12](https://github.com/AmintaCCCP/papr/pull/12), [#13](https://github.com/AmintaCCCP/papr/pull/13) |
| Built-in X / Xiaohongshu / Kuaishou parsers | ❌ | ✅ [#5](https://github.com/AmintaCCCP/papr/pull/5), [#10](https://github.com/AmintaCCCP/papr/pull/10), [#14](https://github.com/AmintaCCCP/papr/pull/14), [#15](https://github.com/AmintaCCCP/papr/pull/15) |
| Local RSSHub engine + route marketplace | ❌ | ✅ [#6](https://github.com/AmintaCCCP/papr/pull/6), [#7](https://github.com/AmintaCCCP/papr/pull/7), [#8](https://github.com/AmintaCCCP/papr/pull/8), [#19](https://github.com/AmintaCCCP/papr/pull/19) |
| Keyless translation + per-feed auto-translate | ⚠️ partial (basic translation, flaky keyless channels) | ✅ [#2](https://github.com/AmintaCCCP/papr/pull/2), [#4](https://github.com/AmintaCCCP/papr/pull/4), [#9](https://github.com/AmintaCCCP/papr/pull/9) |
| LAN mobile web + PWA | ❌ | ✅ [#18](https://github.com/AmintaCCCP/papr/pull/18), [#20](https://github.com/AmintaCCCP/papr/pull/20) |
| Export integrations (Cubox / Readwise / … / webhooks) | ❌ | ✅ [#1](https://github.com/AmintaCCCP/papr/pull/1) |
| Folo shared-list import | ❌ | ✅ [#11](https://github.com/AmintaCCCP/papr/pull/11) |

## Install

Official builds are published on this repository's **[Releases](https://github.com/AmintaCCCP/papr/releases)** page:

| Platform | Artifact |
| --- | --- |
| **macOS** | `.dmg` |
| **Windows** | `.msi` |
| **Linux** | `.AppImage` / `.deb` |

> The desktop app ships with built-in auto-update pointed at this repository — install once and future versions arrive automatically.

### Build from source

Prerequisites: Node.js + pnpm and the Rust toolchain (standard Tauri requirements).

```sh
pnpm install            # install frontend dependencies

pnpm tauri dev          # run the desktop app in dev mode
pnpm tauri build        # package the desktop app
```

CLI build and tests:

```sh
cargo build --release -p papr-cli   # build the CLI

pnpm test               # frontend tests
cargo test --workspace  # Rust tests
```

## `papr` — Your Feeds, Handed to Your Agent

This is what makes Papr different. `papr` is a command-line companion built **for autonomous agents** to drive over the shell. Point your agent at it and it can work your feeds with no GUI:

- **Read** — `feeds`, `list`, `read`, full-text `search`
- **Triage** — `mark` read/star/later, `extract` full text, `refresh`
- **Manage** — subscriptions, folders, tags, rules, highlights, OPML, `folo import`
- **Sync** — FreshRSS / Miniflux

Run bare `papr` and it prints your unread dashboard *plus the next useful commands*, so the agent orients with zero manual. Output is [TOON](https://toonformat.dev) — ~40% fewer tokens than JSON — with definitive counts and structured exit codes.

```console
$ papr
unread: 206   starred: 17   later: 0   feeds: 15
articles[10]{id,feed,title,flags,date}:
  3664,V2EX,[Java] 使用 kkRepo 搭建 Maven 私服,unread.star,"2026-06-25"
  ...
help[4]: Run `papr read <id>` to read an article's full text, ...
```

### Hand it to your agent — one line

The bundled **[`papr-rss` skill](skills/papr-rss/SKILL.md)** loads *on demand* when an agent recognizes a feed-related task, so it costs nothing until you use it. Install it with [`skills`](https://github.com/vercel-labs/skills):

```sh
npx skills add https://github.com/AmintaCCCP/papr/tree/main/skills/papr-rss
```

Want the agent *proactively* aware of your feeds every conversation? `papr setup` wires up an ambient SessionStart hook (Claude Code, Codex, OpenCode).

### Install the CLI

CLI builds are attached to this repository's **[Releases](https://github.com/AmintaCCCP/papr/releases)** page:

| Platform | How |
| --- | --- |
| **macOS / Linux** | Download `papr-<target>.tar.gz`, unzip, drop `papr` on your `PATH` |
| **Windows** | Download `papr-<target>.zip`, unzip, drop `papr.exe` on your `PATH` |
| **Any** | `cargo build --release -p papr-cli` |

> Full command reference, agent setup, and install options → [docs/cli.md](docs/cli.md)

## Enhancement PR Index

<details>
<summary>Expand for the full list of enhancement PRs relative to upstream (v0.16.1 baseline)</summary>

| Area | PRs |
| --- | --- |
| AI reading experience & dedup merge | [#3](https://github.com/AmintaCCCP/papr/pull/3), [#15](https://github.com/AmintaCCCP/papr/pull/15), [#30](https://github.com/AmintaCCCP/papr/pull/30) |
| Global AI assistant & briefing | [#17](https://github.com/AmintaCCCP/papr/pull/17) |
| Rule engine | [#12](https://github.com/AmintaCCCP/papr/pull/12), [#13](https://github.com/AmintaCCCP/papr/pull/13) |
| Built-in parsers | [#5](https://github.com/AmintaCCCP/papr/pull/5), [#10](https://github.com/AmintaCCCP/papr/pull/10), [#14](https://github.com/AmintaCCCP/papr/pull/14), [#15](https://github.com/AmintaCCCP/papr/pull/15) |
| Local RSSHub | [#6](https://github.com/AmintaCCCP/papr/pull/6), [#7](https://github.com/AmintaCCCP/papr/pull/7), [#8](https://github.com/AmintaCCCP/papr/pull/8), [#19](https://github.com/AmintaCCCP/papr/pull/19) |
| Fetch & subscription hardening | [#9](https://github.com/AmintaCCCP/papr/pull/9), [#16](https://github.com/AmintaCCCP/papr/pull/16) |
| Translation | [#2](https://github.com/AmintaCCCP/papr/pull/2), [#4](https://github.com/AmintaCCCP/papr/pull/4), [#9](https://github.com/AmintaCCCP/papr/pull/9) |
| Mobile | [#18](https://github.com/AmintaCCCP/papr/pull/18), [#20](https://github.com/AmintaCCCP/papr/pull/20) |
| Export integrations | [#1](https://github.com/AmintaCCCP/papr/pull/1) |
| Folo import | [#11](https://github.com/AmintaCCCP/papr/pull/11) |
| UX polish | [#25](https://github.com/AmintaCCCP/papr/pull/25) |
| CI & dependency security | [#21](https://github.com/AmintaCCCP/papr/pull/21), #22–#24, #26–#29 (rustls 0.23.46, ammonia 4.1.4, …) |

</details>

## Acknowledgments

This fork is built on upstream [l0ng-ai/papr](https://github.com/l0ng-ai/papr) (MIT), baselined at v0.16.1 — thanks to the upstream author for the excellent foundation.

## License

[MIT](LICENSE)
