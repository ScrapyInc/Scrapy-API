import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { z } from 'zod';

import { buildApp } from '../../../src/app.ts';
import { CSRF_HEADER, csrfProof } from '../../../src/auth/csrf.ts';
import { generateSessionSecret } from '../../../src/auth/session.ts';
import { sessionCookieName } from '../../../src/auth/session-http.ts';
import type { PaddlePaidTier } from '../../../src/billing/paddle-prices.ts';
import { createPaddleProjector } from '../../../src/billing/paddle-projection.ts';
import { createPaddleReader } from '../../../src/billing/paddle-reader.ts';
import type { PaddleConfig } from '../../../src/config.ts';
import type {
  CreditBalance,
  CreditTransaction,
  Tier,
  User,
} from '../../../src/db/service/types.ts';
import { createTestConfig } from '../../fixtures/config.ts';
import {
  CHANGE_CONFIG,
  createChangeFixture,
  NOW,
  PERIOD_END,
  STARTER_PRICE,
  USER_ID,
} from '../../fixtures/subscription-changes.ts';
import { readError, readJson } from '../../helpers/assert.ts';
import {
  createStubServiceReader,
  createStubServiceStore,
  createStubSqlPool,
} from '../../helpers/store-stubs.ts';

const UpgradeQuoteSchema = z.object({
  id: z.string(),
  due_now_cents: z.number(),
  next_total_cents: z.number(),
  recurring_total_cents: z.number(),
  currency: z.string(),
  expires_at: z.string(),
  renews_at: z.string(),
});
const SubscriptionStateSchema = z.object({
  tier_id: z.string(),
  paid_through: z.string().nullable().optional(),
  upgrade_state: z.object({ status: z.string() }).nullable().optional(),
  pending_downgrade: z
    .object({
      target_tier_id: z.string(),
      effective_at: z.string(),
      status: z.string(),
    })
    .nullable()
    .optional(),
});

const UPGRADE_PREVIEW = '/v1/billing/subscription/upgrade/preview';
const UPGRADE_CONFIRM = '/v1/billing/subscription/upgrade/confirm';
const DOWNGRADE = '/v1/billing/subscription/downgrade';

function createHarness(
  t: TestContext,
  tier: PaddlePaidTier = 'paid_starter',
  paddle: PaddleConfig = CHANGE_CONFIG,
) {
  const fixture = createChangeFixture(tier);
  const config = createTestConfig({ paddle });
  const secret = generateSessionSecret();
  const cookie = `${sessionCookieName(config.auth)}=${secret}`;
  const headers = {
    cookie,
    origin: config.auth.appOrigin,
    [CSRF_HEADER]: csrfProof(secret, 'session'),
  };
  const balance: CreditBalance = {
    userId: USER_ID,
    balance: 250,
    updatedAt: NOW,
  };
  const ledger: CreditTransaction[] = [
    {
      id: 'credit_purchase',
      userId: USER_ID,
      amount: 250,
      amountCents: 250,
      reason: 'topup',
      referenceId: null,
      apiKeyId: null,
      createdAt: NOW,
    },
  ];
  const user: User = {
    ...fixture.user,
    email: 'subscriber@example.com',
    passwordHash: null,
    securityVersion: 0,
    googleLinkRevision: 0,
    fullName: null,
    avatarUrl: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const tiers: Tier[] = [
    {
      id: 'paid_starter',
      name: 'Starter',
      dailySearchCap: 1_000,
      monthlyPriceCents: 1000,
    },
    {
      id: 'paid_pro',
      name: 'Pro',
      dailySearchCap: null,
      monthlyPriceCents: 8000,
    },
  ].map((row) => ({
    ...row,
    monthlySearchCap: null,
    creditPerSearch: 1,
    createdAt: NOW,
  }));
  const reader = createStubServiceReader({
    findUserById: () =>
      Promise.resolve({ ...user, tierId: fixture.user.tierId }),
    findAllTiers: () => Promise.resolve(tiers),
    findTierById: (id) =>
      Promise.resolve(tiers.find((row) => row.id === id) ?? null),
    findCreditBalanceByUserId: () => Promise.resolve(balance),
    findCreditTransactionsByUserId: () => Promise.resolve(ledger),
  });
  const serviceStore = createStubServiceStore({
    resolveSession: () =>
      Promise.resolve({
        user,
        session: {
          id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          userId: USER_ID,
          securityVersion: 0,
          signInMethod: 'password',
          createdAt: NOW,
          lastActivityAt: NOW,
          idleExpiresAt: new Date(+NOW + 3_600_000),
          absoluteExpiresAt: new Date(+NOW + 86_400_000),
          revokedAt: null,
          revocationReason: null,
          deviceLabel: 'Test',
        },
      }),
    withSnapshot: (fn) => fn(reader),
  });
  const app = buildApp({
    config,
    logger: fixture.logger,
    servicePool: createStubSqlPool(),
    serviceStore,
    paddle: { store: fixture.paddleStore, http: fixture.paddleHttp },
    now: fixture.now,
  });
  t.after(() => app.close());
  return {
    ...fixture,
    app,
    headers,
    reader,
    post: (url: string, payload?: object) =>
      app.inject({ method: 'POST', url, headers, payload }),
  };
}

test('upgrade preview and confirm return the quote and immediately promote the user tier', async (t) => {
  const h = createHarness(t);
  const before = structuredClone([
    await h.reader.findCreditBalanceByUserId(USER_ID),
    await h.reader.findCreditTransactionsByUserId(USER_ID, 100),
  ]);
  const preview = await h.post(UPGRADE_PREVIEW);
  assert.equal(preview.statusCode, 200, preview.body);
  assert.equal(preview.headers['cache-control'], 'no-store');
  const quote = readJson(preview, UpgradeQuoteSchema);
  assert.match(quote.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(quote, {
    id: quote.id,
    due_now_cents: 2500,
    next_total_cents: 8000,
    recurring_total_cents: 8000,
    currency: 'USD',
    expires_at: new Date(+NOW + 120_000).toISOString(),
    renews_at: PERIOD_END.toISOString(),
  });
  assert.equal(
    (await h.paddleStore.getUpgradeByUserId(USER_ID))?.status,
    'quoted',
  );

  const response = await h.post(UPGRADE_CONFIRM, { id: quote.id });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.headers['cache-control'], 'no-store');
  const confirmBody = readJson(response, SubscriptionStateSchema);
  assert.equal(confirmBody.tier_id, 'paid_pro');
  assert.equal(confirmBody.upgrade_state?.status, 'completed');
  assert.equal((await h.reader.findUserById(USER_ID))?.tierId, 'paid_pro');
  assert.equal(h.previews.length, 2);
  assert.equal(h.updates.length, 1);
  assert.deepEqual(
    [
      await h.reader.findCreditBalanceByUserId(USER_ID),
      await h.reader.findCreditTransactionsByUserId(USER_ID, 100),
    ],
    before,
  );
});

test('upgrade confirmation rejects expired and stale quotes and changed Paddle amounts', async (t) => {
  const cases = [
    {
      name: 'expires at the exact boundary',
      code: 'UPGRADE_QUOTE_EXPIRED',
      change(h: ReturnType<typeof createHarness>) {
        h.setNow(new Date(+NOW + 120_000));
      },
    },
    {
      name: 'current period changed',
      code: 'UPGRADE_QUOTE_STALE',
      change(h: ReturnType<typeof createHarness>) {
        h.patchSubscription({
          paidThrough: new Date(+PERIOD_END + 86_400_000),
        });
      },
    },
    {
      name: 'current Paddle price changed',
      code: 'UPGRADE_QUOTE_STALE',
      change(h: ReturnType<typeof createHarness>) {
        h.provider.items = [{ price: { id: 'pri_changed' }, quantity: 1 }];
      },
    },
    {
      name: 'due now changed',
      code: 'UPGRADE_QUOTE_STALE',
      change(h: ReturnType<typeof createHarness>) {
        h.immediateTotals.balance = '2600';
      },
    },
    {
      name: 'recurring total changed',
      code: 'UPGRADE_QUOTE_STALE',
      change(h: ReturnType<typeof createHarness>) {
        h.recurringTotals.grand_total = '8100';
      },
    },
  ];
  for (const item of cases) {
    await t.test(item.name, async (t) => {
      const h = createHarness(t);
      const preview = await h.post(UPGRADE_PREVIEW);
      assert.equal(preview.statusCode, 200, preview.body);
      item.change(h);
      const result = await h.post(UPGRADE_CONFIRM, {
        id: readJson(preview, UpgradeQuoteSchema).id,
      });
      assert.equal(result.statusCode, 409, result.body);
      assert.equal(readError(result).error.code, item.code);
      assert.equal(h.updates.length, 0);
      assert.equal(h.user.tierId, 'paid_starter');
    });
  }
});

test('upgrade requires an active Starter subscription in the configured environment', async (t) => {
  const pro = createHarness(t, 'paid_pro');
  assert.equal((await pro.post(UPGRADE_PREVIEW)).statusCode, 409);

  const h = createHarness(t);
  const quote = await h.post(UPGRADE_PREVIEW);
  h.patchSubscription({ environment: 'live' });
  for (const [path, payload] of [
    [UPGRADE_PREVIEW, undefined],
    [UPGRADE_CONFIRM, { id: readJson(quote, UpgradeQuoteSchema).id }],
  ] as const) {
    const wrongEnvironment = await h.post(path, payload);
    assert.equal(wrongEnvironment.statusCode, 409);
    assert.equal(
      readError(wrongEnvironment).error.code,
      'BILLING_ENVIRONMENT_MISMATCH',
    );
  }
  h.patchSubscription({ environment: 'sandbox', providerStatus: 'canceled' });
  assert.equal((await h.post(UPGRADE_PREVIEW)).statusCode, 409);
  assert.equal(h.previews.length, 1);
  assert.equal(h.updates.length, 0);
});

test('upgrade mutations enforce session, CSRF, valid IDs, and subscription enablement', async (t) => {
  const h = createHarness(t);
  for (const url of [UPGRADE_PREVIEW, UPGRADE_CONFIRM]) {
    const anonymous = await h.app.inject({ method: 'POST', url });
    assert.equal(anonymous.statusCode, 401);
    assert.equal(anonymous.headers['cache-control'], 'no-store');
    const noProof = await h.app.inject({
      method: 'POST',
      url,
      headers: { cookie: h.headers.cookie, origin: h.headers.origin },
    });
    assert.equal(noProof.statusCode, 403);
    assert.equal(noProof.headers['cache-control'], 'no-store');
  }
  for (const payload of [undefined, {}, { id: 'not-a-uuid' }]) {
    const invalid = await h.post(UPGRADE_CONFIRM, payload);
    assert.equal(invalid.statusCode, 400);
    assert.equal(readError(invalid).error.code, 'INVALID_UPGRADE_ID');
  }
  const disabled = createHarness(t, 'paid_starter', {
    ...CHANGE_CONFIG,
    subscriptionsEnabled: false,
  });
  assert.equal((await disabled.post(UPGRADE_PREVIEW)).statusCode, 503);
  assert.equal(
    (await disabled.post(UPGRADE_CONFIRM, { id: USER_ID })).statusCode,
    503,
  );
  assert.equal(h.previews.length, 0);
  assert.equal(disabled.previews.length, 0);
});

test('downgrade schedules Paddle Starter pricing at renewal and retains Pro caps through the paid period', async (t) => {
  const h = createHarness(t, 'paid_pro');
  const before = structuredClone([
    await h.reader.findCreditBalanceByUserId(USER_ID),
    await h.reader.findCreditTransactionsByUserId(USER_ID, 100),
  ]);
  const effectiveAt = PERIOD_END.toISOString();
  const result = await h.post(DOWNGRADE, { effective_at: effectiveAt });
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(result.headers['cache-control'], 'no-store');
  const downgradeBody = readJson(result, SubscriptionStateSchema);
  assert.equal(downgradeBody.tier_id, 'paid_pro');
  assert.equal(downgradeBody.paid_through, effectiveAt);
  assert.deepEqual(downgradeBody.pending_downgrade, {
    target_tier_id: 'paid_starter',
    effective_at: effectiveAt,
    status: 'scheduled',
  });
  const downgrade = await h.paddleStore.getDowngradeByUserId(USER_ID);
  assert.equal(downgrade?.status, 'scheduled');
  assert.deepEqual(h.updates, [
    {
      items: [{ price_id: STARTER_PRICE, quantity: 1 }],
      proration_billing_mode: 'do_not_bill',
      custom_data: {
        account: 'existing metadata',
        scrapy_downgrade: downgrade.id,
      },
    },
  ]);
  assert.equal(
    (await h.reader.findTierById(h.user.tierId))?.dailySearchCap,
    null,
  );
  assert.equal(
    (await h.post(DOWNGRADE, { effective_at: effectiveAt })).statusCode,
    409,
  );
  assert.equal(h.updates.length, 1);

  const projector = createPaddleProjector({
    config: h.config,
    store: h.paddleStore,
    now: h.now,
    reader: createPaddleReader(h.config, h.paddleHttp),
  });
  h.setNow(new Date(+PERIOD_END - 1));
  await projector.reconcileUserSubscription({ userId: USER_ID });
  assert.equal(h.user.tierId, 'paid_pro');

  const newPeriod = {
    starts_at: effectiveAt,
    ends_at: '2026-06-01T00:00:00.000Z',
  };
  h.setNow(PERIOD_END);
  h.provider.next_billed_at = newPeriod.ends_at;
  h.provider.current_billing_period = newPeriod;
  h.transactions.push({
    id: 'txn_renewal',
    customer_id: h.provider.customer_id,
    subscription_id: h.provider.id,
    status: 'completed',
    origin: 'subscription_recurring',
    items: h.provider.items,
    billing_period: newPeriod,
    payments: [],
    custom_data: h.provider.custom_data,
    checkout: null,
    updated_at: effectiveAt,
  });
  await projector.reconcileUserSubscription({ userId: USER_ID });
  assert.equal(h.user.tierId, 'paid_starter');
  assert.equal(
    (await h.reader.findTierById(h.user.tierId))?.dailySearchCap,
    1_000,
  );
  assert.equal(
    (await h.paddleStore.getDowngradeByUserId(USER_ID))?.status,
    'closed',
  );
  assert.deepEqual(
    [
      await h.reader.findCreditBalanceByUserId(USER_ID),
      await h.reader.findCreditTransactionsByUserId(USER_ID, 100),
    ],
    before,
  );
});

test('downgrade rejects requests at the renewal lock, with cancellation, or with a stale boundary', async (t) => {
  const h = createHarness(t, 'paid_pro');
  const payload = { effective_at: PERIOD_END.toISOString() };
  const stale = await h.post(DOWNGRADE, {
    effective_at: new Date(+PERIOD_END + 1).toISOString(),
  });
  assert.equal(stale.statusCode, 409);
  h.patchSubscription({ cancellationAt: PERIOD_END });
  assert.equal((await h.post(DOWNGRADE, payload)).statusCode, 409);
  h.patchSubscription({ cancellationAt: null, environment: 'live' });
  const mismatch = await h.post(DOWNGRADE, payload);
  assert.equal(mismatch.statusCode, 409);
  assert.equal(readError(mismatch).error.code, 'BILLING_ENVIRONMENT_MISMATCH');

  const renewal = new Date(+NOW + 30 * 60_000);
  h.patchSubscription({ environment: 'sandbox', paidThrough: renewal });
  const locked = await h.post(DOWNGRADE, {
    effective_at: renewal.toISOString(),
  });
  assert.equal(locked.statusCode, 409, locked.body);
  assert.equal(readError(locked).error.code, 'DOWNGRADE_RENEWAL_LOCKED');
  assert.equal(h.updates.length, 0);
  assert.equal(await h.paddleStore.getDowngradeByUserId(USER_ID), null);
});

test('downgrade requires a session, CSRF, valid ISO timestamp, and enabled subscriptions', async (t) => {
  const h = createHarness(t, 'paid_pro');
  const anonymous = await h.app.inject({ method: 'POST', url: DOWNGRADE });
  assert.equal(anonymous.statusCode, 401);
  assert.equal(anonymous.headers['cache-control'], 'no-store');
  const csrf = await h.app.inject({
    method: 'POST',
    url: DOWNGRADE,
    headers: { cookie: h.headers.cookie, origin: h.headers.origin },
  });
  assert.equal(csrf.statusCode, 403);
  assert.equal(csrf.headers['cache-control'], 'no-store');
  for (const payload of [
    undefined,
    {},
    { effective_at: '2026-05-01' },
    { effective_at: '2026-04-31T00:00:00Z' },
  ]) {
    const invalid = await h.post(DOWNGRADE, payload);
    assert.equal(invalid.statusCode, 400, invalid.body);
  }
  const disabled = createHarness(t, 'paid_pro', {
    ...CHANGE_CONFIG,
    subscriptionsEnabled: false,
  });
  assert.equal(
    (await disabled.post(DOWNGRADE, { effective_at: PERIOD_END.toISOString() }))
      .statusCode,
    503,
  );
  assert.equal(h.updates.length, 0);
});
