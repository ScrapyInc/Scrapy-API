import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createSemanticSearch } from '../../src/search/semantic-search.ts';

const config = {
  embeddingModel: 'nvidia/test-embed',
  nvidiaApiKey: 'test-nvidia-key',
  zillizUri: 'https://cluster.example',
  zillizToken: 'test-zilliz-token',
  collection: 'products',
  dimensions: 768 as const,
  topK: 100,
  timeoutMs: 500,
};

const vector = Array<number>(2048).fill(0);
vector[0] = 3;
vector[1] = 4;
vector[768] = 1;

test('vector search uses query mode, scopes by country and keeps scores at the threshold', async () => {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const search = createSemanticSearch({ ...config, similarityThreshold: 0.1 }, async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    if (calls.length === 1) return Response.json({ data: [{ index: 0, embedding: vector }] });
    return new Response('{"code":0,"data":[{"primary_key":9007199254740993,"distance":0.3},{"primary_key":"42","distance":0.1},{"primary_key":7,"distance":0.09}]}');
  });

  assert.deepEqual(await search('oat milk', 'IL'), [
    { documentId: '9007199254740993', similarity: 0.3 },
    { documentId: '42', similarity: 0.1 },
  ]);
  assert.equal(calls[0]?.url, 'https://integrate.api.nvidia.com/v1/embeddings');
  assert.deepEqual(calls[0]?.body, {
    model: config.embeddingModel,
    input: ['oat milk'],
    input_type: 'query',
    dimensions: 2048,
    encoding_format: 'float',
  });
  assert.equal(calls[1]?.url, 'https://cluster.example/v2/vectordb/entities/search');
  assert.equal(calls[1]?.body.annsField, 'vector768');
  assert.equal(calls[1]?.body.filter, 'country_code == "IL"');
  assert.equal(calls[1]?.body.limit, 100);
  assert.deepEqual(calls[1]?.body.data, [[0.6, 0.8, ...Array<number>(766).fill(0)]]);
});

test('full vector search preserves the publisher dimensions and accepts negative scores without a threshold', async () => {
  const search = createSemanticSearch({ ...config, dimensions: 2048, topK: 25 }, async (url, init) => {
    if (String(url).includes('nvidia')) return Response.json({ data: [{ index: 0, embedding: vector }] });
    const body = JSON.parse(String(init?.body));
    assert.equal(body.annsField, 'vector2048');
    assert.equal(body.limit, 25);
    assert.deepEqual(body.data, [vector]);
    return Response.json({ code: 0, data: [{ id: 4, distance: -0.1 }] });
  });
  assert.deepEqual(await search('oat milk', 'ES'), [{ documentId: '4', similarity: -0.1 }]);
});

test('a Zilliz API failure is distinguishable from an empty search', async () => {
  const search = createSemanticSearch(config, async (url) => {
    if (String(url).includes('nvidia')) return Response.json({ data: [{ index: 0, embedding: vector }] });
    return Response.json({ code: 1100, message: 'provider error' });
  });
  await assert.rejects(search('oat milk', 'ES'), /Invalid Zilliz search response/);
});
