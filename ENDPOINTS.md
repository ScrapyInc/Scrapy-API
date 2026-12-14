# Scrapy-API — Exposed Endpoints

Base URL: process-wide (no HTTP credentials required). OpenAPI spec available at `GET /openapi.json`.

## Health

### `GET /health/live`
- **Params:** none
- **Response 200:**
  ```json
  { "status": "ok" }
  ```

### `GET /health/ready`
- **Params:** none
- **Response 200:**
  ```json
  { "status": "ok" }
  ```
- **Response 503:** database unavailable (error body)

## Search

Both endpoints require a single `country` query parameter. Use two ASCII letters, such as `ES` or `es`. Each batch uses that country for all entries. SKU queries preserve leading zeros and match exactly.

Remove `limitPerChain` from client requests. The server uses `CHAIN_SHORTLIST_CAP` (default 6), and product rows include uppercase `countryCode`. A disabled or unknown market returns HTTP 400 with `error.code` set to `UNSUPPORTED_COUNTRY` and an `error.supportedCountries` list. Missing or malformed countries return a field validation error.

When reranking is configured, name search fuses ranked candidates from the enabled sources. It uses the exact `chainId` and retailer SKU to group matching products, applies the per-chain shortlist cap, then submits up to `RERANK_LEN_CAP` rows (default 60) per search. Results are ordered by the reranker score, and the highest-ranked row for each product supplies its price and fields. `RERANK_RESULT_LIMIT` caps the response at 10 distinct products by default after reranking and deduplication. The cap applies independently to each batch entry. Exact SKU results have a score of 10000. Without a configured reranker, local name results use the keyword score.

### `GET /v1/search`
- **Query params:**
  - `country` (required)
  - `queryType` (required): `"name"` | `"sku"`
  - `q` (required): string, 1–200 chars
  - `alternativeQuery` (optional for name searches), 1–200 characters
- **Response 200:** array of scored product objects. Each object is a camelCase `public.products` row (excluding `runId`, `updatedAt`, `nameTokens`, `normalizedName`) plus `score`.
  ```json
  [
    {
      "chainId": "string",
      "countryCode": "IL",
      "itemCode": "string",
      "name": "string",
      "manufacturer": "string | null",
      "currency": "ILS",
      "price": "number (numeric)",
      "packageQuantity": "number | null",
      "packageUnit": "g | ml | unit | null",
      "sourceQuantity": "number | null",
      "sourceUnitQty": "string | null",
      "itemPriceUpdatedAt": "ISO timestamp | null",
      "isWeighted": "boolean",
      "sampleCount": "integer (1-3)",
      "sourceUpdatedAt": "ISO timestamp",
      "newestSourceUpdatedAt": "ISO timestamp",
      "compatibilityMetadata": "object",
      "score": "number"
    }
  ]
  ```
  - Zero matches → `[]`.
- **Errors:** 400 validation or unsupported country, 429 rate-limited, 503 a required search source or reranker is unavailable.

### `POST /v1/search/batch`
- **Query param:** `country` (required)
- **Body:**
  ```json
  { "queries": [ { "id": "string (1-64 chars)", "queryType": "name|sku", "q": "string" } ] }
  ```
  - 1–10 queries with unique IDs. Name entries may include `alternativeQuery`.
- **Response 200:**
  ```json
  {
    "results": [
      {
        "id": "string",
        "items": [ /* same scored product objects as GET /v1/search */ ]
      }
    ]
  }
  ```
  - Results returned in request order.
- **Errors:** 400 validation or unsupported country, 429 rate-limited, 503 a required search source or reranker is unavailable.

## Refreshes

### `POST /v1/refreshes`
- **Body (optional):**
  ```json
  { "chains": ["shufersal", "carrefour", "..."] }
  ```
  - Omit `chains` → defaults to all 10 chains. Non-empty array of valid chain ids.
  - Valid chain ids: `shufersal, carrefour, rami-levy, yochananof, osher-ad, victory, mahsanei-hashuk, hatzi-hinam, tiv-taam, keshet-teamim`
- **Response 202:**
  ```json
  {
    "runId": "uuid",
    "status": "PENDING",
    "statusUrl": "/v1/refreshes/{runId}",
    "dispatchState": "ACKNOWLEDGED | UNCERTAIN"
  }
  ```
- **Errors:** 400 validation, 409 conflict (chain already has active run), 429 rate-limited, 503 dispatch unavailable/rejected.

### `GET /v1/refreshes/{runId}`
- **Path param:** `runId` — UUID (36 hex/dash chars)
- **Response 200:**
  ```json
  {
    "runId": "uuid",
    "origin": "string",
    "status": "string",
    "dispatchState": "string",
    "createdAt": "ISO timestamp",
    "startedAt": "ISO timestamp | null",
    "finishedAt": "ISO timestamp | null",
    "githubRunId": "string | null",
    "requestedChains": ["string"],
    "chains": [
      {
        "chainId": "string",
        "status": "string",
        "attemptCount": "integer",
        "successfulBranchCount": "integer",
        "productCount": "integer",
        "errorCode": "string | null",
        "errorMessage": "string | null"
      }
    ]
  }
  ```
- **Response 404:** unknown run

## Chains

### `GET /v1/chains`
- **Params:** none
- **Response 200:**
  ```json
  {
    "chains": [
      {
        "id": "string",
        "displayName": "string",
        "productCount": "integer",
        "catalogUpdatedAt": "ISO timestamp | null",
        "sourceUpdatedAt": "ISO timestamp | null",
        "isStale": "boolean",
        "latestStatus": "string | null",
        "activeRunId": "uuid | null"
      }
    ]
  }
  ```

## Billing

### `GET /v1/billing/packs`
- **Auth:** public (none)
- **Params:** none
- **Response 200:**
  ```json
  {
    "packs": [
      { "id": "pack_10usd", "amount_usd": 10, "credits": 10000 },
      { "id": "pack_50usd", "amount_usd": 50, "credits": 55000 },
      { "id": "pack_100usd", "amount_usd": 100, "credits": 115000 }
    ],
    "mock_topup_enabled": true
  }
  ```

### `GET /v1/billing/balance`
- **Auth:** session cookie
- **Params:** none
- **Response 200:** returns `{ "balance": 0, "updated_at": null }` when no balance row exists.
  ```json
  {
    "balance": "integer",
    "updated_at": "ISO timestamp | null"
  }
  ```
- **Errors:** 401 `UNAUTHORIZED`, 503 `UNAVAILABLE`.

### `GET /v1/billing/transactions`
- **Auth:** session cookie
- **Query params:**
  - `limit` (optional): integer, 1–100, default `20`
  - `offset` (optional): integer, `>= 0`, default `0`
- **Response 200:**
  ```json
  {
    "transactions": [
      {
        "id": "uuid",
        "amount": "integer",
        "reason": "string",
        "reference_id": "string | null",
        "created_at": "ISO timestamp"
      }
    ],
    "limit": "integer",
    "offset": "integer",
    "has_more": "boolean"
  }
  ```
- **Errors:** 400 `VALIDATION_ERROR`, 401 `UNAUTHORIZED`, 503 `UNAVAILABLE`.

### `POST /v1/billing/credits/mock-topup`
- **Auth:** session cookie + `X-CSRF-Token` header
- **Notes:** Grants real credits to the signed-in developer account and charges nothing.
- **Body:**
  ```json
  {
    "pack_id": "pack_10usd | pack_50usd | pack_100usd",
    "reference_id": "string (optional, 1-128 chars of [A-Za-z0-9_.:-])"
  }
  ```
- **Response 200:**
  ```json
  {
    "developer_id": "uuid",
    "previous_balance": "integer",
    "added_credits": "integer",
    "new_balance": "integer",
    "transaction_id": "uuid"
  }
  ```
- **Errors:** 400 `INVALID_PACK` or `INVALID_REFERENCE_ID`, 401 `UNAUTHORIZED`, 403 `MOCK_TOPUP_DISABLED` (or CSRF error), 409 `DUPLICATE_TRANSACTION`, 503 `UNAVAILABLE`.

## Usage

### `GET /v1/usage`
- **Auth:** session cookie
- **Params:** none
- **Notes:** Counts are account-level. Returns 503 `USAGE_UNAVAILABLE` when Redis is not configured.
- **Response 200:**
  ```json
  {
    "tier": {
      "id": "free | paid_starter | paid_pro",
      "name": "string",
      "daily_search_cap": "integer | null",
      "monthly_search_cap": "integer | null"
    },
    "daily_count": "integer",
    "monthly_count": "integer",
    "daily_reset_at": "ISO timestamp",
    "monthly_reset_at": "ISO timestamp"
  }
  ```
- **Errors:** 401 `UNAUTHORIZED`, 503 `USAGE_UNAVAILABLE`.

## Error Envelope

All errors return:
```json
{ "error": { "code": "string", "message": "string", "details": [...] }, "requestId": "uuid" }
```
Common codes: `VALIDATION_ERROR`, `RATE_LIMITED`, `UNAVAILABLE`, `REFRESH_CONFLICT`, `DISPATCH_UNAVAILABLE`, `NOT_FOUND`.

- Rate-limited responses include a `retry-after` header.
- All responses include an `x-request-id` header.
