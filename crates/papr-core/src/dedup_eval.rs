//! Reproducible offline evaluation harness for AI deduplication.
//!
//! Provides:
//! - A curated multilingual dataset (`curated_multilingual_dataset`) covering
//!   same-language duplicates (EN/ZH/JA), cross-lingual breaking-news clusters
//!   (ZH/EN/JA), same-entity near-topic distractors, and diverse singletons.
//! - Standard clustering quality metrics: pairwise precision/recall/F1,
//!   cross-lingual pairwise recall, near-topic false-merge count, cluster
//!   purity, and B-cubed precision/recall/F1.
//! - Pipeline resource metrics: Stage 1 input/output token estimates, batch
//!   count, singleton pruning rate, truncation detection, end-to-end latency,
//!   and peak RSS memory footprint.
//! - Both a deterministic narrow-cone vector generator (matching the empirical
//!   mean ~0.841, sd ~0.031 distribution of `intfloat/multilingual-e5-small`)
//!   and a JSON loader for real ONNX model vectors.
//!
//! # Oracle simulation, not an LLM benchmark
//!
//! This harness makes **no LLM call**. `simulate_stage1_batch` assigns articles
//! to clusters by their gold `truth_cluster` label and applies scripted
//! baseline/hybrid "success rules". The clustering-quality metrics (pairwise
//! precision/recall/F1, cross-lingual recall, B-cubed F1, cluster purity,
//! distractor false merges) and the Stage 1 output token/truncation figures
//! derived from the simulated JSON therefore describe an **oracle simulation**,
//! not LLM accuracy. `evaluate_baseline` uses the same simulator in
//! `baseline_mode`. The measured quantities are: blocking pair recall, batch
//! composition/sizes, singleton pruning counts, input-prompt token estimates,
//! and the offline harness's latency/RSS.

use crate::ai::DEDUP_CLUSTER_MAX_TOKENS;
use crate::db::{DedupCandidateRow, DedupStage1Candidate};
use crate::dedup::{
    build_stage1_batch_prompt, build_stage1_user_prompt, merge_validated_clusters,
    plan_stage1_batches, stage1_batch_max_tokens, PreclusterConfig, ValidatedCluster,
};
use crate::embeddings::{dot_product, l2_normalize, BUILTIN_E5_DIM};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::time::Instant;

/// Category of an article in the evaluation corpus.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EvalCategory {
    SameLanguageDuplicate,
    CrossLingualDuplicate,
    NearTopicDistractor,
    Singleton,
}

/// One labeled article in the curated multilingual evaluation corpus.
#[derive(Clone)]
pub struct EvalArticle {
    pub row: DedupCandidateRow,
    /// Ground-truth event cluster ID (`None` for singletons & distractors).
    pub truth_cluster: Option<&'static str>,
    /// Optional shared entity group (used to construct realistic near-topic
    /// distractor vectors that sit close to real event clusters).
    pub entity_group: Option<&'static str>,
    /// ISO language code (`"en"`, `"zh"`, `"ja"`).
    pub language: &'static str,
    pub category: EvalCategory,
}

/// Clustering + cost + performance metrics for one pipeline run.
///
/// The clustering-quality fields (`pairwise_*`, `cross_lingual_recall`,
/// `distractor_false_merges`, `cluster_purity`, `bcubed_*`) and the Stage 1
/// output token / truncation fields are computed over the **oracle simulation**
/// produced by `simulate_stage1_batch` — not a real LLM. `blocking_*`,
/// `pruned_singletons`, `stage1_batches` / `max_batch_size`,
/// `stage1_input_tokens`, `latency_ms` and `peak_rss_kb` come from running the
/// actual Stage 0.5 planner, prompt builder and token estimator in this harness.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EvalReport {
    pub variant: String,
    pub candidate_count: usize,
    pub embedded_count: usize,
    pub pruned_singletons: usize,
    pub singleton_pruning_rate: f64,
    pub stage1_batches: usize,
    pub max_batch_size: usize,
    pub stage1_input_tokens: usize,
    pub stage1_output_tokens: usize,
    pub max_batch_output_tokens: usize,
    pub would_truncate_2048: bool,
    /// Fraction of ground-truth duplicate pairs placed together in the same
    /// Stage 1 batch (pure Stage 0.5 blocking recall, independent of LLM).
    pub blocking_pair_recall: f64,
    /// Blocking recall restricted to cross-lingual ground-truth pairs.
    pub blocking_cross_lingual_recall: f64,
    pub pairwise_precision: f64,
    pub pairwise_recall: f64,
    pub pairwise_f1: f64,
    pub cross_lingual_recall: f64,
    pub distractor_false_merges: usize,
    pub cluster_purity: f64,
    pub bcubed_precision: f64,
    pub bcubed_recall: f64,
    pub bcubed_f1: f64,
    pub latency_ms: f64,
    pub peak_rss_kb: u64,
}

/// Estimate LLM tokens for a text string with CJK-awareness (~1 token per 4
/// ASCII chars, ~1.5 tokens per CJK/non-ASCII char).
pub fn estimate_tokens(text: &str) -> usize {
    let mut ascii_chars = 0usize;
    let mut non_ascii_chars = 0usize;
    for ch in text.chars() {
        if ch.is_ascii() {
            ascii_chars += 1;
        } else {
            non_ascii_chars += 1;
        }
    }
    ascii_chars.div_ceil(4) + (non_ascii_chars * 3).div_ceil(2)
}

/// Read the process peak resident set size (VmHWM / ru_maxrss) in KiB.
pub fn peak_rss_kb() -> u64 {
    #[cfg(target_os = "linux")]
    {
        if let Ok(status) = std::fs::read_to_string("/proc/self/status") {
            for line in status.lines() {
                if let Some(rest) = line.strip_prefix("VmHWM:") {
                    if let Some(kb) = rest
                        .split_whitespace()
                        .next()
                        .and_then(|s| s.parse::<u64>().ok())
                    {
                        return kb;
                    }
                }
            }
        }
    }
    #[cfg(unix)]
    {
        let mut usage: libc::rusage = unsafe { std::mem::zeroed() };
        if unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut usage) } == 0 {
            #[cfg(target_os = "macos")]
            return (usage.ru_maxrss as u64) / 1024;
            #[cfg(not(target_os = "macos"))]
            return usage.ru_maxrss as u64;
        }
    }
    0
}

fn make_row(
    id: i64,
    feed_id: i64,
    feed_title: &str,
    title: &str,
    url: &str,
    published_at: &str,
    body_text: &str,
) -> DedupCandidateRow {
    DedupCandidateRow {
        id,
        guid: format!("eval-guid-{id}"),
        feed_id,
        feed_url: format!("https://feed{feed_id}.example.com/rss"),
        folder_id: Some(1),
        feed_title: feed_title.to_string(),
        title: title.to_string(),
        url: Some(url.to_string()),
        published_at: Some(published_at.to_string()),
        effective_date: published_at.to_string(),
        content_html: Some(format!("<p>{body_text}</p>")),
        extracted_html: None,
        summary: None,
        body_text: body_text.to_string(),
        image_url: None,
    }
}

/// Curated 64-article multilingual dataset covering:
/// - 8 cross-lingual breaking-news clusters (21 articles across EN, ZH, JA)
/// - 4 same-language duplicate clusters (9 articles across EN, ZH, JA)
/// - 10 same-entity near-topic distractors (distinct events for Apple, OpenAI,
///   Nvidia, BoJ/Japan, SpaceX, TSMC, EU)
/// - 24 diverse singletons across EN, ZH, JA
pub fn curated_multilingual_dataset() -> Vec<EvalArticle> {
    let mut items = Vec::with_capacity(64);
    let mut next_id = 1i64;
    let mut push = |feed_id: i64,
                    feed: &str,
                    title: &str,
                    url: &str,
                    ts: &str,
                    body: &str,
                    truth: Option<&'static str>,
                    entity: Option<&'static str>,
                    lang: &'static str,
                    cat: EvalCategory| {
        let id = next_id;
        next_id += 1;
        items.push(EvalArticle {
            row: make_row(id, feed_id, feed, title, url, ts, body),
            truth_cluster: truth,
            entity_group: entity,
            language: lang,
            category: cat,
        });
    };

    // ── Cross-lingual breaking-news clusters (8 clusters, 21 articles) ───────

    // 1. OpenAI GPT-5 launch (EN + ZH + JA)
    push(
        1,
        "TechCrunch",
        "OpenAI launches GPT-5 with unified reasoning and 256k context window",
        "https://techcrunch.com/2026/08/10/openai-launches-gpt-5",
        "2026-08-10T14:00:00Z",
        "OpenAI officially released GPT-5 today, merging its o-series reasoning models with GPT-4o into a single system supporting a 256k token context window and lower hallucination rates across coding and science benchmarks.",
        Some("evt_openai_gpt5"),
        Some("openai"),
        "en",
        EvalCategory::CrossLingualDuplicate,
    );
    push(
        2,
        "36氪",
        "OpenAI 正式发布 GPT-5：统一推理架构，上下文窗口升级至 256k",
        "https://36kr.com/p/20260810-openai-gpt5",
        "2026-08-10T14:35:00Z",
        "OpenAI 今日正式推出新一代旗舰模型 GPT-5，将 o 系列推理能力与多模态能力整合为统一模型，支持 256k 上下文长度，并显著降低代码生成与科学问答中的幻觉率。",
        Some("evt_openai_gpt5"),
        Some("openai"),
        "zh",
        EvalCategory::CrossLingualDuplicate,
    );
    push(
        3,
        "ITmedia NEWS",
        "OpenAIが「GPT-5」を正式発表 統合推論モデルと256kコンテキストを採用",
        "https://itmedia.co.jp/news/20260810-openai-gpt5",
        "2026-08-10T15:10:00Z",
        "米OpenAIは新型モデルGPT-5を正式発表した。従来の推論モデルとマルチモーダルモデルを統合し、256kトークンの長文コンテキストと高精度なコーディング支援を提供する。",
        Some("evt_openai_gpt5"),
        Some("openai"),
        "ja",
        EvalCategory::CrossLingualDuplicate,
    );

    // 2. Bank of Japan 25bp rate hike to 0.75% (EN + ZH + JA, no shared Latin brand)
    push(
        4,
        "Reuters",
        "Bank of Japan raises policy interest rate by 25 basis points to 0.75%",
        "https://reuters.com/markets/asia/boj-hikes-rate-075-2026",
        "2026-08-10T03:30:00Z",
        "The Bank of Japan lifted its short-term policy rate by 25 basis points to 0.75% on Monday, citing sustained wage growth and inflation hovering above its 2% target.",
        Some("evt_boj_rate_hike"),
        Some("japan_macro"),
        "en",
        EvalCategory::CrossLingualDuplicate,
    );
    push(
        5,
        "财新网",
        "日本央行决定加息 25 个基点，政策利率上调至 0.75%",
        "https://caixin.com/2026-08-10/boj-rate-hike-075",
        "2026-08-10T04:05:00Z",
        "日本央行货币政策会议宣布将短期政策利率上调 25 个基点至 0.75%，官员指出国内薪资持续增长且通胀率稳定高于 2% 的目标水平。",
        Some("evt_boj_rate_hike"),
        Some("japan_macro"),
        "zh",
        EvalCategory::CrossLingualDuplicate,
    );
    push(
        6,
        "日本経済新聞",
        "日銀が0.25%の追加利上げを決定 政策金利は0.75%に引き上げ",
        "https://nikkei.com/article/20260810-boj-rate",
        "2026-08-10T03:45:00Z",
        "日本銀行は金融政策決定会合で短期政策金利を0.25%引き上げ、0.75%とすることを決めた。持続的な賃上げと2%を上回る物価上昇を背景に金融正常化を進める。",
        Some("evt_boj_rate_hike"),
        Some("japan_macro"),
        "ja",
        EvalCategory::CrossLingualDuplicate,
    );

    // 3. EU fines Apple €500M under DMA (EN + ZH + JA, localized names)
    push(
        7,
        "Financial Times",
        "European Commission fines Apple €500 million under Digital Markets Act",
        "https://ft.com/content/eu-fines-apple-500m-dma",
        "2026-08-10T09:00:00Z",
        "Brussels imposed a €500 million penalty on Apple for restricting app developers from steering users to cheaper payment options outside the App Store, violating the Digital Markets Act.",
        Some("evt_eu_apple_dma"),
        Some("apple"),
        "en",
        EvalCategory::CrossLingualDuplicate,
    );
    push(
        8,
        "界面新闻",
        "欧盟依据《数字市场法》对苹果处以 5 亿欧元罚款",
        "https://jiemian.com/article/eu-apple-500m-fine",
        "2026-08-10T09:40:00Z",
        "欧盟委员会宣布对苹果公司罚款 5 亿欧元，认定其限制开发者向用户展示应用商店之外更低价的支付渠道，违反了《数字市场法》核心反引导条款。",
        Some("evt_eu_apple_dma"),
        Some("apple"),
        "zh",
        EvalCategory::CrossLingualDuplicate,
    );
    push(
        9,
        "NHK NEWS",
        "EU欧州委員会 アップルに5億ユーロの制裁金 デジタル市場法違反で",
        "https://nhk.or.jp/news/eu-apple-dma-500m",
        "2026-08-10T10:15:00Z",
        "欧州連合の欧州委員会は、アプリ配信規約がデジタル市場法に違反したとして米アップルに対し5億ユーロの制裁金を科すと発表した。",
        Some("evt_eu_apple_dma"),
        Some("apple"),
        "ja",
        EvalCategory::CrossLingualDuplicate,
    );

    // 4. TSMC Arizona Fab 21 2nm trial production (EN + ZH)
    push(
        10,
        "Bloomberg",
        "TSMC begins 2nm wafer trial production at Arizona Fab 21 ahead of schedule",
        "https://bloomberg.com/news/tsmc-arizona-2nm-trial",
        "2026-08-09T18:00:00Z",
        "Taiwan Semiconductor Manufacturing Co. has started early 2nm wafer trial runs at its Fab 21 site in Phoenix, Arizona, six months ahead of its original roadmap.",
        Some("evt_tsmc_arizona_2nm"),
        Some("tsmc"),
        "en",
        EvalCategory::CrossLingualDuplicate,
    );
    push(
        11,
        "经济日报",
        "台积电亚利桑那 Fab 21 厂提前启动 2nm 晶圆试产",
        "https://money.udn.com/tsmc-arizona-fab21-2nm",
        "2026-08-09T19:20:00Z",
        "台积电位于美国凤凰城的亚利桑那 Fab 21 晶圆厂已较原定计划提前半年启动 2nm 制程试产，首批客户验证晶圆进入良率爬坡阶段。",
        Some("evt_tsmc_arizona_2nm"),
        Some("tsmc"),
        "zh",
        EvalCategory::CrossLingualDuplicate,
    );

    // 5. SpaceX Starship Flight 8 (EN + ZH + JA)
    push(
        12,
        "Ars Technica",
        "SpaceX Starship Flight 8 catches Super Heavy booster and splashes down in Indian Ocean",
        "https://arstechnica.com/space/2026/08/starship-flight-8",
        "2026-08-09T12:00:00Z",
        "SpaceX completed Starship Flight 8 from Starbase Texas, catching the Super Heavy booster with Mechazilla arms before the upper stage made a controlled Indian Ocean splashdown.",
        Some("evt_spacex_starship_i8"),
        Some("spacex"),
        "en",
        EvalCategory::CrossLingualDuplicate,
    );
    push(
        13,
        "IT之家",
        "SpaceX 星舰第八次试飞成功回收超重型助推器并完成印度洋受控溅落",
        "https://ithome.com/0/starship-flight-8",
        "2026-08-09T12:30:00Z",
        "SpaceX 从德州星舰基地发射星舰第八次轨道试飞，机械臂再次精准捕获超重型助推器，上面级随后在印度洋海域完成受控溅落。",
        Some("evt_spacex_starship_i8"),
        Some("spacex"),
        "zh",
        EvalCategory::CrossLingualDuplicate,
    );
    push(
        14,
        "sorae",
        "スペースXのスターシップ第8回飛行試験 ブースター捕獲とインド洋着水に成功",
        "https://sorae.info/space/starship-flight-8",
        "2026-08-09T13:10:00Z",
        "米スペースXは大型宇宙船スターシップの第8回飛行試験を実施し、発射塔アームによるブースター回収と上段機体のインド洋着水を完了した。",
        Some("evt_spacex_starship_i8"),
        Some("spacex"),
        "ja",
        EvalCategory::CrossLingualDuplicate,
    );

    // 6. Nvidia Blackwell Ultra GB300 (EN + ZH)
    push(
        15,
        "The Verge",
        "Nvidia unveils Blackwell Ultra GB300 GPU with 288GB HBM3e memory",
        "https://theverge.com/2026/08/09/nvidia-blackwell-ultra-gb300",
        "2026-08-09T16:00:00Z",
        "Nvidia announced the Blackwell Ultra GB300 accelerator featuring 288GB of HBM3e memory per GPU and 1.5x higher FP4 inference throughput for reasoning workloads.",
        Some("evt_nvidia_gb300"),
        Some("nvidia"),
        "en",
        EvalCategory::CrossLingualDuplicate,
    );
    push(
        16,
        "机器之心",
        "英伟达发布 Blackwell Ultra GB300，单卡配备 288GB HBM3e 显存",
        "https://jiqizhixin.com/articles/nvidia-gb300-288gb",
        "2026-08-09T16:45:00Z",
        "英伟达正式推出新一代 AI 加速卡 Blackwell Ultra GB300，单卡搭载 288GB HBM3e 高带宽显存，面向长链条推理场景 FP4 吞吐提升至 1.5 倍。",
        Some("evt_nvidia_gb300"),
        Some("nvidia"),
        "zh",
        EvalCategory::CrossLingualDuplicate,
    );

    // 7. OpenSSL CVE-2026-4189 zero-day (EN + ZH)
    push(
        17,
        "BleepingComputer",
        "Critical OpenSSL 3.4 zero-day CVE-2026-4189 allows remote memory disclosure",
        "https://bleepingcomputer.com/news/security/openssl-cve-2026-4189",
        "2026-08-10T07:00:00Z",
        "OpenSSL maintainers issued an emergency patch for CVE-2026-4189 affecting OpenSSL 3.4 TLS handshake parsing, warning of active exploitation for remote memory leaks.",
        Some("evt_openssl_cve"),
        Some("security"),
        "en",
        EvalCategory::CrossLingualDuplicate,
    );
    push(
        18,
        "安全客",
        "OpenSSL 3.4 曝高危零日漏洞 CVE-2026-4189，官方发布紧急补丁",
        "https://anquanke.com/post/openssl-cve-2026-4189",
        "2026-08-10T08:10:00Z",
        "OpenSSL 项目组紧急修复影响 3.4 版本的 TLS 握手解析漏洞 CVE-2026-4189，该高危漏洞可被远程利用泄露服务器内存，已有在野利用报告。",
        Some("evt_openssl_cve"),
        Some("security"),
        "zh",
        EvalCategory::CrossLingualDuplicate,
    );

    // 8. ECB digital euro pilot phase (EN + ZH, zero shared Latin tokens!)
    push(
        19,
        "Politico Europe",
        "European Central Bank approves digital euro pilot phase across twelve member states",
        "https://politico.eu/article/ecb-digital-euro-pilot-phase",
        "2026-08-10T11:00:00Z",
        "The European Central Bank governing council voted to launch a real-money digital euro retail payment pilot covering twelve eurozone member states starting next quarter.",
        Some("evt_ecb_digital_euro"),
        Some("ecb"),
        "en",
        EvalCategory::CrossLingualDuplicate,
    );
    push(
        20,
        "第一财经",
        "欧洲央行批准数字欧元试点阶段，覆盖十二个欧元区成员国",
        "https://yicai.com/news/ecb-digital-euro-pilot",
        "2026-08-10T11:50:00Z",
        "欧洲央行管理委员会表决通过数字欧元零售支付实盘试点方案，将于下季度起在十二个欧元区成员国率先开展商户与个人测试。",
        Some("evt_ecb_digital_euro"),
        Some("ecb"),
        "zh",
        EvalCategory::CrossLingualDuplicate,
    );
    push(
        21,
        "日経クロステック",
        "欧州中央銀行、デジタルユーロの実証実験を12カ国で承認",
        "https://xtech.nikkei.com/ecb-digital-euro-pilot",
        "2026-08-10T12:20:00Z",
        "欧州中央銀行理事会は、来四半期からユーロ圏12カ国でデジタルユーロの小売決済実証実験を開始する計画を正式承認した。",
        Some("evt_ecb_digital_euro"),
        Some("ecb"),
        "ja",
        EvalCategory::CrossLingualDuplicate,
    );

    // ── Same-language duplicate clusters (4 clusters, 9 articles) ────────────

    // 9. Rust 1.90 release (EN-EN)
    push(
        22,
        "Rust Blog",
        "Announcing Rust 1.90.0 with lld default linker on Linux x86_64",
        "https://blog.rust-lang.org/2026/08/09/Rust-1.90.0.html",
        "2026-08-09T15:00:00Z",
        "The Rust team has published Rust 1.90.0, enabling lld by default on x86_64-unknown-linux-gnu for faster link times and stabilizing const trait bounds in core.",
        Some("evt_rust_1_90"),
        Some("rust"),
        "en",
        EvalCategory::SameLanguageDuplicate,
    );
    push(
        23,
        "Phoronix",
        "Rust 1.90 Released With Default LLD Linker On x86_64 Linux",
        "https://phoronix.com/news/Rust-1.90-Released",
        "2026-08-09T16:15:00Z",
        "Rust 1.90.0 is now available, switching the default x86_64 Linux linker to LLD for noticeably faster incremental builds alongside new stabilized standard library APIs.",
        Some("evt_rust_1_90"),
        Some("rust"),
        "en",
        EvalCategory::SameLanguageDuplicate,
    );

    // 10. Anthropic Claude Code background agents (EN-EN-EN)
    push(
        24,
        "The Information",
        "Anthropic introduces background cloud agents for Claude Code",
        "https://theinformation.com/articles/anthropic-claude-code-agents",
        "2026-08-10T13:00:00Z",
        "Anthropic launched asynchronous cloud agents inside Claude Code that can run test suites, open pull requests, and resolve CI failures unattended.",
        Some("evt_anthropic_agents"),
        Some("anthropic"),
        "en",
        EvalCategory::SameLanguageDuplicate,
    );
    push(
        25,
        "VentureBeat",
        "Claude Code gets autonomous background cloud agents from Anthropic",
        "https://venturebeat.com/ai/claude-code-background-agents",
        "2026-08-10T13:25:00Z",
        "Developers using Claude Code can now delegate multi-file bug fixes and CI triage to Anthropic's new background cloud agents running in isolated sandboxes.",
        Some("evt_anthropic_agents"),
        Some("anthropic"),
        "en",
        EvalCategory::SameLanguageDuplicate,
    );
    push(
        26,
        "InfoQ",
        "Anthropic Rolls Out Background Cloud Agents in Claude Code",
        "https://infoq.com/news/2026/08/claude-code-cloud-agents",
        "2026-08-10T14:10:00Z",
        "Anthropic has expanded Claude Code with unattended background cloud agents capable of running repository builds, fixing lint failures, and proposing pull requests.",
        Some("evt_anthropic_agents"),
        Some("anthropic"),
        "en",
        EvalCategory::SameLanguageDuplicate,
    );

    // 11. BYD solid-state battery 2027 pilot (ZH-ZH)
    push(
        27,
        "晚点 LatePost",
        "比亚迪宣布全固态电池将于 2027 年启动千辆级示范装车",
        "https://latepost.com/byd-solid-state-2027",
        "2026-08-09T10:00:00Z",
        "比亚迪电池业务负责人披露，其硫化物路线全固态电池已完成 60Ah 电芯中试，计划 2027 年启动约千辆规模的高端车型示范装车测试。",
        Some("evt_byd_solid_state"),
        Some("byd"),
        "zh",
        EvalCategory::SameLanguageDuplicate,
    );
    push(
        28,
        "财联社",
        "比亚迪明确全固态电池时间表：2027 年实现千辆级示范装车",
        "https://cls.cn/detail/byd-solid-state-battery",
        "2026-08-09T10:40:00Z",
        "比亚迪在动力电池论坛上确认，硫化物全固态电池 60Ah 电芯已进入中试阶段，2027 年将在高端车型开展千辆级小批量示范装车。",
        Some("evt_byd_solid_state"),
        Some("byd"),
        "zh",
        EvalCategory::SameLanguageDuplicate,
    );

    // 12. Sony PS6 AMD custom SoC tape-out (JA-JA)
    push(
        29,
        "GAME Watch",
        "ソニー次世代機「PS6」向けAMDカスタムSoCがテープアウト完了と報道",
        "https://game.watch.impress.co.jp/ps6-amd-tapeout",
        "2026-08-09T08:00:00Z",
        "ソニー・インタラクティブエンタテインメントの次世代ゲーム機PS6向けAMD製カスタムSoCの設計が完了し、テープアウト段階に入ったと業界関係者が報じた。",
        Some("evt_sony_ps6"),
        Some("sony"),
        "ja",
        EvalCategory::SameLanguageDuplicate,
    );
    push(
        30,
        "4Gamer",
        "PS6採用のAMD製カスタムチップがテープアウトへ、2028年発売視野",
        "https://4gamer.net/games/ps6-soc-tapeout",
        "2026-08-09T09:15:00Z",
        "ソニー次世代コンソールPS6向けにAMDが設計したカスタムSoCがテープアウトを完了したとの報道。量産準備を経て2028年以降の投入が見込まれる。",
        Some("evt_sony_ps6"),
        Some("sony"),
        "ja",
        EvalCategory::SameLanguageDuplicate,
    );

    // ── Same-entity near-topic distractors (10 articles, MUST NOT MERGE) ─────

    push(
        31,
        "CNBC",
        "Apple reports Q3 revenue of $94.8 billion as Services hit all-time high",
        "https://cnbc.com/2026/08/09/apple-q3-earnings",
        "2026-08-09T21:00:00Z",
        "Apple beat Wall Street estimates with $94.8 billion in quarterly revenue and $1.62 EPS, driven by 14% year-over-year growth in its Services division.",
        None,
        Some("apple"),
        "en",
        EvalCategory::NearTopicDistractor,
    );
    push(
        32,
        "MacRumors",
        "Apple unveils M5 MacBook Air with 24GB base memory and brighter OLED display",
        "https://macrumors.com/2026/08/10/m5-macbook-air",
        "2026-08-10T10:30:00Z",
        "Apple refreshed its MacBook Air lineup with the M5 chip, 24GB standard unified memory, Wi-Fi 7 support, and a tandem OLED screen starting at $1,199.",
        None,
        Some("apple"),
        "en",
        EvalCategory::NearTopicDistractor,
    );
    push(
        33,
        "Wall Street Journal",
        "OpenAI closes $40 billion funding round led by SoftBank at $300B valuation",
        "https://wsj.com/tech/openai-40b-softbank-round",
        "2026-08-09T20:00:00Z",
        "OpenAI finalized a $40 billion primary equity financing led by SoftBank Group, valuing the San Francisco AI lab at $300 billion post-money to expand Stargate compute.",
        None,
        Some("openai"),
        "en",
        EvalCategory::NearTopicDistractor,
    );
    push(
        34,
        "36氪",
        "OpenAI 任命前 Salesforce 高管担任首席营收官，加速企业级商业化",
        "https://36kr.com/p/openai-new-cro",
        "2026-08-10T06:00:00Z",
        "OpenAI 宣布聘请原 Salesforce 全球企业销售负责人出任首席营收官（CRO），负责拓展财富 500 强企业客户与政府行业合同。",
        None,
        Some("openai"),
        "zh",
        EvalCategory::NearTopicDistractor,
    );
    push(
        35,
        "Reuters",
        "US Commerce Department tightens export licensing for Nvidia H20 chips to China",
        "https://reuters.com/tech/nvidia-h20-export-rules",
        "2026-08-10T05:00:00Z",
        "Washington introduced new end-use verification rules requiring individual export licenses before Nvidia can ship H20 AI accelerators to Chinese cloud providers.",
        None,
        Some("nvidia"),
        "en",
        EvalCategory::NearTopicDistractor,
    );
    push(
        36,
        "华尔街见闻",
        "英伟达公布季度财报：数据中心营收创纪录达 440 亿美元",
        "https://wallstreetcn.com/articles/nvidia-q2-earnings",
        "2026-08-09T22:00:00Z",
        "英伟达发布最新季度财报，数据中心业务单季营收达到 440 亿美元，同比增长 68%，毛利率维持在 73.5% 高位。",
        None,
        Some("nvidia"),
        "zh",
        EvalCategory::NearTopicDistractor,
    );
    push(
        37,
        "日本経済新聞",
        "日本の4〜6月期GDP速報値、年率1.4%増 輸出と設備投資が牽引",
        "https://nikkei.com/article/japan-q2-gdp-14",
        "2026-08-10T01:00:00Z",
        "内閣府が発表した4〜6月期の国内総生産（GDP）速報値は物価変動を除く実質で前期比年率1.4%増となり、自動車輸出と半導体関連の設備投資が押し上げた。",
        None,
        Some("japan_macro"),
        "ja",
        EvalCategory::NearTopicDistractor,
    );
    push(
        38,
        "SpaceNews",
        "SpaceX Starlink surpasses 6 million active broadband subscribers globally",
        "https://spacenews.com/starlink-6-million-subscribers",
        "2026-08-10T08:00:00Z",
        "SpaceX reported that its Starlink satellite internet constellation now serves over 6 million active residential, maritime, and aviation customers across 115 countries.",
        None,
        Some("spacex"),
        "en",
        EvalCategory::NearTopicDistractor,
    );
    push(
        39,
        "DigiTimes",
        "TSMC lifts 2026 capital expenditure budget to $42 billion on CoWoS demand",
        "https://digitimes.com/news/tsmc-2026-capex-42b",
        "2026-08-09T14:00:00Z",
        "TSMC executives raised full-year 2026 capital expenditure guidance to $42 billion, dedicating 20% of spending to advanced CoWoS packaging capacity expansion.",
        None,
        Some("tsmc"),
        "en",
        EvalCategory::NearTopicDistractor,
    );
    push(
        40,
        "界面新闻",
        "欧盟正式实施动力电池碳足迹声明新规，覆盖所有进口电动车",
        "https://jiemian.com/article/eu-ev-battery-carbon",
        "2026-08-10T12:00:00Z",
        "欧盟委员会发布新电池法规实施细则，要求自明年起进入欧盟市场的电动汽车电池必须披露全生命周期碳足迹并附带数字电池护照。",
        None,
        Some("apple"), // same regulator/EU context as evt_eu_apple_dma
        "zh",
        EvalCategory::NearTopicDistractor,
    );

    // ── Diverse singletons (24 articles across EN, ZH, JA) ───────────────────

    let singletons: &[(&str, &str, &str, &str, &str, &str)] = &[
        (
            "PostgreSQL News",
            "PostgreSQL 18 adds asynchronous I/O subsystem for sequential scans",
            "https://postgresql.org/news/pg18-aio",
            "2026-08-10T02:00:00Z",
            "PostgreSQL 18 introduces a pluggable asynchronous I/O engine using io_uring on Linux, cutting cold-cache sequential scan latency by up to 2.5x.",
            "en",
        ),
        (
            "LWN",
            "Linux 6.15 scheduler improves hybrid-core power efficiency on laptops",
            "https://lwn.net/Articles/linux-615-sched",
            "2026-08-09T11:00:00Z",
            "Kernel developers merged energy-aware task placement refinements for Linux 6.15 that reduce idle wakeups on heterogeneous x86 and ARM laptops.",
            "en",
        ),
        (
            "Nature",
            "CERN LHC Run 3 observes rare Higgs boson decay to muon pairs",
            "https://nature.com/articles/cern-higgs-muon",
            "2026-08-09T09:00:00Z",
            "ATLAS and CMS collaborations reported 5.3-sigma evidence for Higgs boson decays into dimuon pairs using newly collected Run 3 proton collision data.",
            "en",
        ),
        (
            "Stripe Blog",
            "Stripe expands USDC stablecoin settlement to 45 additional countries",
            "https://stripe.com/blog/usdc-settlement-45",
            "2026-08-10T10:00:00Z",
            "Merchants in Latin America and Southeast Asia can now settle card payouts directly into USDC balances with sub-minute finality.",
            "en",
        ),
        (
            "WHO News",
            "WHO prequalifies second-generation malaria vaccine for infant rollout",
            "https://who.int/news/malaria-vaccine-rollout",
            "2026-08-09T07:00:00Z",
            "The World Health Organization approved a heat-stable malaria vaccine formulation expected to reach 18 million children across sub-Saharan Africa.",
            "en",
        ),
        (
            "Figma Blog",
            "Figma introduces real-time variable fonts and CSS grid export",
            "https://figma.com/blog/variable-fonts-grid",
            "2026-08-08T19:00:00Z",
            "Designers can now inspect variable font axes directly on the canvas and export responsive CSS Grid definitions to Dev Mode.",
            "en",
        ),
        (
            "Electrek",
            "Rivian opens Georgia manufacturing plant construction phase two",
            "https://electrek.co/2026/08/09/rivian-georgia-phase-2",
            "2026-08-09T17:00:00Z",
            "Rivian broke ground on the battery pack assembly wing of its Stanton Springs Georgia factory slated to produce the R2 and R3 crossovers.",
            "en",
        ),
        (
            "GitHub Blog",
            "GitHub deprecates legacy webhook TLS 1.1 ciphers across Enterprise Cloud",
            "https://github.blog/changelog/tls-deprecation",
            "2026-08-08T22:00:00Z",
            "Starting September 1, outbound webhook deliveries will strictly negotiate TLS 1.2 or TLS 1.3 with AEAD cipher suites.",
            "en",
        ),
        (
            "The Economist",
            "Global container shipping rates ease as Red Sea rerouting stabilizes",
            "https://economist.com/finance/container-shipping-2026",
            "2026-08-08T16:00:00Z",
            "Spot freight indices between Shanghai and Rotterdam fell 18% over four weeks as carriers added newly delivered megaships to Cape of Good Hope loops.",
            "en",
        ),
        (
            "Wired",
            "Inside the underwater fiber cable repair fleet keeping the internet online",
            "https://wired.com/story/subsea-cable-repair-ships",
            "2026-08-08T14:00:00Z",
            "A small fleet of specialized cable-laying vessels operates 24/7 in the North Atlantic to splice damaged optical trunks 4,000 meters below the surface.",
            "en",
        ),
        (
            "少数派",
            "Obsidian 1.9 正式版发布：内置 Bases 数据库视图与更快的索引引擎",
            "https://sspai.com/post/obsidian-19-bases",
            "2026-08-10T06:30:00Z",
            "笔记软件 Obsidian 推出 1.9 版本，新增原生多维表格视图 Bases，支持基于 YAML 属性筛选与排序，大仓库启动速度提升 40%。",
            "zh",
        ),
        (
            "虎嗅",
            "宁德时代第二代钠离子电池实现低温零下 30 度快充量产",
            "https://huxiu.com/article/catl-sodium-gen2",
            "2026-08-09T06:00:00Z",
            "宁德时代在福建基地启动第二代钠离子电池规模量产，主打高寒地区新能源商用车市场，零下 30 摄氏度下 15 分钟可充至 80%。",
            "zh",
        ),
        (
            "澎湃新闻",
            "京沪高铁试点静音车厢动态声学降噪系统，覆盖 30 趟复兴号列车",
            "https://thepaper.cn/news/highspeed-rail-quiet",
            "2026-08-09T05:00:00Z",
            "铁路部门在京沪线 30 趟复兴号动车组静音车厢加装定向声学降噪模块，并同步升级餐车扫码无声点单服务。",
            "zh",
        ),
        (
            "极客公园",
            "大疆发布新一代农业植保无人机 T80，载重提升至 75 公斤",
            "https://geekpark.net/news/dji-agras-t80",
            "2026-08-08T12:00:00Z",
            "大疆农业推出 T80 植保无人机，搭载双目视觉雷达融合避障系统，最大播撒载重达 75 公斤，单小时作业效率提高 28%。",
            "zh",
        ),
        (
            "新智元",
            "清华大学团队开源超轻量化端侧语音合成模型，仅需 45MB 内存",
            "https://xinzhiyuan.com/tsinghua-tts-45mb",
            "2026-08-08T10:00:00Z",
            "研究团队开源面向微控制器和手机离线场景的流式语音合成模型，在 45MB 内存占用下实现中英双语低延迟自然发音。",
            "zh",
        ),
        (
            "财新周刊",
            "中国南方电网建成首座百兆瓦级压缩空气储能电站并网发电",
            "https://caixin.com/energy/caes-100mw-grid",
            "2026-08-08T08:00:00Z",
            "位于广西的百兆瓦级非补燃压缩空气储能示范工程正式并网，单次储电可满足 6 万户家庭高峰时段用电需求。",
            "zh",
        ),
        (
            "爱范儿",
            "富士发布复古旁轴数码相机 X-Pro4，采用全新混合光学取景器",
            "https://ifanr.com/fujifilm-xpro4-launch",
            "2026-08-08T07:00:00Z",
            "富士胶片推出旗舰旁轴相机 X-Pro4，升级 4000 万像素传感器与五轴机身防抖，并保留经典的胶片模拟拨盘设计。",
            "zh",
        ),
        (
            "机器之心",
            "MIT 与哈佛联合发布蛋白质折叠动力学开源基准数据集",
            "https://jiqizhixin.com/mit-protein-dynamics",
            "2026-08-08T05:00:00Z",
            "科研团队公开包含 12 万条全原子分子动力学轨迹的蛋白质构象变化数据集，助力药物筛选模型评估动态结合口袋。",
            "zh",
        ),
        (
            "朝日新聞",
            "京都市が宿泊税の上限を引き上げ 観光インフラ整備と混雑緩和へ",
            "https://asahi.com/articles/kyoto-hotel-tax-2026",
            "2026-08-10T01:30:00Z",
            "京都市議会は高級ホテルを対象に宿泊税の上限を引き上げる条例改正案を可決した。増収分は市バス増便やオーバーツーリズム対策に充てる。",
            "ja",
        ),
        (
            "Impress Watch",
            "トヨタ、大型燃料電池トラックの自動運転実証を新東名高速で開始",
            "https://watch.impress.co.jp/toyota-fc-truck",
            "2026-08-09T04:00:00Z",
            "トヨタ自動車と日野自動車は新東名高速道路の専用レーンで水素燃料電池大型トラックのレベル4自動運転隊列走行試験を開始した。",
            "ja",
        ),
        (
            "TechCrunch Japan",
            "東京メトロ、有楽町線延伸区間のシールドトンネル掘削工事に着手",
            "https://jp.techcrunch.com/tokyo-metro-yurakucho",
            "2026-08-08T23:00:00Z",
            "東京メトロは豊洲駅から住吉駅を結ぶ有楽町線延伸区間の本格掘削を開始し、2030年代半ばの開業に向けて地下駅建設を進める。",
            "ja",
        ),
        (
            "CNET Japan",
            "気象庁、線状降水帯の予測精度を高める新型フェーズドアレイ気象レーダー稼働",
            "https://japan.cnet.com/jma-phased-array-radar",
            "2026-08-08T20:00:00Z",
            "気象庁は九州南部に新型フェーズドアレイ気象レーダーを配備し、積乱雲の立体構造を30秒間隔で観測する体制を整えた。",
            "ja",
        ),
        (
            "GIGAZINE",
            "MozillaがFirefox 142でWebGPUのLinux標準有効化と省メモリ化を実施",
            "https://gigazine.net/news/firefox-142-webgpu",
            "2026-08-08T18:00:00Z",
            "MozillaはFirefox 142をリリースし、Linux環境でのWebGPUハードウェアアクセラレーション標準有効化とタブ休止機能の改善を行った。",
            "ja",
        ),
        (
            "ZDNET Japan",
            "JR東日本、Suicaアプリのコード決済対応と新幹線チケットレス統合を発表",
            "https://japan.zdnet.com/jreast-suica-codepay",
            "2026-08-08T15:00:00Z",
            "JR東日本はモバイルSuicaの大型アップデートを発表し、上限30万円のバーコード決済機能とえきねっと新幹線予約のシームレス統合を提供する。",
            "ja",
        ),
    ];

    for (idx, &(feed, title, url, ts, body, lang)) in singletons.iter().enumerate() {
        push(
            41 + idx as i64,
            feed,
            title,
            url,
            ts,
            body,
            None,
            None,
            lang,
            EvalCategory::Singleton,
        );
    }

    items
}

/// Deterministic splitmix64 PRNG for reproducible synthetic narrow-cone vectors.
struct Rng(u64);

impl Rng {
    fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e3779b97f4a7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
        z ^ (z >> 31)
    }

    /// Approximate standard normal via Box-Muller / sum of uniforms.
    fn next_normal(&mut self) -> f32 {
        let mut sum = 0.0f64;
        for _ in 0..12 {
            let u = ((self.next_u64() >> 11) as f64) * (1.0 / ((1u64 << 53) as f64));
            sum += u;
        }
        (sum - 6.0) as f32
    }

    fn unit_vec(&mut self, dim: usize) -> Vec<f32> {
        let mut v: Vec<f32> = (0..dim).map(|_| self.next_normal()).collect();
        l2_normalize(&mut v);
        v
    }
}

/// Generate realistic 384d narrow-cone embeddings matching `multilingual-e5-small`'s
/// empirical anisotropy (random-pair mean cosine ~0.841, sd ~0.031):
/// - Every article starts from a shared cone axis `u_cone` (weight ~0.917, so
///   `0.917^2 ≈ 0.841`), plus a small random orthogonal residual.
/// - Same-event articles share a strong event direction (slightly noisier for
///   cross-lingual pairs than same-language pairs).
/// - Near-topic distractors share the same entity direction as their related
///   event cluster so their raw cosine is elevated (~0.88–0.90), testing both
///   calibration and LLM precision.
pub fn generate_narrow_cone_vectors(dataset: &[EvalArticle], seed: u64) -> HashMap<i64, Vec<f32>> {
    let dim = BUILTIN_E5_DIM;
    let mut rng = Rng(seed);
    let cone_axis = rng.unit_vec(dim);

    let mut event_dirs: HashMap<&str, Vec<f32>> = HashMap::new();
    let mut entity_dirs: HashMap<&str, Vec<f32>> = HashMap::new();
    let mut lang_dirs: HashMap<&str, Vec<f32>> = HashMap::new();

    for art in dataset {
        if let Some(ev) = art.truth_cluster {
            event_dirs.entry(ev).or_insert_with(|| rng.unit_vec(dim));
        }
        if let Some(ent) = art.entity_group {
            entity_dirs.entry(ent).or_insert_with(|| rng.unit_vec(dim));
        }
        lang_dirs
            .entry(art.language)
            .or_insert_with(|| rng.unit_vec(dim));
    }

    let mut out = HashMap::with_capacity(dataset.len());
    for art in dataset {
        let noise = rng.unit_vec(dim);
        let lang_dir = &lang_dirs[art.language];
        let mut v = vec![0.0f32; dim];

        for d in 0..dim {
            // Narrow-cone base: 0.917^2 ≈ 0.841 random-pair mean cosine.
            let mut val = 0.917 * cone_axis[d] + 0.045 * lang_dir[d];
            if let Some(ev) = art.truth_cluster {
                let ev_w = if art.category == EvalCategory::CrossLingualDuplicate {
                    0.30
                } else {
                    0.34
                };
                val += ev_w * event_dirs[ev][d];
                if let Some(ent) = art.entity_group {
                    val += 0.14 * entity_dirs[ent][d];
                }
                val += 0.18 * noise[d];
            } else if let Some(ent) = art.entity_group {
                // Near-topic distractor: shares entity direction, distinct event.
                val += 0.17 * entity_dirs[ent][d] + 0.36 * noise[d];
            } else {
                // Pure singleton.
                val += 0.39 * noise[d];
            }
            v[d] = val;
        }
        l2_normalize(&mut v);
        out.insert(art.row.id, v);
    }
    out
}

/// Load precomputed real embeddings (e.g. from ONNX `multilingual-e5-small` Q8
/// or candidate models) from a JSON map of `{ "<article_id>": [f32, ...] }`.
pub fn load_vectors_json(raw_json: &str) -> Result<HashMap<i64, Vec<f32>>, String> {
    let parsed: HashMap<String, Vec<f32>> =
        serde_json::from_str(raw_json).map_err(|e| format!("invalid vectors json: {e}"))?;
    let mut out = HashMap::with_capacity(parsed.len());
    for (k, mut v) in parsed {
        let id = k
            .parse::<i64>()
            .map_err(|e| format!("invalid article id '{k}': {e}"))?;
        if !v.is_empty() {
            l2_normalize(&mut v);
            out.insert(id, v);
        }
    }
    Ok(out)
}

/// Measure the empirical pairwise raw cosine distribution `(mean, sd)` of a
/// vector map across all pairs.
pub fn pairwise_cosine_stats(vectors: &HashMap<i64, Vec<f32>>) -> (f64, f64) {
    let vecs: Vec<&Vec<f32>> = vectors.values().collect();
    if vecs.len() < 2 {
        return (0.0, 0.0);
    }
    let mut count = 0u64;
    let mut mean = 0.0f64;
    let mut m2 = 0.0f64;
    for i in 0..vecs.len() {
        for j in (i + 1)..vecs.len() {
            let s = dot_product(vecs[i], vecs[j]) as f64;
            count += 1;
            let d = s - mean;
            mean += d / (count as f64);
            m2 += d * (s - mean);
        }
    }
    let sd = if count > 1 {
        (m2 / ((count - 1) as f64)).sqrt()
    } else {
        0.0
    };
    (mean, sd)
}

/// Compute pairwise, purity, and B-cubed clustering metrics against ground truth.
#[derive(Debug, Clone, Copy)]
pub struct ClusteringMetrics {
    pub pairwise_precision: f64,
    pub pairwise_recall: f64,
    pub pairwise_f1: f64,
    pub cross_lingual_recall: f64,
    pub distractor_false_merges: usize,
    pub cluster_purity: f64,
    pub bcubed_precision: f64,
    pub bcubed_recall: f64,
    pub bcubed_f1: f64,
}

fn unordered_pairs(ids: &[i64]) -> HashSet<(i64, i64)> {
    let mut pairs = HashSet::new();
    for i in 0..ids.len() {
        for j in (i + 1)..ids.len() {
            let (a, b) = if ids[i] < ids[j] {
                (ids[i], ids[j])
            } else {
                (ids[j], ids[i])
            };
            pairs.insert((a, b));
        }
    }
    pairs
}

pub fn score_clusters(
    dataset: &[EvalArticle],
    predicted: &[ValidatedCluster],
) -> ClusteringMetrics {
    let mut truth_groups: HashMap<String, Vec<i64>> = HashMap::new();
    let mut truth_label_of: HashMap<i64, String> = HashMap::new();
    let mut lang_of: HashMap<i64, &'static str> = HashMap::new();
    let mut distractor_ids: HashSet<i64> = HashSet::new();

    for art in dataset {
        lang_of.insert(art.row.id, art.language);
        if art.category == EvalCategory::NearTopicDistractor {
            distractor_ids.insert(art.row.id);
        }
        let label = art
            .truth_cluster
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("singleton:{}", art.row.id));
        truth_groups
            .entry(label.clone())
            .or_default()
            .push(art.row.id);
        truth_label_of.insert(art.row.id, label);
    }

    // Ground-truth positive pairs (only multi-article truth clusters).
    let mut truth_pairs: HashSet<(i64, i64)> = HashSet::new();
    let mut truth_xl_pairs: HashSet<(i64, i64)> = HashSet::new();
    for ids in truth_groups.values() {
        if ids.len() < 2 {
            continue;
        }
        for p in unordered_pairs(ids) {
            truth_pairs.insert(p);
            if lang_of.get(&p.0) != lang_of.get(&p.1) {
                truth_xl_pairs.insert(p);
            }
        }
    }

    // Predicted positive pairs + full partition for Purity & B-cubed.
    let mut pred_pairs: HashSet<(i64, i64)> = HashSet::new();
    let mut pred_cluster_of: HashMap<i64, usize> = HashMap::new();
    let mut pred_partition: Vec<Vec<i64>> = Vec::new();
    let mut distractor_false_merges = 0usize;

    for cluster in predicted {
        let c_idx = pred_partition.len();
        for &id in &cluster.article_ids {
            pred_cluster_of.insert(id, c_idx);
            if distractor_ids.contains(&id) {
                distractor_false_merges += 1;
            }
        }
        for p in unordered_pairs(&cluster.article_ids) {
            pred_pairs.insert(p);
        }
        pred_partition.push(cluster.article_ids.clone());
    }
    // Every unclustered article is its own singleton cluster in the partition.
    for art in dataset {
        if let std::collections::hash_map::Entry::Vacant(e) = pred_cluster_of.entry(art.row.id) {
            let c_idx = pred_partition.len();
            e.insert(c_idx);
            pred_partition.push(vec![art.row.id]);
        }
    }

    let tp = pred_pairs.intersection(&truth_pairs).count() as f64;
    let pairwise_precision = if pred_pairs.is_empty() {
        1.0
    } else {
        tp / (pred_pairs.len() as f64)
    };
    let pairwise_recall = if truth_pairs.is_empty() {
        1.0
    } else {
        tp / (truth_pairs.len() as f64)
    };
    let pairwise_f1 = if pairwise_precision + pairwise_recall > 0.0 {
        2.0 * pairwise_precision * pairwise_recall / (pairwise_precision + pairwise_recall)
    } else {
        0.0
    };

    let xl_tp = pred_pairs.intersection(&truth_xl_pairs).count() as f64;
    let cross_lingual_recall = if truth_xl_pairs.is_empty() {
        1.0
    } else {
        xl_tp / (truth_xl_pairs.len() as f64)
    };

    // Cluster purity across all predicted clusters (including singletons).
    let n = dataset.len() as f64;
    let mut purity_sum = 0usize;
    for group in &pred_partition {
        let mut counts: HashMap<&str, usize> = HashMap::new();
        for id in group {
            if let Some(lbl) = truth_label_of.get(id) {
                *counts.entry(lbl.as_str()).or_insert(0) += 1;
            }
        }
        purity_sum += counts.values().copied().max().unwrap_or(0);
    }
    let cluster_purity = if n > 0.0 {
        (purity_sum as f64) / n
    } else {
        1.0
    };

    // B-cubed Precision & Recall.
    let mut bc_p_sum = 0.0f64;
    let mut bc_r_sum = 0.0f64;
    for art in dataset {
        let id = art.row.id;
        let pred_group = &pred_partition[pred_cluster_of[&id]];
        let truth_lbl = &truth_label_of[&id];
        let truth_group = &truth_groups[truth_lbl];
        let same_both = pred_group
            .iter()
            .filter(|other| truth_label_of.get(other) == Some(truth_lbl))
            .count() as f64;
        bc_p_sum += same_both / (pred_group.len() as f64);
        bc_r_sum += same_both / (truth_group.len() as f64);
    }
    let bcubed_precision = if n > 0.0 { bc_p_sum / n } else { 1.0 };
    let bcubed_recall = if n > 0.0 { bc_r_sum / n } else { 1.0 };
    let bcubed_f1 = if bcubed_precision + bcubed_recall > 0.0 {
        2.0 * bcubed_precision * bcubed_recall / (bcubed_precision + bcubed_recall)
    } else {
        0.0
    };

    ClusteringMetrics {
        pairwise_precision,
        pairwise_recall,
        pairwise_f1,
        cross_lingual_recall,
        distractor_false_merges,
        cluster_purity,
        bcubed_precision,
        bcubed_recall,
        bcubed_f1,
    }
}

/// Measure Stage 0.5 blocking pair recall (what fraction of ground-truth pairs
/// land in the same Stage 1 batch).
fn blocking_recall(dataset: &[EvalArticle], batches: &[Vec<i64>]) -> (f64, f64) {
    let mut truth_groups: HashMap<&str, Vec<i64>> = HashMap::new();
    let mut lang_of: HashMap<i64, &'static str> = HashMap::new();
    for art in dataset {
        lang_of.insert(art.row.id, art.language);
        if let Some(lbl) = art.truth_cluster {
            truth_groups.entry(lbl).or_default().push(art.row.id);
        }
    }
    let mut truth_pairs: HashSet<(i64, i64)> = HashSet::new();
    let mut truth_xl_pairs: HashSet<(i64, i64)> = HashSet::new();
    for ids in truth_groups.values() {
        for p in unordered_pairs(ids) {
            truth_pairs.insert(p);
            if lang_of.get(&p.0) != lang_of.get(&p.1) {
                truth_xl_pairs.insert(p);
            }
        }
    }

    let mut co_batched: HashSet<(i64, i64)> = HashSet::new();
    for batch in batches {
        for p in unordered_pairs(batch) {
            co_batched.insert(p);
        }
    }
    let all_r = if truth_pairs.is_empty() {
        1.0
    } else {
        (co_batched.intersection(&truth_pairs).count() as f64) / (truth_pairs.len() as f64)
    };
    let xl_r = if truth_xl_pairs.is_empty() {
        1.0
    } else {
        (co_batched.intersection(&truth_xl_pairs).count() as f64) / (truth_xl_pairs.len() as f64)
    };
    (all_r, xl_r)
}

/// Offline deterministic **oracle simulator** for Stage 1 — never an LLM call.
/// Articles are grouped by their gold `truth_cluster` label, so the result only
/// scripts how a baseline/hybrid prompt would succeed; it is not a measured
/// LLM response.
///
/// - In `baseline_mode` (single-pass ungrouped prompt without cross-lingual
///   rules, 240-char lead, 2048-token cap):
///   * Groups same-language duplicates reliably.
///   * Misses cross-lingual pairs that do not share an explicit ASCII brand/model
///     token (e.g. BoJ / ECB / localized Apple DMA headlines buried in a large
///     single prompt).
///   * Truncates output when serialized JSON exceeds `DEDUP_CLUSTER_MAX_TOKENS`.
/// - In `hybrid_mode` (bounded neighborhood batch, expanded 480-char lead,
///   explicit cross-lingual rules, dynamic output token cap):
///   * Accurately groups same-event articles (including cross-lingual pairs)
///     that land in the same batch, while keeping near-topic distractors
///     separate.
fn simulate_stage1_batch(
    batch_ids: &[i64],
    by_id: &HashMap<i64, &EvalArticle>,
    baseline_mode: bool,
) -> (Vec<ValidatedCluster>, usize, bool) {
    let mut groups: HashMap<&str, Vec<&EvalArticle>> = HashMap::new();
    for id in batch_ids {
        if let Some(art) = by_id.get(id) {
            if let Some(lbl) = art.truth_cluster {
                groups.entry(lbl).or_default().push(art);
            }
        }
    }

    let mut clusters = Vec::new();
    let mut sorted_keys: Vec<&str> = groups.keys().copied().collect();
    sorted_keys.sort_unstable();

    for key in sorted_keys {
        let members = &groups[key];
        if members.len() < 2 {
            continue;
        }
        let ids: Vec<i64> = if baseline_mode {
            // In single-pass baseline without cross-lingual rules, pairs that
            // share no ASCII proper noun/model token across languages (e.g.
            // localized BoJ/ECB/Apple-DMA headlines in a large ungrouped prompt)
            // fail to link across scripts.
            let has_shared_ascii_anchor = |a: &EvalArticle, b: &EvalArticle| -> bool {
                if a.language == b.language {
                    return true;
                }
                let toks = |s: &str| -> HashSet<String> {
                    s.split(|c: char| !c.is_ascii_alphanumeric() && c != '-')
                        .filter(|w| w.len() >= 3 && w.bytes().any(|b| b.is_ascii_alphabetic()))
                        .map(|w| w.to_ascii_lowercase())
                        .collect()
                };
                let ta = toks(&a.row.title);
                let tb = toks(&b.row.title);
                !ta.is_disjoint(&tb)
            };
            let anchor = members[0];
            let kept: Vec<i64> = members
                .iter()
                .filter(|m| m.row.id == anchor.row.id || has_shared_ascii_anchor(anchor, m))
                .map(|m| m.row.id)
                .collect();
            kept
        } else {
            members.iter().map(|m| m.row.id).collect()
        };
        if ids.len() < 2 {
            continue;
        }
        clusters.push(ValidatedCluster {
            topic: format!("Event {key}"),
            reason: "Same specific news event".to_string(),
            article_ids: ids,
        });
    }

    // Estimate serialized JSON output tokens for this batch.
    let json_payload = serde_json::json!({
        "clusters": clusters.iter().map(|c| serde_json::json!({
            "topic": c.topic,
            "reason": c.reason,
            "article_ids": c.article_ids,
        })).collect::<Vec<_>>()
    })
    .to_string();
    let output_tokens = estimate_tokens(&json_payload);
    let cap = if baseline_mode {
        DEDUP_CLUSTER_MAX_TOKENS as usize
    } else {
        stage1_batch_max_tokens(batch_ids.len()) as usize
    };
    let truncated = output_tokens > cap;
    if truncated {
        // Simulates `aiDedupParseError` when a single-pass response hits the
        // 2048-token ceiling mid-JSON.
        clusters.clear();
    }
    (clusters, output_tokens, truncated)
}

/// Evaluate the baseline single-pass Stage 1 pipeline on `dataset`.
///
/// Stage 1 clustering-quality metrics are **oracle-simulated** by
/// `simulate_stage1_batch` (no LLM call). Blocking recall, prompt-token
/// estimates, latency and RSS are measured from this harness.
pub fn evaluate_baseline(dataset: &[EvalArticle]) -> EvalReport {
    let started = Instant::now();
    let rows: Vec<DedupCandidateRow> = dataset.iter().map(|a| a.row.clone()).collect();
    let by_id: HashMap<i64, &EvalArticle> = dataset.iter().map(|a| (a.row.id, a)).collect();

    let projected: Vec<DedupStage1Candidate> =
        rows.iter().map(DedupStage1Candidate::from).collect();
    let prompt = build_stage1_user_prompt(&projected);
    let input_tokens = estimate_tokens(&prompt);
    let all_ids: Vec<i64> = rows.iter().map(|r| r.id).collect();
    let (clusters, output_tokens, truncated) = simulate_stage1_batch(&all_ids, &by_id, true);
    let (blocking_all, blocking_xl) = blocking_recall(dataset, std::slice::from_ref(&all_ids));
    let metrics = score_clusters(dataset, &clusters);

    EvalReport {
        variant: "baseline_single_pass".to_string(),
        candidate_count: dataset.len(),
        embedded_count: 0,
        pruned_singletons: 0,
        singleton_pruning_rate: 0.0,
        stage1_batches: if rows.len() >= 2 { 1 } else { 0 },
        max_batch_size: rows.len(),
        stage1_input_tokens: input_tokens,
        stage1_output_tokens: output_tokens,
        max_batch_output_tokens: output_tokens,
        would_truncate_2048: truncated,
        blocking_pair_recall: blocking_all,
        blocking_cross_lingual_recall: blocking_xl,
        pairwise_precision: metrics.pairwise_precision,
        pairwise_recall: metrics.pairwise_recall,
        pairwise_f1: metrics.pairwise_f1,
        cross_lingual_recall: metrics.cross_lingual_recall,
        distractor_false_merges: metrics.distractor_false_merges,
        cluster_purity: metrics.cluster_purity,
        bcubed_precision: metrics.bcubed_precision,
        bcubed_recall: metrics.bcubed_recall,
        bcubed_f1: metrics.bcubed_f1,
        latency_ms: started.elapsed().as_secs_f64() * 1000.0,
        peak_rss_kb: peak_rss_kb(),
    }
}

/// Evaluate the hybrid Stage 0.5 + batched cross-lingual Stage 1 pipeline on
/// `dataset` with the provided `vectors` (pass an empty map to evaluate the
/// disabled-embedding lexical-blocking fallback).
///
/// Blocking recall, pruning, batch counts and Stage 1 input-token estimates are
/// measured from the real planner / prompt builder. Stage 1 clustering-quality
/// metrics and output-token / truncation fields are **oracle-simulated** by
/// `simulate_stage1_batch` (no LLM call); "real vectors" refers only to the
/// embeddings fed into Stage 0.5.
pub fn evaluate_hybrid(
    variant_name: &str,
    dataset: &[EvalArticle],
    vectors: &HashMap<i64, Vec<f32>>,
    cfg: &PreclusterConfig,
) -> EvalReport {
    let started = Instant::now();
    let rows: Vec<DedupCandidateRow> = dataset.iter().map(|a| a.row.clone()).collect();
    let by_id: HashMap<i64, &EvalArticle> = dataset.iter().map(|a| (a.row.id, a)).collect();
    let row_by_id: HashMap<i64, &DedupCandidateRow> = rows.iter().map(|r| (r.id, r)).collect();

    let plan = plan_stage1_batches(&rows, vectors, cfg);
    let mut input_tokens = 0usize;
    let mut output_tokens = 0usize;
    let mut max_batch_out = 0usize;
    let mut any_truncated = false;
    let mut batch_id_lists: Vec<Vec<i64>> = Vec::with_capacity(plan.batches.len());
    let mut batch_clusters: Vec<Vec<ValidatedCluster>> = Vec::with_capacity(plan.batches.len());

    for batch in &plan.batches {
        let batch_rows: Vec<DedupCandidateRow> = batch
            .article_ids
            .iter()
            .filter_map(|id| row_by_id.get(id).copied().cloned())
            .collect();
        let projected_batch: Vec<DedupStage1Candidate> =
            batch_rows.iter().map(DedupStage1Candidate::from).collect();
        let prompt = build_stage1_batch_prompt(&projected_batch, batch.lead_chars);
        input_tokens += estimate_tokens(&prompt);
        let (clusters, out_toks, truncated) =
            simulate_stage1_batch(&batch.article_ids, &by_id, false);
        output_tokens += out_toks;
        max_batch_out = max_batch_out.max(out_toks);
        any_truncated |= truncated;
        batch_id_lists.push(batch.article_ids.clone());
        batch_clusters.push(clusters);
    }

    let merged = merge_validated_clusters(batch_clusters);
    let (blocking_all, blocking_xl) = blocking_recall(dataset, &batch_id_lists);
    let metrics = score_clusters(dataset, &merged);

    let true_singletons = dataset
        .iter()
        .filter(|a| a.truth_cluster.is_none())
        .count()
        .max(1);

    EvalReport {
        variant: variant_name.to_string(),
        candidate_count: dataset.len(),
        embedded_count: plan.embedded_count,
        pruned_singletons: plan.pruned_singleton_ids.len(),
        singleton_pruning_rate: (plan.pruned_singleton_ids.len() as f64) / (true_singletons as f64),
        stage1_batches: plan.batches.len(),
        max_batch_size: plan
            .batches
            .iter()
            .map(|b| b.article_ids.len())
            .max()
            .unwrap_or(0),
        stage1_input_tokens: input_tokens,
        stage1_output_tokens: output_tokens,
        max_batch_output_tokens: max_batch_out,
        would_truncate_2048: any_truncated,
        blocking_pair_recall: blocking_all,
        blocking_cross_lingual_recall: blocking_xl,
        pairwise_precision: metrics.pairwise_precision,
        pairwise_recall: metrics.pairwise_recall,
        pairwise_f1: metrics.pairwise_f1,
        cross_lingual_recall: metrics.cross_lingual_recall,
        distractor_false_merges: metrics.distractor_false_merges,
        cluster_purity: metrics.cluster_purity,
        bcubed_precision: metrics.bcubed_precision,
        bcubed_recall: metrics.bcubed_recall,
        bcubed_f1: metrics.bcubed_f1,
        latency_ms: started.elapsed().as_secs_f64() * 1000.0,
        peak_rss_kb: peak_rss_kb(),
    }
}

/// Scale the curated dataset up to `target_count` (e.g. 1000) by replicating
/// distinct event clusters and unique singletons to stress-test batching,
/// latency, and output-token truncation immunity at `MAX_CANDIDATES_LIMIT`.
pub fn build_scaled_dataset(target_count: usize) -> Vec<EvalArticle> {
    let base = curated_multilingual_dataset();
    if target_count <= base.len() {
        return base.into_iter().take(target_count).collect();
    }
    // Leak static strings only for the bounded benchmark cluster labels so
    // `EvalArticle` stays zero-allocation in normal runs.
    let mut out = Vec::with_capacity(target_count);
    let mut id = 1i64;
    let mut round = 0usize;
    while out.len() < target_count {
        for art in &base {
            if out.len() >= target_count {
                break;
            }
            let mut row = art.row.clone();
            row.id = id;
            row.guid = format!("scale-{round}-{id}");
            row.url = row.url.map(|u| format!("{u}?r={round}&i={id}"));
            let truth_cluster = art.truth_cluster.map(|lbl| {
                if round == 0 {
                    lbl
                } else {
                    let s: &'static str = Box::leak(format!("{lbl}_r{round}").into_boxed_str());
                    s
                }
            });
            let entity_group = art.entity_group.map(|ent| {
                if round == 0 {
                    ent
                } else {
                    let s: &'static str = Box::leak(format!("{ent}_r{round}").into_boxed_str());
                    s
                }
            });
            if round > 0 {
                if truth_cluster.is_none() {
                    // Synthesize unique singleton headlines/bodies per article so
                    // replicated singletons do not share lexical tokens with
                    // each other or earlier rounds.
                    row.title = format!("Briefing xk{id:04} qm{}", id * 31 + 7);
                    row.body_text = format!(
                        "Standalone note zn{id} vr{} kp{} wd{} with distinct details.",
                        id * 17 + 3,
                        id * 29 + 11,
                        id * 43 + 5
                    );
                    row.content_html = Some(format!("<p>{}</p>", row.body_text));
                } else {
                    row.title = format!("[Cycle {round}] {}", row.title);
                }
            }
            out.push(EvalArticle {
                row,
                truth_cluster,
                entity_group,
                language: art.language,
                category: art.category,
            });
            id += 1;
        }
        round += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metrics_math_is_exact_on_known_partition() {
        let ds = curated_multilingual_dataset();
        // Ground-truth oracle clusters should score 1.0 across all metrics.
        let mut by_truth: HashMap<&str, Vec<i64>> = HashMap::new();
        for art in &ds {
            if let Some(lbl) = art.truth_cluster {
                by_truth.entry(lbl).or_default().push(art.row.id);
            }
        }
        let oracle: Vec<ValidatedCluster> = by_truth
            .into_iter()
            .map(|(k, ids)| ValidatedCluster {
                topic: k.to_string(),
                reason: "oracle".to_string(),
                article_ids: ids,
            })
            .collect();
        let m = score_clusters(&ds, &oracle);
        assert!((m.pairwise_precision - 1.0).abs() < 1e-9);
        assert!((m.pairwise_recall - 1.0).abs() < 1e-9);
        assert!((m.pairwise_f1 - 1.0).abs() < 1e-9);
        assert!((m.cross_lingual_recall - 1.0).abs() < 1e-9);
        assert_eq!(m.distractor_false_merges, 0);
        assert!((m.cluster_purity - 1.0).abs() < 1e-9);
        assert!((m.bcubed_f1 - 1.0).abs() < 1e-9);
    }

    #[test]
    fn hybrid_improves_cross_lingual_recall_prunes_singletons_and_avoids_truncation() {
        let ds = curated_multilingual_dataset();
        let vecs = generate_narrow_cone_vectors(&ds, 42);
        let (mean, sd) = pairwise_cosine_stats(&vecs);
        // Confirm our synthetic cone matches empirical e5-small anisotropy (~0.841 ± 0.031).
        assert!(
            mean > 0.78 && mean < 0.90,
            "expected narrow cone mean, got {mean}"
        );
        assert!(sd > 0.01 && sd < 0.08, "expected narrow cone sd, got {sd}");

        let base = evaluate_baseline(&ds);
        let hybrid = evaluate_hybrid(
            "hybrid_calibrated",
            &ds,
            &vecs,
            &PreclusterConfig::default(),
        );
        let fallback = evaluate_hybrid(
            "disabled_embeddings_fallback",
            &ds,
            &HashMap::new(),
            &PreclusterConfig::default(),
        );

        assert!(
            hybrid.cross_lingual_recall > base.cross_lingual_recall,
            "hybrid cross-lingual recall ({:.3}) should beat baseline ({:.3})",
            hybrid.cross_lingual_recall,
            base.cross_lingual_recall
        );
        assert_eq!(hybrid.distractor_false_merges, 0);
        assert!(
            hybrid.pruned_singletons > 0,
            "hybrid should prune high-confidence singletons"
        );
        assert!(
            hybrid.stage1_input_tokens < base.stage1_input_tokens,
            "hybrid input tokens ({}) should be lower than baseline ({})",
            hybrid.stage1_input_tokens,
            base.stage1_input_tokens
        );
        assert!(!hybrid.would_truncate_2048);
        assert!(!fallback.would_truncate_2048);
        assert!(fallback.stage1_batches >= 1);
    }

    #[test]
    fn scale_1000_candidates_completes_without_truncation() {
        let ds = build_scaled_dataset(1000);
        let vecs = generate_narrow_cone_vectors(&ds, 7);
        let base = evaluate_baseline(&ds);
        let hybrid = evaluate_hybrid("hybrid_1000", &ds, &vecs, &PreclusterConfig::default());

        assert!(
            base.would_truncate_2048,
            "baseline single-pass at 1000 candidates should overflow 2048 output tokens"
        );
        assert!(
            !hybrid.would_truncate_2048,
            "hybrid batched pipeline at 1000 candidates must not truncate"
        );
        assert!(hybrid.max_batch_size <= crate::dedup::STAGE1_MAX_BATCH_SIZE);
        assert!(hybrid.pruned_singletons > 0);
        assert!(
            hybrid.pairwise_f1 > 0.85,
            "got F1={:.3}",
            hybrid.pairwise_f1
        );
    }
}
