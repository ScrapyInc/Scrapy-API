import assert from 'node:assert/strict';
import { test } from 'node:test';

import type pg from 'pg';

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
import { HttpError } from '../../src/http/errors.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import {
  nameCandidatesBatchSql,
  READY_VECTOR_PRODUCTS_BATCH_SQL,
} from '../../src/search/candidates.ts';
import { type CandidateRow, fuseRankedLists } from '../../src/search/fusion.ts';
import type { StoredProduct } from '../../src/search/rank.ts';
import { tokenize } from '../../src/search/score.ts';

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
    async findBySku() {
      return [];
    },
    async findNameCandidates(query) {
      singleCalls.push(query);
      return productsByPhrase.get(query) ?? [];
    },
    async findNameCandidatesBatch(phrases) {
      batchCalls.push(phrases);
      return phrases.map((phrase) => ({
        phrase,
        products: productsByPhrase.get(phrase) ?? [],
      }));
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
    let released = false;
    const pool = {
      async connect() {
        if (phase === 'connect') throw failure;
        return {
          async query() {
            throw failure;
          },
          release() {
            released = true;
          },
        };
      },
    } as unknown as pg.Pool;
    const catalog = new PgCatalog(pool, logger);
    await assert.rejects(
      catalog.withSnapshot(async () => []),
      (error: unknown) =>
        error instanceof HttpError &&
        error.statusCode === 503 &&
        error.message === 'Database unavailable',
    );
    const record = transport.records.find(
      (entry) => entry.meta.databaseCode === failure.code,
    );
    assert.ok(record);
    assert.equal(record.meta.phase, phase);
    assert.equal(
      JSON.stringify(transport.records).includes('private query'),
      false,
    );
    assert.equal(released, phase === 'query');
  });
}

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
  assert.ok(lists[0]!.hits[0]!.score > 0);
  assert.ok(lists[1]!.hits[0]!.score > 0);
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
  params: unknown[] | undefined;
}

interface FakeClientRecord {
  queries: QueryCall[];
  released: number;
}

type FakeQueryHandler = (
  sql: string,
  params: unknown[] | undefined,
) => Record<string, unknown>[] | Promise<Record<string, unknown>[]>;

function fakePgPool(handler: FakeQueryHandler): {
  pool: pg.Pool;
  clients: FakeClientRecord[];
} {
  const clients: FakeClientRecord[] = [];
  const pool = {
    async connect() {
      const record: FakeClientRecord = { queries: [], released: 0 };
      clients.push(record);
      return {
        async query(sql: string, params?: unknown[]) {
          record.queries.push({ sql, params });
          return { rows: await handler(sql, params) };
        },
        release() {
          record.released += 1;
        },
      };
    },
  } as unknown as pg.Pool;
  return { pool, clients };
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
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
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
    const batch = reader.findByDocumentIdsBatch;
    assert.ok(batch);
    return batch.call(reader, requests, scope);
  });

  assert.equal(clients.length, 1);
  assert.deepEqual(
    clients[0]?.queries.map(({ sql }) => sql),
    [BEGIN_REPEATABLE_READ, READY_VECTOR_PRODUCTS_BATCH_SQL, 'COMMIT'],
  );
  assert.equal(clients[0]?.released, 1);
  const params = clients[0]?.queries[1]?.params;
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
  assert.deepEqual(productCodes(groups[0]!.products), [
    ['shufersal', 'P1'],
    ['carrefour', 'C1'],
    ['shufersal', 'P1'],
  ]);
  assert.deepEqual(groups[1]!.products, []);
  assert.deepEqual(productCodes(groups[2]!.products), [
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
    const batch = reader.findByDocumentIdsBatch;
    assert.ok(batch);
    return batch.call(reader, requests, scope);
  });

  assert.deepEqual(
    clients[0]?.queries.map(({ sql }) => sql),
    [BEGIN_REPEATABLE_READ, 'COMMIT'],
  );
  assert.deepEqual(groups, [
    { phrase: 'oat milk', products: [] },
    { phrase: 'barista', products: [] },
  ]);
  assert.equal(clients[0]?.released, 1);
});

test('withSnapshot commits and releases on success, and rolls back and releases on failure', async () => {
  const { logger } = testLogger();
  const success = fakePgPool(() => [{ snapshot: '10:20:' }]);
  const successCatalog = new PgCatalog(success.pool, logger);
  const value = await successCatalog.withSnapshot(async (reader) =>
    reader.readSnapshotIdentity?.(),
  );
  assert.equal(value, '10:20:');
  assert.deepEqual(
    success.clients[0]?.queries.map(({ sql }) => sql),
    [BEGIN_REPEATABLE_READ, SNAPSHOT_QUERY, 'COMMIT'],
  );
  assert.equal(success.clients[0]?.released, 1);

  const failure = fakePgPool(() => []);
  const failureCatalog = new PgCatalog(failure.pool, logger);
  await assert.rejects(
    failureCatalog.withSnapshot(async () => {
      throw new Error('callback failed');
    }),
    (error: unknown) => error instanceof HttpError && error.statusCode === 503,
  );
  assert.deepEqual(
    failure.clients[0]?.queries.map(({ sql }) => sql),
    [BEGIN_REPEATABLE_READ, 'ROLLBACK'],
  );
  assert.equal(failure.clients[0]?.released, 1);

  const httpFailure = new HttpError(400, 'VALIDATION_ERROR', 'bad request');
  await assert.rejects(
    failureCatalog.withSnapshot(async () => {
      throw httpFailure;
    }),
    (error: unknown) => error === httpFailure,
  );
  assert.deepEqual(
    failure.clients[1]?.queries.map(({ sql }) => sql),
    [BEGIN_REPEATABLE_READ, 'ROLLBACK'],
  );
  assert.equal(failure.clients[1]?.released, 1);
});

test('local phases reuse keyword lists when snapshot proof matches and hydrate in one batch statement', async () => {
  const snapshots = ['10:20:', '10:20:'];
  let snapshotCalls = 0;
  let keywordCalls = 0;
  let vectorCalls = 0;
  const { pool, clients } = fakePgPool((sql, params) => {
    if (sql === SNAPSHOT_QUERY)
      return [{ snapshot: snapshots[snapshotCalls++] ?? null }];
    if (sql === nameCandidatesBatchSql(2)) {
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
        { ...productRow('P3', 'oat milk barista'), phrase_idx: 1 },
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
  assert.deepEqual(
    clients[0]?.queries.map(({ sql }) => sql),
    [
      BEGIN_REPEATABLE_READ,
      SNAPSHOT_QUERY,
      nameCandidatesBatchSql(2),
      'COMMIT',
    ],
  );
  assert.equal(clients[0]?.released, 1);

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
  assert.deepEqual(
    clients[1]?.queries.map(({ sql }) => sql),
    [
      BEGIN_REPEATABLE_READ,
      SNAPSHOT_QUERY,
      READY_VECTOR_PRODUCTS_BATCH_SQL,
      'COMMIT',
    ],
  );
  assert.equal(clients[1]?.released, 1);
  assert.deepEqual(clients[1]?.queries[2]?.params, [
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
  const { pool, clients } = fakePgPool((sql) => {
    if (sql === SNAPSHOT_QUERY)
      return [{ snapshot: snapshots[snapshotCalls++] ?? null }];
    if (sql === nameCandidatesBatchSql(2)) {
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
      nameCandidatesBatchSql(2),
      'COMMIT',
    ],
  );
  assert.equal(clients[1]?.released, 1);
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
  const { pool, clients } = fakePgPool((sql) => {
    if (sql === SNAPSHOT_QUERY) return [{ snapshot: null }];
    if (sql === nameCandidatesBatchSql(2)) {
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
      nameCandidatesBatchSql(2),
      'COMMIT',
    ],
  );
  assert.equal(clients[1]?.released, 1);
});

test('zero-hit resolution skips the second transaction and keeps vector lists aligned', async () => {
  const { pool, clients } = fakePgPool((sql) => {
    if (sql === SNAPSHOT_QUERY) return [{ snapshot: '10:20:' }];
    if (sql === nameCandidatesBatchSql(2)) {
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
    async withSnapshot(fn) {
      transactions += 1;
      const reader: VectorCatalogReader = {
        async findBySku() {
          return [];
        },
        async findNameCandidates(query) {
          keywordCalls.push(query);
          return productsByPhrase.get(query) ?? [];
        },
        async findByDocumentIds(ids, readerScope) {
          vectorCalls.push({ ids: [...ids], scope: readerScope });
          return ids.flatMap((id) =>
            productsById.has(id) ? [productsById.get(id)!] : [],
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
    async findBySku() {
      return [];
    },
    async findNameCandidates(query) {
      return productsByPhrase.get(query) ?? [];
    },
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
    async withSnapshot(fn) {
      return fn({
        async findBySku() {
          return [];
        },
        async findNameCandidates(query) {
          return productsByPhrase.get(query) ?? [];
        },
        async findByDocumentIds(ids) {
          return ids.flatMap((id) =>
            productsById.has(id) ? [productsById.get(id)!] : [],
          );
        },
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
