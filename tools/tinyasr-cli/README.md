# tinyasr-cli

Standalone **GPL-3.0-or-later** CLI sidecar wrapping [`dkaraush/tinyasr`](https://github.com/dkaraush/tinyasr) for lightweight, on-device podcast transcription in Papr.

## License & Process Isolation

- `dkaraush/tinyasr` and the official TinyASR acoustic/LID/VAD models (`TelegramMessenger/TinyASR`) are licensed under **GPL-3.0-or-later**.
- Papr itself is licensed under **MIT**.
- `tools/tinyasr-cli` is intentionally **excluded** from Papr's root Cargo workspace and is **never** statically linked into `papr-core` or `src-tauri` nor bundled into Papr's main installers.
- Papr invokes `tinyasr-cli` strictly as an optional external sidecar subprocess over CLI arguments and JSON stdout.

## Usage

```sh
tinyasr-cli \
  --input episode-16k.wav \
  --models-dir /path/to/models/asr/tinyasr \
  --lang auto \
  --threads 4
```

### Arguments

| Flag | Required | Description |
| --- | --- | --- |
| `--input <path>` | Yes | Path to a 16 kHz, mono, 16-bit PCM WAV file. |
| `--models-dir <dir>` | Yes | Directory containing `.tzf` language models and optional `silero_vad.onnx` / `tinylid.bin`. |
| `--lang <code\|auto>` | No (default: `auto`) | Target language (`zh`, `en`, `ja`, `ko`, `fr`, `de`, `es`, `it`, `pt`, `ru`, ...) or `auto` (uses `tinylid.bin` when present). |
| `--threads <N>` | No | Worker thread count hint. |

### JSON Output (stdout)

```json
{
  "language": "zh",
  "words": [
    { "text": "你好", "start": 0.12, "end": 0.56, "join": false },
    { "text": "世界", "start": 0.58, "end": 1.04, "join": false }
  ]
}
```

Progress lines (`progress=<0..100>%`) and diagnostics are written to `stderr`.

## Building From Source

```sh
cargo build --release --manifest-path tools/tinyasr-cli/Cargo.toml
```

The resulting binary is placed at `tools/tinyasr-cli/target/release/tinyasr-cli` (or `.exe` on Windows).
