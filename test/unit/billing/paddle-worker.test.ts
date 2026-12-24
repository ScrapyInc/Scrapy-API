import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';

import { createPaddleProjector } from '../../../src/billing/paddle-projection.ts';
import type { PaddleSubscriptionSnapshot } from '../../../src/billing/paddle-reader.ts';
import {
  type BillingWorkerDeps,
  runBillingWorkerTick,
} from '../../../src/billing/paddle-worker.ts';
import { PgPaddleStore } from '../../../src/db/service/paddle-store.ts';
import type {
  PaddleCheckoutIntent,
  PaddleEventInboxRow,
  UserSubscription,
} from '../../../src/db/service/types.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';

const now = new Date('2026-04-01T12:00:00Z');
const started = new Date('2026-03-01T00:00:00Z');
const renewal = new Date('2026-05-01T00:00:00Z');
const userId = 'a87f2923-6fd0-4b44-9db0-2c37103b2b44';
const checkoutUserId = '3324aa66-caec-43ab-af23-7cb8507646bc';
const subscription: UserSubscription = {
  userId,
  environment: 'sandbox',
  customerId: 'ctm_user',
  subscriptionId: 'sub_user',
  tierId: 'free',
  providerStatus: 'active',
  paymentId: null,
  paidTierId: null,
  paidFrom: null,
  paidThrough: null,
  accessUntil: null,
  cancellationAt: null,
  renewalFailureId: null,
  renewalFailedAt: null,
  reconcileAt: now,
  projectionVersion: 1,
  updatedAt: started,
};
const checkout: PaddleCheckoutIntent = {
  userId: checkoutUserId,
  id: 'intent',
  environment: 'sandbox',
  priceId: 'pri_starter',
  customerId: 'ctm_checkout',
  transactionId: 'txn_checkout',
  providerReference: 'reference',
  createAttemptedAt: started,
  confirmationPending: true,
  reconcileAt: now,
  closedAt: null,
  createdAt: started,
  updatedAt: started,
};

function event(
  overrides: Partial<PaddleEventInboxRow> = {},
): PaddleEventInboxRow {
  return {
    environment: 'sandbox',
    eventId: 'evt_first',
    eventType: 'transaction.completed',
    occurredAt: now,
    payload: { id: 'txn_completed', custom_data: { user_id: userId } },
    availableAt: now,
    receivedAt: now,
    attempts: 0,
    leaseToken: null,
    leaseUntil: null,
    processedAt: null,
    ...overrides,
  };
}

function setup(events: PaddleEventInboxRow[] = []) {
  let clock = now;
  const transport = createMemoryTransport();
  const logger = createLoggerFactory({
    level: 'info',
    environment: 'test',
    version: 'test',
    transports: [transport],
  }).create();
  const calls: Parameters<
    BillingWorkerDeps['projector']['reconcileUserSubscription']
  >[0][] = [];
  const tokens = new Set<string>();
  const store: BillingWorkerDeps['store'] = {
    async leaseDuePaddleEvents(limit, token, duration, at, environment) {
      assert.ok(!tokens.has(token));
      tokens.add(token);
      assert.ok(duration > 0);
      const due = events
        .filter(
          (row) =>
            row.environment === environment &&
            !row.processedAt &&
            row.availableAt <= at &&
            (!row.leaseUntil || row.leaseUntil <= at),
        )
        .slice(0, limit);
      for (const row of due) {
        row.leaseToken = token;
        row.leaseUntil = new Date(at.getTime() + duration);
        row.attempts += 1;
      }
      return due;
    },
    async findSubscriptionBySubscriptionId(environment, id) {
      assert.equal(environment, 'sandbox');
      return id === subscription.subscriptionId ? subscription : null;
    },
    async findSubscriptionByCustomerId(environment, id) {
      assert.equal(environment, 'sandbox');
      return id === subscription.customerId ? subscription : null;
    },
    async markPaddleEventProcessed(environment, id, token, when) {
      const row = events.find(
        (candidate) =>
          candidate.environment === environment && candidate.eventId === id,
      );
      assert.equal(row?.leaseToken, token);
      assert.ok(row);
      row.processedAt = when;
      row.leaseToken = null;
      row.leaseUntil = null;
      return true;
    },
    async releasePaddleEventForRetry(environment, id, token, when) {
      const row = events.find(
        (candidate) =>
          candidate.environment === environment && candidate.eventId === id,
      );
      assert.equal(row?.leaseToken, token);
      assert.ok(row);
      row.availableAt = when;
      row.leaseToken = null;
      row.leaseUntil = null;
      return true;
    },
    async listDueSubscriptionReconciliations() {
      return [];
    },
    async listDueCheckoutIntentReconciliations() {
      return [];
    },
    async claimDueSubscriptionReconciliation() {
      return true;
    },
    async claimDueCheckoutIntentReconciliation() {
      return true;
    },
  };
  const deps: BillingWorkerDeps = {
    environment: 'sandbox',
    store,
    logger,
    now: () => clock,
    projector: {
      async reconcileUserSubscription(input) {
        calls.push(input);
        return null;
      },
    },
  };
  return {
    deps,
    calls,
    transport,
    advanceTo: (next: Date) => {
      clock = next;
    },
  };
}

test('drains the matching inbox once, resolving users through custom data or provider IDs', async () => {
  const rows = [
    event(),
    event({
      eventId: 'evt_second',
      eventType: 'subscription.created',
      payload: { id: 'sub_user', transaction_id: 'txn_created' },
    }),
    event({
      eventId: 'evt_third',
      eventType: 'transaction.payment_failed',
      payload: { subscription_id: 'sub_unbound', customer_id: 'ctm_user' },
    }),
    event({
      eventId: 'evt_unrelated',
      eventType: 'customer.updated',
      payload: { id: 'ctm_unknown' },
    }),
    event({ eventId: 'evt_first', environment: 'live' }),
  ];
  const { deps, calls } = setup(rows);
  await runBillingWorkerTick(deps);
  await runBillingWorkerTick(deps);
  assert.deepEqual(calls, [
    { userId, environment: 'sandbox', transactionId: 'txn_completed' },
    { userId, environment: 'sandbox', transactionId: 'txn_created' },
    { userId, environment: 'sandbox' },
  ]);
  assert.ok(
    rows
      .slice(0, 4)
      .every((row) => row.processedAt === now && row.attempts === 1),
  );
  assert.equal(rows[4]?.attempts, 0);
});

test('releases transient failures with exponential backoff and logs no raw errors', async () => {
  const row = event();
  const succeedingRow = event({ eventId: 'evt_success' });
  const { deps, calls, transport, advanceTo } = setup([row, succeedingRow]);
  const reconcile = deps.projector.reconcileUserSubscription;
  const sensitive = 'response with credentials and private payload';
  let failures = 0;
  deps.projector.reconcileUserSubscription = async (input) => {
    if (
      input.transactionId === 'txn_completed' &&
      row.leaseToken &&
      failures < 2
    ) {
      failures += 1;
      throw new Error(sensitive);
    }
    return reconcile(input);
  };

  await runBillingWorkerTick(deps);
  const firstRetry = row.availableAt;
  const initialDelay = firstRetry.getTime() - now.getTime();
  assert.ok(initialDelay > 0);
  assert.equal(row.processedAt, null);
  assert.equal(succeedingRow.processedAt, now);
  await runBillingWorkerTick(deps);
  assert.equal(row.attempts, 1);

  advanceTo(firstRetry);
  await runBillingWorkerTick(deps);
  assert.equal(
    row.availableAt.getTime() - firstRetry.getTime(),
    initialDelay * 2,
  );
  assert.equal(row.processedAt, null);
  advanceTo(row.availableAt);
  await runBillingWorkerTick(deps);
  assert.equal(row.attempts, 3);
  assert.equal(calls.length, 2);
  assert.ok(row.processedAt);
  assert.equal(transport.records.length, 2);
  assert.ok(!JSON.stringify(transport.records).includes(sensitive));
});

test('polls due subscriptions and checkout intents and only reconciles claimed rows', async () => {
  const { deps, calls } = setup();
  const unclaimed = { ...subscription, userId: 'already-claimed' };
  deps.store.listDueSubscriptionReconciliations = async (
    at,
    limit,
    environment,
  ) => {
    assert.equal(at, now);
    assert.ok(limit > 0);
    assert.equal(environment, 'sandbox');
    return [unclaimed, subscription];
  };
  deps.store.listDueCheckoutIntentReconciliations = async () => [checkout];
  deps.store.claimDueSubscriptionReconciliation = async (row, at, until) => {
    assert.equal(at, now);
    assert.ok(until > at);
    return row !== unclaimed;
  };
  deps.store.claimDueCheckoutIntentReconciliation = async (row, at, until) => {
    assert.equal(row, checkout);
    assert.equal(at, now);
    assert.ok(until > at);
    return true;
  };
  await runBillingWorkerTick(deps);
  assert.deepEqual(calls, [
    { userId, environment: 'sandbox' },
    {
      userId: checkoutUserId,
      environment: 'sandbox',
      transactionId: 'txn_checkout',
    },
  ]);
});

test('shutdown settles in-flight work and leaves subsequent rows unleased', async () => {
  const controller = new AbortController();
  const first = event();
  const second = event({ eventId: 'evt_second' });
  const { deps } = setup([first, second]);
  deps.projector.reconcileUserSubscription = async () => {
    controller.abort();
    return null;
  };
  deps.store.listDueSubscriptionReconciliations = async () =>
    assert.fail('Worker still polling after shutdown');
  await runBillingWorkerTick(deps, controller.signal);
  assert.equal(first.processedAt, now);
  assert.equal(second.leaseToken, null);
  assert.equal(second.attempts, 0);
});

test('commits both tiers atomically through the real projector before settling the inbox event', async () => {
  const row = event({
    eventType: 'subscription.updated',
    payload: { id: 'sub_user' },
  });
  const { deps } = setup([row]);
  const queries: Array<{ sql: string; values: unknown[]; connection: string }> =
    [];
  const projected = {
    ...subscription,
    tierId: 'paid_starter',
    projectionVersion: 2,
  };
  const query =
    (connection: string) =>
    async (sql: string, values: unknown[] = []) => {
      sql = sql.replace(/\s+/g, ' ').trim();
      queries.push({ sql, values, connection });
      if (sql.startsWith('SELECT') && sql.includes('FROM user_subscriptions'))
        return { rows: [subscription] };
      if (sql.startsWith('UPDATE user_subscriptions'))
        return { rows: [projected] };
      return { rows: [], rowCount: 1 };
    };
  const store = new PgPaddleStore({
    query: query('pool'),
    async connect() {
      return {
        query: query('transaction'),
        release() {
          return undefined;
        },
      };
    },
  } as unknown as Pool);
  const snapshot: PaddleSubscriptionSnapshot = {
    environment: 'sandbox',
    customerId: 'ctm_user',
    subscriptionId: 'sub_user',
    status: 'active',
    priceId: 'pri_starter',
    tierId: 'paid_starter',
    billingPeriod: { startsAt: started, endsAt: renewal },
    cancellationAt: null,
    scheduledPauseAt: null,
    pendingDowngrade: null,
    checkout: null,
    upgradeReference: null,
    payments: [],
    renewalFailures: [],
  };
  deps.projector = createPaddleProjector({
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
      async readSubscription(scope) {
        assert.equal(scope.subscriptionId, 'sub_user');
        return snapshot;
      },
      async readCheckout() {
        assert.fail('No open checkout');
      },
    },
  });
  const markProcessed = deps.store.markPaddleEventProcessed;
  deps.store.markPaddleEventProcessed = (...args) => {
    assert.equal(queries.at(-1)?.sql, 'COMMIT');
    return markProcessed(...args);
  };

  await runBillingWorkerTick(deps);
  const transaction = queries.filter(
    ({ connection }) => connection === 'transaction',
  );
  assert.equal(transaction[0]?.sql, 'BEGIN');
  assert.deepEqual(
    transaction
      .find(({ sql }) => sql.startsWith('UPDATE user_subscriptions'))
      ?.values.slice(0, 3),
    [userId, 1, 'paid_starter'],
  );
  assert.deepEqual(
    transaction.find(({ sql }) => sql.startsWith('UPDATE users'))?.values,
    [userId, 'paid_starter'],
  );
  assert.equal(transaction.at(-1)?.sql, 'COMMIT');
  assert.equal(row.processedAt, now);
});
