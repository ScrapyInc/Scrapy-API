import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { buildApp } from '../../../src/app.ts';
import { hashPassword } from '../../../src/auth/password.ts';
import { digestSessionSecret } from '../../../src/auth/session.ts';
import {
  signInAccountKey,
  signInIpKey,
} from '../../../src/auth/signin-limiter.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';
import {
  createTestAuthConfig,
  createTestConfig,
} from '../../fixtures/config.ts';
import { must, readError, readJson } from '../../helpers/assert.ts';
import { createStubRedis } from '../../helpers/store-stubs.ts';
import { FakeAuthStore } from './fake-store.ts';

const CsrfSchema = z.object({ token: z.string() });
const SignInUserSchema = z.object({
  user: z.object({
    id: z.string(),
    email: z.string(),
    tier: z.string(),
    fullName: z.string().nullable(),
    avatarUrl: z.string().nullable(),
  }),
});

const NOW = new Date('2026-12-09T10:00:00.000Z');
const ORIGIN = 'http://localhost:5173';
const EMAIL = 'dev@example.com';
const PASSWORD = 'correct horse battery';
const KEY_SECRET = 'test-rate-limit-key-32-characters-minimum';
const HASH = await hashPassword(PASSWORD);
const CHANGED_HASH = '$argon2id$v=19$m=19456,t=3,p=1$changed$changed';

function headerText(value: string | string[] | number | undefined): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.join(', ');
  return '';
}

function createFakeRedis(
  mode: 'ok' | 'deny' | 'fail' = 'ok',
  zremFails = false,
) {
  const evalCalls: unknown[][] = [];
  const zremCalls: Array<[string, string]> = [];
  const redis = createStubRedis({
    eval: (...args) => {
      evalCalls.push(args);
      if (mode === 'fail') return Promise.reject(new Error('redis is down'));
      return Promise.resolve(mode === 'deny' ? 0 : 1);
    },
    zrem: (key, id) => {
      zremCalls.push([key, id]);
      if (zremFails) return Promise.reject(new Error('redis is down'));
      return Promise.resolve(1);
    },
  });
  return { redis, evalCalls, zremCalls };
}

type FakeRedis = ReturnType<typeof createFakeRedis>;

interface Harness {
  app: FastifyInstance;
  store: FakeAuthStore;
  redis: FakeRedis;
}

async function harness(
  options: { store?: FakeAuthStore; redis?: FakeRedis } = {},
): Promise<Harness> {
  const store = options.store ?? new FakeAuthStore();
  const redis = options.redis ?? createFakeRedis();
  const app = buildApp({
    config: createTestConfig({
      auth: createTestAuthConfig({ appOrigin: ORIGIN }),
    }),
    logger: createLoggerFactory({
      level: 'error',
      environment: 'test',
      version: 'test',
      transports: [createMemoryTransport()],
    }).create(),
    serviceStore: store.toServiceStore(),
    redis: redis.redis,
    now: () => NOW,
  });
  await app.ready();
  return { app, store, redis };
}

interface Binding {
  cookie: string;
  token: string;
}

async function bootstrap(app: FastifyInstance): Promise<Binding> {
  const response = await app.inject({
    method: 'POST',
    url: '/v1/auth/csrf',
    headers: { origin: ORIGIN },
  });
  assert.equal(response.statusCode, 200);
  const cookie = must(
    headerText(response.headers['set-cookie']).split(';')[0],
    'expected context cookie',
  );
  return { cookie, token: readJson(response, CsrfSchema).token };
}

function signin(
  app: FastifyInstance,
  binding: Binding,
  body: object | string,
  headers: Record<string, string> = {},
) {
  return app.inject({
    method: 'POST',
    url: '/v1/auth/signin',
    headers: {
      origin: ORIGIN,
      cookie: binding.cookie,
      'content-type': 'application/json',
      'x-csrf-token': binding.token,
      ...headers,
    },
    payload: body,
  });
}

function sessionCookieValue(response: {
  headers: Record<string, unknown>;
}): string {
  const raw =
    typeof response.headers['set-cookie'] === 'string'
      ? response.headers['set-cookie']
      : Array.isArray(response.headers['set-cookie'])
        ? response.headers['set-cookie'].join(', ')
        : '';
  const match = /scrapy-session-local=([A-Za-z0-9_-]{43})/.exec(raw);
  assert.ok(match, raw);
  return must(match[1], 'expected session secret');
}

function contextSecret(binding: Binding): string {
  const match = /scrapy-context-local=([A-Za-z0-9_-]{43})/.exec(binding.cookie);
  assert.ok(match, binding.cookie);
  return must(match[1], 'expected context secret');
}

test('sign-in issues a password session, consumes the context, and releases the account slot', async () => {
  const { app, store, redis } = await harness();
  store.addUser({ email: EMAIL, passwordHash: HASH });
  const binding = await bootstrap(app);

  const response = await signin(app, binding, {
    email: EMAIL,
    password: PASSWORD,
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(readJson(response, SignInUserSchema), {
    user: {
      id: 'user-1',
      email: EMAIL,
      tier: 'free',
      fullName: null,
      avatarUrl: null,
    },
  });
  assert.equal(response.headers['cache-control'], 'no-store');
  const cookies = headerText(response.headers['set-cookie']);
  assert.match(cookies, /scrapy-session-local=[A-Za-z0-9_-]{43}/);
  assert.match(cookies, /scrapy-context-local=;/);
  assert.match(cookies, /HttpOnly/);
  assert.match(cookies, /SameSite=Lax/);
  assert.equal(store.sessions.length, 1);
  assert.equal(
    must(store.sessions[0], 'expected session').session.signInMethod,
    'password',
  );
  assert.equal(store.contexts.size, 0);
  assert.equal(store.findUserByEmailCalls, 1);
  assert.equal(store.signinCalls, 1);

  const expectedAccountKey = signInAccountKey(EMAIL, KEY_SECRET);
  assert.equal(redis.evalCalls.length, 1);
  const firstEval = must(redis.evalCalls[0], 'expected eval call');
  assert.equal(firstEval[2], expectedAccountKey);
  assert.equal(firstEval[3], signInIpKey('127.0.0.1'));
  assert.equal(redis.zremCalls.length, 1);
  const firstZrem = must(redis.zremCalls[0], 'expected zrem call');
  assert.equal(firstZrem[0], expectedAccountKey);
  assert.equal(firstZrem[1], firstEval[8]);

  const enrolled = await app.inject({
    method: 'GET',
    url: '/v1/session',
    headers: { cookie: `scrapy-session-local=${sessionCookieValue(response)}` },
  });
  assert.equal(enrolled.statusCode, 200);
  assert.equal(readJson(enrolled, SignInUserSchema).user.email, EMAIL);

  // Replaying the consumed context is an explicit context change.
  const replay = await signin(app, binding, {
    email: EMAIL,
    password: PASSWORD,
  });
  assert.equal(replay.statusCode, 409);
  assert.equal(readError(replay).error.code, 'AUTH_CONTEXT_CHANGED');
  assert.equal(store.findUserByEmailCalls, 1);
  assert.equal(store.signinCalls, 1);

  await app.close();
});

test('unknown, wrong password, and Google-only are identical 401s', async () => {
  const { app, store } = await harness();
  store.addUser({ email: EMAIL, passwordHash: HASH });
  store.addUser({
    email: 'google@example.com',
    passwordHash: null,
    id: 'user-google',
  });

  const cases = [
    { email: 'nobody@example.com', password: PASSWORD },
    { email: EMAIL, password: 'wrong password' },
    { email: 'google@example.com', password: PASSWORD },
  ];

  const bodies: Array<{ code: string; message: string }> = [];
  for (const body of cases) {
    const binding = await bootstrap(app);
    const response = await signin(app, binding, body);
    assert.equal(response.statusCode, 401, body.email);
    assert.equal(response.headers['set-cookie'], undefined);
    bodies.push(readError(response).error);
  }
  assert.deepEqual(bodies[0], bodies[1]);
  assert.deepEqual(bodies[1], bodies[2]);
  const firstBody = must(bodies[0], 'expected first error body');
  assert.equal(firstBody.code, 'UNAUTHORIZED');
  assert.equal(firstBody.message, 'Invalid email or password');
  assert.equal(store.sessions.length, 0);
  assert.equal(store.signinCalls, 0);

  await app.close();
});

test('limiter denial and Redis failure stop before any account lookup', async () => {
  for (const [mode, status, code] of [
    ['deny', 429, 'RATE_LIMIT_EXCEEDED'],
    ['fail', 503, 'SERVICE_UNAVAILABLE'],
  ] as const) {
    const store = new FakeAuthStore();
    store.addUser({ email: EMAIL, passwordHash: HASH });
    const { app, redis } = await harness({
      store,
      redis: createFakeRedis(mode),
    });
    const binding = await bootstrap(app);

    const response = await signin(app, binding, {
      email: EMAIL,
      password: PASSWORD,
    });
    assert.equal(response.statusCode, status);
    assert.equal(readError(response).error.code, code);
    assert.equal(store.findUserByEmailCalls, 0);
    assert.equal(store.signinCalls, 0);
    assert.equal(redis.zremCalls.length, 0);

    await app.close();
  }
});

test('malformed credentials are 400 before the limiter', async () => {
  const { app, store, redis } = await harness();
  const binding = await bootstrap(app);

  for (const body of [
    { email: 'not-an-email', password: PASSWORD },
    { email: EMAIL, password: '' },
    { email: EMAIL, password: 'a'.repeat(129) },
  ]) {
    const response = await signin(app, binding, body);
    assert.equal(response.statusCode, 400);
    assert.equal(readError(response).error.code, 'VALIDATION_ERROR');
  }
  assert.equal(redis.evalCalls.length, 0);
  assert.equal(store.findUserByEmailCalls, 0);

  await app.close();
});

test('an expired context is 403 before the limiter', async () => {
  const { app, store, redis } = await harness();
  store.addUser({ email: EMAIL, passwordHash: HASH });
  const binding = await bootstrap(app);
  store.contexts.set(
    digestSessionSecret(contextSecret(binding)),
    new Date(NOW.getTime() - 1),
  );

  const response = await signin(app, binding, {
    email: EMAIL,
    password: PASSWORD,
  });
  assert.equal(response.statusCode, 403);
  assert.equal(readError(response).error.message, 'Browser context expired');
  assert.equal(redis.evalCalls.length, 0);
  assert.equal(store.findUserByEmailCalls, 0);

  await app.close();
});

test('credentials changed during hashing is 401 and issues no session', async () => {
  const { app, store } = await harness();
  const user = store.addUser({ email: EMAIL, passwordHash: HASH });
  const binding = await bootstrap(app);
  store.onSignin = () => {
    user.passwordHash = CHANGED_HASH;
  };

  const response = await signin(app, binding, {
    email: EMAIL,
    password: PASSWORD,
  });
  assert.equal(response.statusCode, 401);
  assert.equal(
    readError(response).error.message,
    'Credentials changed. Sign in again.',
  );
  assert.equal(response.headers['set-cookie'], undefined);
  assert.equal(store.sessions.length, 0);

  await app.close();
});

test('a failed account-slot release never fails a successful sign-in', async () => {
  const { app, store } = await harness({
    redis: createFakeRedis('ok', true),
  });
  store.addUser({ email: EMAIL, passwordHash: HASH });
  const binding = await bootstrap(app);

  const response = await signin(app, binding, {
    email: EMAIL,
    password: PASSWORD,
  });
  assert.equal(response.statusCode, 200);
  assert.equal(store.sessions.length, 1);

  await app.close();
});

test('X-Forwarded-For is ignored when trustProxy is false', async () => {
  const { app, store, redis } = await harness();
  store.addUser({ email: EMAIL, passwordHash: HASH });
  const binding = await bootstrap(app);

  const response = await signin(
    app,
    binding,
    { email: EMAIL, password: PASSWORD },
    { 'x-forwarded-for': '203.0.113.9' },
  );
  assert.equal(response.statusCode, 200);
  const firstEval = must(redis.evalCalls[0], 'expected eval call');
  assert.equal(firstEval[3], signInIpKey('127.0.0.1'));
  assert.notEqual(firstEval[3], signInIpKey('203.0.113.9'));

  await app.close();
});
