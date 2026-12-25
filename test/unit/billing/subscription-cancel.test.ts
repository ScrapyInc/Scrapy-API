import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createPaddleHttpClient } from '../../../src/billing/paddle-http.ts';
import { PaddleProjectionConflictError } from '../../../src/billing/paddle-projection.ts';
import { createSubscriptionCancellationService } from '../../../src/billing/subscription-cancel.ts';
import type { PaddleConfig } from '../../../src/config.ts';
import type {
  ServiceStore,
  UserSubscription,
} from '../../../src/db/service/types.ts';
import { fetchInputUrl } from '../../helpers/assert.ts';
import {
  createStubPaddleStore,
  createStubServiceReader,
} from '../../helpers/store-stubs.ts';

const now = new Date('2026-04-10T00:00:00Z');
const periodEnd = new Date('2026-05-10T00:00:00Z');
const settings = {
  apiKey: 'test-key',
  clientToken: 'test-token',
  webhookSecret: 'test-secret',
  starterPriceId: 'pri_starter',
  proPriceId: 'pri_pro',
};
const config: PaddleConfig = {
  subscriptionsEnabled: true,
  checkoutEnvironment: 'sandbox',
  sandbox: settings,
};

function createFixture(
  overrides: Partial<UserSubscription> = {},
  paddleConfig = config,
) {
  let row: UserSubscription = {
    userId: 'user',
    tierId: 'paid_starter',
    environment: 'sandbox',
    customerId: 'ctm_a',
    subscriptionId: 'sub_a',
    providerStatus: 'active',
    paymentId: 'txn_a',
    paidTierId: 'paid_starter',
    paidFrom: now,
    paidThrough: periodEnd,
    accessUntil: periodEnd,
    cancellationAt: null,
    renewalFailureId: null,
    renewalFailedAt: null,
    reconcileAt: periodEnd,
    projectionVersion: 1,
    updatedAt: now,
    ...overrides,
  };
  const paddleStore = createStubPaddleStore({
    getSubscriptionByUserId: () => Promise.resolve(row),
    getOpenCheckoutIntent: () => Promise.resolve(null),
    getDowngradeByUserId: () => Promise.resolve(null),
    getUpgradeByUserId: () => Promise.resolve(null),
  });
  const reader = createStubServiceReader({
    findUserById: () => Promise.resolve(null),
    findAllTiers: () => Promise.resolve([]),
  });
  const serviceStore: Pick<ServiceStore, 'withSnapshot'> = {
    withSnapshot: (fn) => fn(reader),
  };
  const calls: string[] = [];
  let projectedCancellationAt = row.cancellationAt;
  let failReconciliationOnce = false;
  const paddleHttp = createPaddleHttpClient('sandbox', settings.apiKey, {
    fetch(url, init) {
      const bodyText = typeof init?.body === 'string' ? init.body : '';
      calls.push(
        `${init?.method ?? ''} ${new URL(fetchInputUrl(url)).pathname} ${bodyText}`,
      );
      projectedCancellationAt = init?.method === 'POST' ? periodEnd : null;
      return Promise.resolve(
        Response.json({
          data: {
            id: 'sub_a',
            customer_id: 'ctm_a',
            status: row.providerStatus ?? 'active',
            items: [{ price: { id: 'pri_starter' }, quantity: 1 }],
            current_billing_period: null,
            scheduled_change: projectedCancellationAt
              ? { action: 'cancel', effective_at: periodEnd.toISOString() }
              : null,
            canceled_at: null,
            next_billed_at: null,
            custom_data: null,
          },
        }),
      );
    },
  });
  const service = createSubscriptionCancellationService({
    config: paddleConfig,
    paddleStore,
    serviceStore,
    paddleHttp,
    now: () => now,
    paddleProjector: {
      reconcileUserSubscription(input) {
        assert.deepEqual(input, { userId: 'user', environment: 'sandbox' });
        if (failReconciliationOnce) {
          failReconciliationOnce = false;
          return Promise.reject(new PaddleProjectionConflictError());
        }
        row = { ...row, cancellationAt: projectedCancellationAt };
        return Promise.resolve(row);
      },
    },
  });
  return {
    service,
    calls,
    conflictOnce() {
      failReconciliationOnce = true;
    },
  };
}

test('cancel schedules at period end for active, trialing, and past_due subscribers', async () => {
  for (const providerStatus of ['active', 'trialing', 'past_due'] as const) {
    const { service, calls } = createFixture({
      providerStatus,
      paidTierId: null,
    });
    const view = await service.cancel('user');
    assert.equal(view.cancellation_at, periodEnd.toISOString());
    assert.equal(view.tier_id, 'paid_starter');
    assert.deepEqual(calls, [
      'POST /subscriptions/sub_a/cancel {"effective_from":"next_billing_period"}',
    ]);
  }
});

test('resume clears scheduled_change and retries an optimistic projection conflict without repeating the mutation', async () => {
  const fixture = createFixture({
    cancellationAt: periodEnd,
  });
  fixture.conflictOnce();
  assert.equal((await fixture.service.resume('user')).cancellation_at, null);
  assert.deepEqual(fixture.calls, [
    'PATCH /subscriptions/sub_a {"scheduled_change":null}',
  ]);
});

test('cancel rejects missing or ineligible subscriptions and already scheduled cancellations', async () => {
  for (const overrides of [
    { subscriptionId: null },
    { providerStatus: 'paused' },
    { providerStatus: 'canceled' },
    { tierId: 'free', paidTierId: null },
    { cancellationAt: periodEnd },
  ] satisfies Partial<UserSubscription>[]) {
    const { service, calls } = createFixture(overrides);
    await assert.rejects(service.cancel('user'), { statusCode: 409 });
    assert.deepEqual(calls, []);
  }
});

test('resume rejects missing cancellations and the exact cancellation boundary', async () => {
  for (const cancellationAt of [null, now]) {
    const { service, calls } = createFixture({ cancellationAt });
    await assert.rejects(service.resume('user'), { statusCode: 409 });
    assert.deepEqual(calls, []);
  }
});

test('both cancellation actions reject disabled subscriptions and environment mismatch before calling Paddle', async () => {
  const disabled = createFixture(
    {},
    { ...config, subscriptionsEnabled: false },
  );
  const mismatched = createFixture({ environment: 'live' });
  for (const action of ['cancel', 'resume'] as const) {
    await assert.rejects(disabled.service[action]('user'), {
      statusCode: 503,
      code: 'BILLING_SUBSCRIPTIONS_DISABLED',
    });
    await assert.rejects(mismatched.service[action]('user'), {
      statusCode: 409,
      code: 'BILLING_ENVIRONMENT_MISMATCH',
    });
  }
  assert.deepEqual(disabled.calls, []);
  assert.deepEqual(mismatched.calls, []);
});
