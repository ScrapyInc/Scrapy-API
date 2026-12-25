import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { test } from 'node:test';
import { PlaygroundLimiter } from '../../../src/playground/limiter.ts';
import { must } from '../../helpers/assert.ts';

const IP = '203.0.113.9';
const TOKEN = 'fixture-turnstile-token';
const SECRET = 'playground limiter test HMAC secret';
const NOW = Date.parse('2026-12-15T23:59:42.250Z');
const RESET_AT = '2026-12-16T00:00:00.000Z';
const LIMITS = {
  globalRequestsPerMinute: 30,
  ipRequestsPerMinute: 10,
  ipRequestsPerDay: 20,
};

function fakeRedis(respond: () => unknown) {
  const calls: { numKeys: number; args: string[] }[] = [];
  const redis = {
    eval(
      _script: string,
      numKeys: number,
      ...args: string[]
    ): Promise<unknown> {
      calls.push({ numKeys, args });
      try {
        return Promise.resolve(respond());
      } catch (error) {
        return Promise.reject(
          error instanceof Error ? error : new Error('Redis eval failed'),
        );
      }
    },
  };
  return { redis, calls };
}

test('reserves three fixed-window buckets and claims a token digest in one call', async () => {
  const { redis, calls } = fakeRedis(() => [0, 1]);
  const limiter = new PlaygroundLimiter(redis, SECRET, {
    ...LIMITS,
    now: () => NOW,
  });
  const admission = await limiter.reserve(IP, TOKEN);

  assert.equal(admission.kind, 'admitted');
  assert.equal(admission.dailyLimit, 20);
  assert.equal(admission.dailyRemaining, 19);
  assert.equal(admission.resetAt, RESET_AT);

  const ipDigest = createHmac('sha256', SECRET).update(IP).digest('hex');
  const tokenDigest = createHash('sha256').update(TOKEN).digest('hex');
  const minute = Math.floor(NOW / 60_000);
  assert.equal(calls.length, 1);
  const call = must(calls[0], 'expected eval call');
  assert.equal(call.numKeys, 4);
  assert.deepEqual(call.args, [
    `scrapy:playground:v1:global:min:${minute}`,
    `scrapy:playground:v1:ip:min:${ipDigest}:${minute}`,
    `scrapy:playground:v1:ip:day:${ipDigest}:2026-12-15`,
    `scrapy:playground:v1:token:${tokenDigest}`,
    '30',
    '10',
    '20',
    String(Date.parse(RESET_AT) + 60_000),
    admission.reservation.reservationId,
    '300',
  ]);
  assert.equal(
    call.args.some((arg) => arg.includes(IP) || arg.includes(TOKEN)),
    false,
  );
});

test('denial reports the limiting window, remaining allowance, and rounded-up retry time', async () => {
  const now = Date.parse('2026-12-15T00:00:58.250Z');
  const windows = ['global_minute', 'ip_minute', 'ip_day'] as const;
  for (const [index, window] of windows.entries()) {
    const dailyCount = window === 'ip_day' ? 20 : 3;
    const { redis, calls } = fakeRedis(() => [index + 1, dailyCount]);
    const limiter = new PlaygroundLimiter(redis, SECRET, {
      ...LIMITS,
      now: () => now,
    });
    assert.deepEqual(await limiter.reserve(IP, TOKEN), {
      kind: 'limited',
      window,
      dailyLimit: 20,
      dailyRemaining: window === 'ip_day' ? 0 : 17,
      resetAt: window === 'ip_day' ? RESET_AT : '2026-12-15T00:01:00.000Z',
      retryAfterSeconds: window === 'ip_day' ? 86_342 : 2,
    });
    assert.equal(calls.length, 1);
  }
});

test('a token replay reports the daily allowance without granting a reservation', async () => {
  const { redis } = fakeRedis(() => [4, 5]);
  const limiter = new PlaygroundLimiter(redis, SECRET, {
    ...LIMITS,
    now: () => NOW,
  });
  assert.deepEqual(await limiter.reserve(IP, TOKEN), {
    kind: 'replay',
    dailyLimit: 20,
    dailyRemaining: 15,
    resetAt: RESET_AT,
  });
});

test('Redis rejection, malformed response, and timeout all fail closed', async () => {
  for (const respond of [
    () => {
      throw new Error('connection lost');
    },
    () => [42, 0],
    () => Promise.resolve(null),
    () => new Promise(() => undefined),
  ]) {
    const { redis } = fakeRedis(respond);
    const limiter = new PlaygroundLimiter(redis, SECRET, {
      ...LIMITS,
      timeoutMs: 10,
    });
    assert.deepEqual(await limiter.reserve(IP, TOKEN), {
      kind: 'unavailable',
      retryAfterSeconds: 5,
    });
  }
});

test('refund uses the original daily key and reservation ID after UTC rollover', async () => {
  let now = NOW;
  let reply = [0, 2];
  const { redis, calls } = fakeRedis(() => reply);
  const limiter = new PlaygroundLimiter(redis, SECRET, {
    ...LIMITS,
    now: () => now,
  });
  const admission = await limiter.reserve(IP, TOKEN);
  assert.equal(admission.kind, 'admitted');

  now = Date.parse(RESET_AT);
  reply = [1, 1];
  assert.deepEqual(await limiter.refund(admission.reservation), {
    kind: 'ok',
    refunded: true,
    dailyRemaining: 19,
  });
  reply = [0, 1];
  assert.deepEqual(await limiter.refund(admission.reservation), {
    kind: 'ok',
    refunded: false,
    dailyRemaining: 19,
  });
  const refundCall = {
    numKeys: 1,
    args: [admission.reservation.dailyKey, admission.reservation.reservationId],
  };
  assert.match(admission.reservation.dailyKey, /:2026-12-15$/);
  assert.deepEqual(calls.slice(1), [refundCall, refundCall]);
});

test('refund reports unavailable if Redis cannot confirm the remaining allowance', async () => {
  let respond: () => unknown = () => [0, 1];
  const { redis } = fakeRedis(() => respond());
  const limiter = new PlaygroundLimiter(redis, SECRET, {
    ...LIMITS,
    timeoutMs: 10,
  });
  const admission = await limiter.reserve(IP, TOKEN);
  assert.equal(admission.kind, 'admitted');

  respond = () => {
    throw new Error('connection lost');
  };
  assert.deepEqual(await limiter.refund(admission.reservation), {
    kind: 'unavailable',
    retryAfterSeconds: 5,
  });
  respond = () => new Promise(() => undefined);
  assert.deepEqual(await limiter.refund(admission.reservation), {
    kind: 'unavailable',
    retryAfterSeconds: 5,
  });
});
