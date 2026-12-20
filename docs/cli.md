# The `papr` CLI & MCP Server

`papr` is a token-efficient command-line companion and Model Context Protocol (MCP) server for the [Papr](../README.en.md) desktop RSS & podcast reader, built for **autonomous agents** and **AI desktop clients**.
It reads the same local SQLite database the app maintains — through the shared `papr-core` crate, so its queries, migrations, hybrid search, and feed parsing never drift from the desktop — letting an agent catch you up on your feeds, search your library, triage unread items, and pull new posts, all without a GUI.

## Agent-facing ergonomics

- **[TOON](https://toonformat.dev) on stdout** — ~40% fewer tokens than JSON, encoded by the official [`toon-format`](https://crates.io/crates/toon-format) crate, so quoting and tabular layout follow the spec exactly (`--json` is also available on `search` / `related`).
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

# Streamable HTTP transport (POST/GET/DELETE /mcp, default http://127.0.0.1:14321/mcp)
papr mcp --transport http --host 127.0.0.1 --port 14321
```

Streamable HTTP binds to loopback (`127.0.0.1`) by default and enforces strict `Host` and `Origin` validation to protect against DNS rebinding. You can also toggle the built-in desktop MCP HTTP server and connect clients interactively in **Settings → Integrations → AI Clients (MCP)**.

## Giving an agent access

**Option 1: Interactive MCP / Hook setup (`papr setup`).** Wire up MCP client configs (**Claude Desktop, Cursor, Windsurf**) and/or ambient SessionStart hooks (**Claude Code, Codex, OpenCode**):

```sh
papr setup --app mcp               # Claude Desktop, Cursor, Windsurf
papr setup --app mcp --allow-writes
papr setup --app mcp --print       # print a copyable JSON snippet without editing files
papr setup --app all               # all MCP clients + SessionStart hooks
papr setup --app claude            # Claude Code SessionStart hook only
```

**Option 2: On-demand Agent Skill.** The bundled [`skills/papr-rss`](../skills/papr-rss/SKILL.md) skill loads **on demand** when an agent recognizes a feed-related task, costing zero context until used:

```sh
npx skills add https://github.com/AmintaCCCP/papr/tree/main/skills/papr-rss
```

> Note: SessionStart hooks inject your unread dashboard at the start of every conversation (useful for a dedicated reading/news assistant), whereas the on-demand skill and MCP server incur zero context cost until invoked.

## Command reference

| Area | Commands |
| --- | --- |
| Read & Search | `papr`, `feeds`, `list` (`--topic`, `--triage`), `read`, `search` (`--mode hybrid\|exact\|semantic`), `related`, `index` (`status\|rebuild`) |
| Triage & Topics | `mark`, `mark-all`, `triage` (`status\|run\|rescue`), `topics` (`list\|create\|health\|timeline\|pin`), `extract`, `refresh` |
| Subscriptions | `subscribe`, `unsubscribe`, `feed`, `folder`, `folders`, `opml`, `folo import` |
| Organize | `tags`, `tag`, `rules`, `rule`, `highlights`, `highlight` |
| Newsletters | `newsletters`, `newsletter add/remove` |
| AI & Budget | `ai` (`status\|usage`) |
| Sync | `sync status/connect/disconnect/run` (FreshRSS / Miniflux) |
| Agent & MCP | `mcp` (`--read-only\|--allow-writes`, `--transport stdio\|http`, `--host`, `--port`), `setup` |
| System | `settings`, `stats`, `admin` |

Every command supports `--help`. Point at a non-default database with `--db <path>` or the `PAPR_DB` environment variable.
