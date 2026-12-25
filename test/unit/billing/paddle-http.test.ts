import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createPaddleHttpClient,
  PaddleHttpError,
} from '../../../src/billing/paddle-http.ts';
import {
  paddlePriceForTier,
  requirePaddleEnvironment,
  tierForPaddlePrice,
} from '../../../src/billing/paddle-prices.ts';
import type { PaddleConfig } from '../../../src/config.ts';
import { fetchInputUrl, must } from '../../helpers/assert.ts';

const sandbox = {
  apiKey: 'test-key',
  clientToken: 'test-client',
  webhookSecret: 'test-secret',
  starterPriceId: 'pri_sandbox_starter',
  proPriceId: 'pri_sandbox_pro',
};
const config: PaddleConfig = {
  checkoutEnvironment: 'sandbox',
  subscriptionsEnabled: true,
  sandbox,
};

test('maps both paid tiers in the active environment and rejects foreign state', () => {
  const live = {
    ...sandbox,
    starterPriceId: 'pri_live_starter',
    proPriceId: 'pri_live_pro',
  };
  const liveConfig = { ...config, checkoutEnvironment: 'live' as const, live };
  assert.equal(
    paddlePriceForTier(config, 'sandbox', 'paid_starter'),
    sandbox.starterPriceId,
  );
  assert.equal(
    tierForPaddlePrice(config, 'sandbox', sandbox.proPriceId),
    'paid_pro',
  );
  assert.equal(
    paddlePriceForTier(liveConfig, 'live', 'paid_pro'),
    live.proPriceId,
  );
  assert.equal(
    tierForPaddlePrice(liveConfig, 'live', sandbox.proPriceId),
    null,
  );
  assert.throws(() => requirePaddleEnvironment(liveConfig, 'sandbox'), {
    code: 'BILLING_ENVIRONMENT_MISMATCH',
    statusCode: 409,
  });
  assert.throws(
    () => requirePaddleEnvironment({ ...config, subscriptionsEnabled: false }),
    {
      code: 'BILLING_SUBSCRIPTIONS_DISABLED',
    },
  );
  assert.throws(
    () =>
      requirePaddleEnvironment({
        ...config,
        sandbox: { ...sandbox, proPriceId: sandbox.starterPriceId },
      }),
    {
      code: 'BILLING_CONFIGURATION_INVALID',
    },
  );
});

test('uses the correct API host, methods, request headers and JSON bodies', async () => {
  const requests: { url: URL; init?: RequestInit }[] = [];
  const makeSubscription = (id: string) => ({
    id,
    customer_id: 'ctm_a',
    status: 'active',
    items: [{ price: { id: 'pri_starter' }, quantity: 1 }],
    current_billing_period: null,
    scheduled_change: null,
    canceled_at: null,
    next_billed_at: null,
    custom_data: null,
  });
  const fetch: typeof globalThis.fetch = (input, init) => {
    const url = new URL(fetchInputUrl(input));
    requests.push({ url, init });
    if (url.pathname.endsWith('/preview')) {
      return Promise.resolve(
        Response.json({
          data: {
            customer_id: 'ctm_a',
            next_billed_at: null,
            immediate_transaction: null,
            next_transaction: null,
            recurring_transaction_details: null,
          },
        }),
      );
    }
    if (url.pathname.endsWith('/portal-sessions')) {
      return Promise.resolve(
        Response.json({
          data: {
            customer_id: 'ctm_a',
            urls: { general: { overview: 'https://paddle.example/overview' } },
          },
        }),
      );
    }
    return Promise.resolve(Response.json({ data: makeSubscription('sub_a') }));
  };
  const sandboxClient = createPaddleHttpClient('sandbox', sandbox.apiKey, {
    fetch,
  });
  const liveClient = createPaddleHttpClient('live', 'test-live-key', { fetch });
  await sandboxClient.getSubscription('sub_a');
  await liveClient.previewSubscriptionUpdate('sub_a', {
    proration_billing_mode: 'prorated_immediately',
  });
  await liveClient.updateSubscription('sub_a', { scheduled_change: null });
  await liveClient.cancelSubscription('sub_a', {
    effective_from: 'next_billing_period',
  });
  await liveClient.createCustomerPortalSession('ctm_a', ['sub_a']);
  assert.deepEqual(
    requests.map(({ url, init }) => [url.host, init?.method, url.pathname]),
    [
      ['sandbox-api.paddle.com', 'GET', '/subscriptions/sub_a'],
      ['api.paddle.com', 'PATCH', '/subscriptions/sub_a/preview'],
      ['api.paddle.com', 'PATCH', '/subscriptions/sub_a'],
      ['api.paddle.com', 'POST', '/subscriptions/sub_a/cancel'],
      ['api.paddle.com', 'POST', '/customers/ctm_a/portal-sessions'],
    ],
  );
  const firstInit = must(must(requests[0], 'request 0').init, 'init 0');
  assert.deepEqual(firstInit.headers, {
    Authorization: 'Bearer test-key',
    'Paddle-Version': '1',
    'Content-Type': 'application/json',
  });
  assert.equal(firstInit.redirect, 'error');
  assert.ok(firstInit.signal);
  assert.equal(requests[2]?.init?.body, '{"scheduled_change":null}');
  assert.equal(
    requests[3]?.init?.body,
    '{"effective_from":"next_billing_period"}',
  );
  assert.equal(requests[4]?.init?.body, '{"subscription_ids":["sub_a"]}');
  assert.throws(
    () => sandboxClient.getTransaction('txn_a/../sub_a'),
    /Invalid Paddle resource ID/,
  );
});

test('uses only the pagination cursor and keeps requests scoped to the configured host and customer', async () => {
  const requests: URL[] = [];
  const makeSubscription = (id: string) => ({
    id,
    customer_id: 'ctm_a',
    status: 'active',
    items: [{ price: { id: 'pri_starter' }, quantity: 1 }],
    current_billing_period: null,
    scheduled_change: null,
    canceled_at: null,
    next_billed_at: null,
    custom_data: null,
  });
  const fetch: typeof globalThis.fetch = (input) => {
    const url = new URL(fetchInputUrl(input));
    requests.push(url);
    if (url.searchParams.has('after')) {
      return Promise.resolve(
        Response.json({ data: [makeSubscription('sub_a')] }),
      );
    }
    return Promise.resolve(
      Response.json({
        data: [makeSubscription('sub_b')],
        meta: {
          pagination: {
            has_more: true,
            next: 'https://example.com/?customer_id=ctm_b&after=sub_b',
          },
        },
      }),
    );
  };
  const client = createPaddleHttpClient('sandbox', sandbox.apiKey, { fetch });
  assert.deepEqual(
    (await client.listSubscriptionsByCustomer('ctm_a')).map(({ id }) => id),
    ['sub_b', 'sub_a'],
  );
  assert.deepEqual(
    requests.map((url) => [url.host, url.searchParams.get('customer_id')]),
    [
      ['sandbox-api.paddle.com', 'ctm_a'],
      ['sandbox-api.paddle.com', 'ctm_a'],
    ],
  );
});

test('sanitizes Paddle errors, transport failures and malformed successful responses', async () => {
  const body = { error: { code: sandbox.apiKey, detail: 'portal-token' } };
  const failing = createPaddleHttpClient('sandbox', sandbox.apiKey, {
    fetch: () => Promise.resolve(Response.json(body, { status: 429 })),
  });
  await assert.rejects(failing.getSubscription('sub_a'), (error) => {
    assert.ok(error instanceof PaddleHttpError);
    assert.equal(error.status, 429);
    assert.equal(error.message, 'Paddle request failed with HTTP 429');
    assert.equal(error.cause, undefined);
    return true;
  });
  const transport = createPaddleHttpClient('sandbox', sandbox.apiKey, {
    fetch: () => Promise.reject(new Error(sandbox.apiKey)),
  });
  await assert.rejects(transport.getSubscription('sub_a'), (error) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, 'Paddle request could not be sent');
    assert.equal(error.cause, undefined);
    return true;
  });
  const malformed = createPaddleHttpClient('sandbox', sandbox.apiKey, {
    fetch: () => Promise.resolve(new Response('portal-token')),
  });
  await assert.rejects(malformed.getSubscription('sub_a'), {
    message: 'Invalid Paddle response',
  });
});

test('times out an outstanding Paddle request', async () => {
  const client = createPaddleHttpClient('sandbox', sandbox.apiKey, {
    timeoutMs: 5,
    fetch: (_input, init) =>
      new Promise<Response>((resolve, reject) => {
        const fallback = setTimeout(() => {
          resolve(Response.json({ data: {} }));
        }, 1000);
        init?.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(fallback);
            const reason: unknown = init.signal?.reason;
            reject(
              reason instanceof Error ? reason : new Error('Request aborted'),
            );
          },
          { once: true },
        );
      }),
  });
  await assert.rejects(client.getSubscription('sub_a'), {
    message: 'Paddle request timed out',
  });
});
