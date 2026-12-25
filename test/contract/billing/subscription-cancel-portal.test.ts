import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { z } from 'zod';

import { buildApp } from '../../../src/app.ts';
import { CSRF_HEADER, csrfProof } from '../../../src/auth/csrf.ts';
import {
  digestSessionSecret,
  generateSessionSecret,
  sessionTimes,
} from '../../../src/auth/session.ts';
import { sessionCookieName } from '../../../src/auth/session-http.ts';
import {
  createPaddleHttpClient,
  type PaddleSubscription,
  type PaddleTransaction,
} from '../../../src/billing/paddle-http.ts';
import type {
  CreditBalance,
  CreditTransaction,
  UserSubscription,
} from '../../../src/db/service/types.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';
import { createTestConfig } from '../../fixtures/config.ts';
import {
  fetchInputUrl,
  must,
  readError,
  readJson,
  readJsonObject,
} from '../../helpers/assert.ts';
import {
  createStubPaddleStore,
  createStubServiceReader,
  createStubServiceStore,
  createStubSqlPool,
} from '../../helpers/store-stubs.ts';
import { makeSession, makeUser } from '../auth/fake-store.ts';

const BalanceSchema = z.object({ balance: z.number() });
const TransactionsListSchema = z.object({
  transactions: z.array(z.object({ id: z.string() })),
});
const SubscriptionViewSchema = z.object({
  tier_id: z.string(),
  cancellation_at: z.string().nullable(),
  access_until: z.string().nullable(),
});

const now = new Date('2026-04-10T12:00:00Z');
const periodStart = new Date('2026-04-10T00:00:00Z');
const periodEnd = new Date('2026-05-10T00:00:00Z');
const customerId = 'ctm_contract';
const subscriptionId = 'sub_contract';
const apiKey = 'test-paddle-api-key';
const token = 'test-portal-bearer-token';
const overviewUrl = `https://sandbox-customer-portal.paddle.com/overview?token=${token}`;
const paymentUrl = `https://sandbox-customer-portal.paddle.com/payment?token=${token}`;
const paddleSettings = {
  apiKey,
  clientToken: 'test-client-token',
  webhookSecret: 'test-webhook-secret',
  starterPriceId: 'pri_starter',
  proPriceId: 'pri_pro',
};

function createHarness(
  t: TestContext,
  options: {
    subscription?: Partial<UserSubscription>;
    subscriptionsEnabled?: boolean;
    portalOverview?: string;
    portalError?: Error;
  } = {},
) {
  const config = createTestConfig({
    paddle: {
      checkoutEnvironment: 'sandbox',
      subscriptionsEnabled: options.subscriptionsEnabled ?? true,
      sandbox: paddleSettings,
    },
  });
  const user = makeUser({ tierId: 'paid_starter' });
  const session = makeSession({ userId: user.id, ...sessionTimes(now) });
  const secret = generateSessionSecret();
  const secretDigest = digestSessionSecret(secret);
  const balance: CreditBalance = {
    userId: user.id,
    balance: 725,
    updatedAt: now,
  };
  const creditTransaction: CreditTransaction = {
    id: 'credit-topup',
    userId: user.id,
    amount: 725,
    amountCents: 1200,
    reason: 'topup',
    referenceId: 'prepaid',
    apiKeyId: null,
    createdAt: periodStart,
  };
  const reader = createStubServiceReader({
    findUserById: (userId) => Promise.resolve(userId === user.id ? user : null),
    findAllTiers: () => Promise.resolve([]),
    getCreditBalance: (userId) =>
      Promise.resolve(userId === user.id ? balance : null),
    readBillingTransactionPage: (userId) =>
      Promise.resolve({
        total: Number(userId === user.id),
        transactions: userId === user.id ? [creditTransaction] : [],
      }),
  });
  const serviceStore = createStubServiceStore({
    resolveSession: (digest) =>
      Promise.resolve(digest === secretDigest ? { user, session } : null),
    withSnapshot: (fn) => fn(reader),
  });
  const state: { row: UserSubscription } = {
    row: {
      userId: user.id,
      tierId: user.tierId,
      environment: 'sandbox',
      customerId,
      subscriptionId,
      providerStatus: 'active',
      paymentId: 'txn_contract',
      paidTierId: 'paid_starter',
      paidFrom: periodStart,
      paidThrough: periodEnd,
      accessUntil: periodEnd,
      cancellationAt: null,
      renewalFailureId: null,
      renewalFailedAt: null,
      reconcileAt: periodEnd,
      projectionVersion: 1,
      updatedAt: now,
      ...options.subscription,
    },
  };
  const paddleStore = createStubPaddleStore({
    getSubscriptionByUserId: (userId) =>
      Promise.resolve(userId === user.id ? state.row : null),
    getOpenCheckoutIntent: () => Promise.resolve(null),
    getDowngradeByUserId: () => Promise.resolve(null),
    getUpgradeByUserId: () => Promise.resolve(null),
    withUserSubscriptionLock(userId, run) {
      assert.equal(userId, user.id);
      return run(state.row, paddleStore);
    },
    applyProjectedSubscription(userId, version, projection) {
      assert.equal(userId, user.id);
      assert.equal(version, state.row.projectionVersion);
      state.row = {
        ...state.row,
        ...projection,
        projectionVersion: version + 1,
      };
      user.tierId = projection.tierId;
      return Promise.resolve(state.row);
    },
  });

  const billingPeriod = {
    starts_at: periodStart.toISOString(),
    ends_at: periodEnd.toISOString(),
  };
  const items = [{ price: { id: paddleSettings.starterPriceId }, quantity: 1 }];
  const payment: PaddleTransaction = {
    id: 'txn_contract',
    customer_id: customerId,
    subscription_id: subscriptionId,
    status: 'completed',
    origin: 'subscription_recurring',
    items,
    billing_period: billingPeriod,
    payments: [],
    custom_data: null,
    checkout: null,
    updated_at: now.toISOString(),
  };
  const paddleSubscription: PaddleSubscription = {
    id: subscriptionId,
    customer_id: customerId,
    status: 'active',
    items,
    current_billing_period: billingPeriod,
    scheduled_change: null,
    canceled_at: null,
    next_billed_at: periodEnd.toISOString(),
    custom_data: null,
  };
  const paddleRequests: Array<{
    method: string | undefined;
    path: string;
    body: unknown;
  }> = [];
  const subscriptionPath = `/subscriptions/${subscriptionId}`;
  const paddleHttp = createPaddleHttpClient('sandbox', apiKey, {
    fetch(input, init) {
      const { pathname } = new URL(fetchInputUrl(input));
      const body: unknown =
        typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      paddleRequests.push({ method: init?.method, path: pathname, body });
      if (
        pathname === `${subscriptionPath}/cancel` &&
        init?.method === 'POST'
      ) {
        paddleSubscription.scheduled_change = {
          action: 'cancel',
          effective_at: periodEnd.toISOString(),
        };
        return Promise.resolve(Response.json({ data: paddleSubscription }));
      }
      if (pathname === subscriptionPath) {
        if (init?.method === 'PATCH') {
          paddleSubscription.scheduled_change = null;
        }
        return Promise.resolve(Response.json({ data: paddleSubscription }));
      }
      if (pathname === '/transactions') {
        return Promise.resolve(Response.json({ data: [payment] }));
      }
      if (pathname === `/customers/${customerId}/portal-sessions`) {
        return Promise.resolve(
          Response.json({
            data: {
              customer_id: customerId,
              urls: {
                general: { overview: options.portalOverview ?? overviewUrl },
                subscriptions: [
                  {
                    id: subscriptionId,
                    update_subscription_payment_method: paymentUrl,
                    cancel_subscription: overviewUrl,
                  },
                ],
              },
            },
          }),
        );
      }
      assert.fail(`Unexpected Paddle request to ${pathname}`);
    },
  });
  const transport = createMemoryTransport();
  const logger = createLoggerFactory({
    level: 'info',
    environment: 'test',
    version: 'test',
    transports: [transport],
  }).create();
  const app = buildApp({
    config,
    logger,
    now: () => now,
    servicePool: createStubSqlPool(),
    serviceStore,
    paddle: {
      store: paddleStore,
      http: {
        ...paddleHttp,
        createCustomerPortalSession(...args) {
          if (options.portalError) return Promise.reject(options.portalError);
          return paddleHttp.createCustomerPortalSession(...args);
        },
      },
    },
  });
  t.after(() => app.close());
  const cookie = `${sessionCookieName(config.auth)}=${secret}`;
  const csrfHeaders = {
    cookie,
    origin: config.auth.appOrigin,
    [CSRF_HEADER]: csrfProof(secret, 'session'),
  };
  return { app, user, paddleRequests, transport, cookie, csrfHeaders };
}

const route = '/v1/billing/subscription';

test('cancel and resume reconcile Paddle state, retain paid caps, and leave prepaid credits intact', async (t) => {
  const { app, user, cookie, csrfHeaders, paddleRequests } = createHarness(t);
  const readCredits = async () => {
    const balanceRes = await app.inject({
      url: '/v1/billing/balance',
      headers: { cookie },
    });
    assert.equal(balanceRes.statusCode, 200);
    const txRes = await app.inject({
      url: '/v1/billing/transactions',
      headers: { cookie },
    });
    assert.equal(txRes.statusCode, 200);
    return [
      readJsonObject(balanceRes),
      readJsonObject(txRes),
      readJson(balanceRes, BalanceSchema),
      readJson(txRes, TransactionsListSchema),
    ] as const;
  };
  const creditsBefore = await readCredits();
  assert.equal(creditsBefore[2].balance, 725);
  const topupTx = must(creditsBefore[3].transactions[0], 'expected topup tx');
  assert.equal(topupTx.id, 'credit-topup');

  const cancel = await app.inject({
    method: 'POST',
    url: `${route}/cancel`,
    headers: csrfHeaders,
  });
  assert.equal(cancel.statusCode, 200, cancel.body);
  assert.equal(cancel.headers['cache-control'], 'no-store');
  const cancelBody = readJson(cancel, SubscriptionViewSchema);
  assert.equal(cancelBody.cancellation_at, periodEnd.toISOString());
  assert.equal(cancelBody.access_until, periodEnd.toISOString());
  assert.equal(cancelBody.tier_id, 'paid_starter');
  assert.equal(user.tierId, 'paid_starter');
  const creditsAfterCancel = (await readCredits()).slice(0, 2);
  assert.deepEqual(creditsAfterCancel, creditsBefore.slice(0, 2));

  const duplicateCancel = await app.inject({
    method: 'POST',
    url: `${route}/cancel`,
    headers: csrfHeaders,
  });
  assert.equal(duplicateCancel.statusCode, 409);
  const resume = await app.inject({
    method: 'POST',
    url: `${route}/resume`,
    headers: csrfHeaders,
  });
  assert.equal(resume.statusCode, 200, resume.body);
  assert.equal(resume.headers['cache-control'], 'no-store');
  assert.equal(readJson(resume, SubscriptionViewSchema).cancellation_at, null);
  assert.equal(user.tierId, 'paid_starter');
  const creditsAfterResume = (await readCredits()).slice(0, 2);
  assert.deepEqual(creditsAfterResume, creditsBefore.slice(0, 2));

  const duplicateResume = await app.inject({
    method: 'POST',
    url: `${route}/resume`,
    headers: csrfHeaders,
  });
  assert.equal(duplicateResume.statusCode, 409);
  assert.deepEqual(
    paddleRequests.filter(({ method }) => method !== 'GET'),
    [
      {
        method: 'POST',
        path: `/subscriptions/${subscriptionId}/cancel`,
        body: { effective_from: 'next_billing_period' },
      },
      {
        method: 'PATCH',
        path: `/subscriptions/${subscriptionId}`,
        body: { scheduled_change: null },
      },
    ],
  );
});

test('portal returns no-store authenticated overview and payment links', async (t) => {
  const { app, csrfHeaders, paddleRequests, transport } = createHarness(t);
  for (const [destination, url] of [
    ['overview', overviewUrl],
    ['payment', paymentUrl],
  ]) {
    const response = await app.inject({
      method: 'POST',
      url: `${route}/portal`,
      headers: csrfHeaders,
      payload: { destination },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.deepEqual(readJsonObject(response), { url });
  }
  assert.deepEqual(
    paddleRequests.map(({ body }) => body),
    [{ subscription_ids: [] }, { subscription_ids: [subscriptionId] }],
  );
  assert.ok(!JSON.stringify(transport.records).includes(token));
});

test('portal sanitizes an invalid origin and provider errors in responses and structured logs', async (t) => {
  const portalOverview = `https://sandbox-customer-portal.paddle.com.evil.com/?token=${token}`;
  for (const options of [
    { portalOverview },
    { portalError: new Error(`${overviewUrl} ${apiKey}`) },
  ]) {
    const { app, csrfHeaders, transport } = createHarness(t, options);
    const response = await app.inject({
      method: 'POST',
      url: `${route}/portal`,
      headers: csrfHeaders,
      payload: { destination: 'overview' },
    });
    assert.equal(response.statusCode, 503);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(readError(response).error.code, 'BILLING_PORTAL_UNAVAILABLE');
    assert.ok(transport.records.some(({ level }) => level === 'error'));
    const output = response.body + JSON.stringify(transport.records);
    for (const secret of [token, portalOverview, overviewUrl, apiKey])
      assert.ok(!output.includes(secret));
  }
});

test('all subscription mutations require a session and valid CSRF', async (t) => {
  const { app, csrfHeaders, cookie, paddleRequests } = createHarness(t);
  for (const action of ['cancel', 'resume', 'portal']) {
    const request = {
      method: 'POST' as const,
      url: `${route}/${action}`,
      payload: action === 'portal' ? { destination: 'overview' } : undefined,
    };
    const unauthorized = await app.inject(request);
    assert.equal(unauthorized.statusCode, 401);
    assert.equal(unauthorized.headers['cache-control'], 'no-store');
    const missingProof = await app.inject({
      ...request,
      headers: { cookie, origin: csrfHeaders.origin },
    });
    assert.equal(missingProof.statusCode, 403);
    const wrongOrigin = await app.inject({
      ...request,
      headers: { ...csrfHeaders, origin: 'https://other.example' },
    });
    assert.equal(wrongOrigin.statusCode, 403);
  }
  assert.deepEqual(paddleRequests, []);
});

test('subscription mutations reject disabled configuration and environment mismatch', async (t) => {
  const mismatch = createHarness(t, { subscription: { environment: 'live' } });
  const disabled = createHarness(t, { subscriptionsEnabled: false });
  for (const action of ['cancel', 'resume', 'portal']) {
    const request = {
      method: 'POST' as const,
      url: `${route}/${action}`,
      payload: action === 'portal' ? { destination: 'overview' } : undefined,
    };
    const conflict = await mismatch.app.inject({
      ...request,
      headers: mismatch.csrfHeaders,
    });
    assert.equal(conflict.statusCode, 409);
    const conflictCode = readError(conflict).error.code;
    assert.equal(conflictCode, 'BILLING_ENVIRONMENT_MISMATCH');
    const unavailable = await disabled.app.inject({
      ...request,
      headers: disabled.csrfHeaders,
    });
    assert.equal(unavailable.statusCode, 503);
    assert.equal(
      readError(unavailable).error.code,
      'BILLING_SUBSCRIPTIONS_DISABLED',
    );
  }
  assert.deepEqual(mismatch.paddleRequests, []);
  assert.deepEqual(disabled.paddleRequests, []);
});

test('portal rejects invalid destinations and a missing payment subscription without calling Paddle', async (t) => {
  const { app, csrfHeaders, paddleRequests } = createHarness(t, {
    subscription: { subscriptionId: null },
  });
  for (const payload of [
    undefined,
    {},
    { destination: 'cancel' },
    { destination: 5 },
  ]) {
    const response = await app.inject({
      method: 'POST',
      url: `${route}/portal`,
      headers: csrfHeaders,
      payload,
    });
    assert.equal(response.statusCode, 400);
    assert.equal(readError(response).error.code, 'INVALID_PORTAL_DESTINATION');
  }
  const response = await app.inject({
    method: 'POST',
    url: `${route}/portal`,
    headers: csrfHeaders,
    payload: { destination: 'payment' },
  });
  assert.equal(response.statusCode, 409);
  assert.equal(readError(response).error.code, 'BILLING_SUBSCRIPTION_MISSING');
  assert.deepEqual(paddleRequests, []);
});
