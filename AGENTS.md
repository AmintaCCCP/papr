# AGENTS.md

Instructions for developers and coding agents working in this repository.

## Frontend Quality Checks (CI Parity)

Run these commands from the repository root before committing or opening a pull request. The GitHub Actions `frontend` job in `.github/workflows/ci.yml` enforces these checks strictly (any non-zero exit code fails CI).

### Lint & Format (Biome)

Biome (`biome.json`) checks TypeScript/JavaScript in `src/**`, `extension/**`, and `scripts/**`, desktop CSS (`src/**/*.css`), and the embedded mobile PWA (`src-tauri/mobile-web/**/*.{js,css}`).

- **Run all Biome checks (lint + format + import sorting):**
  ```bash
  pnpm check
  ```
- **Run Biome linter only:**
  ```bash
  pnpm lint
  ```
- **Check formatting without modifying files:**
  ```bash
  pnpm format:check
  ```
- **Auto-format files in place:**
  ```bash
  pnpm format
  ```

### Design Tokens

- **Verify design token consistency (`scripts/check-design-tokens.mjs`):**
  ```bash
  pnpm check:tokens
  ```

### Form Control Accessible Labels

- **Verify form controls in desktop components have accessible names (`scripts/check-form-labels.mjs`):**
  ```bash
  pnpm check:a11y-labels
  ```

### Type-check, Build & Test

- **Run TypeScript type-checking (`tsconfig.json` and `tsconfig.node.json`, including `src/**/*.test.ts`, `extension/test`, and `vitest.config.ts`):**
  ```bash
  pnpm typecheck
  ```
- **Type-check and build the frontend bundle (runs `pnpm typecheck && vite build`):**
  ```bash
  pnpm build
  ```
- **Run the Vitest test suite:**
  ```bash
  pnpm test
  ```

### CI Command Sequence

The `frontend` job in `.github/workflows/ci.yml` executes:

```bash
python3 scripts/check-workflow-pinning.py
python3 scripts/check-tauri-version-parity.py
python3 -m unittest discover -s scripts -p 'test_*.py' -v
pnpm install --frozen-lockfile
pnpm check
pnpm check:tokens
pnpm check:a11y-labels
pnpm build
pnpm test
```

## Rust Workspace Quality Checks (CI Parity)

The Cargo workspace root (`Cargo.toml`) includes three members: `src-tauri`, `crates/papr-core`, and `crates/papr-cli`. Run these commands from the repository root before committing or opening a pull request. The GitHub Actions `rust` and `rust-windows` jobs in `.github/workflows/ci.yml` enforce these checks across the workspace.

### Format & Lint (rustfmt + Clippy)

- **Check formatting across all workspace crates without modifying files:**
  ```bash
  cargo fmt --all -- --check
  ```
- **Auto-format all Rust files in place:**
  ```bash
  cargo fmt --all
  ```
- **Run Clippy across all workspace crates and targets (treating warnings as errors):**
  ```bash
  cargo clippy --locked --workspace --all-targets -- -D warnings
  ```

### Compile & Test

- **Type-check and compile all targets across the workspace (binaries, libraries, tests, examples):**
  ```bash
  cargo check --locked --workspace --all-targets
  ```
- **Run all default-active tests across the workspace:**
  ```bash
  cargo test --locked --workspace
  ```

### CI Command Sequence

The `rust` job in `.github/workflows/ci.yml` executes on `ubuntu-latest`:

```bash
python3 scripts/check-tauri-version-parity.py
cargo fmt --all -- --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
cargo check --locked -p papr-core --all-targets --features builtin-embeddings
cargo clippy --locked -p papr-core --all-targets --features builtin-embeddings -- -D warnings
cargo test --locked -p papr-core --features builtin-embeddings
```

The `rust-windows` job in `.github/workflows/ci.yml` executes on `windows-latest`:

```bash
cargo check --locked -p papr-core -p papr-cli --all-targets
cargo test --locked -p papr-cli
```

Notes:
- Do not pass `--ignored` in CI or standard local verification; `#[ignore]` tests require live network access, Bun downloads, or AI credentials.
- `src-tauri` and `crates/papr-cli` disable `builtin-embeddings` on Linux (for Ubuntu 22.04 packaging compatibility, since `ort` 2.0.0-rc.15 requires glibc >= 2.38) and Intel macOS, while `crates/papr-core` keeps `default = []`. Linux hosts with glibc >= 2.38 (including `ubuntu-latest` / Ubuntu 24.04 in CI) must check, lint, and test `papr-core --features builtin-embeddings`. Contributors on older Linux distributions with glibc < 2.38 cannot link `ort` 2.0.0-rc.15 locally, though CI still enforces these checks on Ubuntu 24.04.
- Whenever dependencies change, update `Cargo.lock` so `--locked` Cargo commands pass locally and in CI.

## Pre-commit Hook

A pre-commit hook managed by `simple-git-hooks` runs fast CI checks automatically before each commit:

```bash
pnpm exec biome check --staged --no-errors-on-unmatched && pnpm check:tokens && pnpm check:a11y-labels && cargo fmt --all -- --check && python3 scripts/check-workflow-pinning.py && python3 scripts/check-tauri-version-parity.py
```

If hooks are not installed yet (or after updating `package.json`), run `pnpm prepare`.

## GitHub Actions Workflow Pinning & Script Tests

Every `uses:` reference in `.github/workflows/*.yml` must be pinned to a 40-character lowercase hexadecimal commit SHA (`<owner>/<repo>@<sha> # <version-tag>`). The `frontend` job in `.github/workflows/ci.yml` enforces this automatically; run the same check locally before committing workflow edits:

```bash
python3 scripts/check-workflow-pinning.py
```

Tauri Rust (`Cargo.lock`) and JS (`pnpm-lock.yaml`) `major.minor` versions must stay aligned for `tauri` (`@tauri-apps/api`, `@tauri-apps/cli`) and all installed `@tauri-apps/plugin-*` pairs (requires Python 3.11+ for `tomllib`). Both the `frontend` and `rust` jobs in `.github/workflows/ci.yml` enforce this early; run the same check locally before committing dependency updates:

```bash
python3 scripts/check-tauri-version-parity.py
```

Run Python script unit tests in `scripts/` before committing script changes:

```bash
python3 -m unittest discover -s scripts -p 'test_*.py' -v
```

## Browser Extension Constraints

- `extension/src/detect.js` must remain a classic browser / CommonJS dual-mode script with no ES module `import` or `export` syntax.
- `biome.json` includes an override for `extension/**` that declares the `chrome` and `PaprDetect` globals and allows CommonJS syntax.

## Mobile PWA Constraints

- `src-tauri/mobile-web/app.js` must remain a plain browser script wrapped in its existing IIFE with no ES module `import` or `export` syntax, because `src-tauri/src/web_server.rs` embeds it verbatim via `include_str!`.
- `src-tauri/mobile-web/styles.css` keeps intentional iOS standalone viewport-height fallbacks (`100%`/`100dvh`, `100vh`/`100lvh`) annotated with targeted `biome-ignore lint/suspicious/noDuplicateProperties` comments rather than disabling the rule globally.
