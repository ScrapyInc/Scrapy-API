import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspect } from 'node:util';
import type { PaddlePortalHttpClient } from '../../../src/billing/paddle-portal.ts';
import { createPaddlePortalService } from '../../../src/billing/paddle-portal.ts';
import type {
  PaddleEnvironment,
  UserSubscription,
} from '../../../src/db/service/types.ts';
import { HttpError } from '../../../src/http/errors.ts';

const token = 'test-bearer-link-token';
const settings = {
  apiKey: 'test-paddle-key',
  clientToken: 'test-client-token',
  webhookSecret: 'test-webhook-secret',
  starterPriceId: 'pri_starter',
  proPriceId: 'pri_pro',
};
const origins = {
  sandbox: 'https://sandbox-customer-portal.paddle.com',
  live: 'https://customer-portal.paddle.com',
};

type PortalResponse = Awaited<
  ReturnType<PaddlePortalHttpClient['createCustomerPortalSession']>
>;
type PortalOptions = {
  environment?: PaddleEnvironment;
  overrides?: Partial<UserSubscription>;
  response?: PortalResponse;
  requestError?: Error;
};

function fixture({
  environment = 'sandbox',
  overrides,
  response,
  requestError,
}: PortalOptions = {}) {
  const overview = `${origins[environment]}/overview?token=${token}`;
  const payment = `${origins[environment]}/payment?token=${token}`;
  const row: UserSubscription = {
    userId: 'user',
    environment,
    customerId: 'ctm_a',
    subscriptionId: 'sub_a',
    tierId: 'paid_starter',
    providerStatus: 'active',
    paymentId: null,
    paidTierId: null,
    paidFrom: null,
    paidThrough: null,
    accessUntil: null,
    cancellationAt: null,
    renewalFailureId: null,
    renewalFailedAt: null,
    reconcileAt: null,
    projectionVersion: 1,
    updatedAt: new Date(),
    ...overrides,
  };
  const calls: Parameters<
    PaddlePortalHttpClient['createCustomerPortalSession']
  >[] = [];
  const openPortal = createPaddlePortalService({
    config: {
      subscriptionsEnabled: true,
      checkoutEnvironment: environment,
      [environment]: settings,
    },
    paddleStore: { getSubscriptionByUserId: () => Promise.resolve(row) },
    paddleHttp: {
      environment,
      createCustomerPortalSession(...args) {
        calls.push(args);
        if (requestError) return Promise.reject(requestError);
        return Promise.resolve(
          response ?? {
            customer_id: 'ctm_a',
            urls: {
              general: { overview },
              subscriptions: [
                {
                  id: 'sub_other',
                  update_subscription_payment_method: overview,
                  cancel_subscription: overview,
                },
                {
                  id: 'sub_a',
                  update_subscription_payment_method: payment,
                  cancel_subscription: overview,
                },
              ],
            },
          },
        );
      },
    },
  });
  return { calls, openPortal, overview, payment };
}

function isRedactedPortalError(error: unknown): boolean {
  assert.ok(error instanceof HttpError);
  assert.deepEqual(
    {
      name: error.name,
      statusCode: error.statusCode,
      code: error.code,
      details: error.details,
      retryAfterSeconds: error.retryAfterSeconds,
      message: error.message,
    },
    {
      name: 'HttpError',
      statusCode: 503,
      code: 'BILLING_PORTAL_UNAVAILABLE',
      details: undefined,
      retryAfterSeconds: undefined,
      message: 'Could not open the Paddle billing portal. Try again.',
    },
  );
  assert.equal(error.cause, undefined);
  assert.ok(!inspect(error).includes(token));
  assert.ok(!inspect(error).includes(settings.apiKey));
  return true;
}

test('portal selects overview or the matching subscription payment link in sandbox and live', async () => {
  for (const environment of ['sandbox', 'live'] as const) {
    const { calls, openPortal, overview, payment } = fixture({ environment });
    assert.deepEqual(await openPortal('user', 'overview'), { url: overview });
    assert.deepEqual(await openPortal('user', 'payment'), { url: payment });
    assert.deepEqual(calls, [
      ['ctm_a', []],
      ['ctm_a', ['sub_a']],
    ]);
  }
});

test('portal falls back to overview when Paddle omits the payment link', async () => {
  const overview = `${origins.sandbox}/overview?token=${token}`;
  for (const subscriptions of [
    undefined,
    [],
    [{ id: 'sub_a', cancel_subscription: overview }],
  ]) {
    const { openPortal } = fixture({
      response: {
        customer_id: 'ctm_a',
        urls: { general: { overview }, subscriptions },
      },
    });
    assert.deepEqual(await openPortal('user', 'payment'), { url: overview });
  }
});

test('portal rejects malicious, cross-environment, or malformed origins without exposing bearer links', async () => {
  const overview = `${origins.sandbox}/overview?token=${token}`;
  for (const badLink of [
    `https://sandbox-customer-portal.paddle.com.evil.com/?token=${token}`,
    `http://sandbox-customer-portal.paddle.com/?token=${token}`,
    `${origins.sandbox}:444/?token=${token}`,
    `${origins.live}/?token=${token}`,
    `blob:${origins.sandbox}/?token=${token}`,
    `https://user:secret@sandbox-customer-portal.paddle.com/?token=${token}`,
    `${origins.sandbox}/?different=${token}`,
    `invalid-url ${token}`,
  ]) {
    const { openPortal } = fixture({
      response: {
        customer_id: 'ctm_a',
        urls: {
          general: { overview },
          subscriptions: [
            {
              id: 'sub_a',
              update_subscription_payment_method: badLink,
              cancel_subscription: overview,
            },
          ],
        },
      },
    });
    await assert.rejects(openPortal('user', 'payment'), isRedactedPortalError);
  }
  const { openPortal } = fixture({
    environment: 'live',
    response: { customer_id: 'ctm_a', urls: { general: { overview } } },
  });
  await assert.rejects(openPortal('user', 'overview'), isRedactedPortalError);
});

test('portal discards provider errors containing links and API keys', async () => {
  const { openPortal } = fixture({
    requestError: new Error(
      `${origins.sandbox}/?token=${token} ${settings.apiKey}`,
    ),
  });
  await assert.rejects(openPortal('user', 'overview'), isRedactedPortalError);
});

test('portal rejects missing bindings, mismatched environments, and provider customer mismatches', async () => {
  const noCustomer = fixture({ overrides: { customerId: null } });
  await assert.rejects(noCustomer.openPortal('user', 'overview'), {
    statusCode: 409,
    code: 'BILLING_CUSTOMER_MISSING',
  });
  const noSubscription = fixture({ overrides: { subscriptionId: null } });
  await assert.rejects(noSubscription.openPortal('user', 'payment'), {
    statusCode: 409,
    code: 'BILLING_SUBSCRIPTION_MISSING',
  });
  assert.deepEqual(await noSubscription.openPortal('user', 'overview'), {
    url: noSubscription.overview,
  });
  const wrongEnvironment = fixture({ overrides: { environment: 'live' } });
  await assert.rejects(wrongEnvironment.openPortal('user', 'overview'), {
    statusCode: 409,
    code: 'BILLING_ENVIRONMENT_MISMATCH',
  });
  const { openPortal } = fixture({
    response: {
      customer_id: 'ctm_other',
      urls: { general: { overview: noSubscription.overview } },
    },
  });
  await assert.rejects(openPortal('user', 'overview'), isRedactedPortalError);
});
