import assert from 'node:assert/strict';
import { test } from 'node:test';

import type {
  PaddleSubscription,
  PaddleTransaction,
} from '../../../src/billing/paddle-http.ts';
import {
  createPaddleReader,
  PADDLE_CHECKOUT_REFERENCE,
  PADDLE_DOWNGRADE_REFERENCE,
  PADDLE_UPGRADE_REFERENCE,
} from '../../../src/billing/paddle-reader.ts';
import type { PaddleConfig } from '../../../src/config.ts';
import type { PaddleDowngrade } from '../../../src/db/service/types.ts';
import { must } from '../../helpers/assert.ts';

const config: PaddleConfig = {
  checkoutEnvironment: 'sandbox',
  subscriptionsEnabled: true,
  sandbox: {
    apiKey: 'test-key',
    clientToken: 'test-client',
    webhookSecret: 'test-secret',
    starterPriceId: 'pri_starter',
    proPriceId: 'pri_pro',
  },
};
const jan = '2026-01-01T00:00:00Z';
const feb = '2026-02-01T02:00:00+02:00';
const mar = '2026-03-01T00:00:00Z';
const items = [{ price: { id: 'pri_starter' }, quantity: 1 }];
const sub: PaddleSubscription = {
  id: 'sub_a',
  customer_id: 'ctm_a',
  status: 'active',
  items,
  current_billing_period: { starts_at: jan, ends_at: feb },
  scheduled_change: null,
  canceled_at: null,
  next_billed_at: feb,
  custom_data: null,
};
const completed: PaddleTransaction = {
  id: 'txn_a',
  customer_id: sub.customer_id,
  subscription_id: sub.id,
  items,
  status: 'completed',
  origin: 'api',
  billing_period: null,
  payments: [],
  custom_data: { [PADDLE_CHECKOUT_REFERENCE]: 'checkout' },
  checkout: null,
  updated_at: jan,
};

function client(
  subscription = sub,
  {
    recent = [completed],
    transaction = completed,
    subscriptions = [subscription],
  } = {},
) {
  return {
    environment: 'sandbox' as const,
    getSubscription: () => Promise.resolve(subscription),
    listSubscriptionsByCustomer: () => Promise.resolve(subscriptions),
    getTransaction: () => Promise.resolve(transaction),
    listTransactions: (filter: { status?: string }) =>
      Promise.resolve(
        recent.filter((row) => !filter.status || row.status === filter.status),
      ),
  };
}

test('reads a checkout transaction and binds the purchase to its authoritative subscription', async () => {
  const reader = createPaddleReader(config, client());
  const { subscription } = await reader.readCheckout({
    transactionId: completed.id,
    customerId: sub.customer_id,
    checkoutReference: 'checkout',
  });
  assert.ok(subscription);
  assert.equal(subscription.subscriptionId, sub.id);
  assert.equal(subscription.tierId, 'paid_starter');
  assert.equal(
    subscription.billingPeriod?.endsAt.toISOString(),
    '2026-02-01T00:00:00.000Z',
  );
  assert.deepEqual(subscription.checkout, {
    id: completed.id,
    customerId: sub.customer_id,
    priceId: 'pri_starter',
    reference: 'checkout',
  });
  assert.deepEqual(
    subscription.payments.map(({ id, period }) => [id, period]),
    [[completed.id, subscription.billingPeriod]],
  );
  const recovered = await reader.readCheckout({
    customerId: sub.customer_id,
    checkoutReference: 'checkout',
  });
  assert.equal(recovered.subscription?.checkout?.id, completed.id);
  await assert.rejects(
    reader.readSubscription({ transactionId: 'txn_other' }),
    /different transaction/,
  );
  await assert.rejects(
    reader.readSubscription({
      customerId: 'ctm_other',
      subscriptionId: sub.id,
    }),
    /Invalid Paddle subscription/,
  );
});

test('canceled checkout evidence is available without a subscription', async () => {
  const transaction = {
    ...completed,
    status: 'canceled' as const,
    subscription_id: null,
  };
  const reader = createPaddleReader(config, client(sub, { transaction }));
  const result = await reader.readCheckout({ transactionId: completed.id });
  assert.equal(result.subscription, null);
  assert.equal(result.canceled?.reference, 'checkout');
});

test('reads only this subscription’s completed payment and first recurring failure attempt', async () => {
  const failed: PaddleTransaction = {
    ...completed,
    id: 'txn_failed',
    status: 'past_due',
    origin: 'subscription_recurring',
    billing_period: { starts_at: feb, ends_at: mar },
    updated_at: '2026-02-04T00:00:00Z',
    payments: [
      { status: 'error', created_at: '2026-02-03T00:00:00Z' },
      { status: 'error', created_at: '2026-02-02T00:00:00Z' },
    ],
  };
  const recent = [
    completed,
    failed,
    { ...failed, id: 'txn_other', subscription_id: 'sub_other' },
  ];
  const reader = createPaddleReader(
    config,
    client({ ...sub, status: 'past_due' }, { recent }),
  );
  const snapshot = await reader.readSubscription({
    customerId: sub.customer_id,
  });
  assert.ok(snapshot);
  assert.deepEqual(
    snapshot.payments.map(({ id }) => id),
    [completed.id],
  );
  assert.equal(snapshot.renewalFailures.length, 1);
  const failure = must(snapshot.renewalFailures[0], 'expected renewal failure');
  assert.equal(failure.id, failed.id);
  assert.equal(failure.failedAt.toISOString(), '2026-02-02T00:00:00.000Z');
});

test('reads native scheduled cancellation and the provider-confirmed next-renewal downgrade', async () => {
  const downgrade: PaddleDowngrade = {
    id: 'downgrade',
    userId: 'user',
    environment: 'sandbox',
    customerId: sub.customer_id,
    subscriptionId: sub.id,
    targetPriceId: 'pri_starter',
    effectiveAt: new Date(feb),
    requestedAt: new Date(jan),
    updatedAt: new Date(jan),
    status: 'confirming',
  };
  const reader = createPaddleReader(
    config,
    client({
      ...sub,
      scheduled_change: { action: 'cancel', effective_at: feb },
      custom_data: { [PADDLE_DOWNGRADE_REFERENCE]: downgrade.id },
    }),
  );
  const snapshot = await reader.readSubscription({
    subscriptionId: sub.id,
    downgrade,
  });
  assert.ok(snapshot);
  assert.deepEqual(snapshot.cancellationAt, new Date(feb));
  assert.deepEqual(snapshot.pendingDowngrade, {
    requestId: downgrade.id,
    effectiveAt: new Date(feb),
    targetTierId: 'paid_starter',
  });
  const unconfirmed = await reader.readSubscription({
    subscriptionId: sub.id,
    downgrade: { ...downgrade, id: 'other' },
  });
  assert.equal(unconfirmed?.pendingDowngrade, null);
});

test('normalizes an upgrade payment with both the new charge and the old price credit', async () => {
  const pro = { price: { id: 'pri_pro' }, quantity: 1 };
  const updated = {
    ...sub,
    items: [pro],
    custom_data: { [PADDLE_UPGRADE_REFERENCE]: 'upgrade' },
  };
  const upgrade: PaddleTransaction = {
    ...completed,
    id: 'txn_upgrade',
    origin: 'subscription_update',
    custom_data: updated.custom_data,
    items: [pro, { price: { id: 'pri_starter' }, quantity: -1 }],
    billing_period: updated.current_billing_period,
  };
  const unrelated = {
    ...upgrade,
    id: 'txn_wrong',
    items: [pro],
    custom_data: null,
  };
  const reader = createPaddleReader(
    config,
    client(updated, { recent: [upgrade, unrelated] }),
  );
  const state = await reader.readSubscription({ subscriptionId: sub.id });
  assert.ok(state);
  assert.equal(state.upgradeReference, 'upgrade');
  assert.deepEqual(
    state.payments.map(({ id, tierId, upgradeReference }) => [
      id,
      tierId,
      upgradeReference,
    ]),
    [['txn_upgrade', 'paid_pro', 'upgrade']],
  );
});

test('rejects ambiguous customer subscriptions and malformed periods', async () => {
  const ambiguous = createPaddleReader(
    config,
    client(sub, { subscriptions: [sub, { ...sub, id: 'sub_b' }] }),
  );
  await assert.rejects(
    ambiguous.readSubscription({ customerId: sub.customer_id }),
    /multiple open subscriptions/,
  );
  const malformed = createPaddleReader(
    config,
    client({
      ...sub,
      current_billing_period: { starts_at: feb, ends_at: jan },
    }),
  );
  await assert.rejects(
    malformed.readSubscription({ subscriptionId: sub.id }),
    /Invalid Paddle billing period/,
  );
});
