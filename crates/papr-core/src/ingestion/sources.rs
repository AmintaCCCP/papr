//! Multi-source URL normalization (feature F5).
//!
//! Users paste many kinds of links — YouTube channels, subreddits, Mastodon
//! profiles — that are not themselves subscribable feed documents. This module
//! recognizes those patterns and rewrites them to the real feed URL, reporting
//! the resulting [`SourceType`].
//!
//! Everything here is a *pure* function so it can be unit-tested without the
//! network. The one case that genuinely needs a page fetch — resolving a
//! YouTube `@handle` / `/c/` / `/user/` vanity URL to a channel id — is split
//! into a pure HTML-extraction function ([`extract_channel_id`]); the network
//! fetch itself stays in `add_feed`.

use crate::models::SourceType;
use url::Url;

/// Outcome of running a pasted string through [`normalize_source`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Normalized {
    /// The URL was recognized and rewritten to a directly-subscribable feed.
    Feed {
        /// The real feed URL to fetch and store.
        url: String,
        /// The classified source type.
        source_type: SourceType,
    },
    /// The URL is a YouTube vanity link (`@handle`, `/c/Name`, `/user/Name`,
    /// `youtu.be/...`) whose channel id can only be learned by fetching the
    /// page HTML. `add_feed` fetches `page_url`, then calls
    /// [`extract_channel_id`] + [`youtube_feed_url`].
    NeedsYoutubeResolution {
        /// The page to fetch in order to extract the channel id.
        page_url: String,
    },
    /// The URL is a Kuaishou app share short link (`v.kuaishou.com/<token>`)
    /// whose creator id can only be learned by following the redirect.
    /// `add_feed` resolves it, then hands the canonical profile URL to the
    /// parser add flow.
    NeedsKuaishouResolution {
        /// The short link to resolve (redirect-following GET).
        short_url: String,
    },
    /// The URL is an Apple Podcasts link (`podcasts.apple.com/.../id<num>`)
    /// whose RSS `feedUrl` must be looked up via the iTunes Lookup API.
    NeedsApplePodcastsResolution {
        /// Numeric Apple Podcasts show ID.
        id: String,
        /// Optional 2-letter storefront country code extracted from the URL.
        country: Option<String>,
    },
    /// The URL is a Xiaoyuzhou podcast page (`xiaoyuzhoufm.com/podcast/<24-hex>`)
    /// whose metadata and episodes are parsed from SSR `__NEXT_DATA__`.
    NeedsXiaoyuzhouResolution {
        /// Canonical Xiaoyuzhou podcast page URL.
        page_url: String,
    },
    /// Not a recognized special source — hand back to the normal feed /
    /// auto-discovery flow untouched.
    Untouched,
}

/// Inspect a user-pasted URL/string and, if it matches a known source pattern,
/// rewrite it to the subscribable feed URL. Non-matching input is returned as
/// [`Normalized::Untouched`] so the caller's existing discovery flow handles it.
pub fn normalize_source(input: &str) -> Normalized {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Normalized::Untouched;
    }

    // Tolerate a missing scheme (`youtube.com/@x`) — prepend https:// so the
    // URL parser can do host/path matching.
    //
    // `rsshub://` links are checked *before* the URL parse: they are kept
    // verbatim (case and path), never rewritten to an HTTP instance URL.
    if let Some(n) = normalize_rsshub(trimmed) {
        return n;
    }
    let with_scheme = super::discovery::normalize_query_url(trimmed);
    let Ok(url) = Url::parse(&with_scheme) else {
        return Normalized::Untouched;
    };
    let host = url.host_str().unwrap_or("").to_lowercase();
    let path = url.path().to_string();

    if host.ends_with("youtube.com") || host == "youtu.be" || host.ends_with(".youtu.be") {
        return normalize_youtube(&host, &path, &url);
    }
    if host == "reddit.com" || host.ends_with(".reddit.com") {
        if let Some(feed) = normalize_reddit(&path) {
            return Normalized::Feed {
                url: feed,
                source_type: SourceType::Reddit,
            };
        }
    }
    if let Some(feed) = normalize_mastodon(&with_scheme, &path) {
        return Normalized::Feed {
            url: feed,
            source_type: SourceType::Mastodon,
        };
    }
    // X profile URLs route to the built-in X parser — the pattern lives in
    // `parsers::x`; whether that parser is *enabled* is the caller's concern
    // (it needs the settings connection this pure function must not touch).
    if let Some(feed) = super::parsers::x::normalize_x_url(&url) {
        return Normalized::Feed {
            url: feed,
            source_type: SourceType::X,
        };
    }
    // Xiaohongshu profile URLs route to the built-in parser the same way.
    if let Some(feed) = super::parsers::xiaohongshu::normalize_xiaohongshu_url(&url) {
        return Normalized::Feed {
            url: feed,
            source_type: SourceType::Xiaohongshu,
        };
    }
    // Kuaishou: a profile URL routes to its parser; an app share short link
    // needs a redirect follow before the profile URL is even known, so it
    // gets its own resolution outcome (same shape as YouTube vanity links).
    if let Some(feed) = super::parsers::kuaishou::normalize_kuaishou_url(&url) {
        return Normalized::Feed {
            url: feed,
            source_type: SourceType::Kuaishou,
        };
    }
    if super::parsers::kuaishou::is_kuaishou_short_url(&url) {
        return Normalized::NeedsKuaishouResolution {
            short_url: url.to_string(),
        };
    }
    // Podcast platforms: Apple Podcasts, Xiaoyuzhou (小宇宙), Ximalaya (喜马拉雅).
    if let Some(apple) = crate::podcast::parse_apple_podcasts_url(&url) {
        return Normalized::NeedsApplePodcastsResolution {
            id: apple.id,
            country: apple.country,
        };
    }
    if let Some(xyz_id) = crate::podcast::parse_xiaoyuzhou_podcast_id(&url) {
        return Normalized::NeedsXiaoyuzhouResolution {
            page_url: crate::podcast::canonical_xiaoyuzhou_url(&xyz_id),
        };
    }
    if let Some(ximalaya_rss) = crate::podcast::normalize_ximalaya_url(&url) {
        return Normalized::Feed {
            url: ximalaya_rss,
            source_type: SourceType::Podcast,
        };
    }
    // Podcast-specific URL schemes (`podcast://`, `pcast://`, `itpc://`,
    // `feed://`, `feeds://`) normalize to `https://` before feed resolution.
    if let Some(scheme_normalized) = crate::podcast::normalize_podcast_scheme(trimmed) {
        let is_podcast_scheme = ["podcast://", "podcasts://", "pcast://", "itpc://"]
            .iter()
            .any(|s| {
                trimmed
                    .get(..s.len())
                    .is_some_and(|p| p.eq_ignore_ascii_case(s))
            });
        return Normalized::Feed {
            url: scheme_normalized,
            source_type: if is_podcast_scheme {
                SourceType::Podcast
            } else {
                SourceType::Rss
            },
        };
    }
    if let Some(feed) = normalize_bluesky(&host, &path) {
        return Normalized::Feed {
            url: feed,
            source_type: SourceType::Bluesky,
        };
    }
    if let Some(feed) = normalize_github(&host, &path) {
        return Normalized::Feed {
            url: feed,
            source_type: SourceType::Rss,
        };
    }
    if let Some(feed) = normalize_arxiv(&host, &path) {
        return Normalized::Feed {
            url: feed,
            source_type: SourceType::Rss,
        };
    }
    if let Some(feed) = normalize_bilibili(&host, &path) {
        return Normalized::Feed {
            url: feed,
            source_type: SourceType::Rsshub,
        };
    }

    Normalized::Untouched
}

/// Recognize an `rsshub://<route path>` short link and classify it as an
/// RSSHub subscription.
///
/// The link is stored **as typed** (scheme casing and route path preserved —
/// RSSHub paths are case-sensitive), and it is never rewritten to a plain
/// HTTP URL: the route runs through the bundled local engine at refresh time
/// (see `rsshub::engine`), not through a hosted RSSHub instance. Pure, so it
/// is unit-tested without the network; engine availability is the caller's
/// concern.
pub fn normalize_rsshub(input: &str) -> Option<Normalized> {
    let trimmed = input.trim();
    // "rsshub://" is pure ASCII, so byte-slicing past it is safe.
    if !trimmed
        .get(..9)
        .is_some_and(|s| s.eq_ignore_ascii_case("rsshub://"))
    {
        return None;
    }
    if trimmed[9..].trim_matches('/').is_empty() {
        return None;
    }
    Some(Normalized::Feed {
        url: trimmed.to_string(),
        source_type: SourceType::Rsshub,
    })
}

/// Build the canonical YouTube channel feed URL for a `UC…` channel id.
pub fn youtube_feed_url(channel_id: &str) -> String {
    format!("https://www.youtube.com/feeds/videos.xml?channel_id={channel_id}")
}

/// True for the URL-safe id characters YouTube uses in channel/playlist ids:
/// ASCII alphanumerics plus `_` and `-`.
fn is_id_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '-'
}

/// Split a URL path into its non-empty segments.
fn path_segments(path: &str) -> Vec<&str> {
    path.split('/').filter(|s| !s.is_empty()).collect()
}

/// True if `id` looks like a YouTube channel id (`UC` + 22 chars).
fn is_channel_id(id: &str) -> bool {
    id.len() == 24 && id.starts_with("UC") && id.chars().all(is_id_char)
}

/// True if `id` looks like a YouTube playlist id (`PL`, `UU`, `LL`, `FL`, …).
fn is_playlist_id(id: &str) -> bool {
    (id.len() >= 13)
        && id.chars().all(is_id_char)
        && (id.starts_with("PL")
            || id.starts_with("UU")
            || id.starts_with("LL")
            || id.starts_with("FL")
            || id.starts_with("OL"))
}

fn normalize_youtube(host: &str, path: &str, url: &Url) -> Normalized {
    // Already a feed document — leave it for the normal flow.
    if path.contains("/feeds/videos.xml") {
        return Normalized::Untouched;
    }

    // A `playlist?list=PL…` URL has a playlist feed endpoint.
    if path.starts_with("/playlist") {
        if let Some((_, list)) = url.query_pairs().find(|(k, _)| k == "list") {
            if is_playlist_id(&list) {
                return Normalized::Feed {
                    url: format!("https://www.youtube.com/feeds/videos.xml?playlist_id={list}"),
                    source_type: SourceType::Youtube,
                };
            }
        }
    }

    let segments = path_segments(path);

    // `youtube.com/channel/UC…` — the channel id is right there in the path.
    if segments.len() >= 2 && segments[0] == "channel" && is_channel_id(segments[1]) {
        return Normalized::Feed {
            url: youtube_feed_url(segments[1]),
            source_type: SourceType::Youtube,
        };
    }

    // Vanity URLs we can recognize but not resolve without fetching the page:
    //   /@handle      /c/Name      /user/Name
    //   youtu.be/<videoId or handle>
    let is_vanity = segments
        .first()
        .map(|s| s.starts_with('@') || matches!(*s, "c" | "user"))
        .unwrap_or(false);
    let is_short_host = host == "youtu.be" || host.ends_with(".youtu.be");
    if is_vanity || (is_short_host && !segments.is_empty()) {
        return Normalized::NeedsYoutubeResolution {
            page_url: url.as_str().to_string(),
        };
    }

    Normalized::Untouched
}

/// Extract `r/SUBREDDIT` from a Reddit path and build its `.rss` feed URL.
/// Handles `/r/SUB`, `/r/SUB/`, `/r/SUB/top`, `/r/SUB/.rss`, etc.
fn normalize_reddit(path: &str) -> Option<String> {
    let segments = path_segments(path);
    if segments.len() < 2 || segments[0] != "r" {
        return None;
    }
    let sub = segments[1];
    // A subreddit name is alphanumeric + underscore; reject anything else so a
    // post permalink (`/r/SUB/comments/...`) does not become a bogus feed.
    if sub.is_empty() || !sub.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
        return None;
    }
    match segments.get(2).copied() {
        // Bare subreddit (`/r/SUB`, `/r/SUB/`) → its main feed.
        None => Some(format!("https://www.reddit.com/r/{sub}/.rss")),
        // A sub-listing (`/r/SUB/top`) → keep that listing's feed.
        Some(listing @ ("hot" | "new" | "top" | "rising")) => {
            Some(format!("https://www.reddit.com/r/{sub}/{listing}/.rss"))
        }
        // Already a `.rss` URL, or a `.rss` listing — leave for the caller.
        Some(s) if s.ends_with(".rss") => None,
        // Anything else (`/comments/...`, `/wiki/...`) is not a subreddit
        // feed — a post permalink must not become a bogus feed.
        Some(_) => None,
    }
}

/// Recognize a Mastodon profile URL (`https://instance/@user`) and append the
/// `.rss` suffix Mastodon exposes for every account's public timeline.
fn normalize_mastodon(full_url: &str, path: &str) -> Option<String> {
    let segments = path_segments(path);
    // A Mastodon profile is exactly one path segment, starting with `@`.
    if segments.len() != 1 {
        return None;
    }
    let handle = segments[0];
    if !handle.starts_with('@') || handle.len() < 2 {
        return None;
    }
    // Already a `.rss` URL — nothing to do.
    if handle.ends_with(".rss") {
        return None;
    }
    // Reuse the input's scheme + host; just swap the path for `/@user.rss`.
    let base = Url::parse(full_url).ok()?;
    let host = base.host_str()?;
    let scheme = base.scheme();
    Some(format!("{scheme}://{host}/{handle}.rss"))
}

/// Recognize a Bluesky profile URL (`https://bsky.app/profile/<handle>`) and
/// rewrite it to its native `/rss` feed endpoint.
fn normalize_bluesky(host: &str, path: &str) -> Option<String> {
    if host != "bsky.app" && host != "www.bsky.app" {
        return None;
    }
    let segments = path_segments(path);
    // Only bare profile URLs (`/profile/<handle>`). Subpaths like
    // `/profile/<handle>/rss` (already a feed) or `/profile/<handle>/post/<id>`
    // (a single post) are left untouched.
    if segments.len() != 2 || segments[0] != "profile" {
        return None;
    }
    let handle = segments[1].trim_start_matches('@');
    if handle.is_empty()
        || handle.ends_with(".rss")
        || !handle
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':'))
    {
        return None;
    }
    Some(format!("https://bsky.app/profile/{handle}/rss"))
}

/// Top-level GitHub routes that are site pages, not user or organization profiles.
fn is_github_reserved_owner(owner: &str) -> bool {
    matches!(
        owner.to_ascii_lowercase().as_str(),
        "about"
            | "account"
            | "actions"
            | "apps"
            | "blog"
            | "codespaces"
            | "collections"
            | "contact"
            | "copilot"
            | "customer-stories"
            | "dashboard"
            | "developer"
            | "discussions"
            | "downloads"
            | "enterprise"
            | "events"
            | "explore"
            | "features"
            | "feed"
            | "feeds"
            | "gist"
            | "help"
            | "home"
            | "issues"
            | "join"
            | "login"
            | "marketplace"
            | "mobile"
            | "new"
            | "notifications"
            | "oauth"
            | "organizations"
            | "orgs"
            | "pricing"
            | "pulls"
            | "readme"
            | "resources"
            | "search"
            | "security"
            | "session"
            | "settings"
            | "signup"
            | "site"
            | "solutions"
            | "sponsors"
            | "stars"
            | "status"
            | "support"
            | "team"
            | "topics"
            | "trending"
            | "users"
            | "watching"
            | "why-github"
    )
}

fn is_github_owner(owner: &str) -> bool {
    !owner.is_empty()
        && !is_github_reserved_owner(owner)
        && owner
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn is_github_repo(repo: &str) -> bool {
    !repo.is_empty()
        && repo
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// A pasted clone URL (`github.com/<owner>/<repo>.git`) must not carry the
/// `.git` suffix into the `.atom` path — GitHub 404s on `<repo>.git/releases.atom`.
fn github_repo_segment(repo: &str) -> Option<&str> {
    let repo = repo.strip_suffix(".git").unwrap_or(repo);
    is_github_repo(repo).then_some(repo)
}

/// Recognize GitHub user, repository, releases, tags, and commits URLs and
/// rewrite them to their built-in `.atom` feeds.
fn normalize_github(host: &str, path: &str) -> Option<String> {
    if host != "github.com" && host != "www.github.com" {
        return None;
    }
    let lower_path = path.to_ascii_lowercase();
    if lower_path.ends_with(".atom") || lower_path.ends_with(".rss") {
        return None;
    }
    let segments = path_segments(path);
    match segments.as_slice() {
        [owner] if is_github_owner(owner) => Some(format!("https://github.com/{owner}.atom")),
        [owner, repo] if is_github_owner(owner) && is_github_repo(repo) => {
            let repo = github_repo_segment(repo)?;
            Some(format!("https://github.com/{owner}/{repo}/releases.atom"))
        }
        [owner, repo, "releases"] if is_github_owner(owner) && is_github_repo(repo) => {
            let repo = github_repo_segment(repo)?;
            Some(format!("https://github.com/{owner}/{repo}/releases.atom"))
        }
        [owner, repo, "tags"] if is_github_owner(owner) && is_github_repo(repo) => {
            let repo = github_repo_segment(repo)?;
            Some(format!("https://github.com/{owner}/{repo}/tags.atom"))
        }
        [owner, repo, "commits"] if is_github_owner(owner) && is_github_repo(repo) => {
            let repo = github_repo_segment(repo)?;
            Some(format!("https://github.com/{owner}/{repo}/commits.atom"))
        }
        [owner, repo, "commits", rest @ ..]
            if !rest.is_empty() && is_github_owner(owner) && is_github_repo(repo) =>
        {
            let repo = github_repo_segment(repo)?;
            let branch = rest.join("/");
            Some(format!(
                "https://github.com/{owner}/{repo}/commits/{branch}.atom"
            ))
        }
        _ => None,
    }
}

/// Recognize an ArXiv category listing URL (`arxiv.org/list/<category>`,
/// optionally followed by `/recent` or `/new`) and rewrite it to its RSS feed.
fn normalize_arxiv(host: &str, path: &str) -> Option<String> {
    if host != "arxiv.org" && host != "www.arxiv.org" {
        return None;
    }
    let segments = path_segments(path);
    let category = match segments.as_slice() {
        ["list", cat] | ["list", cat, "recent"] | ["list", cat, "new"] => *cat,
        _ => return None,
    };
    if category.is_empty()
        || !category
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        || !category.chars().any(|c| c.is_ascii_alphabetic())
    {
        return None;
    }
    Some(format!("https://rss.arxiv.org/rss/{category}"))
}

fn is_bilibili_uid(uid: &str) -> bool {
    !uid.is_empty() && uid.bytes().all(|b| b.is_ascii_digit())
}

/// Recognize Bilibili creator space URLs (`space.bilibili.com/<uid>` with
/// optional `/video` or `/dynamic`, and `m.bilibili.com/space/<uid>`) and
/// rewrite them to the corresponding local RSSHub route.
fn normalize_bilibili(host: &str, path: &str) -> Option<String> {
    let segments = path_segments(path);
    let (uid, kind) = if host == "space.bilibili.com" {
        match segments.as_slice() {
            [uid] | [uid, "video"] => (*uid, "video"),
            [uid, "dynamic"] => (*uid, "dynamic"),
            _ => return None,
        }
    } else if host == "m.bilibili.com" {
        match segments.as_slice() {
            ["space", uid] | ["space", uid, "video"] => (*uid, "video"),
            ["space", uid, "dynamic"] => (*uid, "dynamic"),
            _ => return None,
        }
    } else {
        return None;
    };
    if !is_bilibili_uid(uid) {
        return None;
    }
    Some(format!("rsshub:///bilibili/user/{kind}/{uid}"))
}

/// Pull a YouTube channel id (`UC…`) out of a channel page's HTML.
///
/// Pure and network-free: `add_feed` fetches the page, this parses it.
///
/// Source order matters for *correctness*, not just coverage. A channel page's
/// HTML embeds many `channelId` values — recommended channels, the uploader of
/// every thumbnail in the sidebar, comment authors — and they often appear
/// *before* the page's own id. Picking the first `"channelId"` blindly would
/// subscribe the user to the wrong channel. So the authoritative,
/// page-owner-specific signals are tried first:
///
/// 1. `"externalId"` / `"externalChannelId"` — YouTube's own metadata keys for
///    *this* channel; never used for sidebar/recommended entries.
/// 2. `<link rel="canonical" href=".../channel/UC…">` — the `<head>` canonical
///    URL always points at the page's own channel.
/// 3. The `og:url` (or any) bare `/channel/UC…` substring.
/// 4. Only as a last resort, the ambiguous plain `"channelId"` JSON key.
///
/// Returns `None` if no id can be found.
pub fn extract_channel_id(html: &str) -> Option<String> {
    // 1. Owner-specific metadata keys — unambiguous, so tried first.
    for key in ["\"externalId\":\"", "\"externalChannelId\":\""] {
        if let Some(id) = find_after(html, key, '"') {
            if is_channel_id(&id) {
                return Some(id);
            }
        }
    }

    // 2. <link rel="canonical" href="https://www.youtube.com/channel/UC...">
    if let Some(id) = canonical_channel_id(html) {
        return Some(id);
    }

    // 3. A bare `/channel/UC...` substring anywhere (e.g. og:url meta tag).
    if let Some(id) = channel_id_after_marker(html) {
        return Some(id);
    }

    // 4. Last resort: the plain `"channelId"` JSON key. Ambiguous (also used
    //    for recommended channels), so only consulted when nothing above hit.
    if let Some(id) = find_after(html, "\"channelId\":\"", '"') {
        if is_channel_id(&id) {
            return Some(id);
        }
    }

    None
}

/// Pull a valid channel id out of the text following the first `/channel/`
/// marker in `text` — used for both bare `/channel/UC…` substrings and the
/// `href` of a `<link rel="canonical">` tag.
fn channel_id_after_marker(text: &str) -> Option<String> {
    let rest = text.split("/channel/").nth(1)?;
    let id: String = rest.chars().take_while(|c| is_id_char(*c)).collect();
    is_channel_id(&id).then_some(id)
}

/// Return the substring of `html` after the first occurrence of `marker`, up to
/// (but not including) the next `end` byte.
fn find_after(html: &str, marker: &str, end: char) -> Option<String> {
    let start = html.find(marker)? + marker.len();
    let tail = &html[start..];
    let stop = tail.find(end)?;
    Some(tail[..stop].to_string())
}

/// Find a `<link rel="canonical">` tag and pull a `/channel/UC…` id from its
/// `href`. Order-insensitive about the `rel` / `href` attribute positions.
///
/// A `rel="canonical"` substring that is not wrapped in a real `<…>` tag — it
/// can appear as text inside an embedded `<script>` JSON blob, or lead a
/// malformed document — must be skipped rather than aborting the scan: a
/// genuine `<link rel="canonical">` may still follow later in the document.
fn canonical_channel_id(html: &str) -> Option<String> {
    let lower = html.to_lowercase();
    let mut search = 0;
    while let Some(rel) = lower[search..].find("rel=\"canonical\"") {
        let abs = search + rel;
        // The enclosing <link …> tag: scan forward to '>' and back to '<'.
        let Some(rel_tag_end) = lower[abs..].find('>') else {
            // No '>' anywhere after this point — nothing more to scan.
            break;
        };
        let tag_end = rel_tag_end + abs;
        let Some(tag_start) = lower[..abs].rfind('<') else {
            // No opening '<' before this occurrence — not a real tag; skip it
            // and keep scanning for a later, well-formed canonical link.
            search = tag_end;
            continue;
        };
        let tag = &html[tag_start..tag_end];
        if let Some(id) = channel_id_after_marker(tag) {
            return Some(id);
        }
        search = tag_end;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn feed(n: Normalized) -> (String, SourceType) {
        match n {
            Normalized::Feed { url, source_type } => (url, source_type),
            other => panic!("expected Feed, got {other:?}"),
        }
    }

    // ── YouTube: channel id directly in the path ──────────────────────

    #[test]
    fn youtube_channel_url_rewrites_to_feed() {
        let (url, st) = feed(normalize_source(
            "https://www.youtube.com/channel/UCXuqSBlHAE6Xw-yeJA0Tunw",
        ));
        assert_eq!(
            url,
            "https://www.youtube.com/feeds/videos.xml?channel_id=UCXuqSBlHAE6Xw-yeJA0Tunw"
        );
        assert_eq!(st, SourceType::Youtube);
    }

    #[test]
    fn youtube_channel_url_without_scheme() {
        let (url, _) = feed(normalize_source(
            "youtube.com/channel/UCXuqSBlHAE6Xw-yeJA0Tunw",
        ));
        assert!(url.ends_with("channel_id=UCXuqSBlHAE6Xw-yeJA0Tunw"));
    }

    #[test]
    fn youtube_playlist_url_rewrites_to_playlist_feed() {
        let (url, st) = feed(normalize_source(
            "https://www.youtube.com/playlist?list=PLFgquLnL59alW3xmYiWRaoz0oM3H17Lth",
        ));
        assert_eq!(
            url,
            "https://www.youtube.com/feeds/videos.xml?playlist_id=PLFgquLnL59alW3xmYiWRaoz0oM3H17Lth"
        );
        assert_eq!(st, SourceType::Youtube);
    }

    // ── YouTube: vanity URLs that need a page fetch ───────────────────

    #[test]
    fn youtube_handle_needs_resolution() {
        match normalize_source("https://www.youtube.com/@veritasium") {
            Normalized::NeedsYoutubeResolution { page_url } => {
                assert!(page_url.contains("@veritasium"));
            }
            other => panic!("expected NeedsYoutubeResolution, got {other:?}"),
        }
    }

    #[test]
    fn youtube_c_and_user_need_resolution() {
        for url in [
            "https://www.youtube.com/c/Vsauce",
            "https://www.youtube.com/user/Vsauce",
        ] {
            assert!(matches!(
                normalize_source(url),
                Normalized::NeedsYoutubeResolution { .. }
            ));
        }
    }

    #[test]
    fn youtu_be_short_link_needs_resolution() {
        assert!(matches!(
            normalize_source("https://youtu.be/dQw4w9WgXcQ"),
            Normalized::NeedsYoutubeResolution { .. }
        ));
    }

    #[test]
    fn youtube_existing_feed_url_untouched() {
        assert_eq!(
            normalize_source(
                "https://www.youtube.com/feeds/videos.xml?channel_id=UCXuqSBlHAE6Xw-yeJA0Tunw"
            ),
            Normalized::Untouched
        );
    }

    // ── Reddit ────────────────────────────────────────────────────────

    #[test]
    fn reddit_subreddit_rewrites_to_rss() {
        let (url, st) = feed(normalize_source("https://www.reddit.com/r/rust"));
        assert_eq!(url, "https://www.reddit.com/r/rust/.rss");
        assert_eq!(st, SourceType::Reddit);
    }

    #[test]
    fn reddit_trailing_slash_and_no_www() {
        for input in [
            "https://www.reddit.com/r/rust/",
            "https://reddit.com/r/rust",
            "reddit.com/r/rust/",
            "https://old.reddit.com/r/rust/",
        ] {
            let (url, _) = feed(normalize_source(input));
            assert_eq!(url, "https://www.reddit.com/r/rust/.rss", "input: {input}");
        }
    }

    #[test]
    fn reddit_listing_variant_preserved() {
        let (url, _) = feed(normalize_source("https://www.reddit.com/r/rust/top"));
        assert_eq!(url, "https://www.reddit.com/r/rust/top/.rss");
    }

    #[test]
    fn reddit_post_permalink_not_treated_as_feed() {
        // A comment permalink must not become a bogus subreddit feed.
        assert_eq!(
            normalize_source("https://www.reddit.com/r/rust/comments/abc123/some_title/"),
            Normalized::Untouched
        );
    }

    #[test]
    fn reddit_home_page_untouched() {
        assert_eq!(
            normalize_source("https://www.reddit.com/"),
            Normalized::Untouched
        );
    }

    // ── Mastodon ──────────────────────────────────────────────────────

    #[test]
    fn mastodon_profile_rewrites_to_rss() {
        let (url, st) = feed(normalize_source("https://mastodon.social/@Gargron"));
        assert_eq!(url, "https://mastodon.social/@Gargron.rss");
        assert_eq!(st, SourceType::Mastodon);
    }

    #[test]
    fn mastodon_preserves_custom_instance() {
        let (url, _) = feed(normalize_source("https://hachyderm.io/@nova"));
        assert_eq!(url, "https://hachyderm.io/@nova.rss");
    }

    #[test]
    fn mastodon_already_rss_untouched() {
        assert_eq!(
            normalize_source("https://mastodon.social/@Gargron.rss"),
            Normalized::Untouched
        );
    }

    #[test]
    fn mastodon_deep_path_untouched() {
        // `/@user/123` is a single post, not a profile.
        assert_eq!(
            normalize_source("https://mastodon.social/@Gargron/109"),
            Normalized::Untouched
        );
    }

    // ── Non-matching input ────────────────────────────────────────────

    #[test]
    fn plain_feed_url_untouched() {
        assert_eq!(
            normalize_source("https://blog.rust-lang.org/feed.xml"),
            Normalized::Untouched
        );
    }

    #[test]
    fn empty_input_untouched() {
        assert_eq!(normalize_source("   "), Normalized::Untouched);
    }

    #[test]
    fn garbage_input_untouched() {
        assert_eq!(normalize_source("not a url at all"), Normalized::Untouched);
    }

    // ── rsshub:// recognition ─────────────────────────────────────────

    #[test]
    fn rsshub_link_classifies_as_rsshub_unchanged() {
        let (url, st) = feed(normalize_source("rsshub:///github/issue/DIYgod/RSSHub"));
        assert_eq!(url, "rsshub:///github/issue/DIYgod/RSSHub");
        assert_eq!(st, SourceType::Rsshub);
        // Scheme casing is tolerated; the route path keeps its case.
        let (url, _) = feed(normalize_source("  RSSHub://Bilibili/User/Video/2267573  "));
        assert_eq!(url, "RSSHub://Bilibili/User/Video/2267573");
    }

    #[test]
    fn rsshub_empty_route_is_untouched() {
        assert_eq!(normalize_source("rsshub://"), Normalized::Untouched);
        assert_eq!(normalize_source("rsshub:///"), Normalized::Untouched);
        // A non-rsshub URL is never classified as rsshub.
        assert_eq!(
            normalize_source("https://rsshub.app/github/issue/DIYgod/RSSHub"),
            Normalized::Untouched
        );
    }

    // ── channelId extraction ──────────────────────────────────────────

    #[test]
    fn extract_channel_id_from_json_key() {
        let html = r#"<html><script>var x = {"channelId":"UCXuqSBlHAE6Xw-yeJA0Tunw","foo":1};</script></html>"#;
        assert_eq!(
            extract_channel_id(html).as_deref(),
            Some("UCXuqSBlHAE6Xw-yeJA0Tunw")
        );
    }

    #[test]
    fn extract_channel_id_from_external_id_key() {
        let html = r#"{"metadata":{"externalId":"UCXuqSBlHAE6Xw-yeJA0Tunw"}}"#;
        assert_eq!(
            extract_channel_id(html).as_deref(),
            Some("UCXuqSBlHAE6Xw-yeJA0Tunw")
        );
    }

    #[test]
    fn extract_channel_id_prefers_owner_over_recommended() {
        // A real channel page embeds `channelId` for recommended/sidebar
        // channels *before* the page's own id. The owner-specific `externalId`
        // (and the <head> canonical link) must win so the user does not get
        // subscribed to a recommended channel by mistake.
        let html = r#"<head>
            <link rel="canonical" href="https://www.youtube.com/channel/UCXuqSBlHAE6Xw-yeJA0Tunw">
            </head><body><script>var data = {
              "relatedChannels":[{"channelId":"UCwrongRecommendedAAAAA1"}],
              "metadata":{"externalId":"UCXuqSBlHAE6Xw-yeJA0Tunw"}
            };</script></body>"#;
        assert_eq!(
            extract_channel_id(html).as_deref(),
            Some("UCXuqSBlHAE6Xw-yeJA0Tunw"),
            "owner id must win over a recommended channel's id"
        );
    }

    #[test]
    fn extract_channel_id_falls_back_to_plain_channel_id_key() {
        // When no owner-specific signal exists, the plain `channelId` key is
        // still consulted as a last resort.
        let html = r#"{"channelId":"UCXuqSBlHAE6Xw-yeJA0Tunw"}"#;
        assert_eq!(
            extract_channel_id(html).as_deref(),
            Some("UCXuqSBlHAE6Xw-yeJA0Tunw")
        );
    }

    #[test]
    fn extract_channel_id_from_canonical_link() {
        let html = r#"<head><link rel="canonical" href="https://www.youtube.com/channel/UCXuqSBlHAE6Xw-yeJA0Tunw"></head>"#;
        assert_eq!(
            extract_channel_id(html).as_deref(),
            Some("UCXuqSBlHAE6Xw-yeJA0Tunw")
        );
    }

    #[test]
    fn extract_channel_id_canonical_attrs_reordered() {
        let html = r#"<link href="https://www.youtube.com/channel/UCXuqSBlHAE6Xw-yeJA0Tunw" rel="canonical">"#;
        assert_eq!(
            extract_channel_id(html).as_deref(),
            Some("UCXuqSBlHAE6Xw-yeJA0Tunw")
        );
    }

    #[test]
    fn extract_channel_id_canonical_scan_survives_leading_non_tag_match() {
        // A `rel="canonical"` substring with no opening `<` before it (it leads
        // the document — a stray token or escaped script text) is not a real
        // tag. The previous scan used `?` on the `rfind('<')`, aborting the
        // whole `canonical_channel_id` scan on this non-tag occurrence so the
        // genuine `<link rel="canonical">` that follows was never reached.
        let html = "rel=\"canonical\" stray leading text >\n            \
            <link rel=\"canonical\" href=\"https://www.youtube.com/channel/UCXuqSBlHAE6Xw-yeJA0Tunw\">";
        assert_eq!(
            canonical_channel_id(html).as_deref(),
            Some("UCXuqSBlHAE6Xw-yeJA0Tunw"),
            "a non-tag leading rel=\"canonical\" must not abort the scan"
        );
    }

    #[test]
    fn extract_channel_id_canonical_handles_unterminated_tag() {
        // A `rel="canonical"` with no closing `>` anywhere after it
        // (truncated / garbled HTML) must not panic — the scan simply stops.
        // The bare `/channel/UC…` substring rule still recovers the id.
        let html = "<link rel=\"canonical\" href=\"https://www.youtube.com/channel/UCXuqSBlHAE6Xw-yeJA0Tunw";
        assert_eq!(
            extract_channel_id(html).as_deref(),
            Some("UCXuqSBlHAE6Xw-yeJA0Tunw")
        );
    }

    #[test]
    fn extract_channel_id_from_og_url() {
        let html = r#"<meta property="og:url" content="http://www.youtube.com/channel/UCXuqSBlHAE6Xw-yeJA0Tunw">"#;
        assert_eq!(
            extract_channel_id(html).as_deref(),
            Some("UCXuqSBlHAE6Xw-yeJA0Tunw")
        );
    }

    #[test]
    fn extract_channel_id_none_when_absent() {
        assert_eq!(extract_channel_id("<html>no channel here</html>"), None);
    }

    #[test]
    fn extract_channel_id_rejects_malformed_id() {
        // Too short — not a real 24-char channel id.
        let html = r#"{"channelId":"UCshort"}"#;
        assert_eq!(extract_channel_id(html), None);
    }

    #[test]
    fn youtube_feed_url_builder() {
        assert_eq!(
            youtube_feed_url("UCabc"),
            "https://www.youtube.com/feeds/videos.xml?channel_id=UCabc"
        );
    }

    // ── Xiaohongshu / Kuaishou: built-in parser routes ─────────────────

    #[test]
    fn xiaohongshu_profile_url_routes_to_parser() {
        let (url, st) = feed(normalize_source(
            "https://www.xiaohongshu.com/user/profile/5e47b1ed0000000001006895?xsec_token=AB",
        ));
        assert_eq!(
            url,
            "https://www.xiaohongshu.com/user/profile/5e47b1ed0000000001006895"
        );
        assert_eq!(st, SourceType::Xiaohongshu);
    }

    #[test]
    fn kuaishou_profile_url_routes_to_parser() {
        for input in [
            "https://www.kuaishou.com/profile/3x4kuwfd24jzzf4",
            "https://live.kuaishou.com/profile/3x4kuwfd24jzzf4",
        ] {
            let (url, st) = feed(normalize_source(input));
            assert_eq!(url, "https://www.kuaishou.com/profile/3x4kuwfd24jzzf4");
            assert_eq!(st, SourceType::Kuaishou, "{input}");
        }
    }

    #[test]
    fn kuaishou_short_link_needs_resolution() {
        match normalize_source("https://v.kuaishou.com/KoHZ7psH") {
            Normalized::NeedsKuaishouResolution { short_url } => {
                assert_eq!(short_url, "https://v.kuaishou.com/KoHZ7psH");
            }
            other => panic!("expected NeedsKuaishouResolution, got {other:?}"),
        }
    }

    // ── Bluesky ───────────────────────────────────────────────────────

    #[test]
    fn bluesky_profile_rewrites_to_rss() {
        for input in [
            "https://bsky.app/profile/jay.bsky.team",
            "https://bsky.app/profile/jay.bsky.team/",
            "bsky.app/profile/jay.bsky.team",
            "https://www.bsky.app/profile/jay.bsky.team",
        ] {
            let (url, st) = feed(normalize_source(input));
            assert_eq!(url, "https://bsky.app/profile/jay.bsky.team/rss", "{input}");
            assert_eq!(st, SourceType::Bluesky, "{input}");
        }
    }

    #[test]
    fn bluesky_did_profile_rewrites_to_rss() {
        let (url, st) = feed(normalize_source(
            "https://bsky.app/profile/did:plc:z72i7hdynmk6r22z27h6tvur",
        ));
        assert_eq!(
            url,
            "https://bsky.app/profile/did:plc:z72i7hdynmk6r22z27h6tvur/rss"
        );
        assert_eq!(st, SourceType::Bluesky);
    }

    #[test]
    fn bluesky_existing_rss_and_post_subpaths_untouched() {
        for input in [
            "https://bsky.app/profile/jay.bsky.team/rss",
            "https://bsky.app/profile/jay.bsky.team/post/3k2abcd1234",
            "https://bsky.app/profile/jay.bsky.team/feed/whats-hot",
            "https://bsky.app/",
        ] {
            assert_eq!(normalize_source(input), Normalized::Untouched, "{input}");
        }
    }

    // ── GitHub ────────────────────────────────────────────────────────

    #[test]
    fn github_repo_and_subroutes_rewrite_to_atom() {
        let cases = [
            (
                "https://github.com/rust-lang/rust",
                "https://github.com/rust-lang/rust/releases.atom",
            ),
            (
                "https://github.com/rust-lang/rust/",
                "https://github.com/rust-lang/rust/releases.atom",
            ),
            (
                "github.com/rust-lang/rust",
                "https://github.com/rust-lang/rust/releases.atom",
            ),
            (
                "https://github.com/rust-lang/rust/releases",
                "https://github.com/rust-lang/rust/releases.atom",
            ),
            (
                "https://github.com/rust-lang/rust/releases/",
                "https://github.com/rust-lang/rust/releases.atom",
            ),
            (
                "https://github.com/rust-lang/rust/tags",
                "https://github.com/rust-lang/rust/tags.atom",
            ),
            (
                "https://github.com/rust-lang/rust/commits",
                "https://github.com/rust-lang/rust/commits.atom",
            ),
            (
                "https://github.com/rust-lang/rust/commits/main",
                "https://github.com/rust-lang/rust/commits/main.atom",
            ),
            (
                "https://github.com/rust-lang/rust/commits/release/v1.0",
                "https://github.com/rust-lang/rust/commits/release/v1.0.atom",
            ),
            (
                "https://github.com/torvalds",
                "https://github.com/torvalds.atom",
            ),
            ("github.com/torvalds/", "https://github.com/torvalds.atom"),
            // A clone URL must not carry `.git` into the feed path.
            (
                "https://github.com/rust-lang/rust.git",
                "https://github.com/rust-lang/rust/releases.atom",
            ),
            (
                "https://github.com/rust-lang/rust.git/commits/main",
                "https://github.com/rust-lang/rust/commits/main.atom",
            ),
        ];
        for (input, expected) in cases {
            let (url, st) = feed(normalize_source(input));
            assert_eq!(url, expected, "{input}");
            assert_eq!(st, SourceType::Rss, "{input}");
        }
    }

    #[test]
    fn github_existing_atom_and_non_feed_paths_untouched() {
        for input in [
            "https://github.com/rust-lang/rust/releases.atom",
            "https://github.com/rust-lang/rust/commits/main.atom",
            "https://github.com/torvalds.atom",
            "https://github.com/rust-lang/rust/issues/123",
            "https://github.com/rust-lang/rust/pull/456",
            "https://github.com/rust-lang/rust/blob/main/README.md",
            "https://github.com/explore",
            "https://github.com/trending",
            "https://github.com/topics/rust",
            "https://github.com/",
            // Site pages that are not user/org profiles.
            "https://github.com/gist",
            "https://github.com/blog",
            "https://github.com/developer",
            "https://github.com/users",
            "https://github.com/status",
            "https://github.com/account",
            "https://github.com/session",
            "https://github.com/home",
            "https://github.com/help",
            "https://github.com/support",
            "https://github.com/downloads",
            "https://github.com/oauth",
            // Already-subscribed owner feeds must stay untouched.
            "https://github.com/gist.atom",
            "https://github.com/users.atom",
        ] {
            assert_eq!(normalize_source(input), Normalized::Untouched, "{input}");
        }
    }

    // ── ArXiv ─────────────────────────────────────────────────────────

    #[test]
    fn arxiv_category_list_rewrites_to_rss() {
        for input in [
            "https://arxiv.org/list/cs.AI/recent",
            "https://arxiv.org/list/cs.AI/recent/",
            "https://arxiv.org/list/cs.AI/new",
            "https://arxiv.org/list/cs.AI",
            "arxiv.org/list/cs.AI/recent",
            "https://www.arxiv.org/list/cs.AI",
        ] {
            let (url, st) = feed(normalize_source(input));
            assert_eq!(url, "https://rss.arxiv.org/rss/cs.AI", "{input}");
            assert_eq!(st, SourceType::Rss, "{input}");
        }

        let (url, st) = feed(normalize_source("https://arxiv.org/list/hep-th/new"));
        assert_eq!(url, "https://rss.arxiv.org/rss/hep-th");
        assert_eq!(st, SourceType::Rss);
    }

    #[test]
    fn arxiv_existing_rss_and_paper_urls_untouched() {
        for input in [
            "https://rss.arxiv.org/rss/cs.AI",
            "https://arxiv.org/abs/2401.12345",
            "https://arxiv.org/pdf/2401.12345.pdf",
            "https://arxiv.org/html/2401.12345v1",
            "https://arxiv.org/list/cs.AI/2024-01",
            "https://arxiv.org/",
        ] {
            assert_eq!(normalize_source(input), Normalized::Untouched, "{input}");
        }
    }

    // ── Bilibili ──────────────────────────────────────────────────────

    #[test]
    fn bilibili_space_urls_rewrite_to_rsshub() {
        let video_cases = [
            "https://space.bilibili.com/2267573",
            "https://space.bilibili.com/2267573/",
            "space.bilibili.com/2267573",
            "https://space.bilibili.com/2267573/video",
            "https://space.bilibili.com/2267573/video/",
            "https://m.bilibili.com/space/2267573",
            "https://m.bilibili.com/space/2267573/video",
        ];
        for input in video_cases {
            let (url, st) = feed(normalize_source(input));
            assert_eq!(url, "rsshub:///bilibili/user/video/2267573", "{input}");
            assert_eq!(st, SourceType::Rsshub, "{input}");
        }

        let dynamic_cases = [
            "https://space.bilibili.com/2267573/dynamic",
            "https://space.bilibili.com/2267573/dynamic/",
            "space.bilibili.com/2267573/dynamic",
            "https://m.bilibili.com/space/2267573/dynamic",
        ];
        for input in dynamic_cases {
            let (url, st) = feed(normalize_source(input));
            assert_eq!(url, "rsshub:///bilibili/user/dynamic/2267573", "{input}");
            assert_eq!(st, SourceType::Rsshub, "{input}");
        }
    }

    #[test]
    fn bilibili_non_space_or_invalid_urls_untouched() {
        for input in [
            "https://www.bilibili.com/video/BV1xx411c7mD",
            "https://space.bilibili.com/notanumber",
            "https://space.bilibili.com/2267573/favlist",
            "https://m.bilibili.com/video/BV1xx411c7mD",
            "https://space.bilibili.com/",
        ] {
            assert_eq!(normalize_source(input), Normalized::Untouched, "{input}");
        }
    }
}
