import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';

import {
  createPaddleProjector,
  PaddleProjectionConflictError,
} from '../../../src/billing/paddle-projection.ts';
import type {
  PaddleReader,
  PaddleSubscriptionSnapshot,
} from '../../../src/billing/paddle-reader.ts';
import type { PaddleConfig } from '../../../src/config.ts';
import { PgPaddleStore } from '../../../src/db/service/paddle-store.ts';
import type {
  PaddleCheckoutIntent,
  PaddleDowngrade,
  PaddleUpgrade,
  UserSubscription,
} from '../../../src/db/service/types.ts';

const jan = new Date('2026-01-01T00:00:00Z');
const now = new Date('2026-01-15T00:00:00Z');
const feb = new Date('2026-02-01T00:00:00Z');
const mar = new Date('2026-03-01T00:00:00Z');
const userId = 'user';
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
const initial: UserSubscription = {
  userId,
  tierId: 'free',
  environment: null,
  customerId: null,
  subscriptionId: null,
  providerStatus: null,
  paymentId: null,
  paidTierId: null,
  paidFrom: null,
  paidThrough: null,
  accessUntil: null,
  cancellationAt: null,
  reconcileAt: null,
  renewalFailureId: null,
  renewalFailedAt: null,
  projectionVersion: 0,
  updatedAt: jan,
};
const active: UserSubscription = {
  ...initial,
  environment: 'sandbox',
  customerId: 'ctm_a',
  subscriptionId: 'sub_a',
  providerStatus: 'active',
  tierId: 'paid_starter',
  paidTierId: 'paid_starter',
  paymentId: 'txn_checkout',
  paidFrom: jan,
  paidThrough: feb,
  accessUntil: feb,
  reconcileAt: feb,
  projectionVersion: 1,
  updatedAt: now,
};
const checkout: PaddleCheckoutIntent = {
  userId,
  id: 'intent',
  environment: 'sandbox',
  priceId: 'pri_starter',
  customerId: 'ctm_a',
  transactionId: 'txn_checkout',
  providerReference: 'reference',
  createAttemptedAt: jan,
  confirmationPending: true,
  reconcileAt: jan,
  closedAt: null,
  createdAt: jan,
  updatedAt: jan,
};
const snapshot: PaddleSubscriptionSnapshot = {
  environment: 'sandbox',
  customerId: 'ctm_a',
  subscriptionId: 'sub_a',
  status: 'active',
  priceId: 'pri_starter',
  tierId: 'paid_starter',
  billingPeriod: { startsAt: jan, endsAt: feb },
  cancellationAt: null,
  scheduledPauseAt: null,
  pendingDowngrade: null,
  checkout: {
    id: 'txn_checkout',
    customerId: 'ctm_a',
    priceId: 'pri_starter',
    reference: 'reference',
  },
  upgradeReference: null,
  payments: [
    {
      id: 'txn_checkout',
      tierId: 'paid_starter',
      period: { startsAt: jan, endsAt: feb },
      origin: 'api',
    },
  ],
  renewalFailures: [],
};

interface Response {
  rows?: unknown[];
  rowCount?: number;
  error?: Error;
}

function mockProjection({
  responses,
  subscription = snapshot,
  reader,
  at = now,
}: {
  responses: Response[];
  subscription?: PaddleSubscriptionSnapshot;
  reader?: Partial<PaddleReader>;
  at?: Date;
}) {
  const calls: { sql: string; params: unknown[]; connection: string }[] = [];
  const query =
    (connection: string) =>
    async (sql: string, params: unknown[] = []) => {
      calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params, connection });
      const response = responses.shift();
      assert.ok(response, `Unexpected query: ${sql}`);
      if (response.error) throw response.error;
      return { rows: response.rows ?? [], rowCount: response.rowCount ?? 0 };
    };
  const mockPool = {
    query: query('pool'),
    connect: async () => ({
      query: query('transaction'),
      release() {
        return undefined;
      },
    }),
  };
  const projector = createPaddleProjector({
    config,
    store: new PgPaddleStore(mockPool as unknown as Pool),
    reader: {
      environment: 'sandbox',
      readSubscription: async () => subscription,
      readCheckout: async () => ({ canceled: null, subscription }),
      ...reader,
    },
    now: () => at,
  });
  return { projector, calls };
}

test('a completed checkout synchronizes both tier rows and closes the intent in one transaction', async () => {
  const responses = [
    {},
    { rows: [checkout] },
    {},
    {},
    {},
    { rows: [initial] },
    { rows: [checkout] },
    {},
    {},
    { rows: [active] },
    { rowCount: 1 },
    { rows: [{ ...checkout, closedAt: now }] },
    {},
  ];
  const { projector, calls } = mockProjection({ responses });
  assert.deepEqual(
    await projector.reconcileUserSubscription({ userId }),
    active,
  );
  assert.deepEqual(responses, []);
  const tx = calls.filter(({ connection }) => connection === 'transaction');
  assert.equal(tx[0]?.sql, 'BEGIN');
  assert.match(tx[2]!.sql, /FOR UPDATE$/);
  assert.match(
    tx[6]!.sql,
    /^UPDATE user_subscriptions .*WHERE user_id = \$1 AND projection_version = \$2/,
  );
  assert.deepEqual(tx[6]?.params.slice(0, 3), [userId, 0, 'paid_starter']);
  assert.match(tx[7]!.sql, /^UPDATE users SET tier_id/);
  assert.deepEqual(tx[7]?.params, [userId, 'paid_starter']);
  assert.match(tx[8]!.sql, /^UPDATE paddle_checkout_intents SET closed_at/);
  assert.equal(tx[9]?.sql, 'COMMIT');
  assert.ok(
    calls.every(({ sql }) => !/credit_balances|credit_transactions/.test(sql)),
  );
});

test('stale projection versions and failed checkout writes cannot leave a partial tier update', async () => {
  const stale = mockProjection({
    responses: [
      { rows: [active] },
      {},
      {},
      {},
      {},
      { rows: [{ ...active, projectionVersion: 2 }] },
      {},
    ],
  });
  await assert.rejects(
    stale.projector.reconcileUserSubscription({ userId }),
    PaddleProjectionConflictError,
  );
  assert.equal(stale.calls.at(-1)?.sql, 'ROLLBACK');
  assert.ok(stale.calls.every(({ sql }) => !/^UPDATE/.test(sql)));

  const writeFailure = mockProjection({
    responses: [
      {},
      { rows: [checkout] },
      {},
      {},
      {},
      { rows: [initial] },
      { rows: [checkout] },
      {},
      {},
      { rows: [active] },
      { rowCount: 1 },
      {},
      {},
    ],
  });
  await assert.rejects(
    writeFailure.projector.reconcileUserSubscription({ userId }),
    PaddleProjectionConflictError,
  );
  assert.ok(writeFailure.calls.some(({ sql }) => /^UPDATE users/.test(sql)));
  assert.equal(writeFailure.calls.at(-1)?.sql, 'ROLLBACK');
});

test('checkout cannot project an unrelated transaction or a foreign environment', async () => {
  const unmatched = mockProjection({
    responses: [{}, { rows: [checkout] }, {}],
    subscription: {
      ...snapshot,
      checkout: { ...snapshot.checkout!, reference: 'different' },
    },
  });
  assert.equal(
    await unmatched.projector.reconcileUserSubscription({ userId }),
    null,
  );
  assert.equal(unmatched.calls.length, 3);
  await assert.rejects(
    unmatched.projector.reconcileUserSubscription({
      userId,
      environment: 'live',
    }),
    {
      code: 'BILLING_ENVIRONMENT_MISMATCH',
    },
  );
  assert.equal(unmatched.calls.length, 3);
  const foreign = mockProjection({
    responses: [{}, { rows: [checkout] }, {}],
    subscription: { ...snapshot, environment: 'live' },
  });
  await assert.rejects(
    foreign.projector.reconcileUserSubscription({ userId }),
    { code: 'BILLING_ENVIRONMENT_MISMATCH' },
  );
  assert.equal(foreign.calls.length, 3);
});

test('a canceled transaction closes its matching checkout intent without changing the tier', async () => {
  const { projector, calls } = mockProjection({
    responses: [
      {},
      { rows: [checkout] },
      {},
      {},
      {},
      { rows: [initial] },
      { rows: [checkout] },
      { rows: [checkout] },
      {},
    ],
    reader: {
      readCheckout: async () => ({
        canceled: snapshot.checkout,
        subscription: null,
      }),
    },
  });
  assert.equal(await projector.reconcileUserSubscription({ userId }), null);
  assert.ok(
    calls.some(({ sql }) => /^UPDATE paddle_checkout_intents/.test(sql)),
  );
  assert.ok(
    calls.every(
      ({ sql }) =>
        !/^UPDATE (users|user_subscriptions)|credit_balances|credit_transactions/.test(
          sql,
        ),
    ),
  );
  assert.equal(calls.at(-1)?.sql, 'COMMIT');
});

test('a provider-confirmed paid upgrade completes inside the tier update transaction', async () => {
  const upgrade: PaddleUpgrade = {
    userId,
    id: 'upgrade',
    environment: 'sandbox',
    customerId: 'ctm_a',
    subscriptionId: 'sub_a',
    fromPriceId: 'pri_starter',
    toPriceId: 'pri_pro',
    periodStart: jan,
    periodEnd: feb,
    dueNowCents: 4000,
    nextTotalCents: 8000,
    recurringTotalCents: 8000,
    expiresAt: feb,
    status: 'confirming',
    createdAt: now,
    updatedAt: now,
  };
  const upgraded = { ...active, tierId: 'paid_pro', projectionVersion: 2 };
  const { projector, calls } = mockProjection({
    responses: [
      { rows: [active] },
      {},
      {},
      {},
      {},
      { rows: [active] },
      {},
      { rows: [upgrade] },
      { rows: [upgraded] },
      { rowCount: 1 },
      { rows: [{ ...upgrade, status: 'completed' }] },
      {},
    ],
    subscription: {
      ...snapshot,
      tierId: 'paid_pro',
      priceId: 'pri_pro',
      payments: [
        {
          id: 'txn_upgrade',
          tierId: 'paid_pro',
          period: { startsAt: jan, endsAt: feb },
          origin: 'subscription_update',
          upgradeReference: upgrade.id,
        },
      ],
    },
  });
  assert.equal(
    (await projector.reconcileUserSubscription({ userId }))?.tierId,
    'paid_pro',
  );
  assert.deepEqual(calls.at(-3)?.params, [userId, 'paid_pro']);
  assert.match(calls.at(-2)!.sql, /^UPDATE paddle_upgrades/);
  assert.deepEqual(calls.at(-2)?.params, [
    userId,
    upgrade.id,
    'completed',
    'confirming',
  ]);
  assert.equal(calls.at(-1)?.sql, 'COMMIT');
});

test('a downgrade is scheduled while its old period is paid and closed after the new period begins', async () => {
  const downgrade: PaddleDowngrade = {
    id: 'downgrade',
    userId,
    environment: 'sandbox',
    customerId: 'ctm_a',
    subscriptionId: 'sub_a',
    targetPriceId: 'pri_starter',
    effectiveAt: feb,
    requestedAt: now,
    updatedAt: now,
    status: 'confirming',
  };
  const pro = { ...active, tierId: 'paid_pro', paidTierId: 'paid_pro' };
  const scheduled = { ...downgrade, status: 'scheduled' as const };
  const before = mockProjection({
    responses: [
      { rows: [pro] },
      {},
      { rows: [downgrade] },
      {},
      {},
      { rows: [pro] },
      { rows: [downgrade] },
      {},
      { rows: [pro] },
      { rowCount: 1 },
      { rows: [scheduled] },
      {},
    ],
    subscription: {
      ...snapshot,
      pendingDowngrade: {
        requestId: downgrade.id,
        effectiveAt: feb,
        targetTierId: 'paid_starter',
      },
      payments: [],
    },
  });
  assert.equal(
    (await before.projector.reconcileUserSubscription({ userId }))?.tierId,
    'paid_pro',
  );
  assert.deepEqual(before.calls.at(-2)?.params, [
    userId,
    downgrade.id,
    'scheduled',
    'confirming',
  ]);
  const after = mockProjection({
    at: feb,
    responses: [
      { rows: [pro] },
      {},
      { rows: [scheduled] },
      {},
      {},
      { rows: [pro] },
      { rows: [scheduled] },
      {},
      { rows: [active] },
      { rowCount: 1 },
      { rows: [{ ...scheduled, status: 'closed' }] },
      {},
    ],
    subscription: {
      ...snapshot,
      billingPeriod: { startsAt: feb, endsAt: mar },
      payments: [],
    },
  });
  assert.equal(
    (await after.projector.reconcileUserSubscription({ userId }))?.tierId,
    'paid_starter',
  );
  assert.deepEqual(after.calls.at(-3)?.params, [userId, 'paid_starter']);
  assert.deepEqual(after.calls.at(-2)?.params, [
    userId,
    downgrade.id,
    'closed',
    'scheduled',
  ]);
});
