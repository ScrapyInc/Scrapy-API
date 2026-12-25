import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CREDENTIAL_WRITE_LIMIT,
  CredentialWriteLimiter,
  type CredentialWriteRedis,
  credentialWriteKey,
} from '../../../src/auth/credential-write-limiter.ts';
import { must } from '../../helpers/assert.ts';

interface EvalCall {
  numKeys: number;
  args: string[];
}

function fakeRedis(handler: (call: EvalCall) => unknown): {
  redis: CredentialWriteRedis;
  calls: EvalCall[];
} {
  const calls: EvalCall[] = [];
  const redis: CredentialWriteRedis = {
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
  };
  return { redis, calls };
}

test('the credential-write key is per IP and inside the write hash tag', () => {
  assert.equal(
    credentialWriteKey('203.0.113.9'),
    'scrapy:auth:{write:v1}:ip:203.0.113.9',
  );
  assert.equal(
    credentialWriteKey('2001:db8::1'),
    'scrapy:auth:{write:v1}:ip:2001:db8::1',
  );
  assert.equal(CREDENTIAL_WRITE_LIMIT, 12);
});

test('take sends the one-minute window and the 12-request limit', async () => {
  const { redis, calls } = fakeRedis(() => 1);
  const limiter = new CredentialWriteLimiter(redis);
  await limiter.take('203.0.113.9');

  assert.equal(calls.length, 1);
  const call = must(calls[0], 'expected eval call');
  assert.equal(call.numKeys, 1);
  assert.deepEqual(call.args, [
    'scrapy:auth:{write:v1}:ip:203.0.113.9',
    '60000',
    '12',
  ]);
});

test('a denied take is 429 RATE_LIMIT_EXCEEDED', async () => {
  const { redis } = fakeRedis(() => 0);
  const limiter = new CredentialWriteLimiter(redis);
  await assert.rejects(
    () => limiter.take('203.0.113.9'),
    (error: unknown) =>
      error instanceof Error &&
      'statusCode' in error &&
      error.statusCode === 429 &&
      'code' in error &&
      error.code === 'RATE_LIMIT_EXCEEDED' &&
      error.message === 'Too many credential-write attempts.',
  );
});

test('Redis errors and timeouts fail closed with 503', async () => {
  const failing = fakeRedis(() => {
    throw new Error('connection refused');
  });
  await assert.rejects(
    () => new CredentialWriteLimiter(failing.redis).take('203.0.113.9'),
    (error: unknown) =>
      error instanceof Error &&
      'statusCode' in error &&
      error.statusCode === 503 &&
      'code' in error &&
      error.code === 'SERVICE_UNAVAILABLE',
  );

  const hanging = fakeRedis(() => new Promise(() => undefined));
  await assert.rejects(
    () =>
      new CredentialWriteLimiter(hanging.redis, { timeoutMs: 10 }).take(
        '203.0.113.9',
      ),
    (error: unknown) =>
      error instanceof Error &&
      'statusCode' in error &&
      error.statusCode === 503,
  );
});
