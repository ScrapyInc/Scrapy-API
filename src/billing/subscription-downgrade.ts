import { randomUUID } from 'node:crypto';

import type { PaddleDowngrade } from '../db/service/types.ts';
import { HttpError } from '../http/errors.ts';
import { PADDLE_DOWNGRADE_REFERENCE } from './paddle-reader.ts';
import {
  activeChangeScope,
  changeUnavailable,
  createSubscriptionChangeContext,
  isDefinitePaddleRejection,
  type SubscriptionChangeDeps,
  sameChangeScope,
  sameSubscription,
} from './subscription-change.ts';

const RENEWAL_LOCK_MS = 30 * 60_000;

function downgradeConflict() {
  return new HttpError(
    409,
    'DOWNGRADE_CONFLICT',
    'The subscription changed or already has a scheduled change',
  );
}

function requireDowngradeScope(
  scope: ReturnType<typeof activeChangeScope>,
  existing: PaddleDowngrade | null,
  effectiveAt: Date,
  now: Date,
) {
  if (!scope || +scope.periodEnd !== +effectiveAt) throw downgradeConflict();
  if (
    existing &&
    sameSubscription(existing, scope) &&
    (existing.status === 'confirming' || existing.status === 'scheduled') &&
    existing.effectiveAt >= now
  ) {
    throw downgradeConflict();
  }
  if (+effectiveAt - +now <= RENEWAL_LOCK_MS) {
    throw new HttpError(
      409,
      'DOWNGRADE_RENEWAL_LOCKED',
      'Downgrades are locked within 30 minutes of renewal',
    );
  }
  return scope;
}

export function createSubscriptionDowngradeService(
  deps: SubscriptionChangeDeps,
) {
  const store = deps.paddleStore;
  const context = createSubscriptionChangeContext(deps);
  const { now, provider } = context;

  return {
    async schedule(userId: string, effectiveAt: Date) {
      const { http, environment, starterPriceId, proPriceId } = provider();
      const [subscription, existing] = await Promise.all([
        store.getSubscriptionByUserId(userId),
        store.getDowngradeByUserId(userId),
      ]);
      const requestedAt = now();
      const scope = requireDowngradeScope(
        activeChangeScope(subscription, environment, 'paid_pro', requestedAt),
        existing,
        effectiveAt,
        requestedAt,
      );
      const source = await context.readSource(
        http,
        scope,
        proPriceId,
        downgradeConflict,
      );
      if (
        !source.next_billed_at ||
        Date.parse(source.next_billed_at) !== +effectiveAt
      )
        throw downgradeConflict();

      const id = randomUUID();
      await store.withUserSubscriptionLock(userId, async (current, locked) => {
        const latest = await locked.getDowngradeByUserId(userId);
        const claimedAt = now();
        const currentScope = requireDowngradeScope(
          activeChangeScope(current, environment, 'paid_pro', claimedAt),
          latest,
          effectiveAt,
          claimedAt,
        );
        if (!sameChangeScope(scope, currentScope)) throw downgradeConflict();
        await locked.upsertDowngrade({
          userId,
          id,
          environment,
          customerId: scope.customerId,
          subscriptionId: scope.subscriptionId,
          targetPriceId: starterPriceId,
          effectiveAt,
          status: 'confirming',
          requestedAt: claimedAt,
        });
        await locked.scheduleSubscriptionReconciliation(userId, claimedAt);
      });

      try {
        await http.updateSubscription(scope.subscriptionId, {
          items: [{ price_id: starterPriceId, quantity: 1 }],
          proration_billing_mode: 'do_not_bill',
          custom_data: {
            ...source.custom_data,
            [PADDLE_DOWNGRADE_REFERENCE]: id,
          },
        });
      } catch (error) {
        if (isDefinitePaddleRejection(error)) {
          await store.updateDowngradeStatus(userId, id, 'failed', 'confirming');
          throw changeUnavailable();
        }
        deps.logger.warn('Paddle downgrade update outcome is unknown', {
          environment,
        });
      }
      return context.reconcile(userId, environment);
    },
  };
}
