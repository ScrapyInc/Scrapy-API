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
