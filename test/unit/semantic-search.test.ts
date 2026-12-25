import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { QueryEmbedder } from '../../src/search/query-embedder.ts';
import { createSemanticSearch } from '../../src/search/semantic-search.ts';
import {
  fetchInputUrl,
  type JsonObject,
  must,
  parseJsonObject,
} from '../helpers/assert.ts';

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
    body: JsonObject;
    signal?: AbortSignal | null;
  }[] = [];
  const embedded: { phrase: string; signal?: AbortSignal }[] = [];
  const embedQuery: QueryEmbedder = (phrase, signal) => {
    embedded.push({ phrase, ...(signal ? { signal } : {}) });
    return Promise.resolve(vector);
  };
  const search = createSemanticSearch(
    { ...config, similarityThreshold: 0.1 },
    embedQuery,
    (url, init) => {
      calls.push({
        url: fetchInputUrl(url),
        body: parseJsonObject(typeof init?.body === 'string' ? init.body : ''),
        signal: init?.signal,
      });
      return Promise.resolve(
        new Response(
          '{"code":0,"data":[{"primary_key":9007199254740993,"distance":0.3},{"primary_key":"42","distance":0.1},{"primary_key":7,"distance":0.09}]}',
        ),
      );
    },
  );

  assert.deepEqual(await search('oat milk', 'IL'), [
    { documentId: '9007199254740993', similarity: 0.3 },
    { documentId: '42', similarity: 0.1 },
  ]);
  assert.equal(embedded.length, 1);
  const embeddedCall = must(embedded[0], 'expected embedded call');
  assert.equal(embeddedCall.phrase, 'oat milk');
  assert.ok(embeddedCall.signal instanceof AbortSignal);
  assert.equal(calls.length, 1);
  const call = must(calls[0], 'expected zilliz call');
  assert.equal(call.url, 'https://cluster.example/v2/vectordb/entities/search');
  assert.equal(call.signal, embeddedCall.signal);
  assert.equal(call.body.collectionName, 'products');
  assert.equal(call.body.annsField, 'vector');
  assert.equal(call.body.filter, 'country_code == "IL"');
  assert.equal(call.body.limit, 100);
  assert.deepEqual(call.body.searchParams, { metricType: 'COSINE' });
  assert.deepEqual(call.body.data, [vector]);
});

test('negative similarities are accepted without a threshold and the configured top K is sent', async () => {
  const search = createSemanticSearch(
    { ...config, topK: 25 },
    () => Promise.resolve(vector),
    (_url, init) => {
      const body = parseJsonObject(
        typeof init?.body === 'string' ? init.body : '',
      );
      assert.equal(body.annsField, 'vector');
      assert.equal(body.limit, 25);
      assert.deepEqual(body.data, [vector]);
      return Promise.resolve(
        Response.json({ code: 0, data: [{ id: 4, distance: -0.1 }] }),
      );
    },
  );
  assert.deepEqual(await search('oat milk', 'ES'), [
    { documentId: '4', similarity: -0.1 },
  ]);
});

test('a Zilliz API failure is distinguishable from an empty search', async () => {
  const search = createSemanticSearch(
    config,
    () => Promise.resolve(vector),
    () =>
      Promise.resolve(Response.json({ code: 1100, message: 'provider error' })),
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
    () => Promise.reject(new Error('Query embedder returned HTTP 503')),
    () => {
      zillizCalled = true;
      return Promise.reject(new Error('Zilliz must not be called'));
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
  const gate: { release: (() => void) | undefined } = { release: undefined };
  const ready = new Promise<void>((resolve) => {
    gate.release = resolve;
  });
  const embedQuery: QueryEmbedder = async (_phrase, signal) => {
    await ready;
    assert.ok(signal instanceof AbortSignal);
    return vector;
  };
  const search = createSemanticSearch(config, embedQuery, (_url, init) => {
    const body = parseJsonObject(
      typeof init?.body === 'string' ? init.body : '',
    );
    calls.push({
      signal: init?.signal,
      filter: typeof body.filter === 'string' ? body.filter : '',
    });
    return Promise.resolve(Response.json({ code: 0, data: [] }));
  });

  const result = Promise.all([search('oat milk', 'IL'), search('milk', 'ES')]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  must(gate.release, 'expected gate release')();
  const [first, second] = await result;
  assert.deepEqual(first, []);
  assert.deepEqual(second, []);

  assert.equal(calls.length, 2);
  const call0 = must(calls[0], 'call 0');
  const call1 = must(calls[1], 'call 1');
  assert.ok(call0.signal instanceof AbortSignal);
  assert.ok(call1.signal instanceof AbortSignal);
  assert.notEqual(call0.signal, call1.signal);
  const filters = calls.map((call) => call.filter).sort();
  assert.deepEqual(filters, ['country_code == "ES"', 'country_code == "IL"']);
});

test('a Zilliz HTTP error propagates as a search failure', async () => {
  const search = createSemanticSearch(
    config,
    () => Promise.resolve(vector),
    () => Promise.resolve(new Response(null, { status: 503 })),
  );
  await assert.rejects(
    search('oat milk', 'ES'),
    /Semantic search upstream returned HTTP 503/,
  );
});
