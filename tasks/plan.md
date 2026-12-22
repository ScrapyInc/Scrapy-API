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

- [ ] 1. Validate snapshot reuse and record baseline costs.
- [ ] 2. Batch keyword retrieval by phrase.
- [ ] 3. Run independent semantic pipelines concurrently.
- [ ] Checkpoint A — Verify retrieval parity and review the snapshot experiment.
- [ ] 4. Batch vector hydration with consistent keyword results.
- [ ] 5. Launch both flows and preserve failure traces.
- [ ] Checkpoint B — Verify overlap, consistency and ranking through both routes.
- [ ] 6. Measure stage timings and validate end-to-end performance.
- [ ] Final checkpoint — Review measured gains and regression results.

Tasks 2 and 3 can proceed independently after the baseline. Task 4 depends on 1 and 2. Task 5 joins 3 and 4. Coordinate edits to hybrid-search.ts across 3 and 5. Revert the orchestration change first if pool waits, errors or latency regress.

## Open decision

Can snapshot validation reliably preserve visibility and improve latency under actual write traffic? Task 1 tests correctness and estimates cost. Task 6 measures the full implementation. No catalog schema change is assumed.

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

| Risk | Impact | Mitigation |
|------|--------|------------|
| Neon free tier connection limits | High | Configure pool size conservatively (max: 4), monitor usage |
| Migration script failures | Medium | Idempotent script; test against local Postgres; document rollback |
| Redis connection failures in CI | Low | **No Redis in tests**; mock for unit tests; integration tests skip Redis |
| Dual-database confusion | Medium | Strict naming (`catalog` vs `service`), code reviews, clear interfaces |
| Health check false negatives | Low | Add retry logic, appropriate timeouts, detailed logging |

## Open Questions (Resolved)

1. **Migration strategy**: **Add a simple migration script** (`scripts/migrate.ts`) that applies `schema.sql` to the service database. Run manually via `npm run migrate`.
2. **Connection pool sizing**: **Use free tier default** (max: 4, matching existing `createPool` factory). Neon free tier has similar limits.
3. **Redis in CI**: **No Redis in tests for now** — mock Redis client for unit tests; integration tests skip Redis entirely (future work when Redis-dependent features are built).
4. **API_KEY_PEPPER**: **Read from env** (`API_KEY_PEPPER`) — user will provide; no generation script needed.

## Execution Waves & Worktree Plan

Use the sibling HQ worktree `worktrees/Scrapy-API-parallel-search-hq` on `feat/B/n29-parallel-search` for integration. Create each task worktree from the preceding green gate commit and verify its HEAD before editing. Only the integrator updates checklist status. Keep baseline and measurement notes in the active plan above the historical section.

### Worktree assignments

| Wave | Task ID | Primary Model + Effort | Fallback Model + Effort | Dependencies | Touched Files | Parallel Worktree Notes |
|---|---|---|---|---|---|---|
| 1 | 1 | `opencode/deepseek-v4.1-flash-free` · max (opencode) | `gpt-6.2-sol` · high (codex) | None | `test/integration/catalog.test.ts`<br>`tasks/plan.md` | `search/t1-baseline` Capture reference run first. |
| 2 | 2 | `nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b` · high (opencode) | `gpt-6-luna` · medium (codex) | 1 | `src/search/candidates.ts`<br>`src/db/catalog.ts`<br>`test/unit/catalog.test.ts`<br>`test/integration/catalog.test.ts` | `search/t2-keywords` Parallel with 3. Merge first. |
| 2 | 3 | `nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b` · high (opencode) | `gpt-6-luna` · medium (codex) | 1 | `src/search/hybrid-search.ts`<br>`test/unit/semantic-search.test.ts`<br>`test/unit/search-trace-capture.test.ts`<br>`test/contract/search.test.ts` | `search/t3-semantic` Parallel with 2. Merge second. |
| 3 | 4 | `opencode/deepseek-v4.1-flash-free` · max (opencode) | `gpt-6.2-sol` · high (codex) | 1, 2 | `src/db/catalog.ts`<br>`src/search/candidates.ts`<br>`test/unit/catalog.test.ts`<br>`test/integration/catalog.test.ts` | `search/t4-hydration` Build on the merged reader. |
| 4 | 5 | `gpt-6.2-sol` · high (codex) | `gemini-4-neon` · xhigh (antigravity) | 3, 4 | `src/search/hybrid-search.ts`<br>`test/contract/search.test.ts`<br>`test/contract/playground.test.ts`<br>`test/unit/search-trace-capture.test.ts`<br>`test/integration/search-trace-pg.test.ts` | `search/t5-join` Consume both flows. |
| 5 | 6 | `opencode/deepseek-v4.1-flash-free` · high (opencode) | `gpt-6-luna` · high (codex) | 5 | `src/search/hybrid-search.ts`<br>`src/search/semantic-search.ts`<br>`src/server.ts`<br>`test/unit/search-trace-capture.test.ts`<br>`tasks/plan.md` | `search/t6-latency` Measure the integrated path. |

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
