import type { PaddleStore } from '../db/service/paddle-store.ts';
import type { UserSubscription } from '../db/service/types.ts';
import { HttpError } from '../http/errors.ts';
import {
  createPaddleHttpClient,
  type PaddleHttpClient,
} from './paddle-http.ts';
import {
  assertPaddleEnvironment,
  requirePaddleEnvironment,
} from './paddle-prices.ts';
import {
  createPaddleProjector,
  PaddleProjectionConflictError,
} from './paddle-projection.ts';
import { createPaddleReader, type PaddleReader } from './paddle-reader.ts';
import {
  buildSubscriptionView,
  type SubscriptionPaddleProjector,
  type SubscriptionViewDeps,
} from './subscription-checkout.ts';

export type SubscriptionCancellationHttpClient = Pick<
  PaddleHttpClient,
  | 'environment'
  | 'cancelSubscription'
  | 'updateSubscription'
  | 'getSubscription'
  | 'listSubscriptionsByCustomer'
  | 'getTransaction'
  | 'listTransactions'
>;

interface SubscriptionCancellationDeps extends SubscriptionViewDeps {
  paddleStore: PaddleStore;
  paddleHttp?: SubscriptionCancellationHttpClient;
  paddleReader?: PaddleReader;
  paddleProjector?: SubscriptionPaddleProjector;
}

type CancellationAction = 'cancel' | 'resume';
const paidTiers = new Set<string | null>(['paid_starter', 'paid_pro']);

function canScheduleCancellation(
  status: UserSubscription['providerStatus'],
): boolean {
  return status === 'active' || status === 'trialing' || status === 'past_due';
}

function cancellationUnavailable(): HttpError {
  return new HttpError(
    503,
    'BILLING_CANCELLATION_UNAVAILABLE',
    'Could not update the subscription. Try again.',
  );
}

async function reconcileCancellation(
  projector: SubscriptionPaddleProjector,
  input: Parameters<
    SubscriptionPaddleProjector['reconcileUserSubscription']
  >[0],
) {
  try {
    return await projector.reconcileUserSubscription(input);
  } catch (error) {
    if (!(error instanceof PaddleProjectionConflictError)) throw error;
    return projector.reconcileUserSubscription(input);
  }
}

export function createSubscriptionCancellationService(
  deps: SubscriptionCancellationDeps,
) {
  const now = deps.now ?? (() => new Date());

  async function changeCancellation(
    userId: string,
    action: CancellationAction,
  ) {
    const { environment, apiKey } = requirePaddleEnvironment(deps.config);
    const subscription = await deps.paddleStore.getSubscriptionByUserId(userId);
    assertPaddleEnvironment(subscription?.environment, environment);
    if (
      subscription?.environment !== environment ||
      !subscription.subscriptionId ||
      !(
        paidTiers.has(subscription.tierId) ||
        paidTiers.has(subscription.paidTierId)
      )
    ) {
      throw new HttpError(
        409,
        'PAID_SUBSCRIPTION_REQUIRED',
        'A paid Paddle subscription is required',
      );
    }

    if (
      action === 'cancel' &&
      (!canScheduleCancellation(subscription.providerStatus) ||
        subscription.cancellationAt)
    ) {
      throw new HttpError(
        409,
        'SUBSCRIPTION_CANNOT_CANCEL',
        'This subscription cannot be scheduled for cancellation',
      );
    }
    if (
      action === 'resume' &&
      (subscription.providerStatus === 'canceled' ||
        !subscription.cancellationAt ||
        now() >= subscription.cancellationAt)
    ) {
      throw new HttpError(
        409,
        'SUBSCRIPTION_CANNOT_RESUME',
        'This subscription has no pending cancellation to resume',
      );
    }

    assertPaddleEnvironment(deps.paddleHttp?.environment, environment);
    assertPaddleEnvironment(deps.paddleReader?.environment, environment);
    const client =
      deps.paddleHttp ?? createPaddleHttpClient(environment, apiKey);
    const projector =
      deps.paddleProjector ??
      createPaddleProjector({
        config: deps.config,
        store: deps.paddleStore,
        reader: deps.paddleReader ?? createPaddleReader(deps.config, client),
        now,
      });

    const { subscriptionId } = subscription;
    let projected: UserSubscription | null;
    try {
      if (action === 'cancel') {
        await client.cancelSubscription(subscriptionId, {
          effective_from: 'next_billing_period',
        });
      } else {
        await client.updateSubscription(subscriptionId, {
          scheduled_change: null,
        });
      }
      projected = await reconcileCancellation(projector, {
        userId,
        environment,
      });
    } catch (error) {
      if (
        error instanceof HttpError &&
        error.code === 'BILLING_ENVIRONMENT_MISMATCH'
      )
        throw error;
      throw cancellationUnavailable();
    }
    if (
      projected?.subscriptionId !== subscriptionId ||
      Boolean(projected.cancellationAt) !== (action === 'cancel')
    ) {
      throw cancellationUnavailable();
    }
    return buildSubscriptionView(userId, deps);
  }

  return {
    cancel: (userId: string) => changeCancellation(userId, 'cancel'),
    resume: (userId: string) => changeCancellation(userId, 'resume'),
  };
}
