# Vendored Upstream: `tinyasr`

This directory contains a pure-source vendor copy of [`dkaraush/tinyasr`](https://github.com/dkaraush/tinyasr) used as a local Cargo path dependency by `papr-core`.

## Provenance

- **Upstream repository**: `https://github.com/dkaraush/tinyasr`
- **Pinned commit SHA**: `8bdecc4d2bdd3eb53f3c7961372f8b102ea86dd0`
- **Extracted file scope**: Matches upstream `Cargo.toml` `[package].include`:
  - `src/**`
  - `include/**`
  - `Cargo.toml`
  - `README.md`
  - `LICENSE`
  - `LICENSE-EXCEPTION.md`
- **Excluded upstream artifacts**: `models/` pretrained weights (`*.tzf.gz`), `web/` assets (`*.wasm`), and benchmark files are intentionally omitted so Cargo and CI caches do not pull or store the ~2.02 GB upstream Git repository.

## License

Upstream license files (`LICENSE` and `LICENSE-EXCEPTION.md`) are preserved verbatim in this directory.

## Formatting

`vendor/tinyasr` is excluded from the Cargo workspace, so `cargo fmt --all -- --check` does not inspect this directory. `vendor/tinyasr/src/**` is still formatted with standard `rustfmt --edition 2024` (whitespace-only, zero semantic changes) for consistency with the rest of the repository.

## Updating

To update to a newer upstream commit without downloading `models/`:

```bash
git clone --filter=blob:none --no-checkout https://github.com/dkaraush/tinyasr.git /tmp/tinyasr-upstream
git -C /tmp/tinyasr-upstream archive <COMMIT_SHA> -- \
  Cargo.toml README.md LICENSE LICENSE-EXCEPTION.md include src \
  | tar -x -C vendor/tinyasr
cargo metadata --format-version 1 > /dev/null
rustfmt --edition 2024 $(find vendor/tinyasr/src -name '*.rs')
```

Then update the pinned commit SHA in this file and run the workspace checks (`cargo fmt --all -- --check`, `cargo clippy --locked --workspace --all-targets -- -D warnings`, `cargo test --locked --workspace`).
