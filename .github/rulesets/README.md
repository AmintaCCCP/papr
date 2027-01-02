# GitHub Repository Rulesets / 仓库规则集配置

本目录以代码化方式保存 `AmintaCCCP/papr` 默认分支（`main`）的 GitHub Repository Ruleset 配置，避免仅在 GitHub UI 中手动配置导致的治理漂移。

This directory stores the versioned GitHub Repository Ruleset definition for `AmintaCCCP/papr`'s default branch (`main`) so branch protection stays auditable and drift-free.

---

## 规则说明 / Policy Overview

`main-protection.json` 针对 `~DEFAULT_BRANCH`（即 `main`）启用以下保护规则：

- `deletion`：禁止删除默认分支。
- `non_fast_forward`：禁止强制推送（force-push）。
- `pull_request`（`required_approving_review_count: 0`）：禁止直接向 `main` 推送，变更必须通过 Pull Request 合入。
- `required_status_checks`（`strict_required_status_checks_policy: true`）：要求分支基于最新 `main`，且来自 GitHub Actions（`integration_id: 15368`）的 `CI Gate` 状态检查必须通过。

`main-protection.json` enforces the following rules on `~DEFAULT_BRANCH` (`main`):

- `deletion`: Blocks deletion of the default branch.
- `non_fast_forward`: Blocks force-pushes.
- `pull_request` (`required_approving_review_count: 0`): Requires changes to merge via pull requests.
- `required_status_checks` (`strict_required_status_checks_policy: true`): Requires branches to be up to date with `main` and pass the GitHub Actions (`integration_id: 15368`) `CI Gate` check.

### 为什么使用单一 `CI Gate` 任务 / Why a Single `CI Gate` Job

- `.github/workflows/ci.yml` 中的 `frontend`、`rust`、`rust-windows` 受路径过滤（`changes`）控制，仅修改文档时会处于 `skipped` 状态。
- `ci-gate`（名称 `CI Gate`）通过 `needs: [changes, frontend, rust, rust-windows]` 与 `if: always()` 汇总上游状态：要求 `changes` 严格为 `success`，且其余三项均为 `success` 或 `skipped`；任一项 `failure`、`cancelled` 或非预期状态都会使 `CI Gate` 失败并阻止合并。
- 后续若在 `.github/workflows/ci.yml` 中新增必需检查任务，只需将该任务 ID 加入 `ci-gate` 的 `needs:` 列表及校验逻辑中，无需修改 GitHub 规则集设置。
- `.github/workflows/build.yml` 配置了 `paths-ignore` 且不包含 `pull_request` 触发器，因此**刻意不纳入** `CI Gate` 或分支规则集。

---

## 应用前置条件 / Prerequisite Before Applying

> **重要 / Important**：请在包含 `ci-gate` 的变更合入 `main` 且 `CI Gate` 任务在 `main` 分支上**至少上报一次状态**后，再由**仓库管理员（Repository Admin）**执行下方应用命令，以确保 GitHub 已识别 `CI Gate` 检查上下文。

可通过以下命令确认 `main` 上已有 `CI Gate` 检查记录：

```bash
gh api \
  -H "Accept: application/vnd.github+json" \
  -H "X-GitHub-Api-Version: 2022-11-28" \
  "/repos/AmintaCCCP/papr/commits/main/check-runs" \
  --jq '.check_runs[] | select(.name == "CI Gate") | {name, status, conclusion, app_id: .app.id}'
```

---

## 校验线上配置 / Verify Live Rulesets

列出仓库当前规则集，并查看名为 `Protect main` 的详细规则内容：

```bash
# 1. 列出所有规则集 / List all repository rulesets
gh api \
  -H "Accept: application/vnd.github+json" \
  -H "X-GitHub-Api-Version: 2022-11-28" \
  "/repos/AmintaCCCP/papr/rulesets"

# 2. 按名称查询 Protect main 详情并与本地 JSON 对比 / Inspect "Protect main" and compare with local JSON
RULESET_NAME=$(jq -r '.name' .github/rulesets/main-protection.json)
RULESET_ID=$(gh api \
  -H "Accept: application/vnd.github+json" \
  -H "X-GitHub-Api-Version: 2022-11-28" \
  "/repos/AmintaCCCP/papr/rulesets" \
  --jq --arg name "$RULESET_NAME" '.[] | select(.name == $name) | .id' | head -n 1)

if [ -z "$RULESET_ID" ]; then
  echo "Ruleset '$RULESET_NAME' is not configured on GitHub yet."
else
  gh api \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    "/repos/AmintaCCCP/papr/rulesets/${RULESET_ID}" \
    --jq '{name, target, enforcement, bypass_actors, conditions, rules}'
fi
```

---

## 幂等应用规则集 / Idempotent Apply Command

仓库管理员可从仓库根目录执行以下幂等脚本：若线上尚无同名规则集则创建（`POST`），若已存在则按 ID 原地更新（`PUT`），可安全重复执行。

Repository administrators can run the following idempotent snippet from the repository root (creates the ruleset via `POST` if missing, or updates it in place via `PUT` if it already exists):

```bash
set -euo pipefail

REPO="AmintaCCCP/papr"
RULESET_FILE=".github/rulesets/main-protection.json"
RULESET_NAME=$(jq -r '.name' "$RULESET_FILE")

RULESET_ID=$(gh api \
  -H "Accept: application/vnd.github+json" \
  -H "X-GitHub-Api-Version: 2022-11-28" \
  "/repos/${REPO}/rulesets" \
  --jq --arg name "$RULESET_NAME" '.[] | select(.name == $name) | .id' | head -n 1)

if [ -n "$RULESET_ID" ]; then
  echo "Updating existing ruleset '${RULESET_NAME}' (id=${RULESET_ID})..."
  gh api \
    --method PUT \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    "/repos/${REPO}/rulesets/${RULESET_ID}" \
    --input "$RULESET_FILE" \
    --jq '{id, name, target, enforcement, rules: [.rules[].type]}'
else
  echo "Creating ruleset '${RULESET_NAME}'..."
  gh api \
    --method POST \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    "/repos/${REPO}/rulesets" \
    --input "$RULESET_FILE" \
    --jq '{id, name, target, enforcement, rules: [.rules[].type]}'
fi
```

### 安全边界 / Security Guardrail

- 常规 PR / CI 工作流**不得**被授予 `administration: write` 权限。
- 规则集同步应由仓库管理员手动执行，或在受保护环境中使用最小权限的专用 GitHub App 令牌执行。
