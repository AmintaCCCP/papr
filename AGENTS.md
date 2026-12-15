# AGENTS.md

Instructions for developers and coding agents working in this repository.

## Frontend Quality Checks (CI Parity)

Run these commands from the repository root before committing or opening a pull request. The GitHub Actions `frontend` job in `.github/workflows/ci.yml` enforces these checks strictly (any non-zero exit code fails CI).

### Lint & Format (Biome)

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

### Type-check, Build & Test

- **Run TypeScript type-checking (`tsconfig.json` and `tsconfig.node.json`, including `src/**/*.test.ts` and `vitest.config.ts`):**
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
pnpm install --frozen-lockfile
pnpm check
pnpm build
pnpm test
```

## Pre-commit Hook

A pre-commit hook managed by `simple-git-hooks` runs automatically on staged files:

```bash
pnpm exec biome check --staged --no-errors-on-unmatched
```

If hooks are not installed yet, run `pnpm prepare`.

## Browser Extension Constraints

- `extension/src/detect.js` must remain a classic browser / CommonJS dual-mode script with no ES module `import` or `export` syntax.
- `biome.json` includes an override for `extension/**` that declares the `chrome` and `PaprDetect` globals and allows CommonJS syntax.
