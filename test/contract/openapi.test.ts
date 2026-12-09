import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildApp } from '../../src/app.ts';
import { createTestConfig } from '../fixtures/config.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';

test('OpenAPI lists search and refresh with API-key security and no console auth', async () => {
  const app = buildApp({
    config: createTestConfig(),
    logger: createLoggerFactory({
      level: 'error',
      environment: 'test',
      version: 'test',
      transports: [createMemoryTransport()],
    }).create(),
  });
  const response = await app.inject({ method: 'GET', url: '/openapi.json' });
  assert.equal(response.statusCode, 200);
  type Operation = {
    security?: Array<Record<string, string[]>>;
    responses?: Record<string, { headers?: Record<string, unknown>; $ref?: string }>;
  };
  const document = response.json<{
    info: { description: string };
    paths: Record<string, Record<string, Operation>>;
    components: {
      headers?: Record<string, unknown>;
      schemas?: Record<string, unknown>;
      securitySchemes?: Record<string, { type: string; scheme: string }>;
      responses?: Record<string, { headers?: Record<string, unknown> }>;
    };
  }>();
  assert.equal(typeof document.paths['/v1/search'], 'object');
  assert.equal(typeof document.paths['/v1/refreshes'], 'object');
  assert.equal(document.paths['/v1/auth/signup'], undefined);
  assert.equal(document.paths['/v1/auth/login'], undefined);
  assert.equal(document.paths['/v1/auth/refresh'], undefined);
  assert.equal(document.paths['/v1/auth/keys'], undefined);
  assert.equal(typeof document.paths['/v1/billing/tiers'], 'object');
  assert.equal(typeof document.paths['/v1/billing/credits/topup'], 'object');
  assert.equal(typeof document.paths['/v1/billing/credits/mock-payment'], 'object');
  assert.ok(document.components.securitySchemes);
  assert.equal(document.components.securitySchemes?.bearerAuth, undefined);
  assert.equal(document.components.securitySchemes?.apiKeyAuth?.type, 'http');
  assert.equal(document.components.securitySchemes?.apiKeyAuth?.scheme, 'bearer');
  assert.ok(document.components.headers?.['x-payment-mode']);
  assert.ok(document.components.schemas?.MockPaymentResponse);
  assert.equal(
    document.paths['/v1/search']?.get?.responses?.['429']?.$ref,
    '#/components/responses/MeteringLimitExceeded',
  );
  assert.match(document.info.description, /no HTTP credential/);
  assert.match(document.info.description, /metered/);

  const meteredOperations: Array<[path: string, method: string, successStatus: string]> = [
    ['/v1/search', 'get', '200'],
    ['/v1/search/batch', 'post', '200'],
    ['/v1/refreshes', 'post', '202'],
    ['/v1/refreshes/{runId}', 'get', '200'],
    ['/v1/chains', 'get', '200'],
  ];
  for (const [path, method, successStatus] of meteredOperations) {
    const operation = document.paths[path]?.[method];
    assert.ok(operation, `${method.toUpperCase()} ${path} is documented`);
    assert.deepEqual(operation.security, [{ apiKeyAuth: [] }]);
    assert.ok(operation.responses?.[successStatus]?.headers, `${path} success headers`);
    for (const header of ['x-credits-remaining', 'x-tier-cap-remaining', 'x-tier-reset-at']) {
      assert.ok(operation.responses?.[successStatus]?.headers?.[header], `${path} documents ${header}`);
    }
    assert.equal(operation.responses?.['429']?.$ref, '#/components/responses/MeteringLimitExceeded');
  }
  assert.ok(document.components.responses?.MeteringLimitExceeded?.headers?.['retry-after']);
  assert.ok(document.components.responses?.MeteringLimitExceeded?.headers?.['x-payment-mode']);
  await app.close();
});
