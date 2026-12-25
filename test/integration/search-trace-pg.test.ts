import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';

import pg from 'pg';

import { buildApp } from '../../src/app.ts';
import {
  buildSearchTraceConfigSnapshot,
  loadConfig,
} from '../../src/config.ts';
import { createMarketRegistry } from '../../src/contracts/markets.ts';
import { PgCatalog, type VectorCatalogReader } from '../../src/db/catalog.ts';
import { assertLocalTestDatabase, createEvalsPool } from '../../src/db/pool.ts';
import { HttpError } from '../../src/http/errors.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { createHybridSearch } from '../../src/search/hybrid-search.ts';
import type { StoredProduct } from '../../src/search/rank.ts';
import { buildRerankPassage } from '../../src/search/rerank.ts';
import { tokenize } from '../../src/search/score.ts';
import type { VectorHit } from '../../src/search/semantic-search.ts';
import { createPgSearchTraceSink } from '../../src/search/trace-sink.ts';
import type {
  SearchTraceStageOutputs,
  SearchTraceTimingsMs,
} from '../../src/search/trace-types.ts';
import { createTestPlaygroundConfig } from '../fixtures/config.ts';
import { must } from '../helpers/assert.ts';
import { createStubRedis } from '../helpers/store-stubs.ts';
import { localTestDatabase, stopLocalTestDatabase } from './postgres-server.ts';

after(async () => {
  await stopLocalTestDatabase();
});

const SCHEMA_SQL = readFileSync(
  new URL('../fixtures/evals-schema/schema.sql', import.meta.url),
  'utf8',
);

const SECRETS = {
  embeddingApiKey: 'fixture-embedding-key-a5-secret',
  rerankApiKey: 'fixture-rerank-key-a5-secret',
  zillizToken: 'fixture-zilliz-token-a5-secret',
} as const;
const UPSTREAM_RESPONSE_BODY = 'fixture-upstream-response-body-a5';

function assertTraceRedacted(label: string, value: unknown): void {
  const serialized = JSON.stringify(value);
  const forbidden = [
    ['embeddingApiKey', SECRETS.embeddingApiKey],
    ['rerankApiKey', SECRETS.rerankApiKey],
    ['zillizToken', SECRETS.zillizToken],
    ['upstreamResponseBody', UPSTREAM_RESPONSE_BODY],
  ] as const;
  for (const [name, secret] of forbidden) {
    assert.equal(serialized.includes(secret), false, `${label} leaked ${name}`);
  }
}

const PRODUCTS: readonly StoredProduct[] = [
  {
    chainId: 'shufersal',
    countryCode: 'IL',
    itemCode: '7290012345678',
    itemName: 'משקה שיבולת שועל',
    manufactureName: 'אוטלי',
    itemPrice: '14.90',
    quantity: '1',
    unitQty: 'ליטר',
    nameTokens: tokenize('משקה שיבולת שועל'),
    runId: '00000000-0000-4000-8000-000000000001',
    updatedAt: '2026-12-20T00:00:00.000Z',
  },
  {
    chainId: 'shufersal',
    countryCode: 'IL',
    itemCode: '7290000000123',
    itemName: 'oat milk barista',
    manufactureName: 'Oatly',
    itemPrice: '13.50',
    quantity: '1',
    unitQty: 'L',
    nameTokens: tokenize('oat milk barista'),
    runId: '00000000-0000-4000-8000-000000000001',
    updatedAt: '2026-12-20T00:00:00.000Z',
  },
];

interface TraceRow {
  request_id: string;
  created_at: Date;
  source: string;
  country: string;
  query_type: string;
  q: string;
  alternative_query: string | null;
  search_mode: string;
  status: string;
  error_stage: string | null;
  error_code: string | null;
  config_snapshot: Record<string, unknown>;
  timings_ms: SearchTraceTimingsMs;
  stage_outputs: SearchTraceStageOutputs;
  candidates_scored: number;
  shortlist_count: number;
  result_count: number;
}

async function provisionEvalsDatabase(baseUrl: string): Promise<string> {
  const adminPool = new pg.Pool({ connectionString: baseUrl });
  try {
    const existing = await adminPool.query(
      "SELECT 1 FROM pg_database WHERE datname = 'supermarket_api_test_evals'",
    );
    if (existing.rowCount === 0) {
      await adminPool.query('CREATE DATABASE supermarket_api_test_evals');
    }
  } finally {
    await adminPool.end();
  }
  const url = new URL(baseUrl);
  url.pathname = '/supermarket_api_test_evals';
  const evalsUrl = url.toString();
  assertLocalTestDatabase(evalsUrl);
  return evalsUrl;
}

function pendingRetrieval() {
  return {
    keywordStarted: Promise.withResolvers<undefined>(),
    keywordReady: Promise.withResolvers<undefined>(),
    catalogReleased: Promise.withResolvers<undefined>(),
    primaryStarted: Promise.withResolvers<undefined>(),
    primary: Promise.withResolvers<VectorHit[]>(),
    alternativeStarted: Promise.withResolvers<undefined>(),
    alternative: Promise.withResolvers<VectorHit[]>(),
  };
}

test('search traces persist to Postgres keyed by x-request-id for ok, sku, 0-result, playground, and 503', {
  timeout: 45_000,
}, async () => {
  const baseUrl = await localTestDatabase();
  const evalsDatabaseUrl = await provisionEvalsDatabase(baseUrl);
  const evalsPool = createEvalsPool(evalsDatabaseUrl, 3_000);

  const logger = createLoggerFactory({
    level: 'warn',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();

  const baseEnv = {
    DATABASE_URL: baseUrl,
    SERVICE_DATABASE_URL: baseUrl,
    EVALS_DATABASE_URL: evalsDatabaseUrl,
    REDIS_URL: 'redis://127.0.0.1:46380',
    APP_ORIGIN: 'http://127.0.0.1:5173',
    API_KEY_PEPPER: 'test-pepper-32-characters-minimum-length',
    AUTH_RATE_LIMIT_KEY_SECRET: 'test-rate-limit-key-32-characters-minimum',
    GOOGLE_CLIENT_ID: 'test-google-client-id',
    GOOGLE_CLIENT_SECRET: 'test-google-client-secret',
    GOOGLE_OAUTH_FLOW_KEY: 'a'.repeat(64),
    APP_VERSION: 'test-sha',
  };

  const startupConfig = loadConfig({
    ...baseEnv,
    EMBEDDING_API_KEY: SECRETS.embeddingApiKey,
    RERANK_API_KEY: SECRETS.rerankApiKey,
    RERANK_MODEL: 'rerank-v5.0-fast',
    EMBEDDING_MODEL: 'gemini-embedding-2',
    EMBEDDING_DIMENSIONS: '1536',
    ZILLIZ_URI: 'https://127.0.0.1:4443',
    ZILLIZ_TOKEN: SECRETS.zillizToken,
    ZILLIZ_COLLECTION: 'products_v1',
    VECTOR_SEARCH_TOP_K: '100',
    VECTOR_SIMILARITY_THRESHOLD: '0.45',
  });
  assert.equal(startupConfig.semanticSearch?.dimensions, 1536);

  const disabledSemanticConfig = loadConfig({
    ...baseEnv,
    RERANK_API_KEY: SECRETS.rerankApiKey,
    RERANK_MODEL: 'rerank-v5.0-fast',
  });
  const disabledTraceConfigSnapshot = buildSearchTraceConfigSnapshot(
    disabledSemanticConfig,
  );
  assert.equal(disabledTraceConfigSnapshot.embeddingModel, null);
  assert.equal(disabledTraceConfigSnapshot.vectorDimensions, null);
  assert.equal(disabledTraceConfigSnapshot.rerankModel, 'rerank-v5.0-fast');

  const markets = createMarketRegistry([
    {
      country: 'IL',
      kind: 'local',
      adapterId: 'catalog',
      enabled: true,
      chainIds: ['shufersal'],
    },
  ]);

  const catalogPool = new pg.Pool({ connectionString: baseUrl, max: 1 });
  const pgCatalog = new PgCatalog(catalogPool, logger);
  let pending: ReturnType<typeof pendingRetrieval> | undefined;
  const catalog = {
    async withSnapshot<T>(
      fn: (reader: VectorCatalogReader) => Promise<T>,
    ): Promise<T> {
      const retrieval = pending;
      try {
        return await pgCatalog.withSnapshot(() =>
          fn({
            findBySku(code) {
              return Promise.resolve(
                PRODUCTS.filter((product) => product.itemCode === code),
              );
            },
            async findNameCandidates(phrase) {
              if (retrieval) {
                retrieval.keywordStarted.resolve(undefined);
                await retrieval.keywordReady.promise;
              }
              if (phrase.includes('שיבולת') || phrase.includes('oat')) {
                return [...PRODUCTS];
              }
              return [];
            },
            findByDocumentIds(ids) {
              if (ids.includes('100234')) {
                return Promise.resolve([
                  must(PRODUCTS[0], 'expected first product'),
                ]);
              }
              return Promise.resolve([]);
            },
          }),
        );
      } finally {
        retrieval?.catalogReleased.resolve(undefined);
      }
    },
  };

  const rerankPassagesSeen: string[] = [];
  const hybridSearch = createHybridSearch({
    catalog,
    logger,
    chainCap: startupConfig.chainShortlistCap,
    rerankCap: startupConfig.rerankLenCap,
    resultLimit: startupConfig.rerankResultLimit,
    searchVectors(phrase) {
      if (pending) {
        if (phrase === 'oat milk') {
          pending.primaryStarted.resolve(undefined);
          return pending.primary.promise;
        }
        pending.alternativeStarted.resolve(undefined);
        return pending.alternative.promise;
      }
      if (phrase.includes('שיבולת')) {
        return Promise.resolve([{ documentId: '100234', similarity: 0.8231 }]);
      }
      return Promise.resolve([]);
    },
    rerank(_query, passages) {
      rerankPassagesSeen.push(...passages);
      return Promise.resolve(
        passages.map((passage) =>
          passage.includes('משקה שיבולת שועל') ? 8.42 : 3.1,
        ),
      );
    },
  });
  const rerankOnlySearch = createHybridSearch({
    catalog,
    logger,
    chainCap: disabledSemanticConfig.chainShortlistCap,
    rerankCap: disabledSemanticConfig.rerankLenCap,
    resultLimit: disabledSemanticConfig.rerankResultLimit,
    rerank(_query, passages) {
      return Promise.resolve(passages.map(() => 1));
    },
  });

  const traceSink = createPgSearchTraceSink(evalsPool, logger);
  const traceConfigSnapshot = buildSearchTraceConfigSnapshot(startupConfig);
  assert.equal(traceConfigSnapshot.embeddingModel, 'gemini-embedding-2');
  assert.equal(traceConfigSnapshot.vectorDimensions, 1536);
  assert.equal(typeof traceConfigSnapshot.vectorDimensions, 'number');
  assertTraceRedacted('config snapshot', traceConfigSnapshot);
  const redis = createStubRedis({ eval: () => Promise.resolve([0, 1]) });

  const app = buildApp({
    config: {
      ...startupConfig,
      playground: createTestPlaygroundConfig({
        enabled: true,
        turnstileSecretKey: 'fixture-turnstile',
      }),
    },
    logger,
    catalog,
    redis,
    turnstileVerifier: {
      verify() {
        return Promise.resolve({ status: 'verified' });
      },
    },
    searchConfig: {
      markets,
      chainShortlistCap: startupConfig.chainShortlistCap,
      hybridSearch,
      traceSink,
      traceConfigSnapshot,
    },
  });

  const untraceApp = buildApp({
    config: startupConfig,
    logger,
    catalog,
    searchConfig: {
      markets,
      chainShortlistCap: startupConfig.chainShortlistCap,
      hybridSearch,
    },
  });

  const disabledSemanticApp = buildApp({
    config: disabledSemanticConfig,
    logger,
    catalog,
    searchConfig: {
      markets,
      chainShortlistCap: disabledSemanticConfig.chainShortlistCap,
      hybridSearch: rerankOnlySearch,
      traceSink,
      traceConfigSnapshot: disabledTraceConfigSnapshot,
    },
  });

  const fetchRow = async (requestId: string): Promise<TraceRow | undefined> => {
    const result = await evalsPool.query<TraceRow>(
      'SELECT * FROM public.search_traces WHERE request_id = $1',
      [requestId],
    );
    return result.rows[0];
  };

  try {
    // Apply vendored DDL twice to verify idempotency.
    await evalsPool.query(SCHEMA_SQL);
    await evalsPool.query(SCHEMA_SQL);

    // 1. Hybrid name search with alternativeQuery
    const queryUrl = `/v1/search?country=IL&queryType=name&q=${encodeURIComponent('משקה שיבולת שועל')}&alternativeQuery=${encodeURIComponent('oat milk')}`;
    const baselineResponse = await untraceApp.inject(queryUrl);
    rerankPassagesSeen.length = 0;
    const response = await app.inject(queryUrl);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body, baselineResponse.body);
    const nameRequestId = String(response.headers['x-request-id']);
    await traceSink.drain(3_000);

    const nameRow = await fetchRow(nameRequestId);
    assert.ok(nameRow);
    assert.equal(nameRow.source, 'search');
    assert.equal(nameRow.country, 'IL');
    assert.equal(nameRow.query_type, 'name');
    assert.equal(nameRow.q, 'משקה שיבולת שועל');
    assert.equal(nameRow.alternative_query, 'oat milk');
    assert.equal(nameRow.search_mode, 'hybrid');
    assert.equal(nameRow.status, 'ok');
    assert.equal(nameRow.error_stage, null);
    assert.equal(nameRow.error_code, null);
    assert.equal(nameRow.shortlist_count, 2);
    assert.equal(nameRow.result_count, 2);
    assert.equal(nameRow.candidates_scored, 3);
    assert.deepEqual(nameRow.config_snapshot, traceConfigSnapshot);
    assert.equal(nameRow.config_snapshot.embeddingModel, 'gemini-embedding-2');
    assert.equal(nameRow.config_snapshot.vectorDimensions, 1536);
    assert.equal(typeof nameRow.config_snapshot.vectorDimensions, 'number');
    assertTraceRedacted('configured trace row', nameRow);
    const configuredDimension = await evalsPool.query<{
      dim_type: string;
      dim: string;
    }>(
      "SELECT jsonb_typeof(config_snapshot->'vectorDimensions') AS dim_type, config_snapshot->>'vectorDimensions' AS dim FROM public.search_traces WHERE request_id = $1",
      [nameRequestId],
    );
    const configuredDimRow = must(
      configuredDimension.rows[0],
      'expected configured dimension row',
    );
    assert.equal(configuredDimRow.dim_type, 'number');
    assert.equal(configuredDimRow.dim, '1536');
    assert.equal(nameRow.timings_ms.totalMs >= 0, true);
    assert.equal(nameRow.stage_outputs.vectorRawHits.length, 1);
    assert.equal(nameRow.stage_outputs.vectorResolved.length, 1);
    assert.equal(nameRow.stage_outputs.keywordHits.length, 2);
    assert.deepEqual(nameRow.stage_outputs.liveHits, []);
    assert.equal(nameRow.stage_outputs.fusedResults.length, 2);
    assert.deepEqual(
      nameRow.stage_outputs.rerankShortlist.map((entry) => entry.passage),
      rerankPassagesSeen,
    );
    const firstFinalResult = must(
      nameRow.stage_outputs.finalResults[0],
      'expected final result',
    );
    assert.equal(firstFinalResult.sku, '7290012345678');
    assert.equal(firstFinalResult.score, 8.42);
    assert.equal(
      firstFinalResult.passage,
      buildRerankPassage(must(PRODUCTS[0], 'expected first product')),
    );

    // 2. SKU search and 0-result name search
    const skuRes = await app.inject(
      '/v1/search?country=IL&queryType=sku&q=7290012345678',
    );
    assert.equal(skuRes.statusCode, 200);
    const zeroRes = await app.inject(
      '/v1/search?country=IL&queryType=name&q=nothing-matches',
    );
    assert.equal(zeroRes.statusCode, 200);
    assert.deepEqual(zeroRes.json(), []);

    // 3. Persist both failure stages while the other branch is still pending.
    for (const stage of ['semantic', 'local_db'] as const) {
      const retrieval = pendingRetrieval();
      pending = retrieval;
      const route =
        stage === 'semantic' ? '/v1/search' : '/v1/playground/search';
      const errorResponse = Promise.resolve(
        app.inject({
          method: 'GET',
          url: `${route}?country=IL&queryType=name&q=oat%20milk&alternativeQuery=barista`,
          headers: { 'x-turnstile-token': 'fixture-failure' },
        }),
      );
      try {
        await Promise.all([
          retrieval.keywordStarted.promise,
          retrieval.primaryStarted.promise,
          retrieval.alternativeStarted.promise,
        ]);
        assert.equal(catalogPool.idleCount, 0);
        if (stage === 'semantic') {
          retrieval.primary.reject(
            new Error(`upstream semantic timeout: ${UPSTREAM_RESPONSE_BODY}`),
          );
        } else {
          retrieval.alternative.resolve([
            { documentId: '100234', similarity: 0.8 },
          ]);
          await new Promise<void>((resolve) => setImmediate(resolve));
          retrieval.keywordReady.reject(
            new HttpError(
              503,
              'UNAVAILABLE',
              'Database unavailable',
              undefined,
              5,
            ),
          );
        }

        const errorRes = await errorResponse;
        assert.equal(errorRes.statusCode, 503);
        assertTraceRedacted('503 error response', errorRes.body);
        const requestId = String(errorRes.headers['x-request-id']);
        await traceSink.drain(3_000);
        const errorRow = await fetchRow(requestId);
        assert.ok(errorRow);
        assert.equal(
          errorRow.source,
          stage === 'semantic' ? 'search' : 'playground_search',
        );
        assert.equal(errorRow.status, 'error');
        assert.equal(errorRow.error_stage, stage);
        assert.equal(errorRow.error_code, 'UNAVAILABLE');
        assert.equal(errorRow.config_snapshot.vectorDimensions, 1536);
        assert.equal(errorRow.candidates_scored, 0);
        assert.equal(errorRow.result_count, 0);
        assert.equal(errorRow.shortlist_count, 0);
        assert.deepEqual(errorRow.stage_outputs.keywordHits, []);
        assert.deepEqual(errorRow.stage_outputs.finalResults, []);
        assertTraceRedacted('error trace row', errorRow);

        if (stage === 'semantic') {
          assert.equal(errorRow.timings_ms.localDbMs, 0);
          assert.deepEqual(errorRow.stage_outputs.vectorRawHits, []);
          assert.equal(catalogPool.idleCount, 0);
          retrieval.keywordReady.resolve(undefined);
          retrieval.alternative.reject(
            new Error('late semantic sibling failure'),
          );
        } else {
          assert.deepEqual(errorRow.stage_outputs.vectorRawHits, [
            {
              phrase: 'barista',
              rank: 1,
              documentId: '100234',
              similarity: 0.8,
            },
          ]);
          retrieval.primary.resolve([{ documentId: '999', similarity: 0.95 }]);
        }
        await retrieval.catalogReleased.promise;
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(catalogPool.idleCount, 1);
        await traceSink.drain(3_000);
        assert.deepEqual(await fetchRow(requestId), errorRow);
      } finally {
        retrieval.keywordReady.resolve(undefined);
        retrieval.primary.resolve([]);
        retrieval.alternative.resolve([]);
        pending = undefined;
      }
    }

    // 4. Playground search
    const playRes = await app.inject({
      method: 'GET',
      url: queryUrl.replace('/v1/search', '/v1/playground/search'),
      headers: { 'x-turnstile-token': 'tok-1' },
    });
    assert.equal(playRes.statusCode, 200);
    assert.equal(playRes.body, response.body);

    // 5. Rerank-only hybrid search with semantic search disabled
    const disabledRes = await disabledSemanticApp.inject(
      '/v1/search?country=IL&queryType=name&q=oat%20milk',
    );
    assert.equal(disabledRes.statusCode, 200);

    // 6. Validation 400 error (must not persist)
    const badRes = await app.inject('/v1/search?queryType=name&q=oat');
    assert.equal(badRes.statusCode, 400);

    await traceSink.drain(3_000);

    const skuRow = await fetchRow(String(skuRes.headers['x-request-id']));
    assert.ok(skuRow);
    assert.equal(skuRow.query_type, 'sku');
    assert.equal(skuRow.status, 'ok');
    assert.equal(skuRow.shortlist_count, 0);
    assert.equal(skuRow.result_count, 1);
    assert.deepEqual(skuRow.stage_outputs.vectorRawHits, []);
    assert.deepEqual(skuRow.stage_outputs.rerankShortlist, []);
    assertTraceRedacted('sku trace row', skuRow);

    const zeroRow = await fetchRow(String(zeroRes.headers['x-request-id']));
    assert.ok(zeroRow);
    assert.equal(zeroRow.status, 'ok');
    assert.equal(zeroRow.result_count, 0);
    assert.equal(zeroRow.shortlist_count, 0);
    assertTraceRedacted('zero-result trace row', zeroRow);

    const playRow = await fetchRow(String(playRes.headers['x-request-id']));
    assert.ok(playRow);
    assert.equal(playRow.source, 'playground_search');
    assert.equal(playRow.status, 'ok');
    assert.equal(playRow.candidates_scored, nameRow.candidates_scored);
    assert.equal(playRow.shortlist_count, nameRow.shortlist_count);
    assert.deepEqual(playRow.stage_outputs, nameRow.stage_outputs);
    assertTraceRedacted('playground trace row', playRow);

    const disabledRequestId = String(disabledRes.headers['x-request-id']);
    const disabledRow = await fetchRow(disabledRequestId);
    assert.ok(disabledRow);
    assert.equal(disabledRow.source, 'search');
    assert.equal(disabledRow.search_mode, 'hybrid');
    assert.equal(disabledRow.status, 'ok');
    assert.equal(disabledRow.config_snapshot.embeddingModel, null);
    assert.equal(disabledRow.config_snapshot.vectorDimensions, null);
    assert.equal(disabledRow.config_snapshot.rerankModel, 'rerank-v5.0-fast');
    assert.deepEqual(disabledRow.stage_outputs.vectorRawHits, []);
    assert.deepEqual(disabledRow.stage_outputs.vectorResolved, []);
    assertTraceRedacted('disabled semantic trace row', disabledRow);
    const disabledDimension = await evalsPool.query<{
      dim_type: string;
      dim: string | null;
    }>(
      "SELECT jsonb_typeof(config_snapshot->'vectorDimensions') AS dim_type, config_snapshot->>'vectorDimensions' AS dim FROM public.search_traces WHERE request_id = $1",
      [disabledRequestId],
    );
    const disabledDimRow = must(
      disabledDimension.rows[0],
      'expected disabled dimension row',
    );
    assert.equal(disabledDimRow.dim_type, 'null');
    assert.equal(disabledDimRow.dim, null);

    const badRow = await fetchRow(String(badRes.headers['x-request-id']));
    assert.equal(badRow, undefined);
  } finally {
    await app.close();
    await untraceApp.close();
    await disabledSemanticApp.close();
    await catalogPool.end();
    await evalsPool.end();
  }
});
