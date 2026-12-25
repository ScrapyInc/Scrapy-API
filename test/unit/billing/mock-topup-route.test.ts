import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { z } from 'zod';

import { buildApp } from '../../../src/app.ts';
import { CSRF_HEADER, csrfProof } from '../../../src/auth/csrf.ts';
import { generateSessionSecret } from '../../../src/auth/session.ts';
import { sessionCookieName } from '../../../src/auth/session-http.ts';
import type { SqlPool } from '../../../src/db/rows.ts';
import type {
  CreditMutationResult,
  CreditTransactionReason,
  ResolvedSession,
  User,
  UserSession,
} from '../../../src/db/service/types.ts';
import { HttpError } from '../../../src/http/errors.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';
import { createTestConfig } from '../../fixtures/config.ts';
import { must, readError, readJson } from '../../helpers/assert.ts';
import { createStubServiceStore } from '../../helpers/store-stubs.ts';

const NOW = new Date('2026-12-14T10:00:00.000Z');
const PacksFlagSchema = z.object({ mock_topup_enabled: z.boolean() });
const TopUpResponseSchema = z.object({
  developer_id: z.string(),
  previous_balance: z.number(),
  added_credits: z.number(),
  new_balance: z.number(),
  transaction_id: z.string(),
});
const unusedPool: SqlPool = {
  query: () => Promise.reject(new Error('Unexpected pool query')),
  connect: () => Promise.reject(new Error('Unexpected pool connect')),
};

interface MockTopUpHarness {
  app: ReturnType<typeof buildApp>;
  cookieHeader: string;
  csrfToken: string;
  origin: string;
  getBalance: () => number;
  getApplyCalls: () => Array<{
    userId: string;
    amount: number;
    amountCents: number | null;
    reason: CreditTransactionReason;
    referenceId: string | null;
  }>;
}

function makeUser(): User {
  return {
    id: 'user-1',
    email: 'dev@example.com',
    tierId: 'free',
    passwordHash: null,
    securityVersion: 0,
    googleLinkRevision: 0,
    fullName: null,
    avatarUrl: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function makeSession(): UserSession {
  return {
    id: 'session-1',
    userId: 'user-1',
    securityVersion: 0,
    signInMethod: 'password',
    createdAt: NOW,
    lastActivityAt: NOW,
    idleExpiresAt: new Date(NOW.getTime() + 3600_000),
    absoluteExpiresAt: new Date(NOW.getTime() + 86400_000),
    revokedAt: null,
    revocationReason: null,
    deviceLabel: 'Windows',
  };
}

function createHarness(
  options: { mockTopUpEnabled?: boolean; logEnv?: string } = {},
): MockTopUpHarness {
  const config = createTestConfig({
    ...(options.logEnv !== undefined ? { logEnv: options.logEnv } : {}),
    billing: { mockTopUpEnabled: options.mockTopUpEnabled ?? true },
  });
  const secret = generateSessionSecret();
  const user = makeUser();
  const session = makeSession();
  const resolved: ResolvedSession = { session, user };

  let balance = 0;
  const seenRefs = new Map<
    string,
    { amount: number; amountCents: number | null }
  >();
  const applyCalls: Array<{
    userId: string;
    amount: number;
    amountCents: number | null;
    reason: CreditTransactionReason;
    referenceId: string | null;
  }> = [];

  const store = createStubServiceStore({
    resolveSession: () => Promise.resolve(resolved),
    renewSession: () => Promise.resolve(session),
    applyCreditTransaction: (
      userId: string,
      amount: number,
      reason: CreditTransactionReason,
      referenceId: string | null,
      amountCents: number | null = null,
    ): Promise<CreditMutationResult> => {
      applyCalls.push({ userId, amount, amountCents, reason, referenceId });
      if (referenceId !== null) {
        const existing = seenRefs.get(referenceId);
        if (existing) {
          if (
            existing.amount !== amount ||
            existing.amountCents !== amountCents
          ) {
            return Promise.reject(
              new HttpError(
                409,
                'PAYMENT_REFERENCE_CONFLICT',
                'Reference was already used for a different purchase',
              ),
            );
          }
          return Promise.reject(
            new HttpError(
              409,
              'DUPLICATE_TRANSACTION',
              'Duplicate credit transaction',
            ),
          );
        }
        seenRefs.set(referenceId, { amount, amountCents });
      }
      const previousBalance = balance;
      balance += amount;
      return Promise.resolve({
        transaction: {
          id: `tx-${randomUUID()}`,
          userId,
          amount,
          amountCents,
          reason,
          referenceId,
          apiKeyId: null,
          createdAt: NOW,
        },
        previousBalance,
        newBalance: balance,
      });
    },
  });

  const logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();

  const app = buildApp({
    config,
    logger,
    servicePool: unusedPool,
    serviceStore: store,
    now: () => NOW,
  });

  return {
    app,
    cookieHeader: `${sessionCookieName(config.auth)}=${secret}`,
    csrfToken: csrfProof(secret, 'session'),
    origin: config.auth.appOrigin,
    getBalance: () => balance,
    getApplyCalls: () => applyCalls,
  };
}

test('POST /v1/billing/credits/mock-topup returns 401 without a session', async () => {
  const { app } = createHarness();
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/billing/credits/mock-topup',
      payload: { pack_id: 'pack_10usd' },
    });

    assert.equal(response.statusCode, 401);
    assert.equal(readError(response).error.code, 'UNAUTHORIZED');
  } finally {
    await app.close();
  }
});

test('POST /v1/billing/credits/mock-topup returns 403 when CSRF token is missing', async () => {
  const { app, cookieHeader, origin, getApplyCalls } = createHarness();
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/billing/credits/mock-topup',
      headers: {
        cookie: cookieHeader,
        origin,
      },
      payload: { pack_id: 'pack_10usd' },
    });

    assert.equal(response.statusCode, 403);
    assert.equal(readError(response).error.code, 'FORBIDDEN');
    assert.equal(getApplyCalls().length, 0);
  } finally {
    await app.close();
  }
});

test('POST /v1/billing/credits/mock-topup returns 403 MOCK_TOPUP_DISABLED when flag is false', async () => {
  const { app, cookieHeader, csrfToken, origin, getApplyCalls } = createHarness(
    {
      mockTopUpEnabled: false,
    },
  );
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/billing/credits/mock-topup',
      headers: {
        cookie: cookieHeader,
        origin,
        [CSRF_HEADER]: csrfToken,
      },
      payload: { pack_id: 'pack_10usd' },
    });

    assert.equal(response.statusCode, 403);
    assert.equal(readError(response).error.code, 'MOCK_TOPUP_DISABLED');
    assert.equal(getApplyCalls().length, 0);
  } finally {
    await app.close();
  }
});

test('POST /v1/billing/credits/mock-topup is blocked in live production even when enabled and matches GET /v1/billing/packs', async () => {
  const { app, cookieHeader, csrfToken, origin, getApplyCalls } = createHarness(
    {
      logEnv: 'production',
      mockTopUpEnabled: true,
    },
  );
  try {
    const packsResponse = await app.inject({
      method: 'GET',
      url: '/v1/billing/packs',
    });
    assert.equal(packsResponse.statusCode, 200);
    assert.equal(
      readJson(packsResponse, PacksFlagSchema).mock_topup_enabled,
      false,
    );

    const response = await app.inject({
      method: 'POST',
      url: '/v1/billing/credits/mock-topup',
      headers: {
        cookie: cookieHeader,
        origin,
        [CSRF_HEADER]: csrfToken,
      },
      payload: { pack_id: 'pack_10usd' },
    });

    assert.equal(response.statusCode, 403);
    assert.equal(readError(response).error.code, 'MOCK_TOPUP_DISABLED');
    assert.equal(getApplyCalls().length, 0);
  } finally {
    await app.close();
  }
});

test('POST /v1/billing/credits/mock-topup is allowed in staging when explicitly enabled and matches GET /v1/billing/packs', async () => {
  const { app, cookieHeader, csrfToken, origin } = createHarness({
    logEnv: 'staging',
    mockTopUpEnabled: true,
  });
  try {
    const packsResponse = await app.inject({
      method: 'GET',
      url: '/v1/billing/packs',
    });
    assert.equal(packsResponse.statusCode, 200);
    assert.equal(
      readJson(packsResponse, PacksFlagSchema).mock_topup_enabled,
      true,
    );

    const response = await app.inject({
      method: 'POST',
      url: '/v1/billing/credits/mock-topup',
      headers: {
        cookie: cookieHeader,
        origin,
        [CSRF_HEADER]: csrfToken,
      },
      payload: { pack_id: 'pack_10usd' },
    });

    assert.equal(response.statusCode, 200);
  } finally {
    await app.close();
  }
});

test('POST /v1/billing/credits/mock-topup returns 400 INVALID_PACK for unknown pack', async () => {
  const { app, cookieHeader, csrfToken, origin, getApplyCalls } =
    createHarness();
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/billing/credits/mock-topup',
      headers: {
        cookie: cookieHeader,
        origin,
        [CSRF_HEADER]: csrfToken,
      },
      payload: { pack_id: 'unknown-pack' },
    });

    assert.equal(response.statusCode, 400);
    assert.equal(readError(response).error.code, 'INVALID_PACK');
    assert.equal(getApplyCalls().length, 0);
  } finally {
    await app.close();
  }
});

test('POST /v1/billing/credits/mock-topup rejects bad reference_id before calling service', async () => {
  const { app, cookieHeader, csrfToken, origin, getApplyCalls } =
    createHarness();
  const badReferences: unknown[] = [
    '',
    'has space',
    'a'.repeat(129),
    123,
    null,
  ];

  try {
    for (const referenceId of badReferences) {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/billing/credits/mock-topup',
        headers: {
          cookie: cookieHeader,
          origin,
          [CSRF_HEADER]: csrfToken,
        },
        payload: { pack_id: 'pack_10usd', reference_id: referenceId },
      });

      assert.equal(response.statusCode, 400);
      assert.equal(readError(response).error.code, 'INVALID_REFERENCE_ID');
    }
    assert.equal(getApplyCalls().length, 0);
  } finally {
    await app.close();
  }
});

test('POST /v1/billing/credits/mock-topup succeeds when reference_id is omitted and generates mock:<uuid>', async () => {
  const { app, cookieHeader, csrfToken, origin, getApplyCalls, getBalance } =
    createHarness();
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/billing/credits/mock-topup',
      headers: {
        cookie: cookieHeader,
        origin,
        [CSRF_HEADER]: csrfToken,
      },
      payload: { pack_id: 'pack_10usd' },
    });

    assert.equal(response.statusCode, 200);
    const body = readJson(response, TopUpResponseSchema);

    assert.equal(body.developer_id, 'user-1');
    assert.equal(body.previous_balance, 0);
    assert.equal(body.added_credits, 10000);
    assert.equal(body.new_balance, 10000);
    assert.match(body.transaction_id, /^tx-/);
    assert.equal(getBalance(), 10000);

    const calls = getApplyCalls();
    assert.equal(calls.length, 1);
    const call = must(calls[0], 'expected apply call');
    assert.equal(call.reason, 'mock_topup');
    assert.equal(call.amountCents, 1000);
    assert.match(call.referenceId ?? '', /^mock:[0-9a-f-]{36}$/);
  } finally {
    await app.close();
  }
});

test('POST /v1/billing/credits/mock-topup propagates 409 DUPLICATE_TRANSACTION on matching replay and 409 PAYMENT_REFERENCE_CONFLICT on conflicting pack', async () => {
  const { app, cookieHeader, csrfToken, origin, getBalance } = createHarness();
  try {
    const first = await app.inject({
      method: 'POST',
      url: '/v1/billing/credits/mock-topup',
      headers: {
        cookie: cookieHeader,
        origin,
        [CSRF_HEADER]: csrfToken,
      },
      payload: { pack_id: 'pack_10usd', reference_id: 'ui-click:1' },
    });

    assert.equal(first.statusCode, 200);
    assert.equal(getBalance(), 10000);

    const replay = await app.inject({
      method: 'POST',
      url: '/v1/billing/credits/mock-topup',
      headers: {
        cookie: cookieHeader,
        origin,
        [CSRF_HEADER]: csrfToken,
      },
      payload: { pack_id: 'pack_10usd', reference_id: 'ui-click:1' },
    });

    assert.equal(replay.statusCode, 409);
    assert.equal(readError(replay).error.code, 'DUPLICATE_TRANSACTION');
    assert.equal(getBalance(), 10000);

    const conflict = await app.inject({
      method: 'POST',
      url: '/v1/billing/credits/mock-topup',
      headers: {
        cookie: cookieHeader,
        origin,
        [CSRF_HEADER]: csrfToken,
      },
      payload: { pack_id: 'pack_50usd', reference_id: 'ui-click:1' },
    });

    assert.equal(conflict.statusCode, 409);
    assert.equal(readError(conflict).error.code, 'PAYMENT_REFERENCE_CONFLICT');
    assert.equal(getBalance(), 10000);
  } finally {
    await app.close();
  }
});
