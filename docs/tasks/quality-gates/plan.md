# Implementation plan for Scrapy quality gates

This rollout gives each of the four Scrapy repositories deterministic local and CI checks. GitHub reports the new CI checks as optional PR statuses in all four repos. The existing Antigravity hook stays in the local Windows workspace. [Approved capability map and module specs](../QUALITY-GATES-CAPABILITY-MAP.md) · [Scrapy-API #31](https://github.com/ScrapyInc/Scrapy-API/issues/31)

## Repository inventory for planning

Recheck and publish the implementation inventory before installing tools or editing configuration. These observations establish the working roots and known compatibility constraints.

| Git repository | Tooling root and manager                | Existing checks and entry points                                                                                                             |
| -------------- | --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Scrapy-API     | Git root, npm with Node 24              | ESLint flat config, TypeScript 6.0.3, separate build tsconfig, Node test runner, Fastify server, billing worker, migrations and docs scripts |
| Scrapy-Dev     | Git root, npm                           | Oxlint, Prettier, TypeScript 7.0.x solution config, Vite, Vitest, Astryx theme tooling, and serverless `functions/` routes                   |
| Scrapy-Evals   | Git root, pip and Python 3.12           | Hatchling, Ruff in `pyproject.toml`, pytest, and package console entry point                                                                 |
| Scrapy-Scraper | `services/ingestor`, uv and Python 3.12 | Hatchling, Ruff, pytest, `uv.lock`, existing CI and setup action, and a scheduled refresh workflow                                           |

All four repositories have `main` as the default branch and tracked language sources under `src/` or a nested `src/`. No Tailwind package appeared in the inspected frontend manifest and lockfile. Recheck workspace and generated assets during the full inventory. The local workspace already contains an Antigravity hook declaration and the target script exists.

## Implementation decisions

- Keep language configurations in their owning repos. Use npm in the JavaScript repos and uv in the Python repos. The Python repos get a small, locked Node tooling package only where needed for the checker, hooks, and CI.
- Migrate Evals to a native `uv.lock` covering runtime, dev, and transitive packages for Python 3.12. Use a pinned uv version and `uv sync --locked --extra dev` locally and in CI, and update the Evals setup instructions. Scrapy-Scraper uses its existing uv lock.
- Keep Scrapy-Dev's application compiler. If strict ESLint remains incompatible after testing supported toolchains, report it as blocked in #31 and continue with the supported checks and later phases. Keep the full ESLint rules and verification requirement open.
- Make Biome the formatter in Scrapy-Dev. Remove Prettier and Oxlint, keep the `npm run format` entry point, and carry the explicit React checks into Biome.
- Keep one stable scanner contract for both execution modes. Prove behavior with disposable fixtures and cross-platform Git paths before connecting the hook or workflow. Use the index in the hook path so partially staged files cannot mask violations.
- Keep Lefthook parallel for independent groups and serialize commands that read or rewrite the same staged content. Preserve both the intended index and unstaged changes.
- Aim for about five seconds for a representative small pre-commit run in each repo. Record total and per-job times, and review slow jobs while keeping checks active. [Lefthook spec](../SPEC-pre-commit.md)
- Use the existing Scrapy-Dev build-mode typecheck so referenced projects actually run. Reuse Scrapy-Scraper's CI environment setup where applicable. Retain existing protections, checks, and existing Ruff `UP` rules.
- Use reviewed pinned versions, fixed CI check names, and PR base/head validation. Verify that passing and failing CI results appear as optional PR checks in all four repos. Keep the Antigravity path local and preserve other hook entries.
- Pin external Actions and reusable workflows used by the new CI workflows to reviewed, full 40-character commit SHAs. [CI spec](../SPEC-ci-enforcement.md)
- Cancel superseded runs for the same PR in each new workflow. Give each push to `main` its own group so it can finish. [CI spec](../SPEC-ci-enforcement.md)
- Cap each new CI job at 15 minutes and record any timeouts in the verification results. [CI spec](../SPEC-ci-enforcement.md)
- Cache npm and uv downloads by the matching committed lockfile. Verify the locked install on cold and warm runs. [CI spec](../SPEC-ci-enforcement.md)
- Run pinned `actionlint` in all four repos to catch GitHub Actions YAML and expression errors. Reuse Scrapy-Scraper's existing invocation. [CI spec](../SPEC-ci-enforcement.md)
- Run dependency audits in CI from the committed dependency sets. Use `npm audit --audit-level=high` in Scrapy-API and Scrapy-Dev, and pinned `pip-audit` in Scrapy-Evals and Scrapy-Scraper. Report audit failures as optional checks and include existing findings in the baseline. [CI spec](../SPEC-ci-enforcement.md)
- Run pinned Opengrep as an optional CI check in each repo. Scan the full first-party source with reviewed, committed rules so data flows through unchanged helper files remain visible. Verify cross-file detection for both stacks and record existing findings in the baseline. [CI spec](../SPEC-ci-enforcement.md)
- Run the existing test suites and verify builds as optional PR checks in Scrapy-API, Scrapy-Dev, and Scrapy-Evals. Use Scrapy-Scraper's existing PR workflow for its test and build coverage. [CI spec](../SPEC-ci-enforcement.md)

## Phase order and task index

| Phase                            | Required work                                                                                                                                                                                                                                                                                         | Depends on                                                                                              |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| 1 · Inventory                    | [01](todo.md#task-01--publish-the-inventory)                                                                                                                                                                                                                                                          | —                                                                                                       |
| 2 · JS/TS                        | [02](todo.md#task-02--resolve-supported-javascript-tooling), [03](todo.md#task-03--wire-scrapy-api-language-gates), [04](todo.md#task-04--wire-scrapy-dev-language-gates)                                                                                                                             | Phase 1                                                                                                 |
| 3 · Python                       | [05](todo.md#task-05--wire-scrapy-evals-language-gates), [06](todo.md#task-06--wire-scrapy-scraper-language-gates)                                                                                                                                                                                    | Phase 2 supported checks and any Scrapy-Dev ESLint blocker recorded                                     |
| 4 · Source comments and Lefthook | [07](todo.md#task-07--prove-the-source-checker-contract), [08](todo.md#task-08--integrate-the-checker-into-each-repo), [09](todo.md#task-09--install-and-verify-lefthook)                                                                                                                             | Phase 3                                                                                                 |
| 5 · CI and local hook            | [10a](todo.md#task-10a--author-quality-check-workflows), [10b](todo.md#task-10b--verify-scrapy-api-and-scrapy-dev-ci), [10c](todo.md#task-10c--verify-scrapy-evals-and-scrapy-scraper-ci), [11](todo.md#task-11--verify-optional-pr-checks), [12](todo.md#task-12--verify-the-local-antigravity-hook) | Phase 4                                                                                                 |
| 6 · Mandatory verification       | [13](todo.md#task-13--run-the-verification-matrix)                                                                                                                                                                                                                                                    | Start after workflow and local-hook setup. Verify each repo's CI reporting before declaring completion. |

Within a phase, equivalent per-repo tasks can run independently once shared choices are agreed. Keep changes across the four Git repositories separate. The local Antigravity verification can run independently of CI once Phase 5 begins.

## Rollout risks and unresolved prerequisites

| Finding                                                                       | Impact                                                              | Resolution or escalation                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eslint-plugin-import@2.32.0` excludes ESLint 10 from its declared peer range | Scrapy-API uses ESLint 10.14.0                                      | Use the approved `eslint-plugin-import-x@4.20.4` in Scrapy-API. Verify the circular-import and duplicate-import rules with real TypeScript resolution.                                                                                                                                                      |
| `typescript-eslint@8.77.0` requires TypeScript below 6.1                      | Scrapy-Dev uses TypeScript 7.0.x                                    | Test a supported parser/tooling compiler separately from the app compiler. Confirm project-reference resolution and type-aware rule behavior. If no supported setup works, report attempted versions, commands, and diagnostics in #31, preserve the app compiler, and continue with the supported rollout. |
| The first full scan exposes existing debt                                     | Initial rollout can fail checks even with correct configuration     | Publish exact outputs and per-tool counts. Keep gates strict. If remediation exceeds tooling scope, record the blocker and obtain direction before changing application code.                                                                                                                               |
| Orin uses PR history and an external npm Git reference                        | Missing history or a moving revision can make the result unreliable | Review and pin a commit, use reproducible checkout inputs, and verify both positive and negative PR fixtures.                                                                                                                                                                                               |

Record command, working directory, tool version, exact output, exit code, pre-existing violation count, and whether verification executed or was blocked. Keep raw output reproducible and summarize counts without losing diagnostics. Exercise the existing regression commands indicated in each module spec and report dependency-bound tests separately. Apply the workspace Definition of Done before handing off implementation.

## Execution Waves & Worktree Plan

Use one HQ worktree per Git repository on `feat/quality-gates`. Keep the four primary checkouts read-only on `main`. Create each task worktree from the preceding green gate commit in the owning repo. Completed tasks 02, 03, 04, and 07 ran on `gpt-6.2-sol`. Remaining tasks 10a and 13 use Antigravity `gemini-4-neon` at high effort (`thought_level=high`). Task 11 uses `gpt-6.2-sol` at high effort. Tasks 05, 08, 09, 10b, and 10c use `opencode/deepseek-v4.1-flash-free`. Tasks 05 and 08 use Antigravity `gemini-helium` with `thought_level=xhigh` as the fallback. Tasks 09, 10b, and 10c keep `google/gemini-3.1-pro-preview` at high effort as the fallback. Task 10 is split into 10a, 10b, and 10c.

### Worktree assignments

| Wave | Task ID | Model + Effort                                         | Fallback Model + Effort                | Dependencies          | Touched Files                                                                                                                                                    | Parallel Worktree Notes                                                                               |
| ---- | ------- | ------------------------------------------------------ | -------------------------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| 1    | 01      | `nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b` · high | —                                      | None                  | None (read-only inventory)                                                                                                                                       | `qg/t01-inventory` Inspect all four repos. Publish before any install.                                |
| 2    | 02      | `gpt-6.2-sol` · high                                   | —                                      | 01                    | Scrapy-API and Scrapy-Dev `package.json`, `package-lock.json`, optional lint-tool manifest and lockfile                                                          | `qg/t02-js-tooling` Resolve peers in both JS repos. Record any Scrapy-Dev ESLint block in #31.        |
| 3    | 03      | `gpt-6.2-sol` · high                                   | —                                      | 02                    | Scrapy-API `biome.jsonc`, `eslint.config.js`, `eslint.config.mjs`, `knip.json`, `package.json`, `package-lock.json`                                              | `qg/t03-api-gates` First JS end-to-end path.                                                          |
| 4    | 04      | `gpt-6.2-sol` · high                                   | —                                      | 02, 03                | Scrapy-Dev `biome.jsonc`, `package.json`, `package-lock.json`, `.prettierrc.json`, `.oxlintrc.json`, `eslint.config.mjs`, `knip.json`, optional tooling tsconfig | `qg/t04-dev-gates` Roll the API pattern into Dev after Checkpoint A.                                  |
| 5    | 05      | `opencode/deepseek-v4.1-flash-free` · high             | `gemini-helium` · xhigh (Antigravity)  | 04                    | Scrapy-Evals `pyproject.toml`, `uv.lock`, `pyrightconfig.json`, setup docs, pip install entry points                                                             | `qg/t05-evals` Parallel with 06. Different Git repo.                                                  |
| 5    | 06      | `nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b` · high | —                                      | 04                    | Scrapy-Scraper `services/ingestor/pyproject.toml`, `services/ingestor/uv.lock`, `services/ingestor/pyrightconfig.json`                                           | `qg/t06-scraper` Parallel with 05. Different Git repo.                                                |
| 6    | 07      | `gpt-6.2-sol` · high                                   | —                                      | 05, 06                | `scripts/no-src-comments.mjs`, optional `scripts/check_py_comments.py`, checker tests or disposable fixtures                                                     | `qg/t07-checker` Prove the shared scanner contract before copying it.                                 |
| 7    | 08      | `opencode/deepseek-v4.1-flash-free` · high             | `gemini-helium` · xhigh (Antigravity)  | 07                    | Per-repo `scripts/no-src-comments.mjs`, optional `scripts/check_py_comments.py`, Node tooling manifest and lockfile                                              | `qg/t08-checker-rollout` One worktree per Git repo after the contract is proven. Merge independently. |
| 8    | 09      | `opencode/deepseek-v4.1-flash-free` · high             | `google/gemini-3.1-pro-preview` · high | 08                    | Per-repo `lefthook.yml` and a narrow staged helper if required                                                                                                   | `qg/t09-lefthook` One worktree per Git repo. Same-repo overlap with 08 is sequential.                 |
| 9    | 10a     | `gemini-4-neon` · high (Antigravity)                   | —                                      | 09                    | Per-repo `.github/workflows/quality-gates.yml`, Opengrep rules, setup action if reused                                                                           | `qg/t10a-ci-author` One worktree per Git repo. Parallel with 12.                                      |
| 9    | 12      | `nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b` · low  | —                                      | 09                    | Workspace `.agents/hooks.json` only if a defect is found                                                                                                         | `qg/t12-hook` Workspace-local. No Git repo files. Parallel with 10a.                                  |
| 10   | 10b     | `opencode/deepseek-v4.1-flash-free` · high             | `google/gemini-3.1-pro-preview` · high | 10a                   | None, except disposable JS CI fixtures                                                                                                                           | `qg/t10b-js-ci` Parallel with 10c. Scrapy-API and Scrapy-Dev only.                                    |
| 10   | 10c     | `opencode/deepseek-v4.1-flash-free` · high             | `google/gemini-3.1-pro-preview` · high | 10a                   | None, except disposable Python CI fixtures                                                                                                                       | `qg/t10c-py-ci` Parallel with 10b. Scrapy-Evals and Scrapy-Scraper only.                              |
| 11   | 11      | `gpt-6.2-sol` · high                                   | —                                      | 10b, 10c              | None                                                                                                                                                             | `qg/t11-pr-status` Live optional-status verification. Close disposable PRs.                           |
| 12   | 13      | `gemini-4-neon` · high (Antigravity)                   | —                                      | 10a, 10b, 10c, 11, 12 | Issue or PR verification record                                                                                                                                  | `qg/t13-matrix` Compile exact outputs after CI and hook evidence exist.                               |

### Dependencies and serialization rationale

The critical path is **01 → 02 → 03 → 04 → 05/06 → 07 → 08 → 09 → 10a → 10b/10c → 11 → 13**. Task 12 joins after 09 and must finish before 13. Tasks 03 and 04 share no files, but 04 consumes the Scrapy-API gate pattern from 03. Tasks 05 and 06 both wait on 04 and then run in separate Python repos. Tasks 10b and 10c wait on 10a and then verify the JS and Python repos separately. Tasks 08, 09, and 10a are one checklist ID each, yet they edit independent Git repositories, so each repo can use its own worktree after the shared predecessor is green.

**Hard shared-file serializations**

- Scrapy-API `package.json` / `package-lock.json`: 02 then 03 then 08.
- Scrapy-Dev `package.json` / `package-lock.json`: 02 then 04 then 08.
- Python Node tooling manifests: 08 then 09.
- Per-repo workflow and hook files stay inside 09 or 10a.

**Soft overlaps** — Wave 5 has disjoint write sets. Wave 9 has disjoint write sets: Task 10a edits GitHub workflows in the four repos, Task 12 edits only the workspace hook file. Merge 10a's four repo branches independently, then record 12. Wave 10 has disjoint write sets: 10b covers the JS repos and 10c covers the Python repos. There is no same-wave `package.json` append across 10a and 12.

### Wave gates

Run each task's verification in its worktree before merging. At every gate, merge into `feat/quality-gates` in the owning HQ worktree, then run that repo's existing regression commands plus the gate checks below. Branch the next wave only from a passing integration commit. Do not suppress baseline findings.

1. **Wave Gate 1** — Merge `qg/t01-inventory`. Confirm the published inventory covers all four scopes, existing CI, Tailwind, and generated paths.
2. **Wave Gate 2** — Merge `qg/t02-js-tooling`. Confirm `npm ci` and peer listings. If Scrapy-Dev strict ESLint is blocked, record attempted versions and diagnostics in #31 before continuing.
3. **Wave Gate 3 · Checkpoint A** — Merge `qg/t03-api-gates`. Run Scrapy-API `npm run lint`, typecheck, `npm run deadcode`, `npm run check:all`, `npm test`, and `npm run build`. Compare effective rules with the JS spec.
4. **Wave Gate 4 · Checkpoint B start** — Merge `qg/t04-dev-gates`. Run Scrapy-Dev format idempotency, `tsc -b --noEmit`, Knip, tests, and build. If ESLint is blocked, verify the supported JS checks independently.
5. **Wave Gate 5 · Checkpoint B** — Merge `qg/t05-evals` and `qg/t06-scraper`. Confirm locked installs and the Python spec commands in both repos. Review incompatible dependencies before Phase 4.
6. **Wave Gate 6** — Merge `qg/t07-checker`. Confirm the inside-`src/` comment fixture exits 1 and the outside-`src/` fixture exits 0, then delete both fixtures.
7. **Wave Gate 7** — Merge each repo's `qg/t08-checker-rollout`. Run `node scripts/no-src-comments.mjs --all` from all four Git roots.
8. **Wave Gate 8 · Checkpoint C** — Merge each repo's `qg/t09-lefthook`. Confirm rejected and clean staged runs, unstaged-hunk preservation, and recorded timings.
9. **Wave Gate 9** — Merge each repo's `qg/t10a-ci-author` and record `qg/t12-hook`. Confirm SHA pins, concurrency, timeouts, cache config, actionlint, Opengrep rules, and the local hook.
10. **Wave Gate 10** — Record `qg/t10b-js-ci` and `qg/t10c-py-ci`. Confirm live cache reuse, audits, Orin diffs, concurrency cancellation, Opengrep fixtures, and PR test/build coverage in the matching repos.
11. **Wave Gate 11 · Checkpoint D** — Merge `qg/t11-pr-status` evidence. Confirm passing and failing optional statuses in all four repos and closed disposable PRs.
12. **Wave Gate 12** — Merge `qg/t13-matrix`. Re-run the module verification commands and confirm fixture cleanup before declaring the rollout complete.

### Wave 3 verification

Scrapy-API integrated Biome and Knip in `18fdec8` and strict ESLint in `3833052`. The locked TypeScript 6.0.3 and ESLint 10.14.0 toolchain ran on Node 24.14.0 and npm 11.9.0.

| Command                                             | Exit | Result                                                                                                      |
| --------------------------------------------------- | ---- | ----------------------------------------------------------------------------------------------------------- |
| `CI=true npm ci --strict-peer-deps --no-audit`      | 0    | Installed 237 packages from the existing lockfile                                                           |
| `npx biome check . --reporter=summary --colors=off` | 1    | 272 files, 757 errors, 5 warnings, and 2 infos. Six formatting errors were in ignored workspace-local specs |
| `npx eslint --max-warnings 0 . --format json`       | 1    | 249 files, 3,331 errors, 25 warnings, zero fatal or project-service errors                                  |
| `npm run deadcode`                                  | 1    | 2 unused dev dependencies, 32 unused exports, and 46 unused exported types                                  |
| `npm run lint` and `npm run check:all`              | 1    | Both reached Biome and returned its failure. The individual gates were run separately                       |
| `npm run typecheck` and `npm run build`             | 0    | Both passed                                                                                                 |
| `npm run test:unit`                                 | 0    | 507 passed, zero failures or skips                                                                          |

Effective ESLint configuration showed project-service linting on server, scripts, and tests and project-free linting on JavaScript tooling. Clean fixtures exited 0 and violating fixtures exited 1. The native unused-disable rule caught the directive that the comments plugin missed, and the approved import plugin caught cycles and duplicate imports. No application code was edited. Full `npm test` coverage still needs a tracked-only checkout and disposable PostgreSQL and Redis services. Carry that verification into Task 10b.

### Wave 4 verification

Scrapy-Dev integrated the Biome migration and Knip configuration in `aa2d213`. Application sources, tests, Vite and Vitest config, and retained dependency versions stayed unchanged.

| Command                                                                | Exit   | Result                                                                                                                         |
| ---------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `CI=true npm ci --strict-peer-deps`                                    | 0      | Installed 316 packages. The existing audit baseline was 7 high and 1 critical findings                                         |
| `npm run format` twice in a tracked-only snapshot                      | 0 both | Biome formatted 78 files. The first pass fixed 43 files and the second pass applied zero fixes                                 |
| `npx biome check . --reporter=summary --colors=off` and `npm run lint` | 1 both | 78 files, 107 errors, 8 warnings, and 1 info                                                                                   |
| `npm run typecheck` and `npx tsc -b --noEmit`                          | 0 both | The app and tooling references checked successfully. A fixture produced a type error in each reference                         |
| `npm run deadcode` and `npx knip`                                      | 1 both | 1 unused dev dependency, 8 unused exports, and 16 unused exported types. A temporary unused export raised the count to 9       |
| `npm run check:all`                                                    | 1      | The first Biome failure ended the command. Each remaining check also ran independently                                         |
| `npm test`                                                             | 0      | All 170 tests passed across 17 files in the snapshot, including 15 loopback mock API tests                                     |
| `npm run build`                                                        | 0      | Production build passed with the existing Vite chunk-size warning. The delegate verified all 24 output hashes against the base |

Biome flagged conditional Hooks and invalid React Refresh exports and accepted Vite constant exports. The Markdown fixture formatted tables and fenced code. The enabled HTML formatter handled `index.html`. The six generated Astryx files kept their hashes. The old Oxlint run also warned on `react(set-state-in-effect)` and a generated triple-slash reference. Those diagnostics were absent in the Biome run.

Strict ESLint remains blocked for Scrapy-Dev. The fixture install with ESLint 10.14.0, TypeScript 7.0.2, and typescript-eslint 8.77.0 returned `ERESOLVE`. Both 8.77.0 and the tested alpha require TypeScript below 6.1. The earlier TypeScript 6 tooling probe left tests and serverless code outside project-service coverage. Carry the block into Tasks 09 and 10b.

### Wave 5 verification

Scrapy-Evals integrated its native Python 3.12 lock in `5ec033e`. Locked install, lint, typing, dead-code checks, and builds were verified using uv 0.13.6 on Windows and Linux. Scrapy-Scraper integrated its nested lock update in `ecc4067` and narrowed Vulture's generated-directory exclusions in `5e0f97c`. Scrapy-Scraper was verified on Windows with Python 3.12.15 and uv 0.13.6. Its verification included the existing `probe` extra.

| Command in the locked environment                                 | Scrapy-Evals                                                                                                                    | Scrapy-Scraper                                              |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `uv lock --check`, `uv sync --locked --extra dev`, `uv pip check` | Exit 0. 39 resolved, 39 installed on Windows and 37 on Linux                                                                    | Exit 0. 33 resolved and installed with `--extra probe`      |
| `ruff check .`                                                    | Exit 1. 46 errors                                                                                                               | Exit 1. 129 errors                                          |
| `ruff format --check .`                                           | Exit 0. 24 files already formatted                                                                                              | Exit 0. 102 files already formatted                         |
| `pyright` bound to the project interpreter                        | Exit 1. 567 errors and no warnings                                                                                              | Exit 1. 5,528 errors, no warnings or unresolved imports     |
| `vulture . --min-confidence 80`                                   | Exit 3. 5 findings                                                                                                              | Exit 3. 4 findings, all in `tests/unit/test_cli.py`         |
| `python -m build --no-isolation`                                  | Exit 0. Built wheel and source distribution on both operating systems                                                           | Exit 0. Built wheel and source distribution                 |
| `python -m pytest -ra`                                            | Windows exit 0 with all 137 passing against disposable PostgreSQL. Linux exit 0 with 134 passing and 3 database-dependent skips | Exit 1. 703 passed and 20 failed with disposable PostgreSQL |

The installed `scrapy-evals --help` entry point exited 0 on both operating systems. The Ruff fixtures verified the assertion exception in `tests/**`. Pyright flagged a missing import, an unawaited coroutine, and an unnecessary type-ignore directive in disposable fixtures. Vulture flagged a 90%-confidence unused import and filtered a 60%-confidence unused function at the 80% threshold. All temporary rule fixtures were removed.

The Scrapy-Scraper test comparison used fresh tracked-only snapshots, the locked `dev` and `probe` extras, Windows Python 3.12.15, and separate disposable PostgreSQL 18.3 clusters. Both the integration commit and base `6cb1af5` collected 723 tests and returned exit 1 with 703 passes and the same 20 failing test IDs. The comparison confirms those failures predate the quality-tool changes.

### Wave 6 verification

Task 07 integrated the checker and Python helper into Scrapy-API in `720a851`. Commit `2d94986` made the helper pass the Ruff rules it will run under in Scrapy-Evals. Verification used Node 24.14.0, TypeScript 6.0.3, and Python 3.12.15 via `--python`.

| Check                                                                                | Observed result                                             |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| `node scripts/no-src-comments.mjs --all`                                             | Exit 1. 232 existing comment diagnostics, zero input errors |
| `node scripts/no-src-comments.mjs --staged` on a clean index                         | Exit 0 with empty output                                    |
| Explicit TS comment plus URL fixture                                                 | Exit 1 with only `src/with space.ts:1: // test`             |
| Explicit Python comment plus URL fixture                                             | Exit 1 with only `pkg/src/example.py:1: # test`             |
| Equivalent outside-source fixtures                                                   | Both exit 0 with empty output                               |
| `npm run typecheck`, `npm run build -- --noEmit`, and `npm run test:unit`            | Exit 0. 507 unit tests passed                               |
| Scoped Biome and ESLint on the JS scanner, Ruff lint and format on the Python helper | Exit 0                                                      |

The delegated run passed 41 CLI fixture checks. The integration rerun passed 16 exact checks covering JSX, regex, templates, Python docstrings and encoding, staged versus unstaged content, deletions, and syntax errors. Disposable fixtures were removed. The API contract suite remains scheduled for Task 10b. On Windows, the installed uv-managed Python 3.12 was not selected by `py -3.12`. Python repo verification and automation need to pass the provisioned interpreter through `--python`.

### Wave 7 verification

| Repo           | Integration commit                            | Full scan exit | Existing violations | Parser or input errors |
| -------------- | --------------------------------------------- | -------------: | ------------------: | ---------------------: |
| Scrapy-API     | Existing checker from `720a851` and `2d94986` |              1 |                 232 |                      0 |
| Scrapy-Dev     | `bb5c78a`, then Knip entry in `de460b2`       |              1 |                  89 |                      0 |
| Scrapy-Evals   | `d11be1d`                                     |              1 |                  65 |                      0 |
| Scrapy-Scraper | `8909a2d`                                     |              1 |                 157 |                      0 |

`npm ci` passed in the three updated worktrees. Evals and Scraper each resolved TypeScript 6.0.3 from their own Node tool lockfile. Dev resolved the 6.0.3 scanner alias while `tsc --version` still reported 7.0.2 on Windows. Dev typecheck and scoped Biome passed. Knip still reported the Wave 4 baseline of 1 unused dev dependency, 8 exports, and 16 types. The API, Evals, and Scraper checker and helper copies have matching Git blob IDs.

The integration rerun used comment-plus-URL fixtures at `src/sample path.tsx` in both JS repos, `src/sample path.py` in Evals, and `services/ingestor/src/sample path.py` in Scraper. Each returned exit 1 with its path, line 1, and only `// test` or `# test`. The same fixtures under `tests/` returned exit 0 with empty output. In each repo `--staged` rejected a staged comment with a clean working-tree copy and passed when the comment was only unstaged. The Python scans used the uv provisioned 3.12 interpreter via `--python`. All temporary fixtures were removed.

### Wave 8 verification

| Repo           | Integration commit | Lefthook time | Wall time | Per-job time                                                                 |
| -------------- | ------------------ | ------------: | --------: | ---------------------------------------------------------------------------- |
| Scrapy-API     | `0ae06b8`          |        6.22 s |    7.27 s | Biome 1.14 s, ESLint 5.03 s, source checker 0.61 s                           |
| Scrapy-Dev     | `83dd694`          |        1.67 s |    2.70 s | Biome 1.12 s, source checker 0.50 s                                          |
| Scrapy-Evals   | `061ff64`          |        2.61 s |    3.67 s | Ruff check 0.17 s, Ruff format 0.16 s, Pyright 2.23 s, source checker 0.76 s |
| Scrapy-Scraper | `a479540`          |        8.53 s |    9.56 s | Ruff check 0.15 s, Ruff format 0.14 s, Pyright 8.19 s, source checker 0.71 s |

Times are from one small staged source add per repo. ESLint and Pyright accounted for the API and Scraper runs above five seconds. Lefthook 2.3.3 was already locked in both JS repos. Evals and Scraper now lock it too, and their locked installs passed.

In standalone fixtures for all four repos, `npx lefthook validate` printed `› all good`, `npx lefthook install` printed `› sync hooks: pre-commit`, and an empty staged run exited 0. Clean commits exited 0. Staged comment commits exited 1 with a single comment diagnostic at line 1 and the prescribed fail text. The delegated checks verified lint and type rejections, safe auto-fix staging, renames, deletions, spaces in paths, and preservation of unrelated edits. With overlapping edits on the same line, the integration rerun returned exit 1 with `conflict while merging unstaged changes` and restored the original index and working tree in all four repos. The fixtures were removed. Hook installs were exercised in standalone Git directories to preserve the primary repositories' shared hooks.

Scrapy-Dev's strict ESLint compatibility block still applies. Scrapy-Scraper runs Ruff and Pyright inside `services/ingestor` and launches its index-based comment scan from the Git root.

### Wave 9 verification

Task 10a authored `.github/workflows/quality-gates.yml` and `.opengrep/rules.yml` in all four repos. Integration merges are Scrapy-API `3f4e64a`, Scrapy-Dev `e5af940`, Scrapy-Evals `0754195`, and Scrapy-Scraper `57b3f98`. Task 12 re-verified the workspace hook without changing it.

| Check                              | Result                                                                                                                                                                                                                                                        |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| External `uses:` pins              | `actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1` (v7.0.1), `actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce` (v7.2.0), `actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9` (v6.1.0). Each SHA resolved to the named tag upstream. |
| Concurrency, permissions, timeouts | All four workflows use the spec concurrency group, `contents: read`, and `timeout-minutes: 15` on every new job. No `continue-on-error`.                                                                                                                      |
| Caches                             | npm jobs use `cache: npm` with `package-lock.json`. uv jobs cache `UV_CACHE_DIR` with runner OS, uv 0.13.6, Python 3.12.16, and the matching lockfile hash.                                                                                                   |
| HQ `actionlint` v1.7.12            | Exit 0 in all four repos. A disposable invalid-expression workflow in Scrapy-API exited 1, then the corrected tree returned 0.                                                                                                                                |
| Scrapy-Dev ESLint                  | Still omitted from `quality-js` because of the TypeScript 7 parser block. Biome, `tsc -b --noEmit`, and Knip remain wired.                                                                                                                                    |
| HQ regression                      | Scrapy-API typecheck, build, and 507 unit tests passed. Scrapy-Dev typecheck, 170 tests, and production build passed. Source-comment scans still report the Wave 7 baselines of 232 and 89.                                                                   |
| Local Antigravity hook             | Matcher, command path, `--provider=antigravity`, script existence, five allow cases, and four synthetic deny cases passed. No repo tracks the workspace hook.                                                                                                 |

Live GitHub cache reuse, concurrency cancellation, optional PR statuses, and service-backed API contract tests were verified in Tasks 10b and 10c. Scrapy-API `quality-test` declares synthetic `DATABASE_URL`, `SERVICE_DATABASE_URL`, `REDIS_URL`, `AUTH_TEST_REDIS_URL`, and `API_KEY_PEPPER` values for disposable CI services.

### Wave 10 verification

Tasks 10b and 10c exercised the authored workflows on disposable PRs. HQ SHAs stayed Scrapy-API `45ff6f6`, Scrapy-Dev `e5af940`, Scrapy-Evals `0754195`, and Scrapy-Scraper `57b3f98`. Remote `main` stayed API `40d5df5`, Dev `7791665`, Evals `f1c6374`, and Scraper `6cb1af5`. Disposable PRs API #36/#37, Dev #10/#11, Evals #4/#5, and Scraper #13/#14 were closed without merge. Findings stayed visible. `gh pr checks --required` reported no required checks.

| Check                      | Result                                                                                                                                                                                                                                                                                                                                 |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Concurrency                | A second commit canceled the active PR run in all four repos. Distinct PRs ran concurrently. Main-push groups were not live-tested because pushing `main` is prohibited.                                                                                                                                                               |
| Timeouts                   | Every new job kept `timeout-minutes: 15`. No observed job approached the cap.                                                                                                                                                                                                                                                          |
| Cache                      | npm and uv cold installs saved lockfile keys. Warm runs restored those keys. Lockfile changes produced new primary keys and still completed locked installs.                                                                                                                                                                           |
| actionlint                 | Invalid-expression fixtures failed. Corrected workflows passed. Scraper's existing `ci.yml` Actionlint covers the new workflow.                                                                                                                                                                                                        |
| Orin                       | Suppression and weakened-config fixtures failed `quality-diff-integrity`. Baseline JS diffs fail on the `lefthook@2.3.3` install-script warning. Baseline Python diffs also fail because HQ added `ignore = ["TRY003"]`; Evals Orin additionally treats multiline `select` entries as newly ignored.                                   |
| Audits                     | API `npm audit --audit-level=high` passed at baseline and failed after a disposable high finding. Dev baseline failed with 7 high and 1 critical. Python HQ locks passed `pip-audit`; disposable `requests==2.31.0` fixtures failed the optional audit check.                                                                          |
| Opengrep                   | Synthetic cross-file flows outside `src/` failed the optional SAST check with a source-to-sink trace. Safe fixtures passed, except Scrapy-Dev's pre-existing `functions/api-proxy.ts` finding.                                                                                                                                         |
| Tests and builds           | API 193 contract + 507 unit with disposable Postgres and Redis. Dev 170 tests. Evals 134 passed, 3 skipped without `EVALS_TEST_DATABASE_URL`. API, Dev, and Evals builds succeeded. Scraper `ci.yml` still contains Actionlint, Ruff, config validation, Postgres tests, and distribution build, and currently stops at baseline Ruff. |
| Baseline language/comments | API and Dev `quality-js` and both JS/Python `quality-source-comments` jobs fail on existing debt. Evals `quality-python`: Ruff 46, Pyright 567, Vulture exit 3. Scraper `quality-python`: Ruff 129, Pyright 5528, Vulture exit 3.                                                                                                      |

Carry-forwards: Scrapy-Dev strict ESLint remains blocked on TypeScript 7. Optional status reporting across all four repos was verified in Task 11.

### Wave 11 verification

Task 11 opened disposable draft PRs from the HQ SHAs: Scrapy-API `4af4b6d`, Scrapy-Dev `e5af940`, Scrapy-Evals `0754195`, and Scrapy-Scraper `57b3f98`. Remote `main` stayed API `40d5df5`, Dev `7791665`, Evals `f1c6374`, and Scraper `6cb1af5`. Each PR reported at least one passing quality check and at least one failing quality check. `gh pr checks --required` exited 1 with `no required checks reported`. The PRs were closed without merge and the disposable branches were deleted.

| Repo           | PR                                                         | Run                                                                                 | Passing quality checks                                                                               | Failing quality checks                                                                                        |
| -------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Scrapy-API     | [#38](https://github.com/ScrapyInc/Scrapy-API/pull/38)     | [51471113147](https://github.com/ScrapyInc/Scrapy-API/actions/runs/51471113147)     | `quality-build`, `quality-dependency-audit`, `quality-sast`, `quality-test`, `quality-workflow-lint` | `quality-diff-integrity`, `quality-js`, `quality-source-comments`                                             |
| Scrapy-Dev     | [#12](https://github.com/ScrapyInc/Scrapy-Dev/pull/12)     | [51471117682](https://github.com/ScrapyInc/Scrapy-Dev/actions/runs/51471117682)     | `quality-build`, `quality-test`, `quality-workflow-lint`                                             | `quality-dependency-audit`, `quality-diff-integrity`, `quality-js`, `quality-sast`, `quality-source-comments` |
| Scrapy-Evals   | [#6](https://github.com/ScrapyInc/Scrapy-Evals/pull/6)     | [51471117997](https://github.com/ScrapyInc/Scrapy-Evals/actions/runs/51471117997)   | `quality-build`, `quality-dependency-audit`, `quality-sast`, `quality-test`, `quality-workflow-lint` | `quality-diff-integrity`, `quality-python`, `quality-source-comments`                                         |
| Scrapy-Scraper | [#15](https://github.com/ScrapyInc/Scrapy-Scraper/pull/15) | [51471113499](https://github.com/ScrapyInc/Scrapy-Scraper/actions/runs/51471113499) | `quality-dependency-audit`, `quality-sast`                                                           | `quality-diff-integrity`, `quality-python`, `quality-source-comments`                                         |

Independent log samples matched the Wave 10 baselines: API Biome 753 errors and ESLint 3356 problems; Dev SAST still reports `functions/api-proxy.ts`; Evals tests 134 passed and 3 skipped; Evals Ruff 46 / Pyright 567 / Vulture exit 3; Scraper Ruff 129 / Pyright 5528 / Vulture exit 3; Scraper SAST `no findings`. Scraper's existing `verify` job still fails on both the branch push and the PR. Dev also showed the unrelated `Cloudflare Pages` check as pass.

Carry-forwards: Scrapy-Dev strict ESLint remains blocked on TypeScript 7. Task 13 still has to re-run the module verification commands and compile the final matrix.

### Wave 12 verification

Task 13 compiled the verification matrix and posted it to [Scrapy-API #31](https://github.com/ScrapyInc/Scrapy-API/issues/31#issuecomment-8014824166). There was no `qg/t13-matrix` code branch to merge. HQ SHAs stayed Scrapy-API `fc99c53`, Scrapy-Dev `e5af940`, Scrapy-Evals `0754195`, and Scrapy-Scraper `57b3f98`. Remote `main` stayed API `40d5df5`, Dev `7791665`, Evals `f1c6374`, and Scraper `6cb1af5`. Independent Wave Gate 12 re-runs matched the posted matrix. Temporary comment fixtures and isolated clones were removed. HQ worktrees stayed clean.

| Check                 | Independent result                                                                                                                                                                                                                                                                                                                                               |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scrapy-API JS         | Biome 759 errors, 5 warnings, 2 infos, exit 1. ESLint 3356 problems, exit 1. Typecheck and build exit 0. Knip 2 unused devDependencies, 32 unused exports, 46 unused exported types, exit 1. `npm audit --audit-level=high` exit 0 with 8 moderate findings. Unit tests 507 passed. Contract tests remain covered by Wave 11 CI because local Docker is stopped. |
| Scrapy-Dev JS         | Biome 109 errors, 8 warnings, 1 info, exit 1. `tsc -b --noEmit` exit 0. Knip 1 unused devDependency, 8 unused exports, 16 unused exported types, exit 1. Audit exit 1 with 7 high and 1 critical. Tests 170 passed. Build succeeded with the existing >500 kB chunk warning. Strict ESLint remains blocked: `eslint` is not installed and TypeScript is 7.0.2.   |
| Scrapy-Evals Python   | Locked sync of 39 packages succeeded. Ruff 46 errors, exit 1. Format exit 0. Pyright 567 errors, exit 1. Vulture 5 findings, exit 3. `pip-audit` found no known vulnerabilities. Tests 134 passed, 3 skipped. Wheel and sdist built.                                                                                                                             |
| Scrapy-Scraper Python | Locked sync of 33 packages with `dev` and `probe` succeeded. Ruff 129 errors, exit 1. Format exit 0. Pyright 5528 errors with `--extra probe`, exit 1. Vulture 4 findings, exit 3. `pip-audit` found no known vulnerabilities. Local unit tests 525 passed, 13 failed. Wheel and sdist built. Existing CI `verify` still fails at baseline Ruff.                 |
| Source comments       | `--all` exit 1 in all four repos: API 232, Dev 89, Evals 65, Scraper 157. Inside-`src/` fixtures exited 1 with the expected diagnostic. Outside-`src/` fixtures exited 0. Fixtures were deleted.                                                                                                                                                                 |
| Lefthook              | Isolated clones used Lefthook 2.3.3. Clean staged files passed. Comment fixtures failed with the prescribed `fail_text`. Independent clean times: API 10.63s, Dev 2.39s, Evals 3.17s, Scraper 2.31s. API remains above the ~5s target because of ESLint.                                                                                                         |
| CI and hook           | Wave 11 closed PRs still show optional passing and failing quality checks, and `gh pr checks --required` still reports no required checks. The workspace hook still allows README, `.env.example`, and `git status`, and denies synthetic `.env` paths without reading a real environment file.                                                                  |

Carry-forwards: Scrapy-Dev strict ESLint remains blocked on TypeScript 7. Evals still skips 3 Postgres tests without `EVALS_TEST_DATABASE_URL`. Baseline language, comment, audit, and SAST debt stays visible. HQ is not merged to `main`.

---

# Parallel hybrid name search

GitHub tracking issue [Scrapy-API #29](https://github.com/ScrapyInc/Scrapy-API/issues/29) on the [Scrapy project board](https://github.com/orgs/ScrapyInc/projects/1).

## Goal

Reduce latency for one or two distinct name phrases on both GET /v1/search and GET /v1/playground/search. Start keyword retrieval and semantic retrieval together after validation and source selection. Preserve the ranked input to RRF, the response contract and the existing catalog consistency guarantee. See [the task checklist](todo.md) for verification and dependencies.

## Execution model

1. Use searchPhrases once to form the ordered list of q and a distinct alternativeQuery. Reject invalid requests before any work starts. Keep exact SKU lookup, source eligibility and live adapter ordering intact.
2. Invoke the two branch functions together in Promise.all. Each owns its work and returns ordered results. Calling the functions starts I/O. Prepare callbacks first if deferred start is needed.
3. **Keywords** — Pass the phrases to one parameterized Postgres statement. For two phrases, use two scoped candidate selections joined by UNION ALL with an internal phrase index. Preserve exact code, normalized name and token predicates, including products matching both phrases. Strip the index before mapping products. Score each group independently with rankKeywordCandidates. One statement avoids queuing two queries on one client. Physical parallelism depends on Postgres.
4. **Similarity** — Run Promise.all over the existing searchVectors function for each phrase. Each Gemini embedding immediately feeds its own Zilliz request. Keep each phrase's shared timeout, country filter, threshold and precise document IDs. An early embedding can proceed while its sibling is pending.
5. **Join** — Once both branches succeed, resolve all nonempty vector lists in one scoped read. Carry phrase and hit ordinals through the ready-product join so missing IDs, duplicate IDs and shared products preserve the correct lists. Skip this read for zero hits. Assemble keyword then vector lists for each phrase in input order. Append eligible live results using the existing rules. Run RRF, shortlist and rerank once, preserving empty results, limits and RRF fallback.

## Catalog consistency decision

[SPEC-country-search.md](../SPEC-country-search.md) requires a consistent local snapshot and keeps network waits outside the transaction. The catalog pool has four connections. Holding a transaction open while awaiting Gemini or Zilliz would consume capacity. Two independent reads can mix old and refreshed prices.

**Proposed safeguard to validate first** — Capture pg_current_snapshot() as text inside the keyword transaction and again inside the vector resolution transaction, using the same repeatable-read client as each read. Release the first client immediately after keyword retrieval. Reuse its lists only when snapshot equality establishes equivalent visibility for the supported catalog writes. On mismatch or unavailable proof, repeat the batched keyword read once inside the resolution transaction. Use only that transaction's results for fusion and traces. Never repeat remote work. Keep snapshot metadata internal. Skip comparisons for paths with no vector hydration.

This is a conservative optimization. Unrelated commits can force a reread. Verify visibility assumptions including catalog replacement operations, measure extra round trips and count rereads under load. If equality is insufficient or the cost erases the gain, retain a single post-semantic snapshot for local reads while keeping phrase-level semantic concurrency. Review that reduced overlap before adopting it. Independent snapshots require an explicit change to the consistency contract.

## Failure handling and observability

- Preserve existing stage-specific 503 responses, logging and reranker fallback. A semantic failure can now coincide with an active keyword read. Freeze a copy of completed trace data at failure, observe sibling rejections and release clients on every exit. Keep late completions out of the recorded result.
- Preserve cumulative semanticMs and localDbMs as defined in [SPEC-search-tracing.md](../SPEC-search-tracing.md). Include any database reread. Capture branch wall time plus embedding, Zilliz, keyword and hydration durations in structured debug events without raw phrases, vectors or credentials. Use totalMs for request latency. Overlapping durations cannot be added to predict it.
- Compare fixed-fixture results and latency against the sequential baseline under identical conditions. Use deferred promises to prove overlap deterministically. Measure p50 and p95 separately for one and two phrases, including concurrent requests and refreshes. Report pool waits, reread frequency and errors alongside latency.

## Task list

- [x] 1. Validate snapshot reuse and record baseline costs.
- [x] 2. Batch keyword retrieval by phrase.
- [x] 3. Run independent semantic pipelines concurrently.
- [x] Checkpoint A — Verify retrieval parity and review the snapshot experiment.
- [x] 4. Batch vector hydration with consistent keyword results.
- [x] 5. Launch both flows and preserve failure traces.
- [x] Checkpoint B — Verify overlap, consistency and ranking through both routes.
- [x] 6. Measure stage timings and validate end-to-end performance.
- [x] Final checkpoint — Review measured gains and regression results.

Tasks 2 and 3 can proceed independently after the baseline. Task 4 depends on 1 and 2. Task 5 joins 3 and 4. Coordinate edits to hybrid-search.ts across 3 and 5. Revert the orchestration change first if pool waits, errors or latency regress.

## Open decision

Can snapshot validation reliably preserve visibility and improve latency under actual write traffic? Task 1 tests correctness and estimates cost. Task 6 measures the full implementation. No catalog schema change is assumed.

## Task 1 baseline and snapshot validation (Wave 1)

Implemented in `test/integration/catalog.test.ts` against the disposable PostgreSQL 18.3 fixture on port 55432. Tests print JSON reports prefixed `TASK1_SNAPSHOT` and `TASK1_BASELINE`.

### Snapshot guard validation

- Two distinct PostgreSQL backends (`pg.Client`) run the keyword repeatable-read transaction and the vector-resolution repeatable-read transaction. The resolution transaction captures `pg_current_snapshot()::text`; it reuses the first transaction's keyword rows only when the snapshot text is identical, otherwise it rereads keywords once in the resolution transaction and uses only those rows. Each comparison is checked against a separate single-transaction reference reading both tables.
- Matrix (5 repeats per row unless noted; 8 comparisons per repeat + 1 direct UPDATE = 41 comparisons):
  - Stable data: equal snapshots, keyword rows reused, prices match reference.
  - Unrelated commit (`task1_unrelated` UPDATE): snapshot changes, conservative reread, catalog rows unchanged. Counted as a false mismatch.
  - In-flight replacement (writer `BEGIN`, chain lock `FOR NO KEY UPDATE`, `DELETE` + 26-column publication `INSERT`, chains/run updates, uncommitted): equal snapshots, pre-publication rows visible to both reads, reused safely.
  - Writer starts between reads: snapshot text stays equal on PG 18.3 because the new uncommitted xid is not visible in either snapshot; pre-publication rows reused safely. Once that writer commits, the snapshot advances and later reads see the new prices.
  - Production-like replacement committed between reads: snapshot changes, stale keyword rows rejected, reread sees new prices in the same resolution snapshot.
  - Replacement in flight at first snapshot, committed before second: snapshot changes, reread sees new prices.
  - Direct product `UPDATE` committed between reads: snapshot changes, reread sees updated price.
- Results: comparisons `41`, reused `25`, rereads `16`, false mismatches `5` (only unrelated commits; `5/41 = 12.2%` overall, `5/5` of unrelated commits), necessary mismatches `11`, stale reuses `0`, errors `0`. Inspected prices from guarded reads matched the single-transaction reference in every case.
- Snapshot query cost (`SELECT pg_current_snapshot()::text` inside repeatable-read transaction; 200 samples after warmup): p50 `0.136 ms`, p95 `0.214 ms`; `SELECT 1` control p50 `0.130 ms`, p95 `0.215 ms`. Two snapshot statements add two round trips (~0.27 ms p50 combined at this measurement).
- Local read cost (two phrases, 100 samples after warmup, two transactions/clients for guarded path):
  - Single snapshot transaction: p50 `2.016 ms`, p95 `3.052 ms`.
  - Guarded, equal snapshots (reuse): p50 `2.572 ms`, p95 `3.556 ms` (+0.56 ms p50, +0.50 ms p95).
  - Guarded, mismatch + keyword reread: p50 `3.240 ms`, p95 `4.525 ms` (+1.22 ms p50, +1.47 ms p95).
- Decision: adopt the snapshot reuse guard for Task 4. Equality held only when visibility matched, no stale rows were reused, false mismatches were limited to unrelated commits, and measured local overhead is small relative to semantic overlap savings. Keep the plan's fallback: if Task 6 shows pool waits, errors or latency regressions, retain a single post-semantic snapshot for local reads while keeping phrase-level semantic concurrency, and review that reduced overlap before adopting it. Skip snapshot comparisons for paths with no vector hydration, never repeat remote work, and use only the resolution transaction's rows after a reread.
- Supported write assumption: standard transactional PostgreSQL MVCC DML on the catalog tables in the same database/cluster, including autocommit updates and the scraper's chain replacement (`DELETE` + `INSERT` + chains/run metadata update in one transaction); unrelated committed transactions may force a conservative reread.
- Unsupported or untested write patterns: non-MVCC/external writes (FDW, dblink, foreign tables, replication/logical apply), triggers/functions with external side effects, prepared/2PC in-doubt transactions, DDL/`TRUNCATE`/maintenance/sequence/unlogged or temp-table state, session-dependent visibility (RLS/GUC), exported snapshots or snapshot captured outside the repeatable-read transaction, read-committed misuse, and reads routed across replicas/databases/clusters or caches/materialized state refreshed outside the transaction. The guard compares only PostgreSQL snapshot text; it does not make Gemini/Zilliz results consistent, and ready-product hydration still filters to products visible in the resolution snapshot.

### Sequential baseline

- Fixture: IL local chains `shufersal` and `carrefour`; products `B01` shufersal `oat milk` 10.90 (doc 9201), `B02` shufersal `barista oat drink` 14.50 (doc 9202), `B03` carrefour `oat milk barista` 13.20 (doc 9203), `B04` carrefour `milk chocolate` 8.00 (doc 9204). Rerank scores B01=9, B02=6, B03=4, B04=2. Real `PgCatalog` (pool max 4) + sequential `createHybridSearch` + `buildApp`/`app.inject`.
- Fixed nominal remote delays: embedding `oat milk` 12 ms / `barista` 24 ms; Zilliz `oat milk` 18 ms / `barista` 12 ms; rerank 15 ms. (Host `setTimeout` granularity quantizes these on Windows; compare only under the same harness.)
- Workload: 3 warmup requests per scenario; one-phrase `q=oat milk` and two-phrase `q=oat milk&alternativeQuery=barista`; sequential scenarios 24 measured requests each; concurrent scenarios 8 concurrent requests (over pool max 4) × 4 waves = 32 samples each; refresh scenarios run a separate writer loop performing production-like `shufersal` replacements (DELETE+INSERT+metadata) with 2 ms spacing. Percentiles use nearest-rank. All 176 measured requests succeeded with 0 errors; pool connect errors 0.
- Ranking (RRF `k=60`; final order after rerank):
  - One phrase `oat milk`: RRF order `B03` (`1/62 + 1/61 = 0.0325224749`) then `B01` (`1/61 + 1/62 = 0.0325224749`); final `B01` (score 9, price 10.90), `B03` (score 4, price 13.20).
  - Two phrases `oat milk` + `barista`: RRF order `B03` (`1/62 + 1/61 + 1/62 + 1/62 = 0.0647805394`), `B02` (`2/61 = 0.0327868852`), `B01` (`1/61 + 1/62 = 0.0325224749`); final `B01` (9, 10.90), `B02` (6, 14.50), `B03` (4, 13.20).
- Measured scenarios (latency ms; pool acquisition wait ms):

| Scenario                            | Samples | Errors |  p50 ms |  p95 ms | Pool acquisitions | Wait p50 ms | Wait p95 ms | Wait max ms | Refresh commits |
| ----------------------------------- | ------: | -----: | ------: | ------: | ----------------: | ----------: | ----------: | ----------: | --------------: |
| sequential_one_phrase               |      24 |      0 |  78.359 |  79.509 |                24 |       0.062 |       0.093 |       0.321 |               — |
| sequential_two_phrases              |      24 |      0 | 125.462 | 127.296 |                24 |       0.057 |       0.105 |       0.121 |               — |
| concurrent_one_phrase               |      32 |      0 |  78.137 |  80.008 |                32 |       1.166 |       5.455 |       5.707 |               — |
| concurrent_two_phrases              |      32 |      0 | 125.030 | 127.253 |                32 |       0.079 |       5.091 |       5.324 |               — |
| concurrent_one_phrase_with_refresh  |      32 |      0 |  62.309 |  63.152 |                32 |       0.081 |       5.094 |       6.260 |              19 |
| concurrent_two_phrases_with_refresh |      32 |      0 | 109.091 | 110.627 |                32 |       0.061 |       7.424 |       7.714 |              29 |

- During refresh scenarios every response matched a single catalog version (V1 or V2), never mixed prices, and refresh writer errors were 0. No environment variables, migrations, dependency changes, shared database/Redis/worker changes, or app server were needed; the fixture used only the disposable local Postgres database.

### Task 6 timing and parallel-search measurement

- The final gate ran the sequential implementation from archived commit `a3c9b3077dd7163307d1340cdd3b462f374f1b41`, followed by the parallel implementation. Both used the same disposable PostgreSQL fixture on port 55432, fixed nominal upstream delays, `app.inject`, a four-connection pool, and nearest-rank percentiles.
- Workload sizes were 24 serial requests or 32 concurrent requests (8 at once × 4 waves), with 3 warmups per scenario. The benchmark validated the response ranking for every measured request and compared the RRF and final rankings across both runs. Latency and pool waits are in milliseconds. Waits summarize each acquisition, including two acquisitions per parallel vector-hit request.

| Scenario                         | Samples before/after | Before latency p50/p95 | Parallel latency p50/p95 |    Pool wait before/after p50/p95/max | Acquisitions before/after | Rereads | Errors before/after | Refresh commits before/after |
| -------------------------------- | -------------------: | ---------------------: | -----------------------: | ------------------------------------: | ------------------------: | ------: | ------------------: | ---------------------------: |
| One phrase, serial requests      |                24/24 |          78.509/79.641 |            78.370/79.770 | 0.062/0.088/0.097 → 0.071/0.124/0.145 |                     24/48 |       0 |                 0/0 |                            — |
| Two phrases, serial requests     |                24/24 |        125.210/127.105 |            78.463/79.521 | 0.065/0.104/0.114 → 0.080/0.195/0.222 |                     24/48 |       0 |                 0/0 |                            — |
| One phrase, 8-request bursts     |                32/32 |          77.679/78.796 |            78.430/79.664 | 0.156/8.100/8.305 → 0.522/4.468/5.400 |                     32/64 |       0 |                 0/0 |                            — |
| Two phrases, 8-request bursts    |                32/32 |        124.823/128.017 |            79.070/93.001 | 0.097/6.710/7.043 → 0.923/5.194/7.237 |                     32/64 |       0 |                 0/0 |                            — |
| One phrase, bursts with refresh  |                32/32 |          62.068/74.428 |            62.355/65.505 | 0.041/4.252/4.590 → 0.540/7.239/7.628 |                     32/64 |      32 |                 0/0 |                        20/19 |
| Two phrases, bursts with refresh |                32/32 |        109.221/123.460 |            78.561/91.780 | 0.089/5.893/6.012 → 0.782/6.625/7.429 |                     32/64 |      32 |                 0/0 |                        31/22 |

- Two-phrase latency dropped 37.3% at p50 and 37.4% at p95 in serial requests, 36.7% and 27.4% in stable bursts, and 28.1% and 25.7% in bursts with refresh. One-phrase stable p50 and p95 stayed within 0.9 ms of the baseline.
- Refresh and burst tails varied across runs. Initial parallel one-phrase refresh p95 was 72.6 ms, four repeats ranged from 63.2 to 64.0 ms, and the final gate measured 65.5 ms against a paired baseline of 74.4 ms. An earlier parallel two-phrase burst measured 80.0 ms at p95, compared with 93.0 ms in the final pair. Both showed lower two-phrase latency than their sequential references. The parallel path doubled acquisitions for vector-hit requests, with lower pool p95 in stable bursts and higher pool p95 during refresh in the final pair.
- RRF and final order matched for one and two phrases. All 176 requests in each run succeeded, with zero connection or refresh writer errors and consistent prices through refreshes. Stable runs had zero snapshot rereads. Each refresh request performed one authoritative reread.
- Timing events include keyword and aggregate semantic branch wall duration, per-phrase semantic duration, embedding, Zilliz, hydration, and the authoritative reread flag. For stable one-phrase serial requests, the final pair's parallel stage p50/p95 was 14.682/15.495 ms for simulated embedding, 31.447/32.350 ms for simulated Zilliz, 2/3 ms for keywords, 46/47 ms for the semantic branch, and 2/3 ms for hydration. These durations can overlap.
- The benchmark uses fixed timer delays for upstreams and real disposable PostgreSQL for catalog reads and refreshes. Windows timer granularity affects the measured delays. Production Gemini and Zilliz latency, throttling, and tail behavior remain unverified.

---

## Completed work from earlier plans

# Implementation Plan: Stage 0 — Shared Infrastructure

## Overview

Add production-grade shared infrastructure (Neon service database + Redis) to the scrapy-api service so developer-platform state (API keys, tiers, credit balances, metering counters) has a durable home. The existing scraper-owned PostgreSQL (read-only catalog) remains untouched. This is Stage 0 of 6 and builds the foundation used by all subsequent stages.

## Architecture Decisions

- **Dual-database architecture**: Keep the existing catalog pool (read-only, scraper-owned) separate from the new service pool (read/write, scrapy-api-owned). Application code must never write to the catalog pool and never read platform state from it.
- **Connection pooling**: Use the existing `createPool` factory pattern for the service database, with configurable pool size appropriate for Neon free tier.
- **Redis client**: Use `ioredis` (industry standard) for rate-limit counters and caching.
- **Health checks**: Extend existing `/health/ready` endpoint to check both databases and Redis, returning 503 with `Retry-After: 5` when any dependency is unavailable.
- **Startup validation**: Fail fast at startup if Neon service DB or Redis is unreachable.
- **Testing**: **No Redis in tests for now** — mock Redis client for unit tests; integration tests skip Redis (future work when needed).
- **Migration strategy**: Add a simple migration script (`scripts/migrate.ts`) that applies `schema.sql` to the service database. Run manually via `npm run migrate`.
- **Configuration validation**: Extend existing `config.ts` pattern with new required variables (`SERVICE_DATABASE_URL`, `REDIS_URL`, `API_KEY_PEPPER`).

## Task List

### Phase 1: Configuration & Validation

- [x] **Task 1: Extend configuration with new required variables**
  - Add `SERVICE_DATABASE_URL`, `REDIS_URL`, `API_KEY_PEPPER` to `AppConfig` interface
  - Update `loadConfig()` to validate and parse new variables
  - Add validation for Redis URL format and API_KEY_PEPPER minimum length
  - Update `.env.example` with new variables

- [x] **Task 2: Create service database pool factory**
  - Add `createServicePool()` function in `src/db/pool.ts` (or new `service-pool.ts`)
  - Reuse existing pool configuration patterns (SSL, timeouts, connection limits)
  - Configure pool size appropriate for Neon free tier (max: 4)

### Phase 2: Database Schema & Service Layer

- [x] **Task 3: Create service database schema types**
  - Define TypeScript interfaces for: `User`, `ApiKey`, `Tier`, `CreditBalance`, `CreditTransaction`
  - Create `src/db/service/types.ts` for shared types
  - Define `ServiceStore` interface mirroring `CatalogStore` pattern

- [x] **Task 4: Implement service database schema (SQL)**
  - Create `src/db/service/schema.sql` with all tables from spec:
    - `users`, `api_keys`, `tiers`, `credit_balances`, `credit_transactions`
    - Indexes and constraints as specified
    - Seed data for tiers
  - Include reserved columns for `api_key_restrictions` (unused until future feature)

- [x] **Task 5: Create service store implementation**
  - Implement `PgServiceStore` class in `src/db/service/store.ts`
  - Follow `PgCatalog` pattern with `withSnapshot()` method
  - Provide basic CRUD operations for platform tables
  - Handle connection lifecycle and error mapping

### Phase 3: Redis Integration

- [x] **Task 6: Add Redis client and connection management**
  - Add `ioredis` dependency
  - Create `src/db/redis.ts` with `createRedisClient()` function
  - Implement connection validation at startup
  - Export `RedisClient` type for dependency injection

### Phase 4: Health Checks & Startup Validation

- [x] **Task 7: Extend health check to verify all dependencies**
  - Update `readyCheck` in `src/server.ts` to check:
    - Catalog DB (`SELECT 1`)
    - Service DB (`SELECT 1`)
    - Redis (`PING`)
  - Return 503 with `Retry-After: 5` when any check fails
  - Update `registerReady` in `src/routes/health.ts` if needed

- [x] **Task 8: Add startup validation for service DB and Redis**
  - Modify `src/server.ts` to validate service DB and Redis connectivity on startup
  - Fail loudly (exit with error) if either is unreachable
  - Log clear error messages for each failure case

### Phase 5: Wiring & Integration

- [x] **Task 9: Wire service store and Redis into app**
  - Update `BuildAppOptions` interface in `src/app.ts` to accept optional `serviceStore` and `redis`
  - Pass service store and Redis through to routes that need them (future stages)
  - Update `src/server.ts` to create and pass service pool, service store, and Redis client

### Phase 6: Testing

- [x] **Task 10: Unit tests for configuration validation**
  - Test new config variables in `test/unit/config.test.ts`
  - Test validation of `SERVICE_DATABASE_URL`, `REDIS_URL`, `API_KEY_PEPPER`
  - Test missing/invalid cases

- [x] **Task 11: Unit tests for pool factories**
  - Test `createServicePool()` in `test/unit/pool.test.ts` (or new test file)
  - Test SSL configuration for remote Neon
  - Test pool options

- [x] **Task 12: Unit tests for Redis client**
  - Test `createRedisClient()` in `test/unit/redis.test.ts`
  - Test connection validation

- [x] **Task 13: Contract tests for health endpoint**
  - Test `/health/ready` returns 200 when all deps healthy
  - Test `/health/ready` returns 503 with `Retry-After: 5` when any dep fails
  - Add to `test/contract/` or `test/unit/health.test.ts`

- [x] **Task 14: Integration tests with test databases**
  - Create `test/integration/service-db.test.ts` using disposable test database pattern
  - Test service store CRUD operations
  - Test health check integration with real dependencies
  - Follow existing `postgres-server.ts` pattern

### Checkpoint: Foundation Complete

- [x] All tests pass (`npm test`)
- [x] Build succeeds (`npm run build`)
- [x] Type checking passes (`npm run typecheck`)
- [x] Linting passes (`npm run lint`)
- [x] Manual verification: health endpoint returns 200 with all deps available

## Risks and Mitigations

| Risk                             | Impact | Mitigation                                                               |
| -------------------------------- | ------ | ------------------------------------------------------------------------ |
| Neon free tier connection limits | High   | Configure pool size conservatively (max: 4), monitor usage               |
| Migration script failures        | Medium | Idempotent script; test against local Postgres; document rollback        |
| Redis connection failures in CI  | Low    | **No Redis in tests**; mock for unit tests; integration tests skip Redis |
| Dual-database confusion          | Medium | Strict naming (`catalog` vs `service`), code reviews, clear interfaces   |
| Health check false negatives     | Low    | Add retry logic, appropriate timeouts, detailed logging                  |

## Open Questions (Resolved)

1. **Migration strategy**: **Add a simple migration script** (`scripts/migrate.ts`) that applies `schema.sql` to the service database. Run manually via `npm run migrate`.
2. **Connection pool sizing**: **Use free tier default** (max: 4, matching existing `createPool` factory). Neon free tier has similar limits.
3. **Redis in CI**: **No Redis in tests for now** — mock Redis client for unit tests; integration tests skip Redis entirely (future work when Redis-dependent features are built).
4. **API_KEY_PEPPER**: **Read from env** (`API_KEY_PEPPER`) — user will provide; no generation script needed.

## Execution Waves & Worktree Plan

Use the sibling HQ worktree `worktrees/Scrapy-API-parallel-search-hq` on `feat/B/n29-parallel-search` for integration. Create each task worktree from the preceding green gate commit and verify its HEAD before editing. Only the integrator updates checklist status. Keep baseline and measurement notes in the active plan above the historical section.

### Worktree assignments

| Wave | Task ID | Primary Model + Effort                                            | Fallback Model + Effort               | Dependencies | Touched Files                                                                                                                                                                                   | Parallel Worktree Notes                             |
| ---- | ------- | ----------------------------------------------------------------- | ------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| 1    | 1       | `opencode/deepseek-v4.1-flash-free` · max (opencode)              | `gpt-6.2-sol` · high (codex)          | None         | `test/integration/catalog.test.ts`<br>`tasks/plan.md`                                                                                                                                           | `search/t1-baseline` Capture reference run first.   |
| 2    | 2       | `nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b` · high (opencode) | `gpt-6-luna` · medium (codex)         | 1            | `src/search/candidates.ts`<br>`src/db/catalog.ts`<br>`test/unit/catalog.test.ts`<br>`test/integration/catalog.test.ts`                                                                          | `search/t2-keywords` Parallel with 3. Merge first.  |
| 2    | 3       | `nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b` · high (opencode) | `gpt-6-luna` · medium (codex)         | 1            | `src/search/hybrid-search.ts`<br>`test/unit/semantic-search.test.ts`<br>`test/unit/search-trace-capture.test.ts`<br>`test/contract/search.test.ts`                                              | `search/t3-semantic` Parallel with 2. Merge second. |
| 3    | 4       | `opencode/deepseek-v4.1-flash-free` · max (opencode)              | `gpt-6.2-sol` · high (codex)          | 1, 2         | `src/db/catalog.ts`<br>`src/search/candidates.ts`<br>`test/unit/catalog.test.ts`<br>`test/integration/catalog.test.ts`                                                                          | `search/t4-hydration` Build on the merged reader.   |
| 4    | 5       | `gpt-6.2-sol` · high (codex)                                      | `gemini-4-neon` · xhigh (antigravity) | 3, 4         | `src/search/hybrid-search.ts`<br>`test/contract/search.test.ts`<br>`test/contract/playground.test.ts`<br>`test/unit/search-trace-capture.test.ts`<br>`test/integration/search-trace-pg.test.ts` | `search/t5-join` Consume both flows.                |
| 5    | 6       | `opencode/deepseek-v4.1-flash-free` · high (opencode)             | `gpt-6-luna` · high (codex)           | 5            | `src/search/hybrid-search.ts`<br>`src/search/semantic-search.ts`<br>`src/server.ts`<br>`test/unit/search-trace-capture.test.ts`<br>`tasks/plan.md`                                              | `search/t6-latency` Measure the integrated path.    |

### Dependencies and merge order

The critical path is **1 → 2 → 4 → 5 → 6**. Task 3 starts alongside 2 and must finish before integration in 5. Task 1 establishes the sequential baseline and snapshot decision. Tasks 2 and 4 both change the candidate SQL, catalog reader and catalog tests. Task 4 supplies the authoritative lists consumed in 5. Tasks 3, 5 and 6 share hybrid-search.ts and trace tests. Tasks 1 and 6 record results in this plan at opposite ends of execution.

**Soft overlaps** — Wave 2 has disjoint write sets. Task 2 runs the search contract test that Task 3 edits. Merge 2 first, then 3, and rerun that test on the combined branch. There are no shared append-only edits. Check actual changed paths before merging. If both branches need the same core file, integrate 2 and rebase 3 before continuing.

### Wave gates

Run the focused verification in [each task](todo.md) in its worktree before merging. At every gate merge into `feat/B/n29-parallel-search` inside the HQ worktree in the stated order, then run `npm run typecheck` and `npm run build` plus the gate checks below. Branch the next wave only from a passing integration commit. Confirm disposable Postgres tests actually ran where required.

1. **Wave Gate 1** — Merge `search/t1-baseline`. Rerun the catalog integration test. Record baseline latency, pool waits, writer races and the snapshot verdict. If reuse is unsafe or too costly, document the single-snapshot fallback and review its effect on overlap before wiring it.
2. **Wave Gate 2 · Checkpoint A** — Merge `search/t2-keywords` then `search/t3-semantic`. Run `npm test` and the catalog integration test. Compare ranked lists with baseline, verify one keyword statement and prove that the faster embedding proceeds independently.
3. **Wave Gate 3** — Merge `search/t4-hydration`. Run the catalog unit and integration tests together with test concurrency 1. Check order, missing and repeated IDs, refresh consistency, rollback and client release.
4. **Wave Gate 4 · Checkpoint B** — Merge `search/t5-join`. Run `npm test` and `npm run test:integration`. Verify both routes, overlap, stable RRF input, failure attribution and immutable traces after late completions.
5. **Wave Gate 5 · Final review** — Merge `search/t6-latency`. Run `npm run lint`, `npm test` and `npm run test:integration`. Compare p50/p95, error counts, pool waits and rereads with Gate 1 under the same load. Review result parity and rollback before proposing the integrated change for merge.
