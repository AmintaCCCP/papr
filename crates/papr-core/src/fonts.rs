//! Cross-platform enumeration of locally installed system font families.
//!
//! Uses `fontdb` (pure Rust, zero system C dependencies) to scan standard
//! system and user font directories on macOS, Windows, and Linux. Results are
//! sanitized, stripped of internal OS-private prefixes (macOS `.` fonts and
//! Windows `@` vertical CJK aliases), deduplicated case-insensitively, and
//! sorted alphabetically.

use std::collections::HashSet;

const MAX_FONT_NAME_LEN: usize = 80;

/// Sanitize a single font family name using the same character rules as the
/// frontend `sanitizeCustomFont` helper.
pub fn sanitize_font_name(raw: &str) -> String {
    let stripped: String = raw
        .chars()
        .filter(|c| {
            !c.is_control()
                && !matches!(
                    c,
                    ';' | '{' | '}' | '\\' | '"' | '\'' | '`' | '(' | ')' | '<' | '>'
                )
        })
        .collect();
    let collapsed = stripped.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.chars().take(MAX_FONT_NAME_LEN).collect()
}

/// Normalize, filter, deduplicate, and sort raw system font family names.
pub fn normalize_font_family_names<'a>(raw: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut families = Vec::new();

    for name in raw {
        let cleaned = sanitize_font_name(name);
        if cleaned.is_empty() {
            continue;
        }
        // Hide macOS private system UI fonts (`.SF NS`, `.Aqua Kana`, etc.) and
        // Windows vertical CJK writing aliases (`@SimSun`, `@Microsoft YaHei`).
        if cleaned.starts_with('.') || cleaned.starts_with('@') {
            continue;
        }
        let key = cleaned.to_lowercase();
        if seen.insert(key) {
            families.push(cleaned);
        }
    }

    families.sort_by(|a, b| {
        a.to_lowercase()
            .cmp(&b.to_lowercase())
            .then_with(|| a.cmp(b))
    });
    families
}

/// Enumerate locally installed system font family names on the current host.
pub fn list_system_fonts() -> Vec<String> {
    let mut db = fontdb::Database::new();
    db.load_system_fonts();
    let mut raw: Vec<&str> = Vec::new();
    for face in db.faces() {
        // A face that exposes an OS-private name (macOS `.SF NS`, Windows
        // vertical `@SimSun`) is a hidden/system face — skip the whole face so
        // its localized aliases (e.g. "System Font") don't leak into the picker.
        if face
            .families
            .iter()
            .any(|(name, _)| name.trim().starts_with('.') || name.trim().starts_with('@'))
        {
            continue;
        }
        // fontdb surfaces the English-US name first when the face has one.
        // Take just that single localized family name so aliases are not listed
        // as separate picker entries.
        let chosen = face
            .families
            .iter()
            .find(|(_, lang)| {
                matches!(
                    lang,
                    fontdb::Language::English_UnitedStates | fontdb::Language::Unknown
                )
            })
            .or_else(|| face.families.first());
        if let Some((name, _)) = chosen {
            raw.push(name.as_str());
        }
    }
    normalize_font_family_names(raw)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_strips_css_metacharacters_and_collapses_spaces() {
        assert_eq!(
            sanitize_font_name("  Georgia; } body { color: red;  "),
            "Georgia body color: red"
        );
        assert_eq!(sanitize_font_name("\"PingFang   SC\""), "PingFang SC");
        assert_eq!(sanitize_font_name(";;;"), "");
        let long = "A".repeat(120);
        assert_eq!(sanitize_font_name(&long).chars().count(), MAX_FONT_NAME_LEN);
    }

    #[test]
    fn normalize_filters_private_prefixes_deduplicates_and_sorts() {
        let input = [
            "Georgia",
            ".SF NS Text",
            ".AppleSystemUIFont",
            "@SimSun",
            "  georgia ",
            "PingFang SC",
            "Atkinson Hyperlegible",
            "   ",
            "Noto Serif CJK SC",
            "pingfang sc",
        ];
        assert_eq!(
            normalize_font_family_names(input),
            vec![
                "Atkinson Hyperlegible",
                "Georgia",
                "Noto Serif CJK SC",
                "PingFang SC",
            ]
        );
    }

    #[test]
    fn list_system_fonts_returns_sanitized_sorted_unique_names() {
        let fonts = list_system_fonts();
        let mut seen = HashSet::new();
        for f in &fonts {
            assert!(!f.is_empty());
            assert!(!f.starts_with('.'));
            assert!(!f.starts_with('@'));
            assert!(seen.insert(f.to_lowercase()));
        }
        let mut sorted = fonts.clone();
        sorted.sort_by(|a, b| {
            a.to_lowercase()
                .cmp(&b.to_lowercase())
                .then_with(|| a.cmp(b))
        });
        assert_eq!(fonts, sorted);
    }
}
