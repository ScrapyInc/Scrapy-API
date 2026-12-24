import type { PaddleConfig } from '../config.ts';
import type { PaddleStore } from '../db/service/paddle-store.ts';
import type { PaddleEnvironment } from '../db/service/types.ts';
import { HttpError } from '../http/errors.ts';
import {
  createPaddleHttpClient,
  type PaddleHttpClient,
} from './paddle-http.ts';
import {
  assertPaddleEnvironment,
  requirePaddleEnvironment,
} from './paddle-prices.ts';

const portalOrigins: Record<PaddleEnvironment, string> = {
  sandbox: 'https://sandbox-customer-portal.paddle.com',
  live: 'https://customer-portal.paddle.com',
};

export type PaddlePortalDestination = 'overview' | 'payment';
export type PaddlePortalHttpClient = Pick<
  PaddleHttpClient,
  'environment' | 'createCustomerPortalSession'
>;

function portalUnavailable(): HttpError {
  return new HttpError(
    503,
    'BILLING_PORTAL_UNAVAILABLE',
    'Could not open the Paddle billing portal. Try again.',
  );
}

export function createPaddlePortalService(deps: {
  config: PaddleConfig;
  paddleStore: Pick<PaddleStore, 'getSubscriptionByUserId'>;
  paddleHttp?: PaddlePortalHttpClient;
}) {
  return async function openPortal(
    userId: string,
    destination: PaddlePortalDestination,
  ): Promise<{ url: string }> {
    const { environment, apiKey } = requirePaddleEnvironment(deps.config);
    const subscription = await deps.paddleStore.getSubscriptionByUserId(userId);
    assertPaddleEnvironment(subscription?.environment, environment);
    if (subscription?.environment !== environment || !subscription.customerId) {
      throw new HttpError(
        409,
        'BILLING_CUSTOMER_MISSING',
        'This account does not have a Paddle customer',
      );
    }
    const { customerId, subscriptionId } = subscription;
    const subscriptionIds: string[] = [];
    if (destination === 'payment') {
      if (!subscriptionId) {
        throw new HttpError(
          409,
          'BILLING_SUBSCRIPTION_MISSING',
          'A Paddle subscription is required to update payment',
        );
      }
      subscriptionIds.push(subscriptionId);
    }

    assertPaddleEnvironment(deps.paddleHttp?.environment, environment);
    const client =
      deps.paddleHttp ?? createPaddleHttpClient(environment, apiKey);
    let url: URL | null;
    try {
      const session = await client.createCustomerPortalSession(
        customerId,
        subscriptionIds,
      );
      if (session.customer_id !== customerId) throw portalUnavailable();
      let link = session.urls.general.overview;
      if (
        destination === 'payment' &&
        session.urls.subscriptions !== undefined
      ) {
        const paymentLink = session.urls.subscriptions.find(
          ({ id }) => id === subscriptionId,
        )?.update_subscription_payment_method;
        if (paymentLink !== undefined) link = paymentLink;
      }
      url = typeof link === 'string' ? URL.parse(link) : null;
    } catch {
      throw portalUnavailable();
    }
    if (
      url?.protocol !== 'https:' ||
      url.origin !== portalOrigins[environment] ||
      url.username ||
      url.password ||
      !url.searchParams.get('token')
    ) {
      throw portalUnavailable();
    }

    const current = await deps.paddleStore.getSubscriptionByUserId(userId);
    if (
      current?.environment !== environment ||
      current.customerId !== customerId ||
      (destination === 'payment' && current.subscriptionId !== subscriptionId)
    ) {
      throw portalUnavailable();
    }
    return { url: url.href };
  };
}
