//! The bundled RSSHub route catalog — a compile-time snapshot of RSSHub's
//! route directory (see `scripts/update-rsshub-catalog.mjs`), embedded with
//! `include_str!` exactly like the curated feed directory.
//!
//! The catalog is *data only*: it never touches the network or the database.
//! Search is a pure, case-insensitive substring scan so the marketplace UI
//! (which loads the whole catalog once over IPC and filters client-side) and
//! the agent CLI share one implementation.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::sync::LazyLock;

/// The catalog snapshot, embedded into the binary at compile time.
const CATALOG_JSON: &str = include_str!("../../../resources/rsshub-catalog.json");

/// One route-config requirement (`features.requireConfig`). The docs build
/// emits `false` when nothing is required and an array of named requirements
/// otherwise; `true` (never seen in practice) is tolerated and treated as
/// "requirements unknown", rendered like `false`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum RequireConfig {
    /// No environment variables required.
    None(bool),
    /// One or more named requirements (`{ name, optional, description }`).
    Items(Vec<ConfigItem>),
}

impl Default for RequireConfig {
    fn default() -> Self {
        RequireConfig::None(false)
    }
}

/// A single environment variable a route may need.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ConfigItem {
    pub name: String,
    pub optional: bool,
    pub description: Option<String>,
}

/// Route feature flags — the badges the marketplace UI renders.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Features {
    pub require_config: RequireConfig,
    pub require_puppeteer: bool,
    pub anti_crawler: bool,
    pub support_bt: bool,
    pub support_podcast: bool,
    pub support_scihub: bool,
}

/// One RSSHub route. `path` is the route author's form (relative); the
/// canonical full path (the key it is stored under, e.g.
/// `/bilibili/user/video/:id`) is what the registry and subscriptions use.
/// The slim schema carries no per-route categories — category tags live on
/// the namespace.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Route {
    pub path: String,
    pub name: String,
    pub example: Option<String>,
    pub parameters: BTreeMap<String, String>,
    pub description: Option<String>,
    pub features: Features,
}

/// A route namespace (a site / plugin grouping).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Namespace {
    pub name: String,
    pub url: Option<String>,
    pub description: Option<String>,
    pub categories: Vec<String>,
    pub heat: f64,
    pub routes: BTreeMap<String, Route>,
}

/// The whole catalog snapshot.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Catalog {
    pub generated_at: String,
    pub namespaces: BTreeMap<String, Namespace>,
}

/// The parsed catalog, deserialized once. A malformed bundled asset is a
/// build-time error in spirit — panic like `discovery::directory` does.
pub fn catalog() -> &'static Catalog {
    static CATALOG: LazyLock<Catalog> = LazyLock::new(|| {
        serde_json::from_str(CATALOG_JSON).expect("bundled rsshub-catalog.json is valid JSON")
    });
    &CATALOG
}

/// Index of full route path → owning namespace key, built once for
/// `route_lookup`. All keys are `&'static` — they point into the catalog
/// static, which is immutable once built.
fn route_index() -> &'static HashMap<&'static str, &'static str> {
    static INDEX: LazyLock<HashMap<&'static str, &'static str>> = LazyLock::new(|| {
        catalog()
            .namespaces
            .iter()
            .flat_map(|(ns, n)| n.routes.keys().map(move |p| (p.as_str(), ns.as_str())))
            .collect()
    });
    &INDEX
}

/// Look up one route by its canonical full path (`/bilibili/user/video/:id`),
/// returning the owning namespace key and the route.
pub fn route_lookup(path: &str) -> Option<(&'static str, &'static Route)> {
    let ns_key = *route_index().get(path)?;
    let ns = catalog().namespaces.get(ns_key)?;
    let route = ns.routes.get(path)?;
    // The index only ever holds keys that exist in the catalog.
    Some((ns_key, route))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The bundled asset must parse and carry plausible content — guards
    /// against the update script silently writing an empty or malformed
    /// catalog.
    #[test]
    fn bundled_catalog_parses_with_content() {
        let cat = catalog();
        assert!(
            cat.namespaces.len() > 1_000,
            "namespaces: {}",
            cat.namespaces.len()
        );
        let routes: usize = cat.namespaces.values().map(|n| n.routes.len()).sum();
        assert!(routes > 3_000, "routes: {routes}");
        assert!(cat.namespaces.contains_key("bilibili"));
        assert!(cat.namespaces.contains_key("github"));
        // The canonical full-path key form the registry and subscriptions use.
        assert!(cat.namespaces["bilibili"]
            .routes
            .keys()
            .any(|p| p.starts_with("/bilibili/")));
    }

    #[test]
    fn route_lookup_finds_by_full_path() {
        let (ns, route) =
            route_lookup("/163/music/user/playrecords/:uid/:type?").expect("163 route present");
        assert_eq!(ns, "163");
        assert!(route.features.require_config != RequireConfig::None(false));
        assert_eq!(route_lookup("/definitely/not/a/route"), None);
    }

    #[test]
    fn require_config_round_trips() {
        let (ns, route) = route_lookup("/163/music/user/playrecords/:uid/:type?").unwrap();
        let _ = ns;
        let RequireConfig::Items(items) = &route.features.require_config else {
            panic!("expected items");
        };
        assert!(items.iter().any(|i| i.name == "NCM_COOKIES"));
        // `false` deserializes as None(false), and serializes back to `false`
        // so the frontend sees the documented shape.
        let plain: RequireConfig = serde_json::from_str("false").unwrap();
        assert_eq!(plain, RequireConfig::None(false));
        assert_eq!(serde_json::to_string(&plain).unwrap(), "false");
    }
}
