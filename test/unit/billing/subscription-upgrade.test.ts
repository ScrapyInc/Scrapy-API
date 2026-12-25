import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PaddleHttpError } from '../../../src/billing/paddle-http.ts';
import { createSubscriptionUpgradeService } from '../../../src/billing/subscription-upgrade.ts';
import { HttpError } from '../../../src/http/errors.ts';
import {
  createChangeFixture,
  NOW,
  PRO_PRICE,
  USER_ID,
} from '../../fixtures/subscription-changes.ts';
import { createStubServiceReader } from '../../helpers/store-stubs.ts';

test('upgrade rejects malformed or non-USD quote totals without persisting a quote', async () => {
  const h = createChangeFixture();
  const service = createSubscriptionUpgradeService({
    ...h,
    serviceStore: { withSnapshot: () => assert.fail() },
  });
  h.immediateTotals.currency_code = 'EUR';
  await assert.rejects(service.preview(USER_ID), { statusCode: 503 });
  h.immediateTotals.currency_code = 'USD';
  h.immediateTotals.balance = '2500.01';
  await assert.rejects(service.preview(USER_ID), { statusCode: 503 });
  assert.equal(await h.paddleStore.getUpgradeByUserId(USER_ID), null);
});

test('upgrade rechecks expiry under the subscription lock after re-preview', async () => {
  const h = createChangeFixture();
  const service = createSubscriptionUpgradeService({
    ...h,
    serviceStore: { withSnapshot: () => assert.fail() },
  });
  const quote = await service.preview(USER_ID);
  const preview = h.paddleHttp.previewSubscriptionUpdate.bind(h.paddleHttp);
  h.paddleHttp.previewSubscriptionUpdate = (id, update) => {
    h.setNow(new Date(+NOW + 120_000));
    return preview(id, update);
  };

  await assert.rejects(service.confirm(USER_ID, quote.id), {
    statusCode: 409,
    code: 'UPGRADE_QUOTE_EXPIRED',
  });
  assert.equal(h.updates.length, 0);
});

test('concurrent confirmations only send one Paddle write and preserve existing custom data', async () => {
  const h = createChangeFixture();
  const reader = createStubServiceReader({
    findUserById: () => Promise.resolve(null),
    findAllTiers: () => Promise.resolve([]),
  });
  const service = createSubscriptionUpgradeService({
    ...h,
    serviceStore: {
      withSnapshot: (fn) => fn(reader),
    },
  });
  const quote = await service.preview(USER_ID);
  const results = await Promise.allSettled([
    service.confirm(USER_ID, quote.id),
    service.confirm(USER_ID, quote.id),
  ]);
  assert.equal(
    results.filter(({ status }) => status === 'fulfilled').length,
    1,
  );
  const rejected = results.find(({ status }) => status === 'rejected');
  assert.ok(rejected?.status === 'rejected');
  assert.ok(rejected.reason instanceof HttpError);
  assert.equal(rejected.reason.code, 'UPGRADE_QUOTE_STALE');
  assert.deepEqual(h.updates, [
    {
      items: [{ price_id: PRO_PRICE, quantity: 1 }],
      proration_billing_mode: 'prorated_immediately',
      on_payment_failure: 'prevent_change',
      custom_data: { account: 'existing metadata', scrapy_upgrade: quote.id },
    },
  ]);
});

test('a definite provider rejection fails the quote and allows a new quote', async () => {
  const h = createChangeFixture();
  const service = createSubscriptionUpgradeService({
    ...h,
    serviceStore: { withSnapshot: () => assert.fail() },
  });
  const quote = await service.preview(USER_ID);
  h.paddleHttp.updateSubscription = () =>
    Promise.reject(new PaddleHttpError(400));

  await assert.rejects(service.confirm(USER_ID, quote.id), { statusCode: 503 });
  assert.equal(
    (await h.paddleStore.getUpgradeByUserId(USER_ID))?.status,
    'failed',
  );
  const freshQuote = await service.preview(USER_ID);
  assert.notEqual(freshQuote.id, quote.id);
});
