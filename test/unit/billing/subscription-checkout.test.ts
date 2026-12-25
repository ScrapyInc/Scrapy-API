import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import {
  PaddleHttpError,
  type PaddleSubscription,
  type PaddleTransaction,
} from '../../../src/billing/paddle-http.ts';
import { PADDLE_CHECKOUT_REFERENCE } from '../../../src/billing/paddle-reader.ts';
import {
  buildSubscriptionView,
  createSubscriptionCheckoutService,
  type SubscriptionPaddleHttpClient,
} from '../../../src/billing/subscription-checkout.ts';
import type { PaddleConfig } from '../../../src/config.ts';
import type {
  CheckoutIntentPatch,
  NewCheckoutIntent,
  PaddleStore,
  SubscriptionProjection,
} from '../../../src/db/service/paddle-store.ts';
import type {
  PaddleCheckoutIntent,
  PaddleDowngrade,
  PaddleEnvironment,
  PaddleUpgrade,
  ServiceStore,
  Tier,
  User,
  UserSubscription,
} from '../../../src/db/service/types.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';
import { must } from '../../helpers/assert.ts';
import { createStubServiceReader } from '../../helpers/store-stubs.ts';

const NOW = new Date('2026-04-10T12:00:00.000Z');
const JAN = new Date('2026-04-01T00:00:00.000Z');
const MAY = new Date('2026-05-01T00:00:00.000Z');
const USER_ID = '11111111-1111-4111-8111-111111111111';
const SECRET_API_KEY = 'pdl_sdbx_apikey_super_secret_do_not_leak';

const SANDBOX_CONFIG: PaddleConfig = {
  checkoutEnvironment: 'sandbox',
  subscriptionsEnabled: true,
  sandbox: {
    apiKey: SECRET_API_KEY,
    clientToken: 'test_client_token_sandbox',
    webhookSecret: 'pdl_ntfset_secret',
    starterPriceId: 'pri_sandbox_starter',
    proPriceId: 'pri_sandbox_pro',
  },
};

const TIERS: Tier[] = [
  {
    id: 'free',
    name: 'Free',
    dailySearchCap: 100,
    monthlySearchCap: null,
    creditPerSearch: 1,
    monthlyPriceCents: 0,
    createdAt: JAN,
  },
  {
    id: 'paid_starter',
    name: 'Starter',
    dailySearchCap: 10000,
    monthlySearchCap: null,
    creditPerSearch: 1,
    monthlyPriceCents: 1000,
    createdAt: JAN,
  },
  {
    id: 'paid_pro',
    name: 'Pro',
    dailySearchCap: null,
    monthlySearchCap: null,
    creditPerSearch: 1,
    monthlyPriceCents: 8000,
    createdAt: JAN,
  },
];

function createUser(overrides: Partial<User> = {}): User {
  return {
    id: USER_ID,
    email: 'dev@example.com',
    tierId: 'free',
    passwordHash: null,
    securityVersion: 0,
    googleLinkRevision: 0,
    fullName: null,
    avatarUrl: null,
    createdAt: JAN,
    updatedAt: JAN,
    ...overrides,
  };
}

function createInMemoryState(
  initial: {
    user?: User;
    subscription?: UserSubscription | null;
    intent?: PaddleCheckoutIntent | null;
    downgrade?: PaddleDowngrade | null;
    upgrade?: PaddleUpgrade | null;
  } = {},
) {
  const user = initial.user ?? createUser();
  let subscription: UserSubscription | null = initial.subscription ?? null;
  let openIntent: PaddleCheckoutIntent | null = initial.intent ?? null;
  const closedIntents: PaddleCheckoutIntent[] = [];
  let downgrade: PaddleDowngrade | null = initial.downgrade ?? null;
  let upgrade: PaddleUpgrade | null = initial.upgrade ?? null;

  const paddleStore: PaddleStore = {
    getSubscriptionByUserId: (userId) =>
      Promise.resolve(subscription?.userId === userId ? subscription : null),
    ensureSubscriptionRow: (userId) => {
      if (!subscription) {
        subscription = {
          userId,
          tierId: user.tierId,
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
          renewalFailureId: null,
          renewalFailedAt: null,
          reconcileAt: null,
          projectionVersion: 0,
          updatedAt: NOW,
        };
      }
      return Promise.resolve(subscription);
    },
    findSubscriptionByCustomerId: (environment, customerId) => {
      if (
        subscription &&
        subscription.environment === environment &&
        subscription.customerId === customerId
      ) {
        return Promise.resolve(subscription);
      }
      return Promise.resolve(null);
    },
    findSubscriptionBySubscriptionId: (environment, subscriptionId) => {
      if (
        subscription &&
        subscription.environment === environment &&
        subscription.subscriptionId === subscriptionId
      ) {
        return Promise.resolve(subscription);
      }
      return Promise.resolve(null);
    },
    async withUserSubscriptionLock(userId, fn) {
      const current = await paddleStore.ensureSubscriptionRow(userId);
      return fn(current, paddleStore);
    },
    applyProjectedSubscription: (
      userId,
      expectedVersion,
      projection: SubscriptionProjection,
    ) => {
      if (
        !subscription ||
        subscription.userId !== userId ||
        subscription.projectionVersion !== expectedVersion
      ) {
        return Promise.resolve(null);
      }
      subscription = {
        ...projection,
        userId,
        projectionVersion: subscription.projectionVersion + 1,
        updatedAt: NOW,
      };
      user.tierId = subscription.tierId;
      return Promise.resolve(subscription);
    },
    listDueSubscriptionReconciliations: () => Promise.resolve([]),
    claimDueSubscriptionReconciliation: () => Promise.resolve(false),
    scheduleSubscriptionReconciliation: () =>
      assert.fail('Unexpected subscription change'),
    getOpenCheckoutIntent: (userId) =>
      Promise.resolve(
        openIntent &&
          openIntent.userId === userId &&
          openIntent.closedAt === null
          ? openIntent
          : null,
      ),
    createCheckoutIntent: (input: NewCheckoutIntent) => {
      if (
        openIntent &&
        openIntent.userId === input.userId &&
        openIntent.closedAt === null
      ) {
        return Promise.resolve(null);
      }
      openIntent = {
        id: randomUUID(),
        userId: input.userId,
        environment: input.environment,
        priceId: input.priceId,
        customerId: input.customerId ?? null,
        transactionId: null,
        providerReference: input.providerReference,
        createAttemptedAt: null,
        confirmationPending: false,
        reconcileAt: input.reconcileAt ?? null,
        closedAt: null,
        createdAt: NOW,
        updatedAt: NOW,
      };
      return Promise.resolve(openIntent);
    },
    updateCheckoutIntent: (userId, id, patch: CheckoutIntentPatch) => {
      if (
        !openIntent ||
        openIntent.userId !== userId ||
        openIntent.id !== id ||
        openIntent.closedAt !== null
      ) {
        return Promise.resolve(null);
      }
      openIntent = {
        ...openIntent,
        ...(patch.customerId !== undefined
          ? { customerId: patch.customerId }
          : {}),
        ...(patch.transactionId !== undefined
          ? { transactionId: patch.transactionId }
          : {}),
        ...(patch.createAttemptedAt !== undefined
          ? { createAttemptedAt: patch.createAttemptedAt }
          : {}),
        ...(patch.confirmationPending !== undefined
          ? { confirmationPending: patch.confirmationPending }
          : {}),
        ...(patch.reconcileAt !== undefined
          ? { reconcileAt: patch.reconcileAt }
          : {}),
        updatedAt: NOW,
      };
      return Promise.resolve(openIntent);
    },
    closeCheckoutIntent: (userId, id, closedAt) => {
      if (
        !openIntent ||
        openIntent.userId !== userId ||
        openIntent.id !== id ||
        openIntent.closedAt !== null
      ) {
        return Promise.resolve(null);
      }
      const closed = {
        ...openIntent,
        closedAt,
        reconcileAt: null,
        updatedAt: closedAt,
      };
      closedIntents.push(closed);
      openIntent = null;
      return Promise.resolve(closed);
    },
    listDueCheckoutIntentReconciliations: () => Promise.resolve([]),
    claimDueCheckoutIntentReconciliation: () => Promise.resolve(false),
    getUpgradeByUserId: (userId) =>
      Promise.resolve(upgrade?.userId === userId ? upgrade : null),
    upsertUpgrade: (input) => {
      upgrade = { ...input, createdAt: NOW, updatedAt: NOW };
      return Promise.resolve(upgrade);
    },
    updateUpgradeStatus: (userId, id, status) => {
      if (!upgrade || upgrade.userId !== userId || upgrade.id !== id) {
        return Promise.resolve(null);
      }
      upgrade = { ...upgrade, status, updatedAt: NOW };
      return Promise.resolve(upgrade);
    },
    getDowngradeByUserId: (userId) =>
      Promise.resolve(downgrade?.userId === userId ? downgrade : null),
    upsertDowngrade: (input) => {
      downgrade = {
        ...input,
        requestedAt: input.requestedAt ?? NOW,
        updatedAt: NOW,
      };
      return Promise.resolve(downgrade);
    },
    updateDowngradeStatus: (userId, id, status) => {
      if (!downgrade || downgrade.userId !== userId || downgrade.id !== id) {
        return Promise.resolve(null);
      }
      downgrade = { ...downgrade, status, updatedAt: NOW };
      return Promise.resolve(downgrade);
    },
    enqueuePaddleEvent: () => Promise.resolve({ inserted: true }),
    leaseDuePaddleEvents: () => Promise.resolve([]),
    markPaddleEventProcessed: () => Promise.resolve(true),
    releasePaddleEventForRetry: () => Promise.resolve(true),
  };

  const serviceStore: Pick<ServiceStore, 'withSnapshot'> = {
    withSnapshot: (fn) =>
      fn(
        createStubServiceReader({
          findUserById: (id: string) =>
            Promise.resolve(id === user.id ? user : null),
          findAllTiers: () => Promise.resolve(TIERS),
        }),
      ),
  };

  return {
    user,
    paddleStore,
    serviceStore,
    getSubscription: () => subscription,
    getOpenIntent: () => openIntent,
    getClosedIntents: () => closedIntents,
  };
}

function createFakePaddleHttp(
  options: {
    environment?: PaddleEnvironment;
    transactions?: Map<string, PaddleTransaction>;
    subscriptions?: Map<string, PaddleSubscription>;
    onCreateCustomer?: SubscriptionPaddleHttpClient['createCustomer'];
    onCreateTransaction?: SubscriptionPaddleHttpClient['createTransaction'];
    onGetTransaction?: SubscriptionPaddleHttpClient['getTransaction'];
  } = {},
) {
  const environment = options.environment ?? 'sandbox';
  const transactions =
    options.transactions ?? new Map<string, PaddleTransaction>();
  const subscriptions =
    options.subscriptions ?? new Map<string, PaddleSubscription>();
  let customerSeq = 0;
  let txnSeq = 0;
  const createdCustomers: {
    email: string;
    custom_data?: Record<string, unknown>;
  }[] = [];
  const createdTransactions: Parameters<
    SubscriptionPaddleHttpClient['createTransaction']
  >[0][] = [];

  const client: SubscriptionPaddleHttpClient = {
    environment,
    createCustomer: (body) => {
      createdCustomers.push(body);
      if (options.onCreateCustomer) return options.onCreateCustomer(body);
      customerSeq += 1;
      return Promise.resolve({
        id: `ctm_test_${customerSeq}`,
        email: body.email,
        status: 'active',
        custom_data: body.custom_data ?? null,
      });
    },
    createTransaction: (body) => {
      createdTransactions.push(body);
      if (options.onCreateTransaction) return options.onCreateTransaction(body);
      txnSeq += 1;
      const txn: PaddleTransaction = {
        id: `txn_test_${txnSeq}`,
        customer_id: body.customer_id,
        subscription_id: null,
        status: 'ready',
        origin: 'api',
        items: body.items.map((item) => ({
          price: { id: item.price_id },
          quantity: item.quantity,
        })),
        billing_period: null,
        payments: [],
        custom_data: body.custom_data ?? null,
        checkout: { url: 'https://sandbox-checkout.paddle.com/txn' },
        updated_at: NOW.toISOString(),
      };
      transactions.set(txn.id, txn);
      return Promise.resolve(txn);
    },
    getTransaction: (id) => {
      if (options.onGetTransaction) return options.onGetTransaction(id);
      const txn = transactions.get(id);
      if (!txn) return Promise.reject(new PaddleHttpError(404));
      return Promise.resolve(txn);
    },
    listTransactions: (filters) =>
      Promise.resolve(
        [...transactions.values()].filter((row) => {
          if (filters.customer_id && row.customer_id !== filters.customer_id)
            return false;
          if (
            filters.subscription_id &&
            row.subscription_id !== filters.subscription_id
          )
            return false;
          if (filters.status && row.status !== filters.status) return false;
          if (filters.origin && row.origin !== filters.origin) return false;
          return true;
        }),
      ),
    getSubscription: (id) => {
      const sub = subscriptions.get(id);
      if (!sub) return Promise.reject(new PaddleHttpError(404));
      return Promise.resolve(sub);
    },
    listSubscriptionsByCustomer: (customerId) =>
      Promise.resolve(
        [...subscriptions.values()].filter(
          (sub) => sub.customer_id === customerId,
        ),
      ),
  };

  return {
    client,
    transactions,
    subscriptions,
    createdCustomers,
    createdTransactions,
  };
}

test('buildSubscriptionView returns canonical free-tier shape when enabled and disabled', async () => {
  const state = createInMemoryState();
  const enabledView = await buildSubscriptionView(USER_ID, {
    config: SANDBOX_CONFIG,
    paddleStore: state.paddleStore,
    serviceStore: state.serviceStore,
    now: () => NOW,
  });

  assert.deepEqual(enabledView, {
    tier_id: 'free',
    status: 'none',
    environment: null,
    paid_from: null,
    paid_through: null,
    access_until: null,
    cancellation_at: null,
    pending_downgrade: null,
    upgrade_state: null,
    checkout_options: {
      enabled: true,
      environment: 'sandbox',
      available_tiers: [
        { tier_id: 'paid_starter', name: 'Starter', monthly_price_cents: 1000 },
        { tier_id: 'paid_pro', name: 'Pro', monthly_price_cents: 8000 },
      ],
      open_intent: null,
    },
    portal_available: false,
  });

  const disabledView = await buildSubscriptionView(USER_ID, {
    config: { checkoutEnvironment: undefined, subscriptionsEnabled: false },
    paddleStore: state.paddleStore,
    serviceStore: state.serviceStore,
    now: () => NOW,
  });
  assert.deepEqual(disabledView.checkout_options, {
    enabled: false,
    environment: null,
    available_tiers: [],
    open_intent: null,
  });
  assert.equal(disabledView.portal_available, false);
});

test('buildSubscriptionView maps active subscription, pending downgrade, upgrade state and hides closed downgrades', async () => {
  const activeSub: UserSubscription = {
    userId: USER_ID,
    tierId: 'paid_pro',
    environment: 'sandbox',
    customerId: 'ctm_1',
    subscriptionId: 'sub_1',
    providerStatus: 'active',
    paymentId: 'txn_1',
    paidTierId: 'paid_pro',
    paidFrom: JAN,
    paidThrough: MAY,
    accessUntil: MAY,
    cancellationAt: null,
    renewalFailureId: null,
    renewalFailedAt: null,
    reconcileAt: MAY,
    projectionVersion: 2,
    updatedAt: NOW,
  };
  const downgrade: PaddleDowngrade = {
    userId: USER_ID,
    id: '22222222-2222-4222-8222-222222222222',
    environment: 'sandbox',
    customerId: 'ctm_1',
    subscriptionId: 'sub_1',
    targetPriceId: 'pri_sandbox_starter',
    effectiveAt: MAY,
    requestedAt: NOW,
    status: 'scheduled',
    updatedAt: NOW,
  };
  const upgrade: PaddleUpgrade = {
    userId: USER_ID,
    id: '33333333-3333-4333-8333-333333333333',
    environment: 'sandbox',
    customerId: 'ctm_1',
    subscriptionId: 'sub_1',
    fromPriceId: 'pri_sandbox_starter',
    toPriceId: 'pri_sandbox_pro',
    periodStart: JAN,
    periodEnd: MAY,
    dueNowCents: 7000,
    nextTotalCents: 8000,
    recurringTotalCents: 8000,
    expiresAt: MAY,
    status: 'completed',
    createdAt: NOW,
    updatedAt: NOW,
  };

  const state = createInMemoryState({
    subscription: activeSub,
    downgrade,
    upgrade,
  });
  const view = await buildSubscriptionView(USER_ID, {
    config: SANDBOX_CONFIG,
    paddleStore: state.paddleStore,
    serviceStore: state.serviceStore,
    now: () => NOW,
  });

  assert.equal(view.tier_id, 'paid_pro');
  assert.equal(view.status, 'active');
  assert.equal(view.environment, 'sandbox');
  assert.equal(view.paid_from, JAN.toISOString());
  assert.equal(view.paid_through, MAY.toISOString());
  assert.equal(view.access_until, MAY.toISOString());
  assert.equal(view.portal_available, true);
  assert.deepEqual(view.checkout_options.available_tiers, []);
  assert.deepEqual(view.pending_downgrade, {
    target_tier_id: 'paid_starter',
    effective_at: MAY.toISOString(),
    status: 'scheduled',
  });
  assert.deepEqual(view.upgrade_state, {
    id: upgrade.id,
    status: 'completed',
    due_now_cents: 7000,
    next_total_cents: 8000,
    recurring_total_cents: 8000,
    expires_at: MAY.toISOString(),
  });

  await state.paddleStore.updateDowngradeStatus(
    USER_ID,
    downgrade.id,
    'closed',
  );
  const afterClose = await buildSubscriptionView(USER_ID, {
    config: SANDBOX_CONFIG,
    paddleStore: state.paddleStore,
    serviceStore: state.serviceStore,
    now: () => NOW,
  });
  assert.equal(afterClose.pending_downgrade, null);
});

test('startCheckout creates customer, single intent, and bound transaction, then reuses them on repeat calls', async () => {
  const state = createInMemoryState();
  const fakeHttp = createFakePaddleHttp();
  const transport = createMemoryTransport();
  const logger = createLoggerFactory({
    level: 'warn',
    environment: 'test',
    version: 'test',
    transports: [transport],
  }).create();

  const service = createSubscriptionCheckoutService({
    config: SANDBOX_CONFIG,
    paddleStore: state.paddleStore,
    serviceStore: state.serviceStore,
    logger,
    paddleHttp: fakeHttp.client,
    now: () => NOW,
  });

  const first = await service.startCheckout(state.user, 'paid_starter');
  assert.equal(first.environment, 'sandbox');
  assert.equal(first.client_token, 'test_client_token_sandbox');
  assert.equal(first.transaction_id, 'txn_test_1');
  assert.ok(first.intent_id);
  assert.equal(fakeHttp.createdCustomers.length, 1);
  assert.equal(fakeHttp.createdTransactions.length, 1);
  assert.deepEqual(fakeHttp.createdTransactions[0]?.custom_data, {
    user_id: USER_ID,
    intent_id: first.intent_id,
    [PADDLE_CHECKOUT_REFERENCE]: state.getOpenIntent()?.providerReference,
  });

  const second = await service.startCheckout(state.user, 'paid_starter');
  assert.deepEqual(second, first);
  assert.equal(fakeHttp.createdCustomers.length, 1);
  assert.equal(fakeHttp.createdTransactions.length, 1);

  const switched = await service.startCheckout(state.user, 'paid_pro');
  assert.notEqual(switched.intent_id, first.intent_id);
  assert.equal(switched.transaction_id, 'txn_test_2');
  assert.equal(fakeHttp.createdCustomers.length, 1);
  assert.equal(state.getClosedIntents().length, 1);
});

test('startCheckout rejects active subscriptions, environment mismatches, and disabled subscriptions', async () => {
  const transport = createMemoryTransport();
  const logger = createLoggerFactory({
    level: 'warn',
    environment: 'test',
    version: 'test',
    transports: [transport],
  }).create();

  for (const status of ['active', 'trialing', 'past_due'] as const) {
    const state = createInMemoryState({
      subscription: {
        userId: USER_ID,
        tierId: 'paid_starter',
        environment: 'sandbox',
        customerId: 'ctm_1',
        subscriptionId: 'sub_1',
        providerStatus: status,
        paymentId: null,
        paidTierId: null,
        paidFrom: null,
        paidThrough: null,
        accessUntil: MAY,
        cancellationAt: null,
        renewalFailureId: null,
        renewalFailedAt: null,
        reconcileAt: null,
        projectionVersion: 1,
        updatedAt: NOW,
      },
    });
    const service = createSubscriptionCheckoutService({
      config: SANDBOX_CONFIG,
      paddleStore: state.paddleStore,
      serviceStore: state.serviceStore,
      logger,
      paddleHttp: createFakePaddleHttp().client,
      now: () => NOW,
    });
    await assert.rejects(service.startCheckout(state.user, 'paid_pro'), {
      statusCode: 409,
      code: 'SUBSCRIPTION_ALREADY_ACTIVE',
    });
  }

  const mismatchState = createInMemoryState({
    subscription: {
      userId: USER_ID,
      tierId: 'free',
      environment: 'live',
      customerId: 'ctm_live',
      subscriptionId: null,
      providerStatus: 'canceled',
      paymentId: null,
      paidTierId: null,
      paidFrom: null,
      paidThrough: null,
      accessUntil: null,
      cancellationAt: null,
      renewalFailureId: null,
      renewalFailedAt: null,
      reconcileAt: null,
      projectionVersion: 1,
      updatedAt: NOW,
    },
  });
  const mismatchService = createSubscriptionCheckoutService({
    config: SANDBOX_CONFIG,
    paddleStore: mismatchState.paddleStore,
    serviceStore: mismatchState.serviceStore,
    logger,
    paddleHttp: createFakePaddleHttp().client,
    now: () => NOW,
  });
  await assert.rejects(
    mismatchService.startCheckout(mismatchState.user, 'paid_starter'),
    {
      statusCode: 409,
      code: 'BILLING_ENVIRONMENT_MISMATCH',
    },
  );

  const disabledService = createSubscriptionCheckoutService({
    config: { checkoutEnvironment: undefined, subscriptionsEnabled: false },
    paddleStore: createInMemoryState().paddleStore,
    serviceStore: createInMemoryState().serviceStore,
    logger,
    now: () => NOW,
  });
  await assert.rejects(
    disabledService.startCheckout(createUser(), 'paid_starter'),
    {
      statusCode: 503,
      code: 'BILLING_SUBSCRIPTIONS_DISABLED',
    },
  );
});

test('startCheckout sanitizes Paddle provider failures and resets createAttemptedAt on definitive rejection', async () => {
  const state = createInMemoryState();
  const fakeHttp = createFakePaddleHttp({
    onCreateTransaction: () => Promise.reject(new PaddleHttpError(422)),
  });
  const transport = createMemoryTransport();
  const logger = createLoggerFactory({
    level: 'warn',
    environment: 'test',
    version: 'test',
    transports: [transport],
  }).create();

  const service = createSubscriptionCheckoutService({
    config: SANDBOX_CONFIG,
    paddleStore: state.paddleStore,
    serviceStore: state.serviceStore,
    logger,
    paddleHttp: fakeHttp.client,
    now: () => NOW,
  });

  await assert.rejects(service.startCheckout(state.user, 'paid_starter'), {
    statusCode: 503,
    code: 'BILLING_PROVIDER_UNAVAILABLE',
  });
  assert.equal(state.getOpenIntent()?.createAttemptedAt, null);
  assert.ok(!JSON.stringify(transport.records).includes(SECRET_API_KEY));
});

test('verifyCheckout marks confirmation_pending, reconciles user tier, and handles transient errors gracefully', async () => {
  const state = createInMemoryState();
  const fakeHttp = createFakePaddleHttp();
  const transport = createMemoryTransport();
  const logger = createLoggerFactory({
    level: 'warn',
    environment: 'test',
    version: 'test',
    transports: [transport],
  }).create();

  const service = createSubscriptionCheckoutService({
    config: SANDBOX_CONFIG,
    paddleStore: state.paddleStore,
    serviceStore: state.serviceStore,
    logger,
    paddleHttp: fakeHttp.client,
    now: () => NOW,
  });

  const checkout = await service.startCheckout(state.user, 'paid_starter');
  const intent = must(state.getOpenIntent(), 'expected open checkout intent');
  const customerId = must(intent.customerId, 'expected customerId');

  // First simulate transient Paddle failure during verify: confirmation_pending is saved and 200 view is returned.
  const transientService = createSubscriptionCheckoutService({
    config: SANDBOX_CONFIG,
    paddleStore: state.paddleStore,
    serviceStore: state.serviceStore,
    logger,
    paddleHttp: {
      ...fakeHttp.client,
      getTransaction: () => Promise.reject(new PaddleHttpError(503)),
    },
    now: () => NOW,
  });

  const pendingView = await transientService.verifyCheckout(USER_ID, {
    intentId: checkout.intent_id,
    transactionId: checkout.transaction_id,
  });
  assert.equal(pendingView.tier_id, 'free');
  assert.equal(
    pendingView.checkout_options.open_intent?.confirmation_pending,
    true,
  );
  const pendingIntent = must(state.getOpenIntent(), 'expected pending intent');
  assert.equal(pendingIntent.confirmationPending, true);
  assert.ok(pendingIntent.reconcileAt && pendingIntent.reconcileAt > NOW);

  // Now simulate Paddle reporting the checkout completed with an active subscription.
  fakeHttp.transactions.set(checkout.transaction_id, {
    id: checkout.transaction_id,
    customer_id: customerId,
    subscription_id: 'sub_new_1',
    status: 'completed',
    origin: 'api',
    items: [{ price: { id: 'pri_sandbox_starter' }, quantity: 1 }],
    billing_period: {
      starts_at: JAN.toISOString(),
      ends_at: MAY.toISOString(),
    },
    payments: [],
    custom_data: {
      user_id: USER_ID,
      intent_id: intent.id,
      [PADDLE_CHECKOUT_REFERENCE]: intent.providerReference,
    },
    checkout: null,
    updated_at: NOW.toISOString(),
  });
  fakeHttp.subscriptions.set('sub_new_1', {
    id: 'sub_new_1',
    customer_id: customerId,
    status: 'active',
    items: [{ price: { id: 'pri_sandbox_starter' }, quantity: 1 }],
    current_billing_period: {
      starts_at: JAN.toISOString(),
      ends_at: MAY.toISOString(),
    },
    scheduled_change: null,
    canceled_at: null,
    next_billed_at: MAY.toISOString(),
    custom_data: null,
  });

  const confirmedView = await service.verifyCheckout(USER_ID, {
    intentId: checkout.intent_id,
    transactionId: checkout.transaction_id,
  });
  assert.equal(confirmedView.tier_id, 'paid_starter');
  assert.equal(confirmedView.status, 'active');
  assert.equal(confirmedView.checkout_options.open_intent, null);
  assert.equal(confirmedView.portal_available, true);
  assert.equal(state.user.tierId, 'paid_starter');
  assert.equal(state.getOpenIntent(), null);
});
