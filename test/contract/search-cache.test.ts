import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';

import { buildApp } from '../../src/app.ts';
import { generateApiKey } from '../../src/auth/api-keys.ts';
import type { CatalogStore } from '../../src/db/catalog.ts';
import type {
  ApiKey,
  ResolvedApiKeyContext,
  Tier,
  User,
} from '../../src/db/service/types.ts';
import { createRateLimiter } from '../../src/http/rate-limit.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { matchesStoredCandidate } from '../../src/search/candidates.ts';
import type { HybridSearch } from '../../src/search/hybrid-search.ts';
import type { StoredProduct } from '../../src/search/rank.ts';
import { tokenize } from '../../src/search/score.ts';
import type { SearchTraceRecord } from '../../src/search/trace-types.ts';
import { createTestConfig } from '../fixtures/config.ts';
import { testSearchConfig } from '../fixtures/search-config.ts';
import { readError, readJson } from '../helpers/assert.ts';
import {
  createStubRedis,
  createStubServiceStore,
  createStubSqlPool,
} from '../helpers/store-stubs.ts';

process.env.API_KEY_PEPPER ??= 'test-pepper-32-characters-minimum-length';

const NOW = new Date('2026-12-15T12:00:42.000Z');
const SearchRowsSchema = z.array(
  z.object({
    itemCode: z.string(),
    score: z.number(),
  }),
);
const FREE_TIER: Tier = {
  id: 'free',
  name: 'Free',
  dailySearchCap: 5,
  monthlySearchCap: null,
  creditPerSearch: 3,
  monthlyPriceCents: 0,
  createdAt: NOW,
};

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

interface TestCaller {
  userId: string;
  credential: ReturnType<typeof generateApiKey>;
}

function caller(userId: string): TestCaller {
  return { userId, credential: generateApiKey('test') };
}

function resolvedCaller(entry: TestCaller): ResolvedApiKeyContext {
  const user: User = {
    id: entry.userId,
    email: `${entry.userId}@example.com`,
    tierId: 'free',
    passwordHash: null,
    securityVersion: 0,
    googleLinkRevision: 0,
    fullName: null,
    avatarUrl: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const apiKey: ApiKey = {
    id: `${entry.userId}-key`,
    userId: entry.userId,
    keyId: entry.credential.keyId,
    keyType: entry.credential.keyType,
    keyLast4: entry.credential.keyLast4,
    keyHash: entry.credential.keyHash,
    isActive: true,
    revokedAt: null,
    expiresAt: null,
    createdAt: NOW,
    label: null,
    description: null,
    allowedIps: null,
    allowedOrigins: null,
    restrictionMode: 'none',
    lastUsedAt: NOW,
  };
  return {
    apiKey,
    user,
    tier: FREE_TIER,
    creditBalance: 50,
  };
}

function authenticatedApp(options: {
  catalog: CatalogStore;
  callers: TestCaller[];
  cache: ReturnType<typeof memoryCacheRedis>;
  searchRateLimitPerMinute?: number;
  traces?: SearchTraceRecord[];
  hybridSearch?: HybridSearch;
}) {
  const transport = createMemoryTransport();
  const logger = createLoggerFactory({
    level: 'info',
    environment: 'test',
    version: 'test',
    transports: [transport],
  }).create();
  const daily = new Map<string, number>();
  const redis = createStubRedis({
    get: (key) => options.cache.redis.get(key),
    set: (key, value, expiryMode, ttlSeconds, setMode) =>
      options.cache.redis.set(key, value, expiryMode, ttlSeconds, setMode),
    pipeline() {
      const commands: Array<{
        cmd: 'incr' | 'expire' | 'decr' | 'get';
        key: string;
      }> = [];
      const pipeline = {
        incr(key: string) {
          commands.push({ cmd: 'incr', key });
          return pipeline;
        },
        decr(key: string) {
          commands.push({ cmd: 'decr', key });
          return pipeline;
        },
        get(key: string) {
          commands.push({ cmd: 'get', key });
          return pipeline;
        },
        expire(key: string) {
          commands.push({ cmd: 'expire', key });
          return pipeline;
        },
        exec() {
          const results: Array<[null, number]> = [];
          for (const command of commands) {
            if (command.cmd === 'incr') {
              const next = (daily.get(command.key) ?? 0) + 1;
              daily.set(command.key, next);
              results.push([null, next]);
            } else if (command.cmd === 'decr') {
              const next = Math.max(0, (daily.get(command.key) ?? 0) - 1);
              daily.set(command.key, next);
              results.push([null, next]);
            } else if (command.cmd === 'get') {
              results.push([null, daily.get(command.key) ?? 0]);
            } else {
              results.push([null, 1]);
            }
          }
          commands.length = 0;
          return Promise.resolve(results);
        },
      };
      return pipeline;
    },
  });
  const callersByKeyId = new Map(
    options.callers.map((entry) => [entry.credential.keyId, entry]),
  );
  const servicePool = createStubSqlPool();
  const app = buildApp({
    config: createTestConfig({
      cacheSearch: true,
      searchRateLimitPerMinute: options.searchRateLimitPerMinute ?? 60,
    }),
    logger,
    catalog: options.catalog,
    searchConfig: {
      ...testSearchConfig,
      ...(options.hybridSearch ? { hybridSearch: options.hybridSearch } : {}),
      ...(options.traces
        ? {
            traceSink: {
              record(record) {
                options.traces?.push(record);
              },
              drain() {
                return Promise.resolve();
              },
            },
          }
        : {}),
    },
    redis,
    servicePool,
    serviceStore: createStubServiceStore({
      resolveApiKeyContext(keyId) {
        const entry = callersByKeyId.get(keyId);
        if (!entry) return Promise.resolve(null);
        return Promise.resolve(resolvedCaller(entry));
      },
      touchApiKeyLastUsed() {
        return Promise.resolve();
      },
    }),
    metering: { servicePool, redis, logger, now: () => NOW },
    now: () => NOW,
    rateLimit: createRateLimiter({
      searchPerMinute: options.searchRateLimitPerMinute ?? 60,
      refreshPerMinute: 5,
      now: () => NOW.getTime(),
    }),
  });
  return { app, records: transport.records, daily };
}

function authorized(entry: TestCaller) {
  return { authorization: `Bearer ${entry.credential.plaintext}` };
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

test('a second authenticated caller shares the cached result and is still metered', async () => {
  const firstCaller = caller('caller-a');
  const secondCaller = caller('caller-b');
  const catalog = countingCatalog([
    product('oat milk', '1'),
    product('oat milk extra', '2'),
  ]);
  const cache = memoryCacheRedis();
  const { app } = authenticatedApp({
    catalog,
    callers: [firstCaller, secondCaller],
    cache,
  });
  try {
    const first = await app.inject({
      url: '/v1/search?country=IL&queryType=name&q=Oat%20Milk',
      headers: authorized(firstCaller),
    });
    const second = await app.inject({
      url: '/v1/search?country=il&queryType=name&q=oat%20milk',
      headers: authorized(secondCaller),
    });
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(second.statusCode, 200, second.body);
    assert.deepEqual(
      readJson(second, SearchRowsSchema),
      readJson(first, SearchRowsSchema),
    );
    assert.equal(catalog.snapshots, 1);
    assert.equal(first.headers['x-credits-remaining'], '50');
    assert.equal(second.headers['x-credits-remaining'], '50');
    assert.equal(first.headers['x-tier-cap-remaining'], '4');
    assert.equal(second.headers['x-tier-cap-remaining'], '4');
  } finally {
    await app.close();
  }
});

test('unauthorized and rate-limited requests cannot receive a cached result', async () => {
  const firstCaller = caller('caller-a');
  const catalog = countingCatalog([product('oat milk', '1')]);
  const cache = memoryCacheRedis();
  const { app } = authenticatedApp({
    catalog,
    callers: [firstCaller],
    cache,
    searchRateLimitPerMinute: 1,
  });
  try {
    const warm = await app.inject({
      url: '/v1/search?country=IL&queryType=name&q=oat%20milk',
      headers: authorized(firstCaller),
    });
    assert.equal(warm.statusCode, 200, warm.body);
    const unauthorized = await app.inject(
      '/v1/search?country=IL&queryType=name&q=oat%20milk',
    );
    assert.equal(unauthorized.statusCode, 401);
    assert.equal(readError(unauthorized).error.code, 'UNAUTHORIZED');
    const limited = await app.inject({
      url: '/v1/search?country=IL&queryType=name&q=oat%20milk',
      headers: authorized(firstCaller),
    });
    assert.equal(limited.statusCode, 429);
    assert.equal(readError(limited).error.code, 'RATE_LIMITED');
    assert.equal(cache.gets.length, 1);
    assert.equal(catalog.snapshots, 1);
  } finally {
    await app.close();
  }
});

test('cache misses search with normalized name inputs', async () => {
  const queries: string[] = [];
  const catalog = countingCatalog([product('oat milk', '1')]);
  const cache = memoryCacheRedis();
  const app = buildApp({
    config: createTestConfig({ cacheSearch: true }),
    logger: createLoggerFactory({
      level: 'error',
      environment: 'test',
      version: 'test',
      transports: [createMemoryTransport()],
    }).create(),
    catalog,
    searchConfig: {
      ...testSearchConfig,
      hybridSearch: (parsed) => {
        queries.push(parsed.q);
        if (parsed.alternativeQuery !== undefined) {
          queries.push(parsed.alternativeQuery);
        }
        return Promise.resolve({
          items: [{ score: 9000, itemCode: '1' }],
          candidatesScored: 1,
        });
      },
    },
    redis: cache.redis,
  });
  try {
    const response = await app.inject(
      '/v1/search?country=IL&queryType=name&q=Oat%20Milk&alternativeQuery=Oat%20Drink',
    );
    assert.equal(response.statusCode, 200);
    assert.deepEqual(queries, ['oat milk', 'oat drink']);
  } finally {
    await app.close();
  }
});

test('CACHE_SEARCH false keeps original name-query casing on live search', async () => {
  const queries: string[] = [];
  const catalog = countingCatalog([product('oat milk', '1')]);
  const cache = memoryCacheRedis();
  const app = buildApp({
    config: createTestConfig({ cacheSearch: false }),
    logger: createLoggerFactory({
      level: 'error',
      environment: 'test',
      version: 'test',
      transports: [createMemoryTransport()],
    }).create(),
    catalog,
    searchConfig: {
      ...testSearchConfig,
      hybridSearch: (parsed) => {
        queries.push(parsed.q);
        return Promise.resolve({
          items: [{ score: 9000, itemCode: '1' }],
          candidatesScored: 1,
        });
      },
    },
    redis: cache.redis,
  });
  try {
    const response = await app.inject(
      '/v1/search?country=IL&queryType=name&q=Oat%20Milk',
    );
    assert.equal(response.statusCode, 200);
    assert.deepEqual(queries, ['Oat Milk']);
    assert.deepEqual(cache.gets, []);
  } finally {
    await app.close();
  }
});

test('malformed cache values, timeouts, and write errors fall through to live search', async () => {
  const catalog = countingCatalog([product('oat milk', '1')]);
  const cache = memoryCacheRedis();
  cache.store.set(
    'scrapy:search:v1:4dedbdb2a4fe2e9017a44b8ff832a1322b886355a5edae3e9a19f928cd2b8fe7',
    '{',
  );
  const malformedApp = appFor({ catalog, redis: cache.redis });
  try {
    const malformed = await malformedApp.inject(
      '/v1/search?country=IL&queryType=name&q=Oat%20Milk&alternativeQuery=Oat%20Drink',
    );
    assert.equal(malformed.statusCode, 200);
    assert.equal(catalog.snapshots, 1);
  } finally {
    await malformedApp.close();
  }

  const timeoutCatalog = countingCatalog([product('oat milk', '1')]);
  const timeoutApp = appFor({
    catalog: timeoutCatalog,
    redis: createStubRedis({
      get: () => new Promise(() => undefined),
      set: () => new Promise(() => undefined),
    }),
  });
  try {
    const timedOut = await timeoutApp.inject(
      '/v1/search?country=IL&queryType=name&q=oat%20milk',
    );
    assert.equal(timedOut.statusCode, 200);
    assert.equal(timeoutCatalog.snapshots, 1);
  } finally {
    await timeoutApp.close();
  }

  const writeCatalog = countingCatalog([product('oat milk', '1')]);
  const writeCache = memoryCacheRedis();
  const writeApp = appFor({
    catalog: writeCatalog,
    redis: createStubRedis({
      get: (key) => writeCache.redis.get(key),
      set: () => Promise.reject(new Error('write failed')),
    }),
  });
  try {
    const first = await writeApp.inject(
      '/v1/search?country=IL&queryType=name&q=oat%20milk',
    );
    const second = await writeApp.inject(
      '/v1/search?country=IL&queryType=name&q=oat%20milk',
    );
    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);
    assert.equal(writeCatalog.snapshots, 2);
  } finally {
    await writeApp.close();
  }
});

test('empty arrays can be cached and search errors never seed the cache', async () => {
  const emptyCatalog = countingCatalog([]);
  const emptyCache = memoryCacheRedis();
  const emptyApp = appFor({ catalog: emptyCatalog, redis: emptyCache.redis });
  try {
    const first = await emptyApp.inject(
      '/v1/search?country=IL&queryType=name&q=missing%20item',
    );
    const second = await emptyApp.inject(
      '/v1/search?country=IL&queryType=name&q=missing%20item',
    );
    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);
    assert.deepEqual(readJson(first, SearchRowsSchema), []);
    assert.deepEqual(readJson(second, SearchRowsSchema), []);
    assert.equal(emptyCatalog.snapshots, 1);
    assert.equal(emptyCache.sets.length, 1);
  } finally {
    await emptyApp.close();
  }

  const errorCatalog: CatalogStore & { snapshots: number } = {
    snapshots: 0,
    withSnapshot() {
      errorCatalog.snapshots++;
      return Promise.reject(new Error('catalog offline'));
    },
  };
  const errorCache = memoryCacheRedis();
  const errorApp = appFor({ catalog: errorCatalog, redis: errorCache.redis });
  try {
    const first = await errorApp.inject(
      '/v1/search?country=IL&queryType=name&q=oat%20milk',
    );
    const second = await errorApp.inject(
      '/v1/search?country=IL&queryType=name&q=oat%20milk',
    );
    assert.equal(first.statusCode, 503);
    assert.equal(second.statusCode, 503);
    assert.equal(errorCache.sets.length, 0);
    assert.equal(errorCatalog.snapshots, 2);
  } finally {
    await errorApp.close();
  }
});

test('cache hits record result count and outcome without synthetic search traces', async () => {
  const catalog = countingCatalog([product('oat milk', '1')]);
  const cache = memoryCacheRedis();
  const traces: SearchTraceRecord[] = [];
  const firstCaller = caller('caller-a');
  const { app, records } = authenticatedApp({
    catalog,
    callers: [firstCaller],
    cache,
    traces,
  });
  try {
    const miss = await app.inject({
      url: '/v1/search?country=IL&queryType=name&q=oat%20milk',
      headers: authorized(firstCaller),
    });
    const hit = await app.inject({
      url: '/v1/search?country=IL&queryType=name&q=oat%20milk',
      headers: authorized(firstCaller),
    });
    assert.equal(miss.statusCode, 200, miss.body);
    assert.equal(hit.statusCode, 200, hit.body);
    assert.equal(traces.length, 1);
    const missLog = records.find(
      (record) =>
        record.message === 'request' &&
        record.meta.requestId === miss.headers['x-request-id'],
    );
    const hitLog = records.find(
      (record) =>
        record.message === 'request' &&
        record.meta.requestId === hit.headers['x-request-id'],
    );
    assert.ok(missLog);
    assert.ok(hitLog);
    assert.equal(missLog.meta.cacheOutcome, 'miss');
    assert.equal(hitLog.meta.cacheOutcome, 'hit');
    assert.equal(hitLog.meta.resultCount, 1);
    assert.equal(
      records.filter((record) => record.message === 'search').length,
      1,
    );
  } finally {
    await app.close();
  }
});
