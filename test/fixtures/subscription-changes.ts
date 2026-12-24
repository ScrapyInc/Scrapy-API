import assert from 'node:assert/strict';

import {
  createPaddleHttpClient,
  type PaddleHttpClient,
  type PaddleSubscription,
  type PaddleTransaction,
} from '../../src/billing/paddle-http.ts';
import type { PaddlePaidTier } from '../../src/billing/paddle-prices.ts';
import type { PaddleConfig } from '../../src/config.ts';
import type { PaddleStore } from '../../src/db/service/paddle-store.ts';
import type {
  PaddleDowngrade,
  PaddleUpgrade,
  UserSubscription,
} from '../../src/db/service/types.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';

export const NOW = new Date('2026-04-10T12:00:00.000Z');
export const PERIOD_START = new Date('2026-04-01T00:00:00.000Z');
export const PERIOD_END = new Date('2026-05-01T00:00:00.000Z');
export const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const STARTER_PRICE = 'pri_starter';
export const PRO_PRICE = 'pri_pro';
export const CHANGE_CONFIG: PaddleConfig = {
  checkoutEnvironment: 'sandbox',
  subscriptionsEnabled: true,
  sandbox: {
    apiKey: 'sandbox-test-key',
    clientToken: 'sandbox-test-token',
    webhookSecret: 'sandbox-test-webhook-secret',
    starterPriceId: STARTER_PRICE,
    proPriceId: PRO_PRICE,
  },
};

export function createChangeFixture(tier: PaddlePaidTier = 'paid_starter') {
  const initialPrice = tier === 'paid_starter' ? STARTER_PRICE : PRO_PRICE;
  let now = NOW;
  let subscription: UserSubscription = {
    userId: USER_ID,
    tierId: tier,
    environment: 'sandbox',
    customerId: 'ctm_test',
    subscriptionId: 'sub_test',
    providerStatus: 'active',
    paymentId: 'txn_original',
    paidTierId: tier,
    paidFrom: PERIOD_START,
    paidThrough: PERIOD_END,
    accessUntil: PERIOD_END,
    cancellationAt: null,
    renewalFailureId: null,
    renewalFailedAt: null,
    reconcileAt: PERIOD_END,
    projectionVersion: 1,
    updatedAt: NOW,
  };
  let upgrade: PaddleUpgrade | null = null;
  let downgrade: PaddleDowngrade | null = null;
  let lock = Promise.resolve();
  const paddleStore: Pick<
    PaddleStore,
    | 'getSubscriptionByUserId'
    | 'withUserSubscriptionLock'
    | 'applyProjectedSubscription'
    | 'scheduleSubscriptionReconciliation'
    | 'getOpenCheckoutIntent'
    | 'getUpgradeByUserId'
    | 'upsertUpgrade'
    | 'updateUpgradeStatus'
    | 'getDowngradeByUserId'
    | 'upsertDowngrade'
    | 'updateDowngradeStatus'
  > = {
    async getSubscriptionByUserId(userId) {
      return userId === USER_ID ? subscription : null;
    },
    async withUserSubscriptionLock<T>(
      userId: string,
      fn: (
        row: UserSubscription,
        store: Omit<PaddleStore, 'withUserSubscriptionLock'>,
      ) => Promise<T>,
    ): Promise<T> {
      assert.equal(userId, USER_ID);
      const locked = lock.then(() =>
        fn(subscription, paddleStore as PaddleStore),
      );
      lock = locked.then(
        () => undefined,
        () => undefined,
      );
      return locked;
    },
    async applyProjectedSubscription(userId, version, projection) {
      assert.equal(userId, USER_ID);
      if (version !== subscription.projectionVersion) return null;
      subscription = {
        ...projection,
        userId,
        updatedAt: now,
        projectionVersion: version + 1,
      };
      user.tierId = subscription.tierId;
      return subscription;
    },
    async scheduleSubscriptionReconciliation(userId, at) {
      assert.equal(userId, USER_ID);
      const previous = subscription.reconcileAt;
      const reconcileAt = previous && previous < at ? previous : at;
      subscription = {
        ...subscription,
        reconcileAt,
        projectionVersion: subscription.projectionVersion + 1,
      };
    },
    async getOpenCheckoutIntent() {
      return null;
    },
    async getUpgradeByUserId(userId) {
      return upgrade?.userId === userId ? upgrade : null;
    },
    async upsertUpgrade(input) {
      upgrade = { ...input, createdAt: now, updatedAt: now };
      return upgrade;
    },
    async updateUpgradeStatus(userId, id, status, expected) {
      if (
        upgrade?.userId !== userId ||
        upgrade.id !== id ||
        (expected && upgrade.status !== expected)
      )
        return null;
      upgrade = { ...upgrade, status, updatedAt: now };
      return upgrade;
    },
    async getDowngradeByUserId(userId) {
      return downgrade?.userId === userId ? downgrade : null;
    },
    async upsertDowngrade(input) {
      downgrade = {
        ...input,
        requestedAt: input.requestedAt ?? now,
        updatedAt: now,
      };
      return downgrade;
    },
    async updateDowngradeStatus(userId, id, status, expected) {
      if (
        downgrade?.userId !== userId ||
        downgrade.id !== id ||
        (expected && downgrade.status !== expected)
      )
        return null;
      downgrade = { ...downgrade, status, updatedAt: now };
      return downgrade;
    },
  };

  const user = { id: USER_ID, tierId: tier as string };
  const period = {
    starts_at: PERIOD_START.toISOString(),
    ends_at: PERIOD_END.toISOString(),
  };
  const provider: PaddleSubscription = {
    id: 'sub_test',
    customer_id: 'ctm_test',
    status: 'active',
    canceled_at: null,
    scheduled_change: null,
    current_billing_period: period,
    next_billed_at: period.ends_at,
    custom_data: { account: 'existing metadata' },
    items: [{ price: { id: initialPrice }, quantity: 1 }],
  };
  const transactions: PaddleTransaction[] = [];
  const previews: Parameters<
    PaddleHttpClient['previewSubscriptionUpdate']
  >[1][] = [];
  const updates: Parameters<PaddleHttpClient['updateSubscription']>[1][] = [];
  const immediateTotals = {
    balance: '2500',
    grand_total: '3000',
    currency_code: 'USD',
  };
  const nextTotals = {
    balance: '8000',
    grand_total: '8000',
    currency_code: 'USD',
  };
  const recurringTotals = { ...nextTotals };
  const paddleHttp: PaddleHttpClient = {
    ...createPaddleHttpClient('sandbox', 'sandbox-test-key', {
      fetch: () => assert.fail('Unexpected Paddle request'),
    }),
    async getSubscription(id) {
      assert.equal(id, provider.id);
      return structuredClone(provider);
    },
    async listTransactions() {
      return structuredClone(transactions);
    },
    async previewSubscriptionUpdate(id, update) {
      assert.equal(id, provider.id);
      previews.push(update);
      return {
        customer_id: provider.customer_id,
        next_billed_at: provider.next_billed_at,
        immediate_transaction: { details: { totals: { ...immediateTotals } } },
        next_transaction: { details: { totals: { ...nextTotals } } },
        recurring_transaction_details: { totals: { ...recurringTotals } },
      };
    },
    async updateSubscription(id, update) {
      assert.equal(id, provider.id);
      updates.push(update);
      provider.items = (update.items ?? []).map(({ price_id, quantity }) => ({
        price: { id: price_id },
        quantity,
      }));
      provider.custom_data = update.custom_data ?? null;
      if (update.proration_billing_mode === 'prorated_immediately') {
        transactions.push({
          id: 'txn_upgrade',
          customer_id: provider.customer_id,
          subscription_id: id,
          status: 'completed',
          origin: 'subscription_update',
          items: [
            ...provider.items,
            { price: { id: initialPrice }, quantity: -1 },
          ],
          billing_period: period,
          payments: [],
          custom_data: provider.custom_data,
          checkout: null,
          updated_at: now.toISOString(),
        });
      }
      return structuredClone(provider);
    },
  };
  const logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [],
  }).create();

  return {
    config: CHANGE_CONFIG,
    paddleStore: paddleStore as PaddleStore,
    paddleHttp,
    logger,
    now: () => now,
    provider,
    user,
    transactions,
    previews,
    updates,
    immediateTotals,
    recurringTotals,
    setNow: (value: Date) => {
      now = value;
    },
    patchSubscription: (patch: Partial<UserSubscription>) => {
      subscription = { ...subscription, ...patch };
    },
  };
}
