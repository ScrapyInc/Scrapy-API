import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import {
  CredentialWriteLimiter,
  credentialWriteKey,
} from '../../../src/auth/credential-write-limiter.ts';
import {
  SignInLimiter,
  signInAccountKey,
} from '../../../src/auth/signin-limiter.ts';
import { createRedisClient } from '../../../src/db/redis.ts';
import { must } from '../../helpers/assert.ts';

const REDIS_URL =
  process.env.AUTH_TEST_REDIS_URL ?? 'redis://127.0.0.1:6379/15';
const SECRET = 'r'.repeat(32);
const NOW = 1_800_000_000_000;

const redis = createRedisClient(REDIS_URL);

before(async () => {
  await redis.connect();
  await redis.flushdb();
});

beforeEach(async () => {
  await redis.flushdb();
});

after(async () => {
  await redis.flushdb();
  await redis.quit();
});

async function expectHttpError(
  promise: Promise<unknown>,
  status: number,
  code: string,
  message: string,
): Promise<void> {
  await assert.rejects(
    promise,
    (error: unknown) =>
      error instanceof Error &&
      'statusCode' in error &&
      error.statusCode === status &&
      'code' in error &&
      error.code === code &&
      error.message === message,
  );
}

test('the 10th account attempt is allowed and the 11th is denied without adding', async () => {
  const limiter = new SignInLimiter(redis, SECRET, { now: () => NOW });
  const email = 'account-limit@example.com';
  const ip = '198.51.100.10';

  for (let attempt = 1; attempt <= 10; attempt += 1) {
    await limiter.reserve(email, ip);
  }
  await expectHttpError(
    limiter.reserve(email, ip),
    429,
    'RATE_LIMIT_EXCEEDED',
    'Too many sign-in attempts.',
  );

  const accountKey = signInAccountKey(email, SECRET);
  assert.equal(await redis.zcard(accountKey), 10);
  assert.equal(
    await redis.zcard('scrapy:auth:{signin:v1}:ip:198.51.100.10'),
    10,
  );

  const keys = await redis.keys('scrapy:auth:{signin:v1}:account:*');
  assert.equal(keys.length, 1);
  const storedKey = must(keys[0], 'expected account rate-limit key');
  assert.equal(storedKey, accountKey);
  assert.doesNotMatch(storedKey, /account-limit|example|@/);
  const members = await redis.zrange(accountKey, '0', '-1');
  assert.equal(members.length, 10);
  assert.equal(new Set(members).size, 10);
});

test('the 60th IP attempt is allowed and the 61st is denied', async () => {
  const limiter = new SignInLimiter(redis, SECRET, { now: () => NOW });
  const ip = '198.51.100.20';

  for (let attempt = 1; attempt <= 60; attempt += 1) {
    await limiter.reserve(`ip-limit-${attempt}@example.com`, ip);
  }
  await expectHttpError(
    limiter.reserve('ip-limit-61@example.com', ip),
    429,
    'RATE_LIMIT_EXCEEDED',
    'Too many sign-in attempts.',
  );

  assert.equal(
    await redis.zcard('scrapy:auth:{signin:v1}:ip:198.51.100.20'),
    60,
  );
  const accountKeys = await redis.keys('scrapy:auth:{signin:v1}:account:*');
  assert.equal(accountKeys.length, 60);
});

test('a successful sign-in releases the account slot but not the IP slot', async () => {
  const limiter = new SignInLimiter(redis, SECRET, { now: () => NOW });
  const email = 'release@example.com';
  const ip = '198.51.100.30';

  const reservation = await limiter.reserve(email, ip);
  await limiter.release(reservation);

  for (let attempt = 2; attempt <= 11; attempt += 1) {
    await limiter.reserve(email, ip);
  }
  await expectHttpError(
    limiter.reserve(email, ip),
    429,
    'RATE_LIMIT_EXCEEDED',
    'Too many sign-in attempts.',
  );

  const accountKey = signInAccountKey(email, SECRET);
  assert.equal(await redis.zcard(accountKey), 10);
  assert.equal(
    await redis.zcard('scrapy:auth:{signin:v1}:ip:198.51.100.30'),
    11,
  );
});

test('two app instances share the same account limit', async () => {
  const first = new SignInLimiter(redis, SECRET, { now: () => NOW });
  const second = new SignInLimiter(redis, SECRET, { now: () => NOW });
  const email = 'shared@example.com';
  const ip = '198.51.100.40';

  for (let attempt = 1; attempt <= 10; attempt += 1) {
    await (attempt % 2 === 0 ? first : second).reserve(email, ip);
  }
  await expectHttpError(
    second.reserve(email, ip),
    429,
    'RATE_LIMIT_EXCEEDED',
    'Too many sign-in attempts.',
  );
});

test('entries older than five minutes leave the window', async () => {
  let now = NOW;
  const limiter = new SignInLimiter(redis, SECRET, { now: () => now });
  const email = 'window@example.com';
  const ip = '198.51.100.50';

  for (let attempt = 1; attempt <= 10; attempt += 1) {
    await limiter.reserve(email, ip);
  }
  await expectHttpError(
    limiter.reserve(email, ip),
    429,
    'RATE_LIMIT_EXCEEDED',
    'Too many sign-in attempts.',
  );

  now += 5 * 60 * 1000;
  await limiter.reserve(email, ip);
  assert.equal(await redis.zcard(signInAccountKey(email, SECRET)), 1);
});

test('a Redis outage is a 503 and never becomes an in-memory allow', async () => {
  const outage = createRedisClient('redis://127.0.0.1:1/15');
  outage.removeAllListeners('error');
  outage.on('error', () => undefined);
  try {
    const limiter = new SignInLimiter(outage, SECRET, { timeoutMs: 250 });
    await expectHttpError(
      limiter.reserve('outage@example.com', '198.51.100.60'),
      503,
      'SERVICE_UNAVAILABLE',
      'Sign-in is temporarily unavailable.',
    );
  } finally {
    outage.disconnect();
  }
});

test('credential writes allow 12 per IP per minute and deny the 13th', async () => {
  const limiter = new CredentialWriteLimiter(redis);
  const ip = '198.51.100.70';

  for (let request = 1; request <= 12; request += 1) {
    await limiter.take(ip);
  }
  await expectHttpError(
    limiter.take(ip),
    429,
    'RATE_LIMIT_EXCEEDED',
    'Too many credential-write attempts.',
  );

  const key = credentialWriteKey(ip);
  assert.equal(await redis.get(key), '13');
  const ttl = await redis.pttl(key);
  assert.ok(ttl > 0 && ttl <= 60_000, `ttl ${ttl}`);

  await limiter.take('198.51.100.71');
  assert.equal(await redis.get(credentialWriteKey('198.51.100.71')), '1');
});

test('the credential-write limiter fails closed during an outage', async () => {
  const outage = createRedisClient('redis://127.0.0.1:1/15');
  outage.removeAllListeners('error');
  outage.on('error', () => undefined);
  try {
    const limiter = new CredentialWriteLimiter(outage, { timeoutMs: 250 });
    await expectHttpError(
      limiter.take('198.51.100.72'),
      503,
      'SERVICE_UNAVAILABLE',
      'Credential changes are temporarily unavailable.',
    );
  } finally {
    outage.disconnect();
  }
});
