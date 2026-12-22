import assert from 'node:assert/strict';
import { test } from 'node:test';

import type pg from 'pg';

import { PgCatalog, readRankedKeywordLists, readSearch, type CatalogReader, type CatalogScope } from '../../src/db/catalog.ts';
import { HttpError } from '../../src/http/errors.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { nameCandidatesBatchSql } from '../../src/search/candidates.ts';
import type { StoredProduct } from '../../src/search/rank.ts';
import { tokenize } from '../../src/search/score.ts';

const scope: CatalogScope = { country: 'IL', chainIds: ['carrefour', 'shufersal'] };

function storedProduct(chainId: string, itemCode: string, itemName: string): StoredProduct {
  return {
    chainId,
    itemCode,
    itemName,
    manufactureName: null,
    nameTokens: tokenize(itemName),
  };
}

function trackingReader(productsByPhrase: Map<string, StoredProduct[]>): CatalogReader & {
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
      return phrases.map((phrase) => ({ phrase, products: productsByPhrase.get(phrase) ?? [] }));
    },
  };
  return Object.assign(reader, { singleCalls, batchCalls });
}

for (const phase of ['connect', 'query'] as const) {
  test(`catalog logs a safe database error code on ${phase} failure`, async () => {
    const transport = createMemoryTransport();
    const logger = createLoggerFactory({ level: 'info', environment: 'test', version: 'test', transports: [transport] }).create();
    const failure = Object.assign(new Error('private query and credentials'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' });
    let released = false;
    const pool = {
      async connect() {
        if (phase === 'connect') throw failure;
        return {
          async query() { throw failure; },
          release() { released = true; },
        };
      },
    } as unknown as pg.Pool;
    const catalog = new PgCatalog(pool, logger);
    await assert.rejects(catalog.withSnapshot(async () => []), (error: unknown) =>
      error instanceof HttpError && error.statusCode === 503 && error.message === 'Database unavailable');
    const record = transport.records.find((entry) => entry.meta.databaseCode === failure.code);
    assert.ok(record);
    assert.equal(record.meta.phase, phase);
    assert.equal(JSON.stringify(transport.records).includes('private query'), false);
    assert.equal(released, phase === 'query');
  });
}

test('batch candidate SQL is one parameterized UNION ALL statement without early cutoff', () => {
  const two = nameCandidatesBatchSql(2);
  assert.equal((two.match(/UNION ALL/g) ?? []).length, 1, 'two phrases must share one UNION ALL statement');
  assert.equal(/\bLIMIT\b/i.test(two), false, 'batch candidate SQL must not apply an early cutoff');
  assert.match(two, /FROM public\.products/);
  assert.match(two, /phrase_idx/);
  assert.equal(/normalized_name/.test(two), false);
  assert.equal(/manufacture_name/i.test(two.split('WHERE')[1] ?? ''), false);
  // $1/$2 scoping plus three match params per phrase: 2 + 3 * phraseCount distinct placeholders.
  const placeholders = two.match(/\$\d+/g) ?? [];
  const distinct = new Set(placeholders.map((p) => Number(p.slice(1))));
  assert.equal(distinct.size, 2 + 3 * 2);

  const one = nameCandidatesBatchSql(1);
  assert.equal((one.match(/UNION ALL/g) ?? []).length, 0, 'one phrase produces no UNION ALL');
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
  assert.deepEqual(lists.map(({ phrase }) => phrase), ['oat milk', 'barista']);
  assert.deepEqual(lists.map(({ hits }) => hits.map(({ product }) => [product.chainId, product.itemCode])), [
    [['shufersal', 'B01']],
    [['shufersal', 'B02']],
  ]);
});

test('single phrase and identical alternative run a single lookup', async () => {
  const productsByPhrase = new Map<string, StoredProduct[]>([
    ['oat milk', [storedProduct('shufersal', 'B01', 'oat milk')]],
  ]);
  const reader = trackingReader(productsByPhrase);

  await readRankedKeywordLists(reader, { q: 'oat milk', alternativeQuery: 'oat milk' }, scope);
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

  assert.deepEqual(lists.map(({ phrase }) => phrase), ['oat milk', 'barista']);
  assert.deepEqual(lists.map(({ hits }) => hits.map(({ product }) => [product.chainId, product.itemCode])), [
    [['shufersal', 'B01']],
    [['carrefour', 'B03']],
  ]);
});

test('empty groups keep a per-phrase entry with no products', async () => {
  const reader = trackingReader(new Map<string, StoredProduct[]>());

  const lists = await readRankedKeywordLists(
    reader,
    { q: 'nothing', alternativeQuery: 'also-nothing' },
    scope,
  );

  assert.deepEqual(reader.batchCalls, [['nothing', 'also-nothing']]);
  assert.deepEqual(lists.map(({ phrase, hits }) => [phrase, hits.length]), [
    ['nothing', 0],
    ['also-nothing', 0],
  ]);
});

test('a product matching both phrases appears in each phrase group', async () => {
  const shared = storedProduct('shufersal', 'B01', 'oat milk barista');
  const reader = trackingReader(new Map<string, StoredProduct[]>([
    ['oat milk', [shared]],
    ['barista', [shared]],
  ]));

  const lists = await readRankedKeywordLists(
    reader,
    { q: 'oat milk', alternativeQuery: 'barista' },
    scope,
  );

  assert.equal(lists.length, 2);
  assert.ok(lists.every(({ hits }) => hits.some(({ product }) => product.itemCode === 'B01')));
  // Both groups score the shared product independently with the current scorer.
  assert.ok(lists[0]!.hits[0]!.score > 0);
  assert.ok(lists[1]!.hits[0]!.score > 0);
});

test('batched products do not leak the internal phrase ordinal', async () => {
  const reader = trackingReader(new Map<string, StoredProduct[]>([
    ['oat milk', [storedProduct('shufersal', 'B01', 'oat milk')]],
  ]));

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

  const result = await readSearch(reader, { queryType: 'sku', q: '0123' }, 10, scope);

  assert.equal(reader.singleCalls.length, 0);
  assert.equal(reader.batchCalls.length, 0);
  assert.deepEqual(result.items, []);
  assert.equal(result.candidatesScored, 0);
});

