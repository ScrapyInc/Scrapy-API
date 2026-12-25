import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import pg from 'pg';

import { createPaddleProjector } from '../../src/billing/paddle-projection.ts';
import { runBillingWorkerTick } from '../../src/billing/paddle-worker.ts';
import type { SubscriptionProjection } from '../../src/db/service/paddle-store.ts';
import { PgPaddleStore } from '../../src/db/service/paddle-store.ts';
import { must } from '../helpers/assert.ts';
import { localTestDatabase, stopLocalTestDatabase } from './postgres-server.ts';

let pool: pg.Pool | undefined;
let store: PgPaddleStore;
const schema = readFileSync(
  new URL('../../src/db/service/schema.sql', import.meta.url),
  'utf8',
);

before(async () => {
  pool = new pg.Pool({ connectionString: await localTestDatabase() });
  await pool.query(schema);
  store = new PgPaddleStore(pool);
});

after(async () => {
  try {
    await pool?.end();
  } finally {
    await stopLocalTestDatabase();
  }
});

function getPool(): pg.Pool {
  return must(pool, 'test pool not initialized');
}

async function createUser(tierId = 'free'): Promise<string> {
  const id = randomUUID();
  await getPool().query(
    'INSERT INTO users (id, email, tier_id) VALUES ($1, $2, $3)',
    [id, `${id}@example.com`, tierId],
  );
  return id;
}

function paidProjection(): SubscriptionProjection {
  return {
    tierId: 'paid_starter',
    environment: 'sandbox',
    customerId: 'ctm_projection',
    subscriptionId: 'sub_projection',
    providerStatus: 'active',
    paymentId: 'txn_projection',
    paidTierId: 'paid_starter',
    paidFrom: new Date('2026-01-01T00:00:00Z'),
    paidThrough: new Date('2026-02-01T00:00:00Z'),
    accessUntil: new Date('2026-02-01T00:00:00Z'),
    cancellationAt: null,
    renewalFailureId: null,
    renewalFailedAt: null,
    reconcileAt: new Date('2026-02-01T00:00:00Z'),
  };
}

test('schema reapplies without losing subscription rows or constraints', async () => {
  const userId = await createUser('paid_pro');
  const initial = await store.ensureSubscriptionRow(userId);
  assert.equal(initial.tierId, 'paid_pro');
  await getPool().query(schema);
  assert.deepEqual(await store.ensureSubscriptionRow(userId), initial);
  await assert.rejects(
    getPool().query(
      "UPDATE user_subscriptions SET environment = 'production' WHERE user_id = $1",
      [userId],
    ),
    { code: '23514' },
  );
  await assert.rejects(
    getPool().query(
      "UPDATE user_subscriptions SET provider_status = 'pending' WHERE user_id = $1",
      [userId],
    ),
    { code: '23514' },
  );
  await assert.rejects(
    getPool().query(
      "UPDATE user_subscriptions SET payment_id = 'txn_partial' WHERE user_id = $1",
      [userId],
    ),
    { code: '23514', constraint: 'user_subscriptions_paid_period_check' },
  );
  await assert.rejects(
    getPool().query(
      `UPDATE user_subscriptions SET payment_id = 'txn_invalid', paid_tier_id = 'paid_pro',
         paid_from = now(), paid_through = now() WHERE user_id = $1`,
      [userId],
    ),
    { code: '23514', constraint: 'user_subscriptions_paid_period_check' },
  );
  await getPool().query('DELETE FROM users WHERE id = $1', [userId]);
  assert.equal(await store.getSubscriptionByUserId(userId), null);
});

test('customer and subscription IDs are unique within each Paddle environment', async () => {
  const [sandboxUser, liveUser] = await Promise.all([
    createUser(),
    createUser(),
  ]);
  await getPool().query(
    `INSERT INTO user_subscriptions (user_id, environment, customer_id, subscription_id)
     VALUES ($1, 'sandbox', 'ctm_shared', 'sub_shared'), ($2, 'live', 'ctm_shared', 'sub_shared')`,
    [sandboxUser, liveUser],
  );

  const competingUser = await createUser();
  await store.ensureSubscriptionRow(competingUser);
  await assert.rejects(
    getPool().query(
      "UPDATE user_subscriptions SET environment = 'sandbox', customer_id = 'ctm_shared' WHERE user_id = $1",
      [competingUser],
    ),
    { code: '23505', constraint: 'user_subscriptions_customer_unique' },
  );
  await assert.rejects(
    getPool().query(
      "UPDATE user_subscriptions SET environment = 'live', subscription_id = 'sub_shared' WHERE user_id = $1",
      [competingUser],
    ),
    { code: '23505', constraint: 'user_subscriptions_subscription_unique' },
  );
  assert.equal(
    (await store.findSubscriptionByCustomerId('sandbox', 'ctm_shared'))?.userId,
    sandboxUser,
  );
  assert.equal(
    (await store.findSubscriptionBySubscriptionId('live', 'sub_shared'))
      ?.userId,
    liveUser,
  );
});

test('only one checkout stays open per user and provider transaction IDs remain unique', async () => {
  const userId = await createUser();
  const otherUserId = await createUser();
  const now = new Date('2026-01-01T00:00:00Z');
  const input = {
    userId,
    environment: 'sandbox' as const,
    priceId: 'pri_starter',
    reconcileAt: now,
  };
  const intents = await Promise.all([
    store.createCheckoutIntent({ ...input, providerReference: randomUUID() }),
    store.createCheckoutIntent({ ...input, providerReference: randomUUID() }),
  ]);
  const openIntents = intents.filter((intent) => intent !== null);
  assert.equal(openIntents.length, 1);
  const [open] = openIntents;
  assert.ok(open);

  assert.equal((await store.getOpenCheckoutIntent(userId))?.id, open.id);
  assert.deepEqual(await store.listDueCheckoutIntentReconciliations(now, 10), [
    open,
  ]);
  assert.equal(
    await store.updateCheckoutIntent(otherUserId, open.id, {
      confirmationPending: true,
    }),
    null,
  );
  const bound = await store.updateCheckoutIntent(userId, open.id, {
    transactionId: 'txn_once',
    confirmationPending: true,
    reconcileAt: null,
  });
  assert.equal(bound?.confirmationPending, true);
  assert.equal(bound.reconcileAt, null);
  assert.equal(
    (
      await store.closeCheckoutIntent(userId, open.id, now)
    )?.closedAt?.getTime(),
    now.getTime(),
  );
  assert.equal(
    await store.updateCheckoutIntent(userId, open.id, {
      customerId: 'ctm_late',
    }),
    null,
  );

  const next = await store.createCheckoutIntent({
    ...input,
    providerReference: randomUUID(),
  });
  assert.ok(next);
  await assert.rejects(
    store.updateCheckoutIntent(userId, next.id, { transactionId: 'txn_once' }),
    { code: '23505', constraint: 'paddle_checkout_intents_transaction_unique' },
  );
  assert.deepEqual(await store.listDueCheckoutIntentReconciliations(now, 10), [
    next,
  ]);
});

test('upgrade and downgrade constraints and status guards apply to persisted changes', async () => {
  const userId = await createUser();
  const now = new Date('2026-01-01T00:00:00Z');
  const periodEnd = new Date('2026-02-01T00:00:00Z');
  const common = {
    userId,
    environment: 'sandbox' as const,
    customerId: 'ctm_changes',
    subscriptionId: 'sub_changes',
  };
  const upgrade = {
    ...common,
    id: randomUUID(),
    fromPriceId: 'pri_starter',
    toPriceId: 'pri_pro',
    periodStart: now,
    periodEnd,
    expiresAt: now,
    dueNowCents: 0,
    nextTotalCents: 8000,
    recurringTotalCents: 8000,
    status: 'quoted' as const,
  };
  for (const field of [
    'dueNowCents',
    'nextTotalCents',
    'recurringTotalCents',
  ]) {
    await assert.rejects(store.upsertUpgrade({ ...upgrade, [field]: -1 }), {
      code: '23514',
    });
  }
  assert.equal((await store.upsertUpgrade(upgrade)).dueNowCents, 0);
  assert.equal((await store.getUpgradeByUserId(userId))?.id, upgrade.id);
  assert.equal(
    await store.updateUpgradeStatus(
      userId,
      upgrade.id,
      'completed',
      'confirming',
    ),
    null,
  );
  assert.equal(
    (
      await store.updateUpgradeStatus(
        userId,
        upgrade.id,
        'confirming',
        'quoted',
      )
    )?.status,
    'confirming',
  );

  const downgrade = {
    ...common,
    id: randomUUID(),
    targetPriceId: 'pri_starter',
    effectiveAt: periodEnd,
    requestedAt: now,
    status: 'confirming' as const,
  };
  await store.upsertDowngrade(downgrade);
  assert.equal((await store.getDowngradeByUserId(userId))?.id, downgrade.id);
  assert.equal(
    await store.updateDowngradeStatus(userId, randomUUID(), 'scheduled'),
    null,
  );
  assert.equal(
    (
      await store.updateDowngradeStatus(
        userId,
        downgrade.id,
        'scheduled',
        'confirming',
      )
    )?.status,
    'scheduled',
  );
  await assert.rejects(
    getPool().query(
      "UPDATE paddle_downgrades SET status = 'unknown' WHERE user_id = $1",
      [userId],
    ),
    { code: '23514' },
  );
});

test('a projection updates both tiers atomically and only one writer can use a version', async () => {
  const userId = await createUser();
  const projection = paidProjection();

  await assert.rejects(
    store.withUserSubscriptionLock(
      userId,
      async (subscription, lockedStore) => {
        const applied = await lockedStore.applyProjectedSubscription(
          userId,
          subscription.projectionVersion,
          projection,
        );
        assert.equal(applied?.tierId, 'paid_starter');
        assert.equal(
          (await lockedStore.getSubscriptionByUserId(userId))
            ?.projectionVersion,
          1,
        );
        assert.equal(await store.getSubscriptionByUserId(userId), null);
        const { rows } = await getPool().query<{ tier_id: string }>(
          'SELECT tier_id FROM users WHERE id = $1',
          [userId],
        );
        assert.equal(must(rows[0], 'expected user tier row').tier_id, 'free');
        throw new Error('abort transaction');
      },
    ),
    /abort transaction/,
  );

  assert.equal(await store.getSubscriptionByUserId(userId), null);
  await store.ensureSubscriptionRow(userId);
  await store.withUserSubscriptionLock(userId, async () => {
    await assert.rejects(
      getPool().query(
        'SELECT user_id FROM user_subscriptions WHERE user_id = $1 FOR UPDATE NOWAIT',
        [userId],
      ),
      { code: '55P03' },
    );
  });

  const writes = await Promise.all([
    store.applyProjectedSubscription(userId, 0, projection),
    store.applyProjectedSubscription(userId, 0, {
      ...projection,
      tierId: 'paid_pro',
    }),
  ]);

  const committed = writes.filter((row) => row !== null);
  assert.equal(committed.length, 1);
  const winningRow = must(committed[0], 'expected winning subscription row');
  assert.equal(winningRow.projectionVersion, 1);
  assert.deepEqual(winningRow.paidFrom, projection.paidFrom);
  assert.deepEqual(await store.getSubscriptionByUserId(userId), winningRow);
  assert.deepEqual(
    await store.listDueSubscriptionReconciliations(
      must(projection.reconcileAt, 'expected reconcileAt'),
      10,
    ),
    committed,
  );

  const { rows } = await getPool().query<{ tier_id: string }>(
    'SELECT tier_id FROM users WHERE id = $1',
    [userId],
  );
  const tierRow = must(rows[0], 'expected user tier row');
  assert.equal(tierRow.tier_id, winningRow.tierId);
});

test('inbox deduplicates by environment, skips locked rows and fences stale acknowledgements', async () => {
  const now = new Date('2026-01-01T00:00:00Z');
  const tokenA = randomUUID();
  const tokenB = randomUUID();
  const event = {
    environment: 'sandbox' as const,
    eventId: 'evt_shared',
    eventType: 'subscription.updated',
    occurredAt: now,
    availableAt: now,
    payload: { data: { id: 'sub_example' } },
  };

  assert.deepEqual(await store.enqueuePaddleEvent(event), { inserted: true });
  assert.deepEqual(await store.enqueuePaddleEvent({ ...event, payload: {} }), {
    inserted: false,
  });
  assert.deepEqual(
    await store.enqueuePaddleEvent({ ...event, environment: 'live' }),
    { inserted: true },
  );

  const blocker = await getPool().connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query(
      "SELECT event_id FROM paddle_event_inbox WHERE environment = 'sandbox' FOR UPDATE",
    );
    const liveBatch = await store.leaseDuePaddleEvents(2, tokenA, 1000, now);
    assert.deepEqual(
      liveBatch.map((row) => row.environment),
      ['live'],
    );
    assert.deepEqual(
      await store.leaseDuePaddleEvents(2, tokenB, 1000, now),
      [],
    );
    assert.equal(
      await store.markPaddleEventProcessed('live', event.eventId, tokenA, now),
      true,
    );
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }

  const batches = await Promise.all([
    store.leaseDuePaddleEvents(1, tokenA, 1000, now),
    store.leaseDuePaddleEvents(1, tokenB, 1000, now),
  ]);
  const firstLeases = batches.flat();
  assert.equal(firstLeases.length, 1);
  const [firstLease] = firstLeases;
  assert.ok(firstLease?.leaseToken);
  assert.equal(firstLease.attempts, 1);
  assert.deepEqual(firstLease.payload, event.payload);
  assert.deepEqual(firstLease.occurredAt, now);

  const expiry = new Date(now.getTime() + 1000);
  const freshToken = randomUUID();
  const [recover] = await store.leaseDuePaddleEvents(
    1,
    freshToken,
    1000,
    expiry,
  );
  assert.equal(recover?.attempts, 2);
  assert.equal(
    await store.markPaddleEventProcessed(
      'sandbox',
      event.eventId,
      firstLease.leaseToken,
      expiry,
    ),
    false,
  );
  const retryAt = new Date(expiry.getTime() + 30_000);
  assert.equal(
    await store.releasePaddleEventForRetry(
      'sandbox',
      event.eventId,
      firstLease.leaseToken,
      retryAt,
    ),
    false,
  );
  assert.equal(
    await store.releasePaddleEventForRetry(
      'sandbox',
      event.eventId,
      freshToken,
      retryAt,
    ),
    true,
  );
  assert.deepEqual(
    await store.leaseDuePaddleEvents(1, freshToken, 1000, expiry),
    [],
  );

  const finalToken = randomUUID();
  const [retry] = await store.leaseDuePaddleEvents(
    1,
    finalToken,
    1000,
    retryAt,
  );
  assert.equal(retry?.attempts, 3);
  assert.equal(
    await store.markPaddleEventProcessed(
      'sandbox',
      event.eventId,
      finalToken,
      retryAt,
    ),
    true,
  );
  assert.equal(
    await store.markPaddleEventProcessed(
      'sandbox',
      event.eventId,
      finalToken,
      retryAt,
    ),
    false,
  );
  assert.deepEqual(
    await store.leaseDuePaddleEvents(1, randomUUID(), 1000, retryAt),
    [],
  );
});

test('competing worker ticks reconcile a due checkout once and persist both tiers', async () => {
  const now = new Date('2025-12-01T00:00:00Z');
  const endsAt = new Date('2026-01-01T00:00:00Z');
  const userId = await createUser();
  const reference = randomUUID();
  const intent = await store.createCheckoutIntent({
    userId,
    environment: 'sandbox',
    priceId: 'pri_starter',
    providerReference: reference,
    reconcileAt: now,
  });
  assert.ok(intent);
  await store.updateCheckoutIntent(userId, intent.id, {
    customerId: 'ctm_worker',
    transactionId: 'txn_worker',
    confirmationPending: true,
  });

  let paddleReads = 0;
  const projector = createPaddleProjector({
    config: {
      checkoutEnvironment: 'sandbox',
      subscriptionsEnabled: true,
      sandbox: {
        apiKey: 'test-key',
        clientToken: 'test-token',
        webhookSecret: 'test-secret',
        starterPriceId: 'pri_starter',
        proPriceId: 'pri_pro',
      },
    },
    store,
    now: () => now,
    reader: {
      environment: 'sandbox',
      readSubscription() {
        assert.fail('Checkout should use the transaction');
      },
      readCheckout(scope) {
        paddleReads += 1;
        assert.equal(scope.transactionId, 'txn_worker');
        return Promise.resolve({
          canceled: null,
          subscription: {
            environment: 'sandbox',
            customerId: 'ctm_worker',
            subscriptionId: 'sub_worker',
            status: 'active',
            priceId: 'pri_starter',
            tierId: 'paid_starter',
            billingPeriod: { startsAt: now, endsAt },
            cancellationAt: null,
            scheduledPauseAt: null,
            pendingDowngrade: null,
            upgradeReference: null,
            checkout: {
              id: 'txn_worker',
              customerId: 'ctm_worker',
              priceId: 'pri_starter',
              reference,
            },
            payments: [
              {
                id: 'txn_worker',
                tierId: 'paid_starter',
                period: { startsAt: now, endsAt },
                origin: 'api',
              },
            ],
            renewalFailures: [],
          },
        });
      },
    },
  });
  const deps = {
    environment: 'sandbox' as const,
    store,
    projector,
    now: () => now,
    logger: { warn: () => assert.fail('Worker reconciliation failed') },
  };
  await Promise.all([runBillingWorkerTick(deps), runBillingWorkerTick(deps)]);
  assert.equal(paddleReads, 1);
  const projected = await store.getSubscriptionByUserId(userId);
  assert.ok(projected);
  assert.equal(projected.tierId, 'paid_starter');
  assert.equal(projected.projectionVersion, 1);
  assert.equal(await store.getOpenCheckoutIntent(userId), null);
  const { rows } = await getPool().query<{ tier_id: string }>(
    'SELECT tier_id FROM users WHERE id = $1',
    [userId],
  );
  assert.equal(must(rows[0], 'expected user tier row').tier_id, 'paid_starter');

  const nextAttempt = new Date(endsAt.getTime() + 60_000);
  const claims = await Promise.all([
    store.claimDueSubscriptionReconciliation(projected, endsAt, nextAttempt),
    store.claimDueSubscriptionReconciliation(projected, endsAt, nextAttempt),
  ]);
  assert.equal(claims.filter(Boolean).length, 1);
  assert.deepEqual(
    (await store.getSubscriptionByUserId(userId))?.reconcileAt,
    nextAttempt,
  );
});
