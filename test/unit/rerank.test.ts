import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createCohereReranker,
  rerankProducts,
} from '../../src/search/rerank.ts';
import { fetchInputUrl, must, parseJsonObject } from '../helpers/assert.ts';

const RERANK_KEY = 'fixture-reranker-key-a1b2c3';
const EMBEDDING_KEY = 'fixture-embedding-key-d4e5f6';
const config = {
  model: 'rerank-v5.0-fast',
  apiKey: RERANK_KEY,
  timeoutMs: 500,
};

test('Cohere receives the entire shortlist and maps ranked scores back to the submitted rows', async () => {
  const rerank = createCohereReranker(config, (url, init) => {
    const reqInit = must(init, 'expected fetch init');
    assert.equal(fetchInputUrl(url), 'https://api.cohere.com/v2/rerank');
    assert.equal(reqInit.method, 'POST');
    assert.equal(reqInit.redirect, 'error');
    assert.deepEqual(reqInit.headers, {
      authorization: `Bearer ${RERANK_KEY}`,
      'content-type': 'application/json',
    });
    assert.deepEqual(
      parseJsonObject(typeof reqInit.body === 'string' ? reqInit.body : ''),
      {
        model: config.model,
        query: 'OTLY BRST 1L',
        documents: ['Barista oat milk 1L', 'Oat milk 500 ml'],
      },
    );
    return Promise.resolve(
      Response.json({
        results: [
          { index: 1, relevance_score: 0.9 },
          { index: 0, relevance_score: 0.1 },
        ],
      }),
    );
  });
  assert.deepEqual(
    await rerank('OTLY BRST 1L', ['Barista oat milk 1L', 'Oat milk 500 ml']),
    [0.1, 0.9],
  );
});

test('only the reranker API key is sent to Cohere', async () => {
  const rerank = createCohereReranker(config, (_url, init) => {
    const serialized = JSON.stringify({
      headers: init?.headers,
      body: init?.body,
    });
    assert.equal(serialized.includes(RERANK_KEY), true);
    assert.equal(serialized.includes(EMBEDDING_KEY), false);
    return Promise.resolve(
      Response.json({ results: [{ index: 0, relevance_score: 1 }] }),
    );
  });
  await rerank('oat milk', ['Oat milk 500 ml']);
});

test('Cohere responses with missing or repeated document indexes fail', async () => {
  const first = { index: 0, relevance_score: 0.9 };
  const repeated = { index: 0, relevance_score: 0.1 };
  for (const results of [[first], [first, repeated]]) {
    const rerank = createCohereReranker(config, () =>
      Promise.resolve(Response.json({ results })),
    );
    await assert.rejects(
      rerank('oat milk', ['first', 'second']),
      /Invalid Cohere reranker response/,
    );
  }
});

test('final reranking keeps the winning source row and its own price', async () => {
  const data = {
    itemName: 'Barista oat milk',
    quantity: '1',
    unitQty: 'L',
    itemPrice: '6.90',
  };
  const results = await rerankProducts(
    [
      {
        productKey: 'milk',
        row: {
          chainId: 'a',
          sourceId: 'catalog',
          rowId: '1',
          sourcePriority: 0,
          data,
        },
      },
      {
        productKey: 'milk',
        row: {
          chainId: 'a',
          sourceId: 'live',
          rowId: '2',
          sourcePriority: 1,
          data: { ...data, itemPrice: '7.20' },
        },
      },
    ],
    { q: 'OTLY BRST 1L', alternativeQuery: 'oat milk' },
    (query, passages) => {
      assert.equal(query, 'OTLY BRST 1L\nAlternative wording: oat milk');
      assert.deepEqual(passages, [
        'Barista oat milk\n1 L',
        'Barista oat milk\n1 L',
      ]);
      return Promise.resolve([0.2, 0.8]);
    },
  );
  assert.deepEqual(results, [{ ...data, itemPrice: '7.20', score: 0.8 }]);
});
