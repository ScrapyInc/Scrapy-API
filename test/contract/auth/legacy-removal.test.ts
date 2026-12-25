import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildApp } from '../../../src/app.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';
import { openApiDocument } from '../../../src/openapi.ts';
import { createTestConfig } from '../../fixtures/config.ts';
import { readError } from '../../helpers/assert.ts';

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
);

test('B32 JWT login and refresh are gone', async () => {
  const app = buildApp({
    config: createTestConfig(),
    logger: createLoggerFactory({
      level: 'error',
      environment: 'test',
      version: 'test',
      transports: [createMemoryTransport()],
    }).create(),
  });
  for (const url of ['/v1/auth/login', '/v1/auth/refresh']) {
    const response = await app.inject({ method: 'POST', url });
    assert.equal(response.statusCode, 404, url);
    assert.equal(readError(response).error.code, 'NOT_FOUND');
  }
  await app.close();

  const document = JSON.stringify(openApiDocument());
  assert.equal(document.includes('/v1/auth/login'), false);
  assert.equal(document.includes('/v1/auth/refresh'), false);
  assert.equal(document.includes('jwtAuth'), false);

  const schema = readFileSync(
    path.join(root, 'src', 'db', 'service', 'schema.sql'),
    'utf8',
  );
  assert.equal(schema.includes('refresh_token'), false);
  assert.equal(schema.includes('bcrypt'), false);
  const session = readFileSync(
    path.join(root, 'src', 'auth', 'session.ts'),
    'utf8',
  );
  assert.equal(session.includes('bcrypt'), false);
  assert.equal(session.includes('jsonwebtoken'), false);
  assert.equal(session.includes("from 'jose'"), false);
});
