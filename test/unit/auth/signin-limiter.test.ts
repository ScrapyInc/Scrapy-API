import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';

import {
  normalizeSignInEmail,
  SIGNIN_KEY_PREFIX,
  SignInLimiter,
  type SignInRedis,
  signInAccountKey,
  signInIpKey,
} from '../../../src/auth/signin-limiter.ts';
import { must } from '../../helpers/assert.ts';

const SECRET = 's'.repeat(32);

interface EvalCall {
  numKeys: number;
  args: string[];
}

function fakeRedis(handler: (call: EvalCall) => unknown): {
  redis: SignInRedis;
  calls: EvalCall[];
  removals: string[][];
} {
  const calls: EvalCall[] = [];
  const removals: string[][] = [];
  const redis: SignInRedis = {
    eval(_script: string, numKeys: number, ...args: string[]) {
      const call = { numKeys, args };
      calls.push(call);
      try {
        return Promise.resolve(handler(call));
      } catch (error) {
        return Promise.reject(
          error instanceof Error ? error : new Error('Redis eval failed'),
        );
      }
    },
    zrem(...args: string[]) {
      removals.push(args);
      return Promise.resolve(1);
    },
  };
  return { redis, calls, removals };
}

test('emails are normalized before HMAC and never appear in the key', () => {
  assert.equal(normalizeSignInEmail('  User@Example.COM '), 'user@example.com');
  const key = signInAccountKey('  User@Example.COM ', SECRET);
  const expected = createHmac('sha256', SECRET)
    .update('user@example.com')
    .digest('hex');
  assert.equal(key, `${SIGNIN_KEY_PREFIX}:account:${expected}`);
  assert.match(key, /^scrapy:auth:\{signin:v1\}:account:[0-9a-f]{64}$/);
  assert.doesNotMatch(key, /user|example|@/);
  assert.equal(
    signInIpKey('203.0.113.9'),
    'scrapy:auth:{signin:v1}:ip:203.0.113.9',
  );
});

test('reserve sends both keys, the limits, and the attempt id in one atomic call', async () => {
  const { redis, calls } = fakeRedis(() => 1);
  const limiter = new SignInLimiter(redis, SECRET, {
    now: () => 1_000_000,
    createAttemptId: () => 'attempt-1',
  });

  const reservation = await limiter.reserve('User@Example.com', '203.0.113.9');
  assert.deepEqual(reservation, {
    accountKey: signInAccountKey('user@example.com', SECRET),
    ipKey: 'scrapy:auth:{signin:v1}:ip:203.0.113.9',
    attemptId: 'attempt-1',
  });
  assert.equal(calls.length, 1);
  const call = must(calls[0], 'expected reserve eval call');
  assert.equal(call.numKeys, 2);
  assert.deepEqual(call.args, [
    reservation.accountKey,
    reservation.ipKey,
    '1000000',
    '300000',
    '10',
    '60',
    'attempt-1',
    '300000',
  ]);
});

test('a denied reservation is 429 RATE_LIMIT_EXCEEDED', async () => {
  const { redis } = fakeRedis(() => 0);
  const limiter = new SignInLimiter(redis, SECRET);
  await assert.rejects(
    () => limiter.reserve('user@example.com', '203.0.113.9'),
    (error: unknown) =>
      error instanceof Error &&
      'statusCode' in error &&
      error.statusCode === 429 &&
      'code' in error &&
      error.code === 'RATE_LIMIT_EXCEEDED' &&
      error.message === 'Too many sign-in attempts.',
  );
});

test('a missing or short key secret fails closed without calling Redis', async () => {
  for (const secret of ['', 'short']) {
    const { redis, calls } = fakeRedis(() => 1);
    const limiter = new SignInLimiter(redis, secret);
    await assert.rejects(
      () => limiter.reserve('user@example.com', '203.0.113.9'),
      (error: unknown) =>
        error instanceof Error &&
        'statusCode' in error &&
        error.statusCode === 503 &&
        'code' in error &&
        error.code === 'SERVICE_UNAVAILABLE' &&
        error.message === 'Sign-in is temporarily unavailable.',
    );
    assert.equal(calls.length, 0);
  }
});

test('a Redis error or timeout is 503 SERVICE_UNAVAILABLE', async () => {
  const failing = fakeRedis(() => {
    throw new Error('connection refused');
  });
  await assert.rejects(
    () =>
      new SignInLimiter(failing.redis, SECRET).reserve(
        'user@example.com',
        '203.0.113.9',
      ),
    (error: unknown) =>
      error instanceof Error &&
      'statusCode' in error &&
      error.statusCode === 503,
  );

  const hanging = fakeRedis(() => new Promise(() => undefined));
  await assert.rejects(
    () =>
      new SignInLimiter(hanging.redis, SECRET, { timeoutMs: 10 }).reserve(
        'user@example.com',
        '203.0.113.9',
      ),
    (error: unknown) =>
      error instanceof Error &&
      'statusCode' in error &&
      error.statusCode === 503,
  );
});

test('release removes only the account reservation and swallows failures', async () => {
  const { redis, removals } = fakeRedis(() => 1);
  const limiter = new SignInLimiter(redis, SECRET);
  const reservation = await limiter.reserve('user@example.com', '203.0.113.9');

  await limiter.release(reservation);
  assert.deepEqual(removals, [[reservation.accountKey, reservation.attemptId]]);
  assert.equal(
    removals.some((call) => call.includes(reservation.ipKey)),
    false,
  );

  const broken: SignInRedis = {
    eval: () => Promise.reject(new Error('connection refused')),
    zrem: () => Promise.reject(new Error('connection refused')),
  };
  await new SignInLimiter(broken, SECRET).release(reservation);
});
