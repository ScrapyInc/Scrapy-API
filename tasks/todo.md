# Scrapy quality gates task checklist

Follow the [implementation plan](plan.md#implementation-plan-for-scrapy-quality-gates) and [approved capability map](../QUALITY-GATES-CAPABILITY-MAP.md). Each repeated per-repo task is one independently verified change per listed repo. The issue tracks the rollout and this checklist records implementation tasks. [Scrapy-API #31](https://github.com/ScrapyInc/Scrapy-API/issues/31)

## Task 01 — Publish the inventory

> **Model:** `nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b` | **Effort:** `high`
> **Reason:** Read-only four-repo inventory scanning `git ls-files`, manifests, TS/Python configs, and CI workflows with explicit checklist criteria.

**Dependencies** — None. **Scope** — Read-only. **Files** — None.

Inspect tracked manifests, lockfiles, TS configs, Python package roots, Ruff and lint settings, hook configuration, CI, default branches, and source paths. Check Tailwind v4 and existing generated paths. Publish the inventory before the first installation or configuration edit.

- [x] Verify all four scopes against `git ls-files` and the relevant current configuration. Record existing CI and the scope of the new optional checks. See the [published inventory](../QUALITY-GATES-INVENTORY.md).

## Task 02 — Resolve supported JavaScript tooling

> **Model:** `gpt-6.2-sol` | **Effort:** `high`
> **Reason:** Cross-repo npm peer-conflict diagnosis (ESLint 10 vs `eslint-plugin-import`, TypeScript 7.0.x project references vs `typescript-eslint`) and conditional GitHub `#31` blocker escalation require frontier diagnostic judgment.

**Dependencies** — 01. **Scope** — S per repo. **Files** — `package.json`, `package-lock.json`, or the separately locked lint tool manifest and lockfile if required.

Test peer compatibility first. Retain supported app build and test entry points. Resolve with a normal npm install and record exact compatible versions. Keep the existing application compiler unless the owner separately approves changing it.

- [x] Verify peer compatibility with `npm view <package>@<version> peerDependencies --json`, `npm ci`, and `npm ls eslint typescript typescript-eslint eslint-plugin-import`. Both HQ installs and typechecks passed on Node `v24.14.0` with npm `11.9.0`. Compatible tools are locked in API `b0e24b8` and Dev `1633347`.
- [x] Record the Scrapy-Dev strict ESLint block and the shared import-plugin peer conflict with attempted versions, commands, and diagnostics. Continue with compatible tooling and preserve the application compilers. [Wave 2 findings in #31](https://github.com/ScrapyInc/Scrapy-API/issues/31#issuecomment-8000687501)

## Task 03 — Wire Scrapy-API language gates

> **Model:** `gpt-6.2-sol` | **Effort:** `high`
> **Reason:** Verify the strict ESLint 10 flat config with the approved import plugin against the real API TypeScript project, scripts, and tests.

**Dependencies** — 02. **Scope** — M. **Files** — `biome.jsonc`, existing `eslint.config.js`, new `eslint.config.mjs`, `knip.json`, `package.json`, and `package-lock.json`.

Wire all prescribed rules and scripts. Cover server, billing worker, documented npm commands, and all existing tests in the real framework configuration.

- [x] Wire Biome and Knip and verify that both detect violations. Integrated in `18fdec8`. HQ Biome reported 757 errors, 5 warnings, and 2 informational findings, including six formatting errors in workspace-local specs. Knip reported 6 unused dev dependencies, 32 unused exports, and 46 unused exported types.
- [x] Integrate strict ESLint and the combined scripts in `3833052`. Verify clean and violating lint fixtures, the real TypeScript project, Knip, unit tests, and build. See the [Wave 3 verification record](plan.md#wave-3-verification).
- [x] Verify the service-backed API contract suite with disposable PostgreSQL and Redis fixtures in Task 10b. Live run `51464405513` applied the disposable schema and passed 193/193 contract tests plus 507/507 unit tests.

### Checkpoint A — First JavaScript end-to-end run

- [x] Confirm the locked install and effective rules against the JS spec. Record baseline findings and carry the outstanding API contract runtime verification into Task 10b.

## Task 04 — Wire Scrapy-Dev language gates

> **Model:** `gpt-6.2-sol` | **Effort:** `high`
> **Reason:** The Scrapy-Dev migration spans the Prettier and Oxlint replacement, React and Vite behavior, TypeScript 7 project references, Knip entry points, and the documented ESLint compatibility block.

**Dependencies** — 02, 03. **Scope** — Two focused slices. **Files** — `biome.jsonc`, `package.json`, `package-lock.json`, `.prettierrc.json`, and `.oxlintrc.json` for the tool migration. Use `eslint.config.mjs`, `knip.json`, `package.json`, and a dedicated tooling tsconfig if needed for the remaining language gates.

Apply the same rules and gate scripts using Vite, Vitest, references, generated assets, and serverless entry points. Preserve CSS and Astryx behavior.

- [x] Replace Prettier and Oxlint, update the lockfile, and verify idempotent formatting. Verify Markdown and HTML formatting and the React Hooks and Refresh fixtures. Integrated in Scrapy-Dev `aa2d213`.
- [x] Verify supported check entry points, both TypeScript project references, Knip framework entries, all 170 tests, and the production build. See the [Wave 4 verification record](plan.md#wave-4-verification).
- [ ] Verify strict ESLint once the parser supports TypeScript 7 and covers all real projects. The supported checks were verified independently. Carry the block into Tasks 09 and 10b.

## Task 05 — Wire Scrapy-Evals language gates

> **Model:** `opencode/deepseek-v4.1-flash-free` | **Effort:** `high`
> **Fallback Model:** `gemini-helium` (Antigravity) | **Effort:** `xhigh`
> **Reason:** Full pip-to-`uv.lock` Hatchling migration, strict Ruff/Pyright/Vulture/build configuration, setup-doc updates, and fresh Windows/Linux Python 3.12 verification in `Scrapy-Evals`.

**Dependencies** — 04 with a Scrapy-Dev ESLint compatibility block recorded if applicable. **Scope** — M. **Files** — `pyproject.toml`, `uv.lock`, `pyrightconfig.json`, and the Evals setup instructions and any pip-based install entry points.

Migrate the Python 3.12 Hatchling project to uv. Add the Python quality tools, `build`, and Hatchling to the existing dev extra. Apply the strict rules, project imports, and test assertion exception. Generate `uv.lock` with a pinned uv release and use `uv sync --locked --extra dev` locally and in CI. Update the Evals setup instructions for uv.

- [x] Commit the native lock and verify the locked install, dependency integrity, and CLI with uv 0.13.6 on Windows and Linux. Integrated in Scrapy-Evals `5ec033e`.
- [x] Verify Ruff, Pyright, Vulture, package builds, and pytest. The Windows integration rerun passed all 137 tests with disposable PostgreSQL. The Linux run passed 134 tests with 3 database tests skipped.

## Task 06 — Wire Scrapy-Scraper language gates

> **Model:** `nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b` | **Effort:** `high`
> **Reason:** Localized `pyproject.toml`, `uv.lock`, and `pyrightconfig.json` update inside `Scrapy-Scraper/services/ingestor` following existing uv conventions.

**Dependencies** — 04 with a Scrapy-Dev ESLint compatibility block recorded if applicable. **Scope** — M. **Files** — `services/ingestor/pyproject.toml`, `services/ingestor/uv.lock`, and `services/ingestor/pyrightconfig.json`.

Add the Python tools to the nested UV package and preserve existing environment and first-party import settings. Validate strict checks from the package root.

- [x] Verify the nested locked environment, Ruff, strict Pyright, and Vulture against repository files. Integrated in Scrapy-Scraper `ecc4067`. Verify the wheel and source distribution build.
- [x] Run the full pytest suite against disposable PostgreSQL and repeat it on the original base with the same fixture setup. Both runs passed 703 tests and failed the same 20 tests.

### Checkpoint B — Language checks before integration

- [x] Verify the supported language checks under locked installs and record positive fixtures and baseline counts. Carry the Dev ESLint compatibility block and remaining API contract runtime verification into CI.

## Task 07 — Prove the source checker contract

> **Model:** `gpt-6.2-sol` | **Effort:** `high`
> **Reason:** Shared four-repo zero-comments scanner requiring lexical-context-safe `ts.createScanner` (regex, nested templates, JSX, shebangs), Python `tokenize`+`ast` docstrings, staged-index/`git ls-files -z` handling, and fail-closed edge-case tests demands frontier compiler-API accuracy (`gpt-6.2-sol`, `high`).

**Dependencies** — 05, 06. **Scope** — M. **Files** — `scripts/no-src-comments.mjs`, optional `scripts/check_py_comments.py`, and a checker-specific test or disposable fixture.

Implement the shared scanner contract. Verify syntax-aware detection for JS/TS and Python, both invocation modes, tracked-file path enumeration, stable diagnostics, and fail-closed errors for files that cannot be checked.

- [x] Verify an inside-source comment plus URL reports just the comment with code `1`, while the outside-source comment produces no diagnostic and code `0`. Exercise regex, JSX, template, Python docstring and encoding cases, tracked-only scans, and paths with spaces. Integrated in `720a851`, with the Ruff-compatible Python helper in `2d94986`. [Verification](plan.md#wave-6-verification)

## Task 08 — Integrate the checker into each repo

> **Model:** `opencode/deepseek-v4.1-flash-free` | **Effort:** `high`
> **Fallback Model:** `gemini-helium` (Antigravity) | **Effort:** `xhigh`
> **Reason:** Four-repo standalone rollout of `no-src-comments`, locked Node tooling bootstrapping in Python-only repos, nested interpreter wiring, and multi-language fixture verification/cleanup.

**Dependencies** — 07. **Scope** — M per repo. **Files** — `scripts/no-src-comments.mjs`, optional `scripts/check_py_comments.py`, and Node tooling manifest and lockfile as applicable.

Give each Git repo a runnable scanner without relying on a sibling checkout. Keep the entry point and output consistent and provision the required interpreter for its actual source types.

- [x] Run `node scripts/no-src-comments.mjs --all` from all four Git roots and both requested fixtures in each applicable language. Confirm the Python-only repos bootstrap Node tooling from their own lockfiles. Remove the fixtures. [Verification](plan.md#wave-7-verification)

## Task 09 — Install and verify Lefthook

> **Model:** `opencode/deepseek-v4.1-flash-free` | **Effort:** `high`
> **Fallback Model:** `google/gemini-3.1-pro-preview` | **Effort:** `high`
> **Reason:** Four-repo Lefthook setup with parallel groups, mutator-before-reader serialization, unstaged-hunk preservation on partially staged files, nested `services/ingestor` path translation, and ~5s timing benchmarks.

**Dependencies** — 08. **Scope** — S per repo. **Files** — `lefthook.yml` and a narrowly scoped helper only if staged handling requires it.

Wire the applicable staged jobs. Keep independent groups parallel and overlapping fixers and readers ordered. Read the staged view for final decisions and preserve unstaged content.

- [x] Verify `npx lefthook install` and `npx lefthook run pre-commit`. Inspect `git diff --cached` and `git diff` after clean, rejected, or partially staged fixtures to prove safe auto-fixing and reporting.
- [x] Time a representative small staged change in each repo. Record total and per-job durations, including ESLint or Pyright where applicable. API and Scraper exceeded the target. [Verification](plan.md#wave-8-verification)

### Checkpoint C — Staged enforcement

- [x] Confirm a rejected staged commit, a clean passing staged run, correct filtering, exact comment diagnostics, and unchanged unrelated unstaged work.

## Task 10a — Author quality-check workflows

> **Model:** `gemini-4-neon` (Antigravity) | **Effort:** `high`
> **Reason:** Local workflow authoring across four repos, including 40-char Action SHA pinning, `actionlint`, and committed Opengrep rules per stack, needs frontier CI and SAST-rule accuracy.

**Dependencies** — 09. **Scope** — M per repo. **Files** — `.github/workflows/quality-gates.yml`, repo-local Opengrep rules, and the existing setup action only if reuse requires a scoped change.

Create the appropriate language, dependency-audit, SAST, comment, and PR-only diff-integrity jobs. Add separate PR test and build jobs in Scrapy-API, Scrapy-Dev, and Scrapy-Evals. Pin setup tools, pip-audit, Opengrep, and a reviewed Orin revision. Preserve existing workflows and use the correct package roots, PR base, and head. Configure concurrency, 15-minute job timeouts, and lockfile-keyed npm and uv caches in the workflow files.

- [x] Review all external `uses:` references used by the new workflows, including external calls inside repo-local actions. Verify each uses a full 40-character commit SHA from the upstream repository and document its release tag when available.
- [x] Set workflow-level concurrency per the [CI spec](../SPEC-ci-enforcement.md) so a newer run cancels the older run for the same PR, while each push to `main` can finish.
- [x] Set `timeout-minutes: 15` on every new job and verify the job definitions.
- [x] Configure npm and uv download caches using the lockfile paths in the [CI spec](../SPEC-ci-enforcement.md).
- [x] Run pinned `actionlint` from all four Git roots. Add an optional workflow lint job in Scrapy-API, Scrapy-Dev, and Scrapy-Evals, and verify Scrapy-Scraper's existing invocation covers its new workflow.
- [x] Commit reviewed Opengrep rules for each repo's frameworks, with cross-file analysis enabled for the specified taint flows.
- [x] Wire the PR-only Orin diff-integrity job, dependency-audit jobs, source-comment job, and the Scrapy-API, Scrapy-Dev, and Scrapy-Evals test and build jobs. Confirm push and `pull_request` triggers. See the [Wave 9 verification record](plan.md#wave-9-verification).

## Task 10b — Verify Scrapy-API and Scrapy-Dev CI

> **Model:** `opencode/deepseek-v4.1-flash-free` | **Effort:** `high`
> **Fallback Model:** `google/gemini-3.1-pro-preview` | **Effort:** `high`
> **Reason:** Live Scrapy-API and Scrapy-Dev verification of cache reuse, `npm audit`, Orin diffs, concurrency cancellation, Opengrep fixtures, and PR test/build jobs.

**Dependencies** — 10a. **Scope** — M per JS repo. **Files** — None, except disposable verification fixtures that must be removed.

Exercise the authored workflows in Scrapy-API and Scrapy-Dev. Keep findings visible and optional for merging.

- [x] Push a second commit during an active run on a disposable PR and verify that the new run cancels the previous one. Confirm separate groups for distinct PRs and individual pushes to `main`. API `51463319472` and Dev `51463323798` were canceled; distinct PRs ran concurrently. Main-push groups were not live-tested because pushing `main` is prohibited.
- [x] Record any run that reaches the 15-minute cap. No observed job approached the cap. Max durations: API `quality-js` 102s; Dev `quality-test` 71s.
- [x] Verify cache reuse with an unchanged lockfile, a different primary key after a lockfile change, and a locked install on both cold and warm runs. Cold keys `87abac5e…` (API) and `70ecca4f…` (Dev) restored on warm runs. Lockfile changes saved `c63bade0…` and `e9ac7568…`.
- [x] Check that a disposable workflow with an invalid expression fails `actionlint` and the corrected workflow passes. Invalid fixtures failed at line 15 col 38; corrected workflows passed.
- [x] Inspect check results for a suppression diff and a weakened-configuration diff. `@ts-nocheck` reported `suppression-added`. API `strict: false` and Dev `noDebugger: off` reported `1 guardrail loosened`.
- [x] Verify `npm audit --audit-level=high` in both npm repos. Verify that findings fail the audit job and its result appears as an optional PR status. API baseline passed with 8 moderate findings; the `domutils@4.0.2` fixture failed with 1 high. Dev baseline failed with 7 high and 1 critical.
- [x] Verify Opengrep catches a synthetic cross-file flow and passes the safe version for the JS/TS stack. Confirm findings show the data flow and fail the optional PR check. Verify the scan covers first-party files outside `src/` where applicable. API `tools/` and Dev `functions/` traces failed the optional check; safe fixtures added no synthetic finding.
- [x] Verify PR test and build jobs from clean locked environments. Record test totals and failures. Confirm successful builds produce the expected outputs. API 193 contract + 507 unit; Dev 170 tests. API `tsc -p tsconfig.build.json` and Dev `tsc -b && vite build` succeeded. See the [Wave 10 verification record](plan.md#wave-10-verification).

## Task 10c — Verify Scrapy-Evals and Scrapy-Scraper CI

> **Model:** `opencode/deepseek-v4.1-flash-free` | **Effort:** `high`
> **Fallback Model:** `google/gemini-3.1-pro-preview` | **Effort:** `high`
> **Reason:** Live Scrapy-Evals and Scrapy-Scraper verification of uv cache reuse, `pip-audit`, Orin diffs, concurrency cancellation, Opengrep fixtures, and existing scraper test/build coverage.

**Dependencies** — 10a. **Scope** — M per Python repo. **Files** — None, except disposable verification fixtures that must be removed.

Exercise the authored workflows in Scrapy-Evals and Scrapy-Scraper. Keep findings visible and optional for merging. Use Scrapy-Scraper's existing PR workflow for its test and build coverage.

- [x] Push a second commit during an active run on a disposable PR and verify that the new run cancels the previous one. Confirm separate groups for distinct PRs and individual pushes to `main`. Evals `51463833346` and Scraper `51463829852` were canceled; distinct PRs ran concurrently. Main-push groups were not live-tested because pushing `main` is prohibited.
- [x] Record any run that reaches the 15-minute cap. Final Evals and Scraper runs finished in 40s and 23s. Max observed Evals `quality-python` was 38s.
- [x] Verify cache reuse with an unchanged lockfile, a different primary key after a lockfile change, and a locked install on both cold and warm runs. Cold keys `8fa85a9e…` (Evals) and `b01158a1…` (Scraper) restored on warm runs. Lockfile changes saved `6c590044…` and `b6435176…`. `uv sync --locked` succeeded cold and warm.
- [x] Check that a disposable workflow with an invalid expression fails `actionlint` and the corrected workflow passes. Confirm Scrapy-Scraper's existing invocation covers the new workflow. Evals `quality-workflow-lint` failed at `verify-invalid-expression.yml:9:60`. Scraper `ci.yml` Actionlint failed on the same fixture, then passed after correction before baseline Ruff.
- [x] Inspect check results for a suppression diff and a weakened-configuration diff. `# orin-ignore` reported `suppression-added`. Adding `S101` to ignore lists reported `lint-loosened`.
- [x] Verify `pip-audit` against each Python repo's locked dependency set as specified in the [CI spec](../SPEC-ci-enforcement.md). Verify that findings fail the audit job and its result appears as an optional PR status. HQ locks reported `No known vulnerabilities found`. Disposable `requests==2.31.0` fixtures failed with 6 known vulnerabilities and a visible optional check.
- [x] Verify Opengrep catches a synthetic cross-file flow and passes the safe version for the Python stack. Confirm findings show the data flow and fail the optional PR check. Verify the scan covers first-party files outside `src/` where applicable. Root `verify_fixtures/` traces failed the optional check; sanitized fixtures passed with `no findings`.
- [x] Verify Scrapy-Evals PR test and build jobs from a clean locked environment. Record test totals, failures, and skips. Confirm successful builds produce the expected outputs and Scrapy-Scraper retains its existing PR test and build coverage. Evals: 134 passed, 3 skipped; wheel and sdist built. Scraper `ci.yml` still runs Actionlint, Ruff, config validation, Postgres tests, and distribution build, and currently stops at baseline Ruff `Found 129 errors.` See the [Wave 10 verification record](plan.md#wave-10-verification).

## Task 11 — Verify optional PR checks

> **Model:** `gpt-6.2-sol` | **Effort:** `high`
> **Reason:** Live passing and failing disposable PR runs across all four GitHub repositories via `gh pr checks` with authentic optional-status verification and clean PR closure.

**Dependencies** — 10b, 10c. **Scope** — GitHub Actions verification in all four repos. **Files** — None.

Exercise the workflows with passing and failing PR runs. Verify that each quality check reports as an optional status with the expected result.

- [x] Use `gh pr checks <number> --repo ScrapyInc/<repo>` and the Actions run output to verify an actual passing check and a visible failing check in each repo. Close disposable PRs after collecting evidence. API #38, Dev #12, Evals #6, and Scraper #15 each showed passing and failing optional quality checks. `gh pr checks --required` reported no required checks. The PRs were closed without merge. See the [Wave 11 verification record](plan.md#wave-11-verification).

## Task 12 — Verify the local Antigravity hook

> **Model:** `nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b` | **Effort:** `low`
> **Reason:** XS workspace-local `.agents/hooks.json` verification using explicit PowerShell assertions and synthetic allow/deny cases from `SPEC-antigravity-hook.md`.

**Dependencies** — 09. **Scope** — XS, workspace-local. **Files** — Workspace `.agents/hooks.json` only if verification finds a defect.

Validate the existing matcher, Windows command path, and Antigravity provider. Preserve other local hooks.

- [x] Parse the local JSON, check that the script exists, and verify safe allowed and blocked examples with a synthetic target. Confirm no Git repository contains a new user-specific config. See the [Wave 9 verification record](plan.md#wave-9-verification).

### Checkpoint D — CI and local policy

- [x] Verify optional status reporting on GitHub in all four repos and verify the local Antigravity hook. Inspect existing workflows for collateral changes. Wave 11 confirmed optional passing and failing statuses. Wave 9 recorded the local hook. Existing Scraper CI remained in place.

## Task 13 — Run the verification matrix

> **Model:** `gemini-4-neon` (Antigravity) | **Effort:** `high`
> **Reason:** End-to-end four-repo re-execution and exact verification matrix compilation across all local, SAST, audit, diff-gate, test, build, and CI checks.

**Dependencies** — 10a, 10b, 10c, and 12 to gather results, 11 for rollout completion. **Scope** — Reporting. **Files** — Quality-gates verification record in the issue or linked implementation PRs.

Capture exact commands, output, exit codes, clean checks, pre-existing violations per tool and repository, and verification blockers. Include Lefthook results and timings, the two temporary fixture results and cleanup, Biome, ESLint, the actual TypeScript project check, Knip, Ruff lint and format, Pyright, Vulture, dependency audits, Opengrep, tracked source-comments, the PR diff gate, and PR test and build results.

- [x] Re-run the [module verification commands](../QUALITY-GATES-CAPABILITY-MAP.md) and existing regression checks. Confirm optional CI reporting in all four repos and fixture cleanup before declaring the rollout complete. See the [Wave 12 verification record](plan.md#wave-12-verification) and the [Task 13 matrix in #31](https://github.com/ScrapyInc/Scrapy-API/issues/31#issuecomment-8014824166).

---

# Parallel hybrid name search checklist

Use the [implementation plan](plan.md) for architecture and tradeoffs. Run commands from Scrapy-API with Node 24. For every task run npm run typecheck and npm run build, then verify the stated behavior at runtime.

## Task 1 — Test catalog visibility across short reads

> **Primary Model:** `opencode/deepseek-v4.1-flash-free` | **Effort:** `max`
> **Primary Reason:** Validate snapshot reuse against the refresh writer and a single-transaction reference. Record ranking parity, latency, pool waits, false mismatches, and the consistency decision.
> **Fallback Model:** `gpt-6.2-sol` | **Effort:** `high`
> **Fallback Reason:** Reproduce the baseline and check refresh visibility, false mismatches, and snapshot overhead before choosing the consistency strategy.

Establish the sequential baseline and test the proposed snapshot guard on the disposable Postgres fixture before relying on it.

**Dependencies** — None. **Scope** — S. **Files** — test/integration/catalog.test.ts and tasks/plan.md.

**Acceptance criteria**

- [x] Record baseline product order, RRF scores, request p50/p95 and pool waits for one and two phrases with fixed remote delays.
- [x] Use two clients to test stable data, unrelated commits, an in-flight writer and the actual catalog replacement operation between reads. Verify the guard never reuses stale rows. Document any unsupported write patterns.
- [x] Measure snapshot query cost and false mismatches. Record the consistency decision and fallback from the plan before Task 4.

**Verification**

- [x] Run `node --experimental-strip-types --test test/integration/catalog.test.ts`. Inspect returned prices and compare both reads with a single-transaction reference.

## Task 2 — Batch the keyword phrases

> **Primary Model:** `nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b` | **Effort:** `high`
> **Primary Reason:** High effort covers scoped UNION ALL branches, per-phrase scoring parity and query plan analysis.
> **Fallback Model:** `gpt-6-luna` | **Effort:** `medium`
> **Fallback Reason:** The existing scorer and fixture comparisons bound the SQL grouping and reader changes.

Route local name lookup through one parameterized candidate query for the ordered phrase set. Reuse the scorer and support existing catalog readers.

**Dependencies** — 1. **Scope** — M. **Files** — src/search/candidates.ts, src/db/catalog.ts, test/unit/catalog.test.ts, test/integration/catalog.test.ts.

**Acceptance criteria**

- [x] A distinct alternative uses one candidate statement. Missing or identical alternatives run a single lookup. Preserve country and chain filters on every selection.
- [x] Compare both ranked lists with individual lookups for empty groups, overlaps, exact codes, normalized names and token matches. Keep internal ordinals out of product data.
- [x] Retain keyword-only, rerank-only and SKU behavior. Check the query plan for broad and narrow searches with no early cutoff.

**Verification**

- [x] Run `node --experimental-strip-types --test --test-concurrency=1 test/unit/catalog.test.ts test/integration/catalog.test.ts test/contract/search.test.ts`. Inspect statement counts and EXPLAIN output.

## Task 3 — Overlap semantic requests for both phrases

> **Primary Model:** `nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b` | **Effort:** `high`
> **Primary Reason:** High effort covers reverse completion, cumulative timing and semantic failure attribution.
> **Fallback Model:** `gpt-6-luna` | **Effort:** `medium`
> **Fallback Reason:** Reuse the existing per-phrase pipeline and verify concurrent starts with deterministic deferred tests.

Invoke searchVectors concurrently per phrase. Keep each embedding and its own similarity request together.

**Dependencies** — 1. **Scope** — M. **Files** — src/search/hybrid-search.ts, test/unit/semantic-search.test.ts, test/unit/search-trace-capture.test.ts, test/contract/search.test.ts.

**Acceptance criteria**

- [x] With deferred embeddings, prove both start before either resolves. Release the alternative first and verify its Zilliz call starts while q is blocked.
- [x] Preserve phrase order, vector rank, per-phrase timeout and cumulative semantic duration under reverse completion.
- [x] Verify one request per distinct phrase, zero calls on ineligible paths and a semantic 503 on failure. A failed embedding never starts its own vector lookup.

**Verification**

- [x] Run `node --experimental-strip-types --test test/unit/semantic-search.test.ts test/unit/search-trace-capture.test.ts test/contract/search.test.ts`. Check the event sequence without elapsed-time assertions.

## Checkpoint A — Retrieval parity

- [x] Run `npm test` and `npm run build`. Compare both phrase lists to the baseline.
- [x] Review snapshot safety and cost against the country-search spec. Resolve any discrepancy before relying on cross-transaction reuse.

## Task 4 — Resolve vector hits in one consistent catalog read

> **Primary Model:** `opencode/deepseek-v4.1-flash-free` | **Effort:** `max`
> **Primary Reason:** Apply the verified snapshot strategy while preserving hit order, bigint precision and ready-product scope through the join.
> **Fallback Model:** `gpt-6.2-sol` | **Effort:** `high`
> **Fallback Reason:** Check ordered SQL hydration against refresh races, rollback and client release paths.

Implement the verified consistency strategy and resolve both phrases in one ordered SQL statement. Test the catalog helper independently before wiring concurrent orchestration.

**Dependencies** — 1, 2. **Scope** — M. **Files** — src/db/catalog.ts, src/search/candidates.ts, test/unit/catalog.test.ts, test/integration/catalog.test.ts.

**Acceptance criteria**

- [x] Reconstruct separate lists from phrase and hit ordinals even when products disappear, IDs repeat or one phrase has zero hits. Preserve bigint precision and ready-product scope.
- [x] Skip hydration for zero hits. For changed visibility, load authoritative keywords in the hydration snapshot once. Verify no mixed-version products or duplicate votes.
- [x] Release clients after success and rollback. Never wait on an upstream service while holding a database transaction.

**Verification**

- [x] Run `node --experimental-strip-types --test --test-concurrency=1 test/unit/catalog.test.ts test/integration/catalog.test.ts`. Repeat the writer test with the production helper and verify client release.

## Task 5 — Join the two flows before RRF

> **Primary Model:** `gpt-6.2-sol` | **Effort:** `high`
> **Primary Reason:** Join keyword and semantic retrieval before RRF and verify ranking parity, first and late failures, client cleanup, and stable persisted traces across both routes.
> **Fallback Model:** `gemini-4-neon` | **Effort:** `xhigh`
> **Fallback Reason:** Verify branch overlap and result parity across both routes with deferred-operation tests, then assert failure attribution, client cleanup, and persisted trace stability.

Launch keyword and semantic work together after validation. Collect results in phrase order and update tests that assume semantic work always finishes before the catalog opens.

**Dependencies** — 3, 4. **Scope** — M. **Files** — src/search/hybrid-search.ts, test/contract/search.test.ts, test/contract/playground.test.ts, test/unit/search-trace-capture.test.ts, test/integration/search-trace-pg.test.ts.

**Acceptance criteria**

- [x] Hold keyword and both embedding operations pending and prove all three started. Complete them in either order. RRF and reranking wait for authoritative lists and eligible live results.
- [x] Match baseline candidate counts, phrase ranks, shortlist, passages and final products across both routes. Cover invalid input, SKU, keyword-only, rerank-only, mixed, live-only and empty cases.
- [x] Exercise first and late failures in both branches. Preserve 503 attribution, stable partial traces and rerank fallback. Verify no unhandled rejections or leaked clients.

**Verification**

- [x] Run `npm run test:contract` and `node --experimental-strip-types --test --test-concurrency=1 test/unit/search-trace-capture.test.ts test/integration/search-trace-pg.test.ts`. Inspect persisted success and failure records after delayed siblings finish.

## Checkpoint B — End-to-end correctness

- [x] Run `npm test`, `npm run test:integration` and `npm run build`. Confirm the Postgres tests executed.
- [x] Review both routes with q alone and a distinct alternative. Check deterministic results, actual overlap and consistent prices during refresh.

## Task 6 — Measure latency under load

> **Primary Model:** `opencode/deepseek-v4.1-flash-free` | **Effort:** `high`
> **Primary Reason:** Design controlled load runs and distinguish overlapping stage durations from end-to-end latency regressions.
> **Fallback Model:** `gpt-6-luna` | **Effort:** `high`
> **Fallback Reason:** Instrument both branches across five files and interpret pool saturation, rereads and tail latency.

Instrument each branch and compare the complete request against Task 1 under identical fixtures and upstream delays.

**Dependencies** — 5. **Scope** — M. **Files** — src/search/hybrid-search.ts, src/search/semantic-search.ts, src/server.ts, test/unit/search-trace-capture.test.ts, tasks/plan.md.

**Acceptance criteria**

- [x] Record branch wall time, embedding, Zilliz, keyword, hydration and reread events. Preserve existing trace fields, redaction and stage timing definitions.
- [x] Repeat warm runs with one and two phrases, unequal embedding delays, concurrent requests above the four-client pool size and catalog writes. Record sample sizes, p50/p95, waits, rereads and error counts.
- [x] Demonstrate lower two-phrase latency with identical results on stable data. Investigate one-phrase or tail regressions and upstream throttling before rollout.

**Verification**

- [x] Run `npm run test:unit`. Compare structured timings against the controlled request timeline and record before/after results in the plan.

## Final checkpoint — Ready for review

- [x] Run `npm run typecheck`, `npm run lint`, `npm test`, `npm run test:integration` and `npm run build`.
- [x] Review measured latency, refresh correctness, credentials redaction, rollback and the workspace Definition of Done. Record any unverified deployment assumptions.

---

## Completed work from earlier plans

# Stage 0 — Shared Infrastructure Task List

## Phase 1: Configuration & Validation

- [x] **Task 1: Extend configuration with new required variables**
  - Add `SERVICE_DATABASE_URL`, `REDIS_URL`, `API_KEY_PEPPER` to `AppConfig` interface
  - Update `loadConfig()` to validate and parse new variables
  - Add validation for Redis URL format and API_KEY_PEPPER minimum length
  - Update `.env.example` with new variables
  - **Files:** `src/config.ts`, `.env.example`
  - **Tests:** `test/unit/config.test.ts`

- [x] **Task 2: Create service database pool factory**
  - Add `createServicePool()` function in `src/db/pool.ts` (or new `service-pool.ts`)
  - Reuse existing pool configuration patterns (SSL, timeouts, connection limits)
  - Configure pool size appropriate for Neon free tier (max: 4)
  - **Files:** `src/db/pool.ts`
  - **Tests:** `test/unit/pool.test.ts`

## Phase 2: Database Schema & Service Layer

- [x] **Task 3: Create service database schema types**
  - Define TypeScript interfaces for: `User`, `ApiKey`, `Tier`, `CreditBalance`, `CreditTransaction`
  - Create `src/db/service/types.ts` for shared types
  - Define `ServiceStore` interface mirroring `CatalogStore` pattern
  - **Files:** `src/db/service/types.ts`
  - **Tests:** None (types only)

- [x] **Task 4: Implement service database schema (SQL)**
  - Create `src/db/service/schema.sql` with all tables from spec:
    - `users`, `api_keys`, `tiers`, `credit_balances`, `credit_transactions`
    - Indexes and constraints as specified
    - Seed data for tiers
  - Include reserved columns for `api_key_restrictions` (unused until future feature)
  - **Files:** `src/db/service/schema.sql`
  - **Tests:** None (SQL file)

- [x] **Task 4b: Create migration script**
  - Add `scripts/migrate.ts` that reads `schema.sql` and executes against `SERVICE_DATABASE_URL`
  - Add `npm run migrate` script to package.json
  - Script should be idempotent (safe to run multiple times)
  - **Files:** `scripts/migrate.ts`, `package.json`
  - **Tests:** Manual verification

- [x] **Task 5: Create service store implementation**
  - Implement `PgServiceStore` class in `src/db/service/store.ts`
  - Follow `PgCatalog` pattern with `withSnapshot()` method
  - Provide basic CRUD operations for platform tables
  - Handle connection lifecycle and error mapping
  - **Files:** `src/db/service/store.ts`
  - **Tests:** `test/integration/service-db.test.ts`

## Phase 3: Redis Integration

- [x] **Task 6: Add Redis client and connection management**
  - Add `ioredis` dependency
  - Create `src/db/redis.ts` with `createRedisClient()` function
  - Implement connection validation at startup
  - Export `RedisClient` type for dependency injection
  - **No Redis in tests** — mock Redis client for unit tests; integration tests skip Redis (future work)
  - **Files:** `src/db/redis.ts`, `package.json`
  - **Tests:** `test/unit/redis.test.ts` (mocked)

## Phase 4: Health Checks & Startup Validation

- [x] **Task 7: Extend health check to verify all dependencies**
  - Update `readyCheck` in `src/server.ts` to check:
    - Catalog DB (`SELECT 1`)
    - Service DB (`SELECT 1`)
    - Redis (`PING`)
  - Return 503 with `Retry-After: 5` when any check fails
  - Update `registerReady` in `src/routes/health.ts` if needed
  - **Files:** `src/server.ts`, `src/routes/health.ts`
  - **Tests:** `test/unit/health.test.ts` or `test/contract/health.test.ts`

- [x] **Task 8: Add startup validation for service DB and Redis**
  - Modify `src/server.ts` to validate service DB and Redis connectivity on startup
  - Fail loudly (exit with error) if either is unreachable
  - Log clear error messages for each failure case
  - **Files:** `src/server.ts`
  - **Tests:** Manual verification

## Phase 5: Wiring & Integration

- [x] **Task 9: Wire service store and Redis into app**
  - Update `BuildAppOptions` interface in `src/app.ts` to accept optional `serviceStore` and `redis`
  - Pass service store and Redis through to routes that need them (future stages)
  - Update `src/server.ts` to create and pass service pool, service store, and Redis client
  - **Files:** `src/app.ts`, `src/server.ts`
  - **Tests:** `test/unit/health.test.ts` (integration)

## Phase 6: Testing

- [x] **Task 10: Unit tests for configuration validation**
  - Test new config variables in `test/unit/config.test.ts`
  - Test validation of `SERVICE_DATABASE_URL`, `REDIS_URL`, `API_KEY_PEPPER`
  - Test missing/invalid cases
  - **Files:** `test/unit/config.test.ts`

- [x] **Task 11: Unit tests for pool factories**
  - Test `createServicePool()` in `test/unit/pool.test.ts` (or new test file)
  - Test SSL configuration for remote Neon
  - Test pool options
  - **Files:** `test/unit/pool.test.ts`

- [x] **Task 12: Unit tests for Redis client**
  - Test `createRedisClient()` in `test/unit/redis.test.ts`
  - Test connection validation
  - **Files:** `test/unit/redis.test.ts`

- [x] **Task 13: Contract tests for health endpoint**
  - Test `/health/ready` returns 200 when all deps healthy
  - Test `/health/ready` returns 503 with `Retry-After: 5` when any dep fails
  - Add to `test/contract/health.test.ts`
  - **Files:** `test/contract/health.test.ts`

- [x] **Task 14: Integration tests with test databases**
  - Create `test/integration/service-db.test.ts` using disposable test database pattern
  - Test service store CRUD operations
  - Test health check integration with real dependencies
  - Follow existing `postgres-server.ts` pattern
  - **Files:** `test/integration/service-db.test.ts`

## Checkpoint: Foundation Complete

- [x] All tests pass (`npm test`)
- [x] Build succeeds (`npm run build`)
- [x] Type checking passes (`npm run typecheck`)
- [x] Linting passes (`npm run lint`)
- [x] Manual verification: health endpoint returns 200 with all deps available

## Stage 1 — Identity & Access (API Keys) — COMPLETE

All Stage 1 tasks implemented and tested:

- Auth routes: signup, login, refresh, create-key, list-keys, revoke-key, rotate-key
- Auth utilities: password hashing (bcrypt cost 12), JWT tokens (15m/30d), API key generation/validation
- Middleware: requireLogin (access token), requireApiKey (API key)
- Unit tests: password (10), tokens (11), api-keys (8), service reader (7), service store (11)
- Contract tests: signup (5), login (4), refresh (4), keys (10)
- All 143 tests pass (40 contract + 103 unit)
