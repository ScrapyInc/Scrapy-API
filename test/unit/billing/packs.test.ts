import assert from 'node:assert/strict';
import { test } from 'node:test';
import type pg from 'pg';

import { buildApp } from '../../../src/app.ts';
import { listCreditPacks } from '../../../src/billing/credit-packs.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';
import { createTestConfig } from '../../fixtures/config.ts';

function createPacksTestApp(config = createTestConfig()) {
  const logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();

  return buildApp({
    config,
    logger,
    servicePool: {} as pg.Pool,
  });
}

test('GET /v1/billing/packs is public and returns packs in catalog order with mock_topup_enabled=true by default', async () => {
  const app = createPacksTestApp();

  try {
    const response = await app.inject({ method: 'GET', url: '/v1/billing/packs' });
    assert.equal(response.statusCode, 200);

    const body = response.json<{
      packs: Array<{ id: string; amount_usd: number; credits: number }>;
      mock_topup_enabled: boolean;
    }>();

    assert.equal(body.mock_topup_enabled, true);
    assert.deepEqual(
      body.packs,
      listCreditPacks().map((pack) => ({
        id: pack.id,
        amount_usd: pack.amountUsd,
        credits: pack.credits,
      })),
    );
  } finally {
    await app.close();
  }
});

test('GET /v1/billing/packs reflects disabled mock top-ups in app config', async () => {
  const app = createPacksTestApp(createTestConfig({ billing: { mockTopUpEnabled: false } }));

  try {
    const response = await app.inject({ method: 'GET', url: '/v1/billing/packs' });
    assert.equal(response.statusCode, 200);
    const body = response.json<{ mock_topup_enabled: boolean }>();
    assert.equal(body.mock_topup_enabled, false);
  } finally {
    await app.close();
  }
});
