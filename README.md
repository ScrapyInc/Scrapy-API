# Supermarket API

Standalone HTTP service for sampled supermarket price estimates. Neuton calls it server-to-server. Ingestion is a separate process and is not part of this service.

The design is in `SPEC-supermarket-api.md`. Shared catalog rules are in `SPEC-supermarket-scraper.md`. The implementation plan is in `tasks/plan.md`.

## Commands

Run these from the repository root:

```
npm ci
npm run dev
npm run typecheck
npm run lint
npm test
npm run test:integration
npm run build
npm start
```

`npm run lint:eslint` runs strict ESLint and rejects comments in JavaScript and TypeScript files under any `src/` directory. Source files cannot use inline ESLint directives. Lefthook checks staged files, and the `quality-js` CI job checks the repository. Run `npx lefthook install` to enable the local hook.

ESLint uses TypeScript 6. `npm run typecheck` and `npm run build` explicitly use the TypeScript 7 compiler installed as `typescript-7`.

`npm run dev` and `npm start` listen on `0.0.0.0` and `PORT` (default 3000). Both load a root `.env` when that file exists. A variable already set in the environment wins over the file. Tests do not load `.env`.

This service owns no schema and has no migration command. It reads the scraper-owned `public.products` tables and never issues DDL. Integration tests apply a read-only copy of the scraper's migrations 001–005 from `test/fixtures/scraper-schema/` to a disposable PostgreSQL cluster under `Temp/pg-api`, and delete it when they finish. They refuse any URL whose database name does not start with `supermarket_api_test`.

## Configuration

Copy `.env.example` only as a name checklist. Boot requires `DATABASE_URL`, `SERVICE_DATABASE_URL`, `REDIS_URL`, and `API_KEY_PEPPER`, plus the console auth variables below. This version has no `SEARCH_API_KEY`, no `ADMIN_API_KEY`, and no separate database roles. A non-local database URL must not use `sslmode=disable`.

If the database uses a CA outside Node's default trust store, provision its CA certificate and set `DATABASE_SSLROOTCERT=certs/supabase-ca.crt` in `.env`. Use the same certificate as the scraper. Relative paths resolve from the process working directory; absolute paths also work. The API enforces certificate and hostname verification for remote databases, including when the URL contains `sslmode=require`. It also supports a URL `sslrootcert` when the environment setting is absent. Certificate files under `certs/` are ignored by Git.

Authenticated `GET /v1/search` caches complete successful results in Redis for one hour from insertion when `CACHE_SEARCH` is enabled. Repeat requests with the same normalized inputs skip retrieval. Set `CACHE_SEARCH=false` to keep every authenticated search live. The playground never uses this cache.

Search requires `country` on every request. Set `CATALOG_IDENTITY_MANIFEST_PATH` to the pinned Scrapy-Scraper identity manifest for local bindings. Set `SEARCH_MARKET_BINDINGS` to a JSON array such as `[{"country":"IL","kind":"local","adapterId":"catalog","enabled":true,"chainIds":["carrefour"]}]`. Each local binding lists the chain IDs it serves for that country. An empty binding list supports zero markets. `CHAIN_SHORTLIST_CAP` defaults to 6. Local market activation depends on a reconciled, country-tagged catalog. See [the search contract](ENDPOINTS.md#search).

To enable Cohere reranking for product-name search, set `RERANK_MODEL=rerank-v5.0-fast` and set `RERANK_API_KEY` to your Cohere API key. When upgrading from NVIDIA reranking, update both values before restarting the API. Reranked results expose Cohere relevance scores in `score`.

For keyword-only search, leave `RERANK_MODEL` and all three `ZILLIZ_*` values unset. To add vector retrieval alongside Cohere reranking, set `ZILLIZ_URI`, `ZILLIZ_TOKEN`, `ZILLIZ_COLLECTION`, and `EMBEDDING_API_KEY` as well. The Zilliz collection stores a single FloatVector field named `vector`, and `EMBEDDING_MODEL` and `EMBEDDING_DIMENSIONS` must match the model and dimensions the scraper indexed. Unset all three `ZILLIZ_*` values together to use keyword retrieval with Cohere reranking. Legacy `NVIDIA_API_KEY` and `VECTOR_SEARCH_DIMENSIONS` are ignored.

`EMBEDDING_MODEL` defaults to `gemini-embedding-2`, `EMBEDDING_DIMENSIONS` defaults to 768, and `EMBEDDING_BASE_URL` defaults to `https://generativelanguage.googleapis.com/v1beta`. `VECTOR_SEARCH_TOP_K` defaults to 100 per phrase. Set `VECTOR_SIMILARITY_THRESHOLD` to keep only hits at or above the specified cosine similarity, from -1 to 1. `RERANK_LEN_CAP` defaults to 60 submitted rows per logical name search. `RERANK_RESULT_LIMIT` defaults to 10 returned products per reranked name search; set it to a positive integer to change the limit.

For Render, upload the CA as a secret file (for example `supabase-ca.crt`) and set `DATABASE_SSLROOTCERT=/etc/secrets/supabase-ca.crt`, then redeploy with the updated API. Keep the existing `DATABASE_URL`. A local certificate file is not automatically available on Render.

Connection and query failures log `phase` and `databaseCode` without driver messages, credentials, or query text. `SELF_SIGNED_CERT_IN_CHAIN` means the database CA needs configuring. `/health/ready` checks connectivity; `/health/live` only checks that the process is running.

`DB_CONNECTION_TIMEOUT_MS` defaults to 15000 in development and 5000 in other environments. An explicit value overrides the default. A startup log with `errorKind: connect_timeout` and `phase: connect` means PostgreSQL did not finish connecting within that window. The startup `SELECT 1` runs after the connection succeeds.

Development keeps one established connection in each catalog and service pool after idle eviction. The `Catalog snapshot complete` debug log reports the admission wait, pool checkout, and snapshot duration separately.

`POST /v1/refreshes` is implemented. It admits a run only when all four GitHub settings below are present, then asks GitHub to dispatch a workflow. The scraper does not yet have a manual-run path, so a successful dispatch does not finish ingestion. Without those settings the route returns `503 DISPATCH_UNAVAILABLE` and does not create a run.

These four are required together only for dispatch:

| Name                 | Where it comes from                                                                                                                                                   |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GITHUB_REPOSITORY`  | `owner/name` of the repo that will contain the ingestion workflow. This repo's GitHub remote is `osherz80/Scrapy-API`.                                                |
| `GITHUB_WORKFLOW_ID` | The workflow file name, such as `refresh.yml`, or the numeric id shown on that workflow's Actions page. This repo does not have that file yet.                        |
| `GITHUB_REF`         | The git ref to run. For this repo's default branch that is `refs/heads/main`.                                                                                         |
| `GITHUB_TOKEN`       | A token you create under GitHub Settings → Developer settings → Personal access tokens, with permission to dispatch Actions on that repository. GitHub shows it once. |

Optional values default to a 48-hour stale window, 60 search requests per minute, 5 refresh triggers per minute, a 15-second database statement timeout, a 30-second request budget, and database concurrency of 2. `LOG_ENV=production` forces the log level to at least `info`.

`SERATCH_RETRY_AFTER` defaults to 3,000 ms. When the catalog queue is full or admission times out, the API rounds this delay up to whole seconds for the `Retry-After` header.

## Console authentication

The console uses an opaque session cookie. There is no JWT and no `/v1/auth/login` or `/v1/auth/refresh` route. Search, refresh, and billing top-up still require a bearer API key. A session cookie cannot call those routes, and an API key cannot call console routes.

| Name                         | Purpose                                                                                                                                               |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `REDIS_URL`                  | Sign-in and credential-write limits. The process refuses to start when Redis is unreachable.                                                          |
| `CACHE_SEARCH`               | Authenticated `/v1/search` Redis result cache. Defaults to `true`. Set `false` or `0` to disable cache lookups and writes.                            |
| `APP_ORIGIN`                 | Exact console origin, with no path or trailing slash. Local development uses `http://localhost:5173`. Production uses `https://scrapy-dev.pages.dev`. |
| `TRUST_PROXY`                | Set to `1` on Render so the first `X-Forwarded-For` hop is the client. Leave it unset or `false` locally.                                             |
| `AUTH_RATE_LIMIT_KEY_SECRET` | At least 32 characters. HMAC key for the per-account limiter. The raw email is never stored in Redis.                                                 |
| `GOOGLE_CLIENT_ID`           | Google OAuth client id.                                                                                                                               |
| `GOOGLE_CLIENT_SECRET`       | Google OAuth client secret.                                                                                                                           |
| `GOOGLE_OAUTH_FLOW_KEY`      | 32 bytes, as 64 hex characters or 43 unpadded base64url characters. Encrypts the PKCE verifier.                                                       |

The Google redirect URI is `${APP_ORIGIN}/v1/auth/google/callback`. Register that exact URI for production and for local development.

Reset the service database by dropping it and applying `src/db/service/schema.sql`. Do not migrate, backfill, or restore old accounts, sessions, API keys, or credit rows. Users sign up again and issue new keys.

A timer every 60 seconds deletes expired pre-auth contexts, expired Google attempts, and sessions whose effective expiry is more than 30 days old. A cleanup failure is logged as `session_cleanup_failed` and does not stop the process.

## HTTP

Search and refresh use a developer API key. Console routes use the session cookie. `GET /openapi.json` lists both.

| Method | Path                   | Result                                                                                                    |
| ------ | ---------------------- | --------------------------------------------------------------------------------------------------------- |
| GET    | `/health/live`         | `200` when the process is up. No database call.                                                           |
| GET    | `/health/ready`        | `200` after `SELECT 1`. `503` and `Retry-After: 5` when the database check fails.                         |
| GET    | `/v1/search`           | Required `country`, `queryType` and `q`. Zero matches is `200` and `[]`.                                  |
| POST   | `/v1/refreshes`        | `202` when a run is admitted. `409` when a chain is already reserved. `503` when dispatch is unavailable. |
| GET    | `/v1/refreshes/:runId` | Run and per-chain status. Unknown id is `404`.                                                            |
| GET    | `/v1/chains`           | Product count, publication time, source watermark, stale flag, active run.                                |

Search is limited to 60 requests per minute and refresh triggers to 5 per minute, for the whole process. Over the limit is `429` with `Retry-After`. Error bodies use `{ "error": { "code", "message" }, "requestId" }`. The request id is also returned in `x-request-id`.

URL-encode Hebrew search text when using curl from Windows. For example, this searches for `חלב` without depending on the terminal's text encoding:

```powershell
curl.exe "http://localhost:3000/v1/search?country=IL&queryType=name&q=%D7%97%D7%9C%D7%91"
```

## Search results

Since 2026-11-01 search returns raw rows, not Neuton's legacy price envelope. Each item is a flat object:

```json
{
  "score": 9500,
  "chainId": "shufersal",
  "itemCode": "11210000094",
  "itemName": "רוטב טבסקו 60 מ\"ל",
  "...": "every other column"
}
```

The keys are the camelCase form of the `public.products` columns. The API strips `runId`, `updatedAt`, `nameTokens`, and (defensively) `normalizedName`. `subchainId` and `storeId` stay. Values are database-native: `itemPrice` is the stored text, `sampleCount` is a number, timestamps are ISO strings. The API does not format money, convert units, or compute comparison prices — the consumer owns that mapping.

Columns are discovered with `SELECT *` plus that one denylist, so a new non-internal scraper column appears without an API change. Name recall matches an exact `itemCode`, an exact normalized `itemName` (`lower(btrim(item_name))`), or a `nameTokens` overlap. Name matches must score above 2500. SKU matches are exact `itemCode` equality, score 10000, and leading zeros are significant.

## Render

`render.yaml` describes a free web service. Build is `npm ci` then `npm run build` from the repository root. Start is `npm start`, which listens on `0.0.0.0`. Leave Render's root directory empty. The health check path is `/health/live`. Node is pinned to 24.14.0. This file is not a deploy, and no Neuton client URL is changed here.

On 2026-10-31 a warm name lookup against the local fixture (about 30 products, local PostgreSQL 18) averaged 2.2 ms, and ten lookups in one snapshot took 12.7 ms. That fixture is not the free-tier catalog, so the 2 second and 10 second budgets are not claimed for Render. Starting the disposable database is excluded from those warm figures.

## Logging

Call sites use the `Logger` interface. A facade filters by level, stamps `service`, `environment`, and `version`, and redacts authorization headers, cookies, passwords, and tokens. The console transport writes one JSON line. Tests use the in-memory transport.
