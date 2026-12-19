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
papr refresh [--feed <id>]         # fetch new articles over the network (RSS + newsletters)
papr extract <id>                  # fetch & store the cleaned full text of an article
```

## Management (mirrors the desktop app)

```sh
papr tags | papr tag add <tag_id> <article_id> | papr tag create "<name>"
papr folders | papr folder create "<name>" | papr feed move <id> --folder <id>
papr rules | papr rule create "<name>" "<keywords>" --action star
papr highlights [--article <id>] | papr highlight create <article_id> "<quote>"
papr newsletters | papr newsletter add --title .. --host .. --user .. --password ..
papr opml import <file> | papr opml export
papr folo import <share-link-or-id> [--folder <id>] [--token <t>]   # import a shared Folo list's feeds
papr settings get <key> | papr settings set <key> <value>
papr stats
papr ai status | papr ai usage [--days 30] [--json]   # AI routing, Ollama, budget & usage ledger
papr triage status | papr triage run [--limit 40] [--retry-failed] | papr triage rescue <id>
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
```

## MCP Server (Claude Desktop, Cursor, Windsurf)

`papr mcp` runs a local Model Context Protocol (MCP) JSON-RPC 2.0 server over
stdio with no background daemon or TCP port. It defaults to read-only mode so
clients can search, read articles, inspect briefings, topics, and highlights
without mutating the database; pass `--allow-writes` to enable state changes,
highlighting, tagging, and feed refresh.

```sh
papr mcp                            # start stdio MCP server (read-only by default)
papr mcp --read-only                # explicit read-only mode (write tools omitted & rejected)
papr mcp --allow-writes             # enable write tools (mark, highlight, tag, refresh)
papr setup --app cursor             # register MCP config for Cursor (or claude-desktop / windsurf / mcp)
papr setup --print                  # print a copyable mcpServers JSON snippet
```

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
- Prefer the ambient SessionStart hook (`papr setup`) so the unread dashboard is
  already in context at the start of a conversation; this skill is the
  lower-overhead alternative that loads only when a feed task comes up.
