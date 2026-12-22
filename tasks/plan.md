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
- [ ] 6. Measure stage timings and validate end-to-end performance.
- [ ] Final checkpoint — Review measured gains and regression results.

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

| Scenario | Samples | Errors | p50 ms | p95 ms | Pool acquisitions | Wait p50 ms | Wait p95 ms | Wait max ms | Refresh commits |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| sequential_one_phrase | 24 | 0 | 78.359 | 79.509 | 24 | 0.062 | 0.093 | 0.321 | — |
| sequential_two_phrases | 24 | 0 | 125.462 | 127.296 | 24 | 0.057 | 0.105 | 0.121 | — |
| concurrent_one_phrase | 32 | 0 | 78.137 | 80.008 | 32 | 1.166 | 5.455 | 5.707 | — |
| concurrent_two_phrases | 32 | 0 | 125.030 | 127.253 | 32 | 0.079 | 5.091 | 5.324 | — |
| concurrent_one_phrase_with_refresh | 32 | 0 | 62.309 | 63.152 | 32 | 0.081 | 5.094 | 6.260 | 19 |
| concurrent_two_phrases_with_refresh | 32 | 0 | 109.091 | 110.627 | 32 | 0.061 | 7.424 | 7.714 | 29 |

- During refresh scenarios every response matched a single catalog version (V1 or V2), never mixed prices, and refresh writer errors were 0. No environment variables, migrations, dependency changes, shared database/Redis/worker changes, or app server were needed; the fixture used only the disposable local Postgres database.

### Task 6 timing and parallel-search measurement

- The sequential reference was rerun from archived commit `a3c9b3077dd7163307d1340cdd3b462f374f1b41` in ignored `Temp/t3-add-search-timing-metrics/utils/baseline`; it printed `TASK1_BASELINE`. This is the actual pre-parallel implementation, not the current test's serial request workload. Both runs used the same disposable Postgres fixture on port 55432, fixed nominal upstream delays, `app.inject`, pool max 4, and nearest-rank percentiles.
- Current results below are from a repeated measurement after one noisy refresh tail sample. Workload sizes are 24 serial requests or 32 concurrent requests (8 at once × 4 waves); each scenario had 3 warmups. RRF and final rankings were validated for every successful sample against the fixed fixture. All values are milliseconds; pool waits summarize each acquisition, including two acquisitions per current vector-hit request.

| Scenario | Samples before/after | Before latency p50/p95 | Parallel latency p50/p95 | Pool wait before/after p50/p95/max | Acquisitions before/after | Rereads | Errors before/after | Refresh commits before/after |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| One phrase, serial requests | 24/24 | 78.166/79.617 | 78.418/79.816 | 0.062/0.093/0.321 → 0.076/0.106/0.169 | 24/48 | 0 | 0/0 | — |
| Two phrases, serial requests | 24/24 | 125.169/126.765 | 78.365/79.972 | 0.057/0.105/0.121 → 0.077/0.149/0.174 | 24/48 | 0 | 0/0 | — |
| One phrase, 8-request bursts | 32/32 | 78.137/80.008 | 77.557/79.769 | 1.166/5.455/5.707 → 0.710/4.207/5.565 | 32/64 | 0 | 0/0 | — |
| Two phrases, 8-request bursts | 32/32 | 125.030/127.253 | 79.000/80.012 | 0.079/5.091/5.324 → 0.462/3.924/4.113 | 32/64 | 0 | 0/0 | — |
| One phrase, bursts with refresh | 32/32 | 62.309/63.152 | 61.899/63.983 | 0.081/5.094/6.260 → 0.529/4.479/4.749 | 32/64 | 32 | 0/0 | 19/20 |
| Two phrases, bursts with refresh | 32/32 | 109.091/110.627 | 77.301/79.491 | 0.061/7.424/7.714 → 0.435/5.325/6.163 | 32/64 | 32 | 0/0 | 29/22 |

- Two-phrase stable latency fell about 37% at p50 and p95 in serial runs, and 36.8%/37.1% in bursts. Two-phrase refresh latency fell 29.1% at p50 and 28.1% at p95. One-phrase stable latency stayed within 0.6 ms of baseline at p50 and 0.2 ms at p95. The first one-phrase refresh run had p95 72.614 ms; four repeats were 63.205, 64.006, 63.821 and 63.983 ms (baseline 63.152 ms), showing host/load tail variation rather than a repeatable regression. No design change was indicated.
- Results and RRF order matched for one and two phrases. Every measured response was checked against the expected final ranking, with 24/24 or 32/32 validations per scenario. Refresh runs produced 20 one-phrase and 22 two-phrase commits in the recorded run, with zero writer errors. All 176 requests succeeded; pool connect errors were zero. Stable scenarios had no snapshot rereads; each refresh response performed one authoritative reread to honor the catalog refresh race.
- Current stage events include keyword branch wall duration, aggregate semantic branch wall duration, per-phrase semantic duration, embedding, Zilliz, hydration, and the authoritative reread flag. Example stable serial one-phrase stage p50/p95: embedding 14.829/15.486, Zilliz 31.591/32.117, keyword 2/2, semantic branch 46/48, hydration 2/3. Two-phrase burst stage p50/p95: embedding 14.395/30.403, Zilliz 17.477/32.085, keyword 4/7, semantic branch 46/47, hydration 4/6. These overlapping durations are diagnostic and must not be summed as request latency.
- The benchmark simulates upstreams with fixed `setTimeout` delays; it does not measure Gemini or Zilliz network latency, throttling, or provider-side tail behavior. Windows timer granularity rounds the nominal delays, as visible in the embedding/Zilliz stage summaries. DB timings and snapshot races use the real disposable local PostgreSQL fixture. No environment, dependency, migration, Redis/worker, shared database, or server changes were made.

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
