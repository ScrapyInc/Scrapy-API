import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildApp } from '../../src/app.ts';
import type { AppConfig } from '../../src/config.ts';
import { createMarketRegistry } from '../../src/contracts/markets.ts';
import type { CatalogScope, CatalogStore, VectorCatalogReader } from '../../src/db/catalog.ts';
import { createRateLimiter } from '../../src/http/rate-limit.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport, type MemoryTransport } from '../../src/logger/transports/memory.ts';
import { matchesStoredCandidate } from '../../src/search/candidates.ts';
import { createHybridSearch } from '../../src/search/hybrid-search.ts';
import type { StoredProduct } from '../../src/search/rank.ts';
import { tokenize } from '../../src/search/score.ts';

const NOW = new Date('2026-10-31T12:00:00.000Z');

function config(): AppConfig {
  return {
    port: 3000,
    host: '0.0.0.0',
    logLevel: 'info',
    logEnv: 'test',
    appVersion: 'test',
    staleAfterHours: 48,
    databaseUrl: 'postgresql://app@127.0.0.1:5432/supermarket_api_test',
    serviceDatabaseUrl: 'postgresql://app@127.0.0.1:5432/supermarket_api_test_service',
    redisUrl: 'redis://localhost:6379',
    apiKeyPepper: 'test-pepper-32-characters-minimum-length',
    githubRepository: '',
    githubWorkflowId: '',
    githubRef: '',
    githubToken: '',
    dbQueryTimeoutMs: 15_000,
    requestTimeoutMs: 30_000,
    searchRateLimitPerMinute: 60,
    refreshRateLimitPerMinute: 5,
    dbConcurrency: 2,
  };
}

function product(chainId: string, itemCode: string, itemName: string): StoredProduct {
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
  return buildApp({ config: config(), logger, catalog: memory(rows, fail), searchConfig, now: () => NOW });
}

test('hybrid search shares a batch snapshot and reranks scoped keyword and vector candidates', async () => {
  const keyword = { ...product('shufersal', '0123', 'oat milk'), countryCode: 'IL' };
  const semantic = { ...product('shufersal', 'second', 'barista drink'), countryCode: 'IL' };
  let snapshot = false;
  let snapshotCount = 0;
  const store = {
    async withSnapshot<T>(fn: (reader: VectorCatalogReader) => Promise<T>): Promise<T> {
      snapshot = true;
      snapshotCount++;
      try {
        return await fn({
          async findBySku() { return [keyword]; },
          async findNameCandidates() { return [keyword]; },
          async findByDocumentIds(ids, scope) {
            assert.deepEqual(ids, ['42']);
            assert.equal(scope.country, 'IL');
            return [semantic];
          },
        });
      } finally {
        snapshot = false;
      }
    },
  };
  const logger = createLoggerFactory({ level: 'info', environment: 'test', version: 'test', transports: [] }).create();
  const remotePhrases: string[] = [];
  const app = buildApp({
    config: config(), logger, catalog: store,
    searchConfig: {
      ...searchConfig,
      hybridSearch: createHybridSearch({
        catalog: store, chainCap: 6, rerankCap: 60, resultLimit: 10, logger,
        async searchVectors(phrase, country) {
          assert.equal(snapshot, false);
          assert.equal(country, 'IL');
          remotePhrases.push(phrase);
          return [{ documentId: '42', similarity: 0.5 }];
        },
        async rerank(query, passages) {
          assert.equal(snapshot, false);
          assert.match(query, /Alternative wording: milk/);
          return passages.map((passage) => passage === 'barista drink' ? 3 : 1);
        },
      }),
    },
  });
  try {
    const batch = await app.inject({
      method: 'POST', url: '/v1/search/batch?country=il',
      payload: { queries: [
        { id: 'name', queryType: 'name', q: 'oat milk', alternativeQuery: 'milk' },
        { id: 'sku', queryType: 'sku', q: '0123' },
      ] },
    });
    assert.equal(batch.statusCode, 200);
    assert.equal(snapshotCount, 1);
    assert.deepEqual(remotePhrases, ['oat milk', 'milk']);
    assert.deepEqual(batch.json().results.map((entry: { id: string; items: StoredProduct[] }) =>
      [entry.id, entry.items.map(({ itemCode, score }) => [itemCode, score])]), [
      ['name', [['second', 3], ['0123', 1]]], ['sku', [['0123', 10000]]],
    ]);
    const single = await app.inject('/v1/search?country=IL&queryType=name&q=oat%20milk&alternativeQuery=milk');
    assert.equal(single.statusCode, 200);
    assert.deepEqual(single.json(), batch.json().results[0].items);
  } finally {
    await app.close();
  }
});

test('mixed and live-only markets use their enabled sources and exclude unverified offers', async (t) => {
  const logger = createLoggerFactory({ level: 'error', environment: 'test', version: 'test', transports: [] }).create();
  const carrefour = { ...product('carrefour-es', '00123', 'catalog oat milk'), countryCode: 'ES' };
  let snapshots = 0;
  const calls: string[] = [];
  const rerankInputSizes: number[] = [];
  const store = {
    async withSnapshot<T>(fn: (reader: VectorCatalogReader) => Promise<T>): Promise<T> {
      snapshots++;
      return fn({
        async findBySku() { return [carrefour]; },
        async findNameCandidates() { return [carrefour]; },
        async findByDocumentIds() { return []; },
      });
    },
  };
  const markets = createMarketRegistry([
    { country: 'ES', adapterId: 'catalog', kind: 'local', enabled: true, chainIds: ['carrefour-es'] },
    { country: 'ES', adapterId: 'fixture', kind: 'live', enabled: true },
    { country: 'ES', adapterId: 'disabled', kind: 'live', enabled: false },
    { country: 'US', adapterId: 'fixture', kind: 'live', enabled: true },
  ]);
  const hybridSearch = createHybridSearch({
    catalog: store, logger, chainCap: 6, rerankCap: 60, resultLimit: 2,
    async searchVectors(phrase, country) {
      calls.push(`vector:${country}:${phrase}`);
      return [];
    },
    async rerank(_, passages) {
      calls.push('rerank');
      rerankInputSizes.push(passages.length);
      const scores: Record<string, number> = { 'live oat milk': 4, 'catalog oat milk': 3, 'other oat milk': 2 };
      return passages.map((passage) => scores[passage] ?? 1);
    },
    liveAdapters: new Map([['fixture', {
      timeoutMs: 1000,
      async search(query, country) {
        calls.push(`live:${country}:${query.queryType}:${query.q}`);
        const offer = {
          chainId: country === 'ES' ? 'carrefour-es' : 'us-chain',
          retailerSku: '00123', rowId: 'remote-1',
          data: { itemName: 'live oat milk', itemPrice: '3.00', currency: country === 'ES' ? 'EUR' : 'USD' },
        };
        const offers = [
          { ...offer, countryCode: country },
          { ...offer, rowId: 'foreign', retailerSku: '00456', countryCode: 'IL' as const },
          { ...offer, rowId: 'unverified-country' },
        ];
        if (country === 'ES' && query.queryType === 'name') {
          offers.push(
            { ...offer, countryCode: country, rowId: 'remote-2', retailerSku: '00234', data: { ...offer.data, itemName: 'other oat milk' } },
            { ...offer, countryCode: country, rowId: 'remote-3', retailerSku: '00345', data: { ...offer.data, itemName: 'third oat milk' } },
          );
        }
        return offers;
      },
    }]]),
  });
  const app = buildApp({ config: config(), logger, catalog: store, searchConfig: { ...searchConfig, markets, hybridSearch } });
  t.after(() => app.close());

  const mixed = await app.inject({
    method: 'POST', url: '/v1/search/batch?country=es',
    payload: { queries: [{ id: 'recipe', queryType: 'name', q: 'oat milk', alternativeQuery: 'milk' }, ...skuBatch.queries] },
  });
  assert.equal(mixed.statusCode, 200);
  const { results } = mixed.json();
  assert.deepEqual(results.map(({ id }: { id: string }) => id), ['recipe', 'receipt-line']);
  assert.deepEqual(results[0].items[0], {
    chainId: 'carrefour-es', countryCode: 'ES', itemCode: '00123',
    itemName: 'live oat milk', itemPrice: '3.00', currency: 'EUR', score: 4,
  });
  assert.deepEqual(results[0].items.map(({ itemCode }: { itemCode: string }) => itemCode), ['00123', '00234']);
  assert.deepEqual(rerankInputSizes, [4]);
  assert.equal(results[1].items[0]?.score, 10000);
  assert.equal(results[1].items[0]?.itemName, 'catalog oat milk');
  assert.equal(snapshots, 1);
  assert.deepEqual(calls, [
    'vector:ES:oat milk', 'vector:ES:milk', 'live:ES:name:oat milk', 'live:ES:name:milk', 'rerank', 'live:ES:sku:00123',
  ]);

  calls.length = 0;
  const live = await app.inject('/v1/search?country=us&queryType=name&q=oat%20milk');
  assert.equal(live.statusCode, 200);
  assert.equal(live.json()[0]?.currency, 'USD');
  assert.equal(live.json().length, 1);
  const wrongSku = await app.inject('/v1/search?country=us&queryType=sku&q=123');
  assert.deepEqual(wrongSku.json(), []);
  assert.deepEqual(calls, ['live:US:name:oat milk', 'rerank', 'live:US:sku:123']);
  assert.equal(snapshots, 1);
});

test('a live source deadline returns 503 and keeps the market supported', async (t) => {
  const logger = createLoggerFactory({ level: 'error', environment: 'test', version: 'test', transports: [] }).create();
  const catalog = { async withSnapshot(): Promise<never> { assert.fail('live-only query opened a snapshot'); } };
  const markets = createMarketRegistry([{ country: 'US', adapterId: 'fixture', kind: 'live', enabled: true }]);
  let aborted = false;
  const hybridSearch = createHybridSearch({
    logger, catalog, chainCap: 6, rerankCap: 60, resultLimit: 10,
    async rerank() { assert.fail('failed source reached reranker'); },
    liveAdapters: new Map([['fixture', {
      timeoutMs: 5,
      async search(_query, _country, signal) {
        signal.addEventListener('abort', () => { aborted = true; });
        return new Promise<never>(() => {});
      },
    }]]),
  });
  const app = buildApp({ config: config(), logger, catalog, searchConfig: { ...searchConfig, markets, hybridSearch } });
  t.after(() => app.close());
  const failure = await app.inject('/v1/search?country=US&queryType=name&q=milk');
  assert.equal(failure.statusCode, 503);
  assert.equal(failure.json().error.message, 'Search source unavailable');
  assert.equal(aborted, true);
  const unsupported = await app.inject('/v1/search?country=ES&queryType=name&q=milk');
  assert.deepEqual(unsupported.json().error.supportedCountries, ['US']);
});

test('search validates input and returns an array when nothing matches', async () => {
  const app = appFor([product('shufersal', '1', 'לחם')]);
  const missing = await app.inject({ method: 'GET', url: '/v1/search?queryType=name&q=חלב' });
  assert.equal(missing.statusCode, 400);
  assert.deepEqual(missing.json().error.details, [{ path: 'country' }]);
  const noMatches = await app.inject('/v1/search?country=IL&queryType=name&q=חלב');
  assert.equal(noMatches.statusCode, 200);
  assert.deepEqual(noMatches.json(), []);

  const badLimit = await app.inject({ method: 'GET', url: '/v1/search?country=IL&queryType=name&q=חלב&limitPerChain=11' });
  assert.equal(badLimit.statusCode, 400);
  assert.deepEqual(badLimit.json().error.details, [{ path: 'limitPerChain' }]);

  const inferred = await app.inject({ method: 'GET', url: '/v1/search?country=IL&q=7290000000000' });
  assert.equal(inferred.statusCode, 400);
  await app.close();
});

test('single search returns flat scored rows with camelCase columns', async () => {
  const app = appFor([product('shufersal', '0123', 'חלב')]);
  const response = await app.inject({ method: 'GET', url: '/v1/search?country=IL&queryType=sku&q=0123' });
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
  for (const forbidden of ['runId', 'updatedAt', 'nameTokens', 'normalizedName', 'ItemCode', 'ItemPrice', 'isStale', 'price', 'currency']) {
    assert.equal(item !== undefined && forbidden in item, false);
  }
  await app.close();
});

test('batch preserves order, rejects duplicate ids, and fails closed on a database error', async () => {
  const app = appFor([product('shufersal', '7290000000000', 'חלב')]);
  const response = await app.inject({
    method: 'POST',
    url: '/v1/search/batch?country=IL',
    payload: {
      queries: [
        { id: 'ingredient-1', queryType: 'name', q: 'אין מוצר' },
        { id: 'ingredient-2', queryType: 'sku', q: '7290000000000' },
      ],
    },
  });
  assert.equal(response.statusCode, 200);
  const body = response.json<{ results: Array<{ id: string; items: Array<Record<string, unknown>> }> }>();
  assert.deepEqual(body.results.map((row) => row.id), ['ingredient-1', 'ingredient-2']);
  assert.deepEqual(body.results[0]?.items, []);
  assert.equal(body.results[1]?.items.length, 1);
  assert.equal(body.results[1]?.items[0]?.score, 10000);
  assert.equal(body.results[1]?.items[0]?.itemCode, '7290000000000');
  assert.equal(body.results[1]?.items[0] !== undefined && 'runId' in body.results[1].items[0], false);

  const duplicate = await app.inject({
    method: 'POST',
    url: '/v1/search/batch?country=IL',
    payload: {
      queries: [
        { id: 'same', queryType: 'name', q: 'חלב' },
        { id: 'same', queryType: 'sku', q: '1' },
      ],
    },
  });
  assert.equal(duplicate.statusCode, 400);

  const broken = appFor([], true);
  const failure = await broken.inject({ method: 'GET', url: '/v1/search?country=IL&queryType=sku&q=1' });
  assert.equal(failure.statusCode, 503);
  assert.deepEqual(failure.json<{ error: { message: string } }>().error, {
    code: 'UNAVAILABLE',
    message: 'Database unavailable',
  });
  await app.close();
  await broken.close();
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
    rateLimit: createRateLimiter({ searchPerMinute: 1, refreshPerMinute: 1, now: () => clock }),
  });
  const first = await app.inject({ method: 'GET', url: '/v1/search?country=IL&queryType=name&q=חלב' });
  const second = await app.inject({ method: 'GET', url: '/v1/search?country=IL&queryType=name&q=חלב' });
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
    config: config(), logger, catalog: memory([product('shufersal', '1', 'חלב')]), searchConfig, now: () => NOW,
  });
  const response = await app.inject({ method: 'GET', url: '/v1/search?country=IL&queryType=name&q=חלב' });
  assert.equal(response.statusCode, 200);
  const search = transport.records.find((record) => record.message === 'search');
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
    { country: 'IL', adapterId: 'catalog', kind: 'local', enabled: true, chainIds: ['carrefour'] },
    { country: 'ES', adapterId: 'catalog', kind: 'local', enabled: true, chainIds: ['carrefour-es'] },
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
  return buildApp({ config: config(), logger, catalog, searchConfig, now: () => NOW });
}

const skuBatch = { queries: [{ id: 'receipt-line', queryType: 'sku', q: '00123' }] };

test('scoped search rejects invalid markets and variants before opening a snapshot', async (t) => {
  let snapshots = 0;
  const app = scopedApp({
    async withSnapshot(fn) {
      snapshots++;
      return memory([]).withSnapshot(fn);
    },
  });
  t.after(() => app.close());

  for (const suffix of ['', '&country=', '&country=ESP', '&country=I%C4%B1', '&country=IL&country=IL']) {
    const single = await app.inject('/v1/search?queryType=sku&q=00123' + suffix);
    const batch = await app.inject({
      method: 'POST',
      url: '/v1/search/batch' + suffix.replace(/^&/, '?'),
      payload: skuBatch,
    });
    for (const response of [single, batch]) {
      assert.equal(response.statusCode, 400);
      assert.deepEqual(response.json().error.details, [{ path: 'country' }]);
    }
  }

  for (const response of [
    await app.inject('/v1/search?queryType=sku&q=00123&country=us'),
    await app.inject({ method: 'POST', url: '/v1/search/batch?country=US', payload: skuBatch }),
  ]) {
    assert.equal(response.statusCode, 400);
    assert.deepEqual(response.json().error, {
      code: 'UNSUPPORTED_COUNTRY',
      message: 'Country is not supported',
      supportedCountries: ['ES', 'IL'],
    });
    assert.equal(response.headers['x-request-id'], response.json().requestId);
  }

  const override = await app.inject({
    method: 'POST',
    url: '/v1/search/batch?country=IL',
    payload: { queries: [{ ...skuBatch.queries[0], country: 'ES' }] },
  });
  assert.equal(override.statusCode, 400);
  assert.deepEqual(override.json().error.details, [{ path: 'queries.0.country' }]);

  for (const [url, path] of [
    ['/v1/search?country=IL&queryType=sku&q=00123&alternativeQuery=123', 'alternativeQuery'],
    ['/v1/search?country=IL&queryType=name&q=oat&alternativeQuery=', 'alternativeQuery'],
    ['/v1/search?country=IL&queryType=sku&q=00123&limitPerChain=1', 'limitPerChain'],
  ] as const) {
    const response = await app.inject(url);
    assert.equal(response.statusCode, 400);
    assert.deepEqual(response.json().error.details, [{ path }]);
  }
  assert.equal(snapshots, 0);
});

test('single and batch send canonical country and exact SKU to the same scoped reader', async (t) => {
  const calls: Array<[string, CatalogScope]> = [];
  const app = scopedApp({
    async withSnapshot(fn) {
      return fn({
        async findBySku(code, scope) {
          calls.push([code, scope]);
          if (code !== '00123') return [];
          return [{ ...product('carrefour', code, 'Oat milk'), countryCode: 'IL' }];
        },
        async findNameCandidates() {
          assert.fail('SKU search called the name reader');
        },
      });
    },
  });
  t.after(() => app.close());

  for (const country of ['IL', 'il', 'Il', 'iL']) {
    const single = await app.inject(`/v1/search?queryType=sku&q=00123&country=${country}`);
    const batch = await app.inject({
      method: 'POST',
      url: `/v1/search/batch?country=${country}`,
      payload: { queries: [...skuBatch.queries, { id: 'no-match', queryType: 'sku', q: '123' }] },
    });
    assert.equal(single.statusCode, 200);
    assert.equal(batch.statusCode, 200);
    assert.equal(single.json()[0]?.countryCode, 'IL');
    assert.equal(single.json()[0]?.itemCode, '00123');
    assert.deepEqual(batch.json().results, [
      { id: 'receipt-line', items: single.json() },
      { id: 'no-match', items: [] },
    ]);
  }
  for (const [code, scope] of calls) {
    assert.ok(code === '00123' || code === '123');
    assert.deepEqual(scope, { country: 'IL', chainIds: ['carrefour'] });
  }
  assert.equal(calls.length, 12);
});

test('scoped name search keeps primary and alternative phrases in one batch snapshot', async (t) => {
  let snapshots = 0;
  const phrases: string[] = [];
  const app = scopedApp({
    async withSnapshot(fn) {
      snapshots++;
      return fn({
        async findBySku() { assert.fail('name search called the SKU reader'); },
        async findNameCandidates(phrase, scope) {
          phrases.push(phrase);
          assert.deepEqual(scope, { country: 'ES', chainIds: ['carrefour-es'] });
          if (phrase !== 'oat milk') return [];
          return [{ ...product('carrefour-es', '1', 'oat milk'), countryCode: 'ES' }];
        },
      });
    },
  });
  t.after(() => app.close());
  const response = await app.inject({
    method: 'POST',
    url: '/v1/search/batch?country=ES',
    payload: {
      queries: [
        { id: 'receipt', queryType: 'name', q: 'OTLY BRST 1L', alternativeQuery: 'oat milk' },
        { id: 'recipe', queryType: 'name', q: 'unsweetened oat milk', alternativeQuery: 'unsweetened oat milk' },
      ],
    },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(snapshots, 1);
  assert.deepEqual(phrases, ['OTLY BRST 1L', 'oat milk', 'unsweetened oat milk']);
  assert.equal(response.json().results[0]?.items[0]?.countryCode, 'ES');
});

test('scoped OpenAPI publishes required country and the supported-market error', async (t) => {
  const app = scopedApp(memory([]));
  t.after(() => app.close());
  const response = await app.inject('/openapi.json');
  assert.equal(response.statusCode, 200);
  const document = response.json();
  const single = document.paths['/v1/search'].get;
  const batch = document.paths['/v1/search/batch'].post;
  assert.deepEqual(single.parameters.map((parameter: { name: string }) => parameter.name), [
    'queryType', 'q', 'country', 'alternativeQuery',
  ]);
  assert.equal(single.parameters[2].required, true);
  assert.deepEqual(batch.parameters, [single.parameters[2]]);
  const batchSchema = batch.requestBody.content['application/json'].schema;
  assert.equal(batchSchema.properties.queries.items.properties.alternativeQuery.type, 'string');
  assert.equal(document.components.schemas.Error.properties.error.properties.supportedCountries.type, 'array');
});

test('a scoped catalog failure returns 503 and leaves the supported market list intact', async (t) => {
  const app = scopedApp(memory([], true));
  t.after(() => app.close());
  const failure = await app.inject({ method: 'POST', url: '/v1/search/batch?country=ES', payload: skuBatch });
  assert.equal(failure.statusCode, 503);
  const unsupported = await app.inject('/v1/search?country=US&queryType=sku&q=00123');
  assert.deepEqual(unsupported.json().error.supportedCountries, ['ES', 'IL']);
});
