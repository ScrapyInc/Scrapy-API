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

      let snapshot: PaddleSubscriptionSnapshot | null = null;
      let checkout: PaddleCheckoutIntent | null = null;
      let canceledCheckout: PaddleCheckoutIntent | null = null;
      if (
        intent &&
        (!intent.transactionId ||
          !transactionId ||
          intent.transactionId === transactionId) &&
        tierForPaddlePrice(config, environment, intent.priceId)
      ) {
        const { subscription: purchase, canceled } = await reader.readCheckout({
          customerId: intent.customerId,
          transactionId: intent.transactionId ?? transactionId,
          checkoutReference: intent.providerReference,
          downgrade: capturedDowngrade,
        });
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
        if (matchesCheckout(canceled, intent)) canceledCheckout = intent;
      }
      if (!snapshot && (previous?.subscriptionId || previous?.customerId)) {
        snapshot = await reader.readSubscription({
          customerId: previous.customerId,
          subscriptionId: previous.subscriptionId,
          transactionId: intent ? undefined : transactionId,
          downgrade: capturedDowngrade,
        });
      }
      if (!snapshot && !canceledCheckout) return null;
      if (snapshot) {
        assertPaddleEnvironment(snapshot.environment, environment);
        if (
          (previous?.customerId &&
            previous.customerId !== snapshot.customerId) ||
          (!checkout &&
            previous?.subscriptionId &&
            previous.subscriptionId !== snapshot.subscriptionId)
        ) {
          throw new Error(
            'Paddle projection does not match the user subscription',
          );
        }
      }
      const authoritative = snapshot;
      const settledIntent = checkout ?? canceledCheckout;

      return store.withUserSubscriptionLock(userId, async (current, locked) => {
        if (current.projectionVersion !== (previous?.projectionVersion ?? 0)) {
          throw new PaddleProjectionConflictError();
        }
        assertPaddleEnvironment(current.environment, environment);
        const appliedAt = now();
        if (
          settledIntent &&
          !sameCheckoutBinding(
            await locked.getOpenCheckoutIntent(userId),
            settledIntent,
          )
        ) {
          throw new PaddleProjectionConflictError();
        }
        if (!authoritative) {
          if (
            settledIntent &&
            !(await locked.closeCheckoutIntent(
              userId,
              settledIntent.id,
              appliedAt,
            ))
          ) {
            throw new PaddleProjectionConflictError();
          }
          return null;
        }
        if (checkout && !canApplyCheckout(current, authoritative, appliedAt))
          throw new PaddleProjectionConflictError();
        const downgrade = await locked.getDowngradeByUserId(userId);
        if (!sameDowngrade(downgrade, capturedDowngrade))
          throw new PaddleProjectionConflictError();
        const upgrade = await locked.getUpgradeByUserId(userId);
        const confirmingUpgrade =
          upgrade?.status === 'confirming' &&
          isForSubscription(upgrade, authoritative)
            ? upgrade
            : null;
        const upgradeCompleted =
          confirmingUpgrade &&
          confirmedUpgrade(authoritative, confirmingUpgrade);
        let state = authoritative;
        if (
          confirmingUpgrade &&
          !upgradeCompleted &&
          state.priceId === confirmingUpgrade.toPriceId
        ) {
          const fromTier = tierForPaddlePrice(
            config,
            environment,
            confirmingUpgrade.fromPriceId,
          );
          const upgradePeriodEnded = appliedAt >= confirmingUpgrade.periodEnd;
          if (!upgradePeriodEnded) {
            state = {
              ...state,
              tierId: fromTier,
              payments: state.payments.filter(
                ({ tierId }) => tierId === fromTier,
              ),
            };
          }
        }
        const projection = projectPaddleEntitlement(
          state,
          appliedAt,
          environment,
          current,
        );
        const downgradeNext =
          downgrade && isForSubscription(downgrade, authoritative)
            ? downgradeStatus(authoritative, downgrade, appliedAt)
            : null;
        const downgradePending =
          downgrade?.status === 'confirming' &&
          isForSubscription(downgrade, authoritative) &&
          !downgradeNext &&
          appliedAt < downgrade.effectiveAt;
        const upgradePending =
          confirmingUpgrade &&
          !upgradeCompleted &&
          appliedAt < confirmingUpgrade.periodEnd;
        if (downgradePending || upgradePending) {
          const retryDelay =
            confirmingUpgrade && confirmingUpgrade.expiresAt <= appliedAt
              ? 15 * 60_000
              : 15_000;
          const retryAt = new Date(appliedAt.getTime() + retryDelay);
          if (!projection.reconcileAt || retryAt < projection.reconcileAt)
            projection.reconcileAt = retryAt;
        }

        const projected = await locked.applyProjectedSubscription(
          userId,
          current.projectionVersion,
          projection,
        );
        if (!projected) throw new PaddleProjectionConflictError();
        if (
          settledIntent &&
          !(await locked.closeCheckoutIntent(
            userId,
            settledIntent.id,
            appliedAt,
          ))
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
        return projected;
      });
    },
  };
}
