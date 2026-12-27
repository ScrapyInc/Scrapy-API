import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';

import { buildApp } from '../../../src/app.ts';
import type { SqlClient } from '../../../src/db/rows.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';
import { createTestConfig } from '../../fixtures/config.ts';
import { must, readJsonObject } from '../../helpers/assert.ts';
import { createStubSqlPool } from '../../helpers/store-stubs.ts';

const secret = 'test-sandbox-webhook-secret';
const now = new Date('2026-04-01T12:00:00.123Z');
const timestamp = Math.floor(now.getTime() / 1000);
const event = {
  event_id: 'evt_0123456789abcdefghijklmnop',
  event_type: 'subscription.updated',
  occurred_at: '2026-04-01T15:00:00+03:00',
  data: { id: 'sub_123', description: 'תשלום café' },
};
const payload = `${JSON.stringify(event, null, 2)}\n`;
const url = '/v1/billing/webhooks/paddle/sandbox';

function sign(body: string | Buffer = payload, ts = timestamp): string {
  const signature = createHmac('sha256', secret)
    .update(`${ts}:`)
    .update(body)
    .digest('hex');
  return `ts=${ts};h1=${signature}`;
}

function setup() {
  const transport = createMemoryTransport();
  const logger = createLoggerFactory({
    level: 'info',
    environment: 'test',
    version: 'test',
    transports: [transport],
  }).create();
  const inbox = new Map<string, readonly unknown[]>();
  const query: SqlClient['query'] = (sql, params = []) => {
    assert.match(sql, /INSERT INTO paddle_event_inbox/);
    assert.match(sql, /ON CONFLICT \(environment, event_id\) DO NOTHING/);
    const env = params[0];
    const eventId = params[1];
    if (typeof env !== 'string' || typeof eventId !== 'string') {
      assert.fail('Expected string environment and event_id params');
    }
    const key = `${env}:${eventId}`;
    if (inbox.has(key)) return Promise.resolve({ rows: [], rowCount: 0 });
    inbox.set(key, params);
    return Promise.resolve({ rows: [], rowCount: 1 });
  };
  const servicePool = createStubSqlPool({
    connect: () => Promise.resolve({ query, release: () => undefined }),
  });
  const app = buildApp({
    config: createTestConfig({
      paddle: {
        checkoutEnvironment: 'sandbox',
        subscriptionsEnabled: true,
        sandbox: {
          apiKey: 'test-key',
          clientToken: 'test-token',
          webhookSecret: secret,
          starterPriceId: 'pri_starter',
          proPriceId: 'pri_pro',
        },
      },
    }),
    logger,
    servicePool,
    now: () => now,
  });
  app.post('/json-probe', (request) => Promise.resolve({ body: request.body }));
  return { app, inbox, transport };
}

test('a public webhook verifies the exact UTF-8 bytes and acknowledges duplicate events', async (t) => {
  const { app, inbox } = setup();
  t.after(() => app.close());

  for (const body of [payload, JSON.stringify({ ...event, data: {} })]) {
    const response = await app.inject({
      method: 'POST',
      url,
      payload: body,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'paddle-signature': sign(body),
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(readJsonObject(response), { received: true });
  }
  assert.equal(inbox.size, 1);
  assert.deepEqual(
    must(inbox.values().next().value, 'expected inbox row').slice(0, 5),
    [
      'sandbox',
      event.event_id,
      event.event_type,
      new Date('2026-04-01T12:00:00Z'),
      JSON.stringify(event.data),
    ],
  );

  const unrelated = await app.inject({
    method: 'POST',
    url: '/json-probe',
    payload: event.data,
  });
  assert.equal(unrelated.statusCode, 200);
  assert.deepEqual(readJsonObject(unrelated), { body: event.data });
});

test('invalid signatures, media, envelopes and environments never enter the inbox', async (t) => {
  const { app, inbox, transport } = setup();
  t.after(() => app.close());
  const invalidUtf8 = Buffer.from([0xff]);
  const invalidEvent = JSON.stringify({ ...event, data: [] });
  const cases = [
    { body: payload, signature: sign(JSON.stringify(event)), code: 401 },
    { body: payload, signature: sign(payload, timestamp - 6), code: 401 },
    { body: payload, signature: undefined, code: 401 },
    { body: payload, signature: sign(), type: 'text/plain', code: 415 },
    { body: invalidUtf8, signature: sign(invalidUtf8), code: 415 },
    { body: invalidEvent, signature: sign(invalidEvent), code: 400 },
    { body: '{', signature: sign('{'), code: 400 },
    { body: payload, signature: sign(), environment: 'live', code: 404 },
    { body: payload, signature: sign(), environment: 'staging', code: 404 },
  ];
  for (const { body, signature, type, environment, code } of cases) {
    const response = await app.inject({
      method: 'POST',
      url: environment ? `/v1/billing/webhooks/paddle/${environment}` : url,
      payload: body,
      headers: {
        'content-type': type ?? 'application/json',
        ...(signature ? { 'paddle-signature': signature } : {}),
      },
    });
    assert.equal(response.statusCode, code, response.body);
    if (signature) assert.ok(!response.body.includes(signature));
  }
  assert.equal(inbox.size, 0);
  const logs = JSON.stringify(transport.records);
  assert.ok(!logs.includes(secret));
  assert.ok(!logs.includes(sign()));
});
