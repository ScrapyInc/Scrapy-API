import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';

import pg from 'pg';

import { buildApp } from '../../src/app.ts';
import { buildSearchTraceConfigSnapshot, loadConfig } from '../../src/config.ts';
import { createMarketRegistry } from '../../src/contracts/markets.ts';
import type { VectorCatalogReader } from '../../src/db/catalog.ts';
import { assertLocalTestDatabase, createEvalsPool } from '../../src/db/pool.ts';
import type { RedisInstance } from '../../src/db/redis.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { createHybridSearch } from '../../src/search/hybrid-search.ts';
import type { StoredProduct } from '../../src/search/rank.ts';
import { buildRerankPassage } from '../../src/search/rerank.ts';
import { tokenize } from '../../src/search/score.ts';
import { createPgSearchTraceSink } from '../../src/search/trace-sink.ts';
import type { SearchTraceStageOutputs, SearchTraceTimingsMs } from '../../src/search/trace-types.ts';
import { createTestPlaygroundConfig } from '../fixtures/config.ts';
import { localTestDatabase, stopLocalTestDatabase } from './postgres-server.ts';

after(async () => {
  await stopLocalTestDatabase();
});

const SCHEMA_SQL = readFileSync(
  new URL('../fixtures/evals-schema/schema.sql', import.meta.url),
  'utf8',
);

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

test('search traces persist to Postgres keyed by x-request-id for ok, sku, 0-result, playground, and 503', async () => {
  const baseUrl = await localTestDatabase();
  const evalsDatabaseUrl = await provisionEvalsDatabase(baseUrl);
  const evalsPool = createEvalsPool(evalsDatabaseUrl, 3_000);

  const logger = createLoggerFactory({
    level: 'warn',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();

  const secrets = {
    nvidiaApiKey: 'fixture-nvidia-secret',
    zillizToken: 'fixture-zilliz-secret',
  };

  const startupConfig = loadConfig({
    DATABASE_URL: baseUrl,
    SERVICE_DATABASE_URL: baseUrl,
    EVALS_DATABASE_URL: evalsDatabaseUrl,
    REDIS_URL: 'redis://localhost:6379',
    API_KEY_PEPPER: 'test-pepper-32-characters-minimum-length',
    AUTH_RATE_LIMIT_KEY_SECRET: 'test-rate-limit-key-32-characters-minimum',
    GOOGLE_CLIENT_ID: 'test-google-client-id',
    GOOGLE_CLIENT_SECRET: 'test-google-client-secret',
    GOOGLE_OAUTH_FLOW_KEY: 'a'.repeat(64),
    APP_VERSION: 'test-sha',
    NVIDIA_API_KEY: secrets.nvidiaApiKey,
    RERANK_MODEL: 'nvidia/llama-3.2-nv-rerankqa-1b-v2',
    ZILLIZ_URI: 'https://cluster.example',
    ZILLIZ_TOKEN: secrets.zillizToken,
    ZILLIZ_COLLECTION: 'products_v1',
    VECTOR_SEARCH_DIMENSIONS: '768',
    VECTOR_SIMILARITY_THRESHOLD: '0.45',
  });

  const markets = createMarketRegistry([
    { country: 'IL', kind: 'local', adapterId: 'catalog', enabled: true, chainIds: ['shufersal'] },
  ]);

  const catalog = {
    async withSnapshot<T>(fn: (reader: VectorCatalogReader) => Promise<T>): Promise<T> {
      return fn({
        async findBySku(code) {
          return PRODUCTS.filter((product) => product.itemCode === code);
        },
        async findNameCandidates(phrase) {
          if (phrase.includes('שיבולת') || phrase.includes('oat')) {
            return [...PRODUCTS];
          }
          return [];
        },
        async findByDocumentIds(ids) {
          if (ids.includes('100234')) {
            return [PRODUCTS[0]!];
          }
          return [];
        },
      });
    },
  };

  let failRerank = false;
  const rerankPassagesSeen: string[] = [];
  const hybridSearch = createHybridSearch({
    catalog,
    logger,
    chainCap: startupConfig.chainShortlistCap,
    rerankCap: startupConfig.rerankLenCap,
    resultLimit: startupConfig.rerankResultLimit,
    async searchVectors(phrase) {
      if (phrase.includes('שיבולת')) {
        return [{ documentId: '100234', similarity: 0.8231 }];
      }
      return [];
    },
    async rerank(_query, passages) {
      rerankPassagesSeen.push(...passages);
      if (failRerank) {
        throw new Error('upstream reranker timeout');
      }
      return passages.map((passage) => (passage.includes('משקה שיבולת שועל') ? 8.42 : 3.1));
    },
  });

  const traceSink = createPgSearchTraceSink(evalsPool, logger);
  const traceConfigSnapshot = buildSearchTraceConfigSnapshot(startupConfig);
  const redis = {
    async eval() {
      return [0, 1];
    },
  } as unknown as RedisInstance;

  const app = buildApp({
    config: {
      ...startupConfig,
      playground: createTestPlaygroundConfig({ enabled: true, turnstileSecretKey: 'fixture-turnstile' }),
    },
    logger,
    catalog,
    redis,
    turnstileVerifier: {
      async verify() {
        return { status: 'verified' };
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
    const serializedConfig = JSON.stringify(nameRow.config_snapshot);
    assert.equal(serializedConfig.includes(secrets.nvidiaApiKey), false);
    assert.equal(serializedConfig.includes(secrets.zillizToken), false);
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
    assert.equal(nameRow.stage_outputs.finalResults[0]?.sku, '7290012345678');
    assert.equal(nameRow.stage_outputs.finalResults[0]?.score, 8.42);
    assert.equal(
      nameRow.stage_outputs.finalResults[0]?.passage,
      buildRerankPassage(PRODUCTS[0]!),
    );

    // 2. SKU search and 0-result name search
    const skuRes = await app.inject('/v1/search?country=IL&queryType=sku&q=7290012345678');
    assert.equal(skuRes.statusCode, 200);
    const zeroRes = await app.inject('/v1/search?country=IL&queryType=name&q=nothing-matches');
    assert.equal(zeroRes.statusCode, 200);
    assert.deepEqual(zeroRes.json(), []);

    // 3. Upstream 503 rerank failure
    failRerank = true;
    const errorRes = await app.inject('/v1/search?country=IL&queryType=name&q=oat%20milk');
    assert.equal(errorRes.statusCode, 503);
    failRerank = false;

    // 4. Playground search
    const playRes = await app.inject({
      method: 'GET',
      url: '/v1/playground/search?country=IL&queryType=sku&q=7290012345678',
      headers: { 'x-turnstile-token': 'tok-1' },
    });
    assert.equal(playRes.statusCode, 200);

    // 5. Validation 400 error (must not persist)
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

    const zeroRow = await fetchRow(String(zeroRes.headers['x-request-id']));
    assert.ok(zeroRow);
    assert.equal(zeroRow.status, 'ok');
    assert.equal(zeroRow.result_count, 0);
    assert.equal(zeroRow.shortlist_count, 0);

    const errorRow = await fetchRow(String(errorRes.headers['x-request-id']));
    assert.ok(errorRow);
    assert.equal(errorRow.status, 'error');
    assert.equal(errorRow.error_stage, 'rerank');
    assert.equal(errorRow.error_code, 'UNAVAILABLE');
    assert.equal(errorRow.result_count, 0);
    assert.equal(errorRow.shortlist_count, 1);
    assert.equal(errorRow.stage_outputs.rerankShortlist.length, 1);
    assert.deepEqual(errorRow.stage_outputs.finalResults, []);

    const playRow = await fetchRow(String(playRes.headers['x-request-id']));
    assert.ok(playRow);
    assert.equal(playRow.source, 'playground_search');
    assert.equal(playRow.status, 'ok');

    const badRow = await fetchRow(String(badRes.headers['x-request-id']));
    assert.equal(badRow, undefined);
  } finally {
    await app.close();
    await untraceApp.close();
    await evalsPool.end();
  }
});
