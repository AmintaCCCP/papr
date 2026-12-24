---
name: papr-rss
description: >-
  Read, search and triage the user's Papr RSS subscriptions from the shell via
  the `papr` CLI. Use when the user wants to catch up on their feeds, find or
  summarize articles they've subscribed to, check what's unread, star/save
  articles, subscribe to a new feed, or pull new posts. Triggers on: "what's in
  my feeds", "any unread RSS", "summarize this feed", "search my subscriptions
  for X", "mark these read", "subscribe to <url>", "refresh my feeds".
---

# Papr RSS CLI

`papr` is a token-efficient, agent-facing CLI over the user's local Papr RSS
database. It emits [TOON](https://toonformat.dev) on stdout (≈40% cheaper than
JSON, via the official `toon-format` encoder), keeps diagnostics on stderr, and
returns structured errors with exit codes (0 success/no-op, 1 runtime, 2 usage). Reads are token-minimal by default;
long article bodies are truncated with a `--full` escape hatch.

Run `papr` with no arguments first — it prints the unread dashboard plus the
most useful next commands, so you can orient without reading a manual.

## Core flow

```sh
papr                        # home: unread/starred counts + recent unread + next steps
papr feeds                  # subscriptions grouped by folder, with unread counts
papr list --feed <id>       # articles in a feed (defaults to unread; --all for read too)
papr list --starred         # smart views: --starred / --later / --tag <id> / --folder <id> / --topic <id>
papr list --fields author,url   # add columns: author,url,snippet,type,feed_id,published
papr read <id> [<id>...]    # plain-text body, truncated; pass several ids to batch
papr read --feed <id> --unread --limit 5   # read a feed's latest unread in one call
papr read <id> --full       # the complete body when truncation hid something
papr search "<query>"       # hybrid search (Porter FTS + CJK trigram + vectors)
papr search "<query>" --mode exact      # keyword only (no model needed)
papr search "<query>" --mode semantic --json
papr related <id>           # related older articles from cached vectors
papr index status           # embedding engine / model readiness / counts
papr index rebuild          # re-embed the library with the configured model
```

## Triage & subscriptions

```sh
papr mark read <id> [<id>...]      # state: read|unread|star|unstar|later|unlater (idempotent)
papr mark-all --feed <id>          # mark a whole view read
papr subscribe <url>               # auto-discovers the feed, inserts it, fetches it
papr refresh [--feed <id> | --folder <id>]   # fetch new articles (RSS, newsletters & <db_dir>/scripts custom script feeds; --feed/--folder are mutually exclusive)
papr extract <id>                  # pure-Rust 5-stage native full-text extractor (extract_article) or YouTube transcript (no JS runtime; webxtract fallback is desktop-only)
```

## Management (mirrors the desktop app)

```sh
papr tags | papr tag create "<name>" | papr tag rename <id> "<name>" | papr tag color <id> <color>
papr tag add <tag_id> <article_id> | papr tag remove <tag_id> <article_id> | papr tag delete <id> --yes
papr folders | papr folder create "<name>" | papr feed move <id> --folder <id>
papr rules | papr rule create "<name>" "<keywords>" [--field title|author|content|any|url] [--action skip|read|star|rewrite|translate|summarize|fulltext|open_original] [--feed <id>] [--rewrite FROM::TO]...
papr highlights [--article <id>] | papr highlight create <article_id> "<quote>"
papr newsletters | papr newsletter add --title .. --host .. --user .. --password ..
papr opml import <file> | papr opml export
papr folo import <share-link-or-id> [--folder <id>] [--token <t>]   # import a shared Folo list's feeds
papr settings get <key> | papr settings set <key> <value>
papr stats
papr ai status | papr ai usage [--days 30] [--json]   # AI routing, Ollama, budget & usage ledger
papr triage status | papr triage run [--limit 40] [--retry-failed] | papr triage rescue <id>   # uses 4-layer criteria + adaptive low-score revote; emits budget_paused & remaining in TOON if paused by budget
papr list --triage low      # review-only slice: all | pick | untriaged | low (never auto-marks read)
```

## Topics (syntopica swimlanes)

```sh
papr topics list                               # list topics with match counts
papr topics create --name "<name>" --tags "ai,mcp"   # tag matching only; the app adds vectors
papr topics health <topic_id> [--days 30]      # top tags, noise suspects, match breakdown
papr topics timeline <topic_id> [--days 14]    # matched articles grouped by day + milestones
papr topics pin <topic_id> <article_id> [--note "<text>"]   # pin an article as a milestone
papr list --topic <id>                         # articles in a topic swimlane
```

## Sync

```sh
papr sync status | papr sync run   # reconcile read/starred + subscriptions with FreshRSS/Miniflux
papr sync connect --url <url> --user <user> --password <pass> [--provider freshrss|miniflux]
papr sync disconnect --yes
```

## MCP Server (`stdio` & Streamable HTTP)

`papr mcp` runs a local Model Context Protocol (MCP) JSON-RPC 2.0 server over
`stdio` (default) or Streamable HTTP (`--transport http`, serving `/mcp` on
`http://127.0.0.1:14321/mcp` by default with `Host`/`Origin` DNS-rebinding
validation, SSE streaming, and `Mcp-Session-Id` sessions). It defaults to
read-only mode (`PRAGMA query_only = true`, write tools hidden from `tools/list`
and rejected with JSON-RPC error `-32001`); pass `--allow-writes` to enable
mutations.

```sh
papr mcp                                       # stdio transport, read-only (default)
papr mcp --read-only                           # explicit read-only mode
papr mcp --allow-writes                        # enable write tools
papr mcp --transport http --host 127.0.0.1 --port 14321   # Streamable HTTP at /mcp
papr setup --app all|claude|codex|opencode|mcp|claude-desktop|cursor|windsurf [--allow-writes] [--print]
```

- **Read-only tools (13):** `list_feeds`, `list_articles`, `read_article`,
  `search_articles`, `related_articles`, `list_topics`, `get_topic_health`,
  `get_topic_timeline`, `list_briefings`, `get_briefing`, `list_highlights`,
  `list_tags`, `get_stats`.
- **Write tools (4, require `--allow-writes`):** `mark_articles`,
  `create_highlight`, `attach_tag`, `refresh_feeds` (also supports
  `<db_dir>/scripts` custom script feeds).
- **Resources (5):** `papr://overview`, `papr://feeds`, `papr://topics`,
  `papr://briefings/latest`, `papr://highlights`.
- **Resource templates (3):** `papr://article/{id}`, `papr://briefing/{id}`,
  `papr://feed/{id}`.
- **Config distinction:** CLI `papr setup` only prints/writes `stdio` MCP
  configs (for `claude-desktop`, `cursor`, `windsurf`, `mcp`) and SessionStart
  hooks (for `claude`, `codex`, `opencode`, which do not support HTTP
  transport). For Streamable HTTP clients, configure via the desktop app's
  **Settings → Integrations → AI Clients (MCP)** or use
  `{"type": "http", "url": "http://127.0.0.1:14321/mcp"}`.

There are no summarize/ask/digest/translate commands: you are the language
model, so read the text with `papr read <id>` (or gather candidates with
`papr search`) and summarize, answer or translate it yourself — no second AI
provider is involved.

Destructive verbs require `--yes`; without it they fail with exit 2 and tell you
the exact command to re-run:

```sh
papr unsubscribe <id> --yes            # delete a feed and its articles
papr admin cleanup <days> --yes        # also: admin vacuum / admin reset
papr folder delete <id> --yes          # likewise tag/rule/highlight delete, newsletter remove
```

## Notes

- Every command takes `--db <path>` (or the `PAPR_DB` env var) if the database
  is not in the desktop app's default location.
- Output is data, not prose. Each list states a definitive total
  (`count: N of M unread`) so you never need to paginate just to learn the size.
- If the answer is "nothing", the command says so explicitly — a zero is an
  answer, not a reason to retry with different flags.
- `papr triage run` shares the desktop app's 4-layer criteria and adaptive
  low-score revote. If TOON output reports `budget_paused: true`, stop retrying
  and report the `remaining` count (or inspect `papr ai usage --json`) instead
  of looping.
- `papr extract <id>` runs the JS-free 5-stage native `extract_article`
  pipeline only; for heavy client-rendered pages that require `webxtract`,
  inform the user to run deep extraction in the desktop app.
- Prefer the ambient SessionStart hook (`papr setup`) so the unread dashboard is
  already in context at the start of a conversation; this skill is the
  lower-overhead alternative that loads only when a feed task comes up.
