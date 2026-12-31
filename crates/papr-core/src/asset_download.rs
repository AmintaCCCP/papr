//! Shared proxy-aware HTTP download client builder and safe archive extraction
//! helpers for local AI assets (NeuTTS, CrispASR, TinyASR).
//!
//! Design invariants:
//! - **No SSRF restrictions**: custom mirrors, loopback addresses, LAN hosts,
//!   and user-configured proxies are allowed verbatim.
//! - **Caller-controlled redirect policy & timeout**: each caller supplies its
//!   own [`reqwest::redirect::Policy`] and connect timeout.
//! - **Safe archive extraction**: `.tar.gz` and `.zip` extraction rejects path
//!   traversal (`..`, absolute paths, Windows prefixes), zip symlinks
//!   (`mode & 0o170000 == 0o120000`), and non-regular/non-directory tar entries,
//!   while restoring Unix permissions masked with `mode & 0o777`.

use crate::db;
use crate::error::{AppError, AppResult};
use flate2::read::GzDecoder;
use reqwest::Client;
use rusqlite::Connection;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;
use tar::Archive;

/// Build a dedicated HTTP client for local AI asset downloads:
/// - Uses `rustls` TLS.
/// - Disables transparent gzip/brotli decompression so `Content-Length`,
///   `Range` offsets, and binary archive streams remain exact.
/// - Honors Papr's `net_proxy` setting (`"system"`, `"none"`, or proxy URL)
///   with NO SSRF / loopback / LAN host restrictions.
/// - Passes the caller's `redirect_policy` and `connect_timeout` verbatim.
pub(crate) fn build_download_client(
    proxy: &str,
    redirect_policy: reqwest::redirect::Policy,
    connect_timeout: Duration,
    context: &str,
) -> Client {
    let mut builder = Client::builder()
        .use_rustls_tls()
        .redirect(redirect_policy)
        .no_gzip()
        .no_brotli()
        .connect_timeout(connect_timeout);
    match proxy {
        "system" | "" => {}
        "none" => builder = builder.no_proxy(),
        custom => {
            if let Ok(p) = reqwest::Proxy::all(custom) {
                builder = builder.proxy(p);
            }
        }
    }
    builder
        .build()
        .unwrap_or_else(|e| panic!("failed to build {context}: {e}"))
}

/// Build a dedicated asset download client using the persisted `net_proxy` setting.
pub(crate) fn build_download_client_from_settings(
    conn: &Connection,
    redirect_policy: reqwest::redirect::Policy,
    connect_timeout: Duration,
    context: &str,
) -> Client {
    let proxy = db::get_setting(conn, "net_proxy")
        .ok()
        .flatten()
        .unwrap_or_else(|| "system".to_string());
    build_download_client(&proxy, redirect_policy, connect_timeout, context)
}

/// Sanitize a relative archive entry path, returning `None` if it is empty or
/// contains parent directory traversal (`..`), a root directory, or a Windows
/// path prefix.
pub(crate) fn sanitize_archive_rel_path(raw: &Path) -> Option<PathBuf> {
    let mut clean = PathBuf::new();
    for comp in raw.components() {
        match comp {
            Component::Normal(part) => clean.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    if clean.as_os_str().is_empty() {
        None
    } else {
        Some(clean)
    }
}

/// Returns `true` when `raw` is a non-empty path consisting solely of `.`
/// (`Component::CurDir`) components (e.g. a benign root `./` directory entry).
fn is_curdir_only(raw: &Path) -> bool {
    !raw.as_os_str().is_empty()
        && raw
            .components()
            .all(|comp| matches!(comp, Component::CurDir))
}

/// Optionally strip a single top-level directory whose name starts with
/// `prefix` (for example `"neutts-"`).
///
/// Returns `None` when `is_dir` is true and the entry is the stripped top-level
/// directory itself, so callers can skip creating an empty wrapper directory.
fn strip_top_dir_prefix(rel: &Path, prefix: Option<&str>, is_dir: bool) -> Option<PathBuf> {
    let Some(pfx) = prefix else {
        return Some(rel.to_path_buf());
    };
    let mut comps = rel.components();
    let first = comps.next();
    let rest: PathBuf = comps.collect();
    if let Some(Component::Normal(top)) = first {
        if top.to_string_lossy().starts_with(pfx) {
            if !rest.as_os_str().is_empty() {
                return Some(rest);
            }
            if is_dir {
                return None;
            }
        }
    }
    Some(rel.to_path_buf())
}

fn write_extracted_file(mut reader: impl Read, out: &Path, mode: Option<u32>) -> AppResult<()> {
    if let Some(parent) = out.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| AppError::other(format!("create extract dir: {e}")))?;
    }
    let mut file = std::fs::File::create(out)
        .map_err(|e| AppError::other(format!("create extracted file: {e}")))?;
    std::io::copy(&mut reader, &mut file)
        .map_err(|e| AppError::other(format!("extract file: {e}")))?;
    file.flush()
        .map_err(|e| AppError::other(format!("flush extracted file: {e}")))?;
    #[cfg(not(unix))]
    let _ = mode;
    #[cfg(unix)]
    if let Some(mode) = mode {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(out, std::fs::Permissions::from_mode(mode & 0o777))
            .map_err(|e| AppError::other(format!("set extracted permissions: {e}")))?;
    }
    Ok(())
}

/// Safely extract a `.tar.gz` archive into `dest_dir`, rejecting path traversal
/// and any non-regular/non-directory entries (such as symlinks or device nodes),
/// optionally stripping a top-level directory matching `strip_top_dir_prefix`,
/// and restoring Unix permissions masked with `0o777`.
pub(crate) fn extract_tar_gz_safely(
    archive_path: &Path,
    dest_dir: &Path,
    strip_top_dir_prefix_opt: Option<&str>,
) -> AppResult<()> {
    std::fs::create_dir_all(dest_dir)
        .map_err(|e| AppError::other(format!("create extract dir: {e}")))?;
    let file = std::fs::File::open(archive_path)
        .map_err(|e| AppError::other(format!("open tar.gz archive: {e}")))?;
    let gz = GzDecoder::new(file);
    let mut archive = Archive::new(gz);
    let entries = archive
        .entries()
        .map_err(|e| AppError::other(format!("read tar.gz archive: {e}")))?;
    for entry_res in entries {
        let mut entry =
            entry_res.map_err(|e| AppError::other(format!("read tar.gz entry: {e}")))?;
        let entry_type = entry.header().entry_type();
        if !entry_type.is_file() && !entry_type.is_dir() {
            return Err(AppError::other(
                "tar.gz archive contains a link or special file",
            ));
        }
        let raw_path = entry
            .path()
            .map_err(|e| AppError::other(format!("read tar.gz entry path: {e}")))?
            .into_owned();
        if entry_type.is_dir() && is_curdir_only(&raw_path) {
            continue;
        }
        let clean = sanitize_archive_rel_path(&raw_path)
            .ok_or_else(|| AppError::other("tar.gz archive contains an unsafe path"))?;
        let Some(rel) = strip_top_dir_prefix(&clean, strip_top_dir_prefix_opt, entry_type.is_dir())
        else {
            continue;
        };
        let out_path = dest_dir.join(rel);
        if entry_type.is_dir() {
            std::fs::create_dir_all(&out_path)
                .map_err(|e| AppError::other(format!("create tar dir: {e}")))?;
        } else {
            let mode = entry.header().mode().ok();
            write_extracted_file(&mut entry, &out_path, mode)?;
        }
    }
    Ok(())
}

/// Safely extract a `.zip` archive into `dest_dir`, rejecting path traversal
/// and symbolic links (`mode & 0o170000 == 0o120000`), optionally stripping a
/// top-level directory matching `strip_top_dir_prefix`, and restoring Unix
/// permissions masked with `0o777`.
pub(crate) fn extract_zip_safely(
    archive_path: &Path,
    dest_dir: &Path,
    strip_top_dir_prefix_opt: Option<&str>,
) -> AppResult<()> {
    std::fs::create_dir_all(dest_dir)
        .map_err(|e| AppError::other(format!("create extract dir: {e}")))?;
    let file = std::fs::File::open(archive_path)
        .map_err(|e| AppError::other(format!("open zip archive: {e}")))?;
    let mut zip = zip::ZipArchive::new(file)
        .map_err(|e| AppError::other(format!("parse zip archive: {e}")))?;
    for i in 0..zip.len() {
        let mut entry = zip
            .by_index(i)
            .map_err(|e| AppError::other(format!("read zip entry: {e}")))?;
        let is_dir = entry.is_dir();
        let mode = entry.unix_mode();
        if mode.is_some_and(|m| m & 0o170000 == 0o120000) {
            return Err(AppError::other("zip archive contains a symbolic link"));
        }
        let enclosed = entry
            .enclosed_name()
            .ok_or_else(|| AppError::other("zip archive contains an unsafe path"))?;
        if is_dir && is_curdir_only(&enclosed) {
            continue;
        }
        let clean = sanitize_archive_rel_path(&enclosed)
            .ok_or_else(|| AppError::other("zip archive contains an unsafe path"))?;
        let Some(rel) = strip_top_dir_prefix(&clean, strip_top_dir_prefix_opt, is_dir) else {
            continue;
        };
        let out_path = dest_dir.join(rel);
        if is_dir {
            std::fs::create_dir_all(&out_path)
                .map_err(|e| AppError::other(format!("create zip dir: {e}")))?;
        } else {
            write_extracted_file(&mut entry, &out_path, mode)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    fn temp_dir(name: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "papr_asset_download_test_{name}_{}_{}",
            std::process::id(),
            nanos
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn build_download_client_handles_all_proxy_modes() {
        for proxy in [
            "system",
            "",
            "none",
            "http://127.0.0.1:7890",
            "://not-a-url",
        ] {
            let _ = build_download_client(
                proxy,
                reqwest::redirect::Policy::limited(10),
                Duration::from_secs(10),
                "test client",
            );
            let _ = build_download_client(
                proxy,
                reqwest::redirect::Policy::none(),
                Duration::from_secs(10),
                "test client no-redirect",
            );
        }

        let work = temp_dir("proxy_settings");
        let conn = db::open(&work.join("test.db")).unwrap();
        let _ = build_download_client_from_settings(
            &conn,
            reqwest::redirect::Policy::limited(10),
            Duration::from_secs(10),
            "test settings default",
        );
        db::set_setting(&conn, "net_proxy", "none").unwrap();
        let _ = build_download_client_from_settings(
            &conn,
            reqwest::redirect::Policy::none(),
            Duration::from_secs(10),
            "test settings none",
        );
        drop(conn);
        let _ = std::fs::remove_dir_all(&work);
    }

    #[test]
    fn extract_tar_gz_normal_strip_prefix_and_unix_permissions() {
        let work = temp_dir("tar_ok");
        let archive_path = work.join("bundle.tar.gz");
        {
            let file = std::fs::File::create(&archive_path).unwrap();
            let enc = GzEncoder::new(file, Compression::default());
            let mut builder = tar::Builder::new(enc);

            let mut dir_hdr = tar::Header::new_gnu();
            dir_hdr.set_entry_type(tar::EntryType::Directory);
            dir_hdr.set_size(0);
            dir_hdr.set_mode(0o755);
            dir_hdr.set_cksum();
            builder
                .append_data(&mut dir_hdr, "neutts-linux-x64", std::io::empty())
                .unwrap();

            let payload = b"#!/bin/sh\necho hi\n";
            let mut hdr = tar::Header::new_gnu();
            hdr.set_size(payload.len() as u64);
            // Include setuid bit (0o4755) to verify masking to 0o755 on Unix.
            hdr.set_mode(0o4755);
            hdr.set_cksum();
            builder
                .append_data(&mut hdr, "neutts-linux-x64/bin/neutts", &payload[..])
                .unwrap();

            let enc = builder.into_inner().unwrap();
            enc.finish().unwrap();
        }

        let dest = work.join("out");
        extract_tar_gz_safely(&archive_path, &dest, Some("neutts-")).unwrap();
        let extracted = dest.join("bin/neutts");
        assert_eq!(std::fs::read(&extracted).unwrap(), b"#!/bin/sh\necho hi\n");
        assert!(!dest.join("neutts-linux-x64").exists());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&extracted).unwrap().permissions().mode() & 0o7777;
            assert_eq!(mode, 0o755);
        }

        let _ = std::fs::remove_dir_all(&work);
    }

    #[test]
    fn extract_tar_gz_rejects_path_traversal_and_symlinks() {
        let work = temp_dir("tar_bad");

        // 1. Path traversal (`..`)
        let traversal_path = work.join("traversal.tar.gz");
        {
            let file = std::fs::File::create(&traversal_path).unwrap();
            let enc = GzEncoder::new(file, Compression::default());
            let mut builder = tar::Builder::new(enc);

            let payload = b"evil";
            let mut hdr = tar::Header::new_gnu();
            hdr.set_size(payload.len() as u64);
            hdr.set_mode(0o644);
            // Write raw name bytes directly so tar::Builder doesn't reject `..` on creation.
            let name_bytes = b"../escape.txt";
            hdr.as_gnu_mut().unwrap().name[..name_bytes.len()].copy_from_slice(name_bytes);
            hdr.set_cksum();
            builder.append(&hdr, &payload[..]).unwrap();

            let enc = builder.into_inner().unwrap();
            enc.finish().unwrap();
        }
        let dest1 = work.join("out1");
        let err = extract_tar_gz_safely(&traversal_path, &dest1, None).unwrap_err();
        assert!(err.to_string().contains("unsafe path"), "got: {err}");
        assert!(!work.join("escape.txt").exists());

        // 2. Symlink entry
        let symlink_path = work.join("symlink.tar.gz");
        {
            let file = std::fs::File::create(&symlink_path).unwrap();
            let enc = GzEncoder::new(file, Compression::default());
            let mut builder = tar::Builder::new(enc);

            let mut hdr = tar::Header::new_gnu();
            hdr.set_entry_type(tar::EntryType::Symlink);
            hdr.set_size(0);
            hdr.set_mode(0o777);
            builder
                .append_link(&mut hdr, "link", "/etc/passwd")
                .unwrap();

            let enc = builder.into_inner().unwrap();
            enc.finish().unwrap();
        }
        let dest2 = work.join("out2");
        let err = extract_tar_gz_safely(&symlink_path, &dest2, None).unwrap_err();
        assert!(
            err.to_string().contains("link or special file"),
            "got: {err}"
        );

        let _ = std::fs::remove_dir_all(&work);
    }

    #[test]
    fn extract_zip_normal_strip_prefix_and_unix_permissions() {
        let work = temp_dir("zip_ok");
        let archive_path = work.join("bundle.zip");
        {
            let file = std::fs::File::create(&archive_path).unwrap();
            let mut zip = zip::ZipWriter::new(file);
            zip.add_directory("neutts-win/", SimpleFileOptions::default())
                .unwrap();
            let opts = SimpleFileOptions::default().unix_permissions(0o104755);
            zip.start_file("neutts-win/bin/neutts", opts).unwrap();
            zip.write_all(b"binary-data").unwrap();
            zip.finish().unwrap();
        }

        let dest = work.join("out");
        extract_zip_safely(&archive_path, &dest, Some("neutts-")).unwrap();
        let extracted = dest.join("bin/neutts");
        assert_eq!(std::fs::read(&extracted).unwrap(), b"binary-data");
        assert!(!dest.join("neutts-win").exists());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&extracted).unwrap().permissions().mode() & 0o7777;
            assert_eq!(mode, 0o755);
        }

        let _ = std::fs::remove_dir_all(&work);
    }

    #[test]
    fn extract_zip_rejects_path_traversal_and_symlinks() {
        let work = temp_dir("zip_bad");

        // 1. Path traversal (`..`)
        let traversal_path = work.join("traversal.zip");
        {
            let file = std::fs::File::create(&traversal_path).unwrap();
            let mut zip = zip::ZipWriter::new(file);
            zip.start_file("../escape.txt", SimpleFileOptions::default())
                .unwrap();
            zip.write_all(b"evil").unwrap();
            zip.finish().unwrap();
        }
        let dest1 = work.join("out1");
        let err = extract_zip_safely(&traversal_path, &dest1, None).unwrap_err();
        assert!(err.to_string().contains("unsafe path"), "got: {err}");
        assert!(!work.join("escape.txt").exists());

        // 2. Zip symlink (`mode & 0o170000 == 0o120000`)
        let symlink_path = work.join("symlink.zip");
        {
            let file = std::fs::File::create(&symlink_path).unwrap();
            let mut zip = zip::ZipWriter::new(file);
            zip.add_symlink("evil_link", "/etc/passwd", SimpleFileOptions::default())
                .unwrap();
            zip.finish().unwrap();
        }
        let dest2 = work.join("out2");
        let err = extract_zip_safely(&symlink_path, &dest2, None).unwrap_err();
        assert!(err.to_string().contains("symbolic link"), "got: {err}");

        let _ = std::fs::remove_dir_all(&work);
    }
}
