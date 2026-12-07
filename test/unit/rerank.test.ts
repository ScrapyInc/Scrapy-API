import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createNvidiaReranker, rerankProducts } from '../../src/search/rerank.ts';

const config = { model: 'nvidia/nemotron-3.5-rerank-1b', nvidiaApiKey: 'fixture-key', timeoutMs: 500 };

test('NVIDIA receives the selected model and remaps unordered scores to the submitted rows', async () => {
  const rerank = createNvidiaReranker(config, async (url, init) => {
    assert.equal(String(url), 'https://ai.api.nvidia.com/v1/retrieval/nvidia/nemotron-3.5-rerank-1b/reranking');
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, config.model);
    assert.deepEqual(body.query, { text: 'OTLY BRST 1L' });
    assert.deepEqual(body.passages, [{ text: 'Barista oat milk 1L' }, { text: 'Oat milk 500 ml' }]);
    return Response.json({ rankings: [{ index: 1, logit: 2 }, { index: 0, logit: -1 }] });
  });
  assert.deepEqual(await rerank('OTLY BRST 1L', ['Barista oat milk 1L', 'Oat milk 500 ml']), [-1, 2]);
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
