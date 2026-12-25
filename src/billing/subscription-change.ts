import type { PaddleStore } from '../db/service/paddle-store.ts';
import type {
  PaddleEnvironment,
  UserSubscription,
} from '../db/service/types.ts';
import { HttpError } from '../http/errors.ts';
import type { Logger } from '../logger/types.ts';
import {
  createPaddleHttpClient,
  type PaddleHttpClient,
  PaddleHttpError,
  type PaddleSubscription,
} from './paddle-http.ts';
import {
  assertPaddleEnvironment,
  type PaddlePaidTier,
  requirePaddleEnvironment,
} from './paddle-prices.ts';
import { createPaddleProjector } from './paddle-projection.ts';
import { createPaddleReader, type PaddleReader } from './paddle-reader.ts';
import {
  buildSubscriptionView,
  type SubscriptionPaddleProjector,
  type SubscriptionViewDeps,
} from './subscription-checkout.ts';

export interface SubscriptionChangeDeps extends SubscriptionViewDeps {
  paddleStore: PaddleStore;
  logger: Pick<Logger, 'warn'>;
  paddleHttp?: PaddleHttpClient;
  paddleReader?: PaddleReader;
  paddleProjector?: SubscriptionPaddleProjector;
}

interface ChangeScope {
  environment: PaddleEnvironment;
  customerId: string;
  subscriptionId: string;
  periodStart: Date;
  periodEnd: Date;
}

export function activeChangeScope(
  subscription: UserSubscription | null,
  environment: PaddleEnvironment,
  tierId: PaddlePaidTier,
  now: Date,
): ChangeScope | null {
  assertPaddleEnvironment(subscription?.environment, environment);
  if (
    subscription?.environment !== environment ||
    subscription.tierId !== tierId ||
    subscription.providerStatus !== 'active' ||
    subscription.cancellationAt ||
    !subscription.customerId ||
    !subscription.subscriptionId ||
    !subscription.paidFrom ||
    !subscription.paidThrough ||
    !subscription.accessUntil ||
    subscription.accessUntil <= now ||
    subscription.paidFrom > now ||
    subscription.paidThrough <= now
  ) {
    return null;
  }
  return {
    environment,
    customerId: subscription.customerId,
    subscriptionId: subscription.subscriptionId,
    periodStart: subscription.paidFrom,
    periodEnd: subscription.paidThrough,
  };
}

type SubscriptionBinding = Pick<
  ChangeScope,
  'environment' | 'customerId' | 'subscriptionId'
>;

export function sameSubscription(
  first: SubscriptionBinding,
  second: SubscriptionBinding,
): boolean {
  return (
    first.environment === second.environment &&
    first.customerId === second.customerId &&
    first.subscriptionId === second.subscriptionId
  );
}

export function sameChangeScope(
  first: ChangeScope,
  second: ChangeScope | null,
): boolean {
  return (
    second !== null &&
    sameSubscription(first, second) &&
    +first.periodStart === +second.periodStart &&
    +first.periodEnd === +second.periodEnd
  );
}

export function changeUnavailable(): HttpError {
  return new HttpError(
    503,
    'BILLING_PROVIDER_UNAVAILABLE',
    'Paddle subscription changes are temporarily unavailable',
  );
}

export function isDefinitePaddleRejection(error: unknown): boolean {
  return (
    error instanceof PaddleHttpError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429
  );
}

export function createSubscriptionChangeContext(deps: SubscriptionChangeDeps) {
  const now = deps.now ?? (() => new Date());
  let http: PaddleHttpClient | undefined;
  let projector: SubscriptionPaddleProjector | undefined;

  function provider() {
    const settings = requirePaddleEnvironment(deps.config);
    assertPaddleEnvironment(deps.paddleHttp?.environment, settings.environment);
    assertPaddleEnvironment(
      deps.paddleReader?.environment,
      settings.environment,
    );
    if (!http)
      http =
        deps.paddleHttp ??
        createPaddleHttpClient(settings.environment, settings.apiKey);
    return { ...settings, http };
  }

  return {
    now,
    provider,
    async readSource(
      client: PaddleHttpClient,
      scope: ChangeScope,
      priceId: string,
      conflict: () => HttpError,
    ) {
      let source: PaddleSubscription;
      try {
        source = await client.getSubscription(scope.subscriptionId);
      } catch (error) {
        if (error instanceof PaddleHttpError && error.status === 404)
          throw conflict();
        throw changeUnavailable();
      }
      const period = source.current_billing_period;
      if (
        source.id !== scope.subscriptionId ||
        source.customer_id !== scope.customerId ||
        source.status !== 'active' ||
        source.scheduled_change !== null ||
        !Array.isArray(source.items) ||
        source.items.length !== 1 ||
        source.items[0]?.quantity !== 1 ||
        source.items[0].price.id !== priceId ||
        !period ||
        Date.parse(period.starts_at) !== +scope.periodStart ||
        Date.parse(period.ends_at) !== +scope.periodEnd
      ) {
        throw conflict();
      }
      return source;
    },
    async reconcile(userId: string, environment: PaddleEnvironment) {
      try {
        if (!projector) {
          projector =
            deps.paddleProjector ??
            createPaddleProjector({
              config: deps.config,
              store: deps.paddleStore,
              now,
              reader:
                deps.paddleReader ??
                createPaddleReader(deps.config, provider().http),
            });
        }
        await projector.reconcileUserSubscription({ userId, environment });
      } catch (error) {
        if (error instanceof HttpError) throw error;
        deps.logger.warn(
          'Immediate subscription change reconciliation deferred to worker',
          { environment },
        );
      }
      return buildSubscriptionView(userId, { ...deps, now });
    },
  };
}
