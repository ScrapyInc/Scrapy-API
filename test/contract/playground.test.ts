import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { buildApp } from '../../src/app.ts';
import { generateApiKey } from '../../src/auth/api-keys.ts';
import { sessionCookieName } from '../../src/auth/session-http.ts';
import type { PlaygroundConfig } from '../../src/config.ts';
import type {
  CatalogSnapshotStore,
  CatalogStore,
} from '../../src/db/catalog.ts';
import type { SqlPool } from '../../src/db/rows.ts';
import { PgServiceStore } from '../../src/db/service/store.ts';
import { HttpError } from '../../src/http/errors.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import type { TurnstileVerifier } from '../../src/playground/turnstile.ts';
import {
  createHybridSearch,
  type HybridSearch,
} from '../../src/search/hybrid-search.ts';
import type { StoredProduct } from '../../src/search/rank.ts';
import {
  createTestConfig,
  createTestPlaygroundConfig,
} from '../fixtures/config.ts';
import { testSearchConfig } from '../fixtures/search-config.ts';
import { JsonValueSchema, readError, readJson } from '../helpers/assert.ts';
import {
  createStubRedis,
  createStubSqlPool,
  type TestAppRedis,
} from '../helpers/store-stubs.ts';

const ErrorWithRequestIdSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    supportedCountries: z.array(z.string()).optional(),
  }),
  requestId: z.string(),
});
const SearchResultsSchema = z.array(
  z.object({
    itemCode: z.string(),
    score: z.number(),
  }),
);
const JsonArraySchema = z.array(JsonValueSchema);

function headerText(value: string | string[] | number | undefined): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.join(', ');
  return '';
}

const NOW = new Date('2026-12-15T12:00:42.000Z');
const RESET = '2026-12-16T00:00:00.000Z';
const IP = '203.0.113.9';
const TOKEN = 'playground-challenge-fixture';
const SKU_QUERY = 'country=il&queryType=sku&q=00123';
const PLAYGROUND = '/v1/playground/search';
const PRODUCT: StoredProduct = {
  chainId: 'carrefour',
  countryCode: 'IL',
  itemCode: '00123',
  itemName: 'Oat milk',
  manufactureName: null,
  nameTokens: ['oat', 'milk'],
  itemPrice: '5.0000',
  sampleCount: 1,
  subchainId: null,
  storeId: null,
  runId: 'internal-run',
  updatedAt: NOW.toISOString(),
};

interface HarnessOptions {
  logEnv?: string;
  playground?: Partial<PlaygroundConfig>;
  withoutCatalog?: boolean;
  withoutRedis?: boolean;
  evalRedis?: (keys: number, args: string[]) => unknown;
  verify?: TurnstileVerifier['verify'];
  searchError?: Error;
  hybridSearch?: HybridSearch;
  servicePool?: SqlPool;
  meteringPipeline?: TestAppRedis['pipeline'];
  customerLimit?: number;
}

function harness(t: TestContext, options: HarnessOptions = {}) {
  const events: string[] = [];
  const transport = createMemoryTransport();
  const logger = createLoggerFactory({
    level: 'info',
    environment: 'test',
    version: 'test',
    transports: [transport],
  }).create();
  const config = createTestConfig({
    logEnv: options.logEnv ?? 'test',
    searchRateLimitPerMinute: options.customerLimit ?? 60,
    playground: createTestPlaygroundConfig({
      enabled: true,
      turnstileSecretKey: 'fixture-secret',
      ...options.playground,
    }),
  });
  const verify = t.mock.fn<TurnstileVerifier['verify']>(
    options.verify ?? (() => Promise.resolve({ status: 'verified' })),
  );
  let cacheCalls = 0;
  const redis = createStubRedis({
    eval(_script, keys, ...args) {
      events.push(keys === 4 ? 'reserve' : 'refund');
      return Promise.resolve(
        options.evalRedis ? options.evalRedis(keys, [...args]) : [0, 1],
      );
    },
    get() {
      cacheCalls++;
      return Promise.resolve(null);
    },
    set() {
      cacheCalls++;
      return Promise.resolve('OK');
    },
    ...(options.meteringPipeline ? { pipeline: options.meteringPipeline } : {}),
  });
  const catalog: CatalogStore = {
    withSnapshot(run) {
      events.push('search');
      if (options.searchError) return Promise.reject(options.searchError);
      return run({
        findBySku: (q) =>
          Promise.resolve(q === PRODUCT.itemCode ? [PRODUCT] : []),
        findNameCandidates: (q) =>
          Promise.resolve(q === 'oat milk' ? [PRODUCT] : []),
      });
    },
  };
  const servicePool = options.servicePool;
  const app = buildApp({
    config,
    logger,
    now: () => NOW,
    redis: options.withoutRedis ? undefined : redis,
    turnstileVerifier: {
      verify(input) {
        events.push('verify');
        return verify(input);
      },
    },
    ...(options.withoutCatalog
      ? { catalog: undefined, searchConfig: undefined }
      : {
          catalog,
          searchConfig: {
            ...testSearchConfig,
            hybridSearch: options.hybridSearch,
          },
        }),
    ...(servicePool
      ? {
          servicePool,
          serviceStore: new PgServiceStore(servicePool, logger),
          metering: { servicePool, redis, logger, now: () => NOW },
        }
      : {}),
  });
  t.after(() => app.close());
  return {
    app,
    config,
    events,
    records: transport.records,
    verify,
    cacheCalls: () => cacheCalls,
  };
}

function playground(
  app: FastifyInstance,
  query = SKU_QUERY,
  headers: Record<string, string | undefined> = {},
  remoteAddress = IP,
) {
  const requestHeaders: Record<string, string> = {};
  if (!('x-turnstile-token' in headers)) {
    requestHeaders['x-turnstile-token'] = TOKEN;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) requestHeaders[key] = value;
  }
  return app.inject({
    method: 'GET',
    url: `${PLAYGROUND}?${query}`,
    remoteAddress,
    headers: requestHeaders,
  });
}

function assertResponse(
  response: Awaited<ReturnType<typeof playground>>,
  status: number,
  code?: string,
) {
  assert.equal(response.statusCode, status, response.body);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.match(headerText(response.headers['x-request-id']), /^[0-9a-f-]{36}$/);
  if (code) {
    const body = readJson(response, ErrorWithRequestIdSchema);
    assert.equal(body.error.code, code);
    assert.equal(body.requestId, response.headers['x-request-id']);
  }
}

test('returns the customer name and SKU arrays with quota headers and structured logs', async (t) => {
  const { app, config, events, records, verify } = harness(t);
  for (const [query, queryType, resultCount] of [
    [
      'country=IL&queryType=name&q=%20oat%20milk%20&alternativeQuery=barista',
      'name',
      1,
    ],
    [SKU_QUERY, 'sku', 1],
    ['country=IL&queryType=sku&q=missing', 'sku', 0],
  ] as const) {
    const customer = await app.inject(`/v1/search?${query}`);
    assert.equal(customer.statusCode, 200);
    const response = await playground(app, query, {
      origin: config.auth.appOrigin,
      'sec-fetch-site': 'same-origin',
    });
    assertResponse(response, 200);
    const body = readJson(response, JsonArraySchema);
    assert.deepEqual(body, readJson(customer, JsonArraySchema));
    assert.equal(body.length, resultCount);
    assert.equal(response.headers['x-playground-limit'], '20');
    assert.equal(response.headers['x-playground-remaining'], '19');
    assert.equal(response.headers['x-playground-reset-at'], RESET);
    assert.deepEqual(verify.mock.calls.at(-1)?.arguments, [
      {
        token: TOKEN,
        remoteIp: IP,
        idempotencyKey: response.headers['x-request-id'],
      },
    ]);
    const log = records.find(
      (record) =>
        record.message === 'playground_search' &&
        record.meta.requestId === response.headers['x-request-id'],
    );
    assert.equal(log?.level, 'info');
    assert.equal(log.meta.country, 'IL');
    assert.equal(log.meta.queryType, queryType);
    assert.equal(log.meta.resultCount, resultCount);
    assert.equal(log.meta.candidatesScored, resultCount);
    assert.equal(typeof log.meta.databaseMs, 'number');
  }
  assert.deepEqual(
    events,
    Array.from({ length: 3 }, () => [
      'search',
      'reserve',
      'verify',
      'search',
    ]).flat(),
  );
  const logs = JSON.stringify(records);
  assert.equal(logs.includes(IP), false);
  assert.equal(logs.includes(TOKEN), false);
});

test('development test keys can verify consecutive searches with the same Cloudflare dummy token', async (t) => {
  const dummyToken = 'XXXX.DUMMY.TOKEN.XXXX';
  const claimedKeys = new Set<string>();
  const { app, verify } = harness(t, {
    logEnv: 'development',
    playground: { turnstileSecretKey: '1x0000000000000000000000000000000AA' },
    evalRedis(_keys, args) {
      const tokenKey = args[3];
      assert.ok(tokenKey);
      if (claimedKeys.has(tokenKey)) return [4, claimedKeys.size];
      claimedKeys.add(tokenKey);
      return [0, claimedKeys.size];
    },
  });

  const headers = {
    'x-turnstile-token': dummyToken,
    'sec-fetch-site': 'same-origin',
  };
  assertResponse(await playground(app, SKU_QUERY, headers), 200);
  const second = await playground(app, SKU_QUERY, headers);
  assertResponse(second, 200);
  assert.equal(second.headers['x-playground-remaining'], '18');
  assert.deepEqual(
    verify.mock.calls.map(({ arguments: [input] }) => input.token),
    [dummyToken, dummyToken],
  );

  const realHeaders = { ...headers, 'x-turnstile-token': TOKEN };
  assertResponse(await playground(app, SKU_QUERY, realHeaders), 200);
  assertResponse(
    await playground(app, SKU_QUERY, realHeaders),
    403,
    'TURNSTILE_FAILED',
  );
});

test('uses the same hybrid search configuration and records searchMs', async (t) => {
  const items = [{ itemCode: '00123', score: 0.8 }];
  const hybridSearch = t.mock.fn<HybridSearch>(() =>
    Promise.resolve({
      items,
      candidatesScored: 2,
    }),
  );
  const { app, records, events } = harness(t, { hybridSearch });
  const response = await playground(app, SKU_QUERY, {
    'sec-fetch-site': 'none',
    'x-turnstile-token': 'a'.repeat(2048),
  });
  const customer = await app.inject(`/v1/search?${SKU_QUERY}`);
  assertResponse(response, 200);
  assert.equal(customer.statusCode, 200);
  const responseBody = readJson(response, JsonArraySchema);
  assert.deepEqual(responseBody, items);
  assert.deepEqual(responseBody, readJson(customer, JsonArraySchema));
  assert.equal(hybridSearch.mock.callCount(), 2);
  assert.deepEqual(
    hybridSearch.mock.calls[0]?.arguments,
    hybridSearch.mock.calls[1]?.arguments,
  );
  const log = records.find((record) => record.message === 'playground_search');
  assert.equal(log?.meta.candidatesScored, 2);
  assert.equal(typeof log.meta.searchMs, 'number');
  assert.deepEqual(events, ['reserve', 'verify']);
});

test('playground and customer hybrid search keep the same shortlist, candidate count and RRF fallback', async (t) => {
  const vectorProduct: StoredProduct = {
    ...PRODUCT,
    itemCode: '00456',
    itemName: 'Barista drink',
  };
  let keywordReads = 0;
  let snapshots = 0;
  const phrases: string[] = [];
  const passages: string[][] = [];
  const catalog: CatalogSnapshotStore = {
    withSnapshot(run) {
      snapshots++;
      return run({
        readSnapshotIdentity: () => Promise.resolve('10:20:'),
        findBySku: () => Promise.resolve([PRODUCT]),
        findNameCandidates: () =>
          assert.fail('expected a batched keyword read'),
        findNameCandidatesBatch(input) {
          keywordReads++;
          return Promise.resolve(
            input.map((phrase) => ({ phrase, products: [PRODUCT] })),
          );
        },
        findByDocumentIds: () => assert.fail('expected batched hydration'),
        findByDocumentIdsBatch(requests) {
          assert.deepEqual(requests, [
            { phrase: 'oat milk', documentIds: ['1'] },
            { phrase: 'milk', documentIds: ['2', '1'] },
          ]);
          return Promise.resolve([
            { phrase: 'oat milk', products: [vectorProduct] },
            { phrase: 'milk', products: [PRODUCT, vectorProduct] },
          ]);
        },
      });
    },
  };
  const logger = createLoggerFactory({
    level: 'warn',
    environment: 'test',
    version: 'test',
    transports: [],
  }).create();
  const hybridSearch = createHybridSearch({
    catalog,
    logger,
    chainCap: 6,
    rerankCap: 2,
    resultLimit: 2,
    searchVectors(phrase) {
      phrases.push(phrase);
      const hits = [{ documentId: '1', similarity: 0.8 }];
      if (phrase === 'milk') hits.unshift({ documentId: '2', similarity: 0.9 });
      return Promise.resolve(hits);
    },
    rerank(_query, input) {
      passages.push([...input]);
      return Promise.reject(new Error('fixture reranker unavailable'));
    },
  });
  const { app, records } = harness(t, { hybridSearch });
  const query = 'country=IL&queryType=name&q=oat%20milk&alternativeQuery=milk';
  const customer = await app.inject(`/v1/search?${query}`);
  const response = await playground(app, query);
  assertResponse(response, 200);
  assert.equal(customer.statusCode, 200);
  const responseItems = readJson(response, SearchResultsSchema);
  assert.deepEqual(responseItems, readJson(customer, SearchResultsSchema));
  assert.deepEqual(
    responseItems.map(({ itemCode }) => itemCode),
    ['00123', '00456'],
  );
  assert.deepEqual(passages, [
    ['Oat milk', 'Barista drink'],
    ['Oat milk', 'Barista drink'],
  ]);
  assert.deepEqual(phrases, ['oat milk', 'milk', 'oat milk', 'milk']);
  assert.equal(
    keywordReads,
    2,
    'matching proof reuses keywords on each request',
  );
  assert.equal(snapshots, 4);
  for (const result of [customer, response]) {
    const log = records.find(
      (record) =>
        record.meta.requestId === result.headers['x-request-id'] &&
        (record.message === 'search' || record.message === 'playground_search'),
    );
    assert.equal(log?.meta.candidatesScored, 5);
  }

  const sku = await playground(app);
  assertResponse(sku, 200);
  assert.equal(readJson(sku, SearchResultsSchema)[0]?.score, 10000);
  assertResponse(
    await playground(app, 'country=IL&queryType=name&q=%20'),
    400,
    'VALIDATION_ERROR',
  );
  assert.deepEqual(phrases, ['oat milk', 'milk', 'oat milk', 'milk']);
  assert.equal(snapshots, 5);
  assert.equal(passages.length, 2);
});

test('availability precedes browser, token, and query validation', async (t) => {
  for (const options of [
    { playground: { enabled: false } },
    { withoutRedis: true },
    { withoutCatalog: true },
  ]) {
    const { app, events } = harness(t, options);
    const response = await playground(app, 'unexpected=1', {
      'sec-fetch-site': 'cross-site',
      'x-turnstile-token': undefined,
    });
    assertResponse(response, 503, 'PLAYGROUND_UNAVAILABLE');
    assert.equal(response.headers['retry-after'], '5');
    assert.deepEqual(events, []);
  }
});

test('browser, token, and query checks fail in order before any admission I/O', async (t) => {
  const { app, events } = harness(t);
  const disallowed = {
    origin: 'https://foreign.example',
    'x-turnstile-token': undefined,
  };
  const crossSite = await playground(app, 'unexpected=1', {
    ...disallowed,
    'sec-fetch-site': 'same-site',
  });
  assertResponse(crossSite, 403, 'FORBIDDEN');
  assert.equal(
    readError(crossSite).error.message,
    'Cross-site requests are not allowed',
  );
  const badOrigin = await playground(app, 'unexpected=1', disallowed);
  assertResponse(badOrigin, 403, 'FORBIDDEN');
  assert.equal(readError(badOrigin).error.message, 'Origin not allowed');
  for (const token of [undefined, '', '  ', 'a'.repeat(2049)]) {
    assertResponse(
      await playground(app, 'unexpected=1', { 'x-turnstile-token': token }),
      403,
      'TURNSTILE_REQUIRED',
    );
  }
  for (const query of [
    `${SKU_QUERY}&extra=1`,
    `${SKU_QUERY}&alternativeQuery=oat`,
    'country=IL&queryType=name&q=%20',
  ]) {
    assertResponse(await playground(app, query), 400, 'VALIDATION_ERROR');
  }
  const unsupported = 'country=US&queryType=sku&q=00123';
  const response = await playground(app, unsupported);
  const customer = await app.inject(`/v1/search?${unsupported}`);
  assertResponse(response, 400, 'UNSUPPORTED_COUNTRY');
  const responseError = readJson(response, ErrorWithRequestIdSchema).error;
  const customerError = readJson(customer, ErrorWithRequestIdSchema).error;
  assert.deepEqual(responseError, customerError);
  assert.deepEqual(responseError.supportedCountries, ['IL']);
  assert.deepEqual(events, []);
});

test('Redis limits, replay, and outage block verification and search', async (t) => {
  let result: unknown;
  const { app, events } = harness(t, { evalRedis: () => result });
  for (const [status, count, retryAfter, reset] of [
    [1, 1, '18', '2026-12-15T12:01:00.000Z'],
    [2, 1, '18', '2026-12-15T12:01:00.000Z'],
    [3, 20, '43158', RESET],
  ] as const) {
    result = [status, count];
    const response = await playground(app);
    assertResponse(response, 429, 'PLAYGROUND_RATE_LIMITED');
    assert.equal(response.headers['retry-after'], retryAfter);
    assert.equal(response.headers['x-playground-limit'], '20');
    assert.equal(
      response.headers['x-playground-remaining'],
      String(20 - count),
    );
    assert.equal(response.headers['x-playground-reset-at'], reset);
  }
  result = [4, 1];
  const replay = await playground(app);
  assertResponse(replay, 403, 'TURNSTILE_FAILED');
  assert.equal(replay.headers['x-playground-remaining'], '19');
  result = null;
  const unavailable = await playground(app);
  assertResponse(unavailable, 503, 'PLAYGROUND_UNAVAILABLE');
  assert.equal(unavailable.headers['retry-after'], '5');
  assert.equal(unavailable.headers['x-playground-remaining'], undefined);
  assert.deepEqual(events, Array(5).fill('reserve'));
});

test('Turnstile rejection and timeout refund the original reservation before responding', async (t) => {
  for (const [verifyResult, status, code] of [
    [
      { status: 'rejected', reason: 'challenge_failed' },
      403,
      'TURNSTILE_FAILED',
    ],
    [
      { status: 'unavailable', reason: 'timeout' },
      503,
      'PLAYGROUND_UNAVAILABLE',
    ],
  ] as const) {
    const argsByCall: string[][] = [];
    const { app, events } = harness(t, {
      verify: () => Promise.resolve(verifyResult),
      evalRedis(keys, args) {
        argsByCall.push(args);
        return keys === 4 ? [0, 1] : [1, 0];
      },
    });
    const response = await playground(app);
    assertResponse(response, status, code);
    assert.equal(
      response.headers['retry-after'],
      status === 503 ? '5' : undefined,
    );
    assert.equal(response.headers['x-playground-remaining'], '20');
    assert.equal(response.headers['x-playground-reset-at'], RESET);
    assert.deepEqual(events, ['reserve', 'verify', 'refund']);
    assert.deepEqual(argsByCall[1], [argsByCall[0]?.[2], argsByCall[0]?.[8]]);
  }
});

test('catalog outages refund the daily slot and preserve the search error if the refund fails', async (t) => {
  let refundResult: unknown = [1, 0];
  const { app, events } = harness(t, {
    searchError: new Error('catalog offline'),
    evalRedis: (keys) => (keys === 4 ? [0, 1] : refundResult),
  });
  const refunded = await playground(app);
  assertResponse(refunded, 503, 'UNAVAILABLE');
  assert.equal(refunded.headers['retry-after'], '5');
  assert.equal(refunded.headers['x-playground-remaining'], '20');
  refundResult = null;
  const unconfirmed = await playground(app);
  assertResponse(unconfirmed, 503, 'UNAVAILABLE');
  assert.equal(unconfirmed.headers['x-playground-remaining'], '19');
  assert.deepEqual(events, [
    'reserve',
    'verify',
    'search',
    'refund',
    'reserve',
    'verify',
    'search',
    'refund',
  ]);
});

test('a search 4xx keeps its reservation', async (t) => {
  const { app, events } = harness(t, {
    searchError: new HttpError(400, 'VALIDATION_ERROR', 'Search rejected'),
  });
  const response = await playground(app);
  assertResponse(response, 400, 'VALIDATION_ERROR');
  assert.equal(response.headers['x-playground-remaining'], '19');
  assert.deepEqual(events, ['reserve', 'verify', 'search']);
});

test('anonymous, session-cookie, and API-key requests share IP quota independently of customer search', async (t) => {
  if (process.env.API_KEY_PEPPER === undefined) {
    process.env.API_KEY_PEPPER = 'playground-contract-test-fixture-pepper';
    t.after(() => {
      delete process.env.API_KEY_PEPPER;
    });
  }
  const credential = generateApiKey('test');
  const userId = 'customer';
  const key: {
    id: string;
    user_id: string;
    key_id: string;
    key_type: 'live' | 'test';
    key_last4: string;
    key_hash: string;
    is_active: boolean;
    revoked_at: null;
    expires_at: null;
    created_at: Date;
    restriction_mode: 'none';
    last_used_at: Date | null;
  } = {
    id: 'customer-key',
    user_id: userId,
    key_id: credential.keyId,
    key_type: credential.keyType,
    key_last4: credential.keyLast4,
    key_hash: credential.keyHash,
    is_active: true,
    revoked_at: null,
    expires_at: null,
    created_at: NOW,
    restriction_mode: 'none',
    last_used_at: null,
  };
  let balance = 50;
  let usage = 0;
  const ledger: unknown[][] = [];
  const query = t.mock.fn((sql: string, params: readonly unknown[] = []) => {
    if (sql.includes('FROM api_keys')) {
      return Promise.resolve({
        rows: [
          {
            ...key,
            user_row_id: userId,
            user_email: 'customer@example.com',
            user_tier_id: 'free',
            user_password_hash: null,
            user_security_version: 0,
            user_google_link_revision: 0,
            user_full_name: null,
            user_avatar_url: null,
            user_created_at: NOW,
            user_updated_at: NOW,
            tier_row_id: 'free',
            tier_name: 'Free',
            tier_daily_search_cap: 5,
            tier_monthly_search_cap: null,
            tier_credit_per_search: 3,
            tier_monthly_price_cents: 0,
            tier_created_at: NOW,
            credit_balance: balance,
          },
        ],
        rowCount: 1,
      });
    }
    if (sql.includes('FROM users')) {
      return Promise.resolve({
        rows: [
          {
            id: userId,
            email: 'customer@example.com',
            tier_id: 'free',
            password_hash: null,
            security_version: 0,
            google_link_revision: 0,
            full_name: null,
            avatar_url: null,
            created_at: NOW,
            updated_at: NOW,
          },
        ],
        rowCount: 1,
      });
    }
    if (sql.includes('UPDATE api_keys') && params[1] instanceof Date) {
      key.last_used_at = params[1];
    }
    if (sql.includes('FROM tiers')) {
      return Promise.resolve({
        rows: [
          {
            id: 'free',
            name: 'Free',
            daily_search_cap: 5,
            monthly_search_cap: null,
            credit_per_search: 3,
            monthly_price_cents: 0,
            created_at: NOW,
          },
        ],
        rowCount: 1,
      });
    }
    if (sql.includes('FROM credit_balances')) {
      return Promise.resolve({
        rows: [{ user_id: userId, balance, updated_at: NOW }],
        rowCount: 1,
      });
    }
    if (sql.includes('INSERT INTO credit_transactions')) {
      ledger.push([...params]);
    }
    if (sql.includes('UPDATE credit_balances')) {
      balance -= Number(params[1]);
      return Promise.resolve({ rows: [{ balance }], rowCount: 1 });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  });
  const pipeline: ReturnType<TestAppRedis['pipeline']> = {
    incr(counterKey: string) {
      assert.equal(counterKey, 'metering:daily:user:customer:2026-12-15');
      return pipeline;
    },
    decr() {
      return pipeline;
    },
    get() {
      return pipeline;
    },
    expire() {
      return pipeline;
    },
    exec() {
      usage += 1;
      return Promise.resolve([
        [null, usage],
        [null, 1],
      ]);
    },
  };
  const meteringPipeline = t.mock.fn(() => pipeline);
  const dailyByIp = new Map<string, number>();
  const { app, config, events } = harness(t, {
    customerLimit: 1,
    playground: { ipRequestsPerDay: 3 },
    servicePool: createStubSqlPool({
      query,
      connect: () =>
        Promise.resolve({
          query,
          release: () => undefined,
        }),
    }),
    meteringPipeline,
    evalRedis(keys, args) {
      assert.equal(keys, 4);
      const dailyKey = args[2];
      assert.ok(dailyKey);
      const dailyCount = dailyByIp.get(dailyKey) ?? 0;
      if (dailyCount >= Number(args[6])) return [3, dailyCount];
      dailyByIp.set(dailyKey, dailyCount + 1);
      return [0, dailyCount + 1];
    },
  });
  const cookie = `${sessionCookieName(config.auth)}=${'c'.repeat(43)}`;
  const authorization = `Bearer ${credential.plaintext}`;
  const visitorHeaders: ReadonlyArray<Record<string, string>> = [
    {},
    { cookie },
    { authorization },
  ];
  for (const [index, headers] of visitorHeaders.entries()) {
    const response = await playground(app, SKU_QUERY, {
      ...headers,
      'x-turnstile-token': `${TOKEN}-${index}`,
    });
    assertResponse(response, 200);
    assert.equal(response.headers['x-playground-remaining'], String(2 - index));
    assert.equal(response.headers['x-credits-remaining'], undefined);
    assert.equal(response.headers['x-tier-cap-remaining'], undefined);
  }
  const denied = await playground(app, SKU_QUERY, { cookie, authorization });
  assertResponse(denied, 429, 'PLAYGROUND_RATE_LIMITED');
  assert.equal(denied.headers['x-playground-remaining'], '0');
  assert.equal(query.mock.callCount(), 0);
  assert.equal(meteringPipeline.mock.callCount(), 0);
  assert.equal(balance, 50);
  assert.equal(usage, 0);
  assert.deepEqual(ledger, []);
  assert.equal(key.last_used_at, null);
  assert.deepEqual([...dailyByIp.values()], [3]);

  const customer = await app.inject({
    url: `/v1/search?${SKU_QUERY}`,
    remoteAddress: IP,
    headers: { authorization },
  });
  assert.equal(customer.statusCode, 200, customer.body);
  assert.equal(customer.headers['x-credits-remaining'], '50');
  assert.equal(customer.headers['x-tier-cap-remaining'], '4');
  assert.equal(customer.headers['x-playground-limit'], undefined);
  assert.equal(balance, 50);
  assert.equal(usage, 1);
  assert.deepEqual(ledger, []);
  assert.equal(key.last_used_at, NOW);
  assert.deepEqual([...dailyByIp.values()], [3]);
  assert.equal(events.filter((event) => event === 'search').length, 4);
});

test('playground search never reads or writes the authenticated result cache', async (t) => {
  const { app, cacheCalls } = harness(t);
  const response = await playground(
    app,
    'country=IL&queryType=name&q=oat%20milk',
  );
  assertResponse(response, 200);
  assert.equal(cacheCalls(), 0);
});
