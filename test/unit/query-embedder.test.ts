import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createGeminiQueryEmbedder } from '../../src/search/query-embedder.ts';

const config = {
  model: 'gemini-embedding-2',
  apiKey: 'test-gemini-key',
  dimensions: 4,
  timeoutMs: 500,
};

const HEBREW_QUERY = 'חלב תנובה 3%';
const values = [3, 4, 0, 0];

function embeddingResponse(embedding: unknown): Response {
  return Response.json({ embedding: { values: embedding } });
}

test('gemini-embedding-2 omits taskType and wraps the query with the search-result prefix', async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const embed = createGeminiQueryEmbedder(config, async (url, init) => {
    calls.push({ url: String(url), init });
    return embeddingResponse(values);
  });

  const result = await embed(HEBREW_QUERY);

  assert.equal(calls.length, 1);
  assert.equal(
    calls[0]?.url,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-2:embedContent',
  );
  assert.ok(
    !calls[0]!.url.includes(config.apiKey),
    'API key must not appear in the URL',
  );
  const headers = calls[0]?.init?.headers as Record<string, string>;
  assert.equal(headers['x-goog-api-key'], config.apiKey);
  assert.equal(headers['content-type'], 'application/json');
  assert.equal(calls[0]?.init?.method, 'POST');
  assert.equal(calls[0]?.init?.redirect, 'error');
  assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), {
    model: 'models/gemini-embedding-2',
    content: {
      parts: [{ text: `task: search result | query: ${HEBREW_QUERY}` }],
    },
    outputDimensionality: 4,
  });
  assert.equal(result.length, 4);
  assert.ok(Math.abs(Math.hypot(...result) - 1) < 1e-12);
  assert.deepEqual([...result], [0.6, 0.8, 0, 0]);
});

test('gemini-embedding-001 sends the raw query with RETRIEVAL_QUERY taskType', async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const embed = createGeminiQueryEmbedder(
    { ...config, model: 'gemini-embedding-001' },
    async (url, init) => {
      calls.push({ url: String(url), init });
      return embeddingResponse(values);
    },
  );

  await embed(HEBREW_QUERY);

  assert.equal(
    calls[0]?.url,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent',
  );
  assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), {
    model: 'models/gemini-embedding-001',
    content: { parts: [{ text: HEBREW_QUERY }] },
    taskType: 'RETRIEVAL_QUERY',
    outputDimensionality: 4,
  });
});

test('honors a caller-provided AbortSignal and otherwise applies the configured timeout', async () => {
  const controller = new AbortController();
  const signals: (AbortSignal | null | undefined)[] = [];
  const embed = createGeminiQueryEmbedder(config, async (_url, init) => {
    signals.push(init?.signal);
    return embeddingResponse(values);
  });

  await embed(HEBREW_QUERY, controller.signal);
  await embed(HEBREW_QUERY);

  assert.equal(signals[0], controller.signal);
  assert.ok(signals[1] instanceof AbortSignal);
  assert.notEqual(signals[1], controller.signal);
});

test('uses the configured baseUrl override', async () => {
  const calls: string[] = [];
  const embed = createGeminiQueryEmbedder(
    { ...config, baseUrl: 'https://gemini.internal.example/v1beta/' },
    async (url) => {
      calls.push(String(url));
      return embeddingResponse(values);
    },
  );

  await embed(HEBREW_QUERY);

  assert.equal(
    calls[0],
    'https://gemini.internal.example/v1beta/models/gemini-embedding-2:embedContent',
  );
});

test('non-2xx responses cancel the body and throw an error carrying only the HTTP status', async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start() {
      return undefined;
    },
    cancel() {
      cancelled = true;
    },
  });
  const embed = createGeminiQueryEmbedder(
    config,
    async () => new Response(body, { status: 403, statusText: 'Forbidden' }),
  );

  const error = await embed(HEBREW_QUERY).then(
    () => {
      throw new Error('expected rejection');
    },
    (caught: unknown) => caught as Error,
  );

  assert.equal(cancelled, true);
  assert.match(error.message, /403/);
  assert.ok(
    !error.message.includes(config.apiKey),
    'error must not leak the API key',
  );
  assert.ok(
    !error.message.includes('Forbidden'),
    'error must not leak the upstream body or status text',
  );
});

test('rejects an embedding with the wrong width', async () => {
  const embed = createGeminiQueryEmbedder(config, async () =>
    embeddingResponse([1, 2, 3]),
  );
  await assert.rejects(embed(HEBREW_QUERY), /Invalid Gemini query embedding/);
});

test('rejects nonnumeric embedding values', async () => {
  const embed = createGeminiQueryEmbedder(config, async () =>
    embeddingResponse([1, '2', 3, 4]),
  );
  await assert.rejects(embed(HEBREW_QUERY), /Invalid Gemini query embedding/);
});

test('rejects nonfinite embedding values', async () => {
  for (const bad of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ]) {
    const embed = createGeminiQueryEmbedder(config, async () =>
      embeddingResponse([1, bad, 3, 4]),
    );
    await assert.rejects(embed(HEBREW_QUERY), /Invalid Gemini query embedding/);
  }
});

test('rejects values that overflow float32', async () => {
  const embed = createGeminiQueryEmbedder(config, async () =>
    embeddingResponse([1, 4e38, 3, 4]),
  );
  await assert.rejects(embed(HEBREW_QUERY), /Invalid Gemini query embedding/);
});

test('rejects the zero vector', async () => {
  const embed = createGeminiQueryEmbedder(config, async () =>
    embeddingResponse([0, 0, 0, 0]),
  );
  await assert.rejects(embed(HEBREW_QUERY), /Invalid Gemini query embedding/);
});

test('rejects a malformed response payload', async () => {
  const embed = createGeminiQueryEmbedder(config, async () =>
    Response.json({ embedding: {} }),
  );
  await assert.rejects(embed(HEBREW_QUERY), /Invalid Gemini query embedding/);
});
