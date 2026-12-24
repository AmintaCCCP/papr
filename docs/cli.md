# The `papr` CLI & MCP Server

`papr` is a token-efficient command-line companion and Model Context Protocol (MCP) server for the [Papr](../README.en.md) desktop RSS & podcast reader, built for **autonomous agents** and **AI desktop clients**.
It reads the same local SQLite database the app maintains — through the shared `papr-core` crate, so its queries, migrations, hybrid search, and feed parsing never drift from the desktop — letting an agent catch you up on your feeds, search your library, triage unread items, and pull new posts, all without a GUI.

## Agent-facing ergonomics

- **[TOON](https://toonformat.dev) on stdout** — ~40% fewer tokens than JSON, encoded by the official [`toon-format`](https://crates.io/crates/toon-format) crate, so quoting and tabular layout follow the spec exactly (`--json` is also available on `search`, `related`, and `ai usage`).
- **Minimal schemas** — lists return an id, a title, and a status, not 12 columns; `papr list --fields author,url,snippet,type,feed_id,published` adds more on demand.
- **Truncated long text** — article bodies preview by default; `--full` for all.
- **Pre-computed aggregates** — every list states a definitive `count: N of M`.
- **Definitive empty states** — a zero is stated, never an ambiguous blank.
- **Idempotent mutations** — re-marking something already read is a no-op (exit 0).
- **Structured errors on stdout** + exit codes (`0` ok/no-op, `1` runtime, `2` usage).
- **Diagnostics on stderr** — progress never pollutes the data stream.

Run it with no arguments to see live state and the next useful commands:

```sh
$ papr
bin: ~/.local/bin/papr
description: Read, search and triage your Papr RSS feeds from the shell.
db: ~/Library/Application Support/com.thomas.papr/papr.db
unread: 206
starred: 17
later: 0
feeds: 15
articles[10]{id,feed,title,flags,date}:
  3664,V2EX,[Java] 使用 kkRepo 搭建 Maven 私服,unread.star,"2026-06-25"
  ...
help[4]: Run `papr read <id>` to read an article's full text,...
```

## Install

**Prebuilt binary** — download `papr-<target>.tar.gz` (`.zip` on Windows) from the [latest release](https://github.com/AmintaCCCP/papr/releases/latest), unpack it, and drop `papr` anywhere on your `PATH`.

**Verify release archive** — download `SHA256SUMS.txt` alongside your `papr-<target>` archive and verify both its SHA-256 checksum and GitHub SLSA build provenance:

```sh
# Linux
sha256sum -c SHA256SUMS.txt --ignore-missing

# macOS
shasum -a 256 -c SHA256SUMS.txt --ignore-missing

# Build provenance (requires GitHub CLI)
gh attestation verify papr-<target>.tar.gz --repo AmintaCCCP/papr
```

**From source:**

```sh
cargo build --release -p papr-cli      # produces target/release/papr
cp target/release/papr ~/.local/bin/   # or anywhere on PATH
```

## MCP Server (`stdio` & Streamable HTTP)

`papr mcp` exposes your local Papr library over JSON-RPC 2.0 Model Context Protocol:

```sh
# stdio transport (default, read-only)
papr mcp --read-only

# Enable write tools (marking articles, creating highlights, tagging, refreshing)
papr mcp --allow-writes

# Streamable HTTP transport (POST/GET/DELETE/OPTIONS /mcp, default http://127.0.0.1:14321/mcp)
papr mcp --transport http --host 127.0.0.1 --port 14321
```

### Transports & security

- **`stdio` (default)**: newline-delimited JSON-RPC 2.0 on stdin/stdout; diagnostics and refresh progress go strictly to stderr.
- **Streamable HTTP (`--transport http`)**: serves `POST`, `GET` (SSE streaming), `DELETE`, and `OPTIONS` at `/mcp` (default `http://127.0.0.1:14321/mcp`) with `Mcp-Session-Id` session management. It binds to loopback (`127.0.0.1`) by default and enforces strict `Host` and `Origin` validation to protect against DNS rebinding.
- **Read-only by default**: without `--allow-writes`, write tools are omitted from `tools/list`, write tool calls are rejected with JSON-RPC error `-32001`, and SQLite connections are opened with `PRAGMA query_only = true`.
- You can also toggle the built-in desktop MCP HTTP server and connect clients interactively in **Settings → Integrations → AI Clients (MCP)**.

### MCP Tools (17)

**Read-only tools (13 — always available):**

| Tool | Purpose |
| --- | --- |
| `list_feeds` | List subscribed feeds grouped by folder with per-feed unread counts |
| `list_articles` | List articles (defaults to unread; filter by feed, folder, tag, topic, starred, read_later, triage) |
| `read_article` | Read one (`id`) or several (`ids`) articles as plain text (`full: true` for untruncated text) |
| `search_articles` | Search articles (`mode`: `hybrid`, `exact`, or `semantic`) |
| `related_articles` | Find related articles from cached embeddings |
| `list_topics` | List followed topic swimlanes with match/unread counts, milestones, and seed tags |
| `get_topic_health` | Inspect a topic's match distribution and top contributing tags |
| `get_topic_timeline` | Get a topic's matched articles grouped by day plus pinned milestones |
| `list_briefings` | List saved AI daily/periodic briefings with metadata and preview |
| `get_briefing` | Read a saved AI briefing by `id` (or the latest when omitted) |
| `list_highlights` | List saved highlights and notes (optionally filtered by `article_id`) |
| `list_tags` | List all tags with article counts |
| `get_stats` | Overview counts (unread, starred, read_later, feeds, articles) |

**Write tools (4 — require `--allow-writes`):**

| Tool | Purpose |
| --- | --- |
| `mark_articles` | Change state on article IDs (`read`, `unread`, `star`, `unstar`, `later`, `unlater`) |
| `create_highlight` | Create a highlight (`quote`, optional `note` and `color`: `yellow`\|`green`\|`blue`\|`pink`) |
| `attach_tag` | Attach (or `detach: true`) a tag by `tag_id` or `tag_name` |
| `refresh_feeds` | Fetch new articles over the network for all feeds, a `feed_id`, or a `folder_id` (mutually exclusive; includes RSS, newsletters, and `<db_dir>/scripts` custom script feeds) |

### MCP Resources & Templates (8)

**Static resources (5):** `papr://overview`, `papr://feeds`, `papr://topics`, `papr://briefings/latest`, `papr://highlights`.

**Resource templates (3):** `papr://article/{id}`, `papr://briefing/{id}`, `papr://feed/{id}`.

## Giving an agent access

**Option 1: Interactive MCP / Hook setup (`papr setup`).** Wire up MCP client stdio configs (**Claude Desktop, Cursor, Windsurf**) and/or ambient SessionStart hooks (**Claude Code, Codex, OpenCode**):

```sh
papr setup --app all               # all MCP clients + SessionStart hooks (default)
papr setup --app mcp               # Claude Desktop, Cursor, Windsurf (stdio)
papr setup --app mcp --allow-writes
papr setup --app mcp --print       # print a copyable stdio JSON snippet without editing files
papr setup --app claude-desktop    # single MCP client: claude-desktop | cursor | windsurf
papr setup --app claude            # single SessionStart hook: claude | codex | opencode
```

All 8 `--app` targets: `all`, `claude`, `codex`, `opencode`, `mcp`, `claude-desktop`, `cursor`, `windsurf`.

> **CLI `stdio` vs. Desktop Streamable HTTP configuration:** The CLI `papr setup` command only prints and writes `stdio` MCP entries (and SessionStart hooks for `claude`, `codex`, and `opencode`, which do not support HTTP transport). To connect an MCP client (Claude Desktop, Cursor, Windsurf) over Streamable HTTP instead, configure it in **Settings → Integrations → AI Clients (MCP)** in the desktop app or add an HTTP entry manually:
>
> ```json
> {
>   "mcpServers": {
>     "papr": {
>       "type": "http",
>       "url": "http://127.0.0.1:14321/mcp"
>     }
>   }
> }
> ```

**Option 2: On-demand Agent Skill.** The bundled [`skills/papr-rss`](../skills/papr-rss/SKILL.md) skill loads **on demand** when an agent recognizes a feed-related task, costing zero context until used:

```sh
npx skills add https://github.com/AmintaCCCP/papr/tree/main/skills/papr-rss
```

> Note: SessionStart hooks inject your unread dashboard at the start of every conversation (useful for a dedicated reading/news assistant), whereas the on-demand skill and MCP server incur zero context cost until invoked.

## Command reference

| Area | Commands |
| --- | --- |
| Read & Search | `papr`, `feeds`, `list` (`--topic`, `--triage`), `read`, `search` (`--mode hybrid\|exact\|semantic`), `related`, `index` (`status\|rebuild`) |
| Triage & Topics | `mark`, `mark-all`, `triage` (`status\|run\|rescue`; uses the shared 4-layer criteria & adaptive low-score revote and emits `budget_paused` / `remaining` in TOON when paused by AI budget), `topics` (`list\|create\|health\|timeline\|pin`), `extract` (pure-Rust 5-stage native `extract_article` full text & YouTube transcripts; no JS runtime — optional `webxtract` fallback is desktop-only), `refresh` (`--feed <id>` \| `--folder <id>`; RSS, newsletters & `<db_dir>/scripts` custom script feeds) |
| Subscriptions | `subscribe`, `unsubscribe`, `feed` (`rename\|move\|interval`), `folder` (`create\|rename\|delete`), `folders`, `opml` (`import\|export`), `folo import` |
| Organize | `tags`, `tag` (`create\|rename\|color\|delete\|add\|remove`), `rules`, `rule` (`create` with `--field title\|author\|content\|any\|url`, `--action skip\|read\|star\|rewrite\|translate\|summarize\|fulltext\|open_original`, `--feed <id>`, `--rewrite FROM::TO`; `delete\|enable\|disable`), `highlights`, `highlight` (`create\|note\|color\|delete`) |
| Newsletters | `newsletters`, `newsletter` (`add\|remove`) |
| AI & Budget | `ai` (`status\|usage [--days 30] [--json]`) |
| Sync | `sync` (`status`, `connect --url --user --password [--provider freshrss\|miniflux]`, `disconnect --yes`, `run`) |
| Agent & MCP | `mcp` (`--read-only\|--allow-writes`, `--transport stdio\|http`, `--host`, `--port`), `setup` (`--app all\|claude\|codex\|opencode\|mcp\|claude-desktop\|cursor\|windsurf`, `--print`, `--allow-writes`) |
| System | `settings`, `stats`, `admin` |

Every command supports `--help`. Point at a non-default database with `--db <path>` or the `PAPR_DB` environment variable.
