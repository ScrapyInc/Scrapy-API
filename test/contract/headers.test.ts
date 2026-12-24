import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildApp } from '../../src/app.ts';
import {
  assertCredentialRequest,
  CREDENTIAL_BODY_LIMIT_BYTES,
  CREDENTIAL_ROUTE_OPTIONS,
} from '../../src/http/credential-request.ts';
import { HttpError } from '../../src/http/errors.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { createTestAuthConfig, createTestConfig } from '../fixtures/config.ts';

function createApp(auth = createTestAuthConfig()) {
  const app = buildApp({
    config: createTestConfig({ auth }),
    logger: createLoggerFactory({
      level: 'error',
      environment: 'test',
      version: 'test',
      transports: [createMemoryTransport()],
    }).create(),
  });

  app.post(
    '/__test/credential',
    {
      ...CREDENTIAL_ROUTE_OPTIONS,
      onRequest: async (request) => {
        assertCredentialRequest(request);
      },
    },
    async () => ({ ok: true }),
  );
  app.post('/__test/global', async () => ({ ok: true }));
  app.get('/__test/ip', async (request) => ({ ip: request.ip }));
  app.get('/__test/error', async () => {
    throw new HttpError(
      409,
      'AUTH_CONTEXT_CHANGED',
      'Authentication context changed',
      [{ path: 'email' }],
    );
  });
  return app;
}

test('API responses carry security headers, request ids, and no framework banner', async () => {
  const app = createApp();
  const response = await app.inject({ method: 'GET', url: '/health/live' });

  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  const csp = String(response.headers['content-security-policy']);
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /base-uri 'none'/);
  assert.match(csp, /form-action 'none'/);
  assert.equal(response.headers['x-powered-by'], undefined);
  assert.ok(response.headers['x-request-id']);
  await app.close();
});

test('credential routes use a 32 KiB body limit without narrowing the global limit', async () => {
  assert.equal(CREDENTIAL_BODY_LIMIT_BYTES, 32 * 1024);
  const app = createApp();

  const credential = await app.inject({
    method: 'POST',
    url: '/__test/credential',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ blob: 'x'.repeat(CREDENTIAL_BODY_LIMIT_BYTES) }),
  });
  assert.equal(credential.statusCode, 413);
  assert.equal(
    credential.json<{ error: { code: string; message: string } }>().error.code,
    'PAYLOAD_TOO_LARGE',
  );
  assert.equal(
    credential.json<{ error: { message: string } }>().error.message,
    'Request body too large',
  );
  assert.equal(
    credential.headers['x-request-id'],
    credential.json<{ requestId: string }>().requestId,
  );

  const global = await app.inject({
    method: 'POST',
    url: '/__test/global',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ blob: 'x'.repeat(40 * 1024) }),
  });
  assert.equal(global.statusCode, 200);

  const tooLargeForGlobal = await app.inject({
    method: 'POST',
    url: '/__test/global',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ blob: 'x'.repeat(65 * 1024) }),
  });
  assert.equal(tooLargeForGlobal.statusCode, 413);
  assert.equal(
    tooLargeForGlobal.json<{ error: { code: string } }>().error.code,
    'PAYLOAD_TOO_LARGE',
  );
  await app.close();
});

test('credential routes reject non-JSON, compressed, and non-UTF-8 bodies', async () => {
  const app = createApp();

  const textPlain = await app.inject({
    method: 'POST',
    url: '/__test/credential',
    headers: { 'content-type': 'text/plain' },
    payload: '{"email":"dev@example.com"}',
  });
  assert.equal(textPlain.statusCode, 415);
  assert.equal(
    textPlain.json<{ error: { code: string; message: string } }>().error.code,
    'UNSUPPORTED_MEDIA_TYPE',
  );
  assert.equal(
    textPlain.json<{ error: { message: string } }>().error.message,
    'Expected uncompressed UTF-8 JSON',
  );

  const compressed = await app.inject({
    method: 'POST',
    url: '/__test/credential',
    headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
    payload: '{"email":"dev@example.com"}',
  });
  assert.equal(compressed.statusCode, 415);
  assert.equal(
    compressed.json<{ error: { code: string } }>().error.code,
    'UNSUPPORTED_MEDIA_TYPE',
  );

  const latin1 = await app.inject({
    method: 'POST',
    url: '/__test/credential',
    headers: { 'content-type': 'application/json; charset=latin1' },
    payload: '{"email":"dev@example.com"}',
  });
  assert.equal(latin1.statusCode, 415);
  assert.equal(
    latin1.json<{ error: { code: string } }>().error.code,
    'UNSUPPORTED_MEDIA_TYPE',
  );

  const utf8 = await app.inject({
    method: 'POST',
    url: '/__test/credential',
    headers: { 'content-type': 'application/json; charset=UTF-8' },
    payload: '{"email":"dev@example.com"}',
  });
  assert.equal(utf8.statusCode, 200);
  await app.close();
});

test('the shared error envelope keeps details and the request id', async () => {
  const app = createApp();
  const response = await app.inject({ method: 'GET', url: '/__test/error' });
  assert.equal(response.statusCode, 409);
  assert.deepEqual(response.json(), {
    error: {
      code: 'AUTH_CONTEXT_CHANGED',
      message: 'Authentication context changed',
      details: [{ path: 'email' }],
    },
    requestId: response.headers['x-request-id'],
  });
  await app.close();
});

test('trustProxy off ignores X-Forwarded-For and on trusts the first hop', async () => {
  const direct = createApp(createTestAuthConfig({ trustProxy: false }));
  const ignored = await direct.inject({
    method: 'GET',
    url: '/__test/ip',
    headers: { 'x-forwarded-for': '203.0.113.9' },
  });
  assert.equal(ignored.json<{ ip: string }>().ip, '127.0.0.1');
  await direct.close();

  const proxied = createApp(createTestAuthConfig({ trustProxy: true }));
  const trusted = await proxied.inject({
    method: 'GET',
    url: '/__test/ip',
    headers: { 'x-forwarded-for': '203.0.113.9' },
  });
  assert.equal(trusted.json<{ ip: string }>().ip, '203.0.113.9');
  await proxied.close();
});
