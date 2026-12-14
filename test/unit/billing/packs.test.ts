import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type pg from 'pg';

import { buildApp } from '../../../src/app.ts';
import { listCreditPacks } from '../../../src/billing/credit-packs.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';
import { createTestConfig } from '../../fixtures/config.ts';

const ORIGINAL_MOCK_TOPUP_ENV = process.env.BILLING_MOCK_TOPUP_ENABLED;

afterEach(() => {
  if (ORIGINAL_MOCK_TOPUP_ENV === undefined) {
    delete process.env.BILLING_MOCK_TOPUP_ENABLED;
  } else {
    process.env.BILLING_MOCK_TOPUP_ENABLED = ORIGINAL_MOCK_TOPUP_ENV;
  }
});

function createPacksTestApp() {
  const logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();

  return buildApp({
    config: createTestConfig(),
    logger,
    servicePool: {} as pg.Pool,
  });
}

test('GET /v1/billing/packs is public and returns packs in catalog order with mock_topup_enabled=true by default', async () => {
  delete process.env.BILLING_MOCK_TOPUP_ENABLED;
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

test('GET /v1/billing/packs reflects BILLING_MOCK_TOPUP_ENABLED=false and 0', async () => {
  const app = createPacksTestApp();

  try {
    for (const value of ['false', '0']) {
      process.env.BILLING_MOCK_TOPUP_ENABLED = value;
      const response = await app.inject({ method: 'GET', url: '/v1/billing/packs' });
      assert.equal(response.statusCode, 200);
      const body = response.json<{ mock_topup_enabled: boolean }>();
      assert.equal(body.mock_topup_enabled, false);
    }
  } finally {
    await app.close();
  }
});
