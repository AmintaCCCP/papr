//! OPML import/export — the portable subscription-list format every reader
//! supports, so users can migrate in from (and out to) Reeder, Feedly, etc.

use crate::error::{AppError, AppResult};
use crate::models::Folder;
use opml::{Head, Outline, OPML};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use url::Url;

/// A subscription parsed out of an OPML file.
pub struct ImportedFeed {
    pub feed_url: String,
    pub title: String,
    /// Innermost folder name (`folder_path.last().cloned()`), kept for
    /// backward compatibility with single-level callers.
    pub folder: Option<String>,
    /// Full hierarchy of ancestor folder names from outermost to innermost.
    /// Empty for top-level (ungrouped) feeds.
    pub folder_path: Vec<String>,
}

/// Parse an OPML document into a flat list of feeds with their folder paths.
///
/// The document is run through [`tidy`] first: real-world OPML exports (Readwise
/// Reader and many others) routinely emit bare `&` characters inside feed URLs
/// (`?type=etoc&feed=rss`) and titles (`Cell Death & Disease`) rather than the
/// well-formed `&amp;`. The `opml` crate's strict XML parser rejects the *entire*
/// document on the first such `&`, so without this step a single stray ampersand
/// anywhere silently fails the whole import.
pub fn parse(content: &str) -> AppResult<Vec<ImportedFeed>> {
    let doc = OPML::from_str(&tidy(content)).map_err(|e| AppError::Opml(e.to_string()))?;
    // Real-world OPML exports routinely repeat the same feed URL across
    // folders (NetNewsWire dumps its "Today" group, "All Articles", and
    // "Unread" views from the same source). Deduplicate by `xml_url` and
    // keep the first occurrence (preserves the user's original folder).
    let mut seen: HashSet<String> = HashSet::new();
    let mut feeds = Vec::new();
    let mut collect_into: Vec<ImportedFeed> = Vec::new();
    for outline in &doc.body.outlines {
        collect(outline, &mut collect_into);
    }
    for feed in collect_into {
        if crate::net_guard::validate_public_url(&feed.feed_url).is_err() {
            continue;
        }
        if seen.insert(feed.feed_url.clone()) {
            feeds.push(feed);
        }
    }
    Ok(feeds)
}

/// Escape bare `&` — those not already opening a valid XML entity — into `&amp;`,
/// so an otherwise non-well-formed real-world OPML file parses instead of being
/// rejected wholesale. A `&` that already begins a valid entity is left as-is, so
/// a correctly-escaped file round-trips unchanged (no `&amp;` → `&amp;amp;`).
fn tidy(content: &str) -> String {
    let mut out = String::with_capacity(content.len() + 32);
    for (idx, c) in content.char_indices() {
        if c == '&' && !starts_valid_entity(&content[idx + 1..]) {
            out.push_str("&amp;");
        } else {
            out.push(c);
        }
    }
    out
}

/// Does `rest` (the text immediately following a `&`) begin a valid XML entity
/// reference — a named entity (`amp;`/`lt;`/`gt;`/`quot;`/`apos;`) or a numeric
/// one (`#123;` / `#x1F;`)? Used by [`tidy`] to leave already-escaped `&` alone.
fn starts_valid_entity(rest: &str) -> bool {
    for name in ["amp;", "lt;", "gt;", "quot;", "apos;"] {
        if rest.starts_with(name) {
            return true;
        }
    }
    if let Some(after) = rest.strip_prefix('#') {
        let (body, hex) = match after.strip_prefix(['x', 'X']) {
            Some(b) => (b, true),
            None => (after, false),
        };
        if let Some(semi) = body.find(';') {
            return semi > 0
                && body[..semi].chars().all(|c| {
                    if hex {
                        c.is_ascii_hexdigit()
                    } else {
                        c.is_ascii_digit()
                    }
                });
        }
    }
    false
}

/// The human-facing label of an outline: its `text` attribute, falling back to
/// the `title` attribute. Many OPML exporters label folder/feed outlines with
/// only `title` (which the spec permits), leaving `text` empty.
///
/// A *whitespace-only* attribute counts as absent, not present: a folder
/// outline labelled `text=" "` would otherwise pass its blank name down to
/// `db::create_folder` (via `import_opml` → `folder_id_by_name`), which trims
/// it to `""` — and `db::create_folder` now rejects an empty name, so the whole
/// transactional import would abort on one stray outline. Treating a blank
/// label as `None` here keeps such a feed importing as ungrouped (and a
/// blank-labelled feed outline falling back to its URL for a title) instead.
fn outline_label(outline: &Outline) -> Option<&str> {
    let label = if !outline.text.trim().is_empty() {
        Some(outline.text.as_str())
    } else {
        outline.title.as_deref()
    };
    label.filter(|t| !t.trim().is_empty())
}

fn collect(root: &Outline, out: &mut Vec<ImportedFeed>) {
    let max_depth = crate::db::MAX_FOLDER_DEPTH;
    // Explicit stack avoids stack overflow on maliciously deep OPML documents.
    enum Frame<'a> {
        Enter(&'a Outline),
        Exit,
    }
    let mut path: Vec<String> = Vec::new();
    let mut stack: Vec<Frame<'_>> = vec![Frame::Enter(root)];

    while let Some(frame) = stack.pop() {
        match frame {
            Frame::Exit => {
                path.pop();
            }
            Frame::Enter(outline) => {
                if let Some(url) = &outline.xml_url {
                    let title = outline_label(outline).unwrap_or(url).to_string();
                    out.push(ImportedFeed {
                        feed_url: url.clone(),
                        title,
                        folder: path.last().cloned(),
                        folder_path: path.clone(),
                    });
                }
                if outline.outlines.is_empty() {
                    continue;
                }
                // A folder outline contributes a path segment up to MAX_FOLDER_DEPTH.
                // Deeper outlines are still walked iteratively so feeds aren't lost.
                let pushed = if outline.xml_url.is_none() && path.len() < max_depth {
                    if let Some(label) = outline_label(outline) {
                        path.push(label.trim().to_string());
                        true
                    } else {
                        false
                    }
                } else {
                    false
                };
                if pushed {
                    stack.push(Frame::Exit);
                }
                for child in outline.outlines.iter().rev() {
                    stack.push(Frame::Enter(child));
                }
            }
        }
    }
}

/// Build an OPML document from `(title, feed_url, folder)` tuples.
///
/// Empty `feed_url` entries are skipped (a feed with no URL has no meaning in
/// OPML and would not round-trip through `parse`). `folder` is treated as
/// ungrouped if it is `None`, the empty string, or whitespace-only — this
/// matches the `parse` side, where blank folder outlines are mapped to
/// ungrouped feeds.
pub fn build(feeds: &[(String, String, Option<String>)]) -> AppResult<String> {
    let mut doc = OPML {
        head: Some(Head {
            title: Some("Papr Subscriptions".to_string()),
            ..Head::default()
        }),
        ..OPML::default()
    };

    let mut by_folder: BTreeMap<Option<String>, Vec<Outline>> = BTreeMap::new();
    for (title, url, folder) in feeds {
        let trimmed_url = url.trim();
        if trimmed_url.is_empty() {
            // Skip entries with no feed URL: they would not round-trip through
            // parse() anyway (xml_url is required for a feed outline).
            continue;
        }
        // Normalise folder name so that empty/whitespace-only values land in
        // the same ungrouped bucket as `None`. This keeps `build` symmetric
        // with `parse`, where blank folder labels are mapped to ungrouped.
        let normalised_folder = folder
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let outline = Outline {
            text: title.clone(),
            xml_url: Some(trimmed_url.to_string()),
            r#type: Some("rss".to_string()),
            ..Outline::default()
        };
        by_folder
            .entry(normalised_folder)
            .or_default()
            .push(outline);
    }

    for (folder, outlines) in by_folder {
        match folder {
            Some(name) => doc.body.outlines.push(Outline {
                text: name,
                outlines,
                ..Outline::default()
            }),
            None => doc.body.outlines.extend(outlines),
        }
    }

    doc.to_string().map_err(|e| AppError::Opml(e.to_string()))
}

/// Build a nested OPML document from the folder hierarchy and `(title, feed_url, folder_id)` tuples.
///
/// Folders are output recursively according to `parent_id` with cycle protection.
/// Empty folders (containing no feeds in their entire subtree) are omitted;
/// ungrouped feeds (`folder_id == None` or referencing an unknown folder) are
/// emitted at the top level.
pub fn build_nested(
    folders: &[Folder],
    feeds: &[(String, String, Option<i64>)],
) -> AppResult<String> {
    let mut doc = OPML {
        head: Some(Head {
            title: Some("Papr Subscriptions".to_string()),
            ..Head::default()
        }),
        ..OPML::default()
    };

    let folder_by_id: HashMap<i64, &Folder> = folders.iter().map(|f| (f.id, f)).collect();
    let mut children_by_parent: HashMap<Option<i64>, Vec<&Folder>> = HashMap::new();
    for folder in folders {
        // Treat folders pointing to a non-existent or self parent as roots.
        let parent_key = folder
            .parent_id
            .filter(|pid| *pid != folder.id && folder_by_id.contains_key(pid));
        children_by_parent
            .entry(parent_key)
            .or_default()
            .push(folder);
    }
    for list in children_by_parent.values_mut() {
        list.sort_by(|a, b| {
            a.position
                .cmp(&b.position)
                .then_with(|| a.name.cmp(&b.name))
        });
    }

    let mut feeds_by_folder: HashMap<Option<i64>, Vec<Outline>> = HashMap::new();
    for (title, url, folder_id) in feeds {
        let trimmed_url = url.trim();
        if trimmed_url.is_empty() {
            continue;
        }
        let target_folder = folder_id.filter(|fid| folder_by_id.contains_key(fid));
        feeds_by_folder
            .entry(target_folder)
            .or_default()
            .push(Outline {
                text: title.clone(),
                xml_url: Some(trimmed_url.to_string()),
                r#type: Some("rss".to_string()),
                ..Outline::default()
            });
    }

    let max_depth = crate::db::MAX_FOLDER_DEPTH;
    // Iterative post-order traversal avoids stack overflow on deep or cyclic
    // synthetic folder slices while enforcing MAX_FOLDER_DEPTH. At the depth
    // cap, descendant feeds are flattened into the depth-cap folder outline so
    // no subscriptions are dropped on export.
    fn collect_descendant_feeds(
        start_id: i64,
        children_by_parent: &HashMap<Option<i64>, Vec<&Folder>>,
        feeds_by_folder: &HashMap<Option<i64>, Vec<Outline>>,
        visited: &mut HashSet<i64>,
    ) -> Vec<Outline> {
        let mut out = Vec::new();
        let mut stack = vec![start_id];
        while let Some(curr) = stack.pop() {
            if !visited.insert(curr) {
                continue;
            }
            if let Some(direct) = feeds_by_folder.get(&Some(curr)) {
                out.extend(direct.iter().cloned());
            }
            if let Some(kids) = children_by_parent.get(&Some(curr)) {
                for kid in kids.iter().rev() {
                    if !visited.contains(&kid.id) {
                        stack.push(kid.id);
                    }
                }
            }
        }
        out
    }

    fn build_folder_outline(
        root: &Folder,
        children_by_parent: &HashMap<Option<i64>, Vec<&Folder>>,
        feeds_by_folder: &HashMap<Option<i64>, Vec<Outline>>,
        visited: &mut HashSet<i64>,
        max_depth: usize,
    ) -> Option<Outline> {
        enum Frame<'a> {
            Enter(&'a Folder, usize),
            Exit(&'a Folder, usize),
        }
        let mut stack: Vec<Frame<'_>> = vec![Frame::Enter(root, 1)];
        let mut children_acc: HashMap<i64, Vec<Outline>> = HashMap::new();
        let mut built: HashMap<i64, Outline> = HashMap::new();

        while let Some(frame) = stack.pop() {
            match frame {
                Frame::Enter(folder, depth) => {
                    if !visited.insert(folder.id) {
                        continue;
                    }
                    let mut outlines = Vec::new();
                    if depth >= max_depth {
                        if let Some(kids) = children_by_parent.get(&Some(folder.id)) {
                            for kid in kids {
                                outlines.extend(collect_descendant_feeds(
                                    kid.id,
                                    children_by_parent,
                                    feeds_by_folder,
                                    visited,
                                ));
                            }
                        }
                        if let Some(direct_feeds) = feeds_by_folder.get(&Some(folder.id)) {
                            outlines.extend(direct_feeds.iter().cloned());
                        }
                        let name = folder.name.trim();
                        if !outlines.is_empty() && !name.is_empty() {
                            built.insert(
                                folder.id,
                                Outline {
                                    text: name.to_string(),
                                    outlines,
                                    ..Outline::default()
                                },
                            );
                        }
                    } else {
                        children_acc.insert(folder.id, Vec::new());
                        stack.push(Frame::Exit(folder, depth));
                        if let Some(kids) = children_by_parent.get(&Some(folder.id)) {
                            for kid in kids.iter().rev() {
                                if !visited.contains(&kid.id) {
                                    stack.push(Frame::Enter(kid, depth + 1));
                                }
                            }
                        }
                    }
                }
                Frame::Exit(folder, _depth) => {
                    let mut outlines = children_acc.remove(&folder.id).unwrap_or_default();
                    if let Some(kids) = children_by_parent.get(&Some(folder.id)) {
                        for kid in kids {
                            if let Some(child_outline) = built.remove(&kid.id) {
                                outlines.push(child_outline);
                            }
                        }
                    }
                    if let Some(direct_feeds) = feeds_by_folder.get(&Some(folder.id)) {
                        outlines.extend(direct_feeds.iter().cloned());
                    }
                    let name = folder.name.trim();
                    if !outlines.is_empty() && !name.is_empty() {
                        built.insert(
                            folder.id,
                            Outline {
                                text: name.to_string(),
                                outlines,
                                ..Outline::default()
                            },
                        );
                    }
                }
            }
        }
        built.remove(&root.id)
    }

    let mut visited = HashSet::new();
    if let Some(roots) = children_by_parent.get(&None) {
        for root in roots {
            if let Some(outline) = build_folder_outline(
                root,
                &children_by_parent,
                &feeds_by_folder,
                &mut visited,
                max_depth,
            ) {
                doc.body.outlines.push(outline);
            }
        }
    }
    if let Some(ungrouped) = feeds_by_folder.remove(&None) {
        doc.body.outlines.extend(ungrouped);
    }

    doc.to_string().map_err(|e| AppError::Opml(e.to_string()))
}

/// A single candidate subscription parsed from an OPML document for preview.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpmlPreviewItem {
    pub title: String,
    pub xml_url: String,
    pub html_url: Option<String>,
    /// Display group name (folder path joined by `" / "`, or `None` when ungrouped).
    pub group_name: Option<String>,
    /// Full hierarchy of ancestor folder names from outermost to innermost.
    pub folder_path: Vec<String>,
    /// Normalized feed URL used for deduplication comparisons.
    pub normalized_url: String,
    /// `true` when this feed's normalized URL matches an existing subscription.
    pub already_subscribed: bool,
}

/// A folder group of previewed OPML subscriptions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpmlPreviewGroup {
    /// `None` represents top-level ungrouped feeds.
    pub name: Option<String>,
    pub items: Vec<OpmlPreviewItem>,
}

/// Side-effect-free preview summary of an OPML document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpmlPreview {
    pub groups: Vec<OpmlPreviewGroup>,
    pub total_feeds: usize,
    pub already_subscribed_count: usize,
    pub new_feeds_count: usize,
    pub group_count: usize,
}

/// Normalize a feed URL for reliable duplicate detection across OPML imports
/// and existing subscriptions:
/// - trims surrounding whitespace
/// - lowercases scheme and host
/// - strips default ports (`:80` for `http`, `:443` for `https`)
/// - removes `#fragment`
/// - removes trailing `/` from non-empty paths (and root `/`)
pub fn normalize_feed_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Ok(mut parsed) = Url::parse(trimmed) {
        parsed.set_fragment(None);
        let scheme = parsed.scheme().to_ascii_lowercase();
        let host = parsed.host_str().map(|h| h.to_ascii_lowercase());
        if let Some(host_str) = host {
            let port_part = match (scheme.as_str(), parsed.port()) {
                ("http", Some(80)) | ("https", Some(443)) | (_, None) => String::new(),
                (_, Some(p)) => format!(":{p}"),
            };
            let path = parsed.path().trim_end_matches('/');
            let query = parsed.query().map(|q| format!("?{q}")).unwrap_or_default();
            return format!("{scheme}://{host_str}{port_part}{path}{query}");
        }
        return parsed.as_str().trim_end_matches('/').to_string();
    }
    trimmed.trim_end_matches('/').to_ascii_lowercase()
}

/// Pure, side-effect-free OPML preview parser.
///
/// Parses an OPML document into grouped candidate feeds, deduplicates repeated
/// URLs within the document by [`normalize_feed_url`], and marks each item's
/// `already_subscribed` flag against `existing_urls`.
pub fn parse_opml_preview(content: &str, existing_urls: &[String]) -> AppResult<OpmlPreview> {
    let doc = OPML::from_str(&tidy(content)).map_err(|e| AppError::Opml(e.to_string()))?;

    let existing_set: HashSet<String> = existing_urls
        .iter()
        .map(|u| normalize_feed_url(u))
        .filter(|u| !u.is_empty())
        .collect();

    let mut raw_items: Vec<(String, String, Option<String>, Vec<String>)> = Vec::new();
    for outline in &doc.body.outlines {
        collect_preview(outline, &mut raw_items);
    }

    let mut seen: HashSet<String> = HashSet::new();
    let mut group_order: Vec<Option<String>> = Vec::new();
    let mut grouped: HashMap<Option<String>, Vec<OpmlPreviewItem>> = HashMap::new();
    let mut total_feeds = 0usize;
    let mut already_subscribed_count = 0usize;

    for (xml_url, title, html_url, folder_path) in raw_items {
        let trimmed_url = xml_url.trim();
        if trimmed_url.is_empty() {
            continue;
        }
        // Match `parse()`: never surface local/internal/metadata or non-HTTP
        // URLs that the importer would refuse to store or fetch.
        if crate::net_guard::validate_public_url(trimmed_url).is_err() {
            continue;
        }
        let normalized_url = normalize_feed_url(trimmed_url);
        if normalized_url.is_empty() || !seen.insert(normalized_url.clone()) {
            continue;
        }
        let already_subscribed = existing_set.contains(&normalized_url);
        if already_subscribed {
            already_subscribed_count += 1;
        }
        total_feeds += 1;

        let group_name = if folder_path.is_empty() {
            None
        } else {
            Some(folder_path.join(" / "))
        };
        if !grouped.contains_key(&group_name) {
            group_order.push(group_name.clone());
        }
        grouped
            .entry(group_name.clone())
            .or_default()
            .push(OpmlPreviewItem {
                title,
                xml_url: trimmed_url.to_string(),
                html_url,
                group_name,
                folder_path,
                normalized_url,
                already_subscribed,
            });
    }

    // Place named groups first in encounter order, ungrouped (`None`) last.
    let mut groups = Vec::with_capacity(group_order.len());
    let mut ungrouped_group: Option<OpmlPreviewGroup> = None;
    for key in group_order {
        if let Some(items) = grouped.remove(&key) {
            let group = OpmlPreviewGroup {
                name: key.clone(),
                items,
            };
            if key.is_none() {
                ungrouped_group = Some(group);
            } else {
                groups.push(group);
            }
        }
    }
    if let Some(ug) = ungrouped_group {
        groups.push(ug);
    }

    let group_count = groups.len();
    let new_feeds_count = total_feeds.saturating_sub(already_subscribed_count);
    Ok(OpmlPreview {
        groups,
        total_feeds,
        already_subscribed_count,
        new_feeds_count,
        group_count,
    })
}

fn collect_preview(root: &Outline, out: &mut Vec<(String, String, Option<String>, Vec<String>)>) {
    let max_depth = crate::db::MAX_FOLDER_DEPTH;
    enum Frame<'a> {
        Enter(&'a Outline),
        Exit,
    }
    let mut path: Vec<String> = Vec::new();
    let mut stack: Vec<Frame<'_>> = vec![Frame::Enter(root)];

    while let Some(frame) = stack.pop() {
        match frame {
            Frame::Exit => {
                path.pop();
            }
            Frame::Enter(outline) => {
                if let Some(url) = &outline.xml_url {
                    let trimmed = url.trim();
                    if !trimmed.is_empty() {
                        let title = outline_label(outline).unwrap_or(trimmed).to_string();
                        let html_url = outline
                            .html_url
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string);
                        out.push((trimmed.to_string(), title, html_url, path.clone()));
                    }
                }
                if outline.outlines.is_empty() {
                    continue;
                }
                let pushed = if outline.xml_url.is_none() && path.len() < max_depth {
                    if let Some(label) = outline_label(outline) {
                        path.push(label.trim().to_string());
                        true
                    } else {
                        false
                    }
                } else {
                    false
                };
                if pushed {
                    stack.push(Frame::Exit);
                }
                for child in outline.outlines.iter().rev() {
                    stack.push(Frame::Enter(child));
                }
            }
        }
    }
}

/// Build a nested OPML 2.0 document containing only the feeds whose IDs are in
/// `selected_feed_ids`, preserving the folder `<outline>` hierarchy and
/// omitting folders that have no selected feeds.
pub fn export_opml_filtered(
    folders: &[Folder],
    feeds: &[(i64, String, String, Option<i64>)],
    selected_feed_ids: &[i64],
) -> AppResult<String> {
    let selected: HashSet<i64> = selected_feed_ids.iter().copied().collect();
    let filtered: Vec<(String, String, Option<i64>)> = feeds
        .iter()
        .filter(|(id, _, _, _)| selected.contains(id))
        .map(|(_, title, url, folder_id)| (title.clone(), url.clone(), *folder_id))
        .collect();
    build_nested(folders, &filtered)
}

#[cfg(test)]
mod tests {
    use super::{build, parse};

    #[test]
    fn parses_flat_feed_list() {
        let xml = r#"<opml version="2.0"><head/><body>
            <outline text="Blog A" xmlUrl="https://a.example/feed.xml"/>
            <outline text="Blog B" xmlUrl="https://b.example/feed.xml"/>
        </body></opml>"#;
        let feeds = parse(xml).expect("parse");
        assert_eq!(feeds.len(), 2);
        assert_eq!(feeds[0].title, "Blog A");
        assert_eq!(feeds[0].feed_url, "https://a.example/feed.xml");
        assert!(feeds[0].folder.is_none());
    }

    #[test]
    fn parses_feeds_nested_in_a_folder() {
        let xml = r#"<opml version="2.0"><head/><body>
            <outline text="Tech">
                <outline text="Feed 1" xmlUrl="https://1.example/f"/>
                <outline text="Feed 2" xmlUrl="https://2.example/f"/>
            </outline>
        </body></opml>"#;
        let feeds = parse(xml).expect("parse");
        assert_eq!(feeds.len(), 2);
        assert!(feeds.iter().all(|f| f.folder.as_deref() == Some("Tech")));
    }

    #[test]
    fn folder_label_falls_back_to_title_attribute() {
        // A folder outline labelled only with `title` (no `text`) — common in
        // real-world exports. Its feeds must land in a folder named "News",
        // not a folder with an empty name.
        let xml = r#"<opml version="2.0"><head/><body>
            <outline title="News">
                <outline text="Feed" xmlUrl="https://n.example/f"/>
            </outline>
        </body></opml>"#;
        let feeds = parse(xml).expect("parse");
        assert_eq!(feeds.len(), 1);
        assert_eq!(feeds[0].folder.as_deref(), Some("News"));
    }

    #[test]
    fn feed_title_falls_back_to_title_then_url() {
        let xml = r#"<opml version="2.0"><head/><body>
            <outline title="Titled Feed" xmlUrl="https://t.example/f"/>
            <outline xmlUrl="https://u.example/f"/>
        </body></opml>"#;
        let feeds = parse(xml).expect("parse");
        assert_eq!(feeds[0].title, "Titled Feed");
        // No text and no title — the URL itself is the last-resort label.
        assert_eq!(feeds[1].title, "https://u.example/f");
    }

    #[test]
    fn build_round_trips_through_parse() {
        let input = vec![
            (
                "Folderless".to_string(),
                "https://x.example/f".to_string(),
                None,
            ),
            (
                "In Folder".to_string(),
                "https://y.example/f".to_string(),
                Some("Tech".to_string()),
            ),
        ];
        let xml = build(&input).expect("build");
        let feeds = parse(&xml).expect("re-parse");
        assert_eq!(feeds.len(), 2);
        let folderless = feeds
            .iter()
            .find(|f| f.feed_url == "https://x.example/f")
            .expect("folderless feed");
        assert!(folderless.folder.is_none());
        let foldered = feeds
            .iter()
            .find(|f| f.feed_url == "https://y.example/f")
            .expect("foldered feed");
        assert_eq!(foldered.title, "In Folder");
        assert_eq!(foldered.folder.as_deref(), Some("Tech"));
    }

    #[test]
    fn blank_folder_label_imports_feeds_as_ungrouped() {
        // A folder outline labelled with only whitespace must not carry that
        // blank name down to `db::create_folder` (which now rejects an empty
        // name and would abort the whole transactional import). Its feeds
        // import ungrouped instead.
        let xml = "<opml version=\"2.0\"><head/><body>\
            <outline text=\"   \">\
                <outline text=\"Feed\" xmlUrl=\"https://b.example/f\"/>\
            </outline>\
        </body></opml>";
        let feeds = parse(xml).expect("parse");
        assert_eq!(feeds.len(), 1);
        assert!(
            feeds[0].folder.is_none(),
            "a whitespace-only folder label must resolve to ungrouped"
        );
    }

    #[test]
    fn blank_feed_label_falls_back_to_url() {
        // A feed outline whose `text` is only whitespace is treated as
        // unlabelled — its URL is the last-resort title, not a blank string.
        let xml = "<opml version=\"2.0\"><head/><body>\
            <outline text=\"  \" xmlUrl=\"https://u.example/f\"/>\
        </body></opml>";
        let feeds = parse(xml).expect("parse");
        assert_eq!(feeds[0].title, "https://u.example/f");
    }

    #[test]
    fn parse_rejects_malformed_document() {
        assert!(parse("not opml at all").is_err());
    }

    #[test]
    fn bare_ampersands_are_tolerated() {
        // Real-world exports emit raw `&` in URLs and titles instead of `&amp;`.
        // A single one used to fail the whole document; the import must now
        // survive, with the `&` preserved in the decoded value.
        let xml = r#"<opml version="1.0"><head/><body>
            <outline title="Cell Death & Disease" type="rss"
                     xmlUrl="https://www.science.org/action/showFeed?type=etoc&feed=rss&jc=stm"/>
        </body></opml>"#;
        let feeds = parse(xml).expect("a bare & must not fail the parse");
        assert_eq!(feeds.len(), 1);
        assert_eq!(feeds[0].title, "Cell Death & Disease");
        assert_eq!(
            feeds[0].feed_url,
            "https://www.science.org/action/showFeed?type=etoc&feed=rss&jc=stm"
        );
    }

    #[test]
    fn already_escaped_entities_round_trip() {
        // A correctly-escaped file must be left untouched: `&amp;` stays a single
        // `&` rather than being double-escaped into `&amp;amp;`.
        let xml = r#"<opml version="1.0"><head/><body>
            <outline title="Tom &amp; Jerry &#39;90" xmlUrl="https://x.example/f?a=1&amp;b=2"/>
        </body></opml>"#;
        let feeds = parse(xml).expect("parse");
        assert_eq!(feeds[0].title, "Tom & Jerry '90");
        assert_eq!(feeds[0].feed_url, "https://x.example/f?a=1&b=2");
    }

    #[test]
    fn duplicate_feed_url_is_collapsed() {
        // NetNewsWire-style OPML exports repeat the same feed across
        // multiple folder views ("Today", "All Articles", "Unread").
        // The importer must collapse them by xml_url and keep the
        // first occurrence (preserving the user's original folder).
        let xml = r#"<opml version="1.0"><head/><body>
            <outline title="Today" xmlUrl="https://x.example/feed"/>
            <outline title="All Articles" xmlUrl="https://x.example/feed"/>
            <outline title="Other" xmlUrl="https://y.example/feed"/>
        </body></opml>"#;
        let feeds = parse(xml).expect("parse");
        assert_eq!(feeds.len(), 2);
        assert_eq!(feeds[0].feed_url, "https://x.example/feed");
        assert_eq!(feeds[0].title, "Today");
        assert_eq!(feeds[1].feed_url, "https://y.example/feed");
    }

    #[test]
    fn parse_skips_loopback_private_metadata_and_non_http_urls() {
        let xml = r#"<opml version="2.0"><head/><body>
            <outline text="Public" xmlUrl="https://public.example/feed.xml"/>
            <outline text="Loopback" xmlUrl="http://127.0.0.1:8080/feed.xml"/>
            <outline text="Localhost" xmlUrl="http://localhost/feed.xml"/>
            <outline text="Metadata" xmlUrl="http://169.254.169.254/latest/meta-data/"/>
            <outline text="Private" xmlUrl="http://10.0.0.1/feed.xml"/>
            <outline text="IPv6 Loopback" xmlUrl="http://[::1]/feed.xml"/>
            <outline text="File" xmlUrl="file:///etc/passwd"/>
        </body></opml>"#;
        let feeds = parse(xml).expect("parse");
        assert_eq!(feeds.len(), 1);
        assert_eq!(feeds[0].feed_url, "https://public.example/feed.xml");
    }

    #[test]
    fn parses_deeply_nested_folder_paths() {
        let xml = r#"<opml version="2.0"><head/><body>
            <outline text="Tech">
                <outline text="Languages">
                    <outline text="Rust">
                        <outline text="This Week in Rust" xmlUrl="https://rust.example/feed.xml"/>
                    </outline>
                </outline>
                <outline text="General Tech" xmlUrl="https://tech.example/feed.xml"/>
            </outline>
            <outline text="Top Level" xmlUrl="https://top.example/feed.xml"/>
        </body></opml>"#;
        let feeds = parse(xml).expect("parse");
        assert_eq!(feeds.len(), 3);
        assert_eq!(feeds[0].folder_path, vec!["Tech", "Languages", "Rust"]);
        assert_eq!(feeds[0].folder.as_deref(), Some("Rust"));
        assert_eq!(feeds[1].folder_path, vec!["Tech"]);
        assert_eq!(feeds[1].folder.as_deref(), Some("Tech"));
        assert!(feeds[2].folder_path.is_empty());
        assert!(feeds[2].folder.is_none());
    }

    #[test]
    fn build_nested_round_trips_multi_level_hierarchy_and_ungrouped() {
        use super::build_nested;
        use crate::models::Folder;

        let folders = vec![
            Folder {
                id: 1,
                name: "Tech".into(),
                position: 1,
                parent_id: None,
                unread_count: 0,
            },
            Folder {
                id: 2,
                name: "Systems".into(),
                position: 2,
                parent_id: Some(1),
                unread_count: 0,
            },
            Folder {
                id: 3,
                name: "Rust".into(),
                position: 3,
                parent_id: Some(2),
                unread_count: 0,
            },
            Folder {
                id: 4,
                name: "Empty Folder".into(),
                position: 4,
                parent_id: None,
                unread_count: 0,
            },
        ];
        let feeds = vec![
            (
                "Rust Blog".into(),
                "https://blog.rust-lang.org/feed.xml".into(),
                Some(3),
            ),
            (
                "Tech Daily".into(),
                "https://tech.example/rss".into(),
                Some(1),
            ),
            (
                "Loose Feed".into(),
                "https://loose.example/rss".into(),
                None,
            ),
        ];

        let xml = build_nested(&folders, &feeds).expect("build_nested");
        assert!(!xml.contains("Empty Folder"));

        let parsed = parse(&xml).expect("re-parse nested OPML");
        assert_eq!(parsed.len(), 3);

        let rust = parsed
            .iter()
            .find(|f| f.feed_url == "https://blog.rust-lang.org/feed.xml")
            .expect("rust feed");
        assert_eq!(rust.folder_path, vec!["Tech", "Systems", "Rust"]);

        let tech = parsed
            .iter()
            .find(|f| f.feed_url == "https://tech.example/rss")
            .expect("tech feed");
        assert_eq!(tech.folder_path, vec!["Tech"]);

        let loose = parsed
            .iter()
            .find(|f| f.feed_url == "https://loose.example/rss")
            .expect("loose feed");
        assert!(loose.folder_path.is_empty());
    }

    #[test]
    fn deeply_nested_opml_parse_and_export_cap_depth_without_overflow() {
        let depth = crate::db::MAX_FOLDER_DEPTH + 10;
        let mut xml = String::from(r#"<opml version="2.0"><head/><body>"#);
        for i in 0..depth {
            xml.push_str(&format!(r#"<outline text="L{i}">"#));
        }
        xml.push_str(r#"<outline text="Deep Feed" xmlUrl="https://deep.example/rss"/>"#);
        for _ in 0..depth {
            xml.push_str("</outline>");
        }
        xml.push_str("</body></opml>");

        let parsed = parse(&xml).expect("parse deep OPML");
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].folder_path.len(), crate::db::MAX_FOLDER_DEPTH);
        assert_eq!(parsed[0].folder_path[0], "L0");

        let folders: Vec<crate::models::Folder> = (0..depth)
            .map(|i| crate::models::Folder {
                id: (i + 1) as i64,
                name: format!("L{i}"),
                position: i as i64,
                parent_id: if i == 0 { None } else { Some(i as i64) },
                unread_count: 0,
            })
            .collect();
        let feeds = vec![(
            "Deep Feed".to_string(),
            "https://deep.example/rss".to_string(),
            Some(depth as i64),
        )];
        let exported = super::build_nested(&folders, &feeds).expect("build_nested deep");
        let reparsed = parse(&exported).expect("reparse deep");
        assert_eq!(reparsed.len(), 1);
        assert_eq!(reparsed[0].folder_path.len(), crate::db::MAX_FOLDER_DEPTH);
    }

    #[test]
    fn build_nested_terminates_on_cyclic_folders() {
        let folders = vec![
            crate::models::Folder {
                id: 1,
                name: "A".into(),
                position: 1,
                parent_id: Some(2),
                unread_count: 0,
            },
            crate::models::Folder {
                id: 2,
                name: "B".into(),
                position: 2,
                parent_id: Some(1),
                unread_count: 0,
            },
        ];
        let feeds = vec![("F".into(), "https://cycle.example/rss".into(), Some(1))];
        let out = super::build_nested(&folders, &feeds).expect("cycle must terminate");
        assert!(out.contains("<opml"));
    }

    #[test]
    fn nested_opml_handles_empty_folders_cjk_special_chars_and_title_only() {
        let xml = r#"<opml version="2.0"><head/><body>
            <outline title="技术 & 阅读">
                <outline title="AI &lt;ML&gt; &amp; Notes">
                    <outline text="中文博客" xmlUrl="https://cjk.example/rss"/>
                </outline>
                <outline text="Empty Child"/>
            </outline>
            <outline text="Empty Root">
                <outline text="Also Empty"/>
            </outline>
        </body></opml>"#;
        let parsed = parse(xml).expect("parse edge cases");
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].title, "中文博客");
        assert_eq!(
            parsed[0].folder_path,
            vec!["技术 & 阅读", "AI <ML> & Notes"]
        );

        let folders = vec![
            crate::models::Folder {
                id: 1,
                name: "技术 & 阅读".into(),
                position: 1,
                parent_id: None,
                unread_count: 0,
            },
            crate::models::Folder {
                id: 2,
                name: "AI <ML> & Notes".into(),
                position: 2,
                parent_id: Some(1),
                unread_count: 0,
            },
            crate::models::Folder {
                id: 3,
                name: "Empty Nested".into(),
                position: 3,
                parent_id: Some(1),
                unread_count: 0,
            },
        ];
        let exported = super::build_nested(
            &folders,
            &[("中文博客".into(), "https://cjk.example/rss".into(), Some(2))],
        )
        .expect("export edge cases");
        assert!(!exported.contains("Empty Nested"));
        let reparsed = parse(&exported).expect("reparse edge cases");
        assert_eq!(reparsed.len(), 1);
        assert_eq!(
            reparsed[0].folder_path,
            vec!["技术 & 阅读", "AI <ML> & Notes"]
        );
    }

    #[test]
    fn normalize_feed_url_canonicalizes_case_ports_trailing_slash_and_fragment() {
        use super::normalize_feed_url;

        assert_eq!(
            normalize_feed_url("  HTTPS://Example.COM:443/feed/  "),
            "https://example.com/feed"
        );
        assert_eq!(
            normalize_feed_url("http://example.com:80/rss?a=1#section"),
            "http://example.com/rss?a=1"
        );
        assert_eq!(
            normalize_feed_url("https://example.com/"),
            "https://example.com"
        );
        assert_eq!(
            normalize_feed_url("https://example.com:8443/feed/"),
            "https://example.com:8443/feed"
        );
    }

    #[test]
    fn parse_opml_preview_groups_deduplicates_and_marks_existing() {
        use super::parse_opml_preview;

        let xml = r#"<opml version="2.0"><head/><body>
            <outline text="AI 前沿">
                <outline text="Latent Space" xmlUrl="https://latent.space/feed/" htmlUrl="https://latent.space"/>
                <outline text="OpenAI News" xmlUrl="https://openai.com/news/rss.xml"/>
                <outline text="Latent Space Dup" xmlUrl="HTTPS://LATENT.SPACE:443/feed"/>
            </outline>
            <outline text="独立博客">
                <outline text="Simon Willison" xmlUrl="https://simonwillison.net/atom/everything/"/>
            </outline>
            <outline text="Loose Feed" xmlUrl="https://loose.example/rss"/>
        </body></opml>"#;

        let existing = vec!["https://OPENAI.COM/news/rss.xml/".to_string()];
        let preview = parse_opml_preview(xml, &existing).expect("preview");

        assert_eq!(preview.total_feeds, 4);
        assert_eq!(preview.already_subscribed_count, 1);
        assert_eq!(preview.new_feeds_count, 3);
        assert_eq!(preview.group_count, 3);
        assert_eq!(preview.groups[0].name.as_deref(), Some("AI 前沿"));
        assert_eq!(preview.groups[0].items.len(), 2);
        assert_eq!(
            preview.groups[0].items[0].html_url.as_deref(),
            Some("https://latent.space")
        );
        assert!(!preview.groups[0].items[0].already_subscribed);
        assert!(preview.groups[0].items[1].already_subscribed);
        assert_eq!(preview.groups[1].name.as_deref(), Some("独立博客"));
        assert!(preview.groups[2].name.is_none());
    }

    #[test]
    fn parse_opml_preview_filters_non_public_and_unsupported_urls() {
        use super::parse_opml_preview;

        let xml = r#"<opml version="2.0"><head/><body>
            <outline text="Local" xmlUrl="http://localhost:8080/feed"/>
            <outline text="Private" xmlUrl="http://192.168.1.10/rss"/>
            <outline text="File" xmlUrl="file:///etc/passwd"/>
            <outline text="Public" xmlUrl="https://public.example/feed"/>
        </body></opml>"#;

        let preview = parse_opml_preview(xml, &[]).expect("preview");
        assert_eq!(preview.total_feeds, 1);
        assert_eq!(preview.groups.len(), 1);
        assert_eq!(
            preview.groups[0].items[0].xml_url,
            "https://public.example/feed"
        );
    }

    #[test]
    fn export_opml_filtered_only_includes_selected_feeds_and_non_empty_folders() {
        use super::export_opml_filtered;
        use crate::models::Folder;

        let folders = vec![
            Folder {
                id: 1,
                name: "AI 前沿".into(),
                position: 1,
                parent_id: None,
                unread_count: 0,
            },
            Folder {
                id: 2,
                name: "私密订阅".into(),
                position: 2,
                parent_id: None,
                unread_count: 0,
            },
        ];
        let feeds = vec![
            (
                10,
                "Latent Space".into(),
                "https://latent.space/feed".into(),
                Some(1),
            ),
            (
                11,
                "Secret Feed".into(),
                "https://secret.example/rss".into(),
                Some(2),
            ),
            (
                12,
                "Loose Feed".into(),
                "https://loose.example/rss".into(),
                None,
            ),
        ];

        let xml = export_opml_filtered(&folders, &feeds, &[10, 12]).expect("filtered export");
        assert!(xml.contains("AI 前沿"));
        assert!(xml.contains("https://latent.space/feed"));
        assert!(xml.contains("https://loose.example/rss"));
        assert!(!xml.contains("私密订阅"));
        assert!(!xml.contains("https://secret.example/rss"));

        let reparsed = parse(&xml).expect("reparse filtered export");
        assert_eq!(reparsed.len(), 2);
    }
}
