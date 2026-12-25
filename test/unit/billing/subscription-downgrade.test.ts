import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PaddleHttpError } from '../../../src/billing/paddle-http.ts';
import { createSubscriptionDowngradeService } from '../../../src/billing/subscription-downgrade.ts';
import {
  createChangeFixture,
  PERIOD_END,
  USER_ID,
} from '../../fixtures/subscription-changes.ts';
import { createStubServiceReader } from '../../helpers/store-stubs.ts';

test('downgrade rechecks the renewal lock after Paddle responds', async () => {
  const h = createChangeFixture('paid_pro');
  const lockedAt = +PERIOD_END - 30 * 60_000;
  h.setNow(new Date(lockedAt - 1));
  const getSource = h.paddleHttp.getSubscription.bind(h.paddleHttp);
  h.paddleHttp.getSubscription = (id) => {
    h.setNow(new Date(lockedAt));
    return getSource(id);
  };
  const service = createSubscriptionDowngradeService({
    ...h,
    serviceStore: { withSnapshot: () => assert.fail() },
  });

  await assert.rejects(service.schedule(USER_ID, PERIOD_END), {
    statusCode: 409,
    code: 'DOWNGRADE_RENEWAL_LOCKED',
  });
  assert.equal(h.updates.length, 0);
  assert.equal(await h.paddleStore.getDowngradeByUserId(USER_ID), null);
});

test('downgrade refuses provider cancellation and provider renewal drift', async () => {
  const h = createChangeFixture('paid_pro');
  const service = createSubscriptionDowngradeService({
    ...h,
    serviceStore: { withSnapshot: () => assert.fail() },
  });
  h.provider.scheduled_change = {
    action: 'cancel',
    effective_at: PERIOD_END.toISOString(),
  };
  await assert.rejects(service.schedule(USER_ID, PERIOD_END), {
    statusCode: 409,
    code: 'DOWNGRADE_CONFLICT',
  });

  h.provider.scheduled_change = null;
  h.provider.next_billed_at = new Date(+PERIOD_END + 86_400_000).toISOString();
  await assert.rejects(service.schedule(USER_ID, PERIOD_END), {
    statusCode: 409,
    code: 'DOWNGRADE_CONFLICT',
  });
  assert.equal(h.updates.length, 0);
  assert.equal(await h.paddleStore.getDowngradeByUserId(USER_ID), null);
});

test('concurrent downgrade requests claim one provider write', async () => {
  const h = createChangeFixture('paid_pro');
  const reader = createStubServiceReader({
    findUserById: () => Promise.resolve(null),
    findAllTiers: () => Promise.resolve([]),
  });
  const service = createSubscriptionDowngradeService({
    ...h,
    serviceStore: {
      withSnapshot: (fn) => fn(reader),
    },
  });
  const results = await Promise.allSettled([
    service.schedule(USER_ID, PERIOD_END),
    service.schedule(USER_ID, PERIOD_END),
  ]);

  assert.equal(
    results.filter(({ status }) => status === 'fulfilled').length,
    1,
  );
  assert.equal(h.updates.length, 1);
  assert.equal(
    (await h.paddleStore.getDowngradeByUserId(USER_ID))?.status,
    'scheduled',
  );
  assert.equal(h.user.tierId, 'paid_pro');
});

test('a definite Paddle rejection fails the downgrade without changing the tier', async () => {
  const h = createChangeFixture('paid_pro');
  const service = createSubscriptionDowngradeService({
    ...h,
    serviceStore: { withSnapshot: () => assert.fail() },
  });
  h.paddleHttp.updateSubscription = () =>
    Promise.reject(new PaddleHttpError(400));

  await assert.rejects(service.schedule(USER_ID, PERIOD_END), {
    statusCode: 503,
  });
  assert.equal(
    (await h.paddleStore.getDowngradeByUserId(USER_ID))?.status,
    'failed',
  );
  assert.equal(h.user.tierId, 'paid_pro');
});
