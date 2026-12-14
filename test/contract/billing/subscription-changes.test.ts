import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type pg from 'pg';

import { buildApp } from '../../../src/app.ts';
import { CSRF_HEADER, csrfProof } from '../../../src/auth/csrf.ts';
import { generateSessionSecret } from '../../../src/auth/session.ts';
import { sessionCookieName } from '../../../src/auth/session-http.ts';
import type { PaddlePaidTier } from '../../../src/billing/paddle-prices.ts';
import type { PaddleConfig } from '../../../src/config.ts';
import type { CreditBalance, CreditTransaction, ServiceReader, ServiceStore, Tier, User } from '../../../src/db/service/types.ts';
import { createTestConfig } from '../../fixtures/config.ts';
import { CHANGE_CONFIG, createChangeFixture, NOW, PERIOD_END, USER_ID } from '../../fixtures/subscription-changes.ts';

const UPGRADE_PREVIEW = '/v1/billing/subscription/upgrade/preview';
const UPGRADE_CONFIRM = '/v1/billing/subscription/upgrade/confirm';

function createHarness(t: TestContext, tier: PaddlePaidTier = 'paid_starter', paddle: PaddleConfig = CHANGE_CONFIG) {
  const fixture = createChangeFixture(tier);
  const config = createTestConfig({ paddle });
  const secret = generateSessionSecret();
  const cookie = `${sessionCookieName(config.auth)}=${secret}`;
  const headers = { cookie, origin: config.auth.appOrigin, [CSRF_HEADER]: csrfProof(secret, 'session') };
  const balance: CreditBalance = { userId: USER_ID, balance: 250, updatedAt: NOW };
  const ledger: CreditTransaction[] = [{
    id: 'credit_purchase', userId: USER_ID, amount: 250, amountCents: 250, reason: 'topup',
    referenceId: null, apiKeyId: null, createdAt: NOW,
  }];
  const user: User = {
    ...fixture.user, email: 'subscriber@example.com', passwordHash: null, securityVersion: 0,
    googleLinkRevision: 0, fullName: null, avatarUrl: null, createdAt: NOW, updatedAt: NOW,
  };
  const tiers: Tier[] = [
    { id: 'paid_starter', name: 'Starter', dailySearchCap: 1_000, monthlyPriceCents: 1000 },
    { id: 'paid_pro', name: 'Pro', dailySearchCap: null, monthlyPriceCents: 8000 },
  ].map((row) => ({ ...row, monthlySearchCap: null, creditPerSearch: 1, creditPerBatchQuery: 1, createdAt: NOW }));
  const reader = {
    findUserById: async () => ({ ...user, tierId: fixture.user.tierId }),
    findAllTiers: async () => tiers,
    findTierById: async (id) => tiers.find((row) => row.id === id) ?? null,
    findCreditBalanceByUserId: async () => balance,
    findCreditTransactionsByUserId: async () => ledger,
  } satisfies Partial<ServiceReader>;
  const serviceStore = {
    async resolveSession() {
      return { user, session: {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', userId: USER_ID, securityVersion: 0,
        signInMethod: 'password', createdAt: NOW, lastActivityAt: NOW, idleExpiresAt: new Date(+NOW + 3_600_000),
        absoluteExpiresAt: new Date(+NOW + 86_400_000), revokedAt: null, revocationReason: null, deviceLabel: 'Test',
      } };
    },
    withSnapshot: (fn) => fn(reader as unknown as ServiceReader),
  } satisfies Partial<ServiceStore>;
  const app = buildApp({
    config, logger: fixture.logger, servicePool: {} as pg.Pool, serviceStore: serviceStore as unknown as ServiceStore,
    paddle: { store: fixture.paddleStore, http: fixture.paddleHttp }, now: fixture.now,
  });
  t.after(() => app.close());
  return {
    ...fixture, app, headers, reader,
    post: (url: string, payload?: object) => app.inject({ method: 'POST', url, headers, payload }),
  };
}

test('upgrade preview and confirm return the quote and immediately promote the user tier', async (t) => {
  const h = createHarness(t);
  const before = structuredClone([
    await h.reader.findCreditBalanceByUserId(), await h.reader.findCreditTransactionsByUserId(),
  ]);
  const preview = await h.post(UPGRADE_PREVIEW);
  assert.equal(preview.statusCode, 200, preview.body);
  assert.equal(preview.headers['cache-control'], 'no-store');
  const quote = preview.json();
  assert.match(quote.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(quote, {
    id: quote.id, due_now_cents: 2500, next_total_cents: 8000, recurring_total_cents: 8000,
    currency: 'USD', expires_at: new Date(+NOW + 120_000).toISOString(), renews_at: PERIOD_END.toISOString(),
  });
  assert.equal((await h.paddleStore.getUpgradeByUserId(USER_ID))?.status, 'quoted');

  const response = await h.post(UPGRADE_CONFIRM, { id: quote.id });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.json().tier_id, 'paid_pro');
  assert.equal(response.json().upgrade_state.status, 'completed');
  assert.equal((await h.reader.findUserById()).tierId, 'paid_pro');
  assert.equal(h.previews.length, 2);
  assert.equal(h.updates.length, 1);
  assert.deepEqual([
    await h.reader.findCreditBalanceByUserId(), await h.reader.findCreditTransactionsByUserId(),
  ], before);
});

test('upgrade confirmation rejects expired and stale quotes and changed Paddle amounts', async (t) => {
  const cases = [
    { name: 'expires at the exact boundary', code: 'UPGRADE_QUOTE_EXPIRED', change(h: ReturnType<typeof createHarness>) {
      h.setNow(new Date(+NOW + 120_000));
    } },
    { name: 'current period changed', code: 'UPGRADE_QUOTE_STALE', change(h: ReturnType<typeof createHarness>) {
      h.patchSubscription({ paidThrough: new Date(+PERIOD_END + 86_400_000) });
    } },
    { name: 'current Paddle price changed', code: 'UPGRADE_QUOTE_STALE', change(h: ReturnType<typeof createHarness>) {
      h.provider.items = [{ price: { id: 'pri_changed' }, quantity: 1 }];
    } },
    { name: 'due now changed', code: 'UPGRADE_QUOTE_STALE', change(h: ReturnType<typeof createHarness>) {
      h.immediateTotals.balance = '2600';
    } },
    { name: 'recurring total changed', code: 'UPGRADE_QUOTE_STALE', change(h: ReturnType<typeof createHarness>) {
      h.recurringTotals.grand_total = '8100';
    } },
  ];
  for (const { name, code, change } of cases) {
    await t.test(name, async (t) => {
      const h = createHarness(t);
      const preview = await h.post(UPGRADE_PREVIEW);
      assert.equal(preview.statusCode, 200, preview.body);
      change(h);
      const result = await h.post(UPGRADE_CONFIRM, { id: preview.json().id });
      assert.equal(result.statusCode, 409, result.body);
      assert.equal(result.json().error.code, code);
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
  for (const [path, payload] of [[UPGRADE_PREVIEW, undefined], [UPGRADE_CONFIRM, { id: quote.json().id }]] as const) {
    const wrongEnvironment = await h.post(path, payload);
    assert.equal(wrongEnvironment.statusCode, 409);
    assert.equal(wrongEnvironment.json().error.code, 'BILLING_ENVIRONMENT_MISMATCH');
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
    const noProof = await h.app.inject({ method: 'POST', url, headers: { cookie: h.headers.cookie, origin: h.headers.origin } });
    assert.equal(noProof.statusCode, 403);
    assert.equal(noProof.headers['cache-control'], 'no-store');
  }
  for (const payload of [undefined, {}, { id: 'not-a-uuid' }]) {
    const invalid = await h.post(UPGRADE_CONFIRM, payload);
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.json().error.code, 'INVALID_UPGRADE_ID');
  }
  const disabled = createHarness(t, 'paid_starter', { ...CHANGE_CONFIG, subscriptionsEnabled: false });
  assert.equal((await disabled.post(UPGRADE_PREVIEW)).statusCode, 503);
  assert.equal((await disabled.post(UPGRADE_CONFIRM, { id: USER_ID })).statusCode, 503);
  assert.equal(h.previews.length, 0);
  assert.equal(disabled.previews.length, 0);
});
