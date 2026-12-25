import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { type TestContext, test } from 'node:test';
import { z } from 'zod';

import { buildApp } from '../../../src/app.ts';
import { CSRF_HEADER, csrfProof } from '../../../src/auth/csrf.ts';
import { generateSessionSecret } from '../../../src/auth/session.ts';
import { sessionCookieName } from '../../../src/auth/session-http.ts';
import {
  createPaddleHttpClient,
  type PaddleHttpClient,
  PaddleHttpError,
  type PaddleSubscription,
  type PaddleTransaction,
} from '../../../src/billing/paddle-http.ts';
import { PADDLE_CHECKOUT_REFERENCE } from '../../../src/billing/paddle-reader.ts';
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
  ResolvedSession,
  Tier,
  User,
  UserSession,
  UserSubscription,
} from '../../../src/db/service/types.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';
import { createTestConfig } from '../../fixtures/config.ts';
import {
  must,
  readError,
  readJson,
  readJsonObject,
} from '../../helpers/assert.ts';
import {
  createStubServiceReader,
  createStubServiceStore,
  createStubSqlPool,
} from '../../helpers/store-stubs.ts';

const OpenIntentSchema = z.object({
  intent_id: z.string(),
  tier_id: z.string(),
  transaction_id: z.string().nullable(),
  confirmation_pending: z.boolean(),
});
const SubscriptionViewSchema = z.object({
  tier_id: z.string(),
  status: z.string(),
  environment: z.string().nullable(),
  paid_from: z.string().nullable(),
  paid_through: z.string().nullable(),
  access_until: z.string().nullable(),
  portal_available: z.boolean(),
  checkout_options: z.object({
    enabled: z.boolean(),
    available_tiers: z.array(z.unknown()),
    open_intent: OpenIntentSchema.nullable(),
  }),
});
const CheckoutStartResultSchema = z.object({
  intent_id: z.string(),
  transaction_id: z.string(),
  environment: z.string(),
  client_token: z.string(),
});

const NOW = new Date('2026-04-10T12:00:00.000Z');
const PERIOD_START = new Date('2026-04-10T00:00:00.000Z');
const PERIOD_END = new Date('2026-05-10T00:00:00.000Z');
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SECRET_API_KEY = 'pdl_sdbx_apikey_contract_secret_value';

const SANDBOX_PADDLE: PaddleConfig = {
  checkoutEnvironment: 'sandbox',
  subscriptionsEnabled: true,
  sandbox: {
    apiKey: SECRET_API_KEY,
    clientToken: 'test_sandbox_client_token',
    webhookSecret: 'pdl_ntfset_contract_secret',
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
    createdAt: PERIOD_START,
  },
  {
    id: 'paid_starter',
    name: 'Starter',
    dailySearchCap: 10000,
    monthlySearchCap: null,
    creditPerSearch: 1,
    monthlyPriceCents: 1000,
    createdAt: PERIOD_START,
  },
  {
    id: 'paid_pro',
    name: 'Pro',
    dailySearchCap: null,
    monthlySearchCap: null,
    creditPerSearch: 1,
    monthlyPriceCents: 8000,
    createdAt: PERIOD_START,
  },
];

function createHarness(
  t: TestContext,
  options: {
    paddleConfig?: PaddleConfig;
    subscription?: UserSubscription | null;
    downgrade?: PaddleDowngrade | null;
    upgrade?: PaddleUpgrade | null;
    failNextGetTransaction?: boolean;
  } = {},
) {
  const paddleConfig = options.paddleConfig ?? SANDBOX_PADDLE;
  const config = createTestConfig({ paddle: paddleConfig });
  const secret = generateSessionSecret();
  const user: User = {
    id: USER_ID,
    email: 'subscriber@example.com',
    tierId: options.subscription?.tierId ?? 'free',
    passwordHash: null,
    securityVersion: 0,
    googleLinkRevision: 0,
    fullName: null,
    avatarUrl: null,
    createdAt: PERIOD_START,
    updatedAt: PERIOD_START,
  };
  const session: UserSession = {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    userId: USER_ID,
    securityVersion: 0,
    signInMethod: 'password',
    createdAt: NOW,
    lastActivityAt: NOW,
    idleExpiresAt: new Date(NOW.getTime() + 3_600_000),
    absoluteExpiresAt: new Date(NOW.getTime() + 86_400_000),
    revokedAt: null,
    revocationReason: null,
    deviceLabel: 'Test',
  };

  let subscription: UserSubscription | null = options.subscription ?? null;
  let openIntent: PaddleCheckoutIntent | null = null;
  let downgrade: PaddleDowngrade | null = options.downgrade ?? null;
  let upgrade: PaddleUpgrade | null = options.upgrade ?? null;

  const paddleStore: PaddleStore = {
    getSubscriptionByUserId(userId) {
      return Promise.resolve(
        subscription?.userId === userId ? subscription : null,
      );
    },
    ensureSubscriptionRow(userId) {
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
    findSubscriptionByCustomerId(environment, customerId) {
      if (
        subscription &&
        subscription.environment === environment &&
        subscription.customerId === customerId
      ) {
        return Promise.resolve(subscription);
      }
      return Promise.resolve(null);
    },
    findSubscriptionBySubscriptionId(environment, subscriptionId) {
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
    applyProjectedSubscription(
      userId,
      expectedVersion,
      projection: SubscriptionProjection,
    ) {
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
    listDueSubscriptionReconciliations() {
      return Promise.resolve([]);
    },
    claimDueSubscriptionReconciliation() {
      return Promise.resolve(false);
    },
    scheduleSubscriptionReconciliation() {
      assert.fail('Unexpected subscription change');
    },
    getOpenCheckoutIntent(userId) {
      return Promise.resolve(
        openIntent &&
          openIntent.userId === userId &&
          openIntent.closedAt === null
          ? openIntent
          : null,
      );
    },
    createCheckoutIntent(input: NewCheckoutIntent) {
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
    updateCheckoutIntent(userId, id, patch: CheckoutIntentPatch) {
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
    closeCheckoutIntent(userId, id, closedAt) {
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
      openIntent = null;
      return Promise.resolve(closed);
    },
    listDueCheckoutIntentReconciliations() {
      return Promise.resolve([]);
    },
    claimDueCheckoutIntentReconciliation() {
      return Promise.resolve(false);
    },
    getUpgradeByUserId(userId) {
      return Promise.resolve(upgrade?.userId === userId ? upgrade : null);
    },
    upsertUpgrade(input) {
      upgrade = { ...input, createdAt: NOW, updatedAt: NOW };
      return Promise.resolve(upgrade);
    },
    updateUpgradeStatus(userId, id, status) {
      if (!upgrade || upgrade.userId !== userId || upgrade.id !== id) {
        return Promise.resolve(null);
      }
      upgrade = { ...upgrade, status, updatedAt: NOW };
      return Promise.resolve(upgrade);
    },
    getDowngradeByUserId(userId) {
      return Promise.resolve(downgrade?.userId === userId ? downgrade : null);
    },
    upsertDowngrade(input) {
      downgrade = {
        ...input,
        requestedAt: input.requestedAt ?? NOW,
        updatedAt: NOW,
      };
      return Promise.resolve(downgrade);
    },
    updateDowngradeStatus(userId, id, status) {
      if (!downgrade || downgrade.userId !== userId || downgrade.id !== id) {
        return Promise.resolve(null);
      }
      downgrade = { ...downgrade, status, updatedAt: NOW };
      return Promise.resolve(downgrade);
    },
    enqueuePaddleEvent() {
      return Promise.resolve({ inserted: true });
    },
    leaseDuePaddleEvents() {
      return Promise.resolve([]);
    },
    markPaddleEventProcessed() {
      return Promise.resolve(true);
    },
    releasePaddleEventForRetry() {
      return Promise.resolve(true);
    },
  };

  const reader = createStubServiceReader({
    findUserById: (id: string) => Promise.resolve(id === user.id ? user : null),
    findAllTiers: () => Promise.resolve(TIERS),
  });
  const serviceStore = createStubServiceStore({
    resolveSession(): Promise<ResolvedSession | null> {
      return Promise.resolve({ user, session });
    },
    renewSession(): Promise<UserSession | null> {
      return Promise.resolve(session);
    },
    withSnapshot(fn) {
      return fn(reader);
    },
  });

  const transactions = new Map<string, PaddleTransaction>();
  const subscriptions = new Map<string, PaddleSubscription>();
  let customerCount = 0;
  let transactionCount = 0;
  let shouldFailGetTransaction = options.failNextGetTransaction ?? false;
  const environment: PaddleEnvironment =
    paddleConfig.checkoutEnvironment ?? 'sandbox';

  const paddleHttp: PaddleHttpClient = {
    ...createPaddleHttpClient(environment, SECRET_API_KEY, {
      fetch: () => assert.fail('Unexpected Paddle network request'),
    }),
    environment,
    createCustomer(body) {
      customerCount += 1;
      return Promise.resolve({
        id: `ctm_contract_${customerCount}`,
        email: body.email,
        status: 'active',
        custom_data: body.custom_data ?? null,
      });
    },
    createTransaction(body) {
      transactionCount += 1;
      const txn: PaddleTransaction = {
        id: `txn_contract_${transactionCount}`,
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
    getTransaction(id) {
      if (shouldFailGetTransaction) {
        shouldFailGetTransaction = false;
        return Promise.reject(new PaddleHttpError(503));
      }
      const txn = transactions.get(id);
      if (!txn) return Promise.reject(new PaddleHttpError(404));
      return Promise.resolve(txn);
    },
    listTransactions(filters) {
      return Promise.resolve(
        [...transactions.values()].filter((row) => {
          if (filters.customer_id && row.customer_id !== filters.customer_id) {
            return false;
          }
          if (
            filters.subscription_id &&
            row.subscription_id !== filters.subscription_id
          ) {
            return false;
          }
          if (filters.status && row.status !== filters.status) return false;
          if (filters.origin && row.origin !== filters.origin) return false;
          return true;
        }),
      );
    },
    getSubscription(id) {
      const sub = subscriptions.get(id);
      if (!sub) return Promise.reject(new PaddleHttpError(404));
      return Promise.resolve(sub);
    },
    listSubscriptionsByCustomer(customerId) {
      return Promise.resolve(
        [...subscriptions.values()].filter(
          (sub) => sub.customer_id === customerId,
        ),
      );
    },
  };

  const transport = createMemoryTransport();
  const logger = createLoggerFactory({
    level: 'warn',
    environment: 'test',
    version: 'test',
    transports: [transport],
  }).create();

  const app = buildApp({
    config,
    logger,
    servicePool: createStubSqlPool(),
    serviceStore,
    paddle: { store: paddleStore, http: paddleHttp },
    now: () => NOW,
  });
  t.after(() => app.close());

  const cookie = `${sessionCookieName(config.auth)}=${secret}`;
  const csrfToken = csrfProof(secret, 'session');
  const origin = config.auth.appOrigin;

  return {
    app,
    user,
    cookie,
    csrfHeaders: { cookie, origin, [CSRF_HEADER]: csrfToken },
    transactions,
    subscriptions,
    transport,
    getOpenIntent: () => openIntent,
    getCustomerCount: () => customerCount,
    getTransactionCount: () => transactionCount,
    setFailNextGetTransaction: (value: boolean) => {
      shouldFailGetTransaction = value;
    },
  };
}

test('GET /v1/billing/subscription returns canonical wire shape with no-store header', async (t) => {
  const { app, cookie } = createHarness(t);

  const response = await app.inject({
    method: 'GET',
    url: '/v1/billing/subscription',
    headers: { cookie },
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.deepEqual(readJsonObject(response), {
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
});

test('POST /v1/billing/subscription/checkout happy path and single open intent reuse', async (t) => {
  const {
    app,
    cookie,
    csrfHeaders,
    getCustomerCount,
    getTransactionCount,
    transactions,
    getOpenIntent,
  } = createHarness(t);

  const first = await app.inject({
    method: 'POST',
    url: '/v1/billing/subscription/checkout',
    headers: csrfHeaders,
    payload: { tier_id: 'paid_starter' },
  });
  assert.equal(first.statusCode, 200);
  assert.equal(first.headers['cache-control'], 'no-store');
  const firstBody = readJson(first, CheckoutStartResultSchema);
  assert.equal(firstBody.environment, 'sandbox');
  assert.equal(firstBody.client_token, 'test_sandbox_client_token');
  assert.equal(firstBody.transaction_id, 'txn_contract_1');
  assert.ok(firstBody.intent_id);
  assert.ok(!first.body.includes(SECRET_API_KEY));

  const createdTxn = transactions.get(firstBody.transaction_id);
  assert.deepEqual(createdTxn?.custom_data, {
    user_id: USER_ID,
    intent_id: firstBody.intent_id,
    [PADDLE_CHECKOUT_REFERENCE]: getOpenIntent()?.providerReference,
  });

  // Repeating for the same tier reuses the single open intent, customer, and transaction.
  const second = await app.inject({
    method: 'POST',
    url: '/v1/billing/subscription/checkout',
    headers: csrfHeaders,
    payload: { tier_id: 'paid_starter' },
  });
  assert.equal(second.statusCode, 200);
  assert.deepEqual(readJson(second, CheckoutStartResultSchema), firstBody);
  assert.equal(getCustomerCount(), 1);
  assert.equal(getTransactionCount(), 1);

  // GET reflects the open intent.
  const subResponse = await app.inject({
    method: 'GET',
    url: '/v1/billing/subscription',
    headers: { cookie },
  });
  assert.equal(subResponse.statusCode, 200);
  assert.deepEqual(
    readJson(subResponse, SubscriptionViewSchema).checkout_options.open_intent,
    {
      intent_id: firstBody.intent_id,
      tier_id: 'paid_starter',
      transaction_id: firstBody.transaction_id,
      confirmation_pending: false,
    },
  );
});

test('POST /v1/billing/subscription/checkout rejects invalid tier_id with 400', async (t) => {
  const { app, csrfHeaders } = createHarness(t);

  for (const payload of [
    { tier_id: 'free' },
    { tier_id: 'enterprise' },
    { tier_id: 123 },
    {},
  ]) {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/billing/subscription/checkout',
      headers: csrfHeaders,
      payload,
    });
    assert.equal(response.statusCode, 400);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(readError(response).error.code, 'INVALID_TIER');
  }
});

test('POST /v1/billing/subscription/checkout rejects duplicate active subscription with 409', async (t) => {
  const { app, csrfHeaders } = createHarness(t, {
    subscription: {
      userId: USER_ID,
      tierId: 'paid_starter',
      environment: 'sandbox',
      customerId: 'ctm_existing',
      subscriptionId: 'sub_existing',
      providerStatus: 'active',
      paymentId: 'txn_paid',
      paidTierId: 'paid_starter',
      paidFrom: PERIOD_START,
      paidThrough: PERIOD_END,
      accessUntil: PERIOD_END,
      cancellationAt: null,
      renewalFailureId: null,
      renewalFailedAt: null,
      reconcileAt: PERIOD_END,
      projectionVersion: 1,
      updatedAt: NOW,
    },
  });

  const response = await app.inject({
    method: 'POST',
    url: '/v1/billing/subscription/checkout',
    headers: csrfHeaders,
    payload: { tier_id: 'paid_pro' },
  });
  assert.equal(response.statusCode, 409);
  assert.equal(readError(response).error.code, 'SUBSCRIPTION_ALREADY_ACTIVE');
});

test('POST /v1/billing/subscription/checkout rejects environment mismatch with 409', async (t) => {
  const { app, csrfHeaders } = createHarness(t, {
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

  const response = await app.inject({
    method: 'POST',
    url: '/v1/billing/subscription/checkout',
    headers: csrfHeaders,
    payload: { tier_id: 'paid_starter' },
  });
  assert.equal(response.statusCode, 409);
  assert.equal(readError(response).error.code, 'BILLING_ENVIRONMENT_MISMATCH');
});

test('subscriptions disabled returns 503 on checkout/verify and enabled:false on GET', async (t) => {
  const { app, cookie, csrfHeaders } = createHarness(t, {
    paddleConfig: {
      checkoutEnvironment: undefined,
      subscriptionsEnabled: false,
    },
  });

  const readRes = await app.inject({
    method: 'GET',
    url: '/v1/billing/subscription',
    headers: { cookie },
  });
  assert.equal(readRes.statusCode, 200);
  const readBody = readJson(readRes, SubscriptionViewSchema);
  assert.equal(readBody.checkout_options.enabled, false);
  assert.deepEqual(readBody.checkout_options.available_tiers, []);

  const checkoutRes = await app.inject({
    method: 'POST',
    url: '/v1/billing/subscription/checkout',
    headers: csrfHeaders,
    payload: { tier_id: 'paid_starter' },
  });
  assert.equal(checkoutRes.statusCode, 503);
  assert.equal(
    readError(checkoutRes).error.code,
    'BILLING_SUBSCRIPTIONS_DISABLED',
  );

  const verifyRes = await app.inject({
    method: 'POST',
    url: '/v1/billing/subscription/checkout/verify',
    headers: csrfHeaders,
    payload: {},
  });
  assert.equal(verifyRes.statusCode, 503);
  assert.equal(
    readError(verifyRes).error.code,
    'BILLING_SUBSCRIPTIONS_DISABLED',
  );
});

test('session and CSRF guards are enforced across subscription routes', async (t) => {
  const { app, cookie, csrfHeaders } = createHarness(t);

  // GET requires session cookie (rejects unauthenticated and bearer-only)
  for (const headers of [{}, { authorization: 'Bearer sk_live_example' }]) {
    const res = await app.inject({
      method: 'GET',
      url: '/v1/billing/subscription',
      headers,
    });
    assert.equal(res.statusCode, 401);
    assert.equal(res.headers['cache-control'], 'no-store');
  }

  // POST routes require session
  for (const url of [
    '/v1/billing/subscription/checkout',
    '/v1/billing/subscription/checkout/verify',
  ]) {
    const noSession = await app.inject({ method: 'POST', url, payload: {} });
    assert.equal(noSession.statusCode, 401);
    assert.equal(noSession.headers['cache-control'], 'no-store');

    const noCsrf = await app.inject({
      method: 'POST',
      url,
      headers: { cookie, origin: csrfHeaders.origin },
      payload: {},
    });
    assert.equal(noCsrf.statusCode, 403);
    assert.equal(noCsrf.headers['cache-control'], 'no-store');

    const badOrigin = await app.inject({
      method: 'POST',
      url,
      headers: {
        cookie,
        origin: 'https://evil.example',
        [CSRF_HEADER]: csrfHeaders[CSRF_HEADER],
      },
      payload: {},
    });
    assert.equal(badOrigin.statusCode, 403);
  }
});

test('POST /v1/billing/subscription/checkout/verify marks confirmation_pending and reconciles users.tier_id', async (t) => {
  const {
    app,
    user,
    csrfHeaders,
    transactions,
    subscriptions,
    transport,
    getOpenIntent,
    setFailNextGetTransaction,
  } = createHarness(t);

  // Invalid verify inputs are rejected with 400.
  const badIntent = await app.inject({
    method: 'POST',
    url: '/v1/billing/subscription/checkout/verify',
    headers: csrfHeaders,
    payload: { intent_id: 'not-a-uuid' },
  });
  assert.equal(badIntent.statusCode, 400);
  assert.equal(readError(badIntent).error.code, 'INVALID_INTENT_ID');

  const badTxn = await app.inject({
    method: 'POST',
    url: '/v1/billing/subscription/checkout/verify',
    headers: csrfHeaders,
    payload: { transaction_id: 'bad_id' },
  });
  assert.equal(badTxn.statusCode, 400);
  assert.equal(readError(badTxn).error.code, 'INVALID_TRANSACTION_ID');

  // Start checkout first.
  const startRes = await app.inject({
    method: 'POST',
    url: '/v1/billing/subscription/checkout',
    headers: csrfHeaders,
    payload: { tier_id: 'paid_starter' },
  });
  assert.equal(startRes.statusCode, 200);
  const started = readJson(startRes, CheckoutStartResultSchema);
  const openIntent = must(getOpenIntent(), 'expected open intent');
  const customerId = must(openIntent.customerId, 'expected customerId');

  // Simulate transient Paddle failure during first verify: marks confirmation_pending and returns 200.
  setFailNextGetTransaction(true);
  const deferredRes = await app.inject({
    method: 'POST',
    url: '/v1/billing/subscription/checkout/verify',
    headers: csrfHeaders,
    payload: {
      intent_id: started.intent_id,
      transaction_id: started.transaction_id,
    },
  });
  assert.equal(deferredRes.statusCode, 200);
  assert.equal(deferredRes.headers['cache-control'], 'no-store');
  const deferredView = readJson(deferredRes, SubscriptionViewSchema);
  assert.equal(deferredView.tier_id, 'free');
  assert.equal(
    deferredView.checkout_options.open_intent?.confirmation_pending,
    true,
  );
  const deferredIntent = must(getOpenIntent(), 'expected deferred intent');
  assert.equal(deferredIntent.confirmationPending, true);
  assert.ok(deferredIntent.reconcileAt && deferredIntent.reconcileAt > NOW);

  // Now Paddle marks the transaction completed and creates an active subscription.
  transactions.set(started.transaction_id, {
    id: started.transaction_id,
    customer_id: customerId,
    subscription_id: 'sub_contract_1',
    status: 'completed',
    origin: 'api',
    items: [{ price: { id: 'pri_sandbox_starter' }, quantity: 1 }],
    billing_period: {
      starts_at: PERIOD_START.toISOString(),
      ends_at: PERIOD_END.toISOString(),
    },
    payments: [],
    custom_data: {
      user_id: USER_ID,
      intent_id: openIntent.id,
      [PADDLE_CHECKOUT_REFERENCE]: openIntent.providerReference,
    },
    checkout: null,
    updated_at: NOW.toISOString(),
  });
  subscriptions.set('sub_contract_1', {
    id: 'sub_contract_1',
    customer_id: customerId,
    status: 'active',
    items: [{ price: { id: 'pri_sandbox_starter' }, quantity: 1 }],
    current_billing_period: {
      starts_at: PERIOD_START.toISOString(),
      ends_at: PERIOD_END.toISOString(),
    },
    scheduled_change: null,
    canceled_at: null,
    next_billed_at: PERIOD_END.toISOString(),
    custom_data: null,
  });

  const verifiedRes = await app.inject({
    method: 'POST',
    url: '/v1/billing/subscription/checkout/verify',
    headers: csrfHeaders,
    payload: {
      intent_id: started.intent_id,
      transaction_id: started.transaction_id,
    },
  });
  assert.equal(verifiedRes.statusCode, 200);
  assert.equal(verifiedRes.headers['cache-control'], 'no-store');
  const verifiedView = readJson(verifiedRes, SubscriptionViewSchema);
  assert.equal(verifiedView.tier_id, 'paid_starter');
  assert.equal(verifiedView.status, 'active');
  assert.equal(verifiedView.environment, 'sandbox');
  assert.equal(verifiedView.paid_from, PERIOD_START.toISOString());
  assert.equal(verifiedView.paid_through, PERIOD_END.toISOString());
  assert.equal(verifiedView.access_until, PERIOD_END.toISOString());
  assert.equal(verifiedView.checkout_options.open_intent, null);
  assert.deepEqual(verifiedView.checkout_options.available_tiers, []);
  assert.equal(verifiedView.portal_available, true);

  // Confirm users.tier_id was updated atomically and intent was closed.
  assert.equal(user.tierId, 'paid_starter');
  assert.equal(getOpenIntent(), null);
  assert.ok(!JSON.stringify(transport.records).includes(SECRET_API_KEY));
});
