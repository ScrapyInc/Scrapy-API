import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { QueryEmbedder } from '../../src/search/query-embedder.ts';
import { createSemanticSearch } from '../../src/search/semantic-search.ts';

const config = {
  zillizUri: 'https://cluster.example',
  zillizToken: 'test-zilliz-token',
  collection: 'products',
  topK: 100,
  timeoutMs: 500,
};

const vector = [0.6, 0.8, 0, 0];

test('vector search sends the query embedding to the single vector field, scopes by country and keeps scores at the threshold', async () => {
  const calls: {
    url: string;
    body: Record<string, unknown>;
    signal?: AbortSignal | null;
  }[] = [];
  const embedded: { phrase: string; signal?: AbortSignal }[] = [];
  const embedQuery: QueryEmbedder = async (phrase, signal) => {
    embedded.push({ phrase, ...(signal ? { signal } : {}) });
    return vector;
  };
  const search = createSemanticSearch(
    { ...config, similarityThreshold: 0.1 },
    embedQuery,
    async (url, init) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body)),
        signal: init?.signal,
      });
      return new Response(
        '{"code":0,"data":[{"primary_key":9007199254740993,"distance":0.3},{"primary_key":"42","distance":0.1},{"primary_key":7,"distance":0.09}]}',
      );
    },
  );

  assert.deepEqual(await search('oat milk', 'IL'), [
    { documentId: '9007199254740993', similarity: 0.3 },
    { documentId: '42', similarity: 0.1 },
  ]);
  assert.equal(embedded.length, 1);
  assert.equal(embedded[0]?.phrase, 'oat milk');
  assert.ok(embedded[0]?.signal instanceof AbortSignal);
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0]?.url,
    'https://cluster.example/v2/vectordb/entities/search',
  );
  assert.equal(calls[0]?.signal, embedded[0]?.signal);
  assert.equal(calls[0]?.body.collectionName, 'products');
  assert.equal(calls[0]?.body.annsField, 'vector');
  assert.equal(calls[0]?.body.filter, 'country_code == "IL"');
  assert.equal(calls[0]?.body.limit, 100);
  assert.deepEqual(calls[0]?.body.searchParams, { metricType: 'COSINE' });
  assert.deepEqual(calls[0]?.body.data, [vector]);
});

test('negative similarities are accepted without a threshold and the configured top K is sent', async () => {
  const search = createSemanticSearch(
    { ...config, topK: 25 },
    async () => vector,
    async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.annsField, 'vector');
      assert.equal(body.limit, 25);
      assert.deepEqual(body.data, [vector]);
      return Response.json({ code: 0, data: [{ id: 4, distance: -0.1 }] });
    },
  );
  assert.deepEqual(await search('oat milk', 'ES'), [
    { documentId: '4', similarity: -0.1 },
  ]);
});

test('a Zilliz API failure is distinguishable from an empty search', async () => {
  const search = createSemanticSearch(
    config,
    async () => vector,
    async () => Response.json({ code: 1100, message: 'provider error' }),
  );
  await assert.rejects(
    search('oat milk', 'ES'),
    /Invalid Zilliz search response/,
  );
});

test('an embedding failure skips Zilliz and propagates the error', async () => {
  let zillizCalled = false;
  const search = createSemanticSearch(
    config,
    async () => {
      throw new Error('Query embedder returned HTTP 503');
    },
    async () => {
      zillizCalled = true;
      throw new Error('Zilliz must not be called');
    },
  );
  await assert.rejects(
    search('oat milk', 'ES'),
    /Query embedder returned HTTP 503/,
  );
  assert.equal(zillizCalled, false);
});

test('concurrent searches are independent: each call uses its own deadline signal and country scope', async () => {
  const calls: { signal: AbortSignal | null | undefined; filter: string }[] =
    [];
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  const embedQuery: QueryEmbedder = async (_phrase, signal) => {
    await ready;
    assert.ok(signal instanceof AbortSignal);
    return vector;
  };
  const search = createSemanticSearch(
    config,
    embedQuery,
    async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      calls.push({ signal: init?.signal, filter: body.filter });
      return Response.json({ code: 0, data: [] });
    },
  );

  const result = Promise.all([search('oat milk', 'IL'), search('milk', 'ES')]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  release();
  const [first, second] = await result;
  assert.deepEqual(first, []);
  assert.deepEqual(second, []);

  assert.equal(calls.length, 2);
  assert.ok(calls[0]?.signal instanceof AbortSignal);
  assert.ok(calls[1]?.signal instanceof AbortSignal);
  assert.notEqual(calls[0]?.signal, calls[1]?.signal);
  const filters = calls.map((call) => call.filter).sort();
  assert.deepEqual(filters, ['country_code == "ES"', 'country_code == "IL"']);
});

test('a Zilliz HTTP error propagates as a search failure', async () => {
  const search = createSemanticSearch(
    config,
    async () => vector,
    async () => {
      return new Response(null, { status: 503 });
    },
  );
  await assert.rejects(
    search('oat milk', 'ES'),
    /Semantic search upstream returned HTTP 503/,
  );
});
