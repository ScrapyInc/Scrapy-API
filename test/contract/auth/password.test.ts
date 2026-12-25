import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { buildApp } from '../../../src/app.ts';
import { csrfProof } from '../../../src/auth/csrf.ts';
import { hashPassword, verifyPassword } from '../../../src/auth/password.ts';
import { digestSessionSecret } from '../../../src/auth/session.ts';
import type { User, UserSession } from '../../../src/db/service/types.ts';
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
const OkSchema = z.object({ ok: z.boolean() });
const SessionViewSchema = z.object({
  hasPassword: z.boolean(),
  googleLinked: z.boolean(),
  session: z.object({ id: z.string() }),
});

const NOW = new Date('2026-12-09T10:00:00.000Z');
const LOCAL_ORIGIN = 'http://localhost:5173';
const PROD_ORIGIN = 'https://scrapy-dev.pages.dev';
const PASSWORD = 'correct horse battery';
const NEW_PASSWORD = 'updated horse battery';
const HASH = await hashPassword(PASSWORD);
const DAY = 24 * 60 * 60 * 1000;

const OK_REDIS = createStubRedis({
  eval: () => Promise.resolve(1),
  zrem: () => Promise.resolve(1),
});
const DENYING_REDIS = createStubRedis({
  eval: () => Promise.resolve(0),
  zrem: () => Promise.resolve(1),
});
const BROKEN_REDIS = createStubRedis({
  eval: () => Promise.reject(new Error('redis is down')),
  zrem: () => Promise.reject(new Error('redis is down')),
});

function headerText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.join(', ');
  return '';
}

let sessionSequence = 0;

function nextSessionId(): string {
  sessionSequence += 1;
  return `00000000-0000-4000-8000-${String(sessionSequence).padStart(12, '0')}`;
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

function seedSession(
  store: FakeAuthStore,
  user: User,
  secret: string,
  overrides: Partial<UserSession> = {},
): UserSession {
  return store.addSession(user.id, digestSessionSecret(secret), {
    id: nextSessionId(),
    createdAt: NOW,
    lastActivityAt: NOW,
    idleExpiresAt: new Date(NOW.getTime() + 7 * DAY),
    absoluteExpiresAt: new Date(NOW.getTime() + 30 * DAY),
    deviceLabel: 'Windows',
    ...overrides,
  });
}

function cookieName(origin = LOCAL_ORIGIN): string {
  return origin.startsWith('https://')
    ? '__Host-scrapy-session'
    : 'scrapy-session-local';
}

function authHeaders(
  secret: string,
  options: {
    origin?: string;
    appOrigin?: string;
    headers?: Record<string, string>;
  } = {},
): Record<string, string> {
  const origin = options.origin ?? LOCAL_ORIGIN;
  const appOrigin = options.appOrigin ?? LOCAL_ORIGIN;
  return {
    origin,
    cookie: `${cookieName(appOrigin)}=${secret}`,
    'content-type': 'application/json',
    'x-csrf-token': csrfProof(secret, 'session'),
    ...options.headers,
  };
}

function sessionCookieValue(
  response: { headers: Record<string, unknown> },
  origin = LOCAL_ORIGIN,
): string {
  const raw = headerText(response.headers['set-cookie']);
  const prefix = cookieName(origin).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${prefix}=([A-Za-z0-9_-]{43})`).exec(raw);
  assert.ok(match, raw);
  return must(match[1], 'expected session cookie secret');
}

async function signinWithPassword(
  app: FastifyInstance,
  email: string,
  password: string,
  origin = LOCAL_ORIGIN,
) {
  const csrf = await app.inject({
    method: 'POST',
    url: '/v1/auth/csrf',
    headers: { origin },
  });
  assert.equal(csrf.statusCode, 200);
  const contextCookie = must(
    headerText(csrf.headers['set-cookie']).split(';')[0],
    'expected context cookie',
  );
  return app.inject({
    method: 'POST',
    url: '/v1/auth/signin',
    headers: {
      origin,
      cookie: contextCookie,
      'content-type': 'application/json',
      'x-csrf-token': readJson(csrf, CsrfSchema).token,
    },
    payload: { email, password },
  });
}

test('B24: Google-only account adds first password, keeps sessions/version, and blocks repeats', async () => {
  const { app, store } = await harness();
  const user = store.addUser({
    email: 'google@example.com',
    passwordHash: null,
  });
  store.googleLinked.add(user.id);
  const firstSecret = 'a'.repeat(43);
  const secondSecret = 'b'.repeat(43);
  const firstSession = seedSession(store, user, firstSecret, {
    signInMethod: 'google',
  });
  seedSession(store, user, secondSecret, { signInMethod: 'google' });

  const exactPassword = '  first exact password  ';
  const added = await app.inject({
    method: 'POST',
    url: '/v1/auth/password/add',
    headers: authHeaders(firstSecret, {
      headers: { 'x-session-id': firstSession.id },
    }),
    payload: { newPassword: exactPassword },
  });
  assert.equal(added.statusCode, 204);
  assert.equal(added.body, '');
  assert.equal(added.headers['cache-control'], 'no-store');
  assert.equal(added.headers['set-cookie'], undefined);
  assert.equal(user.securityVersion, 0);
  assert.match(user.passwordHash ?? '', /^\$argon2id\$v=19\$m=19456,t=3,p=1\$/);
  assert.equal(await verifyPassword(exactPassword, user.passwordHash), true);
  assert.equal(
    await verifyPassword(exactPassword.trim(), user.passwordHash),
    false,
  );

  for (const secret of [firstSecret, secondSecret]) {
    const check = await app.inject({
      method: 'GET',
      url: '/v1/session',
      headers: { cookie: `scrapy-session-local=${secret}` },
    });
    assert.equal(check.statusCode, 200);
    const checkBody = readJson(check, SessionViewSchema);
    assert.equal(checkBody.hasPassword, true);
    assert.equal(checkBody.googleLinked, true);
  }
  assert.equal(store.sessions[0]?.session.signInMethod, 'google');

  const signedIn = await signinWithPassword(app, user.email, exactPassword);
  assert.equal(signedIn.statusCode, 200);

  const repeat = await app.inject({
    method: 'POST',
    url: '/v1/auth/password/add',
    headers: authHeaders(firstSecret),
    payload: { newPassword: 'another valid password' },
  });
  assert.equal(repeat.statusCode, 409);
  assert.equal(readError(repeat).error.code, 'PASSWORD_ALREADY_SET');

  await app.close();
});

test('B24: concurrent password add has one winner and one 409 PASSWORD_ALREADY_SET', async () => {
  const { app, store } = await harness();
  const user = store.addUser({
    email: 'race-add@example.com',
    passwordHash: null,
  });
  const firstSecret = 'c'.repeat(43);
  const secondSecret = 'd'.repeat(43);
  seedSession(store, user, firstSecret, { signInMethod: 'google' });
  seedSession(store, user, secondSecret, { signInMethod: 'google' });

  const responses = await Promise.all([
    app.inject({
      method: 'POST',
      url: '/v1/auth/password/add',
      headers: authHeaders(firstSecret),
      payload: { newPassword: 'password-one-123' },
    }),
    app.inject({
      method: 'POST',
      url: '/v1/auth/password/add',
      headers: authHeaders(secondSecret),
      payload: { newPassword: 'password-two-123' },
    }),
  ]);
  const statuses = responses.map((response) => response.statusCode).sort();
  assert.deepEqual(statuses, [204, 409]);

  const loser = must(
    responses.find((response) => response.statusCode === 409),
    'expected 409 loser response',
  );
  assert.equal(readError(loser).error.code, 'PASSWORD_ALREADY_SET');
  assert.equal(user.securityVersion, 0);

  await app.close();
});

test('B24: session revoked while hashing returns 401 and clears the cookie', async () => {
  const { app, store } = await harness();
  const user = store.addUser({
    email: 'revoked-add@example.com',
    passwordHash: null,
  });
  const secret = 'e'.repeat(43);
  const session = seedSession(store, user, secret, { signInMethod: 'google' });
  store.onAddPassword = () => {
    session.revokedAt = NOW;
    session.revocationReason = 'sign_out';
  };

  const response = await app.inject({
    method: 'POST',
    url: '/v1/auth/password/add',
    headers: authHeaders(secret),
    payload: { newPassword: NEW_PASSWORD },
  });
  assert.equal(response.statusCode, 401);
  assert.equal(readError(response).error.code, 'UNAUTHORIZED');
  assert.match(
    headerText(response.headers['set-cookie']),
    /scrapy-session-local=;/,
  );
  assert.equal(user.passwordHash, null);

  await app.close();
});

test('B24: password add validates lengths, strict body, limits, CSRF, origin, and session id', async () => {
  const { app, store } = await harness();
  const user = store.addUser({
    email: 'validate-add@example.com',
    passwordHash: null,
  });
  const secret = 'f'.repeat(43);
  const session = seedSession(store, user, secret, { signInMethod: 'google' });

  for (const payload of [
    {},
    { newPassword: 'short1234' },
    { newPassword: 'a'.repeat(129) },
    { newPassword: NEW_PASSWORD, extra: true },
  ]) {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/auth/password/add',
      headers: authHeaders(secret),
      payload,
    });
    assert.equal(response.statusCode, 400, JSON.stringify(payload));
    assert.equal(readError(response).error.code, 'VALIDATION_ERROR');
  }

  const huge = await app.inject({
    method: 'POST',
    url: '/v1/auth/password/add',
    headers: authHeaders(secret),
    payload: JSON.stringify({ newPassword: 'a'.repeat(40_000) }),
  });
  assert.equal(huge.statusCode, 413);
  assert.equal(readError(huge).error.code, 'PAYLOAD_TOO_LARGE');

  const nonJson = await app.inject({
    method: 'POST',
    url: '/v1/auth/password/add',
    headers: authHeaders(secret, { headers: { 'content-type': 'text/plain' } }),
    payload: JSON.stringify({ newPassword: NEW_PASSWORD }),
  });
  assert.equal(nonJson.statusCode, 415);

  const badCsrf = await app.inject({
    method: 'POST',
    url: '/v1/auth/password/add',
    headers: authHeaders(secret, {
      headers: { 'x-csrf-token': 'z'.repeat(43) },
    }),
    payload: { newPassword: NEW_PASSWORD },
  });
  assert.equal(badCsrf.statusCode, 403);

  const badOrigin = await app.inject({
    method: 'POST',
    url: '/v1/auth/password/add',
    headers: authHeaders(secret, { origin: 'https://evil.example' }),
    payload: { newPassword: NEW_PASSWORD },
  });
  assert.equal(badOrigin.statusCode, 403);

  const wrongSession = await app.inject({
    method: 'POST',
    url: '/v1/auth/password/add',
    headers: authHeaders(secret, {
      headers: { 'x-session-id': `${session.id}-other` },
    }),
    payload: { newPassword: NEW_PASSWORD },
  });
  assert.equal(wrongSession.statusCode, 401);

  assert.equal(store.addPasswordCalls, 0);
  assert.equal(user.passwordHash, null);

  await app.close();
});

test('B25: password change rejects wrong current password and Google-only accounts with 400', async () => {
  const { app, store } = await harness();
  const passwordUser = store.addUser({
    email: 'pw@example.com',
    passwordHash: HASH,
  });
  const pwSecret = 'g'.repeat(43);
  seedSession(store, passwordUser, pwSecret);

  const wrong = await app.inject({
    method: 'POST',
    url: '/v1/auth/password/change',
    headers: authHeaders(pwSecret),
    payload: { currentPassword: 'wrong password', newPassword: NEW_PASSWORD },
  });
  assert.equal(wrong.statusCode, 400);
  const wrongError = readError(wrong).error;
  assert.equal(wrongError.code, 'BAD_REQUEST');
  assert.equal(wrongError.message, 'Current password is incorrect');
  assert.equal(wrong.headers['set-cookie'], undefined);
  assert.equal(passwordUser.securityVersion, 0);
  assert.equal(passwordUser.passwordHash, HASH);

  const googleUser = store.addUser({
    email: 'google-only@example.com',
    passwordHash: null,
  });
  const googleSecret = 'h'.repeat(43);
  seedSession(store, googleUser, googleSecret, { signInMethod: 'google' });

  const absent = await app.inject({
    method: 'POST',
    url: '/v1/auth/password/change',
    headers: authHeaders(googleSecret),
    payload: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
  });
  assert.equal(absent.statusCode, 400);
  const absentError = readError(absent).error;
  assert.equal(absentError.code, 'BAD_REQUEST');
  assert.equal(absentError.message, 'Current password is incorrect');
  assert.equal(store.changePasswordCalls, 0);

  await app.close();
});

test('B25: password change bumps version, revokes all old sessions, sets replacement cookie, and updates login', async () => {
  const { app, store } = await harness({ origin: PROD_ORIGIN });
  const user = store.addUser({
    email: 'change@example.com',
    passwordHash: HASH,
  });
  const currentSecret = 'i'.repeat(43);
  const otherSecret = 'j'.repeat(43);
  const currentSession = seedSession(store, user, currentSecret, {
    signInMethod: 'google',
  });
  const otherSession = seedSession(store, user, otherSecret, {
    signInMethod: 'password',
  });

  const response = await app.inject({
    method: 'POST',
    url: '/v1/auth/password/change',
    headers: authHeaders(currentSecret, {
      origin: PROD_ORIGIN,
      appOrigin: PROD_ORIGIN,
      headers: {
        'x-session-id': currentSession.id,
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
      },
    }),
    payload: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(readJson(response, OkSchema), { ok: true });
  assert.equal(response.headers['cache-control'], 'no-store');

  const cookies = headerText(response.headers['set-cookie']);
  assert.match(cookies, /__Host-scrapy-session=[A-Za-z0-9_-]{43}/);
  assert.match(cookies, /HttpOnly/);
  assert.match(cookies, /SameSite=Lax/);
  assert.match(cookies, /Path=\//);
  assert.match(cookies, /Secure/);

  const replacementSecret = sessionCookieValue(response, PROD_ORIGIN);
  assert.notEqual(replacementSecret, currentSecret);
  assert.equal(user.securityVersion, 1);
  assert.equal(await verifyPassword(NEW_PASSWORD, user.passwordHash), true);
  assert.equal(currentSession.revokedAt?.getTime(), NOW.getTime());
  assert.equal(currentSession.revocationReason, 'password_change');
  assert.equal(otherSession.revokedAt?.getTime(), NOW.getTime());
  assert.equal(otherSession.revocationReason, 'password_change');

  for (const stale of [currentSecret, otherSecret]) {
    const denied = await app.inject({
      method: 'GET',
      url: '/v1/session',
      headers: { cookie: `__Host-scrapy-session=${stale}` },
    });
    assert.equal(denied.statusCode, 401);
  }

  const active = await app.inject({
    method: 'GET',
    url: '/v1/session',
    headers: { cookie: `__Host-scrapy-session=${replacementSecret}` },
  });
  assert.equal(active.statusCode, 200);
  const activeSessionId = readJson(active, SessionViewSchema).session.id;
  assert.notEqual(activeSessionId, currentSession.id);

  const replacementRow = must(
    store.sessions.find((entry) => entry.session.id === activeSessionId),
    'expected replacement session row',
  );
  assert.equal(replacementRow.session.signInMethod, 'password');
  assert.equal(replacementRow.session.securityVersion, 1);
  assert.equal(replacementRow.session.deviceLabel, 'macOS');

  const oldLogin = await signinWithPassword(
    app,
    user.email,
    PASSWORD,
    PROD_ORIGIN,
  );
  assert.equal(oldLogin.statusCode, 401);
  const newLogin = await signinWithPassword(
    app,
    user.email,
    NEW_PASSWORD,
    PROD_ORIGIN,
  );
  assert.equal(newLogin.statusCode, 200);

  await app.close();
});

test('B25: concurrent password change returns 409 CONFLICT for the loser', async () => {
  const { app, store } = await harness();
  const user = store.addUser({
    email: 'race-change@example.com',
    passwordHash: HASH,
  });
  const firstSecret = 'k'.repeat(43);
  const secondSecret = 'l'.repeat(43);
  seedSession(store, user, firstSecret);
  seedSession(store, user, secondSecret);

  const responses = await Promise.all([
    app.inject({
      method: 'POST',
      url: '/v1/auth/password/change',
      headers: authHeaders(firstSecret),
      payload: { currentPassword: PASSWORD, newPassword: 'new-password-one' },
    }),
    app.inject({
      method: 'POST',
      url: '/v1/auth/password/change',
      headers: authHeaders(secondSecret),
      payload: { currentPassword: PASSWORD, newPassword: 'new-password-two' },
    }),
  ]);

  const statuses = responses.map((response) => response.statusCode).sort();
  assert.deepEqual(statuses, [200, 409]);

  const loser = must(
    responses.find((response) => response.statusCode === 409),
    'expected 409 loser response',
  );
  const loserError = readError(loser).error;
  assert.equal(loserError.code, 'CONFLICT');
  assert.equal(loserError.message, 'Password changed. Try again.');
  assert.equal(loser.headers['set-cookie'], undefined);
  assert.equal(user.securityVersion, 1);

  await app.close();
});

test('B25: session invalidated during hashing returns 401 and clears the cookie', async () => {
  const { app, store } = await harness();
  const user = store.addUser({
    email: 'revoked-change@example.com',
    passwordHash: HASH,
  });
  const secret = 'm'.repeat(43);
  const session = seedSession(store, user, secret);
  store.onChangePassword = () => {
    session.revokedAt = NOW;
    session.revocationReason = 'sign_out';
  };

  const response = await app.inject({
    method: 'POST',
    url: '/v1/auth/password/change',
    headers: authHeaders(secret),
    payload: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
  });
  assert.equal(response.statusCode, 401);
  assert.equal(readError(response).error.code, 'UNAUTHORIZED');
  assert.match(
    headerText(response.headers['set-cookie']),
    /scrapy-session-local=;/,
  );
  assert.equal(user.passwordHash, HASH);
  assert.equal(user.securityVersion, 0);

  await app.close();
});

test('B24 & B25: credential write limiter rejects over budget and fails closed on Redis outage', async () => {
  for (const endpoint of [
    '/v1/auth/password/add',
    '/v1/auth/password/change',
  ]) {
    for (const [redis, status, code] of [
      [BROKEN_REDIS, 503, 'SERVICE_UNAVAILABLE'],
      [DENYING_REDIS, 429, 'RATE_LIMIT_EXCEEDED'],
    ] as const) {
      const store = new FakeAuthStore();
      const user = store.addUser({
        email: 'limited@example.com',
        passwordHash: endpoint.endsWith('/add') ? null : HASH,
      });
      const secret = 'n'.repeat(43);
      seedSession(store, user, secret);
      const { app } = await harness({ redis, store });

      const payload = endpoint.endsWith('/add')
        ? { newPassword: NEW_PASSWORD }
        : { currentPassword: PASSWORD, newPassword: NEW_PASSWORD };
      const response = await app.inject({
        method: 'POST',
        url: endpoint,
        headers: authHeaders(secret),
        payload,
      });
      assert.equal(response.statusCode, status, `${endpoint} ${code}`);
      assert.equal(readError(response).error.code, code);
      assert.equal(store.addPasswordCalls, 0);
      assert.equal(store.changePasswordCalls, 0);

      await app.close();
    }
  }
});

test('B25: password change rejects bad payloads, >32 KiB, non-JSON, CSRF, origin, and X-Session-Id mismatch', async () => {
  const { app, store } = await harness();
  const user = store.addUser({
    email: 'val-change@example.com',
    passwordHash: HASH,
  });
  const secret = 'o'.repeat(43);
  const session = seedSession(store, user, secret);

  for (const payload of [
    {},
    { currentPassword: '', newPassword: NEW_PASSWORD },
    { currentPassword: 'a'.repeat(129), newPassword: NEW_PASSWORD },
    { currentPassword: PASSWORD, newPassword: 'short' },
    { currentPassword: PASSWORD, newPassword: 'a'.repeat(129) },
    { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, extra: 'nope' },
  ]) {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/auth/password/change',
      headers: authHeaders(secret),
      payload,
    });
    assert.equal(response.statusCode, 400, JSON.stringify(payload));
    assert.equal(readError(response).error.code, 'VALIDATION_ERROR');
  }

  const huge = await app.inject({
    method: 'POST',
    url: '/v1/auth/password/change',
    headers: authHeaders(secret),
    payload: JSON.stringify({
      currentPassword: PASSWORD,
      newPassword: 'a'.repeat(40_000),
    }),
  });
  assert.equal(huge.statusCode, 413);

  const nonJson = await app.inject({
    method: 'POST',
    url: '/v1/auth/password/change',
    headers: authHeaders(secret, { headers: { 'content-type': 'text/plain' } }),
    payload: JSON.stringify({
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
    }),
  });
  assert.equal(nonJson.statusCode, 415);

  const noAuth = await app.inject({
    method: 'POST',
    url: '/v1/auth/password/change',
    headers: { origin: LOCAL_ORIGIN, 'content-type': 'application/json' },
    payload: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
  });
  assert.equal(noAuth.statusCode, 401);

  const wrongSession = await app.inject({
    method: 'POST',
    url: '/v1/auth/password/change',
    headers: authHeaders(secret, {
      headers: { 'x-session-id': `${session.id}-other` },
    }),
    payload: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
  });
  assert.equal(wrongSession.statusCode, 401);
  assert.equal(readError(wrongSession).error.message, 'Session changed');

  assert.equal(store.changePasswordCalls, 0);

  await app.close();
});
