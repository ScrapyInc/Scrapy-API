import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';

import { buildApp } from '../../../src/app.ts';
import { listCreditPacks } from '../../../src/billing/credit-packs.ts';
import type { SqlPool } from '../../../src/db/rows.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';
import { createTestConfig } from '../../fixtures/config.ts';
import { readJson } from '../../helpers/assert.ts';

const PacksResponseSchema = z.object({
  packs: z.array(
    z.object({
      id: z.string(),
      amount_usd: z.number(),
      credits: z.number(),
    }),
  ),
  mock_topup_enabled: z.boolean(),
});

const PacksFlagSchema = z.object({ mock_topup_enabled: z.boolean() });
const unusedPool: SqlPool = {
  query: () => Promise.reject(new Error('Unexpected pool query')),
  connect: () => Promise.reject(new Error('Unexpected pool connect')),
};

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
    servicePool: unusedPool,
  });
}

test('GET /v1/billing/packs is public and returns packs in catalog order with mock_topup_enabled=false by default', async () => {
  const app = createPacksTestApp();

  try {
    const response = await app.inject({
      method: 'GET',
      url: '/v1/billing/packs',
    });
    assert.equal(response.statusCode, 200);

    const body = readJson(response, PacksResponseSchema);

    assert.equal(body.mock_topup_enabled, false);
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

test('GET /v1/billing/packs advertises mock_topup_enabled=true when explicitly enabled in eligible environments', async () => {
  for (const logEnv of ['development', 'local', 'test', 'staging', 'sandbox']) {
    const app = createPacksTestApp(
      createTestConfig({ logEnv, billing: { mockTopUpEnabled: true } }),
    );
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/v1/billing/packs',
      });
      assert.equal(response.statusCode, 200);
      const body = readJson(response, PacksFlagSchema);
      assert.equal(body.mock_topup_enabled, true, logEnv);
    } finally {
      await app.close();
    }
  }
});

test('GET /v1/billing/packs advertises mock_topup_enabled=false in production and ineligible environments even when flagged on', async () => {
  for (const logEnv of ['production', 'PRODUCTION', 'prod', 'live']) {
    const app = createPacksTestApp(
      createTestConfig({ logEnv, billing: { mockTopUpEnabled: true } }),
    );
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/v1/billing/packs',
      });
      assert.equal(response.statusCode, 200);
      const body = readJson(response, PacksFlagSchema);
      assert.equal(body.mock_topup_enabled, false, logEnv);
    } finally {
      await app.close();
    }
  }
});
