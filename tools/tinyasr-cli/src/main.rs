//! Standalone GPL-3.0-or-later CLI sidecar wrapping `dkaraush/tinyasr`.
//!
//! Reads a 16 kHz mono 16-bit PCM WAV file, optionally segments speech with
//! `silero_vad.onnx`, detects language via `tinylid.bin` when `--lang auto` is
//! requested, runs the matching `.tzf` TinyASR acoustic model, and emits
//! structured JSON `{ "language": "...", "words": [{ "text", "start", "end", "join" }] }`
//! to stdout.

use anyhow::{anyhow, bail, Context, Result};
use serde::Serialize;
use std::env;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

const TARGET_SAMPLE_RATE: u32 = 16_000;

#[derive(Debug)]
struct CliArgs {
    input: PathBuf,
    models_dir: PathBuf,
    lang: String,
    threads: usize,
}

#[derive(Debug, Serialize)]
struct OutputWord {
    text: String,
    start: f64,
    end: f64,
    join: bool,
}

#[derive(Debug, Serialize)]
struct OutputPayload {
    language: String,
    words: Vec<OutputWord>,
}

fn parse_args() -> Result<CliArgs> {
    let mut args = env::args().skip(1);
    let mut input: Option<PathBuf> = None;
    let mut models_dir: Option<PathBuf> = None;
    let mut lang = "auto".to_string();
    let mut threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);

    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--input" | "-i" => {
                let val = args.next().ok_or_else(|| anyhow!("missing value for {arg}"))?;
                input = Some(PathBuf::from(val));
            }
            "--models-dir" | "-m" => {
                let val = args.next().ok_or_else(|| anyhow!("missing value for {arg}"))?;
                models_dir = Some(PathBuf::from(val));
            }
            "--lang" | "-l" => {
                let val = args.next().ok_or_else(|| anyhow!("missing value for {arg}"))?;
                lang = val.trim().to_ascii_lowercase();
            }
            "--threads" | "-t" => {
                let val = args.next().ok_or_else(|| anyhow!("missing value for {arg}"))?;
                threads = val
                    .parse::<usize>()
                    .with_context(|| format!("invalid --threads value: {val}"))?
                    .max(1);
            }
            "--version" | "-V" => {
                println!("tinyasr-cli {}", env!("CARGO_PKG_VERSION"));
                std::process::exit(0);
            }
            "--help" | "-h" => {
                println!(
                    "Usage: tinyasr-cli --input <16kHz-mono.wav> --models-dir <dir> [--lang <auto|zh|en|ja|ko|fr|de|es|...>] [--threads <N>]"
                );
                std::process::exit(0);
            }
            other => bail!("unknown argument: {other}"),
        }
    }

    let input = input.ok_or_else(|| anyhow!("missing required --input <wav>"))?;
    let models_dir = models_dir.ok_or_else(|| anyhow!("missing required --models-dir <dir>"))?;
    if lang.is_empty() {
        lang = "auto".to_string();
    }

    Ok(CliArgs {
        input,
        models_dir,
        lang,
        threads,
    })
}

/// Read a 16 kHz mono 16-bit PCM WAV file into normalized `f32` samples in `[-1.0, 1.0]`.
fn read_wav_16k_mono(path: &Path) -> Result<Vec<f32>> {
    let mut file = fs::File::open(path).with_context(|| format!("open WAV {}", path.display()))?;
    let mut buf = Vec::new();
    file.read_to_end(&mut buf)
        .with_context(|| format!("read WAV {}", path.display()))?;

    if buf.len() < 44 || &buf[0..4] != b"RIFF" || &buf[8..12] != b"WAVE" {
        bail!("input is not a valid RIFF/WAVE file");
    }

    let mut pos = 12usize;
    let mut channels = 0u16;
    let mut sample_rate = 0u32;
    let mut bits_per_sample = 0u16;
    let mut data_slice: Option<&[u8]> = None;

    while pos + 8 <= buf.len() {
        let id = &buf[pos..pos + 4];
        let size = u32::from_le_bytes([buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]])
            as usize;
        pos += 8;
        if pos + size > buf.len() {
            break;
        }
        if id == b"fmt " && size >= 16 {
            let audio_format = u16::from_le_bytes([buf[pos], buf[pos + 1]]);
            if audio_format != 1 {
                bail!("unsupported WAV audio format {audio_format} (expected PCM = 1)");
            }
            channels = u16::from_le_bytes([buf[pos + 2], buf[pos + 3]]);
            sample_rate = u32::from_le_bytes([buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]]);
            bits_per_sample = u16::from_le_bytes([buf[pos + 14], buf[pos + 15]]);
        } else if id == b"data" {
            data_slice = Some(&buf[pos..pos + size]);
            break;
        }
        pos += size + (size % 2);
    }

    if channels != 1 || sample_rate != TARGET_SAMPLE_RATE || bits_per_sample != 16 {
        bail!(
            "expected 16 kHz mono 16-bit PCM WAV, got {} Hz / {} ch / {}-bit",
            sample_rate,
            channels,
            bits_per_sample
        );
    }

    let data = data_slice.ok_or_else(|| anyhow!("WAV file missing data chunk"))?;
    let mut samples = Vec::with_capacity(data.len() / 2);
    for chunk in data.chunks_exact(2) {
        let s = i16::from_le_bytes([chunk[0], chunk[1]]);
        samples.push(f32::from(s) / 32768.0);
    }
    Ok(samples)
}

/// Map a language code (e.g. `en`, `zh`, `ja`) to the matching `.tzf` model file in `models_dir`.
fn resolve_model_for_language(models_dir: &Path, lang: &str) -> Result<PathBuf> {
    let normalized = lang
        .split(['-', '_'])
        .next()
        .unwrap_or(lang)
        .to_ascii_lowercase();

    let candidates: &[&str] = match normalized.as_str() {
        "zh" => &["zh.tzf"],
        "en" | "es" | "it" | "pt" => &["en-es-it-pt.tzf", "en.tzf"],
        "ja" => &["ja.tzf"],
        "ko" => &["ko.tzf"],
        "fr" | "de" => &["fr-de.tzf"],
        "ru" | "be" | "uk" | "bg" | "mk" | "sr" => &["ru-be-uk-bg-mk-sr.tzf"],
        _ => &[],
    };

    for file in candidates {
        let p = models_dir.join(file);
        if p.is_file() {
            return Ok(p);
        }
    }

    let direct = models_dir.join(format!("{normalized}.tzf"));
    if direct.is_file() {
        return Ok(direct);
    }

    // Fallback: scan models_dir for any `.tzf` whose stem contains the language token.
    if let Ok(entries) = fs::read_dir(models_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.extension().is_some_and(|e| e == "tzf") {
                if let Some(stem) = p.file_stem().and_then(|s| s.to_str()) {
                    if stem.split('-').any(|tok| tok.eq_ignore_ascii_case(&normalized)) {
                        return Ok(p);
                    }
                }
            }
        }
    }

    bail!(
        "no TinyASR .tzf model found for language '{}' in {}",
        normalized,
        models_dir.display()
    )
}

fn find_first_installed_tzf(models_dir: &Path) -> Option<(String, PathBuf)> {
    let entries = fs::read_dir(models_dir).ok()?;
    let mut found: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_file() && p.extension().is_some_and(|e| e == "tzf"))
        .collect();
    found.sort();
    let first = found.into_iter().next()?;
    let lang = first
        .file_stem()
        .and_then(|s| s.to_str())
        .and_then(|s| s.split('-').next())
        .unwrap_or("en")
        .to_string();
    Some((lang, first))
}

fn main() -> Result<()> {
    let args = parse_args()?;
    eprintln!("progress=5%");
    let samples = read_wav_16k_mono(&args.input)?;
    if samples.is_empty() {
        let payload = OutputPayload {
            language: args.lang,
            words: Vec::new(),
        };
        println!("{}", serde_json::to_string(&payload)?);
        return Ok(());
    }

    let vad_path = args.models_dir.join("silero_vad.onnx");
    let lid_path = args.models_dir.join("tinylid.bin");

    // Determine target language (auto via tinylid.bin if available, otherwise first installed pack).
    let (detected_lang, model_path) = if args.lang == "auto" {
        if lid_path.is_file() {
            let mut lid = tinyasr::LanguageDetector::from_file(&lid_path)
                .with_context(|| format!("load tinylid from {}", lid_path.display()))?;
            let detected = lid
                .detect(&samples)
                .context("detect language with tinylid")?;
            let model = resolve_model_for_language(&args.models_dir, &detected)?;
            (detected, model)
        } else if let Some((fallback_lang, fallback_model)) =
            find_first_installed_tzf(&args.models_dir)
        {
            (fallback_lang, fallback_model)
        } else {
            bail!(
                "no TinyASR .tzf language pack installed in {}",
                args.models_dir.display()
            );
        }
    } else {
        let model = resolve_model_for_language(&args.models_dir, &args.lang)?;
        (args.lang.clone(), model)
    };

    eprintln!("progress=20%");

    let mut recognizer = tinyasr::Recognizer::from_file(&model_path, args.threads)
        .with_context(|| format!("load TinyASR model {}", model_path.display()))?;

    // Optional VAD segmentation when silero_vad.onnx is present.
    let segments: Vec<(usize, usize)> = if vad_path.is_file() {
        let mut vad = tinyasr::Vad::from_file(&vad_path)
            .with_context(|| format!("load Silero VAD {}", vad_path.display()))?;
        let spans = vad.detect_speech(&samples).context("run Silero VAD")?;
        if spans.is_empty() {
            vec![(0, samples.len())]
        } else {
            spans
        }
    } else {
        vec![(0, samples.len())]
    };

    let total_segments = segments.len().max(1);
    let mut words = Vec::new();
    for (idx, (start_idx, end_idx)) in segments.into_iter().enumerate() {
        let end = end_idx.min(samples.len());
        if start_idx >= end {
            continue;
        }
        let offset_sec = start_idx as f64 / f64::from(TARGET_SAMPLE_RATE);
        let seg_words = recognizer
            .transcribe(&samples[start_idx..end])
            .context("transcribe audio segment")?;
        for w in seg_words {
            words.push(OutputWord {
                text: w.text,
                start: offset_sec + w.start,
                end: offset_sec + w.end,
                join: w.join,
            });
        }
        let pct = 20 + ((idx + 1) * 75) / total_segments;
        eprintln!("progress={}%", pct.min(95));
    }

    eprintln!("progress=100%");
    let payload = OutputPayload {
        language: detected_lang,
        words,
    };
    println!("{}", serde_json::to_string(&payload)?);
    Ok(())
}
