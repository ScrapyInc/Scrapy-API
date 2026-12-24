import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildApp } from '../../src/app.ts';
import type { AppConfig } from '../../src/config.ts';
import { createMarketRegistry } from '../../src/contracts/markets.ts';
import type {
  CatalogScope,
  CatalogStore,
  VectorCatalogReader,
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
    async withSnapshot(fn) {
      if (fail) throw new Error('connection refused');
      return fn({
        async findBySku(itemCode) {
          return rows.filter((row) => row.itemCode === itemCode);
        },
        async findNameCandidates(query) {
          return rows.filter((row) => matchesStoredCandidate(row, query));
        },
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
    const keywordStarted = Promise.withResolvers<void>();
    const keywordReady = Promise.withResolvers<void>();
    const keywordReleased = Promise.withResolvers<void>();
    const primary = {
      started: Promise.withResolvers<void>(),
      ready: Promise.withResolvers<number[]>(),
    };
    const alternative = {
      started: Promise.withResolvers<void>(),
      ready: Promise.withResolvers<number[]>(),
    };
    const alternateZilliz = Promise.withResolvers<void>();
    const liveStarted = Promise.withResolvers<void>();
    const liveReady = Promise.withResolvers<void>();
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
            async readSnapshotIdentity() {
              return snapshot === 1 ? '10:20:' : '11:21:';
            },
            async findBySku() {
              assert.fail('name search reached SKU lookup');
            },
            async findNameCandidates() {
              assert.fail('expected a batched keyword read');
            },
            async findNameCandidatesBatch(phrases, scope) {
              assert.deepEqual(phrases, ['oat milk', 'milk']);
              assert.equal(scope.country, 'IL');
              if (snapshot === 1) {
                keywordStarted.resolve();
                await keywordReady.promise;
                return phrases.map((phrase) => ({ phrase, products: [stale] }));
              }
              events.push('keyword reread');
              return phrases.map((phrase) => ({ phrase, products: [keyword] }));
            },
            async findByDocumentIds() {
              assert.fail('expected batched hydration');
            },
            async findByDocumentIdsBatch(requests, scope) {
              assert.equal(snapshot, 2);
              assert.deepEqual(scope.chainIds, ['shufersal']);
              assert.deepEqual(requests, [
                { phrase: 'oat milk', documentIds: ['9007199254740993'] },
                { phrase: 'milk', documentIds: [] },
              ]);
              events.push('hydration');
              return [
                { phrase: 'oat milk', products: [vector] },
                { phrase: 'milk', products: [] },
              ];
            },
          });
        } finally {
          activeSnapshots--;
          if (snapshot === 1) keywordReleased.resolve();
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
      async (phrase) => {
        const embedding = phrase === 'oat milk' ? primary : alternative;
        embedding.started.resolve();
        return embedding.ready.promise;
      },
      async (_url, init) => {
        const request = JSON.parse(String(init?.body));
        assert.equal(request.filter, 'country_code == "IL"');
        if (request.data[0][0] === 2) {
          events.push('alternative vector');
          alternateZilliz.resolve();
          return Response.json({ code: 0, data: [] });
        }
        events.push('primary vector');
        return new Response(
          '{"code":0,"data":[{"id":9007199254740993,"distance":0.8}]}',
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
                  liveStarted.resolve();
                  await liveReady.promise;
                  return [];
                },
              },
            ],
          ]),
          rerank: createCohereReranker(cohereConfig, async (_url, init) => {
            assert.equal(activeSnapshots, 0);
            const { query, documents } = JSON.parse(String(init?.body));
            assert.match(query, /Alternative wording: milk/);
            assert.deepEqual(documents, ['oat milk', 'barista drink']);
            events.push('rerank');
            return Response.json({
              results: [
                { index: 1, relevance_score: 0.9 },
                { index: 0, relevance_score: 0.2 },
              ],
            });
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
        keywordReady.resolve();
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
        keywordReady.resolve();
      }

      await liveStarted.promise;
      assert.deepEqual(events, [
        'alternative vector',
        'primary vector',
        'hydration',
        'keyword reread',
        'live:oat milk',
      ]);
      liveReady.resolve();
      const result = await response;
      assert.equal(result.statusCode, 200, result.body);
      assert.deepEqual(events.slice(-2), ['live:milk', 'rerank']);
      assert.deepEqual(
        result
          .json()
          .map(({ itemCode, score }: { itemCode: string; score: number }) => [
            itemCode,
            score,
          ]),
        [
          ['second', 0.9],
          ['0123', 0.2],
        ],
      );
      assert.equal(snapshots, 2);
    } finally {
      keywordReady.resolve();
      primary.ready.resolve([1]);
      alternative.ready.resolve([2]);
      liveReady.resolve();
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
    async withSnapshot<T>(
      fn: (reader: VectorCatalogReader) => Promise<T>,
    ): Promise<T> {
      snapshots++;
      return fn({
        async findBySku() {
          return [carrefour];
        },
        async findNameCandidates() {
          return [carrefour];
        },
        async findByDocumentIds() {
          return [];
        },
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
    async searchVectors(phrase, country) {
      calls.push(`vector:${country}:${phrase}`);
      return [];
    },
    async rerank(_, passages) {
      calls.push('rerank');
      rerankInputSizes.push(passages.length);
      const scores: Record<string, number> = {
        'live oat milk': 4,
        'catalog oat milk': 3,
        'other oat milk': 2,
      };
      return passages.map((passage) => scores[passage] ?? 1);
    },
    liveAdapters: new Map([
      [
        'fixture',
        {
          timeoutMs: 1000,
          async search(query, country) {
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
            return offers;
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
  const items = single.json();
  assert.equal(items[0].chainId, 'carrefour-es');
  assert.equal(items[0].countryCode, 'ES');
  assert.equal(items[0].itemCode, '00123');
  assert.equal(items[0].itemName, 'live oat milk');
  assert.equal(items[0].itemPrice, '3.00');
  assert.equal(items[0].currency, 'EUR');
  assert.equal(items[0].score, 4);
  assert.deepEqual(
    items.map(({ itemCode }: { itemCode: string }) => itemCode),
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
    exact
      .json()
      .map(
        ({
          itemCode,
          itemName,
          score,
        }: {
          itemCode: string;
          itemName: string;
          score: number;
        }) => [itemCode, itemName, score],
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
  assert.equal(live.json()[0]?.currency, 'USD');
  assert.equal(live.json().length, 1);
  const wrongSku = await app.inject(
    '/v1/search?country=us&queryType=sku&q=123',
  );
  assert.deepEqual(wrongSku.json(), []);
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
    async () => {
      embeddingCalls++;
      return new Response(null, { status: 503 });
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
    async () => {
      zillizCalls++;
      return Response.json({ code: 0, data: [] });
    },
  );
  const catalog = {
    async withSnapshot<T>(
      run: (reader: VectorCatalogReader) => Promise<T>,
    ): Promise<T> {
      snapshots++;
      return run({
        async findBySku() {
          assert.fail('name search reached SKU lookup');
        },
        async findNameCandidates() {
          return [];
        },
        async findByDocumentIds() {
          assert.fail('embedding failure reached hydration');
        },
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
        async rerank() {
          assert.fail('semantic failure reached the reranker');
        },
      }),
    },
  });
  t.after(() => app.close());

  const response = await app.inject(
    '/v1/search?country=IL&queryType=name&q=oat%20milk',
  );
  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.json().error, {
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
    async withSnapshot<T>(
      fn: (reader: VectorCatalogReader) => Promise<T>,
    ): Promise<T> {
      return fn({
        async findBySku() {
          return [];
        },
        async findNameCandidates() {
          return rows;
        },
        async findByDocumentIds() {
          return [rows[1]!];
        },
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
        async searchVectors() {
          return [{ documentId: '2', similarity: 0.91 }];
        },
        rerank: createCohereReranker(
          cohereConfig,
          async () => new Response(null, { status: 429 }),
        ),
      }),
    },
  });
  t.after(() => app.close());

  const response = await app.inject(
    '/v1/search?country=IL&queryType=name&q=oat%20milk',
  );
  assert.equal(response.statusCode, 200);
  const body = response.json() as Array<{ itemCode: string; score: number }>;
  assert.equal(body.length, 2);
  // Item 2 appeared in both keyword (rank 2) and vector (rank 1), so RRF ranks it first.
  assert.equal(body[0]?.itemCode, '2');
  assert.equal(body[1]?.itemCode, '1');
  assert.ok((body[0]?.score ?? 0) > (body[1]?.score ?? 0));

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
    async withSnapshot<T>(
      run: (reader: VectorCatalogReader) => Promise<T>,
    ): Promise<T> {
      return run({
        async findBySku() {
          assert.fail('name search reached SKU lookup');
        },
        async findNameCandidates() {
          return [];
        },
        async findByDocumentIds() {
          assert.fail('semantic failure reached hydration');
        },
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
        async searchVectors() {
          throw new Error('Query embedder returned HTTP 404');
        },
        async rerank() {
          assert.fail('semantic failure reached reranker');
        },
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
  assert.deepEqual(stageWarn?.meta.err, {
    name: 'Error',
    message: 'Query embedder returned HTTP 404',
  });

  const errorLog = memory.records.find((record) => record.level === 'error');
  assert.equal(errorLog?.meta.stage, 'semantic');
  assert.deepEqual(errorLog?.meta.err, {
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
    async withSnapshot(): Promise<never> {
      assert.fail('live-only query opened a snapshot');
    },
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
    async rerank() {
      assert.fail('failed source reached reranker');
    },
    liveAdapters: new Map([
      [
        'fixture',
        {
          timeoutMs: 5,
          async search(_query, _country, signal) {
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
  assert.equal(failure.json().error.message, 'Search source unavailable');
  assert.equal(aborted, true);
  const unsupported = await app.inject(
    '/v1/search?country=ES&queryType=name&q=milk',
  );
  assert.deepEqual(unsupported.json().error.supportedCountries, ['US']);
});

test('search validates input and returns an array when nothing matches', async () => {
  const app = appFor([product('shufersal', '1', 'לחם')]);
  const missing = await app.inject({
    method: 'GET',
    url: '/v1/search?queryType=name&q=חלב',
  });
  assert.equal(missing.statusCode, 400);
  assert.deepEqual(missing.json().error.details, [{ path: 'country' }]);
  const noMatches = await app.inject(
    '/v1/search?country=IL&queryType=name&q=חלב',
  );
  assert.equal(noMatches.statusCode, 200);
  assert.deepEqual(noMatches.json(), []);

  const badLimit = await app.inject({
    method: 'GET',
    url: '/v1/search?country=IL&queryType=name&q=חלב&limitPerChain=11',
  });
  assert.equal(badLimit.statusCode, 400);
  assert.deepEqual(badLimit.json().error.details, [{ path: 'limitPerChain' }]);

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
  const items = response.json<Array<Record<string, unknown>>>();
  assert.equal(items.length, 1);
  const item = items[0];
  assert.equal(item?.score, 10000);
  assert.equal(item?.itemCode, '0123');
  assert.equal(item?.itemName, 'חלב');
  assert.equal(item?.itemPrice, '4.5000');
  assert.equal(item?.subchainId, null);
  assert.equal(item?.storeId, null);
  for (const key of Object.keys(item ?? {})) {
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
    assert.equal(item !== undefined && forbidden in item, false);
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
  assert.equal(search?.meta.resultCount, 1);
  assert.equal(typeof search?.meta.candidatesScored, 'number');
  assert.equal(typeof search?.meta.databaseMs, 'number');
  assert.equal(search?.meta.q, undefined);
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
    async withSnapshot(fn) {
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
      '/v1/search?queryType=sku&q=00123' + suffix,
    );
    assert.equal(single.statusCode, 400);
    assert.deepEqual(single.json().error.details, [{ path: 'country' }]);
  }

  const response = await app.inject(
    '/v1/search?queryType=sku&q=00123&country=us',
  );
  assert.equal(response.statusCode, 400);
  assert.deepEqual(response.json().error, {
    code: 'UNSUPPORTED_COUNTRY',
    message: 'Country is not supported',
    supportedCountries: ['ES', 'IL'],
  });
  assert.equal(response.headers['x-request-id'], response.json().requestId);

  const override = await app.inject({
    method: 'GET',
    url: '/v1/search?country=IL&queryType=sku&q=00123&country=ES',
  });
  assert.equal(override.statusCode, 400);
  assert.deepEqual(override.json().error.details, [{ path: 'country' }]);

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
    assert.deepEqual(response.json().error.details, [{ path }]);
  }
  assert.equal(snapshots, 0);
});

test('single search sends canonical country and exact SKU to the scoped reader', async (t) => {
  const calls: Array<[string, CatalogScope]> = [];
  const app = scopedApp({
    async withSnapshot(fn) {
      return fn({
        async findBySku(code, scope) {
          calls.push([code, scope]);
          if (code !== '00123') return [];
          return [
            { ...product('carrefour', code, 'Oat milk'), countryCode: 'IL' },
          ];
        },
        async findNameCandidates() {
          assert.fail('SKU search called the name reader');
        },
      });
    },
  });
  t.after(() => app.close());

  for (const country of ['IL', 'il', 'Il', 'iL']) {
    const single = await app.inject(
      `/v1/search?queryType=sku&q=00123&country=${country}`,
    );
    assert.equal(single.statusCode, 200);
    assert.equal(single.json()[0]?.countryCode, 'IL');
    assert.equal(single.json()[0]?.itemCode, '00123');
  }
  const missing = await app.inject('/v1/search?queryType=sku&q=123&country=IL');
  assert.equal(missing.statusCode, 200);
  assert.deepEqual(missing.json(), []);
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
    async withSnapshot(fn) {
      snapshots++;
      return fn({
        async findBySku() {
          assert.fail('name search called the SKU reader');
        },
        async findNameCandidates(phrase, scope) {
          phrases.push(phrase);
          assert.deepEqual(scope, {
            country: 'ES',
            chainIds: ['carrefour-es'],
          });
          if (phrase !== 'oat milk') return [];
          return [
            { ...product('carrefour-es', '1', 'oat milk'), countryCode: 'ES' },
          ];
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
  assert.equal(response.json()[0]?.countryCode, 'ES');
});

test('scoped OpenAPI publishes required country and the supported-market error', async (t) => {
  const app = scopedApp(memory([]));
  t.after(() => app.close());
  const response = await app.inject('/openapi.json');
  assert.equal(response.statusCode, 200);
  const document = response.json();
  const single = document.paths['/v1/search'].get;
  assert.deepEqual(
    single.parameters.map((parameter: { name: string }) => parameter.name),
    ['queryType', 'q', 'country', 'alternativeQuery'],
  );
  assert.equal(single.parameters[2].required, true);
  assert.equal(
    document.components.schemas.Error.properties.error.properties
      .supportedCountries.type,
    'array',
  );
});

test('a scoped catalog failure returns 503 and leaves the supported market list intact', async (t) => {
  const app = scopedApp(memory([], true));
  t.after(() => app.close());
  const failure = await app.inject({
    method: 'GET',
    url: '/v1/search?country=ES&queryType=sku&q=00123',
  });
  assert.equal(failure.statusCode, 503);
  assert.deepEqual(failure.json().error, {
    code: 'UNAVAILABLE',
    message: 'Database unavailable',
  });
  const unsupported = await app.inject(
    '/v1/search?country=US&queryType=sku&q=00123',
  );
  assert.deepEqual(unsupported.json().error.supportedCountries, ['ES', 'IL']);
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
  const primary = Promise.withResolvers<void>();
  const keywords = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();

  const catalog = {
    async withSnapshot<T>(
      run: (reader: VectorCatalogReader) => Promise<T>,
    ): Promise<T> {
      try {
        return await run({
          async findBySku() {
            assert.fail('name search reached SKU lookup');
          },
          async findNameCandidates() {
            await keywords.promise;
            return [];
          },
          async findByDocumentIds() {
            assert.fail('failed retrieval reached hydration');
          },
        });
      } finally {
        released.resolve();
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
        async rerank() {
          assert.fail('semantic failure reached the reranker');
        },
      }),
    },
  });
  t.after(() => app.close());

  const response = await app.inject(
    '/v1/search?country=IL&queryType=name&q=oat%20milk&alternativeQuery=alt',
  );
  primary.resolve();
  keywords.resolve();
  await released.promise;
  assert.deepEqual(phrases, ['oat milk', 'alt']);
  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.json().error, {
    code: 'UNAVAILABLE',
    message: 'Search source unavailable',
  });
});
