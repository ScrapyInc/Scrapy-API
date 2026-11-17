import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildApp } from '../../src/app.ts';
import type { AppConfig } from '../../src/config.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';

test('OpenAPI lists search and refresh and includes auth endpoints with bearer auth', async () => {
  const app = buildApp({
    config: {
      port: 3000,
      host: '0.0.0.0',
      logLevel: 'error',
      logEnv: 'test',
      appVersion: 'test',
      staleAfterHours: 48,
      databaseUrl: 'postgresql://app@127.0.0.1:5432/supermarket_api_test',
      serviceDatabaseUrl: 'postgresql://app@127.0.0.1:5432/supermarket_api_test_service',
      redisUrl: 'redis://localhost:6379',
      apiKeyPepper: 'test-pepper-32-characters-minimum-length',
      githubRepository: '',
      githubWorkflowId: '',
      githubRef: '',
      githubToken: '',
      dbQueryTimeoutMs: 15_000,
      requestTimeoutMs: 30_000,
      searchRateLimitPerMinute: 60,
      refreshRateLimitPerMinute: 5,
      dbConcurrency: 2,
    } satisfies AppConfig,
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
  assert.equal(typeof document.paths['/v1/auth/signup'], 'object');
  assert.equal(typeof document.paths['/v1/auth/login'], 'object');
  assert.equal(typeof document.paths['/v1/auth/keys'], 'object');
  assert.equal(typeof document.paths['/v1/billing/tiers'], 'object');
  assert.equal(typeof document.paths['/v1/billing/credits/topup'], 'object');
  assert.equal(typeof document.paths['/v1/billing/credits/mock-payment'], 'object');
  assert.ok(document.components.securitySchemes);
  assert.equal(document.components.securitySchemes?.bearerAuth?.type, 'http');
  assert.equal(document.components.securitySchemes?.bearerAuth?.scheme, 'bearer');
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
