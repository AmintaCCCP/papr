//! Local semantic matching architecture:
//!
//! * [`presets`] — 3-tier on-demand local presets (`speed`, `balanced`, `quality`),
//!   model specifications, dimension/model-ID isolation, and rebuild detection.
//! * [`reranker`] — Stage-2 zero-shot reranker (`23donge/bge-m3-zeroshot-v2.0-onnx-int8`)
//!   with strict lazy loading and automatic RAII unloading after each tagging batch.
//! * [`calibration`] — Bilingual multi-prototype averaging, Row-Z / Col-Z score
//!   calibration with margin & negative-sample filtering, and model-family thresholds.
//! * [`boilerplate`] — Same-feed boilerplate fingerprinting and section-weighted
//!   pooling (`Title×3 + Lead×2 + Body×1`).
//! * [`related`] — Mean-centered anisotropy removal, MMR (`λ = 0.80`) diversity
//!   re-ranking, and strict quality gating for related articles.

pub mod boilerplate;
pub mod calibration;
pub mod presets;
pub mod related;
pub mod reranker;

pub use boilerplate::{
    build_weighted_sections, extract_boilerplate_fingerprints, pool_weighted_vectors,
    strip_boilerplate, FeedBoilerplateFilter, WeightedArticleSections,
};
pub use calibration::{
    average_normalized_prototypes, calibrate_tag_scores, CalibratedTagScore, CalibrationConfig,
    ModelThresholdProfile,
};
pub use presets::{
    dir_size_bytes, requires_index_rebuild, SemanticModelFile, SemanticModelSlot,
    SemanticModelSpec, SemanticPreset,
};
pub use related::{
    center_vectors, rank_related_mmr, RelatedCandidate, RelatedMmrConfig, RELATED_MMR_LAMBDA,
};
pub use reranker::{
    fuse_reranker_scores, RerankerCandidateInput, RerankerCandidateScore, RerankerSessionGuard,
    ZeroShotReranker,
};

#[cfg(test)]
mod tests {
    use crate::db;
    use crate::embeddings::{
        content_hash_for_embedding, EmbeddingManager, EmbeddingSettings, BUILTIN_E5_MODEL_ID,
    };
    use crate::semantic::presets::{SemanticPreset, BALANCED_MODEL_ID, SPEED_MODEL_ID};
    use crate::topics::hybrid_topic_fts_vector_rrf;
    use rusqlite::params;

    fn open_temp_db() -> (tempfile::TempDir, rusqlite::Connection) {
        let dir = tempfile::tempdir().unwrap();
        let conn = db::open(&dir.path().join("semantic_test.db")).unwrap();
        (dir, conn)
    }

    fn seed_article(
        conn: &rusqlite::Connection,
        feed_id: i64,
        guid: &str,
        title: &str,
        body: &str,
    ) -> i64 {
        conn.execute(
            "INSERT INTO articles (feed_id, guid, title, body_text, published_at, fetched_at)
             VALUES (?1, ?2, ?3, ?4, datetime('now'), datetime('now'))",
            params![feed_id, guid, title, body],
        )
        .unwrap();
        let id = conn.last_insert_rowid();
        db::sync_article_fts(conn, id, title, body).unwrap();
        id
    }

    fn seed_vec(
        conn: &rusqlite::Connection,
        article_id: i64,
        model_id: &str,
        hash: &str,
        vec: &[f32],
    ) {
        let blob: Vec<u8> = vec.iter().flat_map(|v| v.to_le_bytes()).collect();
        db::upsert_article_embedding(conn, article_id, model_id, vec.len(), hash, &blob).unwrap();
    }

    fn overview_for(
        mgr: &EmbeddingManager,
        conn: &rusqlite::Connection,
        cfg: &EmbeddingSettings,
    ) -> crate::embeddings::SemanticOverviewStatus {
        let inv = db::embedding_model_inventory(conn).unwrap();
        let indexed = inv
            .iter()
            .find(|(m, _, _)| m == &cfg.model_id())
            .map(|(_, c, _)| *c)
            .unwrap_or(0);
        mgr.overview(cfg, indexed, 1, &inv)
    }

    #[test]
    fn article_tags_source_isolation_preserves_manual_tags() {
        let (_dir, conn) = open_temp_db();
        conn.execute(
            "INSERT INTO feeds (feed_url, title) VALUES ('https://example.test/feed.xml', 'Synthetic Feed')",
            [],
        )
        .unwrap();
        let feed_id = conn.last_insert_rowid();
        let article_id = seed_article(
            &conn,
            feed_id,
            "g-1",
            "Rust Async Runtime",
            "Tokio runtime notes",
        );

        let manual_tag_id = db::create_tag(&conn, "Rust").unwrap();
        let auto_tag_id = db::create_tag(&conn, "Systems").unwrap();

        db::set_article_tag_with_source(&conn, article_id, manual_tag_id, true, "manual").unwrap();
        db::set_article_tag_with_source(&conn, article_id, auto_tag_id, true, "auto").unwrap();
        // Auto-tagger writing the same tag must NOT downgrade manual -> auto.
        db::set_article_tag_with_source(&conn, article_id, manual_tag_id, true, "auto").unwrap();

        let cleared = db::clear_auto_article_tags(&conn, None).unwrap();
        assert_eq!(cleared, 1, "only auto-tagged row should be cleared");

        let remaining: Vec<(i64, String)> = conn
            .prepare("SELECT tag_id, source FROM article_tags WHERE article_id = ?1")
            .unwrap()
            .query_map(params![article_id], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(remaining, vec![(manual_tag_id, "manual".to_string())]);
    }

    #[test]
    fn preset_index_rebuild_detection_respects_shared_768d_base() {
        let (dir, conn) = open_temp_db();
        conn.execute(
            "INSERT INTO feeds (feed_url, title) VALUES ('https://example.test/f2.xml', 'Synthetic Feed 2')",
            [],
        )
        .unwrap();
        let feed_id = conn.last_insert_rowid();
        let article_id = seed_article(
            &conn,
            feed_id,
            "g-2",
            "Vector Indexing",
            "Semantic embeddings",
        );

        let mgr = EmbeddingManager::new(dir.path().join("models"), reqwest::Client::new());

        // 1. Seed 768d Balanced vectors -> Balanced & Quality share base (no rebuild), Speed needs rebuild.
        let hash = content_hash_for_embedding(
            "Vector Indexing",
            "Synthetic Feed 2",
            "Semantic embeddings",
        );
        let vec768 = vec![0.1f32; 768];
        seed_vec(&conn, article_id, BALANCED_MODEL_ID, &hash, &vec768);

        let balanced_cfg = EmbeddingSettings {
            engine: "builtin".to_string(),
            preset: SemanticPreset::Balanced,
            ..EmbeddingSettings::default()
        };
        let quality_cfg = EmbeddingSettings {
            engine: "builtin".to_string(),
            preset: SemanticPreset::Quality,
            reranker_enabled: true,
            ..EmbeddingSettings::default()
        };
        let speed_cfg = EmbeddingSettings {
            engine: "builtin".to_string(),
            preset: SemanticPreset::Speed,
            ..EmbeddingSettings::default()
        };

        assert!(!overview_for(&mgr, &conn, &balanced_cfg).needs_rebuild);
        assert!(
            !overview_for(&mgr, &conn, &quality_cfg).needs_rebuild,
            "balanced -> quality shares 768d base index and must NOT require rebuild"
        );
        let speed_overview = overview_for(&mgr, &conn, &speed_cfg);
        assert!(
            speed_overview.needs_rebuild,
            "768d -> 384d speed switch must require rebuild"
        );
        assert_eq!(
            speed_overview.previous_indexed_model_id.as_deref(),
            Some(BALANCED_MODEL_ID)
        );
        assert_eq!(speed_overview.previous_indexed_dim, Some(768));

        // 2. Legacy E5 384d -> Balanced 768d requires rebuild.
        conn.execute("DELETE FROM article_embeddings", []).unwrap();
        let vec384 = vec![0.1f32; 384];
        seed_vec(&conn, article_id, BUILTIN_E5_MODEL_ID, &hash, &vec384);
        assert!(overview_for(&mgr, &conn, &balanced_cfg).needs_rebuild);
        assert!(overview_for(&mgr, &conn, &speed_cfg).needs_rebuild);

        // 3. Speed 384d -> Balanced 768d requires rebuild.
        conn.execute("DELETE FROM article_embeddings", []).unwrap();
        seed_vec(&conn, article_id, SPEED_MODEL_ID, &hash, &vec384);
        assert!(!overview_for(&mgr, &conn, &speed_cfg).needs_rebuild);
        assert!(overview_for(&mgr, &conn, &balanced_cfg).needs_rebuild);
    }

    #[test]
    fn hybrid_topic_fts_vector_rrf_fuses_exact_and_semantic_hits() {
        let (_dir, conn) = open_temp_db();
        conn.execute(
            "INSERT INTO feeds (feed_url, title) VALUES ('https://example.test/f3.xml', 'Synthetic Tech')",
            [],
        )
        .unwrap();
        let feed_id = conn.last_insert_rowid();
        let lexical_id = seed_article(
            &conn,
            feed_id,
            "lex-1",
            "WebGPU Shader Pipeline Guide",
            "Exact WebGPU syntax and compute shaders.",
        );
        let semantic_title = "Browser Graphics Acceleration";
        let semantic_body = "Modern GPU compute in browsers without mentioning the acronym.";
        let semantic_id = seed_article(&conn, feed_id, "sem-1", semantic_title, semantic_body);

        let model = BALANCED_MODEL_ID;
        let topic_vec = vec![1.0f32, 0.0, 0.0, 0.0];
        let sem_hash = content_hash_for_embedding(semantic_title, "Synthetic Tech", semantic_body);
        seed_vec(
            &conn,
            semantic_id,
            model,
            &sem_hash,
            &[0.95, 0.31, 0.0, 0.0],
        );

        let hits =
            hybrid_topic_fts_vector_rrf(&conn, "WebGPU", model, Some(&topic_vec), 10).unwrap();
        let ids: Vec<i64> = hits.iter().map(|(id, _, _, _)| *id).collect();
        assert!(
            ids.contains(&lexical_id),
            "FTS5 leg must recall exact proper noun"
        );
        assert!(
            ids.contains(&semantic_id),
            "Vector leg must recall semantic paraphrase"
        );
    }
}
