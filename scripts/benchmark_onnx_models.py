#!/usr/bin/env python3
"""
Reproducible ONNX multilingual embedding model benchmark for Papr Stage 0.5 dedup.

Downloads quantized ONNX models into a temporary cache directory (never inside
the git repository), encodes `crates/papr-core/fixtures/dedup_eval_dataset.json`
in isolated subprocesses to measure per-model peak RSS and latency, exports
L2-normalized vectors, and runs `papr-core`'s Rust `dedup_benchmark` harness on
the exported vectors.

Usage:
    /tmp/papr-bench-venv/bin/python3 scripts/benchmark_onnx_models.py
"""

from __future__ import annotations

import argparse
import json
import math
import os
import resource
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
DATASET_PATH = REPO_ROOT / "crates" / "papr-core" / "fixtures" / "dedup_eval_dataset.json"

MODELS: list[dict[str, Any]] = [
    {
        "slug": "e5-small-q8",
        "label": "multilingual-e5-small (Q8, current)",
        "repo": "Xenova/multilingual-e5-small",
        "model_file": "onnx/model_quantized.onnx",
        "tokenizer_file": "tokenizer.json",
        "prefix": "passage: ",
        "pooling": "mean",
        "max_length": 256,
    },
    {
        "slug": "paraphrase-minilm-l12-q8",
        "label": "paraphrase-multilingual-MiniLM-L12-v2 (Q8)",
        "repo": "Xenova/paraphrase-multilingual-MiniLM-L12-v2",
        "model_file": "onnx/model_quantized.onnx",
        "tokenizer_file": "tokenizer.json",
        "prefix": "",
        "pooling": "mean",
        "max_length": 256,
    },
    {
        "slug": "paraphrase-mpnet-base-q8",
        "label": "paraphrase-multilingual-mpnet-base-v2 (Q8)",
        "repo": "Xenova/paraphrase-multilingual-mpnet-base-v2",
        "model_file": "onnx/model_quantized.onnx",
        "tokenizer_file": "tokenizer.json",
        "prefix": "",
        "pooling": "mean",
        "max_length": 256,
    },
    {
        "slug": "e5-base-q8",
        "label": "multilingual-e5-base (Q8)",
        "repo": "Xenova/multilingual-e5-base",
        "model_file": "onnx/model_quantized.onnx",
        "tokenizer_file": "tokenizer.json",
        "prefix": "passage: ",
        "pooling": "mean",
        "max_length": 256,
    },
]


def download_file(url: str, dest: Path) -> int:
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists() and dest.stat().st_size > 0:
        return dest.stat().st_size
    tmp = dest.with_suffix(dest.suffix + ".part")
    req = urllib.request.Request(url, headers={"User-Agent": "papr-dedup-bench/1.0"})
    with urllib.request.urlopen(req, timeout=180) as resp, open(tmp, "wb") as out:
        while True:
            chunk = resp.read(1024 * 256)
            if not chunk:
                break
            out.write(chunk)
    tmp.replace(dest)
    return dest.stat().st_size


def peak_rss_mb() -> float:
    # Linux /proc/self/status VmHWM is in kB; fallback to ru_maxrss (kB on Linux).
    try:
        with open("/proc/self/status", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("VmHWM:"):
                    kb = int(line.split()[1])
                    return kb / 1024.0
    except OSError:
        pass
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return rss / 1024.0


def build_passage(article: dict[str, Any], prefix: str) -> str:
    title = (article.get("title") or "").strip()
    feed = (article.get("feed_title") or "").strip()
    body = (article.get("body_text") or "").strip()[:512]
    text = f"{title}\n{feed}\n{body}".strip()
    return f"{prefix}{text}" if prefix else text


def run_worker(model_spec: dict[str, Any], model_dir: Path, vectors_out: Path) -> None:
    """Run inside an isolated subprocess so peak RSS is measured cleanly."""
    import numpy as np
    import onnxruntime as ort
    from tokenizers import Tokenizer

    with open(DATASET_PATH, "r", encoding="utf-8") as f:
        dataset = json.load(f)
    articles = dataset if isinstance(dataset, list) else dataset["articles"]

    model_path = model_dir / "model_quantized.onnx"
    tok_path = model_dir / "tokenizer.json"

    t_load0 = time.perf_counter()
    tokenizer = Tokenizer.from_file(str(tok_path))
    if hasattr(tokenizer, "compile"):
        tokenizer = tokenizer.compile()
    pad_id = tokenizer.token_to_id("<pad>")
    if pad_id is None:
        pad_id = tokenizer.token_to_id("[PAD]")
    if pad_id is None:
        pad_id = 1
    max_len = model_spec["max_length"]

    sess_opts = ort.SessionOptions()
    sess_opts.intra_op_num_threads = min(4, os.cpu_count() or 2)
    sess_opts.inter_op_num_threads = 1
    session = ort.InferenceSession(
        str(model_path), sess_options=sess_opts, providers=["CPUExecutionProvider"]
    )
    load_ms = (time.perf_counter() - t_load0) * 1000.0

    input_names = {inp.name for inp in session.get_inputs()}
    texts = [build_passage(a, model_spec["prefix"]) for a in articles]

    def encode_batch(batch_texts: list[str]) -> np.ndarray:
        encs = tokenizer.encode_batch(batch_texts)
        seq_len = min(max_len, max(len(e.ids) for e in encs))
        input_ids = np.full((len(encs), seq_len), pad_id, dtype=np.int64)
        attention_mask = np.zeros((len(encs), seq_len), dtype=np.int64)
        for i, e in enumerate(encs):
            ids = e.ids[:seq_len]
            mask = e.attention_mask[:seq_len]
            input_ids[i, : len(ids)] = ids
            attention_mask[i, : len(mask)] = mask
        feeds: dict[str, np.ndarray] = {
            "input_ids": input_ids,
            "attention_mask": attention_mask,
        }
        if "token_type_ids" in input_names:
            feeds["token_type_ids"] = np.zeros_like(input_ids, dtype=np.int64)
        outputs = session.run(None, feeds)
        token_embeddings = outputs[0]  # [B, T, D]
        if token_embeddings.ndim == 2:
            pooled = token_embeddings
        else:
            mask_expanded = attention_mask[:, :, None].astype(np.float32)
            summed = (token_embeddings * mask_expanded).sum(axis=1)
            counts = np.clip(mask_expanded.sum(axis=1), 1e-9, None)
            pooled = summed / counts
        norms = np.linalg.norm(pooled, axis=1, keepdims=True)
        norms = np.clip(norms, 1e-12, None)
        return (pooled / norms).astype(np.float32)

    # Warmup on 2 texts
    _ = encode_batch(texts[:2])

    t0 = time.perf_counter()
    batch_size = 16
    all_vecs: list[np.ndarray] = []
    for i in range(0, len(texts), batch_size):
        all_vecs.append(encode_batch(texts[i : i + batch_size]))
    embed_ms = (time.perf_counter() - t0) * 1000.0
    mat = np.vstack(all_vecs)

    # Cosine cone diagnostics across all unordered pairs
    sim = mat @ mat.T
    tri = sim[np.triu_indices(len(articles), k=1)]
    cos_mean = float(tri.mean())
    cos_std = float(tri.std())

    # Export vectors keyed by stringified article_id for `dedup_benchmark`
    vec_map = {str(a["id"]): [round(float(x), 6) for x in mat[idx]] for idx, a in enumerate(articles)}
    with open(vectors_out, "w", encoding="utf-8") as f:
        json.dump(vec_map, f)

    stats = {
        "slug": model_spec["slug"],
        "label": model_spec["label"],
        "dim": int(mat.shape[1]),
        "load_ms": round(load_ms, 1),
        "embed_total_ms": round(embed_ms, 1),
        "embed_ms_per_article": round(embed_ms / len(articles), 2),
        "peak_rss_mb": round(peak_rss_mb(), 1),
        "cosine_mean": round(cos_mean, 4),
        "cosine_std": round(cos_std, 4),
    }
    print(json.dumps(stats))


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--cache-dir", default="/tmp/papr-bench-models")
    parser.add_argument("--worker", default=None, help="Internal: run single model slug")
    parser.add_argument("--skip-rust", action="store_true")
    args = parser.parse_args()

    cache_dir = Path(args.cache_dir)

    if args.worker:
        spec = next(m for m in MODELS if m["slug"] == args.worker)
        model_dir = cache_dir / spec["slug"]
        run_worker(spec, model_dir, model_dir / "vectors.json")
        return

    results: list[dict[str, Any]] = []
    vector_flags: list[str] = []

    for spec in MODELS:
        slug = spec["slug"]
        model_dir = cache_dir / slug
        base_url = f"https://huggingface.co/{spec['repo']}/resolve/main"
        print(f"Downloading {spec['repo']}...", file=sys.stderr, flush=True)
        model_bytes = download_file(
            f"{base_url}/{spec['model_file']}", model_dir / "model_quantized.onnx"
        )
        tok_bytes = download_file(
            f"{base_url}/{spec['tokenizer_file']}", model_dir / "tokenizer.json"
        )
        total_mb = (model_bytes + tok_bytes) / (1024.0 * 1024.0)

        print(f"Encoding dataset with {slug}...", file=sys.stderr, flush=True)
        proc = subprocess.run(
            [sys.executable, __file__, "--cache-dir", str(cache_dir), "--worker", slug],
            capture_output=True,
            text=True,
            check=True,
        )
        row = json.loads(proc.stdout.strip().splitlines()[-1])
        row["download_mb"] = round(total_mb, 1)
        row["vectors_path"] = str(model_dir / "vectors.json")
        results.append(row)
        vector_flags.extend(["--vectors", f"{slug}={model_dir / 'vectors.json'}"])

    print("\n=== ONNX Model Footprint & Inference Stats ===")
    print(json.dumps(results, indent=2))

    if not args.skip_rust:
        print("\n=== Rust papr-core dedup_benchmark (Real ONNX Vectors) ===", flush=True)
        cmd = [
            "cargo",
            "run",
            "--release",
            "-p",
            "papr-core",
            "--example",
            "dedup_benchmark",
            "--",
            "--json",
            *vector_flags,
        ]
        rust_proc = subprocess.run(cmd, cwd=str(REPO_ROOT), capture_output=True, text=True, check=True)
        print(rust_proc.stdout)

        summary_path = cache_dir / "benchmark_summary.json"
        with open(summary_path, "w", encoding="utf-8") as f:
            json.dump(
                {"onnx_stats": results, "rust_eval": json.loads(rust_proc.stdout)},
                f,
                indent=2,
            )
        print(f"\nSaved combined JSON summary to {summary_path}", file=sys.stderr)


if __name__ == "__main__":
    main()
