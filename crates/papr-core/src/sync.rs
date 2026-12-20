//! Synchronisation over the Google Reader compatible API.
//!
//! Supports any GReader-compatible backend; today FreshRSS and Miniflux.
//! Protocol is identical (`ClientLogin`, `reader/api/0/edit-tag`,
//! `stream/contents/...`, `com.google/*` tags) — only the API root path
//! differs per provider, so the `Provider` enum centralises that mapping.
//!
//! Flow: `ClientLogin` for an auth token, push any queued local read/starred
//! changes via `edit-tag`, pull the subscription list (to subscribe locally to
//! new server feeds) and push any local-only feeds back to the server (so the
//! two subscription lists converge rather than drifting), then pull the recent
//! reading-list (to reconcile read/starred state, matched to local articles by
//! URL).

use crate::db::{self, DbPool};
use crate::error::{AppError, AppResult};
use crate::ingestion::parse;
use reqwest::{Client, RequestBuilder};
use serde::Deserialize;

/// The shared async SQLite pool — what every sync function reads and writes
/// through. The desktop app passes `state.db`; the CLI passes the pool it
/// opened. Paired with a shared [`Client`] for the HTTP calls.
type Db = DbPool;

const READ_TAG: &str = "user/-/state/com.google/read";
const STARRED_TAG: &str = "user/-/state/com.google/starred";
const READING_LIST: &str = "user/-/state/com.google/reading-list";
/// Maximum `i=` item IDs per `POST edit-tag` request. Kept well below
/// FreshRSS's default PHP `max_input_vars` limit (1000).
const EDIT_TAG_BATCH_SIZE: usize = 100;
/// Maximum concurrent `POST subscription/edit` requests when mirroring local
/// feeds onto the GReader server.
const SUBSCRIPTION_PUSH_CONCURRENCY: usize = 4;

/// Which GReader-compatible backend the user is connected to. The wire
/// protocol is identical; only where the API root sits under the server URL
/// differs (FreshRSS mounts it at `/api/greader.php`, Miniflux serves it at
/// the server root).
#[derive(Clone, Copy)]
enum Provider {
    FreshRss,
    Miniflux,
}

impl Provider {
    /// Path segment to append to the user-supplied server URL to reach the
    /// GReader API root. Miniflux serves `/accounts/ClientLogin` and
    /// `/reader/api/0/...` straight off the server root, so its suffix is
    /// empty.
    fn path_suffix(self) -> &'static str {
        match self {
            Provider::FreshRss => "/api/greader.php",
            Provider::Miniflux => "",
        }
    }

    /// Parse the persisted setting. Missing / unknown → FreshRss, so older
    /// installs (where this setting didn't exist) keep working unchanged.
    fn from_setting(s: Option<&str>) -> Self {
        match s.unwrap_or("").trim() {
            "miniflux" => Provider::Miniflux,
            _ => Provider::FreshRss,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Provider::FreshRss => "freshrss",
            Provider::Miniflux => "miniflux",
        }
    }
}

/// Normalise a user-supplied server URL to its GReader API root for the
/// chosen provider. Idempotent: if the user already typed the full path,
/// don't append it again.
fn greader_base(url: &str, provider: Provider) -> String {
    let t = url.trim().trim_end_matches('/');
    let suffix = provider.path_suffix();
    if t.ends_with(suffix) || t.contains(&format!("{suffix}/")) {
        t.to_string()
    } else {
        format!("{t}{suffix}")
    }
}

/// An authenticated FreshRSS session.
#[derive(Clone)]
struct Session {
    base: String,
    auth: String,
    token: String,
}

impl Session {
    fn get(&self, http: &Client, path: &str) -> RequestBuilder {
        http.get(format!("{}/reader/api/0/{path}", self.base))
            .header("Authorization", format!("GoogleLogin auth={}", self.auth))
    }
    fn post(&self, http: &Client, path: &str) -> RequestBuilder {
        http.post(format!("{}/reader/api/0/{path}", self.base))
            .header("Authorization", format!("GoogleLogin auth={}", self.auth))
    }
}

/// Exchange username + password for a long-lived auth token.
async fn client_login(http: &Client, base: &str, user: &str, pass: &str) -> AppResult<String> {
    let resp = http
        .post(format!("{base}/accounts/ClientLogin"))
        .form(&[("Email", user), ("Passwd", pass)])
        .send()
        .await?;
    if !resp.status().is_success() {
        return Err(AppError::code("freshrssLoginFailed"));
    }
    let body = resp.text().await?;
    body.lines()
        .find_map(|l| l.strip_prefix("Auth="))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::code("freshrssNoToken"))
}

/// Build a session from an existing auth token by fetching a fresh write
/// (edit-tag) token. Fails fast if the auth token is no longer valid.
async fn session_with_token(http: &Client, base: &str, auth: String) -> AppResult<Session> {
    let token = http
        .get(format!("{base}/reader/api/0/token"))
        .header("Authorization", format!("GoogleLogin auth={auth}"))
        .send()
        .await?
        .error_for_status()
        .map_err(|_| AppError::code("freshrssLoginFailed"))?
        .text()
        .await?
        .trim()
        .to_string();
    Ok(Session {
        base: base.to_string(),
        auth,
        token,
    })
}

/// Log in with username + password and obtain a full session.
async fn login(http: &Client, base: &str, user: &str, pass: &str) -> AppResult<Session> {
    let auth = client_login(http, base, user, pass).await?;
    session_with_token(http, base, auth).await
}

#[derive(Deserialize)]
struct SubList {
    #[serde(default)]
    subscriptions: Vec<Sub>,
}
#[derive(Deserialize)]
struct Sub {
    url: Option<String>,
    title: Option<String>,
    #[serde(default)]
    categories: Vec<SubCat>,
}
/// A GReader category ("label") a subscription belongs to. FreshRSS/Miniflux
/// folders surface here; we map the first named one onto a local folder.
#[derive(Deserialize)]
struct SubCat {
    #[serde(default)]
    id: String,
    #[serde(default)]
    label: Option<String>,
}
impl SubCat {
    /// Human folder name for this category. Prefer the explicit `label`,
    /// otherwise derive it from the `user/-/label/NAME` id. `None` for an
    /// unnamed category, so it is skipped rather than creating a blank folder.
    ///
    /// FreshRSS files every feed the user hasn't categorised under a built-in
    /// "Uncategorized" label. That isn't a real folder — mapping it onto a
    /// local one buries every top-level feed in a junk folder that doesn't
    /// match the server's own presentation — so it is treated as no folder.
    fn folder_name(&self) -> Option<String> {
        self.label
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                self.id
                    .rsplit_once("/label/")
                    .map(|(_, n)| n.trim().to_string())
                    .filter(|s| !s.is_empty())
            })
            .filter(|n| !n.eq_ignore_ascii_case("Uncategorized"))
    }
}

#[derive(Deserialize)]
struct Contents {
    #[serde(default)]
    items: Vec<Item>,
    // Present when the stream has more pages; fed back as `c=` to page on.
    #[serde(default)]
    continuation: Option<String>,
}
#[derive(Deserialize)]
struct Item {
    id: String,
    #[serde(default)]
    canonical: Vec<Href>,
    #[serde(default)]
    alternate: Vec<Href>,
}
#[derive(Deserialize)]
struct Href {
    href: String,
}

/// Stored GReader connection. We persist the long-lived auth token rather
/// than the password — a leaked token is revocable server-side and can't be
/// replayed against the user's other accounts. `legacy_pass` holds a
/// plaintext password from an older install, awaiting one-time migration.
struct Creds {
    url: String,
    user: String,
    auth: Option<String>,
    legacy_pass: Option<String>,
    provider: Provider,
}

/// Stored GReader credentials, if a server is configured. The setting keys
/// are still named `freshrss_*` for backwards compatibility with installs
/// that predate multi-provider support — the values are provider-agnostic.
async fn creds(db: &Db) -> AppResult<Option<Creds>> {
    db.read(|conn| -> AppResult<Option<Creds>> {
        // Snapshot all five settings together so a concurrent credential
        // update cannot expose a half-written session.
        let tx = conn.unchecked_transaction()?;
        let conn = &tx;
        let url = db::get_setting(conn, "freshrss_url")?.unwrap_or_default();
        let user = db::get_setting(conn, "freshrss_user")?.unwrap_or_default();
        let nonempty = |k| db::get_setting(conn, k).map(|v| v.filter(|s| !s.is_empty()));
        let auth = nonempty("freshrss_auth")?;
        let legacy_pass = nonempty("freshrss_pass")?;
        let provider =
            Provider::from_setting(db::get_setting(conn, "freshrss_provider")?.as_deref());
        if url.trim().is_empty() || user.is_empty() || (auth.is_none() && legacy_pass.is_none()) {
            return Ok(None);
        }
        Ok(Some(Creds {
            url,
            user,
            auth,
            legacy_pass,
            provider,
        }))
    })
    .await
}

/// The configured GReader server URL and provider, or `None` when not
/// connected.
pub async fn connected_url(db: &Db) -> AppResult<Option<(String, String)>> {
    Ok(creds(db)
        .await?
        .map(|c| (c.url, c.provider.as_str().to_string())))
}

/// Persist a verified connection, storing the auth token and never the
/// password (any legacy stored password is also cleared).
async fn persist_session(
    db: &Db,
    url: &str,
    user: &str,
    auth: &str,
    provider: Provider,
) -> AppResult<()> {
    let url = url.trim().to_string();
    let user = user.to_string();
    let auth = auth.to_string();
    db.write_mut(move |conn| -> AppResult<()> {
        // Keep the credential fields atomic for readers on the read pool.
        let tx = conn.transaction()?;
        db::set_setting(&tx, "freshrss_url", &url)?;
        db::set_setting(&tx, "freshrss_user", &user)?;
        db::set_setting(&tx, "freshrss_auth", &auth)?;
        db::set_setting(&tx, "freshrss_pass", "")?;
        db::set_setting(&tx, "freshrss_provider", provider.as_str())?;
        tx.commit()?;
        Ok(())
    })
    .await
}

/// Verify credentials against the server and, on success, persist them.
pub async fn connect(
    db: &Db,
    http: &Client,
    url: &str,
    user: &str,
    pass: &str,
    provider: Option<&str>,
) -> AppResult<()> {
    let provider = Provider::from_setting(provider);
    let base = greader_base(url, provider);
    let session = login(http, &base, user, pass).await?; // verifies credentials
    persist_session(db, url, user, &session.auth, provider).await
}

/// Forget the stored GReader credentials.
pub async fn disconnect(db: &Db) -> AppResult<()> {
    db.write_mut(|conn| -> AppResult<()> {
        let tx = conn.transaction()?;
        for key in [
            "freshrss_url",
            "freshrss_user",
            "freshrss_auth",
            "freshrss_pass",
            "freshrss_provider",
        ] {
            db::set_setting(&tx, key, "")?;
        }
        tx.commit()?;
        Ok(())
    })
    .await
}

/// Run a full sync if a server is connected. Returns `true` when a sync
/// actually ran, so the caller can refresh the UI for the reconciled state.
pub async fn run_if_connected(db: &Db, http: &Client) -> AppResult<bool> {
    if creds(db).await?.is_some() {
        sync_now(db, http).await.map(|_| true)
    } else {
        Ok(false)
    }
}

/// Local feed URLs the server doesn't already carry, so each can be subscribed
/// remotely. Pure set difference, factored out of `sync_now` so the selection
/// is unit-testable without a live server.
fn feeds_to_push<'a>(
    local: &'a [String],
    server: &std::collections::HashSet<String>,
) -> Vec<&'a str> {
    local
        .iter()
        .filter(|u| !server.contains(*u))
        .map(String::as_str)
        .collect()
}

/// A single article the server flags as unread or starred: its item id and the
/// canonical URL we match local articles on.
struct RemoteItem {
    id: String,
    url: String,
}

/// Fetch every item of a GReader stream, following `continuation` pages. `xt`,
/// when set, is an "exclude tag" filter (e.g. exclude read to get only unread).
///
/// Paging is capped: the sets we fetch this way (unread, starred) are bounded by
/// what the user hasn't yet read/has starred — normally a few hundred items — so
/// `MAX_PAGES` pages of `n=1000` (tens of thousands of items) is a generous
/// ceiling that also stops a pathological server from looping us forever.
async fn fetch_stream_items(
    session: &Session,
    http: &Client,
    stream: &str,
    xt: Option<&str>,
) -> AppResult<Vec<RemoteItem>> {
    const PAGE: &str = "1000";
    const MAX_PAGES: usize = 30;
    let path = format!("stream/contents/{stream}");
    let mut out = Vec::new();
    let mut cont: Option<String> = None;
    for _ in 0..MAX_PAGES {
        let mut params: Vec<(&str, &str)> = vec![("output", "json"), ("n", PAGE)];
        if let Some(xt) = xt {
            params.push(("xt", xt));
        }
        if let Some(c) = cont.as_deref() {
            params.push(("c", c));
        }
        let page: Contents = session
            .get(http, &path)
            .query(&params)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        for item in page.items {
            if let Some(url) = item
                .canonical
                .first()
                .or_else(|| item.alternate.first())
                .map(|h| h.href.clone())
            {
                out.push(RemoteItem { id: item.id, url });
            }
        }
        match page.continuation {
            Some(c) if !c.is_empty() => cont = Some(c),
            _ => break,
        }
    }
    Ok(out)
}

/// Push queued changes, then pull subscriptions and read/starred state.
/// Returns the number of local articles whose state was reconciled.
pub async fn sync_now(db: &Db, http: &Client) -> AppResult<usize> {
    let creds = creds(db)
        .await?
        .ok_or_else(|| AppError::code("freshrssNotConnected"))?;
    let base = greader_base(&creds.url, creds.provider);
    let session = match &creds.auth {
        Some(auth) => session_with_token(http, &base, auth.clone()).await?,
        None => {
            // Legacy install: exchange the plaintext password for a token,
            // then migrate so the password is no longer kept on disk.
            let pass = creds.legacy_pass.as_deref().unwrap_or_default();
            let session = login(http, &base, &creds.user, pass).await?;
            persist_session(db, &creds.url, &creds.user, &session.auth, creds.provider).await?;
            session
        }
    };

    // 1 ── push: flush queued local read/starred changes. `take_sync_queue`
    // removes the rows up front, so any push that fails must be re-queued —
    // otherwise a network blip silently drops the user's change forever.
    // Group by `(action, tag)` and send up to `EDIT_TAG_BATCH_SIZE` repeated
    // `i=` parameters per `POST edit-tag`.
    let queue = db.write(db::take_sync_queue).await?;
    let mut groups: std::collections::BTreeMap<(&'static str, &'static str), Vec<db::SyncEntry>> =
        std::collections::BTreeMap::new();
    for entry in queue {
        let tag = if entry.field == "starred" {
            STARRED_TAG
        } else {
            READ_TAG
        };
        let action = if entry.value { "a" } else { "r" };
        groups.entry((action, tag)).or_default().push(entry);
    }
    let mut failed: Vec<db::SyncEntry> = Vec::new();
    for ((action, tag), mut entries) in groups {
        while !entries.is_empty() {
            let chunk_len = entries.len().min(EDIT_TAG_BATCH_SIZE);
            let chunk: Vec<db::SyncEntry> = entries.drain(..chunk_len).collect();
            let mut form: Vec<(&str, &str)> = Vec::with_capacity(chunk.len() + 2);
            for entry in &chunk {
                form.push(("i", entry.remote_id.as_str()));
            }
            form.push((action, tag));
            form.push(("T", session.token.as_str()));
            let pushed = session
                .post(http, "edit-tag")
                .form(&form)
                .send()
                .await
                .and_then(|r| r.error_for_status())
                .is_ok();
            if !pushed {
                failed.extend(chunk);
            }
        }
    }
    if !failed.is_empty() {
        log::warn!("sync: {} change(s) failed to push, re-queued", failed.len());
        db.write(move |conn| -> AppResult<()> {
            let tx = conn.unchecked_transaction()?;
            for entry in &failed {
                let _ = db::requeue_sync(&tx, entry.article_id, &entry.field, entry.value);
            }
            tx.commit()?;
            Ok(())
        })
        .await?;
    }

    // 2 ── pull subscriptions: subscribe locally to any feed we don't have.
    let subs: SubList = session
        .get(http, "subscription/list?output=json")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let server_urls: std::collections::HashSet<String> = subs
        .subscriptions
        .iter()
        .filter_map(|s| s.url.clone())
        .filter(|u| !u.is_empty())
        .collect();
    db.write(move |conn| -> AppResult<()> {
        let tx = conn.unchecked_transaction()?;
        for sub in subs.subscriptions {
            // Resolve the server-side folder (GReader "label") before moving
            // `url` out of `sub`, mapping it onto a local folder by name.
            let folder_id = sub
                .categories
                .iter()
                .find_map(SubCat::folder_name)
                .map(|name| db::folder_id_by_name(&tx, &name))
                .transpose()?;
            let Some(feed_url) = sub.url.filter(|u| !u.is_empty()) else {
                continue;
            };
            match db::find_feed_by_url(&tx, &feed_url)? {
                None => {
                    let title = sub.title.unwrap_or_else(|| feed_url.clone());
                    let st = parse::detect_source_type(&feed_url);
                    let _ = db::insert_feed(&tx, &feed_url, None, &title, None, st, folder_id);
                }
                // Reconcile the folder for a feed we already track, but only
                // when it isn't filed locally yet — don't yank a feed the user
                // has organised by hand back into the server's folder.
                Some(id) => {
                    if let Some(folder_id) = folder_id {
                        if db::feed_folder_id(&tx, id)?.is_none() {
                            db::move_feed(&tx, id, Some(folder_id))?;
                        }
                    }
                }
            }
        }
        tx.commit()?;
        Ok(())
    })
    .await?;

    // 2b ── push subscriptions: subscribe the server to any local feed it
    // doesn't have yet, so adding a feed in the app propagates to the server
    // instead of leaving the two sides to drift. Best-effort and idempotent —
    // re-subscribing a feed the server already has is a no-op there.
    let local_feeds = db.read(db::feed_urls_for_sync).await?;
    let to_push: Vec<String> = feeds_to_push(&local_feeds, &server_urls)
        .into_iter()
        .map(str::to_string)
        .collect();
    if !to_push.is_empty() {
        let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(SUBSCRIPTION_PUSH_CONCURRENCY));
        let mut set = tokio::task::JoinSet::new();
        for url in to_push {
            let sem = std::sync::Arc::clone(&sem);
            let http = http.clone();
            let session = session.clone();
            set.spawn(async move {
                let Ok(_permit) = sem.acquire().await else {
                    return;
                };
                let stream = format!("feed/{url}");
                let pushed = session
                    .post(&http, "subscription/edit")
                    .form(&[
                        ("ac", "subscribe"),
                        ("s", stream.as_str()),
                        ("T", session.token.as_str()),
                    ])
                    .send()
                    .await
                    .and_then(|r| r.error_for_status())
                    .is_ok();
                if !pushed {
                    log::warn!("sync: failed to subscribe server to {url}");
                }
            });
        }
        while let Some(joined) = set.join_next().await {
            if let Err(err) = joined {
                log::warn!("sync: subscription push task failed: {err}");
            }
        }
    }

    // 3 ── reconcile read/starred state, treating the server as the source of
    // truth. Papr polls each subscribed feed's raw RSS independently and marks
    // every fetched item unread, so the local unread counts drift far above the
    // server's. Rather than pull the (unbounded) full history, fetch just the
    // server's *unread* and *starred* sets — both small — then mark every other
    // synced article read. This is what a pure GReader client effectively does,
    // and it fixes the runaway unread counts of issue #96 where the old
    // "reconcile the most recent 1000 items" pass never reached the long tail.
    let (unread, starred) = tokio::try_join!(
        fetch_stream_items(&session, http, READING_LIST, Some(READ_TAG)),
        fetch_stream_items(&session, http, STARRED_TAG, None),
    )?;

    let unread_urls: std::collections::HashSet<String> =
        unread.iter().map(|i| i.url.clone()).collect();
    let starred_urls: std::collections::HashSet<String> =
        starred.iter().map(|i| i.url.clone()).collect();

    let reconciled = db
        .write(move |conn| -> AppResult<usize> {
            // Assign remote ids for the items we did fetch, so a later local edit on
            // one of them has an id to push. (Read articles in the long tail carry
            // no id until they next appear in an unread/starred response — pushing a
            // change on those waits, exactly as before this change.)
            db::set_remote_ids_by_url(
                conn,
                unread
                    .iter()
                    .chain(starred.iter())
                    .map(|item| (item.url.as_str(), item.id.as_str())),
            )?;
            // Scope the read/starred sweep to feeds the server actually knows about,
            // so a local-only feed not yet mirrored server-side isn't wrongly marked
            // all-read. Articles with an un-pushed local edit are left untouched.
            let server_feed_ids = db::feed_ids_by_urls(conn, &server_urls)?;
            db::reconcile_sync_state(conn, &server_feed_ids, &unread_urls, &starred_urls)
        })
        .await?;
    Ok(reconciled)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cat(id: &str, label: Option<&str>) -> SubCat {
        SubCat {
            id: id.to_string(),
            label: label.map(str::to_string),
        }
    }

    #[test]
    fn folder_name_prefers_label() {
        assert_eq!(
            cat("user/-/label/Tech", Some("Tech"))
                .folder_name()
                .as_deref(),
            Some("Tech")
        );
    }

    #[test]
    fn folder_name_falls_back_to_label_id() {
        // Some servers omit the human label; derive it from the id instead.
        assert_eq!(
            cat("user/-/label/科技", None).folder_name().as_deref(),
            Some("科技")
        );
    }

    #[test]
    fn folder_name_skips_unnamed_categories() {
        // A state tag (not a label) or a blank label is not a folder.
        assert_eq!(
            cat("user/-/state/com.google/read", None).folder_name(),
            None
        );
        assert_eq!(cat("", Some("   ")).folder_name(), None);
    }

    #[test]
    fn folder_name_skips_freshrss_uncategorized() {
        // FreshRSS's built-in "Uncategorized" label is not a real folder, by
        // either label or id, and regardless of case.
        assert_eq!(
            cat("user/-/label/Uncategorized", Some("Uncategorized")).folder_name(),
            None
        );
        assert_eq!(cat("user/-/label/uncategorized", None).folder_name(), None);
    }

    #[test]
    fn feeds_to_push_selects_only_local_only_feeds() {
        let local = vec![
            "https://a.example/feed".to_string(),
            "https://b.example/feed".to_string(),
            "https://c.example/feed".to_string(),
        ];
        let server: std::collections::HashSet<String> =
            ["https://b.example/feed".to_string()].into_iter().collect();
        assert_eq!(
            feeds_to_push(&local, &server),
            vec!["https://a.example/feed", "https://c.example/feed"]
        );
    }

    #[test]
    fn feeds_to_push_empty_when_server_has_everything() {
        let local = vec!["https://a.example/feed".to_string()];
        let server: std::collections::HashSet<String> =
            ["https://a.example/feed".to_string()].into_iter().collect();
        assert!(feeds_to_push(&local, &server).is_empty());
    }

    use std::collections::{HashMap, HashSet};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    type EditTagHook = Arc<dyn Fn(usize, &[(String, String)]) + Send + Sync>;

    struct MockGReaderState {
        token: String,
        subscriptions_json: String,
        unread_items_json: String,
        starred_items_json: String,
        request_delay: Duration,
        sub_edit_delay: Duration,
        stream_delay: Duration,
        fail_edit_tag_call: Option<usize>,
        on_edit_tag: Option<EditTagHook>,
        fail_sub_edit_streams: HashSet<String>,
        total_requests: AtomicUsize,
        edit_tag_requests: Mutex<Vec<Vec<(String, String)>>>,
        sub_edit_count: AtomicUsize,
        sub_edit_in_flight: AtomicUsize,
        sub_edit_peak: AtomicUsize,
        stream_in_flight: AtomicUsize,
        stream_peak: AtomicUsize,
    }

    impl MockGReaderState {
        fn new() -> Self {
            Self {
                token: "mock-write-token".to_string(),
                subscriptions_json: r#"{"subscriptions":[]}"#.to_string(),
                unread_items_json: r#"{"items":[]}"#.to_string(),
                starred_items_json: r#"{"items":[]}"#.to_string(),
                request_delay: Duration::ZERO,
                sub_edit_delay: Duration::ZERO,
                stream_delay: Duration::ZERO,
                fail_edit_tag_call: None,
                on_edit_tag: None,
                fail_sub_edit_streams: HashSet::new(),
                total_requests: AtomicUsize::new(0),
                edit_tag_requests: Mutex::new(Vec::new()),
                sub_edit_count: AtomicUsize::new(0),
                sub_edit_in_flight: AtomicUsize::new(0),
                sub_edit_peak: AtomicUsize::new(0),
                stream_in_flight: AtomicUsize::new(0),
                stream_peak: AtomicUsize::new(0),
            }
        }
    }

    fn bump_peak(in_flight: &AtomicUsize, peak: &AtomicUsize) {
        let cur = in_flight.fetch_add(1, Ordering::SeqCst) + 1;
        let mut prev = peak.load(Ordering::SeqCst);
        while cur > prev {
            match peak.compare_exchange_weak(prev, cur, Ordering::SeqCst, Ordering::SeqCst) {
                Ok(_) => break,
                Err(actual) => prev = actual,
            }
        }
    }

    async fn read_http_request(
        stream: &mut tokio::net::TcpStream,
    ) -> Option<(String, String, Vec<u8>)> {
        let mut buf = Vec::with_capacity(4096);
        let mut tmp = [0u8; 4096];
        let header_end = loop {
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
            let n = stream.read(&mut tmp).await.ok()?;
            if n == 0 {
                return None;
            }
            buf.extend_from_slice(&tmp[..n]);
        };
        let header_str = String::from_utf8_lossy(&buf[..header_end]);
        let mut lines = header_str.lines();
        let req_line = lines.next()?;
        let mut parts = req_line.split_whitespace();
        let method = parts.next()?.to_string();
        let target = parts.next()?.to_string();
        let mut content_length = 0usize;
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                if k.trim().eq_ignore_ascii_case("content-length") {
                    content_length = v.trim().parse().unwrap_or(0);
                }
            }
        }
        let mut body = buf[header_end..].to_vec();
        while body.len() < content_length {
            let n = stream.read(&mut tmp).await.ok()?;
            if n == 0 {
                break;
            }
            body.extend_from_slice(&tmp[..n]);
        }
        body.truncate(content_length);
        Some((method, target, body))
    }

    async fn start_mock_greader(state: Arc<MockGReaderState>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let state = Arc::clone(&state);
                tokio::spawn(async move {
                    while let Some((_method, target, body)) = read_http_request(&mut stream).await {
                        state.total_requests.fetch_add(1, Ordering::SeqCst);
                        let (status, content_type, resp_body) = if target
                            .contains("/reader/api/0/token")
                        {
                            if !state.request_delay.is_zero() {
                                tokio::time::sleep(state.request_delay).await;
                            }
                            ("200 OK", "text/plain", state.token.clone())
                        } else if target.contains("/reader/api/0/edit-tag") {
                            if !state.request_delay.is_zero() {
                                tokio::time::sleep(state.request_delay).await;
                            }
                            let pairs: Vec<(String, String)> = url::form_urlencoded::parse(&body)
                                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                                .collect();
                            let call_idx = {
                                let mut guard = state.edit_tag_requests.lock().unwrap();
                                guard.push(pairs.clone());
                                guard.len()
                            };
                            if let Some(hook) = &state.on_edit_tag {
                                hook(call_idx, &pairs);
                            }
                            if state.fail_edit_tag_call == Some(call_idx) {
                                (
                                    "500 Internal Server Error",
                                    "text/plain",
                                    "fail".to_string(),
                                )
                            } else {
                                ("200 OK", "text/plain", "OK".to_string())
                            }
                        } else if target.contains("/reader/api/0/subscription/list") {
                            if !state.request_delay.is_zero() {
                                tokio::time::sleep(state.request_delay).await;
                            }
                            (
                                "200 OK",
                                "application/json",
                                state.subscriptions_json.clone(),
                            )
                        } else if target.contains("/reader/api/0/subscription/edit") {
                            bump_peak(&state.sub_edit_in_flight, &state.sub_edit_peak);
                            state.sub_edit_count.fetch_add(1, Ordering::SeqCst);
                            let delay = state.request_delay + state.sub_edit_delay;
                            if !delay.is_zero() {
                                tokio::time::sleep(delay).await;
                            }
                            let pairs: HashMap<String, String> = url::form_urlencoded::parse(&body)
                                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                                .collect();
                            let failed = pairs
                                .get("s")
                                .is_some_and(|s| state.fail_sub_edit_streams.contains(s));
                            state.sub_edit_in_flight.fetch_sub(1, Ordering::SeqCst);
                            if failed {
                                (
                                    "500 Internal Server Error",
                                    "text/plain",
                                    "fail".to_string(),
                                )
                            } else {
                                ("200 OK", "text/plain", "OK".to_string())
                            }
                        } else if target.contains("/reader/api/0/stream/contents/") {
                            bump_peak(&state.stream_in_flight, &state.stream_peak);
                            let delay = state.request_delay + state.stream_delay;
                            if !delay.is_zero() {
                                tokio::time::sleep(delay).await;
                            }
                            let resp = if target.contains("starred") {
                                state.starred_items_json.clone()
                            } else {
                                state.unread_items_json.clone()
                            };
                            state.stream_in_flight.fetch_sub(1, Ordering::SeqCst);
                            ("200 OK", "application/json", resp)
                        } else {
                            ("404 Not Found", "text/plain", "not found".to_string())
                        };
                        let response = format!(
                            "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n{resp_body}",
                            resp_body.len()
                        );
                        if stream.write_all(response.as_bytes()).await.is_err() {
                            break;
                        }
                    }
                });
            }
        });
        format!("http://{addr}")
    }

    #[derive(Default)]
    struct RemoteIdTxTracer {
        in_tx: bool,
        tx_wrote_remote_id: bool,
        tx_count: usize,
    }

    static REMOTE_ID_TRACER: std::sync::OnceLock<Mutex<RemoteIdTxTracer>> =
        std::sync::OnceLock::new();

    fn remote_id_tracer() -> &'static Mutex<RemoteIdTxTracer> {
        REMOTE_ID_TRACER.get_or_init(|| Mutex::new(RemoteIdTxTracer::default()))
    }

    fn reset_remote_id_tracer() {
        let mut st = remote_id_tracer().lock().unwrap();
        *st = RemoteIdTxTracer::default();
    }

    fn take_remote_id_tx_count() -> usize {
        remote_id_tracer().lock().unwrap().tx_count
    }

    fn trace_remote_id_sql(sql: &str) {
        let trimmed = sql.trim_start();
        let mut st = remote_id_tracer().lock().unwrap();
        if trimmed.starts_with("BEGIN") || trimmed.starts_with("begin") {
            st.in_tx = true;
            st.tx_wrote_remote_id = false;
        } else if trimmed.starts_with("COMMIT") || trimmed.starts_with("commit") {
            if st.tx_wrote_remote_id {
                st.tx_count += 1;
            }
            st.in_tx = false;
            st.tx_wrote_remote_id = false;
        } else if trimmed.starts_with("ROLLBACK") || trimmed.starts_with("rollback") {
            st.in_tx = false;
            st.tx_wrote_remote_id = false;
        } else if trimmed.contains("UPDATE articles SET remote_id") {
            if st.in_tx {
                st.tx_wrote_remote_id = true;
            } else {
                st.tx_count += 1;
            }
        }
    }

    fn open_test_pool(trace_remote_ids: bool) -> (tempfile::TempDir, DbPool) {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("sync_test.db");
        let mut writer = db::open(&db_path).unwrap();
        let reader = db::open_reader(&db_path).unwrap();
        if trace_remote_ids {
            reset_remote_id_tracer();
            writer.trace(Some(trace_remote_id_sql));
        }
        let pool = DbPool::from_connections(writer, vec![reader]);
        (dir, pool)
    }

    fn test_http_client() -> Client {
        Client::builder().no_proxy().build().unwrap()
    }

    async fn configure_sync_creds(db: &DbPool, base_url: &str) {
        let base_url = base_url.to_string();
        db.write_mut(move |conn| -> AppResult<()> {
            let tx = conn.transaction()?;
            db::set_setting(&tx, "freshrss_url", &base_url)?;
            db::set_setting(&tx, "freshrss_user", "tester")?;
            db::set_setting(&tx, "freshrss_auth", "mock-auth-token")?;
            db::set_setting(&tx, "freshrss_provider", "miniflux")?;
            tx.commit()?;
            Ok(())
        })
        .await
        .unwrap();
    }

    fn seed_articles_with_queue(
        conn: &rusqlite::Connection,
        feed_url: &str,
        count: usize,
        enqueue_read: bool,
    ) -> Vec<i64> {
        let tx = conn.unchecked_transaction().unwrap();
        let fid = db::insert_feed(
            &tx,
            feed_url,
            None,
            "Test Feed",
            None,
            crate::models::SourceType::Rss,
            None,
        )
        .unwrap();
        let mut ids = Vec::with_capacity(count);
        for i in 0..count {
            let url = format!("https://example.test/article/{i}");
            let remote_id = format!("tag:google.com,2005:reader/item/{i:08x}");
            tx.execute(
                "INSERT INTO articles(feed_id, guid, url, title, is_read, is_starred, remote_id)
                 VALUES (?1, ?2, ?3, ?4, 0, 0, ?5)",
                rusqlite::params![
                    fid,
                    format!("guid-{i}"),
                    url,
                    format!("Article {i}"),
                    remote_id
                ],
            )
            .unwrap();
            let aid = tx.last_insert_rowid();
            if enqueue_read {
                db::enqueue_sync(&tx, aid, "read", true).unwrap();
            }
            ids.push(aid);
        }
        tx.commit().unwrap();
        ids
    }

    fn build_stream_items_json(start: usize, count: usize) -> String {
        let items: Vec<serde_json::Value> = (start..start + count)
            .map(|i| {
                serde_json::json!({
                    "id": format!("tag:google.com,2005:reader/item/{i:08x}"),
                    "canonical": [{ "href": format!("https://example.test/remote/{i}") }],
                    "alternate": []
                })
            })
            .collect();
        serde_json::json!({ "items": items }).to_string()
    }

    #[tokio::test]
    async fn edit_tag_batches_250_queued_reads_into_3_requests() {
        let (_dir, db) = open_test_pool(false);
        let state = Arc::new(MockGReaderState::new());
        let base_url = start_mock_greader(Arc::clone(&state)).await;
        configure_sync_creds(&db, &base_url).await;

        db.write(|conn| {
            seed_articles_with_queue(conn, "https://example.test/feed.xml", 250, true);
        })
        .await;

        let http = test_http_client();
        sync_now(&db, &http).await.unwrap();

        let reqs = state.edit_tag_requests.lock().unwrap();
        // Regression guard: must batch into ceil(250 / 100) = 3 requests, never 250.
        assert_eq!(
            reqs.len(),
            3,
            "expected 3 batched edit-tag requests for 250 queued reads, got {}",
            reqs.len()
        );
        let chunk_sizes: Vec<usize> = reqs
            .iter()
            .map(|pairs| pairs.iter().filter(|(k, _)| k == "i").count())
            .collect();
        assert_eq!(chunk_sizes, vec![100, 100, 50]);

        let mut seen_ids = HashSet::new();
        for pairs in reqs.iter() {
            assert!(pairs.contains(&("a".to_string(), READ_TAG.to_string())));
            assert!(pairs.contains(&("T".to_string(), "mock-write-token".to_string())));
            for (k, v) in pairs {
                if k == "i" {
                    assert!(seen_ids.insert(v.clone()), "duplicate remote_id {v}");
                }
            }
        }
        assert_eq!(seen_ids.len(), 250);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn edit_tag_failed_chunk_requeues_without_overwriting_newer_edits() {
        let (_dir, db) = open_test_pool(false);
        let article_ids = db
            .write(|conn| {
                seed_articles_with_queue(conn, "https://example.test/feed.xml", 150, true)
            })
            .await;
        // Chunk 1 gets indices 0..100, chunk 2 gets indices 100..150.
        let edited_during_sync = article_ids[100];
        let db_for_hook = db.clone();

        let mut mock = MockGReaderState::new();
        mock.fail_edit_tag_call = Some(2);
        mock.on_edit_tag = Some(Arc::new(move |call_idx, _pairs| {
            if call_idx == 2 {
                // Simulate the user toggling read=false locally while chunk 2 is in flight.
                let db_clone = db_for_hook.clone();
                tokio::task::block_in_place(|| {
                    tokio::runtime::Handle::current().block_on(async move {
                        db_clone
                            .write(move |conn| {
                                db::enqueue_sync(conn, edited_during_sync, "read", false).unwrap();
                            })
                            .await;
                    });
                });
            }
        }));
        let state = Arc::new(mock);
        let base_url = start_mock_greader(Arc::clone(&state)).await;
        configure_sync_creds(&db, &base_url).await;

        let http = test_http_client();
        sync_now(&db, &http).await.unwrap();

        let remaining: HashMap<i64, bool> = db
            .read(|conn| {
                let mut stmt = conn
                    .prepare("SELECT article_id, value FROM sync_queue WHERE field = 'read'")
                    .unwrap();
                stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)? != 0)))
                    .unwrap()
                    .collect::<Result<HashMap<_, _>, _>>()
                    .unwrap()
            })
            .await;

        // Chunk 1 (100 items) succeeded; chunk 2 (50 items) failed and was requeued.
        assert_eq!(remaining.len(), 50);
        for &aid in &article_ids[..100] {
            assert!(!remaining.contains_key(&aid));
        }
        // The concurrently edited article must keep its newer `false` value.
        assert_eq!(remaining.get(&edited_during_sync), Some(&false));
        for &aid in &article_ids[101..150] {
            assert_eq!(remaining.get(&aid), Some(&true));
        }
    }

    #[tokio::test]
    async fn subscription_edit_bounded_concurrency_and_partial_failure() {
        let (_dir, db) = open_test_pool(false);
        let mut mock = MockGReaderState::new();
        mock.sub_edit_delay = Duration::from_millis(30);
        mock.fail_sub_edit_streams
            .insert("feed/https://local.test/feed-3.xml".to_string());
        mock.fail_sub_edit_streams
            .insert("feed/https://local.test/feed-9.xml".to_string());
        let state = Arc::new(mock);
        let base_url = start_mock_greader(Arc::clone(&state)).await;
        configure_sync_creds(&db, &base_url).await;

        db.write(|conn| {
            let tx = conn.unchecked_transaction().unwrap();
            for i in 0..12 {
                db::insert_feed(
                    &tx,
                    &format!("https://local.test/feed-{i}.xml"),
                    None,
                    &format!("Local {i}"),
                    None,
                    crate::models::SourceType::Rss,
                    None,
                )
                .unwrap();
            }
            tx.commit().unwrap();
        })
        .await;

        let http = test_http_client();
        // Partial subscription/edit failures must log warnings without aborting sync.
        sync_now(&db, &http).await.unwrap();

        assert_eq!(state.sub_edit_count.load(Ordering::SeqCst), 12);
        let peak = state.sub_edit_peak.load(Ordering::SeqCst);
        assert!(
            peak > 1 && peak <= SUBSCRIPTION_PUSH_CONCURRENCY,
            "expected subscription/edit peak concurrency in 2..={SUBSCRIPTION_PUSH_CONCURRENCY}, got {peak}"
        );
    }

    #[tokio::test]
    async fn stream_fetches_overlap_concurrently() {
        let (_dir, db) = open_test_pool(false);
        let mut mock = MockGReaderState::new();
        mock.stream_delay = Duration::from_millis(60);
        let state = Arc::new(mock);
        let base_url = start_mock_greader(Arc::clone(&state)).await;
        configure_sync_creds(&db, &base_url).await;

        let http = test_http_client();
        sync_now(&db, &http).await.unwrap();

        let peak = state.stream_peak.load(Ordering::SeqCst);
        // Regression guard: unread and starred streams must overlap under tokio::try_join!.
        assert_eq!(
            peak, 2,
            "expected unread and starred fetch_stream_items to overlap (peak=2), got {peak}"
        );
    }

    #[tokio::test]
    async fn sync_now_benchmark_batched_vs_sequential_baseline() {
        let server_feed_url = "https://server.test/main.xml";
        let subs_json = serde_json::json!({
            "subscriptions": [{
                "url": server_feed_url,
                "title": "Main Feed",
                "categories": []
            }]
        })
        .to_string();
        let unread_json = build_stream_items_json(0, 800);
        let starred_json = build_stream_items_json(800, 200);

        // Helper to seed an identical workload: 250 queued read edits, 20 local-only
        // feeds, and 1000 local articles matching the 1000 remote items.
        let seed_workload = |db: &DbPool| {
            let db = db.clone();
            async move {
                db.write(move |conn| {
                    let tx = conn.unchecked_transaction().unwrap();
                    let main_fid = db::insert_feed(
                        &tx,
                        server_feed_url,
                        None,
                        "Main Feed",
                        None,
                        crate::models::SourceType::Rss,
                        None,
                    )
                    .unwrap();
                    for i in 0..250 {
                        tx.execute(
                            "INSERT INTO articles(feed_id, guid, url, title, is_read, is_starred, remote_id)
                             VALUES (?1, ?2, ?3, ?4, 1, 0, ?5)",
                            rusqlite::params![
                                main_fid,
                                format!("queued-guid-{i}"),
                                format!("https://example.test/queued/{i}"),
                                format!("Queued {i}"),
                                format!("tag:google.com,2005:reader/item/q{i:06x}"),
                            ],
                        )
                        .unwrap();
                        let aid = tx.last_insert_rowid();
                        db::enqueue_sync(&tx, aid, "read", true).unwrap();
                    }
                    for i in 0..1000 {
                        tx.execute(
                            "INSERT INTO articles(feed_id, guid, url, title, is_read, is_starred, remote_id)
                             VALUES (?1, ?2, ?3, ?4, 0, 0, NULL)",
                            rusqlite::params![
                                main_fid,
                                format!("remote-guid-{i}"),
                                format!("https://example.test/remote/{i}"),
                                format!("Remote {i}"),
                            ],
                        )
                        .unwrap();
                    }
                    for i in 0..20 {
                        db::insert_feed(
                            &tx,
                            &format!("https://newlocal.test/feed-{i}.xml"),
                            None,
                            &format!("New Local {i}"),
                            None,
                            crate::models::SourceType::Rss,
                            None,
                        )
                        .unwrap();
                    }
                    tx.commit().unwrap();
                })
                .await;
            }
        };

        // ── 1. Measure batched sync_now ─────────────────────────────────────
        let (_dir_batched, db_batched) = open_test_pool(true);
        let mut mock_batched = MockGReaderState::new();
        mock_batched.request_delay = Duration::from_millis(20);
        mock_batched.subscriptions_json = subs_json.clone();
        mock_batched.unread_items_json = unread_json.clone();
        mock_batched.starred_items_json = starred_json.clone();
        let state_batched = Arc::new(mock_batched);
        let url_batched = start_mock_greader(Arc::clone(&state_batched)).await;
        configure_sync_creds(&db_batched, &url_batched).await;
        seed_workload(&db_batched).await;

        let http = test_http_client();
        reset_remote_id_tracer();
        let t0 = Instant::now();
        sync_now(&db_batched, &http).await.unwrap();
        let batched_elapsed = t0.elapsed();

        let batched_http_reqs = state_batched.total_requests.load(Ordering::SeqCst);
        let batched_edit_tag_reqs = state_batched.edit_tag_requests.lock().unwrap().len();
        let batched_tx_count = take_remote_id_tx_count();
        let batched_stream_peak = state_batched.stream_peak.load(Ordering::SeqCst);

        // Verify all 1000 remote items had their remote_id assigned.
        let assigned_count: i64 = db_batched
            .read(|conn| {
                conn.query_row(
                    "SELECT COUNT(*) FROM articles WHERE url LIKE 'https://example.test/remote/%' AND remote_id IS NOT NULL",
                    [],
                    |r| r.get(0),
                )
                .unwrap()
            })
            .await;
        assert_eq!(assigned_count, 1000);

        // ── 2. Measure sequential pre-optimization baseline ─────────────────
        let (_dir_base, db_base) = open_test_pool(true);
        let mut mock_base = MockGReaderState::new();
        mock_base.request_delay = Duration::from_millis(20);
        mock_base.subscriptions_json = subs_json;
        mock_base.unread_items_json = unread_json;
        mock_base.starred_items_json = starred_json;
        let state_base = Arc::new(mock_base);
        let url_base = start_mock_greader(Arc::clone(&state_base)).await;
        configure_sync_creds(&db_base, &url_base).await;
        seed_workload(&db_base).await;

        reset_remote_id_tracer();
        let t1 = Instant::now();
        {
            let c = creds(&db_base).await.unwrap().unwrap();
            let base = greader_base(&c.url, c.provider);
            let session = session_with_token(&http, &base, c.auth.unwrap())
                .await
                .unwrap();
            let queue = db_base.write(db::take_sync_queue).await.unwrap();
            for entry in queue {
                let tag = if entry.field == "starred" {
                    STARRED_TAG
                } else {
                    READ_TAG
                };
                let action = if entry.value { "a" } else { "r" };
                let _ = session
                    .post(&http, "edit-tag")
                    .form(&[
                        ("i", entry.remote_id.as_str()),
                        (action, tag),
                        ("T", session.token.as_str()),
                    ])
                    .send()
                    .await
                    .and_then(|r| r.error_for_status());
            }
            let subs: SubList = session
                .get(&http, "subscription/list?output=json")
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            let server_urls: HashSet<String> = subs
                .subscriptions
                .iter()
                .filter_map(|s| s.url.clone())
                .filter(|u| !u.is_empty())
                .collect();
            let local_feeds = db_base.read(db::feed_urls_for_sync).await.unwrap();
            for url in feeds_to_push(&local_feeds, &server_urls) {
                let stream = format!("feed/{url}");
                let _ = session
                    .post(&http, "subscription/edit")
                    .form(&[
                        ("ac", "subscribe"),
                        ("s", stream.as_str()),
                        ("T", session.token.as_str()),
                    ])
                    .send()
                    .await
                    .and_then(|r| r.error_for_status());
            }
            let unread = fetch_stream_items(&session, &http, READING_LIST, Some(READ_TAG))
                .await
                .unwrap();
            let starred = fetch_stream_items(&session, &http, STARRED_TAG, None)
                .await
                .unwrap();
            db_base
                .write(move |conn| -> AppResult<()> {
                    use rusqlite::{params, OptionalExtension};
                    for item in unread.iter().chain(starred.iter()) {
                        if let Some(aid) = conn
                            .query_row(
                                "SELECT id FROM articles WHERE url = ?1 LIMIT 1",
                                params![&item.url],
                                |r| r.get::<_, i64>(0),
                            )
                            .optional()?
                        {
                            conn.execute(
                                "UPDATE articles SET remote_id = ?2 WHERE id = ?1",
                                params![aid, &item.id],
                            )?;
                        }
                    }
                    Ok(())
                })
                .await
                .unwrap();
        }
        let baseline_elapsed = t1.elapsed();
        let baseline_http_reqs = state_base.total_requests.load(Ordering::SeqCst);
        let baseline_edit_tag_reqs = state_base.edit_tag_requests.lock().unwrap().len();
        let baseline_tx_count = take_remote_id_tx_count();

        eprintln!(
            "sync_now benchmark (250 edits, 20 new feeds, 1000 remote items, 20ms/req):\n\
             - baseline: elapsed={baseline_elapsed:?}, http_reqs={baseline_http_reqs}, edit_tag_reqs={baseline_edit_tag_reqs}, remote_id_txs={baseline_tx_count}\n\
             - batched:  elapsed={batched_elapsed:?}, http_reqs={batched_http_reqs}, edit_tag_reqs={batched_edit_tag_reqs}, remote_id_txs={batched_tx_count}, stream_peak={batched_stream_peak}"
        );

        // Regression assertions:
        assert_eq!(batched_edit_tag_reqs, 3);
        assert_eq!(baseline_edit_tag_reqs, 250);
        assert!(batched_http_reqs < baseline_http_reqs);
        assert_eq!(
            batched_tx_count, 1,
            "remote-ID assignment must commit in exactly 1 WAL transaction, got {batched_tx_count}"
        );
        assert_eq!(baseline_tx_count, 1000);
        assert_eq!(
            batched_stream_peak, 2,
            "unread and starred streams must overlap in flight, got peak={batched_stream_peak}"
        );
        assert!(
            batched_elapsed < baseline_elapsed,
            "expected batched runtime ({batched_elapsed:?}) < baseline ({baseline_elapsed:?})"
        );
    }
}
