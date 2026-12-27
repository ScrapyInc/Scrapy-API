import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { buildApp } from '../../src/app.ts';
import type { CredentialWriteRedis } from '../../src/auth/credential-write-limiter.ts';
import type { SignInRedis } from '../../src/auth/signin-limiter.ts';
import {
  buildSearchTraceConfigSnapshot,
  loadConfig,
} from '../../src/config.ts';
import type { SourceBinding } from '../../src/contracts/markets.ts';
import { createMarketRegistry } from '../../src/contracts/markets.ts';
import { PgCatalog, type VectorCatalogReader } from '../../src/db/catalog.ts';
import { createConcurrencyGate } from '../../src/db/limiter.ts';
import { readDatabaseErrorMeta } from '../../src/db/pool.ts';
import { HttpError } from '../../src/http/errors.ts';
import { createRateLimiter } from '../../src/http/rate-limit.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import type { MeteringRedis } from '../../src/metering/redis-counters.ts';
import { createHybridSearch } from '../../src/search/hybrid-search.ts';
import type { StoredProduct } from '../../src/search/rank.ts';
import { buildRerankPassage } from '../../src/search/rerank.ts';
import { tokenize } from '../../src/search/score.ts';
import {
  createSemanticSearch,
  type VectorHit,
} from '../../src/search/semantic-search.ts';
import { createPgSearchTraceSink } from '../../src/search/trace-sink.ts';
import {
  emptyStageOutputs,
  readSearchErrorTrace,
  type SearchTraceConfigSnapshot,
  type SearchTraceRecord,
  type SearchTraceSink,
} from '../../src/search/trace-types.ts';
import {
  createTestConfig,
  createTestPlaygroundConfig,
} from '../fixtures/config.ts';
import { must, readError, readJson } from '../helpers/assert.ts';

function makeLogger() {
  return createLoggerFactory({
    level: 'debug',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();
}

function product(
  chainId: string,
  itemCode: string,
  itemName: string,
  extra: { [key: string]: unknown } = {},
): StoredProduct {
  return {
    chainId,
    countryCode: 'IL',
    itemCode,
    itemName,
    manufactureName: 'Oatly',
    itemPrice: '14.90',
    quantity: '1',
    unitQty: 'L',
    nameTokens: tokenize(itemName),
    runId: '00000000-0000-4000-8000-000000000001',
    updatedAt: '2026-12-20T00:00:00.000Z',
    ...extra,
  };
}

const MIXED_SOURCES: readonly SourceBinding[] = [
  {
    country: 'IL',
    kind: 'local',
    adapterId: 'catalog',
    enabled: true,
    chainIds: ['shufersal'],
  },
  { country: 'IL', kind: 'live', adapterId: 'adapter-x', enabled: true },
];

test('search timing events report stages and rereads without recording phrases, vectors, credentials or upstream bodies', async () => {
  const timingEvents: { [key: string]: unknown }[] = [];
  const secretPhrase = 'private customer phrase';
  const secretToken = 'private-zilliz-token';
  const semanticSearch = createSemanticSearch(
    {
      zillizUri: 'https://cluster.example',
      zillizToken: secretToken,
      collection: 'products',
      topK: 2,
      timeoutMs: 1000,
    },
    () => Promise.resolve([0.25, 0.75]),
    () =>
      Promise.resolve(
        Response.json({
          code: 0,
          data: [{ primary_key: '1', distance: 0.9 }],
        }),
      ),
    (event) => timingEvents.push({ ...event }),
  );

  await semanticSearch(secretPhrase, 'IL', 1);
  assert.deepEqual(
    timingEvents.map(({ stage }) => stage),
    ['embedding', 'zilliz'],
  );
  for (const event of timingEvents) {
    assert.equal(event.country, 'IL');
    assert.equal(event.phraseIndex, 1);
    assert.equal(Number.isInteger(event.durationMs), true);
  }

  const productRow = product('shufersal', '100', 'private catalog product');
  let snapshotRead = 0;
  const search = createHybridSearch({
    logger: makeLogger(),
    chainCap: 6,
    rerankCap: 10,
    resultLimit: 5,
    onTiming: (event) => timingEvents.push({ ...event }),
    catalog: {
      withSnapshot<T>(
        run: (reader: VectorCatalogReader) => Promise<T>,
      ): Promise<T> {
        snapshotRead += 1;
        return run({
          findBySku: () => Promise.resolve([]),
          findNameCandidates: () => Promise.resolve([productRow]),
          findNameCandidatesBatch: (phrases) =>
            Promise.resolve(
              phrases.map((phrase) => ({
                phrase,
                products: [productRow],
              })),
            ),
          readSnapshotIdentity: () =>
            Promise.resolve(snapshotRead === 1 ? 'snapshot-a' : 'snapshot-b'),
          findByDocumentIds: () => Promise.resolve([productRow]),
        });
      },
    },
    searchVectors: () =>
      Promise.resolve([{ documentId: '1', similarity: 0.9 }]),
    rerank: (_query, passages) => Promise.resolve(passages.map(() => 1)),
  });
  await search({ queryType: 'name', q: secretPhrase }, 'IL', [
    must(MIXED_SOURCES[0], 'expected local source'),
  ]);

  const timingJson = JSON.stringify(timingEvents);
  assert.equal(timingJson.includes(secretPhrase), false);
  assert.equal(timingJson.includes(secretToken), false);
  assert.equal(timingJson.includes('private catalog product'), false);
  assert.equal(timingJson.includes('0.25'), false);
  assert.ok(timingEvents.some((event) => event.stage === 'keyword'));
  assert.ok(timingEvents.some((event) => event.stage === 'semantic_branch'));
  assert.ok(
    timingEvents.some(
      (event) => event.stage === 'semantic_phrase' && event.phraseIndex === 0,
    ),
  );
  assert.ok(
    timingEvents.some(
      (event) => event.stage === 'hydration' && event.reread === true,
    ),
  );
});

test('hybrid name search populates all 7 stageOutputs arrays with exact rerank passages', async () => {
  const keywordProduct = product('shufersal', '100', 'oat milk unsweetened');
  const vectorProduct = product('shufersal', '200', 'barista oat drink');
  const rerankPassagesSeen: string[] = [];

  const search = createHybridSearch({
    logger: makeLogger(),
    chainCap: 6,
    rerankCap: 60,
    resultLimit: 2,
    catalog: {
      withSnapshot<T>(
        fn: (reader: VectorCatalogReader) => Promise<T>,
      ): Promise<T> {
        return fn({
          findBySku: () => Promise.resolve([]),
          findNameCandidates: (phrase) =>
            Promise.resolve(phrase === 'oat milk' ? [keywordProduct] : []),
          findByDocumentIds: (ids) =>
            Promise.resolve(ids.includes('doc-1') ? [vectorProduct] : []),
        });
      },
    },
    searchVectors: (phrase) => {
      if (phrase === 'oat milk') {
        return Promise.resolve([{ documentId: 'doc-1', similarity: 0.91 }]);
      }
      return Promise.resolve([{ documentId: 'doc-stale', similarity: 0.55 }]);
    },
    liveAdapters: new Map([
      [
        'adapter-x',
        {
          timeoutMs: 500,
          search: (_query, country) =>
            Promise.resolve([
              {
                countryCode: country,
                chainId: 'chain-x',
                rowId: 'live-row-1',
                retailerSku: 'SKU-LIVE',
                data: {
                  itemName: 'organic oat milk',
                  manufactureName: 'BrandX',
                  itemPrice: '12.50',
                  quantity: '1',
                  unitQty: 'L',
                },
              },
            ]),
        },
      ],
    ]),
    rerank: (_query, passages) => {
      rerankPassagesSeen.push(...passages);
      return Promise.resolve(
        passages.map((text) => {
          if (text.includes('barista')) return 9.5;
          if (text.includes('organic')) return 5.0;
          return 2.0;
        }),
      );
    },
  });

  const outcome = await search(
    { queryType: 'name', q: 'oat milk', alternativeQuery: 'milk' },
    'IL',
    MIXED_SOURCES,
  );

  assert.ok(outcome.trace);
  const { stageOutputs, timingsMs, shortlistCount } = outcome.trace;
  assert.equal(shortlistCount, 3);
  assert.equal(outcome.candidatesScored, 4);
  assert.equal(outcome.items.length, 2);

  for (const duration of Object.values(timingsMs)) {
    assert.equal(Number.isInteger(duration) && duration >= 0, true);
  }

  assert.deepEqual(stageOutputs.vectorRawHits, [
    { phrase: 'oat milk', rank: 1, documentId: 'doc-1', similarity: 0.91 },
    { phrase: 'milk', rank: 1, documentId: 'doc-stale', similarity: 0.55 },
  ]);
  assert.deepEqual(stageOutputs.vectorResolved, [
    {
      phrase: 'oat milk',
      rank: 1,
      chainId: 'shufersal',
      sku: '200',
      itemName: 'barista oat drink',
    },
  ]);
  assert.deepEqual(stageOutputs.keywordHits, [
    {
      phrase: 'oat milk',
      rank: 1,
      chainId: 'shufersal',
      sku: '100',
      itemName: 'oat milk unsweetened',
    },
  ]);
  assert.equal(stageOutputs.liveHits.length, 2);
  assert.deepEqual(stageOutputs.liveHits[0], {
    sourceId: 'adapter-x',
    phrase: 'oat milk',
    rank: 1,
    chainId: 'chain-x',
    sku: 'SKU-LIVE',
    itemName: 'organic oat milk',
  });
  assert.equal(stageOutputs.fusedResults.length, 3);
  assert.deepEqual(
    stageOutputs.fusedResults.map((entry) => entry.rank),
    [1, 2, 3],
  );
  assert.deepEqual(
    stageOutputs.rerankShortlist.map((entry) => entry.passage),
    rerankPassagesSeen,
  );
  assert.deepEqual(
    stageOutputs.rerankShortlist.map((entry) => entry.preRank),
    [1, 2, 3],
  );
  assert.deepEqual(stageOutputs.finalResults, [
    {
      rank: 1,
      chainId: 'shufersal',
      sku: '200',
      itemName: 'barista oat drink',
      manufactureName: 'Oatly',
      itemPrice: '14.90',
      quantity: '1',
      unitQty: 'L',
      score: 9.5,
      passage: buildRerankPassage(vectorProduct),
    },
    {
      rank: 2,
      chainId: 'chain-x',
      sku: 'SKU-LIVE',
      itemName: 'organic oat milk',
      manufactureName: 'BrandX',
      itemPrice: '12.50',
      quantity: '1',
      unitQty: 'L',
      score: 5.0,
      passage: buildRerankPassage({
        itemName: 'organic oat milk',
        manufactureName: 'BrandX',
        quantity: '1',
        unitQty: 'L',
      }),
    },
  ]);
});

test('hybrid sku search and 0-result name search emit valid traces with empty unused stages', async () => {
  const skuItem = product('shufersal', '00123', 'milk');
  const search = createHybridSearch({
    logger: makeLogger(),
    chainCap: 6,
    rerankCap: 60,
    resultLimit: 10,
    catalog: {
      withSnapshot<T>(
        fn: (reader: VectorCatalogReader) => Promise<T>,
      ): Promise<T> {
        return fn({
          findBySku: (code) =>
            Promise.resolve(code === '00123' ? [skuItem] : []),
          findNameCandidates: () => Promise.resolve([]),
          findByDocumentIds: () => Promise.resolve([]),
        });
      },
    },
    searchVectors: () => Promise.resolve([]),
    rerank: () => {
      assert.fail('rerank should not run for sku or 0-result searches');
    },
  });

  const localOnly: readonly SourceBinding[] = [
    {
      country: 'IL',
      kind: 'local',
      adapterId: 'catalog',
      enabled: true,
      chainIds: ['shufersal'],
    },
  ];

  const skuOutcome = await search(
    { queryType: 'sku', q: '00123' },
    'IL',
    localOnly,
  );
  assert.ok(skuOutcome.trace);
  assert.equal(skuOutcome.trace.shortlistCount, 0);
  assert.equal(skuOutcome.trace.timingsMs.rerankMs, 0);
  assert.deepEqual(skuOutcome.trace.stageOutputs.vectorRawHits, []);
  assert.deepEqual(skuOutcome.trace.stageOutputs.vectorResolved, []);
  assert.deepEqual(skuOutcome.trace.stageOutputs.keywordHits, []);
  assert.deepEqual(skuOutcome.trace.stageOutputs.liveHits, []);
  assert.deepEqual(skuOutcome.trace.stageOutputs.fusedResults, []);
  assert.deepEqual(skuOutcome.trace.stageOutputs.rerankShortlist, []);
  assert.equal(skuOutcome.trace.stageOutputs.finalResults.length, 1);
  const skuFinal = must(
    skuOutcome.trace.stageOutputs.finalResults[0],
    'expected final sku result',
  );
  assert.equal(skuFinal.sku, '00123');
  assert.equal(skuFinal.score, 10000);

  const emptyOutcome = await search(
    { queryType: 'name', q: 'missing' },
    'IL',
    localOnly,
  );
  assert.ok(emptyOutcome.trace);
  assert.equal(emptyOutcome.items.length, 0);
  assert.equal(emptyOutcome.trace.shortlistCount, 0);
  assert.equal(emptyOutcome.trace.timingsMs.rerankMs, 0);
  assert.deepEqual(emptyOutcome.trace.stageOutputs.rerankShortlist, []);
  assert.deepEqual(emptyOutcome.trace.stageOutputs.finalResults, []);
});

test('upstream stage failures throw HttpError 503 and attach partial traces for every stage', async () => {
  const kwProduct = product('shufersal', '100', 'oat milk');
  const localOnly: readonly SourceBinding[] = [
    {
      country: 'IL',
      kind: 'local',
      adapterId: 'catalog',
      enabled: true,
      chainIds: ['shufersal'],
    },
  ];

  const semanticFail = createHybridSearch({
    logger: makeLogger(),
    chainCap: 6,
    rerankCap: 60,
    resultLimit: 10,
    catalog: emptyCatalog(),
    searchVectors: (phrase) => {
      if (phrase === 'alt') {
        return Promise.reject(new Error('zilliz down'));
      }
      return Promise.resolve([{ documentId: 'doc-1', similarity: 0.8 }]);
    },
    rerank: () => Promise.resolve([]),
  });

  await assert.rejects(
    semanticFail(
      { queryType: 'name', q: 'oat milk', alternativeQuery: 'alt' },
      'IL',
      localOnly,
    ),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.statusCode, 503);
      assert.equal(error.code, 'UNAVAILABLE');
      const attached = readSearchErrorTrace(error);
      assert.ok(attached);
      assert.equal(attached.errorStage, 'semantic');
      assert.equal(attached.errorCode, 'UNAVAILABLE');
      assert.equal(attached.stageOutputs.vectorRawHits.length, 1);
      assert.equal(attached.candidatesScored, 0);
      return true;
    },
  );

  let localSnapshots = 0;
  const localDbFail = createHybridSearch({
    logger: makeLogger(),
    chainCap: 6,
    rerankCap: 60,
    resultLimit: 10,
    catalog: {
      withSnapshot<T>(
        run: (reader: VectorCatalogReader) => Promise<T>,
      ): Promise<T> {
        if (++localSnapshots === 1) return emptyCatalog().withSnapshot(run);
        return Promise.reject(
          new HttpError(
            503,
            'UNAVAILABLE',
            'Database unavailable',
            undefined,
            5,
          ),
        );
      },
    },
    searchVectors: () =>
      Promise.resolve([{ documentId: 'doc-1', similarity: 0.8 }]),
    rerank: () => Promise.resolve([]),
  });

  await assert.rejects(
    localDbFail({ queryType: 'name', q: 'oat milk' }, 'IL', localOnly),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.statusCode, 503);
      const attached = readSearchErrorTrace(error);
      assert.ok(attached);
      assert.equal(attached.errorStage, 'local_db');
      assert.equal(attached.errorCode, 'UNAVAILABLE');
      assert.equal(attached.stageOutputs.vectorRawHits.length, 1);
      return true;
    },
  );

  const liveFail = createHybridSearch({
    logger: makeLogger(),
    chainCap: 6,
    rerankCap: 60,
    resultLimit: 10,
    catalog: {
      withSnapshot<T>(
        fn: (reader: VectorCatalogReader) => Promise<T>,
      ): Promise<T> {
        return fn({
          findBySku: () => Promise.resolve([]),
          findNameCandidates: () => Promise.resolve([kwProduct]),
          findByDocumentIds: () => Promise.resolve([]),
        });
      },
    },
    liveAdapters: new Map([
      [
        'adapter-x',
        {
          timeoutMs: 500,
          search: () => Promise.reject(new Error('upstream boom')),
        },
      ],
    ]),
    rerank: () => Promise.resolve([]),
  });

  await assert.rejects(
    liveFail({ queryType: 'name', q: 'oat milk' }, 'IL', MIXED_SOURCES),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.statusCode, 503);
      const attached = readSearchErrorTrace(error);
      assert.ok(attached);
      assert.equal(attached.errorStage, 'live:adapter-x');
      assert.equal(attached.errorCode, 'UNAVAILABLE');
      assert.equal(attached.stageOutputs.keywordHits.length, 1);
      assert.equal(attached.candidatesScored, 1);
      return true;
    },
  );

  const rerankFallback = createHybridSearch({
    logger: makeLogger(),
    chainCap: 6,
    rerankCap: 60,
    resultLimit: 1,
    catalog: {
      withSnapshot<T>(
        fn: (reader: VectorCatalogReader) => Promise<T>,
      ): Promise<T> {
        return fn({
          findBySku: () => Promise.resolve([]),
          findNameCandidates: () =>
            Promise.resolve([
              kwProduct,
              product('shufersal', '200', 'oat milk barista'),
            ]),
          findByDocumentIds: () => Promise.resolve([]),
        });
      },
    },
    searchVectors: () =>
      Promise.resolve([{ documentId: 'doc-1', similarity: 0.77 }]),
    rerank: () =>
      Promise.reject(
        new Error('Cohere reranker failed (rerank-v5.0-fast): HTTP 404'),
      ),
  });

  const fallbackOutcome = await rerankFallback(
    { queryType: 'name', q: 'oat milk' },
    'IL',
    localOnly,
  );
  assert.equal(fallbackOutcome.rerankFallback, true);
  assert.equal(fallbackOutcome.items.length, 1);
  assert.equal(fallbackOutcome.items[0]?.itemCode, '100');
  const fallbackTrace = must(fallbackOutcome.trace, 'expected fallback trace');
  assert.equal(fallbackTrace.stageOutputs.rerankShortlist.length, 2);
  assert.equal(fallbackTrace.stageOutputs.finalResults.length, 1);
  assert.equal(fallbackTrace.stageOutputs.finalResults[0]?.sku, '100');
});

const SAMPLE_CONFIG_SNAPSHOT: SearchTraceConfigSnapshot = {
  appVersion: 'test',
  chainShortlistCap: 6,
  rerankLenCap: 60,
  rerankResultLimit: 10,
  rrfK: 60,
  embeddingModel: 'gemini-embedding-2',
  vectorDimensions: 1536,
  vectorTopK: 100,
  similarityThreshold: 0.45,
  zillizCollection: 'products_v1',
  rerankModel: 'rerank-v5.0-fast',
};

function makeCatalog(rows: StoredProduct[], fail = false) {
  return {
    withSnapshot<T>(
      fn: (reader: VectorCatalogReader) => Promise<T>,
    ): Promise<T> {
      if (fail) {
        return Promise.reject(new Error('catalog offline'));
      }
      return fn({
        findBySku: (code) =>
          Promise.resolve(rows.filter((row) => row.itemCode === code)),
        findNameCandidates: () => Promise.resolve(rows),
        findByDocumentIds: () => Promise.resolve([]),
      });
    },
  };
}

function makeRecordingSink() {
  const traces: SearchTraceRecord[] = [];
  const sink: SearchTraceSink = {
    record(trace) {
      traces.push(trace);
    },
    drain() {
      return Promise.resolve();
    },
  };
  return { sink, traces };
}

const TRACE_SECRETS = {
  embeddingApiKey: 'fixture-embedding-key-not-for-traces',
  rerankApiKey: 'fixture-rerank-key-not-for-traces',
  zillizToken: 'fixture-zilliz-token-not-for-traces',
} as const;
const UPSTREAM_RESPONSE_BODY = 'fixture-upstream-body-not-for-traces';

function traceConfigBaseEnv(): { [key: string]: string } {
  return {
    DATABASE_URL: 'postgresql://app@127.0.0.1:5432/supermarket_api_test',
    SERVICE_DATABASE_URL:
      'postgresql://app@127.0.0.1:5432/supermarket_api_test_service',
    REDIS_URL: 'redis://localhost:6379',
    API_KEY_PEPPER: 'test-pepper-32-characters-minimum-length',
    AUTH_RATE_LIMIT_KEY_SECRET: 'test-rate-limit-key-32-characters-minimum',
    GOOGLE_CLIENT_ID: 'test-google-client-id',
    GOOGLE_CLIENT_SECRET: 'test-google-client-secret',
    GOOGLE_OAUTH_FLOW_KEY: 'a'.repeat(64),
    APP_VERSION: 'test',
  };
}

function assertTraceRedacted(label: string, value: unknown): void {
  const serialized = JSON.stringify(value);
  const forbidden = [
    ['embeddingApiKey', TRACE_SECRETS.embeddingApiKey],
    ['rerankApiKey', TRACE_SECRETS.rerankApiKey],
    ['zillizToken', TRACE_SECRETS.zillizToken],
    ['upstreamResponseBody', UPSTREAM_RESPONSE_BODY],
  ] as const;
  for (const [name, secret] of forbidden) {
    assert.equal(serialized.includes(secret), false, `${label} leaked ${name}`);
  }
}

test('configured semantic traces capture numeric vectorDimensions without credentials or upstream bodies', async () => {
  const config = loadConfig({
    ...traceConfigBaseEnv(),
    EMBEDDING_API_KEY: TRACE_SECRETS.embeddingApiKey,
    RERANK_API_KEY: TRACE_SECRETS.rerankApiKey,
    EMBEDDING_MODEL: 'gemini-embedding-2',
    EMBEDDING_DIMENSIONS: '1536',
    RERANK_MODEL: 'rerank-v5.0-fast',
    ZILLIZ_URI: 'https://cluster.example',
    ZILLIZ_TOKEN: TRACE_SECRETS.zillizToken,
    ZILLIZ_COLLECTION: 'products_v1',
    VECTOR_SEARCH_TOP_K: '100',
    VECTOR_SIMILARITY_THRESHOLD: '0.45',
  });
  const snapshot = buildSearchTraceConfigSnapshot(config);
  assert.equal(snapshot.embeddingModel, 'gemini-embedding-2');
  assert.equal(snapshot.vectorDimensions, 1536);
  assert.equal(typeof snapshot.vectorDimensions, 'number');
  assertTraceRedacted('config snapshot', snapshot);

  const markets = createMarketRegistry([
    {
      country: 'IL',
      kind: 'local',
      adapterId: 'catalog',
      enabled: true,
      chainIds: ['shufersal'],
    },
  ]);
  const rows = [product('shufersal', '100', 'oat milk')];
  const catalog = makeCatalog(rows);
  const logger = makeLogger();
  let failSemantic = false;
  const { sink, traces } = makeRecordingSink();
  const hybridSearch = createHybridSearch({
    catalog,
    logger,
    chainCap: config.chainShortlistCap,
    rerankCap: config.rerankLenCap,
    resultLimit: config.rerankResultLimit,
    searchVectors: () => {
      if (failSemantic) {
        return Promise.reject(
          new Error(
            `upstream semantic failed with body ${UPSTREAM_RESPONSE_BODY}`,
          ),
        );
      }
      return Promise.resolve([]);
    },
    rerank: (_query, passages) => Promise.resolve(passages.map(() => 1)),
  });
  const app = buildApp({
    config,
    logger,
    catalog,
    searchConfig: {
      markets,
      chainShortlistCap: config.chainShortlistCap,
      hybridSearch,
      traceSink: sink,
      traceConfigSnapshot: snapshot,
    },
  });

  try {
    const okRes = await app.inject(
      '/v1/search?country=IL&queryType=name&q=oat%20milk',
    );
    assert.equal(okRes.statusCode, 200);

    failSemantic = true;
    const failedRes = await app.inject(
      '/v1/search?country=IL&queryType=name&q=oat%20milk',
    );
    assert.equal(failedRes.statusCode, 503);

    assert.equal(traces.length, 2);
    const okTrace = traces[0];
    assert.ok(okTrace);
    assert.equal(okTrace.status, 'ok');
    assert.equal(okTrace.configSnapshot.vectorDimensions, 1536);
    assert.equal(typeof okTrace.configSnapshot.vectorDimensions, 'number');
    assert.deepEqual(okTrace.configSnapshot, snapshot);

    const errorTrace = traces[1];
    assert.ok(errorTrace);
    assert.equal(errorTrace.status, 'error');
    assert.equal(errorTrace.errorStage, 'semantic');
    assert.equal(errorTrace.errorCode, 'UNAVAILABLE');
    assert.deepEqual(errorTrace.configSnapshot, snapshot);

    assertTraceRedacted('captured traces', traces);
    assertTraceRedacted('503 response body', failedRes.body);
  } finally {
    await app.close();
  }
});

test('disabled semantic traces capture null vectorDimensions', async () => {
  const config = loadConfig({
    ...traceConfigBaseEnv(),
    RERANK_API_KEY: TRACE_SECRETS.rerankApiKey,
    RERANK_MODEL: 'rerank-v5.0-fast',
  });
  assert.equal(config.semanticSearch, undefined);
  const snapshot = buildSearchTraceConfigSnapshot(config);
  assert.equal(snapshot.embeddingModel, null);
  assert.equal(snapshot.vectorDimensions, null);
  assert.equal(snapshot.rerankModel, 'rerank-v5.0-fast');

  const markets = createMarketRegistry([
    {
      country: 'IL',
      kind: 'local',
      adapterId: 'catalog',
      enabled: true,
      chainIds: ['shufersal'],
    },
  ]);
  const { sink, traces } = makeRecordingSink();
  const app = buildApp({
    config,
    logger: makeLogger(),
    catalog: makeCatalog([product('shufersal', '100', 'oat milk')]),
    searchConfig: {
      markets,
      chainShortlistCap: config.chainShortlistCap,
      traceSink: sink,
      traceConfigSnapshot: snapshot,
    },
  });

  try {
    const res = await app.inject(
      '/v1/search?country=IL&queryType=name&q=oat%20milk',
    );
    assert.equal(res.statusCode, 200);
    assert.equal(traces.length, 1);
    const trace = must(traces[0], 'expected trace');
    assert.equal(trace.status, 'ok');
    assert.equal(trace.configSnapshot.embeddingModel, null);
    assert.equal(trace.configSnapshot.vectorDimensions, null);
    assertTraceRedacted('disabled semantic trace', traces);
  } finally {
    await app.close();
  }
});

test('GET /v1/search and GET /v1/playground/search emit traces without changing HTTP responses', async () => {
  const rows = [product('shufersal', '100', 'oat milk')];
  const markets = createMarketRegistry([
    {
      country: 'IL',
      kind: 'local',
      adapterId: 'catalog',
      enabled: true,
      chainIds: ['shufersal'],
    },
  ]);
  const redis: MeteringRedis &
    CredentialWriteRedis &
    SignInRedis & {
      get(key: string): Promise<string | null>;
      set(
        key: string,
        value: string,
        expiryMode: 'EX',
        ttlSeconds: number,
        setMode: 'NX',
      ): Promise<'OK' | null>;
    } = {
    eval: () => Promise.resolve([0, 1]),
    zrem: () => Promise.resolve(1),
    get: () => Promise.resolve(null),
    set: () => Promise.resolve('OK'),
    pipeline: () => {
      assert.fail('Unexpected pipeline call');
    },
  };
  const config = createTestConfig({
    playground: createTestPlaygroundConfig({
      enabled: true,
      turnstileSecretKey: 'fixture-secret',
    }),
  });

  const baselineApp = buildApp({
    config,
    logger: makeLogger(),
    catalog: makeCatalog(rows),
    searchConfig: { markets, chainShortlistCap: 6 },
    redis,
    turnstileVerifier: {
      verify: () => Promise.resolve({ status: 'verified' }),
    },
  });

  const { sink, traces } = makeRecordingSink();
  const tracedApp = buildApp({
    config,
    logger: makeLogger(),
    catalog: makeCatalog(rows),
    searchConfig: { markets, chainShortlistCap: 6 },
    traceSink: sink,
    traceConfigSnapshot: SAMPLE_CONFIG_SNAPSHOT,
    redis,
    turnstileVerifier: {
      verify: () => Promise.resolve({ status: 'verified' }),
    },
  });

  try {
    const baseSearch = await baselineApp.inject(
      '/v1/search?country=IL&queryType=name&q=oat%20milk',
    );
    const tracedSearch = await tracedApp.inject(
      '/v1/search?country=IL&queryType=name&q=oat%20milk',
    );
    assert.equal(baseSearch.statusCode, 200);
    assert.equal(tracedSearch.statusCode, 200);
    assert.equal(tracedSearch.body, baseSearch.body);

    const basePlay = await baselineApp.inject({
      method: 'GET',
      url: '/v1/playground/search?country=IL&queryType=name&q=oat%20milk',
      headers: { 'x-turnstile-token': 'tok-1' },
    });
    const tracedPlay = await tracedApp.inject({
      method: 'GET',
      url: '/v1/playground/search?country=IL&queryType=name&q=oat%20milk',
      headers: { 'x-turnstile-token': 'tok-2' },
    });
    assert.equal(basePlay.statusCode, 200);
    assert.equal(tracedPlay.statusCode, 200);
    assert.equal(tracedPlay.body, basePlay.body);

    assert.equal(traces.length, 2);
    const trace0 = must(traces[0], 'expected trace 0');
    const trace1 = must(traces[1], 'expected trace 1');
    assert.equal(trace0.source, 'search');
    assert.equal(trace0.searchMode, 'keyword_only');
    assert.equal(trace0.status, 'ok');
    assert.equal(trace0.requestId, tracedSearch.headers['x-request-id']);
    assert.deepEqual(trace0.configSnapshot, SAMPLE_CONFIG_SNAPSHOT);
    assert.equal(trace0.resultCount, 1);
    assert.equal(trace0.shortlistCount, 0);
    assert.equal(trace0.stageOutputs.finalResults.length, 1);

    assert.equal(trace1.source, 'playground_search');
    assert.equal(trace1.requestId, tracedPlay.headers['x-request-id']);
    assert.equal(trace1.status, 'ok');
  } finally {
    await baselineApp.close();
    await tracedApp.close();
  }
});

test('400 and 429 responses are not traced while 0-result 200 and 503 failures are traced', async () => {
  const markets = createMarketRegistry([
    {
      country: 'IL',
      kind: 'local',
      adapterId: 'catalog',
      enabled: true,
      chainIds: ['shufersal'],
    },
  ]);
  const { sink, traces } = makeRecordingSink();

  const emptyApp = buildApp({
    config: createTestConfig(),
    logger: makeLogger(),
    catalog: makeCatalog([]),
    searchConfig: {
      markets,
      chainShortlistCap: 6,
      traceSink: sink,
      traceConfigSnapshot: SAMPLE_CONFIG_SNAPSHOT,
    },
    rateLimit: createRateLimiter({
      searchPerMinute: 3,
      refreshPerMinute: 5,
      now: () => 0,
    }),
  });

  const failingHybridApp = buildApp({
    config: createTestConfig(),
    logger: makeLogger(),
    catalog: makeCatalog([product('shufersal', '100', 'oat milk')]),
    searchConfig: {
      markets,
      chainShortlistCap: 6,
      traceSink: sink,
      traceConfigSnapshot: SAMPLE_CONFIG_SNAPSHOT,
      hybridSearch: createHybridSearch({
        catalog: makeCatalog([product('shufersal', '100', 'oat milk')]),
        logger: makeLogger(),
        chainCap: 6,
        rerankCap: 60,
        resultLimit: 10,
        searchVectors: () => Promise.reject(new Error('semantic down')),
        rerank: () => Promise.resolve([]),
      }),
    },
  });

  const failingKeywordApp = buildApp({
    config: createTestConfig(),
    logger: makeLogger(),
    catalog: makeCatalog([], true),
    searchConfig: {
      markets,
      chainShortlistCap: 6,
      traceSink: sink,
      traceConfigSnapshot: SAMPLE_CONFIG_SNAPSHOT,
    },
  });

  try {
    const bad = await emptyApp.inject('/v1/search?queryType=name&q=oat');
    assert.equal(bad.statusCode, 400);

    const zero = await emptyApp.inject(
      '/v1/search?country=IL&queryType=name&q=nothing',
    );
    assert.equal(zero.statusCode, 200);
    assert.deepEqual(readJson(zero, z.array(z.unknown())), []);

    const okTwo = await emptyApp.inject(
      '/v1/search?country=IL&queryType=sku&q=999',
    );
    assert.equal(okTwo.statusCode, 200);

    const limited = await emptyApp.inject(
      '/v1/search?country=IL&queryType=sku&q=999',
    );
    assert.equal(limited.statusCode, 429);

    const hybridErr = await failingHybridApp.inject(
      '/v1/search?country=IL&queryType=name&q=oat%20milk',
    );
    assert.equal(hybridErr.statusCode, 503);
    assert.equal(readError(hybridErr).error.code, 'UNAVAILABLE');

    const kwErr = await failingKeywordApp.inject(
      '/v1/search?country=IL&queryType=name&q=oat%20milk',
    );
    assert.equal(kwErr.statusCode, 503);
    assert.equal(readError(kwErr).error.code, 'UNAVAILABLE');

    assert.equal(traces.length, 4);
    const trace0 = must(traces[0], 'trace 0');
    const trace1 = must(traces[1], 'trace 1');
    const trace2 = must(traces[2], 'trace 2');
    const trace3 = must(traces[3], 'trace 3');
    assert.equal(trace0.status, 'ok');
    assert.equal(trace0.resultCount, 0);
    assert.equal(trace1.status, 'ok');
    assert.equal(trace1.queryType, 'sku');
    assert.equal(trace2.status, 'error');
    assert.equal(trace2.searchMode, 'hybrid');
    assert.equal(trace2.errorStage, 'semantic');
    assert.equal(trace2.errorCode, 'UNAVAILABLE');
    assert.equal(trace2.shortlistCount, 0);
    assert.equal(trace3.status, 'error');
    assert.equal(trace3.searchMode, 'keyword_only');
    assert.equal(trace3.errorStage, 'local_db');
    assert.equal(trace3.errorCode, 'UNAVAILABLE');
  } finally {
    await emptyApp.close();
    await failingHybridApp.close();
    await failingKeywordApp.close();
  }
});

test('hanging Eval DB writes never block /v1/search or fail /health/ready', async () => {
  const markets = createMarketRegistry([
    {
      country: 'IL',
      kind: 'local',
      adapterId: 'catalog',
      enabled: true,
      chainIds: ['shufersal'],
    },
  ]);
  const logger = makeLogger();
  const sink = createPgSearchTraceSink(
    {
      connect: () =>
        Promise.resolve({
          query() {
            return new Promise((resolve) => {
              const timer = setTimeout(() => {
                resolve({ rows: [], rowCount: 1 });
              }, 500);
              timer.unref();
            });
          },
          release: () => undefined,
        }),
    },
    logger,
  );
  const app = buildApp({
    config: createTestConfig(),
    logger,
    readyCheck: () => Promise.resolve(true),
    catalog: makeCatalog([product('shufersal', '100', 'oat milk')]),
    searchConfig: {
      markets,
      chainShortlistCap: 6,
      traceSink: sink,
      traceConfigSnapshot: SAMPLE_CONFIG_SNAPSHOT,
    },
  });

  try {
    const start = performance.now();
    const searchRes = await app.inject(
      '/v1/search?country=IL&queryType=name&q=oat%20milk',
    );
    const elapsed = performance.now() - start;
    assert.equal(searchRes.statusCode, 200);
    assert.ok(elapsed < 100, `search waited on slow eval db: ${elapsed}ms`);

    const readyRes = await app.inject('/health/ready');
    assert.equal(readyRes.statusCode, 200);
  } finally {
    await app.close();
    await sink.drain(20);
  }
});

const LOCAL_ONLY: readonly SourceBinding[] = [
  {
    country: 'IL',
    kind: 'local',
    adapterId: 'catalog',
    enabled: true,
    chainIds: ['shufersal'],
  },
];

for (const [maxQueue, errorKind] of [
  [0, 'concurrency_limit'],
  [1, 'queue_timeout'],
] as const) {
  test(`hybrid search spends no semantic calls after ${errorKind}`, async () => {
    const gate = createConcurrencyGate({
      maxConcurrency: 1,
      maxQueue,
      queueTimeoutMs: 20,
      retryAfterMs: 3_000,
    });
    const release = Promise.withResolvers<undefined>();
    const active = gate.run(() => release.promise);
    const logger = makeLogger();
    const catalog = new PgCatalog(
      {
        query: () => assert.fail('Unexpected pool query'),
        connect: () => assert.fail('A shed request must not connect'),
      },
      logger,
      gate,
    );
    const vectors = test.mock.fn(() => Promise.resolve([]));
    const search = createHybridSearch({
      catalog,
      logger,
      searchVectors: vectors,
      chainCap: 6,
      rerankCap: 10,
      resultLimit: 5,
      rerank: () => assert.fail('Unexpected rerank'),
    });
    try {
      await assert.rejects(
        search(
          { queryType: 'name', q: 'oat milk', alternativeQuery: 'milk' },
          'IL',
          LOCAL_ONLY,
        ),
        (error: unknown) => {
          assert.ok(error instanceof HttpError);
          assert.equal(error.message, 'Database busy');
          assert.equal(error.retryAfterSeconds, 3);
          assert.equal(readDatabaseErrorMeta(error)?.errorKind, errorKind);
          const trace = must(readSearchErrorTrace(error));
          assert.equal(trace.errorStage, 'local_db');
          assert.equal(trace.errorCode, 'UNAVAILABLE');
          return true;
        },
      );
      assert.equal(vectors.mock.callCount(), 0);
    } finally {
      release.resolve(undefined);
      await active;
    }
  });
}

function emptyCatalog() {
  return {
    withSnapshot<T>(
      fn: (reader: VectorCatalogReader) => Promise<T>,
    ): Promise<T> {
      return fn({
        findBySku: () => Promise.resolve([]),
        findNameCandidates: () => Promise.resolve([]),
        findByDocumentIds: () => Promise.resolve([]),
      });
    },
  };
}

test('parallel semantic pipelines run one pipeline per phrase; alternative completes while primary embedding is pending and output stays phrase-ordered', async () => {
  const zillizPhrases: string[] = [];
  const primaryGate: { release: (() => void) | undefined } = {
    release: undefined,
  };
  const primaryReady = new Promise<void>((resolve) => {
    primaryGate.release = resolve;
  });

  const search = createHybridSearch({
    logger: makeLogger(),
    chainCap: 6,
    rerankCap: 60,
    resultLimit: 10,
    catalog: emptyCatalog(),
    async searchVectors(phrase) {
      if (phrase === 'oat milk') {
        await primaryReady;
      }
      zillizPhrases.push(phrase);
      return [{ documentId: `doc-${phrase}`, similarity: 0.9 }];
    },
    rerank: () => Promise.resolve([]),
  });

  const promise = search(
    { queryType: 'name', q: 'oat milk', alternativeQuery: 'milk' },
    'IL',
    LOCAL_ONLY,
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  // the alternative pipeline proceeded while the primary embedding is pending
  assert.deepEqual(zillizPhrases, ['milk']);

  must(primaryGate.release, 'expected primary release')();
  const outcome = await promise;
  assert.deepEqual(zillizPhrases, ['milk', 'oat milk']);
  const trace = must(outcome.trace, 'expected trace');
  assert.deepEqual(trace.stageOutputs.vectorRawHits, [
    {
      phrase: 'oat milk',
      rank: 1,
      documentId: 'doc-oat milk',
      similarity: 0.9,
    },
    { phrase: 'milk', rank: 1, documentId: 'doc-milk', similarity: 0.9 },
  ]);
  for (const duration of Object.values(trace.timingsMs)) {
    assert.equal(Number.isInteger(duration) && duration >= 0, true);
  }
});

for (const failureStage of ['semantic', 'local_db'] as const) {
  test(`an early ${failureStage} failure freezes the trace while siblings settle`, async (t) => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const keywords = Promise.withResolvers<StoredProduct[]>();
    const primary = Promise.withResolvers<VectorHit[]>();
    const alternative = Promise.withResolvers<VectorHit[]>();
    const released = Promise.withResolvers<undefined>();
    const started: string[] = [];
    const search = createHybridSearch({
      logger: makeLogger(),
      chainCap: 6,
      rerankCap: 60,
      resultLimit: 10,
      catalog: {
        async withSnapshot<T>(
          run: (reader: VectorCatalogReader) => Promise<T>,
        ): Promise<T> {
          try {
            return await run({
              findBySku: () => Promise.resolve([]),
              findNameCandidates: () => {
                assert.fail('expected a batched keyword read');
              },
              findNameCandidatesBatch: async (phrases) => {
                started.push('keywords');
                const products = await keywords.promise;
                return phrases.map((phrase) => ({ phrase, products }));
              },
              findByDocumentIds: () => {
                assert.fail('failed retrieval reached hydration');
              },
            });
          } finally {
            released.resolve(undefined);
          }
        },
      },
      searchVectors: (phrase) => {
        started.push(phrase);
        return phrase === 'oat milk' ? primary.promise : alternative.promise;
      },
      rerank: () => {
        assert.fail('failed retrieval reached reranking');
      },
    });
    const rejected = search(
      { queryType: 'name', q: 'oat milk', alternativeQuery: 'milk' },
      'IL',
      LOCAL_ONLY,
    ).catch((error: unknown) => error);
    await new Promise<undefined>((resolve) =>
      setImmediate(() => {
        resolve(undefined);
      }),
    );
    assert.deepEqual([...started].sort(), ['keywords', 'milk', 'oat milk']);

    now = 7;
    if (failureStage === 'semantic') {
      primary.reject(new Error('embedding failed'));
    } else {
      keywords.reject(
        new HttpError(503, 'UNAVAILABLE', 'Database unavailable', undefined, 5),
      );
    }
    const error = await rejected;
    assert.ok(error instanceof HttpError);
    assert.equal(error.statusCode, 503);
    assert.equal(error.code, 'UNAVAILABLE');
    assert.equal(
      error.message,
      failureStage === 'semantic'
        ? 'Search source unavailable'
        : 'Database unavailable',
    );
    const trace = readSearchErrorTrace(error);
    assert.ok(trace);
    assert.equal(trace.errorStage, failureStage);
    assert.deepEqual(trace.stageOutputs, emptyStageOutputs());
    assert.equal(
      trace.timingsMs.semanticMs,
      failureStage === 'semantic' ? 7 : 0,
    );
    assert.equal(
      trace.timingsMs.localDbMs,
      failureStage === 'local_db' ? 7 : 0,
    );
    const frozenTrace = structuredClone(trace);

    now = 25;
    if (failureStage === 'semantic') {
      keywords.resolve([product('shufersal', '100', 'oat milk')]);
    } else {
      primary.resolve([{ documentId: '1', similarity: 0.9 }]);
    }
    alternative.reject(new Error('late vector failure'));
    await released.promise;
    await new Promise<undefined>((resolve) =>
      setImmediate(() => {
        resolve(undefined);
      }),
    );
    assert.deepEqual(readSearchErrorTrace(error), frozenTrace);
  });

  test(`a late ${failureStage} failure records only completed stages and cumulative time`, async (t) => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const first = Promise.withResolvers<VectorHit[]>();
    const second = Promise.withResolvers<VectorHit[]>();
    const keywords = Promise.withResolvers<StoredProduct[]>();
    const hydration = Promise.withResolvers<StoredProduct[]>();
    const hydrationStarted = Promise.withResolvers<undefined>();
    const semanticStarted = Promise.withResolvers<undefined>();
    const catalogProduct = product('shufersal', '100', 'oat milk');
    let released = 0;
    const search = createHybridSearch({
      logger: makeLogger(),
      chainCap: 6,
      rerankCap: 60,
      resultLimit: 10,
      catalog: {
        async withSnapshot<T>(
          run: (reader: VectorCatalogReader) => Promise<T>,
        ): Promise<T> {
          try {
            return await run({
              findBySku: () => Promise.resolve([]),
              findNameCandidates: () => {
                assert.fail('expected a batched keyword read');
              },
              findNameCandidatesBatch: async (phrases) => {
                const products = await keywords.promise;
                return phrases.map((phrase) => ({ phrase, products }));
              },
              findByDocumentIds: () => {
                hydrationStarted.resolve(undefined);
                return hydration.promise;
              },
            });
          } finally {
            released++;
          }
        },
      },
      searchVectors: (phrase) => {
        if (phrase === 'oat milk') return first.promise;
        semanticStarted.resolve(undefined);
        return second.promise;
      },
      rerank: () => {
        assert.fail('failed retrieval reached reranking');
      },
    });
    const rejected = search(
      { queryType: 'name', q: 'oat milk', alternativeQuery: 'milk' },
      'IL',
      LOCAL_ONLY,
    ).catch((error: unknown) => error);

    await semanticStarted.promise;
    now = 8;
    keywords.resolve([catalogProduct]);
    await new Promise<undefined>((resolve) =>
      setImmediate(() => {
        resolve(undefined);
      }),
    );
    assert.equal(released, 1);
    now = 13;
    first.resolve([{ documentId: '1', similarity: 0.8 }]);
    await new Promise<undefined>((resolve) =>
      setImmediate(() => {
        resolve(undefined);
      }),
    );
    now = 17;
    if (failureStage === 'semantic') {
      second.reject(new Error('vector search failed'));
    } else {
      second.resolve([]);
      await hydrationStarted.promise;
      now = 22;
      hydration.reject(
        new HttpError(503, 'UNAVAILABLE', 'Database unavailable', undefined, 5),
      );
    }
    const error = await rejected;
    assert.ok(error instanceof HttpError);
    assert.equal(error.statusCode, 503);
    const trace = readSearchErrorTrace(error);
    assert.ok(trace);
    assert.equal(trace.errorStage, failureStage);
    assert.equal(trace.timingsMs.semanticMs, 30);
    assert.equal(
      trace.timingsMs.localDbMs,
      failureStage === 'semantic' ? 8 : 13,
    );
    assert.deepEqual(trace.stageOutputs.vectorRawHits, [
      { phrase: 'oat milk', rank: 1, documentId: '1', similarity: 0.8 },
    ]);
    assert.deepEqual(
      trace.stageOutputs.keywordHits.map(({ phrase, rank, sku }) => [
        phrase,
        rank,
        sku,
      ]),
      [
        ['oat milk', 1, '100'],
        ['milk', 1, '100'],
      ],
    );
    assert.deepEqual(trace.stageOutputs.vectorResolved, []);
    assert.deepEqual(trace.stageOutputs.rerankShortlist, []);
    assert.equal(trace.candidatesScored, 0);
    assert.equal(released, failureStage === 'semantic' ? 1 : 2);
  });
}
