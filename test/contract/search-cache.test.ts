import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';

import { buildApp } from '../../src/app.ts';
import type { CatalogStore } from '../../src/db/catalog.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { matchesStoredCandidate } from '../../src/search/candidates.ts';
import type { StoredProduct } from '../../src/search/rank.ts';
import { tokenize } from '../../src/search/score.ts';
import { createTestConfig } from '../fixtures/config.ts';
import { testSearchConfig } from '../fixtures/search-config.ts';
import { readJson } from '../helpers/assert.ts';
import { createStubRedis } from '../helpers/store-stubs.ts';

const SearchRowsSchema = z.array(
  z.object({
    itemCode: z.string(),
    score: z.number(),
  }),
);

function product(itemName: string, itemCode: string): StoredProduct {
  return {
    chainId: 'carrefour',
    itemCode,
    itemName,
    manufactureName: null,
    nameTokens: tokenize(itemName),
    itemPrice: '4.5000',
  };
}

function countingCatalog(rows: StoredProduct[]): CatalogStore & {
  snapshots: number;
} {
  const catalog: CatalogStore & { snapshots: number } = {
    snapshots: 0,
    withSnapshot(fn) {
      catalog.snapshots++;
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
  return catalog;
}

function memoryCacheRedis() {
  const store = new Map<string, string>();
  const gets: string[] = [];
  const sets: string[] = [];
  return {
    store,
    gets,
    sets,
    redis: createStubRedis({
      get(key) {
        gets.push(key);
        return Promise.resolve(store.get(key) ?? null);
      },
      set(key, value) {
        sets.push(key);
        if (!store.has(key)) store.set(key, value);
        return Promise.resolve('OK');
      },
    }),
  };
}

function appFor(options: {
  catalog: CatalogStore;
  cacheSearch?: boolean;
  redis?: ReturnType<typeof createStubRedis>;
}) {
  const logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();
  return buildApp({
    config: createTestConfig({
      cacheSearch: options.cacheSearch ?? true,
    }),
    logger,
    catalog: options.catalog,
    searchConfig: testSearchConfig,
    ...(options.redis ? { redis: options.redis } : {}),
  });
}

test('repeat authenticated searches share a cached result and skip retrieval', async () => {
  const catalog = countingCatalog([product('oat milk', '1')]);
  const cache = memoryCacheRedis();
  const app = appFor({ catalog, redis: cache.redis });
  try {
    const first = await app.inject(
      '/v1/search?country=IL&queryType=name&q=Oat%20Milk',
    );
    const second = await app.inject(
      '/v1/search?country=il&queryType=name&q=oat%20milk',
    );
    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);
    assert.deepEqual(
      readJson(second, SearchRowsSchema),
      readJson(first, SearchRowsSchema),
    );
    assert.equal(catalog.snapshots, 1);
    assert.equal(cache.gets.length, 2);
    assert.equal(cache.sets.length, 1);
  } finally {
    await app.close();
  }
});

test('CACHE_SEARCH false skips Redis and runs live search every time', async () => {
  const catalog = countingCatalog([product('oat milk', '1')]);
  const cache = memoryCacheRedis();
  const app = appFor({
    catalog,
    cacheSearch: false,
    redis: cache.redis,
  });
  try {
    const first = await app.inject(
      '/v1/search?country=IL&queryType=name&q=oat%20milk',
    );
    const second = await app.inject(
      '/v1/search?country=IL&queryType=name&q=oat%20milk',
    );
    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);
    assert.equal(catalog.snapshots, 2);
    assert.deepEqual(cache.gets, []);
    assert.deepEqual(cache.sets, []);
  } finally {
    await app.close();
  }
});

test('invalid search requests cannot read a cached result', async () => {
  const catalog = countingCatalog([product('oat milk', '1')]);
  const cache = memoryCacheRedis();
  const app = appFor({ catalog, redis: cache.redis });
  try {
    const warm = await app.inject(
      '/v1/search?country=IL&queryType=name&q=oat%20milk',
    );
    assert.equal(warm.statusCode, 200);
    const invalid = await app.inject('/v1/search?country=IL&queryType=name');
    assert.equal(invalid.statusCode, 400);
    assert.equal(cache.gets.length, 1);
  } finally {
    await app.close();
  }
});

test('rerank fallback results are returned without seeding the cache', async () => {
  const catalog = countingCatalog([product('oat milk', '1')]);
  const cache = memoryCacheRedis();
  const logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();
  const app = buildApp({
    config: createTestConfig({ cacheSearch: true }),
    logger,
    catalog,
    searchConfig: {
      ...testSearchConfig,
      hybridSearch: () =>
        Promise.resolve({
          items: [{ score: 4000, itemCode: '1' }],
          candidatesScored: 1,
          rerankFallback: true,
        }),
    },
    redis: cache.redis,
  });
  try {
    const first = await app.inject(
      '/v1/search?country=IL&queryType=name&q=oat%20milk',
    );
    const second = await app.inject(
      '/v1/search?country=IL&queryType=name&q=oat%20milk',
    );
    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);
    assert.equal(cache.sets.length, 0);
    assert.equal(cache.gets.length, 2);
  } finally {
    await app.close();
  }
});

test('Redis read failures fall through to live search', async () => {
  const catalog = countingCatalog([product('oat milk', '1')]);
  const redis = createStubRedis({
    get: () => Promise.reject(new Error('redis down')),
    set: () => Promise.reject(new Error('redis down')),
  });
  const app = appFor({ catalog, redis });
  try {
    const response = await app.inject(
      '/v1/search?country=IL&queryType=name&q=oat%20milk',
    );
    assert.equal(response.statusCode, 200);
    assert.equal(readJson(response, SearchRowsSchema).length, 1);
    assert.equal(catalog.snapshots, 1);
  } finally {
    await app.close();
  }
});
