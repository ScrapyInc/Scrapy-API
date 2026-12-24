import type { SubscriptionProjection } from '../db/service/paddle-store.ts';
import type {
  PaddleEnvironment,
  UserSubscription,
} from '../db/service/types.ts';
import type { PaddlePaidTier } from './paddle-prices.ts';
import { assertPaddleEnvironment } from './paddle-prices.ts';
import type {
  PaddlePayment,
  PaddleSubscriptionSnapshot,
} from './paddle-reader.ts';

const RETRY_DELAY_MS = 15 * 60_000;

function recordedPayment(previous?: UserSubscription): PaddlePayment | null {
  const tierId = previous?.paidTierId;
  if (
    (tierId !== 'paid_starter' && tierId !== 'paid_pro') ||
    !previous?.paymentId ||
    !previous.paidFrom ||
    !previous.paidThrough
  ) {
    return null;
  }
  return {
    id: previous.paymentId,
    tierId,
    period: { startsAt: previous.paidFrom, endsAt: previous.paidThrough },
  };
}

function effectiveTier(
  snapshot: PaddleSubscriptionSnapshot,
  now: Date,
): PaddlePaidTier | null {
  if (snapshot.pendingDowngrade && now < snapshot.pendingDowngrade.effectiveAt)
    return 'paid_pro';
  return snapshot.tierId;
}

function selectPayment(
  snapshot: PaddleSubscriptionSnapshot,
  previous: UserSubscription | undefined,
  now: Date,
) {
  const preferredTier = effectiveTier(snapshot, now);
  let latest = recordedPayment(previous);
  for (const candidate of snapshot.payments) {
    if (candidate.period.startsAt > now) continue;
    if (
      snapshot.pendingDowngrade &&
      now < snapshot.pendingDowngrade.effectiveAt &&
      candidate.tierId !== preferredTier
    ) {
      continue;
    }
    const sameStart =
      candidate.period.startsAt.getTime() === latest?.period.startsAt.getTime();
    if (
      !latest ||
      candidate.period.startsAt > latest.period.startsAt ||
      (sameStart &&
        candidate.tierId === preferredTier &&
        latest.tierId !== preferredTier) ||
      (sameStart &&
        candidate.tierId === latest.tierId &&
        candidate.period.endsAt > latest.period.endsAt)
    ) {
      latest = candidate;
    }
  }
  return latest;
}

function renewalFailure(
  snapshot: PaddleSubscriptionSnapshot,
  payment: PaddlePayment | null,
  previous: UserSubscription | undefined,
  now: Date,
) {
  if (snapshot.status !== 'past_due') return null;
  const paidThrough = payment?.period.endsAt ?? previous?.accessUntil;
  const advanced =
    payment &&
    previous?.paidThrough &&
    payment.period.endsAt > previous.paidThrough;
  let first =
    !advanced && previous?.renewalFailureId && previous.renewalFailedAt
      ? { id: previous.renewalFailureId, failedAt: previous.renewalFailedAt }
      : null;
  for (const failure of snapshot.renewalFailures) {
    if (
      (snapshot.tierId && failure.tierId !== snapshot.tierId) ||
      (paidThrough && failure.period.startsAt < paidThrough) ||
      failure.failedAt > now ||
      (failure.period.startsAt > now &&
        +failure.period.startsAt !== paidThrough?.getTime()) ||
      (first && first.failedAt <= failure.failedAt)
    ) {
      continue;
    }
    first = { id: failure.id, failedAt: failure.failedAt };
  }
  return first;
}

export function projectPaddleEntitlement(
  snapshot: PaddleSubscriptionSnapshot,
  now: Date,
  expectedEnvironment: PaddleEnvironment,
  previous?: UserSubscription,
): SubscriptionProjection {
  assertPaddleEnvironment(snapshot.environment, expectedEnvironment);
  assertPaddleEnvironment(previous?.environment, expectedEnvironment);
  const prior =
    previous?.subscriptionId === snapshot.subscriptionId &&
    previous.customerId === snapshot.customerId
      ? previous
      : undefined;
  const payment = selectPayment(snapshot, prior, now);
  const failure = renewalFailure(snapshot, payment, prior, now);
  const current = snapshot.billingPeriod;
  const active = snapshot.status === 'active' || snapshot.status === 'trialing';
  let paidTier: PaddlePaidTier | null = null;
  let accessUntil: Date | null = null;
  if (active && current) {
    paidTier = effectiveTier(snapshot, now);
    const currentPayment =
      payment &&
      payment.tierId === paidTier &&
      payment.period.startsAt >= current.startsAt &&
      payment.period.startsAt < current.endsAt;
    if (paidTier)
      accessUntil = currentPayment ? payment.period.endsAt : current.endsAt;
  } else if (snapshot.status === 'past_due' || snapshot.status === 'canceled') {
    paidTier = payment?.tierId ?? null;
    accessUntil = payment?.period.endsAt ?? null;
    if (
      (prior?.tierId === 'paid_starter' || prior?.tierId === 'paid_pro') &&
      prior.accessUntil &&
      (!accessUntil || prior.accessUntil > accessUntil)
    ) {
      paidTier = prior.tierId;
      accessUntil = prior.accessUntil;
    }
  }

  let cancellationAt = snapshot.cancellationAt;
  const previousCancellation = prior?.cancellationAt;
  if (
    accessUntil &&
    snapshot.status === 'canceled' &&
    previousCancellation &&
    previousCancellation < accessUntil &&
    (prior.providerStatus !== 'canceled' ||
      prior.accessUntil?.getTime() === +previousCancellation)
  ) {
    cancellationAt = previousCancellation;
    accessUntil = cancellationAt;
  }
  if (
    accessUntil &&
    snapshot.status !== 'canceled' &&
    cancellationAt &&
    cancellationAt < accessUntil
  ) {
    accessUntil = cancellationAt;
  }
  if (
    accessUntil &&
    snapshot.scheduledPauseAt &&
    snapshot.scheduledPauseAt < accessUntil
  ) {
    accessUntil = snapshot.scheduledPauseAt;
  }
  if (
    accessUntil &&
    snapshot.pendingDowngrade &&
    now < snapshot.pendingDowngrade.effectiveAt &&
    snapshot.pendingDowngrade.effectiveAt < accessUntil
  ) {
    accessUntil = snapshot.pendingDowngrade.effectiveAt;
  }
  const hasStarted = !active || (current !== null && current.startsAt <= now);
  const tierId =
    hasStarted && paidTier && accessUntil && now < accessUntil
      ? paidTier
      : 'free';
  const transitions = [
    accessUntil,
    cancellationAt,
    snapshot.scheduledPauseAt,
    snapshot.pendingDowngrade?.effectiveAt,
  ];
  if (active && paidTier) transitions.push(current?.startsAt);
  if (
    tierId === 'free' &&
    (snapshot.status === 'past_due' || (active && snapshot.tierId))
  ) {
    transitions.push(new Date(now.getTime() + RETRY_DELAY_MS));
  }
  let reconcileAt: Date | null = null;
  for (const transition of transitions) {
    if (
      transition &&
      transition > now &&
      (!reconcileAt || transition < reconcileAt)
    )
      reconcileAt = transition;
  }
  return {
    tierId,
    environment: snapshot.environment,
    customerId: snapshot.customerId,
    subscriptionId: snapshot.subscriptionId,
    providerStatus: snapshot.status,
    paymentId: payment?.id ?? null,
    paidTierId: payment?.tierId ?? null,
    paidFrom: payment?.period.startsAt ?? null,
    paidThrough: payment?.period.endsAt ?? null,
    accessUntil,
    cancellationAt,
    renewalFailureId: failure?.id ?? null,
    renewalFailedAt: failure?.failedAt ?? null,
    reconcileAt,
  };
}
