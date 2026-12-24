# Scrapy quality gates capability map

Developers and AI agents get deterministic quality checks across Scrapy-API, Scrapy-Dev, Scrapy-Evals, and Scrapy-Scraper. The owner approved this scope and this map. The Antigravity hook is local to the Scrapy workspace. [Scrapy-API #31](https://github.com/ScrapyInc/Scrapy-API/issues/31)

| Module                                           | Responsibility                                                                     | Dependencies                                   |
| ------------------------------------------------ | ---------------------------------------------------------------------------------- | ---------------------------------------------- |
| [javascript-quality](SPEC-javascript-quality.md) | Biome, ESLint, TypeScript, Knip, and package scripts                               | —                                              |
| [python-quality](SPEC-python-quality.md)         | Ruff, Pyright, and Vulture                                                         | —                                              |
| [source-comments](SPEC-source-comments.md)       | Tokenized zero-comments check for files under `src/`                               | —                                              |
| [pre-commit](SPEC-pre-commit.md)                 | Lefthook staged checks and safe staging of fixes                                   | Applicable language checks and source-comments |
| [ci-enforcement](SPEC-ci-enforcement.md)         | GitHub Actions and PR diff integrity with optional status checks in all four repos | Applicable language checks and source-comments |
| [antigravity-hook](SPEC-antigravity-hook.md)     | Workspace-local Windows hook                                                       | —                                              |

Run the six phases in order. Publish the read-only inventory before setup. Establish JavaScript tooling, then Python tooling. Add the source-comments checker, then Lefthook. Add CI and verify the local Antigravity hook. Run the final verification matrix and publish the baseline.

Use native uv locks in both Python repos. If Scrapy-Dev strict ESLint remains incompatible with its current TypeScript compiler, record the blocked check and continue with the supported checks in phase order. Gitleaks and Dependabot are tracked in [Scrapy-API #32](https://github.com/ScrapyInc/Scrapy-API/issues/32) and [Scrapy-API #33](https://github.com/ScrapyInc/Scrapy-API/issues/33).

Scrapy-API holds the shared design and tracking artifacts. Each Git repository owns its configuration, dependency locks, and GitHub status checks. [Implementation plan](tasks/plan.md#implementation-plan-for-scrapy-quality-gates) · [Task checklist](tasks/todo.md#scrapy-quality-gates-task-checklist)
