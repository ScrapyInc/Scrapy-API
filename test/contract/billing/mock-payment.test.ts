import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { buildApp } from '../../../src/app.ts';
import type { MockPaymentService } from '../../../src/billing/mock-payment.ts';
import type { AppConfig } from '../../../src/config.ts';
import { errorBody, HttpError, mapError } from '../../../src/http/errors.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';
import {
  MOCK_PAYMENT_PATH,
  registerMockPayment,
} from '../../../src/routes/billing/mock-payment.ts';
import { readError, readJson, readJsonObject } from '../../helpers/assert.ts';
import { createStubSqlPool } from '../../helpers/store-stubs.ts';
import { createTestConfig } from './helpers.ts';

const ErrorWithRequestIdSchema = z.object({
  error: z.object({ code: z.string() }),
  requestId: z.string(),
});

const DUMMY_POOL = createStubSqlPool();

function testLogger() {
  return createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();
}

function sandboxConfig(): AppConfig {
  return {
    ...createTestConfig(),
    sandboxPayments: {
      enabled: true,
      serviceDatabaseUrl: 'postgresql://app@127.0.0.1:5432/sandbox_db',
    },
  };
}

function createRouteApp(
  service: MockPaymentService,
  keyType: 'live' | 'test' | 'none' = 'test',
) {
  const app = Fastify();
  app.setErrorHandler((error, request, reply) => {
    const mapped = mapError(error);
    return reply.code(mapped.statusCode).send(errorBody(mapped, request.id));
  });
  const requireApiKey = (request: FastifyRequest): Promise<void> => {
    if (keyType !== 'none') {
      request.apiKeyUser = {
        id: 'user-1',
        email: 'sandbox@example.com',
        tier: 'free',
        apiKeyId: 'key-1',
        keyType,
      };
    }
    return Promise.resolve();
  };
  registerMockPayment(app, service, requireApiKey);
  return app;
}

function recordingService(): {
  service: MockPaymentService;
  calls: Array<{ userId: string; packId: string; referenceId: string }>;
} {
  const calls: Array<{ userId: string; packId: string; referenceId: string }> =
    [];
  return {
    calls,
    service: {
      pay(input) {
        calls.push(input);
        return Promise.resolve({
          payment_mode: 'mock',
          reference_id: input.referenceId,
          pack_id: input.packId,
          credits_added: 10000,
          previous_balance: 0,
          new_balance: 10000,
        });
      },
    },
  };
}

test('the mock route is absent unless sandbox payments are enabled with a sandbox pool', async () => {
  const disabled = buildApp({
    config: createTestConfig(),
    logger: testLogger(),
    servicePool: DUMMY_POOL,
  });
  const noPool = buildApp({
    config: sandboxConfig(),
    logger: testLogger(),
    servicePool: DUMMY_POOL,
  });
  const enabled = buildApp({
    config: sandboxConfig(),
    logger: testLogger(),
    servicePool: DUMMY_POOL,
    sandboxServicePool: DUMMY_POOL,
  });
  try {
    for (const app of [disabled, noPool]) {
      const response = await app.inject({
        method: 'POST',
        url: MOCK_PAYMENT_PATH,
        payload: { pack_id: 'pack_10usd', reference_id: 'ref-1' },
      });
      assert.equal(response.statusCode, 404);
      assert.equal(readError(response).error.code, 'NOT_FOUND');
    }

    const response = await enabled.inject({
      method: 'POST',
      url: MOCK_PAYMENT_PATH,
      payload: { pack_id: 'pack_10usd', reference_id: 'ref-1' },
    });
    assert.equal(response.statusCode, 401);
    assert.equal(readError(response).error.code, 'UNAUTHORIZED');
  } finally {
    await Promise.all([disabled.close(), noPool.close(), enabled.close()]);
  }
});

test('the mock route requires a test API key and returns the mock response', async () => {
  const recorder = recordingService();
  const app = createRouteApp(recorder.service);
  try {
    const response = await app.inject({
      method: 'POST',
      url: MOCK_PAYMENT_PATH,
      payload: { pack_id: 'pack_10usd', reference_id: 'ref-1' },
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(readJsonObject(response), {
      payment_mode: 'mock',
      reference_id: 'ref-1',
      pack_id: 'pack_10usd',
      credits_added: 10000,
      previous_balance: 0,
      new_balance: 10000,
    });
    assert.deepEqual(recorder.calls, [
      { userId: 'user-1', packId: 'pack_10usd', referenceId: 'ref-1' },
    ]);
  } finally {
    await app.close();
  }

  const liveKeyApp = createRouteApp(recorder.service, 'live');
  try {
    const response = await liveKeyApp.inject({
      method: 'POST',
      url: MOCK_PAYMENT_PATH,
      payload: { pack_id: 'pack_10usd', reference_id: 'ref-1' },
    });
    assert.equal(response.statusCode, 403);
    assert.equal(readError(response).error.code, 'TEST_KEY_REQUIRED');
    assert.equal(recorder.calls.length, 1);
  } finally {
    await liveKeyApp.close();
  }
});

test('the mock route validates its body before calling the service', async () => {
  const recorder = recordingService();
  const app: FastifyInstance = createRouteApp(recorder.service);
  try {
    for (const [payload, code] of [
      [{ reference_id: 'ref-1' }, 'INVALID_PACK'],
      [{ pack_id: 'pack_10usd' }, 'INVALID_REFERENCE_ID'],
    ] as const) {
      const response = await app.inject({
        method: 'POST',
        url: MOCK_PAYMENT_PATH,
        payload,
      });
      assert.equal(response.statusCode, 400);
      assert.equal(readError(response).error.code, code);
    }
    assert.equal(recorder.calls.length, 0);
  } finally {
    await app.close();
  }
});

test('the mock route preserves simulator errors in the shared error envelope', async () => {
  const failing: MockPaymentService = {
    pay() {
      return Promise.reject(
        new HttpError(402, 'PAYMENT_DECLINED', 'Mock payment was declined'),
      );
    },
  };
  const app = createRouteApp(failing);
  try {
    const response = await app.inject({
      method: 'POST',
      url: MOCK_PAYMENT_PATH,
      payload: { pack_id: 'pack_10usd', reference_id: 'decline_ref-1' },
    });
    assert.equal(response.statusCode, 402);
    const body = readJson(response, ErrorWithRequestIdSchema);
    assert.equal(body.error.code, 'PAYMENT_DECLINED');
    assert.ok(body.requestId);
  } finally {
    await app.close();
  }
});
