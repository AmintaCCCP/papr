//! Standalone GPL-3.0-or-later CLI sidecar wrapping `dkaraush/tinyasr`.
//!
//! Reads a 16 kHz mono 16-bit PCM WAV file, segments speech with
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
                let val = args
                    .next()
                    .ok_or_else(|| anyhow!("missing value for {arg}"))?;
                input = Some(PathBuf::from(val));
            }
            "--models-dir" | "-m" => {
                let val = args
                    .next()
                    .ok_or_else(|| anyhow!("missing value for {arg}"))?;
                models_dir = Some(PathBuf::from(val));
            }
            "--lang" | "-l" => {
                let val = args
                    .next()
                    .ok_or_else(|| anyhow!("missing value for {arg}"))?;
                lang = val.trim().to_ascii_lowercase();
            }
            "--threads" | "-t" => {
                let val = args
                    .next()
                    .ok_or_else(|| anyhow!("missing value for {arg}"))?;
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
        let size =
            u32::from_le_bytes([buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]]) as usize;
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
            sample_rate =
                u32::from_le_bytes([buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]]);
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
    for chunk in data.as_chunks::<2>().0 {
        let s = i16::from_le_bytes(*chunk);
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
                    if stem
                        .split('-')
                        .any(|tok| tok.eq_ignore_ascii_case(&normalized))
                    {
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

fn collect_installed_languages(models_dir: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(models_dir) else {
        return Vec::new();
    };
    let mut langs = Vec::new();
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_file() && p.extension().is_some_and(|e| e == "tzf") {
            if let Some(stem) = p.file_stem().and_then(|s| s.to_str()) {
                for tok in stem.split('-') {
                    let code = tok.trim().to_ascii_lowercase();
                    if !code.is_empty() && !langs.contains(&code) {
                        langs.push(code);
                    }
                }
            }
        }
    }
    langs.sort();
    langs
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
    if !vad_path.is_file() {
        bail!(
            "missing required Silero VAD model '{}' in {}; please download the 'vad' pack first",
            vad_path.display(),
            args.models_dir.display()
        );
    }
    let lid_path = args.models_dir.join("tinylid.bin");

    // Determine target language (auto via tinylid.bin if available, otherwise first installed pack).
    let (detected_lang, model_path) = if args.lang == "auto" {
        let candidate_langs = collect_installed_languages(&args.models_dir);
        if candidate_langs.is_empty() {
            bail!(
                "no TinyASR .tzf language pack installed in {}",
                args.models_dir.display()
            );
        }

        let detected: Option<(String, f32)> = if lid_path.is_file() {
            let lid_bytes = fs::read(&lid_path)
                .with_context(|| format!("read tinylid from {}", lid_path.display()))?;
            let vad_bytes = fs::read(&vad_path)
                .with_context(|| format!("read Silero VAD from {}", vad_path.display()))?;
            let mut lid = tinyasr::lid::Model::from_bytes(&lid_bytes)
                .map_err(|e| anyhow!("load tinylid from {}: {e}", lid_path.display()))?;
            lid.set_vad(&vad_bytes).map_err(|e| {
                anyhow!(
                    "configure Silero VAD on tinylid from {}: {e}",
                    vad_path.display()
                )
            })?;
            let candidate_lang_refs: Vec<&str> =
                candidate_langs.iter().map(String::as_str).collect();
            lid.detect(&samples, &candidate_lang_refs)
        } else {
            None
        };

        if let Some((lang, _score)) = detected {
            match resolve_model_for_language(&args.models_dir, &lang) {
                Ok(model) => (lang, model),
                Err(_) => find_first_installed_tzf(&args.models_dir).ok_or_else(|| {
                    anyhow!(
                        "no TinyASR .tzf language pack installed in {}",
                        args.models_dir.display()
                    )
                })?,
            }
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

    let mut models = tinyasr::Models::load_file(&model_path, &vad_path).map_err(|e| {
        anyhow!(
            "load TinyASR model {} with VAD {}: {e}",
            model_path.display(),
            vad_path.display()
        )
    })?;
    models.set_threads(args.threads);

    let target_lang = if models
        .langs()
        .iter()
        .any(|l| l.eq_ignore_ascii_case(&detected_lang))
    {
        detected_lang.as_str()
    } else {
        models.langs().first().copied().unwrap_or("en")
    };
    let output_lang = target_lang.to_string();

    let mut tr = tinyasr::Transcription::new(&models, target_lang, 0)
        .map_err(|e| anyhow!("start TinyASR transcription for language '{target_lang}': {e}"))?;

    let chunk_len = TARGET_SAMPLE_RATE as usize * 30;
    let total_chunks = samples.len().div_ceil(chunk_len).max(1);
    let mut words = Vec::new();
    for (idx, chunk) in samples.chunks(chunk_len).enumerate() {
        tr.push(chunk);
        for word_chunk in tr.by_ref() {
            for w in word_chunk {
                words.push(OutputWord {
                    text: w.text,
                    start: f64::from(w.start),
                    end: f64::from(w.end),
                    join: w.join,
                });
            }
        }
        let pct = 20 + ((idx + 1) * 75) / total_chunks;
        eprintln!("progress={}%", pct.min(95));
    }
    tr.finish();
    for word_chunk in tr {
        for w in word_chunk {
            words.push(OutputWord {
                text: w.text,
                start: f64::from(w.start),
                end: f64::from(w.end),
                join: w.join,
            });
        }
    }

    eprintln!("progress=100%");
    let payload = OutputPayload {
        language: output_lang,
        words,
    };
    println!("{}", serde_json::to_string(&payload)?);
    Ok(())
}
