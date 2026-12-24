import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';

import Fastify from 'fastify';

import {
  registerPaddleWebhook,
  verifyPaddleSignature,
} from '../../../src/routes/billing/paddle-webhook.ts';

const secret = 'test-secret';
const raw = Buffer.from('{ "message": "café" }\n');
const now = new Date('2026-04-01T12:00:00.999Z');
const seconds = Math.floor(now.getTime() / 1_000);
const otherSignature = 'a'.repeat(64);

function header(timestamp = seconds, body = raw): string {
  const digest = createHmac('sha256', secret)
    .update(`${timestamp}:`)
    .update(body)
    .digest('hex');
  return `ts=${timestamp};h1=${digest}`;
}

test('verifies the signed raw bytes, including multiple h1 values and the replay boundary', () => {
  for (const signature of [
    header(),
    `h1=${otherSignature}; ${header()}`,
    header(seconds - 5),
    header(seconds + 5),
  ]) {
    assert.equal(verifyPaddleSignature(raw, signature, secret, now), true);
  }
});

test('rejects incorrect signatures, old and future timestamps, and malformed headers', () => {
  for (const signature of [
    undefined,
    '',
    `ts=${seconds};h1=${otherSignature}`,
    header(seconds - 6),
    header(seconds + 6),
    `ts=${seconds};${header()}`,
    `ts=${seconds};h1=00`,
    `ts=not-unix;h1=${otherSignature}`,
    `ts=${seconds}`,
    `h1=${otherSignature}`,
    `${header()};h1=malformed`,
  ]) {
    assert.equal(verifyPaddleSignature(raw, signature, secret, now), false);
  }
  assert.equal(
    verifyPaddleSignature(Buffer.from('{}'), header(), secret, now),
    false,
  );
});

test('the webhook plugin rejects non-JSON and malformed signed event fields', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  registerPaddleWebhook(app, {
    config: {
      checkoutEnvironment: 'sandbox',
      subscriptionsEnabled: true,
      sandbox: {
        apiKey: 'key',
        clientToken: 'token',
        webhookSecret: secret,
        starterPriceId: 'starter',
        proPriceId: 'pro',
      },
    },
    store: {
      async enqueuePaddleEvent() {
        assert.fail('Invalid event reached enqueue');
      },
    },
    now: () => now,
  });
  const event = {
    event_id: 'evt_0123456789abcdefghijklmnop',
    event_type: 'transaction.completed',
    occurred_at: '2026-04-01T12:00:00Z',
    data: {},
  };
  const cases = [
    { event, type: 'text/plain', status: 415 },
    { event: { ...event, event_id: '' }, status: 400 },
    { event: { ...event, event_type: 'unknown' }, status: 400 },
    { event: { ...event, occurred_at: '2026-02-30T12:00:00Z' }, status: 400 },
    { event: { ...event, occurred_at: '2026-04-01' }, status: 400 },
    { event: { ...event, data: null }, status: 400 },
  ];
  for (const entry of cases) {
    const payload = Buffer.from(JSON.stringify(entry.event));
    const response = await app.inject({
      method: 'POST',
      url: '/v1/billing/webhooks/paddle/sandbox',
      payload,
      headers: {
        'content-type': entry.type ?? 'application/json',
        'paddle-signature': header(seconds, payload),
      },
    });
    assert.equal(response.statusCode, entry.status, response.body);
  }
});
