import type { PaddleConfig } from '../config.ts';
import type { PaddleStore } from '../db/service/paddle-store.ts';
import type {
  PaddleCheckoutIntent,
  PaddleDowngrade,
  PaddleEnvironment,
  PaddleUpgrade,
  UserSubscription,
} from '../db/service/types.ts';
import { projectPaddleEntitlement } from './paddle-entitlement.ts';
import {
  assertPaddleEnvironment,
  requirePaddleEnvironment,
  tierForPaddlePrice,
} from './paddle-prices.ts';
import type {
  PaddleReader,
  PaddleSubscriptionSnapshot,
} from './paddle-reader.ts';
import { createPaddleReader } from './paddle-reader.ts';

interface ReconcileUserSubscription {
  userId: string;
  environment?: PaddleEnvironment;
  transactionId?: string;
}

export class PaddleProjectionConflictError extends Error {
  constructor() {
    super('Paddle billing state changed during reconciliation');
    this.name = 'PaddleProjectionConflictError';
  }
}

function isForSubscription(
  operation: PaddleDowngrade | PaddleUpgrade,
  snapshot: PaddleSubscriptionSnapshot,
): boolean {
  return (
    operation.environment === snapshot.environment &&
    operation.subscriptionId === snapshot.subscriptionId &&
    operation.customerId === snapshot.customerId
  );
}

function matchesCheckout(
  checkout: PaddleSubscriptionSnapshot['checkout'],
  intent: PaddleCheckoutIntent,
): boolean {
  return Boolean(
    checkout &&
      (!intent.customerId || intent.customerId === checkout.customerId) &&
      (!intent.transactionId || intent.transactionId === checkout.id) &&
      checkout.priceId === intent.priceId &&
      checkout.reference === intent.providerReference,
  );
}

function sameCheckoutBinding(
  current: PaddleCheckoutIntent | null,
  captured: PaddleCheckoutIntent,
): boolean {
  return (
    current?.id === captured.id &&
    current.environment === captured.environment &&
    current.priceId === captured.priceId &&
    current.customerId === captured.customerId &&
    current.transactionId === captured.transactionId &&
    current.providerReference === captured.providerReference
  );
}

function sameDowngrade(
  current: PaddleDowngrade | null,
  captured: PaddleDowngrade | null,
): boolean {
  if (!current || !captured) return current === captured;
  return (
    current.id === captured.id &&
    current.status === captured.status &&
    current.environment === captured.environment &&
    current.customerId === captured.customerId &&
    current.subscriptionId === captured.subscriptionId &&
    current.targetPriceId === captured.targetPriceId &&
    +current.effectiveAt === +captured.effectiveAt
  );
}

function canApplyCheckout(
  current: UserSubscription | null,
  snapshot: PaddleSubscriptionSnapshot,
  now: Date,
): boolean {
  if (current?.customerId && current.customerId !== snapshot.customerId)
    return false;
  if (
    !current?.subscriptionId ||
    current.subscriptionId === snapshot.subscriptionId
  )
    return true;
  return (
    current.providerStatus === 'canceled' &&
    (!current.accessUntil || now >= current.accessUntil)
  );
}

function confirmedUpgrade(
  snapshot: PaddleSubscriptionSnapshot,
  upgrade: PaddleUpgrade,
): boolean {
  const current = snapshot.billingPeriod;
  if (snapshot.priceId !== upgrade.toPriceId) return false;
  if (
    upgrade.dueNowCents === 0 &&
    snapshot.status === 'active' &&
    current &&
    snapshot.upgradeReference === upgrade.id &&
    +current.startsAt === +upgrade.periodStart &&
    +current.endsAt === +upgrade.periodEnd
  ) {
    return true;
  }
  return snapshot.payments.some(
    ({ origin, tierId, period, upgradeReference }) =>
      origin === 'subscription_update' &&
      tierId === snapshot.tierId &&
      upgradeReference === upgrade.id &&
      +period.startsAt === +upgrade.periodStart &&
      +period.endsAt === +upgrade.periodEnd,
  );
}

function downgradeStatus(
  snapshot: PaddleSubscriptionSnapshot,
  downgrade: PaddleDowngrade,
  now: Date,
) {
  if (downgrade.status !== 'confirming' && downgrade.status !== 'scheduled')
    return null;
  if (
    snapshot.status === 'canceled' ||
    (snapshot.status === 'active' &&
      snapshot.priceId === downgrade.targetPriceId &&
      snapshot.billingPeriod &&
      now >= downgrade.effectiveAt &&
      snapshot.billingPeriod.startsAt >= downgrade.effectiveAt)
  ) {
    return 'closed';
  }
  if (
    snapshot.pendingDowngrade?.requestId === downgrade.id &&
    downgrade.status === 'confirming'
  )
    return 'scheduled';
  return null;
}

function validateSnapshotOwnership(
  snapshot: PaddleSubscriptionSnapshot,
  previous: UserSubscription | null,
  checkout: PaddleCheckoutIntent | null,
  environment: PaddleEnvironment,
): void {
  assertPaddleEnvironment(snapshot.environment, environment);
  if (
    (previous?.customerId && previous.customerId !== snapshot.customerId) ||
    (!checkout &&
      previous?.subscriptionId &&
      previous.subscriptionId !== snapshot.subscriptionId)
  ) {
    throw new Error('Paddle projection does not match the user subscription');
  }
}

function adjustStateForPendingUpgrade(
  authoritative: PaddleSubscriptionSnapshot,
  confirmingUpgrade: PaddleUpgrade | null,
  upgradeCompleted: boolean,
  config: PaddleConfig,
  environment: PaddleEnvironment,
  appliedAt: Date,
): PaddleSubscriptionSnapshot {
  if (
    !confirmingUpgrade ||
    upgradeCompleted ||
    authoritative.priceId !== confirmingUpgrade.toPriceId ||
    appliedAt >= confirmingUpgrade.periodEnd
  ) {
    return authoritative;
  }
  const fromTier = tierForPaddlePrice(
    config,
    environment,
    confirmingUpgrade.fromPriceId,
  );
  return {
    ...authoritative,
    tierId: fromTier,
    payments: authoritative.payments.filter(
      ({ tierId }) => tierId === fromTier,
    ),
  };
}

function computeRetryAt(
  downgradePending: boolean,
  upgradePending: boolean,
  confirmingUpgrade: PaddleUpgrade | null,
  appliedAt: Date,
): Date | null {
  if (!downgradePending && !upgradePending) {
    return null;
  }
  const retryDelay =
    confirmingUpgrade && confirmingUpgrade.expiresAt <= appliedAt
      ? 15 * 60_000
      : 15_000;
  return new Date(appliedAt.getTime() + retryDelay);
}

async function applyProjectionSideEffects(
  locked: Parameters<Parameters<PaddleStore['withUserSubscriptionLock']>[1]>[1],
  userId: string,
  appliedAt: Date,
  settledIntent: PaddleCheckoutIntent | null,
  confirmingUpgrade: PaddleUpgrade | null,
  upgradeCompleted: boolean,
  downgrade: PaddleDowngrade | null,
  downgradeNext: 'closed' | 'scheduled' | null,
): Promise<void> {
  if (
    settledIntent &&
    !(await locked.closeCheckoutIntent(userId, settledIntent.id, appliedAt))
  ) {
    throw new PaddleProjectionConflictError();
  }
  if (
    confirmingUpgrade &&
    upgradeCompleted &&
    !(await locked.updateUpgradeStatus(
      userId,
      confirmingUpgrade.id,
      'completed',
      'confirming',
    ))
  ) {
    throw new PaddleProjectionConflictError();
  }
  if (
    downgrade &&
    downgradeNext &&
    !(await locked.updateDowngradeStatus(
      userId,
      downgrade.id,
      downgradeNext,
      downgrade.status,
    ))
  ) {
    throw new PaddleProjectionConflictError();
  }
}

export function createPaddleProjector({
  config,
  store,
  reader = createPaddleReader(config),
  now = () => new Date(),
}: {
  config: PaddleConfig;
  store: PaddleStore;
  reader?: PaddleReader;
  now?: () => Date;
}) {
  const { environment: activeEnvironment } = requirePaddleEnvironment(
    config,
    reader.environment,
  );

  async function resolveCheckout(
    intent: PaddleCheckoutIntent | null,
    previous: UserSubscription | null,
    capturedDowngrade: PaddleDowngrade | null,
    environment: PaddleEnvironment,
    transactionId: string | undefined,
  ): Promise<{
    snapshot: PaddleSubscriptionSnapshot | null;
    checkout: PaddleCheckoutIntent | null;
    canceledCheckout: PaddleCheckoutIntent | null;
  }> {
    if (
      !intent ||
      (intent.transactionId &&
        transactionId &&
        intent.transactionId !== transactionId) ||
      !tierForPaddlePrice(config, environment, intent.priceId)
    ) {
      return { snapshot: null, checkout: null, canceledCheckout: null };
    }
    const { subscription: purchase, canceled } = await reader.readCheckout({
      customerId: intent.customerId,
      transactionId: intent.transactionId ?? transactionId,
      checkoutReference: intent.providerReference,
      downgrade: capturedDowngrade,
    });
    let snapshot: PaddleSubscriptionSnapshot | null = null;
    let checkout: PaddleCheckoutIntent | null = null;
    if (purchase) {
      assertPaddleEnvironment(purchase.environment, environment);
      if (
        matchesCheckout(purchase.checkout, intent) &&
        canApplyCheckout(previous, purchase, now())
      ) {
        snapshot = purchase;
        checkout = intent;
      }
    }
    const canceledCheckout = matchesCheckout(canceled, intent) ? intent : null;
    return { snapshot, checkout, canceledCheckout };
  }

  async function applyProjectionForAuthoritative(
    locked: Parameters<
      Parameters<PaddleStore['withUserSubscriptionLock']>[1]
    >[1],
    current: UserSubscription,
    appliedAt: Date,
    params: {
      userId: string;
      environment: PaddleEnvironment;
      authoritative: PaddleSubscriptionSnapshot;
      checkout: PaddleCheckoutIntent | null;
      settledIntent: PaddleCheckoutIntent | null;
      capturedDowngrade: PaddleDowngrade | null;
    },
  ): Promise<UserSubscription> {
    if (
      params.checkout &&
      !canApplyCheckout(current, params.authoritative, appliedAt)
    ) {
      throw new PaddleProjectionConflictError();
    }
    const downgrade = await locked.getDowngradeByUserId(params.userId);
    if (!sameDowngrade(downgrade, params.capturedDowngrade)) {
      throw new PaddleProjectionConflictError();
    }
    const upgrade = await locked.getUpgradeByUserId(params.userId);
    const confirmingUpgrade =
      upgrade?.status === 'confirming' &&
      isForSubscription(upgrade, params.authoritative)
        ? upgrade
        : null;
    const upgradeCompleted =
      confirmingUpgrade !== null &&
      confirmedUpgrade(params.authoritative, confirmingUpgrade);
    const state = adjustStateForPendingUpgrade(
      params.authoritative,
      confirmingUpgrade,
      upgradeCompleted,
      config,
      params.environment,
      appliedAt,
    );
    const projection = projectPaddleEntitlement(
      state,
      appliedAt,
      params.environment,
      current,
    );
    const matchesDowngrade =
      downgrade !== null && isForSubscription(downgrade, params.authoritative);
    const downgradeNext = matchesDowngrade
      ? downgradeStatus(params.authoritative, downgrade, appliedAt)
      : null;
    const retryAt = computeRetryAt(
      matchesDowngrade &&
        downgrade.status === 'confirming' &&
        !downgradeNext &&
        appliedAt < downgrade.effectiveAt,
      confirmingUpgrade !== null &&
        !upgradeCompleted &&
        appliedAt < confirmingUpgrade.periodEnd,
      confirmingUpgrade,
      appliedAt,
    );
    if (
      retryAt &&
      (!projection.reconcileAt || retryAt < projection.reconcileAt)
    ) {
      projection.reconcileAt = retryAt;
    }
    const projected = await locked.applyProjectedSubscription(
      params.userId,
      current.projectionVersion,
      projection,
    );
    if (!projected) {
      throw new PaddleProjectionConflictError();
    }
    await applyProjectionSideEffects(
      locked,
      params.userId,
      appliedAt,
      params.settledIntent,
      confirmingUpgrade,
      upgradeCompleted,
      downgrade,
      downgradeNext,
    );
    return projected;
  }

  async function applyLockedProjection(
    locked: Parameters<
      Parameters<PaddleStore['withUserSubscriptionLock']>[1]
    >[1],
    current: UserSubscription,
    params: {
      userId: string;
      environment: PaddleEnvironment;
      previous: UserSubscription | null;
      authoritative: PaddleSubscriptionSnapshot | null;
      checkout: PaddleCheckoutIntent | null;
      settledIntent: PaddleCheckoutIntent | null;
      capturedDowngrade: PaddleDowngrade | null;
    },
  ): Promise<UserSubscription | null> {
    if (
      current.projectionVersion !== (params.previous?.projectionVersion ?? 0)
    ) {
      throw new PaddleProjectionConflictError();
    }
    assertPaddleEnvironment(current.environment, params.environment);
    const appliedAt = now();
    if (
      params.settledIntent &&
      !sameCheckoutBinding(
        await locked.getOpenCheckoutIntent(params.userId),
        params.settledIntent,
      )
    ) {
      throw new PaddleProjectionConflictError();
    }
    if (!params.authoritative) {
      if (
        params.settledIntent &&
        !(await locked.closeCheckoutIntent(
          params.userId,
          params.settledIntent.id,
          appliedAt,
        ))
      ) {
        throw new PaddleProjectionConflictError();
      }
      return null;
    }
    return applyProjectionForAuthoritative(locked, current, appliedAt, {
      userId: params.userId,
      environment: params.environment,
      authoritative: params.authoritative,
      checkout: params.checkout,
      settledIntent: params.settledIntent,
      capturedDowngrade: params.capturedDowngrade,
    });
  }

  return {
    async reconcileUserSubscription({
      userId,
      environment = activeEnvironment,
      transactionId,
    }: ReconcileUserSubscription): Promise<UserSubscription | null> {
      assertPaddleEnvironment(environment, activeEnvironment);
      const [previous, intent, capturedDowngrade] = await Promise.all([
        store.getSubscriptionByUserId(userId),
        store.getOpenCheckoutIntent(userId),
        store.getDowngradeByUserId(userId),
      ]);
      assertPaddleEnvironment(previous?.environment, environment);
      assertPaddleEnvironment(intent?.environment, environment);

      const resolved = await resolveCheckout(
        intent,
        previous,
        capturedDowngrade,
        environment,
        transactionId,
      );
      let snapshot = resolved.snapshot;
      if (!snapshot && (previous?.subscriptionId || previous?.customerId)) {
        snapshot = await reader.readSubscription({
          customerId: previous.customerId,
          subscriptionId: previous.subscriptionId,
          transactionId: intent ? undefined : transactionId,
          downgrade: capturedDowngrade,
        });
      }
      if (!snapshot && !resolved.canceledCheckout) {
        return null;
      }
      if (snapshot) {
        validateSnapshotOwnership(
          snapshot,
          previous,
          resolved.checkout,
          environment,
        );
      }
      const settledIntent = resolved.checkout ?? resolved.canceledCheckout;

      return store.withUserSubscriptionLock(userId, (current, locked) =>
        applyLockedProjection(locked, current, {
          userId,
          environment,
          previous,
          authoritative: snapshot,
          checkout: resolved.checkout,
          settledIntent,
          capturedDowngrade,
        }),
      );
    },
  };
}
