//! Pure-Rust local document importer for Markdown, plain text, EPUB, and PDF.
//!
//! All parsing is synchronous and CPU/IO bound — callers in async contexts must
//! run [`parse_local_document`] inside `tokio::task::spawn_blocking`.

use crate::error::{AppError, AppResult};
use crate::sanitize;
use pulldown_cmark::{html as md_html, Options as MdOptions, Parser as MdParser};
use scraper::{Html, Selector};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};

/// Default maximum single-file size accepted by the local document importer (50 MB).
pub const DEFAULT_MAX_LOCAL_DOC_BYTES: u64 = 50 * 1024 * 1024;

/// Default maximum number of ZIP entries allowed inside an EPUB archive.
pub const DEFAULT_MAX_EPUB_ENTRIES: usize = 2_048;

/// Default maximum uncompressed size of a single EPUB ZIP entry (16 MB).
pub const DEFAULT_MAX_EPUB_ENTRY_BYTES: u64 = 16 * 1024 * 1024;

/// Default maximum cumulative uncompressed bytes read across an entire EPUB (64 MB).
pub const DEFAULT_MAX_EPUB_TOTAL_BYTES: u64 = 64 * 1024 * 1024;

/// Configurable decompression bounds for EPUB archive parsing to prevent zip bombs / OOM.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EpubExtractionLimits {
    pub max_entries: usize,
    pub max_entry_bytes: u64,
    pub max_total_bytes: u64,
}

impl Default for EpubExtractionLimits {
    fn default() -> Self {
        Self {
            max_entries: DEFAULT_MAX_EPUB_ENTRIES,
            max_entry_bytes: DEFAULT_MAX_EPUB_ENTRY_BYTES,
            max_total_bytes: DEFAULT_MAX_EPUB_TOTAL_BYTES,
        }
    }
}

/// Supported local document file extensions (lowercased, without leading dot).
pub const SUPPORTED_LOCAL_DOC_EXTENSIONS: &[&str] = &["md", "markdown", "txt", "epub", "pdf"];

/// Parsed, sanitized local document ready for SQLite insertion into the
/// `Local Library` virtual feed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedLocalDoc {
    /// Deterministic article GUID derived from the canonical file path.
    pub guid: String,
    /// Canonical `file://` URL pointing to the original local file.
    pub file_url: String,
    /// Canonical filesystem path string.
    pub canonical_path: String,
    /// SHA-256 hex digest of the raw file bytes (used for update vs skip).
    pub content_hash: String,
    pub title: String,
    pub author: Option<String>,
    pub content_html: String,
    pub body_text: String,
    pub is_scanned_pdf: bool,
}

/// Check whether a file path has one of the supported local document extensions.
pub fn is_supported_local_doc_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| {
            let lower = e.to_ascii_lowercase();
            SUPPORTED_LOCAL_DOC_EXTENSIONS.contains(&lower.as_str())
        })
        .unwrap_or(false)
}

/// Parse a local document from disk using [`DEFAULT_MAX_LOCAL_DOC_BYTES`].
pub fn parse_local_document(path: &Path) -> AppResult<ParsedLocalDoc> {
    parse_local_document_with_limit(path, DEFAULT_MAX_LOCAL_DOC_BYTES)
}

/// Parse a local document from disk with a configurable maximum file size limit.
pub fn parse_local_document_with_limit(path: &Path, max_bytes: u64) -> AppResult<ParsedLocalDoc> {
    if !path.exists() {
        return Err(AppError::other(format!(
            "File not found: {}",
            path.display()
        )));
    }
    let meta = fs::metadata(path)
        .map_err(|e| AppError::other(format!("Failed to read file metadata: {e}")))?;
    if !meta.is_file() {
        return Err(AppError::other(format!(
            "Path is not a regular file: {}",
            path.display()
        )));
    }
    if meta.len() > max_bytes {
        let max_mb = max_bytes / (1024 * 1024);
        return Err(AppError::other(format!(
            "File exceeds the {max_mb} MB size limit"
        )));
    }

    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    if !SUPPORTED_LOCAL_DOC_EXTENSIONS.contains(&ext.as_str()) {
        return Err(AppError::other(format!(
            "Unsupported file format: .{}",
            if ext.is_empty() { "unknown" } else { &ext }
        )));
    }

    let canonical = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let canonical_path = canonical.to_string_lossy().into_owned();
    let file_url = url::Url::from_file_path(&canonical)
        .map(|u| u.to_string())
        .unwrap_or_else(|_| format!("file://{canonical_path}"));
    let guid = format!("local-doc:{canonical_path}");

    let bytes =
        fs::read(&canonical).map_err(|e| AppError::other(format!("Failed to read file: {e}")))?;
    if bytes.len() as u64 > max_bytes {
        let max_mb = max_bytes / (1024 * 1024);
        return Err(AppError::other(format!(
            "File exceeds the {max_mb} MB size limit"
        )));
    }

    let content_hash = hex_sha256(&bytes);
    let fallback_title = canonical
        .file_stem()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Untitled Document")
        .to_string();

    match ext.as_str() {
        "md" | "markdown" => {
            let text = String::from_utf8_lossy(&bytes);
            let (title, author, raw_html) = parse_markdown(&text, &fallback_title);
            let content_html = sanitize::sanitize(&raw_html, None);
            let body_text = sanitize::html_to_text(&content_html);
            Ok(ParsedLocalDoc {
                guid,
                file_url,
                canonical_path,
                content_hash,
                title,
                author,
                content_html,
                body_text,
                is_scanned_pdf: false,
            })
        }
        "txt" => {
            let text = String::from_utf8_lossy(&bytes);
            let raw_html = plain_text_to_html(&text);
            let content_html = sanitize::sanitize(&raw_html, None);
            let body_text = sanitize::html_to_text(&content_html);
            Ok(ParsedLocalDoc {
                guid,
                file_url,
                canonical_path,
                content_hash,
                title: fallback_title,
                author: None,
                content_html,
                body_text,
                is_scanned_pdf: false,
            })
        }
        "epub" => {
            let (title, author, raw_html) = parse_epub(&bytes, &fallback_title)?;
            let content_html = sanitize::sanitize(&raw_html, None);
            let body_text = sanitize::html_to_text(&content_html);
            Ok(ParsedLocalDoc {
                guid,
                file_url,
                canonical_path,
                content_hash,
                title,
                author,
                content_html,
                body_text,
                is_scanned_pdf: false,
            })
        }
        "pdf" => {
            let (title, author, raw_html, is_scanned_pdf) = parse_pdf(&bytes, &fallback_title)?;
            let content_html = sanitize::sanitize(&raw_html, None);
            let body_text = sanitize::html_to_text(&content_html);
            Ok(ParsedLocalDoc {
                guid,
                file_url,
                canonical_path,
                content_hash,
                title,
                author,
                content_html,
                body_text,
                is_scanned_pdf,
            })
        }
        _ => Err(AppError::other(format!("Unsupported file format: .{ext}"))),
    }
}

/// Resolve a stored `file://` URL back to a local filesystem path for re-import.
pub fn file_url_to_path(file_url: &str) -> Option<PathBuf> {
    let parsed = url::Url::parse(file_url).ok()?;
    if parsed.scheme() != "file" {
        return None;
    }
    parsed.to_file_path().ok()
}

fn hex_sha256(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn escape_html(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn strip_yaml_frontmatter(input: &str) -> (Option<String>, Option<String>, &str) {
    let trimmed = input.strip_prefix('\u{feff}').unwrap_or(input);
    let rest = if let Some(r) = trimmed.strip_prefix("---\r\n") {
        r
    } else if let Some(r) = trimmed.strip_prefix("---\n") {
        r
    } else {
        return (None, None, trimmed);
    };

    let mut title = None;
    let mut author = None;
    let mut offset = 0;
    for line in rest.split_inclusive('\n') {
        let stripped = line.trim();
        offset += line.len();
        if stripped == "---" || stripped == "..." {
            return (title, author, &rest[offset..]);
        }
        if let Some((k, v)) = stripped.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().trim_matches('"').trim_matches('\'').trim();
            if !val.is_empty() {
                if key == "title" && title.is_none() {
                    title = Some(val.to_string());
                } else if key == "author" && author.is_none() {
                    author = Some(val.to_string());
                }
            }
        }
    }
    (None, None, trimmed)
}

fn parse_markdown(input: &str, fallback_title: &str) -> (String, Option<String>, String) {
    let (fm_title, fm_author, body) = strip_yaml_frontmatter(input);

    let heading_title = body.lines().find_map(|line| {
        let t = line.trim();
        t.strip_prefix("# ")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
    });

    let title = fm_title
        .or(heading_title)
        .unwrap_or_else(|| fallback_title.to_string());

    let mut opts = MdOptions::empty();
    opts.insert(MdOptions::ENABLE_TABLES);
    opts.insert(MdOptions::ENABLE_FOOTNOTES);
    opts.insert(MdOptions::ENABLE_STRIKETHROUGH);
    opts.insert(MdOptions::ENABLE_TASKLISTS);

    let parser = MdParser::new_ext(body, opts);
    let mut html_out = String::new();
    md_html::push_html(&mut html_out, parser);
    (title, fm_author, html_out)
}

fn plain_text_to_html(input: &str) -> String {
    let normalized = input.replace("\r\n", "\n");
    let mut out = String::new();
    for para in normalized.split("\n\n") {
        let trimmed = para.trim();
        if trimmed.is_empty() {
            continue;
        }
        out.push_str("<p>");
        let lines: Vec<String> = trimmed.lines().map(escape_html).collect();
        out.push_str(&lines.join("<br />"));
        out.push_str("</p>\n");
    }
    if out.is_empty() {
        out.push_str("<p></p>");
    }
    out
}

fn resolve_zip_path(base_dir: &str, href: &str) -> String {
    let clean_href = href.split('#').next().unwrap_or(href);
    let combined = if base_dir.is_empty() {
        clean_href.to_string()
    } else {
        format!("{base_dir}/{clean_href}")
    };
    let mut stack: Vec<&str> = Vec::new();
    for part in combined.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                stack.pop();
            }
            seg => stack.push(seg),
        }
    }
    stack.join("/")
}

fn read_zip_entry_string_bounded(
    archive: &mut zip::ZipArchive<Cursor<&[u8]>>,
    name: &str,
    remaining_total_bytes: &mut u64,
    limits: EpubExtractionLimits,
) -> AppResult<Option<String>> {
    let entry = match archive.by_name(name) {
        Ok(entry) => entry,
        Err(zip::result::ZipError::FileNotFound) => return Ok(None),
        Err(e) => {
            return Err(AppError::other(format!(
                "Failed to read EPUB entry '{name}': {e}"
            )));
        }
    };

    if entry.size() > limits.max_entry_bytes {
        return Err(AppError::other(format!(
            "EPUB entry '{name}' exceeds the maximum uncompressed entry size limit ({} bytes)",
            limits.max_entry_bytes
        )));
    }
    if entry.size() > *remaining_total_bytes {
        return Err(AppError::other(format!(
            "EPUB uncompressed content exceeds the maximum total size limit ({} bytes)",
            limits.max_total_bytes
        )));
    }

    let allowed = limits.max_entry_bytes.min(*remaining_total_bytes);
    let mut buf = Vec::new();
    entry
        .take(allowed.saturating_add(1))
        .read_to_end(&mut buf)
        .map_err(|e| AppError::other(format!("Failed to decompress EPUB entry '{name}': {e}")))?;

    let read_len = buf.len() as u64;
    if read_len > limits.max_entry_bytes {
        return Err(AppError::other(format!(
            "EPUB entry '{name}' exceeds the maximum uncompressed entry size limit ({} bytes)",
            limits.max_entry_bytes
        )));
    }
    if read_len > *remaining_total_bytes {
        return Err(AppError::other(format!(
            "EPUB uncompressed content exceeds the maximum total size limit ({} bytes)",
            limits.max_total_bytes
        )));
    }
    *remaining_total_bytes -= read_len;

    Ok(Some(String::from_utf8_lossy(&buf).into_owned()))
}

fn parse_epub(bytes: &[u8], fallback_title: &str) -> AppResult<(String, Option<String>, String)> {
    parse_epub_with_limits(bytes, fallback_title, EpubExtractionLimits::default())
}

fn parse_epub_with_limits(
    bytes: &[u8],
    fallback_title: &str,
    limits: EpubExtractionLimits,
) -> AppResult<(String, Option<String>, String)> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| AppError::other(format!("Invalid or corrupted EPUB archive: {e}")))?;

    if archive.len() > limits.max_entries {
        return Err(AppError::other(format!(
            "EPUB archive contains too many entries ({} > max {})",
            archive.len(),
            limits.max_entries
        )));
    }

    let mut remaining_total_bytes = limits.max_total_bytes;

    let container_xml = read_zip_entry_string_bounded(
        &mut archive,
        "META-INF/container.xml",
        &mut remaining_total_bytes,
        limits,
    )?
    .ok_or_else(|| AppError::other("EPUB is missing META-INF/container.xml"))?;

    let container_doc = Html::parse_document(&container_xml);
    let rootfile_sel = Selector::parse("rootfile[full-path]").expect("valid selector");
    let opf_path = container_doc
        .select(&rootfile_sel)
        .find_map(|el| el.value().attr("full-path"))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::other("EPUB container.xml has no rootfile path"))?
        .to_string();

    let opf_xml =
        read_zip_entry_string_bounded(&mut archive, &opf_path, &mut remaining_total_bytes, limits)?
            .ok_or_else(|| AppError::other(format!("EPUB is missing package file: {opf_path}")))?;

    let opf_dir = opf_path
        .rsplit_once('/')
        .map(|(dir, _)| dir.to_string())
        .unwrap_or_default();

    let opf_doc = Html::parse_document(&opf_xml);

    // Extract title & author from OPF metadata (HTML5 parser lowercases tag names).
    let mut title = None;
    let mut author = None;
    for el in opf_doc.tree.nodes().filter_map(|n| n.value().as_element()) {
        let local = el
            .name()
            .rsplit_once(':')
            .map(|(_, l)| l)
            .unwrap_or(el.name());
        if local == "title" && title.is_none() {
            // Collect text via selector below.
        }
        let _ = local;
    }
    if let Ok(sel) = Selector::parse("metadata *") {
        for el in opf_doc.select(&sel) {
            let name = el.value().name();
            let local = name.rsplit_once(':').map(|(_, l)| l).unwrap_or(name);
            let txt: String = el.text().collect::<String>().trim().to_string();
            if txt.is_empty() {
                continue;
            }
            if local == "title" && title.is_none() {
                title = Some(txt);
            } else if local == "creator" && author.is_none() {
                author = Some(txt);
            }
        }
    }

    // Build manifest id -> href map.
    let mut manifest: HashMap<String, (String, String)> = HashMap::new();
    if let Ok(item_sel) = Selector::parse("manifest item") {
        for el in opf_doc.select(&item_sel) {
            if let (Some(id), Some(href)) = (el.value().attr("id"), el.value().attr("href")) {
                let media_type = el.value().attr("media-type").unwrap_or("").to_string();
                manifest.insert(id.to_string(), (href.to_string(), media_type));
            }
        }
    }

    // Walk spine itemrefs in reading order.
    let mut spine_hrefs: Vec<String> = Vec::new();
    if let Ok(ref_sel) = Selector::parse("spine itemref") {
        for el in opf_doc.select(&ref_sel) {
            if let Some(idref) = el.value().attr("idref") {
                if let Some((href, media_type)) = manifest.get(idref) {
                    if media_type.is_empty()
                        || media_type.contains("html")
                        || media_type.contains("xml")
                    {
                        spine_hrefs.push(href.clone());
                    }
                }
            }
        }
    }

    if spine_hrefs.is_empty() {
        return Err(AppError::other("EPUB contains no readable chapters"));
    }
    if spine_hrefs.len() > limits.max_entries {
        return Err(AppError::other(format!(
            "EPUB spine contains too many chapters ({} > max {})",
            spine_hrefs.len(),
            limits.max_entries
        )));
    }

    let body_sel = Selector::parse("body").expect("valid selector");
    let mut chapters_html = Vec::new();
    for href in spine_hrefs {
        let zip_path = resolve_zip_path(&opf_dir, &href);
        if let Some(chapter_raw) = read_zip_entry_string_bounded(
            &mut archive,
            &zip_path,
            &mut remaining_total_bytes,
            limits,
        )? {
            let doc = Html::parse_document(&chapter_raw);
            let inner = doc
                .select(&body_sel)
                .next()
                .map(|b| b.inner_html())
                .unwrap_or(chapter_raw);
            if !inner.trim().is_empty() {
                chapters_html.push(format!("<section>{inner}</section>"));
            }
        }
    }

    if chapters_html.is_empty() {
        return Err(AppError::other("EPUB chapters contained no readable text"));
    }

    Ok((
        title.unwrap_or_else(|| fallback_title.to_string()),
        author,
        chapters_html.join("\n<hr />\n"),
    ))
}

fn pdf_info_string(doc: &lopdf::Document, key: &[u8]) -> Option<String> {
    let info_id = doc.trailer.get(b"Info").ok()?.as_reference().ok()?;
    let info_dict = doc.get_dictionary(info_id).ok()?;
    let obj = info_dict.get(key).ok()?;
    let bytes = obj.as_str().ok()?;
    let text = if bytes.starts_with(&[0xFE, 0xFF]) && bytes.len() >= 2 {
        let utf16: Vec<u16> = bytes[2..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16_lossy(&utf16)
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    };
    let trimmed = text.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn parse_pdf(
    bytes: &[u8],
    fallback_title: &str,
) -> AppResult<(String, Option<String>, String, bool)> {
    let doc = lopdf::Document::load_mem(bytes)
        .map_err(|e| AppError::other(format!("Failed to parse PDF document: {e}")))?;

    if doc.is_encrypted() {
        return Err(AppError::other(
            "Encrypted or password-protected PDF files cannot be imported",
        ));
    }

    let title = pdf_info_string(&doc, b"Title").unwrap_or_else(|| fallback_title.to_string());
    let author = pdf_info_string(&doc, b"Author");

    let mut page_numbers: Vec<u32> = doc.get_pages().keys().copied().collect();
    page_numbers.sort_unstable();

    let mut sections = Vec::new();
    let mut extracted_chars = 0usize;

    for page_num in &page_numbers {
        if let Ok(raw_text) = doc.extract_text(&[*page_num]) {
            let trimmed = raw_text.trim();
            if !trimmed.is_empty() {
                extracted_chars += trimmed.chars().filter(|c| !c.is_whitespace()).count();
                sections.push(plain_text_to_html(trimmed));
            }
        }
    }

    if extracted_chars == 0 {
        let page_count = page_numbers.len();
        let notice = format!(
            "<blockquote><p><strong>No embedded text layer found in this PDF ({page_count} page{}).</strong></p><p>This appears to be a scanned or image-only PDF. Use \"Open original file\" to view it in your system PDF reader.</p></blockquote>",
            if page_count == 1 { "" } else { "s" }
        );
        return Ok((title, author, notice, true));
    }

    Ok((title, author, sections.join("\n<hr />\n"), false))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use tempfile::TempDir;

    #[test]
    fn parses_markdown_with_frontmatter_and_sanitizes() {
        let dir = TempDir::new().unwrap();
        let p = dir.path().join("note.md");
        fs::write(
            &p,
            "---\ntitle: My Research Note\nauthor: Ada\n---\n\n# Heading\n\nHello **world**.<script>alert(1)</script>\n",
        )
        .unwrap();

        let doc = parse_local_document(&p).unwrap();
        assert_eq!(doc.title, "My Research Note");
        assert_eq!(doc.author.as_deref(), Some("Ada"));
        assert!(doc.file_url.starts_with("file://"));
        assert!(doc.guid.starts_with("local-doc:"));
        assert!(doc.content_html.contains("<strong>world</strong>"));
        assert!(!doc.content_html.contains("<script>"));
        assert!(!doc.is_scanned_pdf);
        assert_eq!(doc.content_hash.len(), 64);
    }

    #[test]
    fn parses_plain_text_document() {
        let dir = TempDir::new().unwrap();
        let p = dir.path().join("notes.txt");
        fs::write(&p, "First paragraph.\n\nSecond <line> here.").unwrap();

        let doc = parse_local_document(&p).unwrap();
        assert_eq!(doc.title, "notes");
        assert!(doc.content_html.contains("First paragraph."));
        assert!(doc.content_html.contains("&lt;line&gt;"));
    }

    #[test]
    fn parses_minimal_epub_archive() {
        let dir = TempDir::new().unwrap();
        let p = dir.path().join("book.epub");
        let file = fs::File::create(&p).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();

        zip.start_file("META-INF/container.xml", opts).unwrap();
        zip.write_all(
            br#"<?xml version="1.0"?>
            <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
              <rootfiles>
                <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
              </rootfiles>
            </container>"#,
        )
        .unwrap();

        zip.start_file("OEBPS/content.opf", opts).unwrap();
        zip.write_all(
            br#"<?xml version="1.0"?>
            <package xmlns="http://www.idpf.org/2007/opf">
              <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
                <dc:title>Sample EPUB Book</dc:title>
                <dc:creator>Jane Doe</dc:creator>
              </metadata>
              <manifest>
                <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
              </manifest>
              <spine><itemref idref="ch1"/></spine>
            </package>"#,
        )
        .unwrap();

        zip.start_file("OEBPS/ch1.xhtml", opts).unwrap();
        zip.write_all(br#"<html><body><h1>Chapter 1</h1><p>EPUB body content.</p></body></html>"#)
            .unwrap();
        zip.finish().unwrap();

        let doc = parse_local_document(&p).unwrap();
        assert_eq!(doc.title, "Sample EPUB Book");
        assert_eq!(doc.author.as_deref(), Some("Jane Doe"));
        assert!(doc.content_html.contains("EPUB body content."));
        assert!(!doc.is_scanned_pdf);
    }

    fn build_minimal_pdf(text: Option<&str>) -> Vec<u8> {
        use lopdf::{dictionary, Document, Object, Stream};
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let font_id = doc.add_object(dictionary! {
            "Type" => "Font",
            "Subtype" => "Type1",
            "BaseFont" => "Helvetica",
        });
        let resources_id = doc.add_object(dictionary! {
            "Font" => dictionary! {
                "F1" => font_id,
            },
        });
        let content_bytes = match text {
            Some(t) => format!("BT /F1 12 Tf 72 720 Td ({t}) Tj ET").into_bytes(),
            None => Vec::new(),
        };
        let content_id = doc.add_object(Stream::new(dictionary! {}, content_bytes));
        let page_id = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "Contents" => content_id,
            "Resources" => resources_id,
        });
        let pages = dictionary! {
            "Type" => "Pages",
            "Kids" => vec![page_id.into()],
            "Count" => 1,
        };
        doc.objects.insert(pages_id, Object::Dictionary(pages));
        let catalog_id = doc.add_object(dictionary! {
            "Type" => "Catalog",
            "Pages" => pages_id,
        });
        doc.trailer.set("Root", catalog_id);
        let mut out = Vec::new();
        doc.save_to(&mut out).unwrap();
        out
    }

    #[test]
    fn parses_text_pdf_and_scanned_pdf_gracefully() {
        let dir = TempDir::new().unwrap();

        let text_pdf_path = dir.path().join("paper.pdf");
        fs::write(&text_pdf_path, build_minimal_pdf(Some("Hello PDF Reader"))).unwrap();
        let text_doc = parse_local_document(&text_pdf_path).unwrap();
        assert_eq!(text_doc.title, "paper");
        assert!(!text_doc.is_scanned_pdf);
        assert!(text_doc.body_text.contains("Hello PDF Reader"));

        let scanned_pdf_path = dir.path().join("scan.pdf");
        fs::write(&scanned_pdf_path, build_minimal_pdf(None)).unwrap();
        let scanned_doc = parse_local_document(&scanned_pdf_path).unwrap();
        assert_eq!(scanned_doc.title, "scan");
        assert!(scanned_doc.is_scanned_pdf);
        assert!(scanned_doc.body_text.contains("No embedded text layer"));
    }

    #[test]
    fn enforces_size_limit_and_extension_check() {
        let dir = TempDir::new().unwrap();
        let big = dir.path().join("big.md");
        fs::write(&big, "0123456789abcdef").unwrap();
        let err = parse_local_document_with_limit(&big, 8).unwrap_err();
        assert!(err.to_string().contains("size limit"));

        let bad_ext = dir.path().join("image.png");
        fs::write(&bad_ext, [0u8; 4]).unwrap();
        let err = parse_local_document(&bad_ext).unwrap_err();
        assert!(err.to_string().contains("Unsupported file format"));
    }

    fn build_epub_bytes(chapters: &[(&str, &str)], extra_entries: usize) -> Vec<u8> {
        let mut buf = Cursor::new(Vec::new());
        {
            let mut zip = zip::ZipWriter::new(&mut buf);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);

            zip.start_file("META-INF/container.xml", opts).unwrap();
            zip.write_all(
                br#"<?xml version="1.0"?>
                <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
                  <rootfiles>
                    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
                  </rootfiles>
                </container>"#,
            )
            .unwrap();

            let mut manifest_items = String::new();
            let mut spine_refs = String::new();
            for (idx, (name, _)) in chapters.iter().enumerate() {
                manifest_items.push_str(&format!(
                    r#"<item id="ch{idx}" href="{name}" media-type="application/xhtml+xml"/>"#
                ));
                spine_refs.push_str(&format!(r#"<itemref idref="ch{idx}"/>"#));
            }
            let opf = format!(
                r#"<?xml version="1.0"?>
                <package xmlns="http://www.idpf.org/2007/opf">
                  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
                    <dc:title>Bounded EPUB</dc:title>
                  </metadata>
                  <manifest>{manifest_items}</manifest>
                  <spine>{spine_refs}</spine>
                </package>"#
            );
            zip.start_file("OEBPS/content.opf", opts).unwrap();
            zip.write_all(opf.as_bytes()).unwrap();

            for (name, body) in chapters {
                zip.start_file(format!("OEBPS/{name}"), opts).unwrap();
                zip.write_all(body.as_bytes()).unwrap();
            }
            for i in 0..extra_entries {
                zip.start_file(format!("OEBPS/extra_{i}.txt"), opts)
                    .unwrap();
                zip.write_all(b"x").unwrap();
            }
            zip.finish().unwrap();
        }
        buf.into_inner()
    }

    #[test]
    fn epub_rejects_excessive_entry_count() {
        let epub = build_epub_bytes(&[("ch1.xhtml", "<html><body><p>hi</p></body></html>")], 5);
        // Archive has 2 + 1 + 5 = 8 entries; cap at 4.
        let err = parse_epub_with_limits(
            &epub,
            "book",
            EpubExtractionLimits {
                max_entries: 4,
                max_entry_bytes: 1024 * 1024,
                max_total_bytes: 4 * 1024 * 1024,
            },
        )
        .unwrap_err();
        assert!(err.to_string().contains("too many entries"));
    }

    #[test]
    fn epub_rejects_single_entry_exceeding_uncompressed_limit() {
        // Highly compressible chapter (8 KB of repeated 'a' compresses to < 100 bytes).
        let big_chapter = format!("<html><body><p>{}</p></body></html>", "a".repeat(8192));
        let epub = build_epub_bytes(&[("ch1.xhtml", &big_chapter)], 0);
        assert!(epub.len() < 2048);

        let err = parse_epub_with_limits(
            &epub,
            "book",
            EpubExtractionLimits {
                max_entries: 64,
                max_entry_bytes: 4096,
                max_total_bytes: 1024 * 1024,
            },
        )
        .unwrap_err();
        assert!(err
            .to_string()
            .contains("maximum uncompressed entry size limit"));
    }

    #[test]
    fn epub_rejects_cumulative_uncompressed_bytes_exceeding_total_limit() {
        // Each chapter is 3 KB (under 4 KB per-entry limit), but 3 chapters + metadata exceed 8 KB total.
        let ch = format!("<html><body><p>{}</p></body></html>", "b".repeat(3000));
        let epub = build_epub_bytes(
            &[("ch1.xhtml", &ch), ("ch2.xhtml", &ch), ("ch3.xhtml", &ch)],
            0,
        );

        let err = parse_epub_with_limits(
            &epub,
            "book",
            EpubExtractionLimits {
                max_entries: 64,
                max_entry_bytes: 4096,
                max_total_bytes: 8192,
            },
        )
        .unwrap_err();
        assert!(err.to_string().contains("maximum total size limit"));
    }
}
