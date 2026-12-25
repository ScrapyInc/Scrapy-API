import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { buildApp } from '../../src/app.ts';
import type { AppConfig } from '../../src/config.ts';
import { BODY_LIMIT_BYTES } from '../../src/http/errors.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { createTestConfig } from '../fixtures/config.ts';
import { must, readError, readJson } from '../helpers/assert.ts';

function testConfig(): AppConfig {
  return createTestConfig({
    logLevel: 'info',
    githubRepository: 'osherz80/Scrapy-API',
    githubWorkflowId: 'refresh.yml',
    githubRef: 'refs/heads/main',
    githubToken: 't'.repeat(24),
  });
}

function appWithLog() {
  const memory = createMemoryTransport();
  const logger = createLoggerFactory({
    level: 'info',
    environment: 'test',
    version: 'test',
    transports: [memory],
  }).create();
  const app = buildApp({ config: testConfig(), logger });
  return { app, memory };
}

const ErrorWithRequestIdSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
  requestId: z.string(),
});

test('GET /health/live reports process liveness only', async () => {
  const { app, memory } = appWithLog();
  const response = await app.inject({ method: 'GET', url: '/health/live' });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(readJson(response, z.object({ status: z.string() })), {
    status: 'ok',
  });
  assert.equal(typeof response.headers['x-request-id'], 'string');
  const requestLog = must(
    memory.records.find((record) => record.message === 'request'),
    'expected request log',
  );
  assert.equal(requestLog.meta.endpoint, 'GET /health/live');
  assert.equal(requestLog.meta.status, 200);
  assert.equal(requestLog.meta.queryType, null);
  assert.equal(requestLog.meta.resultCount, null);
  assert.equal(typeof requestLog.meta.durationMs, 'number');
  assert.equal(requestLog.meta.requestId, response.headers['x-request-id']);
  await app.close();
});

test('unknown routes use the stable error body', async () => {
  const { app } = appWithLog();
  const response = await app.inject({ method: 'GET', url: '/missing' });
  assert.equal(response.statusCode, 404);
  const body = readJson(response, ErrorWithRequestIdSchema);
  assert.equal(body.error.code, 'NOT_FOUND');
  assert.equal(body.error.message, 'Not found');
  assert.equal(body.requestId, response.headers['x-request-id']);
  assert.equal(JSON.stringify(body).includes('stack'), false);
  await app.close();
});

test('malformed JSON is a validation error and oversize bodies are 413', async () => {
  const { app } = appWithLog();
  app.post(
    '/__test/body',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['ok'],
          properties: { ok: { type: 'boolean' } },
        },
      },
    },
    () => Promise.resolve({ ok: true }),
  );

  const malformed = await app.inject({
    method: 'POST',
    url: '/__test/body',
    headers: { 'content-type': 'application/json' },
    payload: '{',
  });
  assert.equal(malformed.statusCode, 400);
  const malformedBody = readError(malformed);
  assert.equal(malformedBody.error.code, 'VALIDATION_ERROR');
  assert.equal(malformedBody.error.message, 'request body must be valid JSON');

  const unknownField = await app.inject({
    method: 'POST',
    url: '/__test/body',
    payload: { ok: true, extra: 1 },
  });
  assert.equal(unknownField.statusCode, 400);
  assert.deepEqual(readError(unknownField).error.details, [{ path: 'extra' }]);

  const oversized = await app.inject({
    method: 'POST',
    url: '/__test/body',
    headers: { 'content-type': 'application/json' },
    payload: `{"ok":true,"blob":"${'x'.repeat(BODY_LIMIT_BYTES)}"}`,
  });
  assert.equal(oversized.statusCode, 413);
  assert.deepEqual(readError(oversized).error, {
    code: 'PAYLOAD_TOO_LARGE',
    message: 'Request body too large',
  });
  await app.close();
});
