import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { SourceBinding } from '../../src/contracts/markets.ts';
import type { VectorCatalogReader } from '../../src/db/catalog.ts';
import { HttpError } from '../../src/http/errors.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { createHybridSearch } from '../../src/search/hybrid-search.ts';
import type { StoredProduct } from '../../src/search/rank.ts';
import { buildRerankPassage } from '../../src/search/rerank.ts';
import { tokenize } from '../../src/search/score.ts';
import { readSearchErrorTrace } from '../../src/search/trace-types.ts';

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
  extra: Record<string, unknown> = {},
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
  { country: 'IL', kind: 'local', adapterId: 'catalog', enabled: true, chainIds: ['shufersal'] },
  { country: 'IL', kind: 'live', adapterId: 'adapter-x', enabled: true },
];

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
      async withSnapshot<T>(fn: (reader: VectorCatalogReader) => Promise<T>): Promise<T> {
        return fn({
          async findBySku() {
            return [];
          },
          async findNameCandidates(phrase) {
            return phrase === 'oat milk' ? [keywordProduct] : [];
          },
          async findByDocumentIds(ids) {
            return ids.includes('doc-1') ? [vectorProduct] : [];
          },
        });
      },
    },
    async searchVectors(phrase) {
      if (phrase === 'oat milk') {
        return [{ documentId: 'doc-1', similarity: 0.91 }];
      }
      return [{ documentId: 'doc-stale', similarity: 0.55 }];
    },
    liveAdapters: new Map([
      [
        'adapter-x',
        {
          timeoutMs: 500,
          async search(_query, country) {
            return [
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
            ];
          },
        },
      ],
    ]),
    async rerank(_query, passages) {
      rerankPassagesSeen.push(...passages);
      return passages.map((text) => {
        if (text.includes('barista')) return 9.5;
        if (text.includes('organic')) return 5.0;
        return 2.0;
      });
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
    { phrase: 'oat milk', rank: 1, chainId: 'shufersal', sku: '200', itemName: 'barista oat drink' },
  ]);
  assert.deepEqual(stageOutputs.keywordHits, [
    { phrase: 'oat milk', rank: 1, chainId: 'shufersal', sku: '100', itemName: 'oat milk unsweetened' },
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
      async withSnapshot<T>(fn: (reader: VectorCatalogReader) => Promise<T>): Promise<T> {
        return fn({
          async findBySku(code) {
            return code === '00123' ? [skuItem] : [];
          },
          async findNameCandidates() {
            return [];
          },
          async findByDocumentIds() {
            return [];
          },
        });
      },
    },
    async searchVectors() {
      return [];
    },
    async rerank() {
      assert.fail('rerank should not run for sku or 0-result searches');
    },
  });

  const localOnly: readonly SourceBinding[] = [
    { country: 'IL', kind: 'local', adapterId: 'catalog', enabled: true, chainIds: ['shufersal'] },
  ];

  const skuOutcome = await search({ queryType: 'sku', q: '00123' }, 'IL', localOnly);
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
  assert.equal(skuOutcome.trace.stageOutputs.finalResults[0]?.sku, '00123');
  assert.equal(skuOutcome.trace.stageOutputs.finalResults[0]?.score, 10000);

  const emptyOutcome = await search({ queryType: 'name', q: 'missing' }, 'IL', localOnly);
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
    { country: 'IL', kind: 'local', adapterId: 'catalog', enabled: true, chainIds: ['shufersal'] },
  ];

  const semanticFail = createHybridSearch({
    logger: makeLogger(),
    chainCap: 6,
    rerankCap: 60,
    resultLimit: 10,
    catalog: {
      async withSnapshot() {
        assert.fail('catalog should not run after semantic failure');
      },
    },
    async searchVectors(phrase) {
      if (phrase === 'alt') {
        throw new Error('zilliz down');
      }
      return [{ documentId: 'doc-1', similarity: 0.8 }];
    },
    async rerank() {
      return [];
    },
  });

  await assert.rejects(
    semanticFail({ queryType: 'name', q: 'oat milk', alternativeQuery: 'alt' }, 'IL', localOnly),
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

  const localDbFail = createHybridSearch({
    logger: makeLogger(),
    chainCap: 6,
    rerankCap: 60,
    resultLimit: 10,
    catalog: {
      async withSnapshot() {
        throw new HttpError(503, 'UNAVAILABLE', 'Database unavailable', undefined, 5);
      },
    },
    async searchVectors() {
      return [{ documentId: 'doc-1', similarity: 0.8 }];
    },
    async rerank() {
      return [];
    },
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
      async withSnapshot<T>(fn: (reader: VectorCatalogReader) => Promise<T>): Promise<T> {
        return fn({
          async findBySku() {
            return [];
          },
          async findNameCandidates() {
            return [kwProduct];
          },
          async findByDocumentIds() {
            return [];
          },
        });
      },
    },
    liveAdapters: new Map([
      [
        'adapter-x',
        {
          timeoutMs: 500,
          async search() {
            throw new Error('upstream boom');
          },
        },
      ],
    ]),
    async rerank() {
      return [];
    },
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

  const rerankFail = createHybridSearch({
    logger: makeLogger(),
    chainCap: 6,
    rerankCap: 60,
    resultLimit: 10,
    catalog: {
      async withSnapshot<T>(fn: (reader: VectorCatalogReader) => Promise<T>): Promise<T> {
        return fn({
          async findBySku() {
            return [];
          },
          async findNameCandidates() {
            return [kwProduct];
          },
          async findByDocumentIds() {
            return [];
          },
        });
      },
    },
    async searchVectors() {
      return [{ documentId: 'doc-1', similarity: 0.77 }];
    },
    async rerank() {
      throw new Error('nvidia 500');
    },
  });

  await assert.rejects(
    rerankFail({ queryType: 'name', q: 'oat milk' }, 'IL', localOnly),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.statusCode, 503);
      const attached = readSearchErrorTrace(error);
      assert.ok(attached);
      assert.equal(attached.errorStage, 'rerank');
      assert.equal(attached.errorCode, 'UNAVAILABLE');
      assert.equal(attached.candidatesScored, 1);
      assert.equal(attached.shortlistCount, 1);
      assert.equal(attached.stageOutputs.vectorRawHits.length, 1);
      assert.equal(attached.stageOutputs.keywordHits.length, 1);
      assert.equal(attached.stageOutputs.fusedResults.length, 1);
      assert.equal(attached.stageOutputs.rerankShortlist.length, 1);
      assert.equal(attached.stageOutputs.rerankShortlist[0]?.passage, buildRerankPassage(kwProduct));
      assert.deepEqual(attached.stageOutputs.finalResults, []);
      return true;
    },
  );
});
