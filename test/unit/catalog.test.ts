import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  type CatalogReader,
  type CatalogScope,
  type CatalogSnapshotStore,
  PgCatalog,
  readLocalKeywordPhase,
  readRankedKeywordLists,
  readSearch,
  resolveLocalVectorPhase,
  type VectorCatalogReader,
  type VectorDocumentRequest,
} from '../../src/db/catalog.ts';
import { createConcurrencyGate } from '../../src/db/limiter.ts';
import { readDatabaseErrorMeta } from '../../src/db/pool.ts';
import type { SqlPool } from '../../src/db/rows.ts';
import { HttpError } from '../../src/http/errors.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import {
  KEYWORD_PRODUCTS_BATCH_SQL,
  nameCandidatesBatchSql,
  READY_VECTOR_PRODUCTS_BATCH_SQL,
} from '../../src/search/candidates.ts';
import { type CandidateRow, fuseRankedLists } from '../../src/search/fusion.ts';
import type { StoredProduct } from '../../src/search/rank.ts';
import { tokenize } from '../../src/search/score.ts';
import { must } from '../helpers/assert.ts';

const scope: CatalogScope = {
  country: 'IL',
  chainIds: ['carrefour', 'shufersal'],
};

function storedProduct(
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
  };
}

function trackingReader(
  productsByPhrase: Map<string, StoredProduct[]>,
): CatalogReader & {
  singleCalls: string[];
  batchCalls: Array<readonly string[]>;
} {
  const singleCalls: string[] = [];
  const batchCalls: Array<readonly string[]> = [];
  const reader: CatalogReader = {
    findBySku: () => Promise.resolve([]),
    findNameCandidates: (query) => {
      singleCalls.push(query);
      return Promise.resolve(productsByPhrase.get(query) ?? []);
    },
    findNameCandidatesBatch: (phrases) => {
      batchCalls.push(phrases);
      return Promise.resolve(
        phrases.map((phrase) => ({
          phrase,
          products: productsByPhrase.get(phrase) ?? [],
        })),
      );
    },
  };
  return Object.assign(reader, { singleCalls, batchCalls });
}

for (const phase of ['connect', 'query'] as const) {
  test(`catalog logs a safe database error code on ${phase} failure`, async () => {
    const transport = createMemoryTransport();
    const logger = createLoggerFactory({
      level: 'info',
      environment: 'test',
      version: 'test',
      transports: [transport],
    }).create();
    const failure = Object.assign(new Error('private query and credentials'), {
      code: 'SELF_SIGNED_CERT_IN_CHAIN',
    });
    const releaseState = { released: false };
    const pool: SqlPool = {
      query: () => Promise.reject(failure),
      connect() {
        if (phase === 'connect') return Promise.reject(failure);
        return Promise.resolve({
          query: () => Promise.reject(failure),
          release() {
            releaseState.released = true;
          },
        });
      },
    };
    const catalog = new PgCatalog(pool, logger);
    await assert.rejects(
      catalog.withSnapshot(() => Promise.resolve([])),
      (error: unknown) => {
        assert.ok(error instanceof HttpError);
        assert.equal(error.statusCode, 503);
        assert.equal(error.message, 'Database unavailable');
        assert.equal(error.retryAfterSeconds, 5);
        assert.equal(readDatabaseErrorMeta(error)?.phase, phase);
        return true;
      },
    );
    const record = transport.records.find(
      (entry) => entry.meta.databaseCode === failure.code,
    );
    assert.ok(record);
    assert.equal(record.meta.phase, phase);
    assert.equal(record.meta.errorKind, 'query_error');
    assert.equal(record.meta.admissionWaitMs, 0);
    assert.equal(typeof record.meta.connectMs, 'number');
    assert.equal(typeof record.meta.queryMs, 'number');
    assert.equal(
      JSON.stringify(transport.records).includes('private query'),
      false,
    );
    assert.equal(releaseState.released, phase === 'query');
  });
}

test('catalog gives queued vector hydration priority over new snapshots', async () => {
  const gate = createConcurrencyGate({
    maxConcurrency: 1,
    maxQueue: 1,
    queueTimeoutMs: 200,
    retryAfterMs: 3_000,
  });
  const release = Promise.withResolvers<undefined>();
  const active = gate.run(() => release.promise);
  const executed: string[] = [];
  const pool: SqlPool = {
    query: () => assert.fail('Catalog queries require a client'),
    connect: () =>
      Promise.resolve({
        query(sql) {
          if (sql === READY_VECTOR_PRODUCTS_BATCH_SQL)
            executed.push('hydration');
          return Promise.resolve({ rows: [], rowCount: 0 });
        },
        release: () => undefined,
      }),
  };
  const catalog = new PgCatalog(
    pool,
    createLoggerFactory({
      level: 'info',
      environment: 'test',
      version: 'test',
      transports: [],
    }).create(),
    gate,
  );
  const normal = catalog.withSnapshot(() => {
    executed.push('new snapshot');
    return Promise.resolve();
  });
  const continuation = resolveLocalVectorPhase(
    catalog,
    {
      lists: [{ phrase: 'milk', hits: [] }],
      snapshot: null,
    },
    new Map([['milk', ['1']]]),
    scope,
  );
  release.resolve(undefined);
  await Promise.all([active, normal, continuation]);
  assert.deepEqual(executed, ['hydration', 'new snapshot']);
});

test('batch candidate SQL is one parameterized UNION ALL statement without early cutoff', () => {
  const two = nameCandidatesBatchSql(2);
  assert.equal(
    (two.match(/UNION ALL/g) ?? []).length,
    1,
    'two phrases must share one UNION ALL statement',
  );
  assert.equal(
    /\bLIMIT\b/i.test(two),
    false,
    'batch candidate SQL must not apply an early cutoff',
  );
  assert.match(two, /FROM public\.products/);
  assert.match(two, /phrase_idx/);
  assert.equal(/normalized_name/.test(two), false);
  assert.equal(/manufacture_name/i.test(two.split('WHERE')[1] ?? ''), false);
  // $1/$2 scoping plus three match params per phrase: 2 + 3 * phraseCount distinct placeholders.
  const placeholders = two.match(/\$\d+/g) ?? [];
  const distinct = new Set(placeholders.map((p) => Number(p.slice(1))));
  assert.equal(distinct.size, 2 + 3 * 2);

  const one = nameCandidatesBatchSql(1);
  assert.equal(
    (one.match(/UNION ALL/g) ?? []).length,
    0,
    'one phrase produces no UNION ALL',
  );
  assert.equal((one.match(/\$\d+/g) ?? []).length, 5);

  assert.throws(() => nameCandidatesBatchSql(0));
});

test('two distinct phrases route through one batch statement and no per-phrase lookups', async () => {
  const productsByPhrase = new Map<string, StoredProduct[]>([
    ['oat milk', [storedProduct('shufersal', 'B01', 'oat milk')]],
    ['barista', [storedProduct('shufersal', 'B02', 'barista oat drink')]],
  ]);
  const reader = trackingReader(productsByPhrase);

  const lists = await readRankedKeywordLists(
    reader,
    { q: 'oat milk', alternativeQuery: 'barista' },
    scope,
  );

  assert.deepEqual(reader.batchCalls, [['oat milk', 'barista']]);
  assert.deepEqual(reader.singleCalls, []);
  assert.deepEqual(
    lists.map(({ phrase }) => phrase),
    ['oat milk', 'barista'],
  );
  assert.deepEqual(
    lists.map(({ hits }) =>
      hits.map(({ product }) => [product.chainId, product.itemCode]),
    ),
    [[['shufersal', 'B01']], [['shufersal', 'B02']]],
  );
});

test('single phrase and identical alternative run a single lookup', async () => {
  const productsByPhrase = new Map<string, StoredProduct[]>([
    ['oat milk', [storedProduct('shufersal', 'B01', 'oat milk')]],
  ]);
  const reader = trackingReader(productsByPhrase);

  await readRankedKeywordLists(
    reader,
    { q: 'oat milk', alternativeQuery: 'oat milk' },
    scope,
  );
  assert.deepEqual(reader.singleCalls, ['oat milk']);
  assert.deepEqual(reader.batchCalls, []);

  reader.singleCalls.length = 0;
  reader.batchCalls.length = 0;
  await readRankedKeywordLists(reader, { q: 'oat milk' }, scope);
  assert.deepEqual(reader.singleCalls, ['oat milk']);
  assert.deepEqual(reader.batchCalls, []);
});

test('batched results match per-phrase lookups and preserve phrase order', async () => {
  const expected = new Map<string, StoredProduct[]>([
    ['oat milk', [storedProduct('shufersal', 'B01', 'oat milk')]],
    ['barista', [storedProduct('carrefour', 'B03', 'oat milk barista')]],
  ]);
  const reader = trackingReader(expected);

  const lists = await readRankedKeywordLists(
    reader,
    { q: 'oat milk', alternativeQuery: 'barista' },
    scope,
  );

  assert.deepEqual(
    lists.map(({ phrase }) => phrase),
    ['oat milk', 'barista'],
  );
  assert.deepEqual(
    lists.map(({ hits }) =>
      hits.map(({ product }) => [product.chainId, product.itemCode]),
    ),
    [[['shufersal', 'B01']], [['carrefour', 'B03']]],
  );
});

test('empty groups keep a per-phrase entry with no products', async () => {
  const reader = trackingReader(new Map<string, StoredProduct[]>());

  const lists = await readRankedKeywordLists(
    reader,
    { q: 'nothing', alternativeQuery: 'also-nothing' },
    scope,
  );

  assert.deepEqual(reader.batchCalls, [['nothing', 'also-nothing']]);
  assert.deepEqual(
    lists.map(({ phrase, hits }) => [phrase, hits.length]),
    [
      ['nothing', 0],
      ['also-nothing', 0],
    ],
  );
});

test('a product matching both phrases appears in each phrase group', async () => {
  const shared = storedProduct('shufersal', 'B01', 'oat milk barista');
  const reader = trackingReader(
    new Map<string, StoredProduct[]>([
      ['oat milk', [shared]],
      ['barista', [shared]],
    ]),
  );

  const lists = await readRankedKeywordLists(
    reader,
    { q: 'oat milk', alternativeQuery: 'barista' },
    scope,
  );

  assert.equal(lists.length, 2);
  assert.ok(
    lists.every(({ hits }) =>
      hits.some(({ product }) => product.itemCode === 'B01'),
    ),
  );
  // Both groups score the shared product independently with the current scorer.
  assert.ok(must(must(lists[0], 'list 0').hits[0], 'hit 0').score > 0);
  assert.ok(must(must(lists[1], 'list 1').hits[0], 'hit 1').score > 0);
});

test('batched products do not leak the internal phrase ordinal', async () => {
  const reader = trackingReader(
    new Map<string, StoredProduct[]>([
      ['oat milk', [storedProduct('shufersal', 'B01', 'oat milk')]],
    ]),
  );

  const lists = await readRankedKeywordLists(
    reader,
    { q: 'oat milk', alternativeQuery: 'barista' },
    scope,
  );

  for (const { hits } of lists) {
    for (const { product } of hits) {
      assert.equal('phraseIdx' in product, false);
      assert.equal('phrase_idx' in product, false);
    }
  }
});

test('sku path uses findBySku and does not call the name candidate reader', async () => {
  const reader = trackingReader(new Map<string, StoredProduct[]>());

  const result = await readSearch(
    reader,
    { queryType: 'sku', q: '0123' },
    10,
    scope,
  );

  assert.equal(reader.singleCalls.length, 0);
  assert.equal(reader.batchCalls.length, 0);
  assert.deepEqual(result.items, []);
  assert.equal(result.candidatesScored, 0);
});

const BEGIN_REPEATABLE_READ = 'BEGIN ISOLATION LEVEL REPEATABLE READ';
const SNAPSHOT_QUERY = 'SELECT pg_current_snapshot()::text AS snapshot';

interface QueryCall {
  sql: string;
  params: readonly unknown[] | undefined;
}

interface FakeClientRecord {
  queries: QueryCall[];
  released: number;
}

type FakeQueryHandler = (
  sql: string,
  params: readonly unknown[] | undefined,
) => { [key: string]: unknown }[] | Promise<{ [key: string]: unknown }[]>;

function fakePgPool(handler: FakeQueryHandler): {
  pool: SqlPool;
  clients: FakeClientRecord[];
} {
  const clients: FakeClientRecord[] = [];
  const pool: SqlPool = {
    query: async (sql: string, params?: readonly unknown[]) => {
      const rows = await handler(sql, params);
      return { rows, rowCount: rows.length };
    },
    connect() {
      const record: FakeClientRecord = { queries: [], released: 0 };
      clients.push(record);
      return Promise.resolve({
        async query(sql: string, params?: readonly unknown[]) {
          record.queries.push({ sql, params });
          const rows = await handler(sql, params);
          return { rows, rowCount: rows.length };
        },
        release() {
          record.released += 1;
        },
      });
    },
  };
  return { pool, clients };
}

const RANKED_KEYWORD_SQL = nameCandidatesBatchSql(2, 'ranking');

function fakeRankedKeywordPool(handler: FakeQueryHandler) {
  let candidates: Awaited<ReturnType<FakeQueryHandler>> = [];
  return fakePgPool(async (sql, params) => {
    if (sql === RANKED_KEYWORD_SQL) {
      candidates = await handler(sql, params);
      return candidates.map((row) => ({
        chain_id: row.chain_id,
        item_code: row.item_code,
        item_name: row.item_name,
        manufacture_name: row.manufacture_name,
        name_tokens: [],
        phrase_idx: row.phrase_idx,
      }));
    }
    if (sql === KEYWORD_PRODUCTS_BATCH_SQL) {
      const [chains, codes, country] = params ?? [];
      assert.ok(Array.isArray(chains) && Array.isArray(codes));
      assert.equal(country, scope.country);
      return codes.map((code, index) =>
        must(
          candidates.find(
            (row) => row.item_code === code && row.chain_id === chains[index],
          ),
          'expected a ranked candidate for the requested product',
        ),
      );
    }
    return handler(sql, params);
  });
}

function testLogger() {
  const transport = createMemoryTransport();
  const logger = createLoggerFactory({
    level: 'info',
    environment: 'test',
    version: 'test',
    transports: [transport],
  }).create();
  return { logger, transport };
}

function productRow(
  itemCode: string,
  itemName: string,
  overrides: { [key: string]: unknown } = {},
): { [key: string]: unknown } {
  return {
    chain_id: 'shufersal',
    item_code: itemCode,
    item_name: itemName,
    manufacture_name: null,
    name_tokens: tokenize(itemName),
    item_price: '10.00',
    ...overrides,
  };
}

function productCodes(products: readonly StoredProduct[]): [string, string][] {
  return products.map((product) => [product.chainId, product.itemCode]);
}

function assertNoInternalOrdinals(product: StoredProduct): void {
  for (const key of ['phrase_idx', 'phraseIdx', 'hit_idx', 'hitIdx']) {
    assert.equal(key in product, false, `leaked internal ordinal ${key}`);
  }
}

test('batch vector hydration SQL is one ordered parameterized statement with ready scope', () => {
  const sql = READY_VECTOR_PRODUCTS_BATCH_SQL;
  assert.match(sql, /unnest\(\$1::bigint\[\], \$2::int\[\], \$3::int\[\]\)/);
  assert.match(sql, /AS hit\(document_id, phrase_idx, hit_idx\)/);
  assert.match(sql, /SELECT hit\.phrase_idx, hit\.hit_idx, product\.\*/);
  assert.match(
    sql,
    /JOIN public\.ready_product_embeddings AS ready ON ready\.document_id = hit\.document_id/,
  );
  assert.match(
    sql,
    /JOIN public\.products AS product ON product\.chain_id = ready\.chain_id AND product\.item_code = ready\.item_code/,
  );
  assert.match(
    sql,
    /ready\.country_code = \$4 AND product\.country_code = \$4/,
  );
  assert.match(sql, /product\.chain_id = ANY\(\$5::text\[\]\)/);
  assert.match(sql, /ORDER BY hit\.phrase_idx, hit\.hit_idx/);
  assert.equal(/\bLIMIT\b/i.test(sql), false);
  const placeholders = new Set(
    (sql.match(/\$\d+/g) ?? []).map((placeholder) =>
      Number(placeholder.slice(1)),
    ),
  );
  assert.deepEqual(
    [...placeholders].sort((left, right) => left - right),
    [1, 2, 3, 4, 5],
  );
});

test('batch hydration issues one query and reconstructs out-of-order, missing, repeated, and empty groups', async () => {
  const requests: VectorDocumentRequest[] = [
    {
      phrase: 'oat milk',
      documentIds: ['9007199254740993', 'missing', '42', '9007199254740993'],
    },
    { phrase: 'barista', documentIds: [] },
    { phrase: 'plain bread', documentIds: ['42', '9007199254740993'] },
  ];
  const { pool, clients } = fakePgPool((sql) => {
    if (sql !== READY_VECTOR_PRODUCTS_BATCH_SQL) return [];
    // Deliberately out of statement order: grouping must follow phrase/hit ordinals.
    return [
      { ...productRow('P1', 'oat milk'), phrase_idx: 2, hit_idx: 1 },
      { ...productRow('P1', 'oat milk'), phrase_idx: 0, hit_idx: 3 },
      {
        ...productRow('C1', 'oat milk', {
          chain_id: 'carrefour',
          item_price: '9.00',
        }),
        phrase_idx: 2,
        hit_idx: 0,
      },
      { ...productRow('P1', 'oat milk'), phrase_idx: 0, hit_idx: 0 },
      {
        ...productRow('C1', 'oat milk', {
          chain_id: 'carrefour',
          item_price: '9.00',
        }),
        phrase_idx: 0,
        hit_idx: 2,
      },
    ];
  });
  const { logger } = testLogger();
  const catalog = new PgCatalog(pool, logger);

  const groups = await catalog.withSnapshot((reader) => {
    if (!reader.findByDocumentIdsBatch) {
      assert.fail('expected findByDocumentIdsBatch');
    }
    return reader.findByDocumentIdsBatch(requests, scope);
  });

  const firstClient = must(clients[0], 'expected client 0');
  assert.equal(clients.length, 1);
  assert.deepEqual(
    firstClient.queries.map(({ sql }) => sql),
    [BEGIN_REPEATABLE_READ, READY_VECTOR_PRODUCTS_BATCH_SQL, 'COMMIT'],
  );
  assert.equal(firstClient.released, 1);
  const params = firstClient.queries[1]?.params;
  assert.deepEqual(params, [
    [
      '9007199254740993',
      'missing',
      '42',
      '9007199254740993',
      '42',
      '9007199254740993',
    ],
    [0, 0, 0, 0, 2, 2],
    [0, 1, 2, 3, 0, 1],
    'IL',
    scope.chainIds,
  ]);
  assert.deepEqual(
    groups.map(({ phrase }) => phrase),
    ['oat milk', 'barista', 'plain bread'],
  );
  assert.deepEqual(productCodes(must(groups[0], 'group 0').products), [
    ['shufersal', 'P1'],
    ['carrefour', 'C1'],
    ['shufersal', 'P1'],
  ]);
  assert.deepEqual(must(groups[1], 'group 1').products, []);
  assert.deepEqual(productCodes(must(groups[2], 'group 2').products), [
    ['carrefour', 'C1'],
    ['shufersal', 'P1'],
  ]);
  for (const { products } of groups) {
    for (const product of products) {
      assertNoInternalOrdinals(product);
      assert.equal('item_code' in product, false);
    }
  }
});

test('batch hydration with zero document IDs issues no hydration query', async () => {
  const { pool, clients } = fakePgPool(() => []);
  const { logger } = testLogger();
  const catalog = new PgCatalog(pool, logger);
  const requests: VectorDocumentRequest[] = [
    { phrase: 'oat milk', documentIds: [] },
    { phrase: 'barista', documentIds: [] },
  ];

  const groups = await catalog.withSnapshot((reader) => {
    if (!reader.findByDocumentIdsBatch) {
      assert.fail('expected findByDocumentIdsBatch');
    }
    return reader.findByDocumentIdsBatch(requests, scope);
  });

  const firstClient = must(clients[0], 'expected client 0');
  assert.deepEqual(
    firstClient.queries.map(({ sql }) => sql),
    [BEGIN_REPEATABLE_READ, 'COMMIT'],
  );
  assert.deepEqual(groups, [
    { phrase: 'oat milk', products: [] },
    { phrase: 'barista', products: [] },
  ]);
  assert.equal(firstClient.released, 1);
});

test('withSnapshot commits and releases on success, and rolls back and releases on failure', async () => {
  const { logger } = testLogger();
  const success = fakePgPool(() => [{ snapshot: '10:20:' }]);
  const successCatalog = new PgCatalog(success.pool, logger);
  const value = await successCatalog.withSnapshot(
    (reader) => reader.readSnapshotIdentity?.() ?? Promise.resolve(null),
  );
  assert.equal(value, '10:20:');
  const successClient = must(success.clients[0], 'expected success client');
  assert.deepEqual(
    successClient.queries.map(({ sql }) => sql),
    [BEGIN_REPEATABLE_READ, SNAPSHOT_QUERY, 'COMMIT'],
  );
  assert.equal(successClient.released, 1);

  const failure = fakePgPool(() => []);
  const failureCatalog = new PgCatalog(failure.pool, logger);
  await assert.rejects(
    failureCatalog.withSnapshot(() =>
      Promise.reject(new Error('callback failed')),
    ),
    (error: unknown) => error instanceof HttpError && error.statusCode === 503,
  );
  const failureClient0 = must(failure.clients[0], 'expected failure client 0');
  assert.deepEqual(
    failureClient0.queries.map(({ sql }) => sql),
    [BEGIN_REPEATABLE_READ, 'ROLLBACK'],
  );
  assert.equal(failureClient0.released, 1);

  const httpFailure = new HttpError(400, 'VALIDATION_ERROR', 'bad request');
  await assert.rejects(
    failureCatalog.withSnapshot(() => Promise.reject(httpFailure)),
    (error: unknown) => error === httpFailure,
  );
  const failureClient1 = must(failure.clients[1], 'expected failure client 1');
  assert.deepEqual(
    failureClient1.queries.map(({ sql }) => sql),
    [BEGIN_REPEATABLE_READ, 'ROLLBACK'],
  );
  assert.equal(failureClient1.released, 1);
});

test('local phases reuse keyword lists when snapshot proof matches and hydrate in one batch statement', async () => {
  const snapshots = ['10:20:', '10:20:'];
  let snapshotCalls = 0;
  let keywordCalls = 0;
  let vectorCalls = 0;
  const { pool, clients } = fakeRankedKeywordPool((sql, params) => {
    if (sql === SNAPSHOT_QUERY)
      return [{ snapshot: snapshots[snapshotCalls++] ?? null }];
    if (sql === RANKED_KEYWORD_SQL) {
      keywordCalls += 1;
      return [
        { ...productRow('P1', 'oat milk'), phrase_idx: 0 },
        {
          ...productRow('C1', 'oat milk', {
            chain_id: 'carrefour',
            item_price: '9.00',
          }),
          phrase_idx: 0,
        },
        { ...productRow('P2', 'barista oat drink'), phrase_idx: 1 },
        { ...productRow('P3', 'barista oat milk'), phrase_idx: 0 },
        { ...productRow('P3', 'barista oat milk'), phrase_idx: 1 },
        { ...productRow('REJECTED', 'apple juice'), phrase_idx: 0 },
      ];
    }
    if (sql === READY_VECTOR_PRODUCTS_BATCH_SQL) {
      vectorCalls += 1;
      return [
        { ...productRow('P1', 'oat milk'), phrase_idx: 0, hit_idx: 0 },
        {
          ...productRow('C1', 'oat milk', {
            chain_id: 'carrefour',
            item_price: '9.00',
          }),
          phrase_idx: 0,
          hit_idx: 1,
        },
        { ...productRow('P2', 'barista oat drink'), phrase_idx: 1, hit_idx: 0 },
      ];
    }
    assert.equal(
      params === undefined || sql.startsWith('BEGIN') || sql === 'COMMIT',
      true,
    );
    return [];
  });
  const { logger } = testLogger();
  const catalog = new PgCatalog(pool, logger);

  const keywordPhase = await readLocalKeywordPhase(
    catalog,
    { q: 'oat milk', alternativeQuery: 'barista' },
    scope,
  );
  assert.equal(keywordPhase.snapshot, '10:20:');
  assert.deepEqual(
    keywordPhase.lists.map(({ phrase }) => phrase),
    ['oat milk', 'barista'],
  );
  assert.equal(keywordCalls, 1);
  assert.equal(clients.length, 1);
  const client0 = must(clients[0], 'expected client 0');
  assert.deepEqual(
    client0.queries.map(({ sql }) => sql),
    [
      BEGIN_REPEATABLE_READ,
      SNAPSHOT_QUERY,
      RANKED_KEYWORD_SQL,
      KEYWORD_PRODUCTS_BATCH_SQL,
      'COMMIT',
    ],
  );
  assert.equal(client0.released, 1);
  const keywordHydration = must(
    client0.queries.find(({ sql }) => sql === KEYWORD_PRODUCTS_BATCH_SQL),
    'expected keyword hydration',
  );
  const hydratedCodes = keywordHydration.params?.[1];
  assert.ok(Array.isArray(hydratedCodes));
  assert.deepEqual(Array.from<unknown>(hydratedCodes).sort(), [
    'C1',
    'P1',
    'P2',
    'P3',
  ]);
  assert.equal(
    keywordPhase.lists[0]?.hits.find(({ product }) => product.itemCode === 'C1')
      ?.product.itemPrice,
    '9.00',
  );

  const vectorIds = new Map<string, readonly string[]>([
    ['oat milk', ['9007199254740993', '500']],
    ['barista', ['9007199254740994']],
  ]);
  const resolution = await resolveLocalVectorPhase(
    catalog,
    keywordPhase,
    vectorIds,
    scope,
  );

  assert.equal(resolution.snapshot, '10:20:');
  assert.equal(resolution.reread, false);
  assert.equal(resolution.hydrated, true);
  assert.equal(
    keywordCalls,
    1,
    'equal snapshot proof must not reread keyword candidates',
  );
  assert.equal(vectorCalls, 1);
  assert.deepEqual(resolution.keywordLists, keywordPhase.lists);
  assert.equal(clients.length, 2);
  const client1 = must(clients[1], 'expected client 1');
  assert.deepEqual(
    client1.queries.map(({ sql }) => sql),
    [
      BEGIN_REPEATABLE_READ,
      SNAPSHOT_QUERY,
      READY_VECTOR_PRODUCTS_BATCH_SQL,
      'COMMIT',
    ],
  );
  assert.equal(client1.released, 1);
  assert.deepEqual(must(client1.queries[2], 'expected query 2').params, [
    ['9007199254740993', '500', '9007199254740994'],
    [0, 0, 1],
    [0, 1, 0],
    'IL',
    scope.chainIds,
  ]);
  assert.deepEqual(
    resolution.vectorLists.map(({ phrase }) => phrase),
    ['oat milk', 'barista'],
  );
  assert.deepEqual(
    resolution.vectorLists.map(({ products }) => productCodes(products)),
    [
      [
        ['shufersal', 'P1'],
        ['carrefour', 'C1'],
      ],
      [['shufersal', 'P2']],
    ],
  );
  for (const { hits } of resolution.keywordLists) {
    for (const { product } of hits) assertNoInternalOrdinals(product);
  }
  for (const { products } of resolution.vectorLists) {
    for (const product of products) assertNoInternalOrdinals(product);
  }
});

test('changed snapshot proof rereads authoritative keyword lists once in the hydration transaction', async () => {
  const snapshots = ['10:20:', '11:21:'];
  let snapshotCalls = 0;
  let keywordCalls = 0;
  const { pool, clients } = fakeRankedKeywordPool((sql) => {
    if (sql === SNAPSHOT_QUERY)
      return [{ snapshot: snapshots[snapshotCalls++] ?? null }];
    if (sql === RANKED_KEYWORD_SQL) {
      keywordCalls += 1;
      const price = keywordCalls === 1 ? '10.00' : '20.00';
      return [
        {
          ...productRow('P1', 'oat milk', { item_price: price }),
          phrase_idx: 0,
        },
        {
          ...productRow('C1', 'oat milk', {
            chain_id: 'carrefour',
            item_price: '9.00',
          }),
          phrase_idx: 0,
        },
        {
          ...productRow('P2', 'barista oat drink', { item_price: price }),
          phrase_idx: 1,
        },
      ];
    }
    if (sql === READY_VECTOR_PRODUCTS_BATCH_SQL) {
      return [
        {
          ...productRow('P1', 'oat milk', { item_price: '20.00' }),
          phrase_idx: 0,
          hit_idx: 0,
        },
        {
          ...productRow('C1', 'oat milk', {
            chain_id: 'carrefour',
            item_price: '9.00',
          }),
          phrase_idx: 0,
          hit_idx: 1,
        },
        {
          ...productRow('P2', 'barista oat drink', { item_price: '20.00' }),
          phrase_idx: 1,
          hit_idx: 0,
        },
      ];
    }
    return [];
  });
  const { logger } = testLogger();
  const catalog = new PgCatalog(pool, logger);

  const keywordPhase = await readLocalKeywordPhase(
    catalog,
    { q: 'oat milk', alternativeQuery: 'barista' },
    scope,
  );
  const firstP1 = keywordPhase.lists[0]?.hits.find(
    ({ product }) => product.itemCode === 'P1',
  );
  assert.equal(firstP1?.product.itemPrice, '10.00');

  const resolution = await resolveLocalVectorPhase(
    catalog,
    keywordPhase,
    new Map([
      ['oat milk', ['9007199254740993', '500']],
      ['barista', ['9007199254740994']],
    ]),
    scope,
  );

  assert.equal(keywordCalls, 2, 'changed proof must reread keywords once');
  assert.equal(resolution.reread, true);
  assert.equal(resolution.hydrated, true);
  assert.equal(resolution.snapshot, '11:21:');
  assert.deepEqual(
    clients[1]?.queries.map(({ sql }) => sql),
    [
      BEGIN_REPEATABLE_READ,
      SNAPSHOT_QUERY,
      READY_VECTOR_PRODUCTS_BATCH_SQL,
      RANKED_KEYWORD_SQL,
      KEYWORD_PRODUCTS_BATCH_SQL,
      'COMMIT',
    ],
  );
  assert.equal(must(clients[1], 'expected client 1').released, 1);
  assert.notEqual(resolution.keywordLists, keywordPhase.lists);
  const authoritativePrices = Object.fromEntries(
    resolution.keywordLists.flatMap(({ hits }) =>
      hits.map(({ product }) => [product.itemCode, product.itemPrice]),
    ),
  );
  assert.deepEqual(authoritativePrices, {
    P1: '20.00',
    C1: '9.00',
    P2: '20.00',
  });
  const vectorPrices = resolution.vectorLists.flatMap(({ products }) =>
    products.map((product) => [product.itemCode, product.itemPrice]),
  );
  assert.deepEqual(vectorPrices, [
    ['P1', '20.00'],
    ['C1', '9.00'],
    ['P2', '20.00'],
  ]);
});

test('unavailable snapshot proof forces conservative same-transaction keyword reread', async () => {
  let keywordCalls = 0;
  const { pool, clients } = fakeRankedKeywordPool((sql) => {
    if (sql === SNAPSHOT_QUERY) return [{ snapshot: null }];
    if (sql === RANKED_KEYWORD_SQL) {
      keywordCalls += 1;
      return [
        { ...productRow('P1', 'oat milk'), phrase_idx: 0 },
        { ...productRow('P2', 'barista oat drink'), phrase_idx: 1 },
      ];
    }
    if (sql === READY_VECTOR_PRODUCTS_BATCH_SQL) {
      return [{ ...productRow('P1', 'oat milk'), phrase_idx: 0, hit_idx: 0 }];
    }
    return [];
  });
  const { logger } = testLogger();
  const catalog = new PgCatalog(pool, logger);

  const keywordPhase = await readLocalKeywordPhase(
    catalog,
    { q: 'oat milk', alternativeQuery: 'barista' },
    scope,
  );
  assert.equal(keywordPhase.snapshot, null);
  const resolution = await resolveLocalVectorPhase(
    catalog,
    keywordPhase,
    new Map([
      ['oat milk', ['9007199254740993']],
      ['barista', []],
    ]),
    scope,
  );

  assert.equal(keywordCalls, 2);
  assert.equal(resolution.reread, true);
  assert.equal(resolution.hydrated, true);
  assert.equal(resolution.snapshot, null);
  assert.deepEqual(
    clients[1]?.queries.map(({ sql }) => sql),
    [
      BEGIN_REPEATABLE_READ,
      SNAPSHOT_QUERY,
      READY_VECTOR_PRODUCTS_BATCH_SQL,
      RANKED_KEYWORD_SQL,
      KEYWORD_PRODUCTS_BATCH_SQL,
      'COMMIT',
    ],
  );
  assert.equal(must(clients[1], 'expected client 1').released, 1);
});

test('zero-hit resolution skips the second transaction and keeps vector lists aligned', async () => {
  const { pool, clients } = fakeRankedKeywordPool((sql) => {
    if (sql === SNAPSHOT_QUERY) return [{ snapshot: '10:20:' }];
    if (sql === RANKED_KEYWORD_SQL) {
      return [
        { ...productRow('P1', 'oat milk'), phrase_idx: 0 },
        { ...productRow('P2', 'barista oat drink'), phrase_idx: 1 },
      ];
    }
    return [];
  });
  const { logger } = testLogger();
  const catalog = new PgCatalog(pool, logger);
  const keywordPhase = await readLocalKeywordPhase(
    catalog,
    { q: 'oat milk', alternativeQuery: 'barista' },
    scope,
  );
  assert.equal(clients.length, 1);

  for (const vectorIds of [
    new Map<string, readonly string[]>([
      ['oat milk', []],
      ['barista', []],
    ]),
    new Map<string, readonly string[]>(),
  ]) {
    const resolution = await resolveLocalVectorPhase(
      catalog,
      keywordPhase,
      vectorIds,
      scope,
    );
    assert.equal(resolution.hydrated, false);
    assert.equal(resolution.reread, false);
    assert.equal(resolution.snapshot, null);
    assert.deepEqual(resolution.keywordLists, keywordPhase.lists);
    assert.deepEqual(resolution.vectorLists, [
      { phrase: 'oat milk', products: [] },
      { phrase: 'barista', products: [] },
    ]);
  }
  assert.equal(
    clients.length,
    1,
    'zero-hit input must not open the hydration transaction',
  );
});

test('readers without optional batch or snapshot methods keep working with conservative fallback', async () => {
  const p1 = storedProduct('shufersal', 'P1', 'oat milk');
  const p2 = storedProduct('shufersal', 'P2', 'barista oat drink');
  const productsByPhrase = new Map<string, StoredProduct[]>([
    ['oat milk', [p1]],
    ['barista', [p2]],
  ]);
  const productsById = new Map<string, StoredProduct>([
    ['1', p1],
    ['2', p2],
  ]);
  const keywordCalls: string[] = [];
  const vectorCalls: Array<{ ids: readonly string[]; scope: CatalogScope }> =
    [];
  let transactions = 0;
  const store: CatalogSnapshotStore = {
    withSnapshot(fn) {
      transactions += 1;
      const reader: VectorCatalogReader = {
        findBySku: () => Promise.resolve([]),
        findNameCandidates: (query) => {
          keywordCalls.push(query);
          return Promise.resolve(productsByPhrase.get(query) ?? []);
        },
        findByDocumentIds: (ids, readerScope) => {
          vectorCalls.push({ ids: [...ids], scope: readerScope });
          return Promise.resolve(
            ids.flatMap((id) => {
              const found = productsById.get(id);
              return found ? [found] : [];
            }),
          );
        },
      };
      return fn(reader);
    },
  };

  const keywordPhase = await readLocalKeywordPhase(
    store,
    { q: 'oat milk', alternativeQuery: 'barista' },
    scope,
  );
  assert.equal(keywordPhase.snapshot, null);
  assert.deepEqual(keywordCalls, ['oat milk', 'barista']);

  const resolution = await resolveLocalVectorPhase(
    store,
    keywordPhase,
    new Map([
      ['oat milk', ['1', 'missing', '1']],
      ['barista', []],
    ]),
    scope,
  );
  assert.equal(transactions, 2);
  assert.equal(resolution.hydrated, true);
  assert.equal(resolution.reread, true);
  assert.equal(resolution.snapshot, null);
  assert.deepEqual(keywordCalls, [
    'oat milk',
    'barista',
    'oat milk',
    'barista',
  ]);
  assert.deepEqual(vectorCalls, [{ ids: ['1', 'missing', '1'], scope }]);
  assert.deepEqual(
    resolution.vectorLists.map(({ phrase }) => phrase),
    ['oat milk', 'barista'],
  );
  assert.deepEqual(
    resolution.vectorLists[0]?.products.map((product) => product.itemCode),
    ['P1', 'P1'],
  );
  assert.deepEqual(resolution.vectorLists[1]?.products, []);

  const minimalReader: CatalogReader = {
    findBySku: () => Promise.resolve([]),
    findNameCandidates: (query) =>
      Promise.resolve(productsByPhrase.get(query) ?? []),
  };
  const legacy = await readSearch(
    minimalReader,
    { queryType: 'name', q: 'oat milk' },
    10,
    scope,
  );
  assert.deepEqual(
    legacy.items.map((item) => item.itemCode),
    ['P1'],
  );
});

test('duplicate hydrated rows still get one fusion vote per list', async () => {
  const p1 = storedProduct('shufersal', 'P1', 'oat milk');
  const p2 = storedProduct('shufersal', 'P2', 'barista oat drink');
  const productsByPhrase = new Map<string, StoredProduct[]>([
    ['oat milk', [p1]],
    ['barista', [p2]],
  ]);
  const productsById = new Map<string, StoredProduct>([
    ['1', p1],
    ['2', p2],
  ]);
  const store: CatalogSnapshotStore = {
    withSnapshot(fn) {
      return fn({
        findBySku: () => Promise.resolve([]),
        findNameCandidates: (query) =>
          Promise.resolve(productsByPhrase.get(query) ?? []),
        findByDocumentIds: (ids) =>
          Promise.resolve(
            ids.flatMap((id) => {
              const found = productsById.get(id);
              return found ? [found] : [];
            }),
          ),
      });
    },
  };
  const keywordPhase = await readLocalKeywordPhase(
    store,
    { q: 'oat milk', alternativeQuery: 'barista' },
    scope,
  );
  const resolution = await resolveLocalVectorPhase(
    store,
    keywordPhase,
    new Map([
      ['oat milk', ['1', '2', '1']],
      ['barista', ['2', '1']],
    ]),
    scope,
  );
  assert.deepEqual(
    resolution.vectorLists.map(({ products }) =>
      products.map((product) => product.itemCode),
    ),
    [
      ['P1', 'P2', 'P1'],
      ['P2', 'P1'],
    ],
  );

  const toRow = (product: StoredProduct): CandidateRow => ({
    chainId: product.chainId,
    sourceId: 'catalog',
    rowId: product.itemCode,
    sourcePriority: 0,
    retailerSku: product.itemCode,
    data: product,
  });
  const vectorRows = resolution.vectorLists.map(({ products }) =>
    products.map(toRow),
  );
  const dedupedRows = resolution.vectorLists.map(({ products }) => {
    const seen = new Set<string>();
    return products
      .filter((product) => {
        const key = JSON.stringify([product.chainId, product.itemCode]);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map(toRow);
  });
  const fused = fuseRankedLists(vectorRows, 10, 60);
  const fusedDeduped = fuseRankedLists(dedupedRows, 10, 60);
  assert.deepEqual(fused, fusedDeduped);
  const p1Group = fused.find((group) => group.rows[0]?.rowId === 'P1');
  assert.ok(p1Group);
  assert.equal(p1Group.score, 1 / 61 + 1 / 62);
  assert.equal(p1Group.rows.length, 1);
});

test('malformed catalog row logs structured error and throws 503 UNAVAILABLE', async () => {
  const { pool } = fakePgPool((sql) => {
    if (sql.includes('item_code = $1')) {
      return [{ chain_id: 'shufersal', item_code: 123 }];
    }
    return [];
  });
  const { logger, transport } = testLogger();
  const catalog = new PgCatalog(pool, logger);

  await assert.rejects(
    catalog.withSnapshot((reader) => reader.findBySku('123', scope)),
    (error: unknown) =>
      error instanceof HttpError &&
      error.statusCode === 503 &&
      error.code === 'UNAVAILABLE' &&
      error.message === 'Database unavailable' &&
      error.retryAfterSeconds === 5,
  );
  const record = transport.records.find(
    (entry) => entry.message === 'Invalid catalog row shape',
  );
  assert.ok(record);
  assert.equal(record.meta.flow, 'search');
  assert.equal(record.meta.step, 'catalog_row_decode');
});
