import assert from 'node:assert/strict';
import { test } from 'node:test';

import { projectPaddleEntitlement } from '../../../src/billing/paddle-entitlement.ts';
import type { PaddleSubscriptionSnapshot } from '../../../src/billing/paddle-reader.ts';
import type { UserSubscription } from '../../../src/db/service/types.ts';

const jan = new Date('2026-01-01T00:00:00Z');
const midJan = new Date('2026-01-15T00:00:00Z');
const feb = new Date('2026-02-01T00:00:00Z');
const mar = new Date('2026-03-01T00:00:00Z');
const janPeriod = { startsAt: jan, endsAt: feb };
const febPeriod = { startsAt: feb, endsAt: mar };

const active: PaddleSubscriptionSnapshot = {
  environment: 'sandbox',
  customerId: 'ctm_a',
  subscriptionId: 'sub_a',
  status: 'active',
  priceId: 'pri_pro',
  tierId: 'paid_pro',
  billingPeriod: janPeriod,
  cancellationAt: null,
  scheduledPauseAt: null,
  checkout: null,
  pendingDowngrade: null,
  upgradeReference: null,
  payments: [
    { id: 'txn_jan', tierId: 'paid_pro', period: janPeriod, origin: 'api' },
  ],
  renewalFailures: [],
};

function project(
  snapshot: PaddleSubscriptionSnapshot,
  now: Date,
  previous?: UserSubscription,
) {
  return projectPaddleEntitlement(snapshot, now, 'sandbox', previous);
}

test('projects active paid access from a completed payment and schedules expiry', () => {
  const projection = project(active, midJan);
  assert.equal(projection.tierId, 'paid_pro');
  assert.equal(projection.paidFrom, jan);
  assert.equal(projection.paidThrough, feb);
  assert.equal(projection.accessUntil, feb);
  assert.equal(projection.reconcileAt, feb);
  assert.equal(project(active, feb).tierId, 'free');
});

test('active and trialing subscriptions use the current period when no payment is present', () => {
  for (const status of ['active', 'trialing'] as const) {
    const snapshot = {
      ...active,
      status,
      tierId: 'paid_starter' as const,
      payments: [],
    };
    const projection = project(snapshot, midJan);
    assert.equal(projection.tierId, 'paid_starter');
    assert.equal(projection.accessUntil, feb);
    assert.equal(projection.paymentId, null);
    assert.equal(
      project({ ...snapshot, billingPeriod: null }, midJan).tierId,
      'free',
    );
  }
  assert.equal(
    project({ ...active, billingPeriod: febPeriod, payments: [] }, midJan)
      .tierId,
    'free',
  );
});

test('past due preserves the last paid period and remembers the original renewal failure', () => {
  const failed = {
    ...active,
    status: 'past_due' as const,
    billingPeriod: febPeriod,
    renewalFailures: [
      {
        id: 'txn_later',
        tierId: 'paid_pro' as const,
        period: febPeriod,
        failedAt: new Date(feb.getTime() + 60000),
      },
      {
        id: 'txn_failed',
        tierId: 'paid_pro' as const,
        period: febPeriod,
        failedAt: midJan,
      },
    ],
  };
  const before = project(failed, midJan);
  assert.equal(before.tierId, 'paid_pro');
  assert.equal(before.accessUntil, feb);
  assert.equal(before.renewalFailureId, 'txn_failed');
  assert.equal(before.renewalFailedAt, midJan);
  assert.equal(before.reconcileAt, feb);
  const previous = {
    ...before,
    userId: 'user',
    projectionVersion: 1,
    updatedAt: midJan,
  };
  const expired = project(
    { ...failed, payments: [], renewalFailures: [] },
    feb,
    previous,
  );
  assert.equal(expired.tierId, 'free');
  assert.equal(expired.accessUntil, feb);
  assert.equal(expired.renewalFailureId, 'txn_failed');
  assert.ok(expired.reconcileAt && expired.reconcileAt > feb);
  assert.equal(project({ ...failed, payments: [] }, midJan).tierId, 'free');
});

test('canceled retains the completed or previously verified period and expires at its boundary', () => {
  const canceled = {
    ...active,
    status: 'canceled' as const,
    billingPeriod: null,
    cancellationAt: midJan,
  };
  assert.equal(project(canceled, midJan).tierId, 'paid_pro');
  assert.equal(project(canceled, midJan).reconcileAt, feb);
  const expired = project(canceled, feb);
  assert.equal(expired.tierId, 'free');
  assert.equal(expired.reconcileAt, null);
  const previous = {
    ...project({ ...active, payments: [] }, midJan),
    userId: 'user',
    projectionVersion: 1,
    updatedAt: midJan,
  };
  assert.equal(
    project({ ...canceled, payments: [] }, midJan, previous).tierId,
    'paid_pro',
  );
  assert.equal(project({ ...canceled, payments: [] }, midJan).tierId, 'free');
  const recorded = {
    ...project(canceled, midJan),
    userId: 'user',
    projectionVersion: 2,
    updatedAt: midJan,
  };
  assert.equal(project(canceled, midJan, recorded).tierId, 'paid_pro');
});

test('a completed renewal advances paid access and clears the renewal failure', () => {
  const previous = {
    ...project(active, midJan),
    userId: 'user',
    projectionVersion: 1,
    updatedAt: midJan,
    renewalFailureId: 'txn_feb',
    renewalFailedAt: midJan,
  };
  const renewed = project(
    {
      ...active,
      billingPeriod: febPeriod,
      payments: [
        {
          id: 'txn_feb',
          tierId: 'paid_pro',
          period: febPeriod,
          origin: 'subscription_recurring',
        },
      ],
    },
    feb,
    previous,
  );
  assert.equal(renewed.paymentId, 'txn_feb');
  assert.equal(renewed.paidFrom, feb);
  assert.equal(renewed.paidThrough, mar);
  assert.equal(renewed.tierId, 'paid_pro');
  assert.equal(renewed.renewalFailureId, null);
});

test('scheduled cancellation caps access and pause ends eligibility', () => {
  const canceling = { ...active, cancellationAt: midJan };
  assert.equal(project(canceling, jan).accessUntil, midJan);
  assert.equal(project(canceling, jan).reconcileAt, midJan);
  assert.equal(project(canceling, midJan).tierId, 'free');
  const previous = {
    ...project(canceling, jan),
    userId: 'user',
    projectionVersion: 1,
    updatedAt: jan,
  };
  assert.equal(
    project(
      { ...canceling, status: 'canceled', billingPeriod: null },
      midJan,
      previous,
    ).tierId,
    'free',
  );
  assert.equal(project({ ...active, status: 'paused' }, midJan).tierId, 'free');
  assert.equal(
    project({ ...active, status: 'paused' }, midJan).accessUntil,
    null,
  );
});

test('Paddle price changes for a pending downgrade preserve Pro through renewal', () => {
  const scheduled: PaddleSubscriptionSnapshot = {
    ...active,
    priceId: 'pri_starter',
    tierId: 'paid_starter',
    pendingDowngrade: {
      requestId: 'downgrade',
      targetTierId: 'paid_starter',
      effectiveAt: feb,
    },
  };
  assert.equal(project(scheduled, midJan).tierId, 'paid_pro');
  assert.equal(project(scheduled, midJan).reconcileAt, feb);
  assert.equal(project(scheduled, feb).tierId, 'free');
  const renewed = project(
    {
      ...scheduled,
      billingPeriod: febPeriod,
      pendingDowngrade: null,
      payments: [
        {
          id: 'txn_starter',
          tierId: 'paid_starter',
          period: febPeriod,
          origin: 'subscription_recurring',
        },
      ],
    },
    feb,
  );
  assert.equal(renewed.tierId, 'paid_starter');
  assert.equal(renewed.accessUntil, mar);
});

test('an environment mismatch returns a billing conflict', () => {
  assert.throws(() => project({ ...active, environment: 'live' }, midJan), {
    code: 'BILLING_ENVIRONMENT_MISMATCH',
    statusCode: 409,
  });
});
