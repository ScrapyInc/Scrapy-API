import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { buildApp } from '../../../src/app.ts';
import { verifyPassword } from '../../../src/auth/password.ts';
import { digestSessionSecret } from '../../../src/auth/session.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';
import {
  createTestAuthConfig,
  createTestConfig,
} from '../../fixtures/config.ts';
import { must, readError, readJson } from '../../helpers/assert.ts';
import {
  createStubRedis,
  type TestAppRedis,
} from '../../helpers/store-stubs.ts';
import { FakeAuthStore } from './fake-store.ts';

const CsrfSchema = z.object({ token: z.string() });
const SignUpUserSchema = z.object({
  user: z.object({
    id: z.string(),
    email: z.string(),
    tier: z.string(),
    fullName: z.string().nullable(),
    avatarUrl: z.string().nullable(),
  }),
});

const NOW = new Date('2026-12-09T10:00:00.000Z');
const LOCAL_ORIGIN = 'http://localhost:5173';
const PROD_ORIGIN = 'https://scrapy-dev.pages.dev';
const PASSWORD = 'correct horse battery';

const OK_REDIS = createStubRedis({ eval: () => Promise.resolve(1) });
const DENYING_REDIS = createStubRedis({ eval: () => Promise.resolve(0) });
const BROKEN_REDIS = createStubRedis({
  eval: () => Promise.reject(new Error('redis is down')),
});

function headerText(value: string | string[] | number | undefined): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.join(', ');
  return '';
}

interface Harness {
  app: FastifyInstance;
  store: FakeAuthStore;
}

async function harness(
  options: {
    origin?: string;
    redis?: TestAppRedis;
    store?: FakeAuthStore;
  } = {},
): Promise<Harness> {
  const origin = options.origin ?? LOCAL_ORIGIN;
  const store = options.store ?? new FakeAuthStore();
  const app = buildApp({
    config: createTestConfig({
      auth: createTestAuthConfig({ appOrigin: origin }),
    }),
    logger: createLoggerFactory({
      level: 'error',
      environment: 'test',
      version: 'test',
      transports: [createMemoryTransport()],
    }).create(),
    serviceStore: store.toServiceStore(),
    redis: options.redis ?? OK_REDIS,
    now: () => NOW,
  });
  await app.ready();
  return { app, store };
}

interface Binding {
  cookie: string;
  token: string;
}

async function bootstrap(
  app: FastifyInstance,
  origin = LOCAL_ORIGIN,
): Promise<Binding> {
  const response = await app.inject({
    method: 'POST',
    url: '/v1/auth/csrf',
    headers: { origin },
  });
  assert.equal(response.statusCode, 200);
  const cookie = must(
    headerText(response.headers['set-cookie']).split(';')[0],
    'expected context cookie',
  );
  return { cookie, token: readJson(response, CsrfSchema).token };
}

function signup(
  app: FastifyInstance,
  binding: Binding,
  body: object | string,
  options: { origin?: string; headers?: Record<string, string> } = {},
) {
  return app.inject({
    method: 'POST',
    url: '/v1/auth/signup',
    headers: {
      origin: options.origin ?? LOCAL_ORIGIN,
      cookie: binding.cookie,
      'content-type': 'application/json',
      'x-csrf-token': binding.token,
      ...options.headers,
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
  const match =
    /(?:__Host-)?scrapy-session(?:-local)?=([A-Za-z0-9_-]{43})/.exec(raw);
  assert.ok(match, raw);
  return must(match[1], 'expected session cookie secret');
}

test('signup normalizes email, hashes Argon2id, and issues a password session', async () => {
  const { app, store } = await harness({ origin: PROD_ORIGIN });
  const binding = await bootstrap(app, PROD_ORIGIN);

  const response = await signup(
    app,
    binding,
    {
      email: '  User@Example.COM  ',
      password: PASSWORD,
      fullName: '  Ada Lovelace  ',
    },
    { origin: PROD_ORIGIN },
  );

  assert.equal(response.statusCode, 201);
  assert.deepEqual(readJson(response, SignUpUserSchema), {
    user: {
      id: 'user-1',
      email: 'user@example.com',
      tier: 'free',
      fullName: 'Ada Lovelace',
      avatarUrl: null,
    },
  });
  assert.equal(store.users.length, 1);
  const createdUser = must(store.users[0], 'expected created user');
  assert.equal(createdUser.email, 'user@example.com');
  assert.match(
    createdUser.passwordHash ?? '',
    /^\$argon2id\$v=19\$m=19456,t=3,p=1\$/,
  );
  assert.equal(await verifyPassword(PASSWORD, createdUser.passwordHash), true);
  assert.equal(
    await verifyPassword(`${PASSWORD}!`, createdUser.passwordHash),
    false,
  );
  assert.equal(store.sessions.length, 1);
  const firstSession = must(store.sessions[0], 'expected session');
  assert.equal(firstSession.session.signInMethod, 'password');
  assert.equal(store.contexts.size, 0);

  const cookies = headerText(response.headers['set-cookie']);
  assert.match(cookies, /__Host-scrapy-session=[A-Za-z0-9_-]{43}/);
  assert.match(cookies, /__Host-scrapy-context=;/);
  assert.match(cookies, /HttpOnly/);
  assert.match(cookies, /SameSite=Lax/);
  assert.match(cookies, /Path=\//);
  assert.match(cookies, /Secure/);
  assert.equal(response.headers['cache-control'], 'no-store');

  const enrolled = await app.inject({
    method: 'GET',
    url: '/v1/session',
    headers: {
      cookie: `__Host-scrapy-session=${sessionCookieValue(response)}`,
    },
  });
  assert.equal(enrolled.statusCode, 200);
  const enrolledEmail = readJson(enrolled, SignUpUserSchema).user.email;
  assert.equal(enrolledEmail, 'user@example.com');

  await app.close();
});

test('a duplicate email is 409 CONFLICT and creates no second session', async () => {
  const { app, store } = await harness();

  const first = await bootstrap(app);
  const created = await signup(app, first, {
    email: 'taken@example.com',
    password: PASSWORD,
  });
  assert.equal(created.statusCode, 201);

  const second = await bootstrap(app);
  const duplicate = await signup(app, second, {
    email: 'TAKEN@example.com',
    password: PASSWORD,
  });
  assert.equal(duplicate.statusCode, 409);
  assert.equal(readError(duplicate).error.code, 'CONFLICT');
  const duplicateMessage = readError(duplicate).error.message;
  assert.equal(duplicateMessage, 'Email is already registered');
  assert.equal(duplicate.headers['set-cookie'], undefined);
  assert.equal(store.users.length, 1);
  assert.equal(store.sessions.length, 1);
  // The loser's browser context is left untouched.
  assert.equal(store.contexts.size, 1);

  await app.close();
});

test('signup validation rejects bad fields before the store is touched', async () => {
  const { app, store } = await harness();
  const binding = await bootstrap(app);

  const invalidBodies: Array<{ [key: string]: unknown }> = [
    { email: 'not-an-email', password: PASSWORD },
    { email: 'dev@example.com', password: 'short1234' },
    { email: 'dev@example.com', password: 'a'.repeat(129) },
    { email: 'dev@example.com', password: PASSWORD, fullName: '<script>' },
    { email: 'dev@example.com', password: PASSWORD, fullName: ' '.repeat(3) },
    { email: 'dev@example.com', password: PASSWORD, fullName: 'a'.repeat(121) },
  ];
  for (const body of invalidBodies) {
    const response = await signup(app, binding, body);
    assert.equal(response.statusCode, 400, JSON.stringify(body));
    const parsedError = readError(response);
    assert.equal(parsedError.error.code, 'VALIDATION_ERROR');
    assert.ok(Array.isArray(parsedError.error.details));
  }

  const plainText = await app.inject({
    method: 'POST',
    url: '/v1/auth/signup',
    headers: {
      origin: LOCAL_ORIGIN,
      cookie: binding.cookie,
      'content-type': 'text/plain',
      'x-csrf-token': binding.token,
    },
    payload: JSON.stringify({ email: 'dev@example.com', password: PASSWORD }),
  });
  assert.equal(plainText.statusCode, 415);
  assert.equal(readError(plainText).error.code, 'UNSUPPORTED_MEDIA_TYPE');

  const latin1 = await app.inject({
    method: 'POST',
    url: '/v1/auth/signup',
    headers: {
      origin: LOCAL_ORIGIN,
      cookie: binding.cookie,
      'content-type': 'application/json; charset=iso-8859-1',
      'x-csrf-token': binding.token,
    },
    payload: JSON.stringify({ email: 'dev@example.com', password: PASSWORD }),
  });
  assert.equal(latin1.statusCode, 415);
  assert.equal(readError(latin1).error.code, 'UNSUPPORTED_MEDIA_TYPE');

  const compressed = await app.inject({
    method: 'POST',
    url: '/v1/auth/signup',
    headers: {
      origin: LOCAL_ORIGIN,
      cookie: binding.cookie,
      'content-type': 'application/json',
      'content-encoding': 'gzip',
      'x-csrf-token': binding.token,
    },
    payload: JSON.stringify({ email: 'dev@example.com', password: PASSWORD }),
  });
  assert.equal(compressed.statusCode, 415);
  assert.equal(readError(compressed).error.code, 'UNSUPPORTED_MEDIA_TYPE');

  const huge = await app.inject({
    method: 'POST',
    url: '/v1/auth/signup',
    headers: {
      origin: LOCAL_ORIGIN,
      cookie: binding.cookie,
      'content-type': 'application/json',
      'x-csrf-token': binding.token,
    },
    payload: JSON.stringify({
      email: 'dev@example.com',
      password: 'a'.repeat(40_000),
    }),
  });
  assert.equal(huge.statusCode, 413);
  assert.equal(readError(huge).error.code, 'PAYLOAD_TOO_LARGE');

  assert.equal(store.signupCalls, 0);

  for (const [index, password] of ['a'.repeat(10), 'b'.repeat(128)].entries()) {
    const fresh = await bootstrap(app);
    const accepted = await signup(app, fresh, {
      email: `dev-${index}@example.com`,
      password,
    });
    assert.equal(
      accepted.statusCode,
      201,
      `password length ${password.length}`,
    );
  }

  await app.close();
});

test('a missing, forged, or expired browser context is rejected before hashing', async () => {
  const { app, store } = await harness();
  const binding = await bootstrap(app);

  const noContext = await app.inject({
    method: 'POST',
    url: '/v1/auth/signup',
    headers: {
      origin: LOCAL_ORIGIN,
      'content-type': 'application/json',
      'x-csrf-token': binding.token,
    },
    payload: { email: 'dev@example.com', password: PASSWORD },
  });
  assert.equal(noContext.statusCode, 403);
  assert.equal(readError(noContext).error.message, 'Browser context expired');

  const wrongProof = await signup(
    app,
    { ...binding, token: 'z'.repeat(43) },
    {
      email: 'dev@example.com',
      password: PASSWORD,
    },
  );
  assert.equal(wrongProof.statusCode, 403);
  assert.equal(readError(wrongProof).error.message, 'Invalid CSRF proof');

  const foreignOrigin = await signup(
    app,
    binding,
    { email: 'dev@example.com', password: PASSWORD },
    { origin: 'https://evil.example' },
  );
  assert.equal(foreignOrigin.statusCode, 403);
  assert.equal(readError(foreignOrigin).error.message, 'Origin not allowed');

  const secret = /scrapy-context-local=([A-Za-z0-9_-]{43})/.exec(
    binding.cookie,
  )?.[1];
  assert.ok(secret);
  store.contexts.set(digestSessionSecret(secret), new Date(NOW.getTime() - 1));
  const expired = await signup(app, binding, {
    email: 'dev@example.com',
    password: PASSWORD,
  });
  assert.equal(expired.statusCode, 403);
  assert.equal(readError(expired).error.message, 'Browser context expired');

  assert.equal(store.signupCalls, 0);

  await app.close();
});

test('replaying a consumed context is 409 AUTH_CONTEXT_CHANGED', async () => {
  const { app, store } = await harness();
  const binding = await bootstrap(app);

  const created = await signup(app, binding, {
    email: 'replay@example.com',
    password: PASSWORD,
  });
  assert.equal(created.statusCode, 201);

  const replay = await signup(app, binding, {
    email: 'replay-again@example.com',
    password: PASSWORD,
  });
  assert.equal(replay.statusCode, 409);
  assert.equal(readError(replay).error.code, 'AUTH_CONTEXT_CHANGED');
  assert.equal(store.users.length, 1);
  assert.equal(store.sessions.length, 1);

  await app.close();
});

test('credential writes fail closed when Redis is unavailable or over budget', async () => {
  for (const [redis, status, code] of [
    [BROKEN_REDIS, 503, 'SERVICE_UNAVAILABLE'],
    [DENYING_REDIS, 429, 'RATE_LIMIT_EXCEEDED'],
  ] as const) {
    const { app, store } = await harness({ redis });
    const binding = await bootstrap(app);
    const response = await signup(app, binding, {
      email: 'dev@example.com',
      password: PASSWORD,
    });
    assert.equal(response.statusCode, status);
    assert.equal(readError(response).error.code, code);
    assert.equal(store.signupCalls, 0);
    assert.equal(store.users.length, 0);
    await app.close();
  }
});

test('two concurrent signups with one context have one winner', async () => {
  const { app, store } = await harness();
  const binding = await bootstrap(app);

  const body = { email: 'race@example.com', password: PASSWORD };
  const responses = await Promise.all([
    signup(app, binding, body),
    signup(app, binding, body),
  ]);
  const statuses = responses.map((response) => response.statusCode).sort();
  assert.deepEqual(statuses, [201, 409]);
  assert.equal(store.users.length, 1);
  assert.equal(store.sessions.length, 1);
  assert.equal(store.contexts.size, 0);

  const loser = responses.find((response) => response.statusCode === 409);
  assert.ok(loser);
  assert.ok(
    ['CONFLICT', 'AUTH_CONTEXT_CHANGED'].includes(readError(loser).error.code),
  );

  await app.close();
});

test('signup while authenticated uses the session proof and keeps the old session', async () => {
  const { app, store } = await harness();

  const first = await bootstrap(app);
  const created = await signup(app, first, {
    email: 'first@example.com',
    password: PASSWORD,
  });
  assert.equal(created.statusCode, 201);
  const sessionCookie = `scrapy-session-local=${sessionCookieValue(created)}`;

  const proofResponse = await app.inject({
    method: 'POST',
    url: '/v1/auth/csrf',
    headers: { origin: LOCAL_ORIGIN, cookie: sessionCookie },
  });
  assert.equal(proofResponse.statusCode, 200);

  const second = await signup(
    app,
    { cookie: sessionCookie, token: readJson(proofResponse, CsrfSchema).token },
    { email: 'second@example.com', password: PASSWORD },
  );
  assert.equal(second.statusCode, 201);
  const secondEmail = readJson(second, SignUpUserSchema).user.email;
  assert.equal(secondEmail, 'second@example.com');
  assert.equal(store.users.length, 2);
  assert.equal(store.sessions.length, 2);

  const oldSession = await app.inject({
    method: 'GET',
    url: '/v1/session',
    headers: { cookie: sessionCookie },
  });
  assert.equal(oldSession.statusCode, 200);
  const oldEmail = readJson(oldSession, SignUpUserSchema).user.email;
  assert.equal(oldEmail, 'first@example.com');

  await app.close();
});
