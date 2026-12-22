import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createNvidiaReranker, rerankProducts } from '../../src/search/rerank.ts';

const RERANK_KEY = 'fixture-reranker-key-a1b2c3';
const EMBEDDING_KEY = 'fixture-embedding-key-d4e5f6';
const config = { model: 'nvidia/nemotron-3.5-rerank-1b', apiKey: RERANK_KEY, timeoutMs: 500 };

test('NVIDIA receives the selected model and remaps unordered scores to the submitted rows', async () => {
  const rerank = createNvidiaReranker(config, async (url, init) => {
    assert.equal(String(url), 'https://ai.api.nvidia.com/v1/retrieval/nvidia/nemotron-3.5-rerank-1b/reranking');
    assert.deepEqual(init?.headers, { authorization: `Bearer ${RERANK_KEY}`, 'content-type': 'application/json' });
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, config.model);
    assert.deepEqual(body.query, { text: 'OTLY BRST 1L' });
    assert.deepEqual(body.passages, [{ text: 'Barista oat milk 1L' }, { text: 'Oat milk 500 ml' }]);
    return Response.json({ rankings: [{ index: 1, logit: 2 }, { index: 0, logit: -1 }] });
  });
  assert.deepEqual(await rerank('OTLY BRST 1L', ['Barista oat milk 1L', 'Oat milk 500 ml']), [-1, 2]);
});

test('only the reranker apiKey is sent to NVIDIA; the embedding key never appears', async () => {
  const rerank = createNvidiaReranker(config, async (_url, init) => {
    const serialized = JSON.stringify({ headers: init?.headers, body: init?.body });
    assert.equal(serialized.includes(RERANK_KEY), true);
    assert.equal(serialized.includes(EMBEDDING_KEY), false);
    return Response.json({ rankings: [{ index: 0, logit: 1 }] });
  });
  await rerank('oat milk', ['Oat milk 500 ml']);
});

test('NVIDIA response with a missing or repeated passage index fails', async () => {
  const rerank = createNvidiaReranker(config, async () =>
    Response.json({ rankings: [{ index: 0, logit: 1 }, { index: 0, logit: 2 }] }));
  await assert.rejects(rerank('oat milk', ['first', 'second']), /Invalid NVIDIA reranker response/);
});

test('final reranking keeps the winning source row and its own price', async () => {
  const data = { itemName: 'Barista oat milk', quantity: '1', unitQty: 'L', itemPrice: '6.90' };
  const results = await rerankProducts([
    { productKey: 'milk', row: { chainId: 'a', sourceId: 'catalog', rowId: '1', sourcePriority: 0, data } },
    { productKey: 'milk', row: {
      chainId: 'a', sourceId: 'live', rowId: '2', sourcePriority: 1, data: { ...data, itemPrice: '7.20' },
    } },
  ], { q: 'OTLY BRST 1L', alternativeQuery: 'oat milk' }, async (query, passages) => {
    assert.equal(query, 'OTLY BRST 1L\nAlternative wording: oat milk');
    assert.deepEqual(passages, ['Barista oat milk\n1 L', 'Barista oat milk\n1 L']);
    return [0.2, 0.8];
  });
  assert.deepEqual(results, [{ ...data, itemPrice: '7.20', score: 0.8 }]);
});
