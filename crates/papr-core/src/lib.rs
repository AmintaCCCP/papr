//! papr-core — the UI-free heart of Papr.
//!
//! Everything here is free of any Tauri/desktop dependency so it can be linked
//! by both the desktop app (`papr_lib`) and the headless agent CLI (`papr-cli`).
//! It owns the SQLite schema + migrations, all typed data-access functions,
//! feed fetching/parsing/discovery, and HTML sanitization.
//!
//! The tauri-coupled refresh scheduler (progress channels) is NOT here — it
//! lives in the desktop app and is composed from the building blocks in
//! [`ingestion`].

#![recursion_limit = "512"]
pub mod agent_helpers;
pub mod ai;
pub(crate) mod asset_download;
pub mod auto_tagger;
pub mod briefing_audio;
pub mod bun_runtime;
pub mod cloud_sync;
pub mod db;
pub mod dedup;
pub mod dedup_eval;
pub mod diagnostics;
pub mod embeddings;
pub mod error;
pub mod extraction;
pub mod feed_export;
pub mod folo;
pub mod fonts;
pub mod fsrs;
pub mod http_server;
pub mod ingestion;
pub mod mcp;
pub mod mcp_setup;
pub mod media_cache;
pub mod models;
pub mod net_guard;
pub mod opml;
pub mod podcast;
pub mod podcast_asr;
pub mod podcast_downloads;
pub mod sanitize;
pub mod saved_views;
pub mod search;
pub mod semantic;
pub mod sync;
pub mod topics;
pub mod trends;
pub mod triage;
pub mod wiki_compile;
pub mod youtube;
