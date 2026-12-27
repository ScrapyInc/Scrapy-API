import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';

import { buildApp } from '../../src/app.ts';
import type { AppConfig } from '../../src/config.ts';
import { createMarketRegistry } from '../../src/contracts/markets.ts';
import {
  type CatalogScope,
  type CatalogStore,
  PgCatalog,
  type VectorCatalogReader,
} from '../../src/db/catalog.ts';
import { createRateLimiter } from '../../src/http/rate-limit.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import {
  createMemoryTransport,
  type MemoryTransport,
} from '../../src/logger/transports/memory.ts';
import { matchesStoredCandidate } from '../../src/search/candidates.ts';
import { createHybridSearch } from '../../src/search/hybrid-search.ts';
import { createGeminiQueryEmbedder } from '../../src/search/query-embedder.ts';
import type { StoredProduct } from '../../src/search/rank.ts';
import { createCohereReranker } from '../../src/search/rerank.ts';
import { tokenize } from '../../src/search/score.ts';
import { createSemanticSearch } from '../../src/search/semantic-search.ts';
import { createTestConfig } from '../fixtures/config.ts';
import {
  JsonObjectSchema,
  must,
  readError,
  readJson,
} from '../helpers/assert.ts';

const SearchRowSchema = z.object({
  chainId: z.string().optional(),
  countryCode: z.string().optional(),
  itemCode: z.string(),
  itemName: z.string().optional(),
  itemPrice: z.string().optional(),
  currency: z.string().optional(),
  score: z.number(),
});
const SearchErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.array(z.unknown()).optional(),
    supportedCountries: z.array(z.string()).optional(),
  }),
  requestId: z.string().optional(),
});
const SearchOpenApiSchema = z.object({
  paths: z.object({
    '/v1/search': z.object({
      get: z.object({
        parameters: z.array(
          z.object({ name: z.string(), required: z.boolean().optional() }),
        ),
      }),
    }),
  }),
  components: z.object({
    schemas: z.object({
      Error: z.object({
        properties: z.object({
          error: z.object({
            properties: z.object({
              supportedCountries: z.object({ type: z.string() }),
            }),
          }),
        }),
      }),
    }),
  }),
});
const VectorRequestSchema = z.object({
  filter: z.string(),
  data: z.array(z.array(z.number())),
});
const RerankRequestSchema = z.object({
  query: z.string(),
  documents: z.array(z.string()),
});

function readInitJson<T>(
  init: RequestInit | undefined,
  schema: z.ZodType<T>,
): T {
  const body = init?.body;
  if (typeof body !== 'string') assert.fail('Expected JSON string body');
  const parsedValue: unknown = JSON.parse(body);
  const result = schema.safeParse(parsedValue);
  if (!result.success) assert.fail(result.error.message);
  return result.data;
}

const NOW = new Date('2026-10-31T12:00:00.000Z');
const cohereConfig = {
  model: 'rerank-v5.0-fast',
  apiKey: 'test-rerank-key',
  timeoutMs: 5_000,
};

function config(): AppConfig {
  return createTestConfig({ logLevel: 'info' });
}

function product(
  chainId: string,
  itemCode: string,
  itemName: string,
): StoredProduct {
  return {
    chainId,
    itemCode,
    itemName,
    manufactureName: null,
    nameTokens: tokenize(itemName),
    itemPrice: '4.5000',
    sampleCount: 1,
    subchainId: null,
    storeId: null,
    runId: '00000000-0000-4000-8000-000000000001',
    updatedAt: '2026-10-31T06:00:00.000Z',
  };
}

function memory(rows: StoredProduct[], fail = false): CatalogStore {
  return {
    withSnapshot(fn) {
      if (fail) return Promise.reject(new Error('connection refused'));
      return fn({
        findBySku: (itemCode) =>
          Promise.resolve(rows.filter((row) => row.itemCode === itemCode)),
        findNameCandidates: (query) =>
          Promise.resolve(
            rows.filter((row) => matchesStoredCandidate(row, query)),
          ),
      });
    },
  };
}

function appFor(rows: StoredProduct[], fail = false) {
  const logger = createLoggerFactory({
    level: 'info',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();
  return buildApp({
    config: config(),
    logger,
    catalog: memory(rows, fail),
    searchConfig,
    now: () => NOW,
  });
}

for (const keywordFirst of [true, false]) {
  test(`hybrid search joins both embeddings and authoritative keywords with ${keywordFirst ? 'keywords' : 'vectors'} first`, {
    timeout: 5_000,
  }, async (t) => {
    const stale = product('shufersal', 'stale', 'oat milk');
    const keyword = product('shufersal', '0123', 'oat milk');
    const vector = product('shufersal', 'second', 'barista drink');
    const keywordStarted = Promise.withResolvers<undefined>();
    const keywordReady = Promise.withResolvers<undefined>();
    const keywordReleased = Promise.withResolvers<undefined>();
    const primary = {
      started: Promise.withResolvers<undefined>(),
      ready: Promise.withResolvers<number[]>(),
    };
    const alternative = {
      started: Promise.withResolvers<undefined>(),
      ready: Promise.withResolvers<number[]>(),
    };
    const alternateZilliz = Promise.withResolvers<undefined>();
    const liveStarted = Promise.withResolvers<undefined>();
    const liveReady = Promise.withResolvers<undefined>();
    const events: string[] = [];
    let snapshots = 0;
    let activeSnapshots = 0;
    const catalog = {
      async withSnapshot<T>(
        run: (reader: VectorCatalogReader) => Promise<T>,
      ): Promise<T> {
        const snapshot = ++snapshots;
        activeSnapshots++;
        try {
          return await run({
            readSnapshotIdentity: () =>
              Promise.resolve(snapshot === 1 ? '10:20:' : '11:21:'),
            findBySku: () => assert.fail('name search reached SKU lookup'),
            findNameCandidates: () =>
              assert.fail('expected a batched keyword read'),
            async findNameCandidatesBatch(phrases, scope) {
              assert.deepEqual(phrases, ['oat milk', 'milk']);
              assert.equal(scope.country, 'IL');
              if (snapshot === 1) {
                keywordStarted.resolve(undefined);
                await keywordReady.promise;
                return phrases.map((phrase) => ({ phrase, products: [stale] }));
              }
              events.push('keyword reread');
              return phrases.map((phrase) => ({ phrase, products: [keyword] }));
            },
            findByDocumentIds: () => assert.fail('expected batched hydration'),
            findByDocumentIdsBatch(requests, scope) {
              assert.equal(snapshot, 2);
              assert.deepEqual(scope.chainIds, ['shufersal']);
              assert.deepEqual(requests, [
                { phrase: 'oat milk', documentIds: ['9007199254740993'] },
                { phrase: 'milk', documentIds: [] },
              ]);
              events.push('hydration');
              return Promise.resolve([
                { phrase: 'oat milk', products: [vector] },
                { phrase: 'milk', products: [] },
              ]);
            },
          });
        } finally {
          activeSnapshots--;
          if (snapshot === 1) keywordReleased.resolve(undefined);
        }
      },
    };
    const searchVectors = createSemanticSearch(
      {
        zillizUri: 'https://127.0.0.1:4443',
        zillizToken: 'fixture-token',
        collection: 'products',
        topK: 10,
        timeoutMs: 5_000,
      },
      (phrase) => {
        const embedding = phrase === 'oat milk' ? primary : alternative;
        embedding.started.resolve(undefined);
        return embedding.ready.promise;
      },
      (_url, init) => {
        const request = readInitJson(init, VectorRequestSchema);
        assert.equal(request.filter, 'country_code == "IL"');
        if (request.data[0]?.[0] === 2) {
          events.push('alternative vector');
          alternateZilliz.resolve(undefined);
          return Promise.resolve(Response.json({ code: 0, data: [] }));
        }
        events.push('primary vector');
        return Promise.resolve(
          new Response(
            '{"code":0,"data":[{"id":9007199254740993,"distance":0.8}]}',
          ),
        );
      },
    );
    const logger = createLoggerFactory({
      level: 'info',
      environment: 'test',
      version: 'test',
      transports: [createMemoryTransport()],
    }).create();
    const markets = createMarketRegistry([
      {
        country: 'IL',
        kind: 'local',
        adapterId: 'catalog',
        enabled: true,
        chainIds: ['shufersal'],
      },
      { country: 'IL', kind: 'live', adapterId: 'fixture', enabled: true },
    ]);
    const app = buildApp({
      config: config(),
      logger,
      catalog,
      searchConfig: {
        ...searchConfig,
        markets,
        hybridSearch: createHybridSearch({
          catalog,
          chainCap: 6,
          rerankCap: 60,
          resultLimit: 10,
          logger,
          searchVectors,
          liveAdapters: new Map([
            [
              'fixture',
              {
                timeoutMs: 5_000,
                async search({ q }) {
                  assert.equal(activeSnapshots, 0);
                  events.push(`live:${q}`);
                  liveStarted.resolve(undefined);
                  await liveReady.promise;
                  return [];
                },
              },
            ],
          ]),
          rerank: createCohereReranker(cohereConfig, (_url, init) => {
            assert.equal(activeSnapshots, 0);
            const { query, documents } = readInitJson(
              init,
              RerankRequestSchema,
            );
            assert.match(query, /Alternative wording: milk/);
            assert.deepEqual(documents, ['oat milk', 'barista drink']);
            events.push('rerank');
            return Promise.resolve(
              Response.json({
                results: [
                  { index: 1, relevance_score: 0.9 },
                  { index: 0, relevance_score: 0.2 },
                ],
              }),
            );
          }),
        }),
      },
    });
    t.after(() => app.close());

    const response = Promise.resolve(
      app.inject(
        '/v1/search?country=IL&queryType=name&q=oat%20milk&alternativeQuery=milk',
      ),
    );
    try {
      await Promise.all([
        keywordStarted.promise,
        primary.started.promise,
        alternative.started.promise,
      ]);
      assert.equal(activeSnapshots, 1);
      assert.deepEqual(events, []);

      if (keywordFirst) {
        keywordReady.resolve(undefined);
        await keywordReleased.promise;
        assert.equal(activeSnapshots, 0);
        assert.equal(snapshots, 1);
      }
      alternative.ready.resolve([2]);
      await alternateZilliz.promise;
      assert.deepEqual(events, ['alternative vector']);
      primary.ready.resolve([1]);
      if (!keywordFirst) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(snapshots, 1);
        assert.deepEqual(events, ['alternative vector', 'primary vector']);
        keywordReady.resolve(undefined);
      }

      await liveStarted.promise;
      assert.deepEqual(events, [
        'alternative vector',
        'primary vector',
        'hydration',
        'keyword reread',
        'live:oat milk',
      ]);
      liveReady.resolve(undefined);
      const result = await response;
      assert.equal(result.statusCode, 200, result.body);
      assert.deepEqual(events.slice(-2), ['live:milk', 'rerank']);
      assert.deepEqual(
        readJson(result, z.array(SearchRowSchema)).map(
          ({ itemCode, score }) => [itemCode, score],
        ),
        [
          ['second', 0.9],
          ['0123', 0.2],
        ],
      );
      assert.equal(snapshots, 2);
    } finally {
      keywordReady.resolve(undefined);
      primary.ready.resolve([1]);
      alternative.ready.resolve([2]);
      liveReady.resolve(undefined);
    }
  });
}

test('mixed and live-only markets use their enabled sources and exclude unverified offers', async (t) => {
  const logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [],
  }).create();
  const carrefour = {
    ...product('carrefour-es', '00123', 'catalog oat milk'),
    countryCode: 'ES',
  };
  let snapshots = 0;
  const calls: string[] = [];
  const rerankInputSizes: number[] = [];
  const store = {
    withSnapshot<T>(
      fn: (reader: VectorCatalogReader) => Promise<T>,
    ): Promise<T> {
      snapshots++;
      return fn({
        findBySku: () => Promise.resolve([carrefour]),
        findNameCandidates: () => Promise.resolve([carrefour]),
        findByDocumentIds: () => Promise.resolve([]),
      });
    },
  };
  const markets = createMarketRegistry([
    {
      country: 'ES',
      adapterId: 'catalog',
      kind: 'local',
      enabled: true,
      chainIds: ['carrefour-es'],
    },
    { country: 'ES', adapterId: 'fixture', kind: 'live', enabled: true },
    { country: 'ES', adapterId: 'disabled', kind: 'live', enabled: false },
    { country: 'US', adapterId: 'fixture', kind: 'live', enabled: true },
  ]);
  const hybridSearch = createHybridSearch({
    catalog: store,
    logger,
    chainCap: 6,
    rerankCap: 60,
    resultLimit: 2,
    searchVectors(phrase, country) {
      calls.push(`vector:${country}:${phrase}`);
      return Promise.resolve([]);
    },
    rerank(_, passages) {
      calls.push('rerank');
      rerankInputSizes.push(passages.length);
      const scores: { [key: string]: number | undefined } = {
        'live oat milk': 4,
        'catalog oat milk': 3,
        'other oat milk': 2,
      };
      return Promise.resolve(passages.map((passage) => scores[passage] ?? 1));
    },
    liveAdapters: new Map([
      [
        'fixture',
        {
          timeoutMs: 1000,
          search(query, country) {
            calls.push(`live:${country}:${query.queryType}:${query.q}`);
            const offer = {
              chainId: country === 'ES' ? 'carrefour-es' : 'us-chain',
              retailerSku: '00123',
              rowId: 'remote-1',
              data: {
                itemName: 'live oat milk',
                itemPrice: '3.00',
                currency: country === 'ES' ? 'EUR' : 'USD',
              },
            };
            const offers = [
              { ...offer, countryCode: country },
              {
                ...offer,
                rowId: 'foreign',
                retailerSku: '00456',
                countryCode: 'IL' as const,
              },
              { ...offer, rowId: 'unverified-country' },
            ];
            if (country === 'ES' && query.queryType === 'name') {
              offers.push(
                {
                  ...offer,
                  countryCode: country,
                  rowId: 'remote-2',
                  retailerSku: '00234',
                  data: { ...offer.data, itemName: 'other oat milk' },
                },
                {
                  ...offer,
                  countryCode: country,
                  rowId: 'remote-3',
                  retailerSku: '00345',
                  data: { ...offer.data, itemName: 'third oat milk' },
                },
              );
            }
            return Promise.resolve(offers);
          },
        },
      ],
    ]),
  });
  const app = buildApp({
    config: config(),
    logger,
    catalog: store,
    searchConfig: { ...searchConfig, markets, hybridSearch },
  });
  t.after(() => app.close());

  const single = await app.inject(
    '/v1/search?country=es&queryType=name&q=oat%20milk&alternativeQuery=milk',
  );
  assert.equal(single.statusCode, 200);
  const items = readJson(single, z.array(SearchRowSchema));
  const firstItem = must(items[0], 'expected first ES item');
  assert.equal(firstItem.chainId, 'carrefour-es');
  assert.equal(firstItem.countryCode, 'ES');
  assert.equal(firstItem.itemCode, '00123');
  assert.equal(firstItem.itemName, 'live oat milk');
  assert.equal(firstItem.itemPrice, '3.00');
  assert.equal(firstItem.currency, 'EUR');
  assert.equal(firstItem.score, 4);
  assert.deepEqual(
    items.map(({ itemCode }) => itemCode),
    ['00123', '00234'],
  );
  assert.deepEqual(rerankInputSizes, [4]);
  assert.equal(snapshots, 1);
  assert.deepEqual(calls, [
    'vector:ES:oat milk',
    'vector:ES:milk',
    'live:ES:name:oat milk',
    'live:ES:name:milk',
    'rerank',
  ]);

  calls.length = 0;
  const exact = await app.inject('/v1/search?country=es&queryType=sku&q=00123');
  assert.equal(exact.statusCode, 200);
  assert.deepEqual(
    readJson(exact, z.array(SearchRowSchema)).map(
      ({ itemCode, itemName, score }) => [itemCode, itemName, score],
    ),
    [['00123', 'catalog oat milk', 10000]],
  );
  assert.deepEqual(calls, ['live:ES:sku:00123']);
  assert.equal(snapshots, 2);

  calls.length = 0;
  const live = await app.inject(
    '/v1/search?country=us&queryType=name&q=oat%20milk&alternativeQuery=oat%20milk',
  );
  assert.equal(live.statusCode, 200);
  const liveItems = readJson(live, z.array(SearchRowSchema));
  assert.equal(liveItems[0]?.currency, 'USD');
  assert.equal(liveItems.length, 1);
  const wrongSku = await app.inject(
    '/v1/search?country=us&queryType=sku&q=123',
  );
  assert.deepEqual(readJson(wrongSku, z.array(SearchRowSchema)), []);
  assert.deepEqual(calls, [
    'live:US:name:oat milk',
    'rerank',
    'live:US:sku:123',
  ]);
  assert.equal(snapshots, 2);
});

test('a query embedding failure skips Zilliz and surfaces the semantic-stage 503', async (t) => {
  const logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [],
  }).create();
  let embeddingCalls = 0;
  let zillizCalls = 0;
  let snapshots = 0;
  const embedQuery = createGeminiQueryEmbedder(
    {
      model: 'gemini-embedding-2',
      apiKey: 'test-gemini-key',
      dimensions: 4,
      timeoutMs: 500,
    },
    () => {
      embeddingCalls++;
      return Promise.resolve(new Response(null, { status: 503 }));
    },
  );
  const searchVectors = createSemanticSearch(
    {
      zillizUri: 'https://127.0.0.1:4443',
      zillizToken: 'test-zilliz-token',
      collection: 'products',
      topK: 10,
      timeoutMs: 500,
    },
    embedQuery,
    () => {
      zillizCalls++;
      return Promise.resolve(Response.json({ code: 0, data: [] }));
    },
  );
  const catalog = {
    withSnapshot<T>(
      run: (reader: VectorCatalogReader) => Promise<T>,
    ): Promise<T> {
      snapshots++;
      return run({
        findBySku: () => assert.fail('name search reached SKU lookup'),
        findNameCandidates: () => Promise.resolve([]),
        findByDocumentIds: () =>
          assert.fail('embedding failure reached hydration'),
      });
    },
  };
  const app = buildApp({
    config: config(),
    logger,
    catalog,
    searchConfig: {
      ...searchConfig,
      hybridSearch: createHybridSearch({
        catalog,
        logger,
        chainCap: 6,
        rerankCap: 60,
        resultLimit: 10,
        searchVectors,
        rerank: () => assert.fail('semantic failure reached the reranker'),
      }),
    },
  });
  t.after(() => app.close());

  const response = await app.inject(
    '/v1/search?country=IL&queryType=name&q=oat%20milk',
  );
  assert.equal(response.statusCode, 503);
  assert.deepEqual(readError(response).error, {
    code: 'UNAVAILABLE',
    message: 'Search source unavailable',
  });
  assert.equal(embeddingCalls, 1);
  assert.equal(zillizCalls, 0);
  assert.equal(snapshots, 1);
});

test('rerank failure logs the cause and falls back to top RERANK_RESULT_LIMIT products from RRF', async (t) => {
  const memory = createMemoryTransport();
  const logger = createLoggerFactory({
    level: 'debug',
    environment: 'test',
    version: 'test',
    transports: [memory],
  }).create();
  const rows = [
    product('shufersal', '1', 'oat milk original'),
    product('shufersal', '2', 'oat milk barista'),
    product('shufersal', '3', 'oat milk unsweetened'),
  ];
  const catalog = {
    withSnapshot<T>(
      fn: (reader: VectorCatalogReader) => Promise<T>,
    ): Promise<T> {
      return fn({
        findBySku: () => Promise.resolve([]),
        findNameCandidates: () => Promise.resolve(rows),
        findByDocumentIds: () =>
          Promise.resolve([must(rows[1], 'expected second product row')]),
      });
    },
  };
  const app = buildApp({
    config: config(),
    logger,
    catalog,
    searchConfig: {
      ...searchConfig,
      hybridSearch: createHybridSearch({
        catalog,
        logger,
        chainCap: 6,
        rerankCap: 60,
        resultLimit: 2,
        searchVectors: () =>
          Promise.resolve([{ documentId: '2', similarity: 0.91 }]),
        rerank: createCohereReranker(cohereConfig, () =>
          Promise.resolve(new Response(null, { status: 429 })),
        ),
      }),
    },
  });
  t.after(() => app.close());

  const response = await app.inject(
    '/v1/search?country=IL&queryType=name&q=oat%20milk',
  );
  assert.equal(response.statusCode, 200);
  const body = readJson(response, z.array(SearchRowSchema));
  assert.equal(body.length, 2);
  // Item 2 appeared in both keyword (rank 2) and vector (rank 1), so RRF ranks it first.
  assert.equal(body[0]?.itemCode, '2');
  assert.equal(body[1]?.itemCode, '1');
  assert.ok(body[0].score > body[1].score);

  const fallbackWarn = memory.records.find(
    (record) => record.message === 'rerank failed; falling back to RRF ranking',
  );
  assert.ok(fallbackWarn);
  assert.equal(fallbackWarn.level, 'warn');
  assert.equal(fallbackWarn.meta.stage, 'rerank');
  assert.equal(fallbackWarn.meta.fallback, 'rrf');
  assert.equal(fallbackWarn.meta.fallbackResultCount, 2);
  assert.deepEqual(fallbackWarn.meta.err, {
    name: 'Error',
    message: 'Cohere reranker failed (rerank-v5.0-fast): HTTP 429',
  });

  const searchLog = memory.records.find(
    (record) => record.message === 'search',
  );
  assert.equal(searchLog?.meta.rerankFallback, true);
});

test('upstream stage failure logs the failing stage and underlying error cause', async (t) => {
  const memory = createMemoryTransport();
  const logger = createLoggerFactory({
    level: 'warn',
    environment: 'test',
    version: 'test',
    transports: [memory],
  }).create();
  const catalog = {
    withSnapshot<T>(
      run: (reader: VectorCatalogReader) => Promise<T>,
    ): Promise<T> {
      return run({
        findBySku: () => assert.fail('name search reached SKU lookup'),
        findNameCandidates: () => Promise.resolve([]),
        findByDocumentIds: () =>
          assert.fail('semantic failure reached hydration'),
      });
    },
  };
  const app = buildApp({
    config: config(),
    logger,
    catalog,
    searchConfig: {
      ...searchConfig,
      hybridSearch: createHybridSearch({
        catalog,
        logger,
        chainCap: 6,
        rerankCap: 60,
        resultLimit: 10,
        searchVectors: () =>
          Promise.reject(new Error('Query embedder returned HTTP 404')),
        rerank: () => assert.fail('semantic failure reached reranker'),
      }),
    },
  });
  t.after(() => app.close());

  const response = await app.inject(
    '/v1/search?country=IL&queryType=name&q=oat%20milk',
  );
  assert.equal(response.statusCode, 503);
  const stageWarn = memory.records.find(
    (record) => record.message === 'search stage failed',
  );
  assert.equal(stageWarn?.meta.stage, 'semantic');
  assert.deepEqual(stageWarn.meta.err, {
    name: 'Error',
    message: 'Query embedder returned HTTP 404',
  });

  const errorLog = memory.records.find((record) => record.level === 'error');
  assert.equal(errorLog?.meta.stage, 'semantic');
  assert.deepEqual(errorLog.meta.err, {
    name: 'HttpError',
    message: 'Search source unavailable',
    code: 'UNAVAILABLE',
    cause: { name: 'Error', message: 'Query embedder returned HTTP 404' },
  });
});

test('a live source deadline returns 503 and keeps the market supported', async (t) => {
  const logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [],
  }).create();
  const catalog = {
    withSnapshot: () => assert.fail('live-only query opened a snapshot'),
  };
  const markets = createMarketRegistry([
    { country: 'US', adapterId: 'fixture', kind: 'live', enabled: true },
  ]);
  let aborted = false;
  const hybridSearch = createHybridSearch({
    logger,
    catalog,
    chainCap: 6,
    rerankCap: 60,
    resultLimit: 10,
    rerank: () => assert.fail('failed source reached reranker'),
    liveAdapters: new Map([
      [
        'fixture',
        {
          timeoutMs: 5,
          search(_query, _country, signal) {
            signal.addEventListener('abort', () => {
              aborted = true;
            });
            return new Promise<never>(() => undefined);
          },
        },
      ],
    ]),
  });
  const app = buildApp({
    config: config(),
    logger,
    catalog,
    searchConfig: { ...searchConfig, markets, hybridSearch },
  });
  t.after(() => app.close());
  const failure = await app.inject(
    '/v1/search?country=US&queryType=name&q=milk',
  );
  assert.equal(failure.statusCode, 503);
  assert.equal(readError(failure).error.message, 'Search source unavailable');
  assert.equal(aborted, true);
  const unsupported = await app.inject(
    '/v1/search?country=ES&queryType=name&q=milk',
  );
  assert.deepEqual(
    readJson(unsupported, SearchErrorSchema).error.supportedCountries,
    ['US'],
  );
});

test('search validates input and returns an array when nothing matches', async () => {
  const app = appFor([product('shufersal', '1', 'לחם')]);
  const missing = await app.inject({
    method: 'GET',
    url: '/v1/search?queryType=name&q=חלב',
  });
  assert.equal(missing.statusCode, 400);
  assert.deepEqual(readError(missing).error.details, [{ path: 'country' }]);
  const noMatches = await app.inject(
    '/v1/search?country=IL&queryType=name&q=חלב',
  );
  assert.equal(noMatches.statusCode, 200);
  assert.deepEqual(readJson(noMatches, z.array(SearchRowSchema)), []);

  const badLimit = await app.inject({
    method: 'GET',
    url: '/v1/search?country=IL&queryType=name&q=חלב&limitPerChain=11',
  });
  assert.equal(badLimit.statusCode, 400);
  assert.deepEqual(readError(badLimit).error.details, [
    { path: 'limitPerChain' },
  ]);

  const inferred = await app.inject({
    method: 'GET',
    url: '/v1/search?country=IL&q=7290000000000',
  });
  assert.equal(inferred.statusCode, 400);
  await app.close();
});

test('single search returns flat scored rows with camelCase columns', async () => {
  const app = appFor([product('shufersal', '0123', 'חלב')]);
  const response = await app.inject({
    method: 'GET',
    url: '/v1/search?country=IL&queryType=sku&q=0123',
  });
  assert.equal(response.statusCode, 200);
  const items = readJson(response, z.array(JsonObjectSchema));
  assert.equal(items.length, 1);
  const item = must(items[0], 'expected single search row');
  assert.equal(item.score, 10000);
  assert.equal(item.itemCode, '0123');
  assert.equal(item.itemName, 'חלב');
  assert.equal(item.itemPrice, '4.5000');
  assert.equal(item.subchainId, null);
  assert.equal(item.storeId, null);
  for (const key of Object.keys(item)) {
    assert.match(key, /^[a-z][A-Za-z0-9]*$/);
    assert.equal(key.includes('_'), false);
  }
  for (const forbidden of [
    'runId',
    'updatedAt',
    'nameTokens',
    'normalizedName',
    'ItemCode',
    'ItemPrice',
    'isStale',
    'price',
    'currency',
  ]) {
    assert.equal(forbidden in item, false);
  }
  await app.close();
});

test('search rate limit does not require a bearer token', async () => {
  const clock = 0;
  const logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();
  const app = buildApp({
    config: config(),
    logger,
    catalog: memory([]),
    searchConfig,
    now: () => NOW,
    rateLimit: createRateLimiter({
      searchPerMinute: 1,
      refreshPerMinute: 1,
      now: () => clock,
    }),
  });
  const first = await app.inject({
    method: 'GET',
    url: '/v1/search?country=IL&queryType=name&q=חלב',
  });
  const second = await app.inject({
    method: 'GET',
    url: '/v1/search?country=IL&queryType=name&q=חלב',
  });
  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 429);
  assert.equal(second.headers['retry-after'], '60');
  await app.close();
});

test('search logs type, counts, and database time without the query text', async () => {
  const transport: MemoryTransport = createMemoryTransport();
  const logger = createLoggerFactory({
    level: 'info',
    environment: 'test',
    version: 'test',
    transports: [transport],
  }).create();
  const app = buildApp({
    config: config(),
    logger,
    catalog: memory([product('shufersal', '1', 'חלב')]),
    searchConfig,
    now: () => NOW,
  });
  const response = await app.inject({
    method: 'GET',
    url: '/v1/search?country=IL&queryType=name&q=חלב',
  });
  assert.equal(response.statusCode, 200);
  const search = transport.records.find(
    (record) => record.message === 'search',
  );
  assert.equal(search?.meta.queryType, 'name');
  assert.equal(search.meta.resultCount, 1);
  assert.equal(typeof search.meta.candidatesScored, 'number');
  assert.equal(typeof search.meta.databaseMs, 'number');
  assert.equal(search.meta.q, undefined);
  assert.equal(JSON.stringify(search).includes('חלב'), false);
  await app.close();
});

const searchConfig = {
  markets: createMarketRegistry([
    {
      country: 'IL',
      adapterId: 'catalog',
      kind: 'local',
      enabled: true,
      chainIds: ['carrefour'],
    },
    {
      country: 'ES',
      adapterId: 'catalog',
      kind: 'local',
      enabled: true,
      chainIds: ['carrefour-es'],
    },
    { country: 'US', adapterId: 'fixture-live', kind: 'live', enabled: false },
  ]),
  chainShortlistCap: 6,
};

function scopedApp(catalog: CatalogStore) {
  const logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();
  return buildApp({
    config: config(),
    logger,
    catalog,
    searchConfig,
    now: () => NOW,
  });
}

test('scoped search rejects invalid markets and variants before opening a snapshot', async (t) => {
  let snapshots = 0;
  const app = scopedApp({
    withSnapshot(fn) {
      snapshots++;
      return memory([]).withSnapshot(fn);
    },
  });
  t.after(() => app.close());

  for (const suffix of [
    '',
    '&country=',
    '&country=ESP',
    '&country=I%C4%B1',
    '&country=IL&country=IL',
  ]) {
    const single = await app.inject(
      `/v1/search?queryType=sku&q=00123${suffix}`,
    );
    assert.equal(single.statusCode, 400);
    assert.deepEqual(readError(single).error.details, [{ path: 'country' }]);
  }

  const response = await app.inject(
    '/v1/search?queryType=sku&q=00123&country=us',
  );
  assert.equal(response.statusCode, 400);
  const unsupportedBody = readJson(response, SearchErrorSchema);
  assert.deepEqual(unsupportedBody.error, {
    code: 'UNSUPPORTED_COUNTRY',
    message: 'Country is not supported',
    supportedCountries: ['ES', 'IL'],
  });
  assert.equal(response.headers['x-request-id'], unsupportedBody.requestId);

  const override = await app.inject({
    method: 'GET',
    url: '/v1/search?country=IL&queryType=sku&q=00123&country=ES',
  });
  assert.equal(override.statusCode, 400);
  assert.deepEqual(readError(override).error.details, [{ path: 'country' }]);

  for (const [url, path] of [
    [
      '/v1/search?country=IL&queryType=sku&q=00123&alternativeQuery=123',
      'alternativeQuery',
    ],
    [
      '/v1/search?country=IL&queryType=name&q=oat&alternativeQuery=',
      'alternativeQuery',
    ],
    [
      '/v1/search?country=IL&queryType=sku&q=00123&limitPerChain=1',
      'limitPerChain',
    ],
  ] as const) {
    const response = await app.inject(url);
    assert.equal(response.statusCode, 400);
    assert.deepEqual(readError(response).error.details, [{ path }]);
  }
  assert.equal(snapshots, 0);
});

test('single search sends canonical country and exact SKU to the scoped reader', async (t) => {
  const calls: Array<[string, CatalogScope]> = [];
  const app = scopedApp({
    withSnapshot(fn) {
      return fn({
        findBySku(code, scope) {
          calls.push([code, scope]);
          if (code !== '00123') return Promise.resolve([]);
          return Promise.resolve([
            { ...product('carrefour', code, 'Oat milk'), countryCode: 'IL' },
          ]);
        },
        findNameCandidates: () =>
          assert.fail('SKU search called the name reader'),
      });
    },
  });
  t.after(() => app.close());

  for (const country of ['IL', 'il', 'Il', 'iL']) {
    const single = await app.inject(
      `/v1/search?queryType=sku&q=00123&country=${country}`,
    );
    assert.equal(single.statusCode, 200);
    const singleRows = readJson(single, z.array(SearchRowSchema));
    assert.equal(singleRows[0]?.countryCode, 'IL');
    assert.equal(singleRows[0].itemCode, '00123');
  }
  const missing = await app.inject('/v1/search?queryType=sku&q=123&country=IL');
  assert.equal(missing.statusCode, 200);
  assert.deepEqual(readJson(missing, z.array(SearchRowSchema)), []);
  assert.deepEqual(
    calls.map(([code]) => code),
    ['00123', '00123', '00123', '00123', '123'],
  );
  for (const [, scope] of calls) {
    assert.deepEqual(scope, { country: 'IL', chainIds: ['carrefour'] });
  }
});

test('scoped name search keeps primary and alternative phrases in one snapshot', async (t) => {
  let snapshots = 0;
  const phrases: string[] = [];
  const app = scopedApp({
    withSnapshot(fn) {
      snapshots++;
      return fn({
        findBySku: () => assert.fail('name search called the SKU reader'),
        findNameCandidates(phrase, scope) {
          phrases.push(phrase);
          assert.deepEqual(scope, {
            country: 'ES',
            chainIds: ['carrefour-es'],
          });
          if (phrase !== 'oat milk') return Promise.resolve([]);
          return Promise.resolve([
            { ...product('carrefour-es', '1', 'oat milk'), countryCode: 'ES' },
          ]);
        },
      });
    },
  });
  t.after(() => app.close());
  const response = await app.inject({
    method: 'GET',
    url: '/v1/search?country=ES&queryType=name&q=OTLY%20BRST%201L&alternativeQuery=oat%20milk',
  });
  assert.equal(response.statusCode, 200);
  assert.equal(snapshots, 1);
  assert.deepEqual(phrases, ['OTLY BRST 1L', 'oat milk']);
  const firstCountry = readJson(response, z.array(SearchRowSchema))[0]
    ?.countryCode;
  assert.equal(firstCountry, 'ES');
});

test('scoped OpenAPI publishes required country and the supported-market error', async (t) => {
  const app = scopedApp(memory([]));
  t.after(() => app.close());
  const response = await app.inject('/openapi.json');
  assert.equal(response.statusCode, 200);
  const document = readJson(response, SearchOpenApiSchema);
  const single = document.paths['/v1/search'].get;
  assert.deepEqual(
    single.parameters.map((parameter) => parameter.name),
    ['queryType', 'q', 'country', 'alternativeQuery'],
  );
  assert.equal(single.parameters[2]?.required, true);
  assert.equal(
    document.components.schemas.Error.properties.error.properties
      .supportedCountries.type,
    'array',
  );
});

test('a scoped catalog failure correlates safe database telemetry and preserves the HTTP contract', async (t) => {
  const transport = createMemoryTransport();
  const logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [transport],
  }).create();
  const catalog = new PgCatalog(
    {
      connect: () =>
        Promise.reject(
          Object.assign(new Error('Internal database message'), {
            code: 'ECONNREFUSED',
          }),
        ),
      query: () => assert.fail('catalog should use a checked-out client'),
    },
    logger,
  );
  const app = buildApp({ config: config(), logger, catalog, searchConfig });
  t.after(() => app.close());
  const failure = await app.inject({
    method: 'GET',
    url: '/v1/search?country=ES&queryType=sku&q=00123',
  });
  assert.equal(failure.statusCode, 503);
  assert.equal(failure.headers['retry-after'], '5');
  const requestId = must(failure.headers['x-request-id'], 'missing request ID');
  assert.deepEqual(readJson(failure, SearchErrorSchema), {
    error: { code: 'UNAVAILABLE', message: 'Database unavailable' },
    requestId,
  });
  assert.ok(!failure.body.includes('Internal database message'));
  assert.ok(!failure.body.includes('ECONNREFUSED'));
  const requestError = must(
    transport.records.find(
      ({ level, meta }) => level === 'error' && meta.requestId === requestId,
    ),
    'missing request error log',
  );
  assert.equal(requestError.meta.phase, 'connect');
  assert.equal(requestError.meta.errorKind, 'connection_error');
  assert.equal(requestError.meta.databaseCode, 'ECONNREFUSED');
  assert.equal(typeof requestError.meta.connectMs, 'number');
  assert.equal(requestError.meta.admissionWaitMs, 0);
  assert.equal(requestError.meta.queryMs, 0);
  const unsupported = await app.inject(
    '/v1/search?country=US&queryType=sku&q=00123',
  );
  const supportedCountries = readJson(unsupported, SearchErrorSchema).error
    .supportedCountries;
  assert.deepEqual(supportedCountries, ['ES', 'IL']);
});

test('semantic failure returns 503 while the keyword read and another phrase are pending', {
  timeout: 5_000,
}, async (t) => {
  const logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [],
  }).create();
  const phrases: string[] = [];
  const primary = Promise.withResolvers<undefined>();
  const keywords = Promise.withResolvers<undefined>();
  const released = Promise.withResolvers<undefined>();

  const catalog = {
    async withSnapshot<T>(
      run: (reader: VectorCatalogReader) => Promise<T>,
    ): Promise<T> {
      try {
        return await run({
          findBySku: () => assert.fail('name search reached SKU lookup'),
          async findNameCandidates() {
            await keywords.promise;
            return [];
          },
          findByDocumentIds: () =>
            assert.fail('failed retrieval reached hydration'),
        });
      } finally {
        released.resolve(undefined);
      }
    },
  };
  const app = buildApp({
    config: config(),
    logger,
    catalog,
    searchConfig: {
      ...searchConfig,
      hybridSearch: createHybridSearch({
        catalog,
        logger,
        chainCap: 6,
        rerankCap: 60,
        resultLimit: 10,
        async searchVectors(phrase) {
          phrases.push(phrase);
          if (phrase === 'oat milk') {
            await primary.promise;
          }
          if (phrase === 'alt') {
            throw new Error('zilliz down');
          }
          return [{ documentId: '42', similarity: 0.5 }];
        },
        rerank: () => assert.fail('semantic failure reached the reranker'),
      }),
    },
  });
  t.after(() => app.close());

  const response = await app.inject(
    '/v1/search?country=IL&queryType=name&q=oat%20milk&alternativeQuery=alt',
  );
  primary.resolve(undefined);
  keywords.resolve(undefined);
  await released.promise;
  assert.deepEqual(phrases, ['oat milk', 'alt']);
  assert.equal(response.statusCode, 503);
  assert.deepEqual(readError(response).error, {
    code: 'UNAVAILABLE',
    message: 'Search source unavailable',
  });
});
