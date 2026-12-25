import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { buildApp } from '../../../src/app.ts';
import { csrfProof } from '../../../src/auth/csrf.ts';
import { hashPassword } from '../../../src/auth/password.ts';
import { digestSessionSecret } from '../../../src/auth/session.ts';
import type { User, UserSession } from '../../../src/db/service/types.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';
import {
  createTestAuthConfig,
  createTestConfig,
} from '../../fixtures/config.ts';
import {
  must,
  readError,
  readJson,
  readJsonObject,
} from '../../helpers/assert.ts';
import { createStubRedis } from '../../helpers/store-stubs.ts';
import { FakeAuthStore } from './fake-store.ts';

const CsrfSchema = z.object({ token: z.string() });
const RenewSchema = z.object({
  id: z.string(),
  lastActivityAt: z.string(),
  idleExpiresAt: z.string(),
  absoluteExpiresAt: z.string(),
  nextRenewalAt: z.string(),
  extended: z.boolean(),
});
const ActiveSessionSchema = z.object({
  session: z.object({ id: z.string() }),
});

const NOW = new Date('2026-12-09T10:00:00.000Z');
const ORIGIN = 'http://localhost:5173';
const PASSWORD = 'correct horse battery';
const HASH = await hashPassword(PASSWORD);
const MINUTE = 60_000;
const DAY = 24 * 60 * 60 * 1000;

const OK_REDIS = createStubRedis({
  eval: () => Promise.resolve(1),
  zrem: () => Promise.resolve(1),
});

function headerText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.join(', ');
  return '';
}

function readRevokedAt(session: UserSession): Date | null {
  return session.revokedAt;
}

let sessionSequence = 0;

function sessionId(): string {
  sessionSequence += 1;
  return `00000000-0000-4000-8000-${String(sessionSequence).padStart(12, '0')}`;
}

interface Harness {
  app: FastifyInstance;
  store: FakeAuthStore;
  clock: { now: Date };
}

async function harness(): Promise<Harness> {
  const clock = { now: NOW };
  const store = new FakeAuthStore();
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
    redis: OK_REDIS,
    now: () => clock.now,
  });
  await app.ready();
  return { app, store, clock };
}

function seedSession(
  store: FakeAuthStore,
  user: User,
  secret: string,
  overrides: Partial<UserSession> = {},
): UserSession {
  return store.addSession(user.id, digestSessionSecret(secret), {
    id: sessionId(),
    createdAt: NOW,
    lastActivityAt: NOW,
    idleExpiresAt: new Date(NOW.getTime() + 7 * DAY),
    absoluteExpiresAt: new Date(NOW.getTime() + 30 * DAY),
    deviceLabel: 'Windows',
    ...overrides,
  });
}

function authHeaders(
  secret: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    origin: ORIGIN,
    cookie: `scrapy-session-local=${secret}`,
    'x-csrf-token': csrfProof(secret, 'session'),
    ...extra,
  };
}

function cookieHeaders(secret: string): Record<string, string> {
  return { cookie: `scrapy-session-local=${secret}` };
}

function clearedCookie(response: {
  headers: Record<string, unknown>;
}): boolean {
  return /scrapy-session-local=;/.test(
    headerText(response.headers['set-cookie']),
  );
}

test('renewal is throttled to five minutes and never exceeds the absolute deadline', async () => {
  const { app, store, clock } = await harness();
  const user = store.addUser({
    email: 'renew@example.com',
    passwordHash: HASH,
  });
  const secret = 'a'.repeat(43);
  const session = seedSession(store, user, secret);

  const paused = await app.inject({
    method: 'POST',
    url: '/v1/auth/session/renew',
    headers: authHeaders(secret),
  });
  assert.equal(paused.statusCode, 200);
  assert.deepEqual(readJson(paused, RenewSchema), {
    id: session.id,
    lastActivityAt: NOW.toISOString(),
    idleExpiresAt: new Date(NOW.getTime() + 7 * DAY).toISOString(),
    absoluteExpiresAt: new Date(NOW.getTime() + 30 * DAY).toISOString(),
    nextRenewalAt: new Date(NOW.getTime() + 5 * MINUTE).toISOString(),
    extended: false,
  });
  assert.equal(paused.headers['set-cookie'], undefined);
  assert.equal(
    store.sessions[0]?.session.lastActivityAt.getTime(),
    NOW.getTime(),
  );

  clock.now = new Date(NOW.getTime() + 5 * MINUTE);
  const extended = await app.inject({
    method: 'POST',
    url: '/v1/auth/session/renew',
    headers: authHeaders(secret),
  });
  assert.equal(extended.statusCode, 200);
  const body = readJson(extended, RenewSchema);
  assert.equal(body.extended, true);
  assert.equal(body.lastActivityAt, clock.now.toISOString());
  assert.equal(
    body.idleExpiresAt,
    new Date(clock.now.getTime() + 7 * DAY).toISOString(),
  );
  assert.equal(
    body.nextRenewalAt,
    new Date(clock.now.getTime() + 5 * MINUTE).toISOString(),
  );
  const cookies = headerText(extended.headers['set-cookie']);
  assert.match(cookies, new RegExp(`scrapy-session-local=${secret}`));
  const expires = /Expires=([^;]+)/.exec(cookies)?.[1];
  assert.ok(expires);
  assert.equal(
    new Date(expires).getTime(),
    new Date(body.idleExpiresAt).getTime(),
  );

  // The throttle restarts from the renewed activity time.
  clock.now = new Date(clock.now.getTime() + 4 * MINUTE);
  const throttled = await app.inject({
    method: 'POST',
    url: '/v1/auth/session/renew',
    headers: authHeaders(secret),
  });
  assert.equal(throttled.statusCode, 200);
  assert.equal(readJson(throttled, RenewSchema).extended, false);
  assert.equal(throttled.headers['set-cookie'], undefined);

  // The idle window is capped by the absolute deadline.
  const cappedUser = store.addUser({
    email: 'capped@example.com',
    passwordHash: HASH,
  });
  const cappedSecret = 'b'.repeat(43);
  const absoluteExpiresAt = new Date(NOW.getTime() + 1 * DAY);
  seedSession(store, cappedUser, cappedSecret, {
    idleExpiresAt: new Date(NOW.getTime() + 7 * DAY),
    absoluteExpiresAt,
  });
  clock.now = new Date(NOW.getTime() + 10 * MINUTE);
  const capped = await app.inject({
    method: 'POST',
    url: '/v1/auth/session/renew',
    headers: authHeaders(cappedSecret),
  });
  assert.equal(capped.statusCode, 200);
  const cappedBody = readJson(capped, RenewSchema);
  assert.equal(cappedBody.extended, true);
  assert.equal(cappedBody.idleExpiresAt, absoluteExpiresAt.toISOString());

  await app.close();
});

test('idle-expired, absolute-expired, revoked, and version-mismatched sessions are 401', async () => {
  const { app, store } = await harness();

  const cases: Array<{ label: string; secret: string }> = [];
  const expiredIdle = store.addUser({ email: 'idle@example.com' });
  cases.push({ label: 'idle', secret: 'c'.repeat(43) });
  seedSession(store, expiredIdle, 'c'.repeat(43), {
    idleExpiresAt: NOW,
  });

  const expiredAbsolute = store.addUser({ email: 'absolute@example.com' });
  cases.push({ label: 'absolute', secret: 'd'.repeat(43) });
  seedSession(store, expiredAbsolute, 'd'.repeat(43), {
    absoluteExpiresAt: NOW,
  });

  const revokedUser = store.addUser({ email: 'revoked@example.com' });
  cases.push({ label: 'revoked', secret: 'e'.repeat(43) });
  seedSession(store, revokedUser, 'e'.repeat(43), {
    revokedAt: NOW,
    revocationReason: 'sign_out',
  });

  const staleVersion = store.addUser({ email: 'version@example.com' });
  cases.push({ label: 'version', secret: 'f'.repeat(43) });
  seedSession(store, staleVersion, 'f'.repeat(43), {
    securityVersion: staleVersion.securityVersion + 1,
  });

  for (const { label, secret } of cases) {
    const response = await app.inject({
      method: 'GET',
      url: '/v1/session',
      headers: cookieHeaders(secret),
    });
    assert.equal(response.statusCode, 401, label);
    assert.equal(readError(response).error.code, 'UNAUTHORIZED');
    assert.equal(clearedCookie(response), true, label);
  }

  await app.close();
});

test('logout revokes only the current session; logout-all bumps the version', async () => {
  const { app, store } = await harness();
  const user = store.addUser({
    email: 'logout@example.com',
    passwordHash: HASH,
  });
  const first = 'g'.repeat(43);
  const second = 'h'.repeat(43);
  seedSession(store, user, first);
  seedSession(store, user, second);

  const other = store.addUser({ email: 'other@example.com' });
  const untouched = 'i'.repeat(43);
  seedSession(store, other, untouched);

  const loggedOut = await app.inject({
    method: 'POST',
    url: '/v1/auth/logout',
    headers: authHeaders(first),
  });
  assert.equal(loggedOut.statusCode, 204);
  assert.equal(clearedCookie(loggedOut), true);

  const firstSession = must(
    store.sessions.find((entry) => entry.digest === digestSessionSecret(first)),
    'expected first session',
  );
  const secondSession = must(
    store.sessions.find(
      (entry) => entry.digest === digestSessionSecret(second),
    ),
    'expected second session',
  );
  const otherSession = must(
    store.sessions.find(
      (entry) => entry.digest === digestSessionSecret(untouched),
    ),
    'expected other session',
  );
  assert.equal(firstSession.session.revokedAt?.getTime(), NOW.getTime());
  assert.equal(firstSession.session.revocationReason, 'sign_out');
  assert.equal(secondSession.session.revokedAt, null);
  assert.equal(otherSession.session.revokedAt, null);

  const dead = await app.inject({
    method: 'GET',
    url: '/v1/session',
    headers: cookieHeaders(first),
  });
  assert.equal(dead.statusCode, 401);

  const loggedOutAll = await app.inject({
    method: 'POST',
    url: '/v1/auth/logout-all',
    headers: authHeaders(second),
  });
  assert.equal(loggedOutAll.statusCode, 204);
  assert.equal(clearedCookie(loggedOutAll), true);
  assert.equal(user.securityVersion, 1);
  assert.equal(firstSession.session.revocationReason, 'sign_out');
  const secondRevokedAt = readRevokedAt(secondSession.session);
  assert.equal(secondRevokedAt?.getTime(), NOW.getTime());
  assert.equal(secondSession.session.revocationReason, 'sign_out_all');
  assert.equal(otherSession.session.revokedAt, null);

  const stale = await app.inject({
    method: 'GET',
    url: '/v1/session',
    headers: cookieHeaders(second),
  });
  assert.equal(stale.statusCode, 401);

  // A fresh browser context can sign in again after logout-all.
  const bootstrap = await app.inject({
    method: 'POST',
    url: '/v1/auth/csrf',
    headers: { origin: ORIGIN },
  });
  assert.equal(bootstrap.statusCode, 200);
  const contextCookie = must(
    headerText(bootstrap.headers['set-cookie']).split(';')[0],
    'expected context cookie',
  );
  const signin = await app.inject({
    method: 'POST',
    url: '/v1/auth/signin',
    headers: {
      origin: ORIGIN,
      cookie: contextCookie,
      'content-type': 'application/json',
      'x-csrf-token': readJson(bootstrap, CsrfSchema).token,
    },
    payload: { email: user.email, password: PASSWORD },
  });
  assert.equal(signin.statusCode, 200);
  const activeSecret = /scrapy-session-local=([A-Za-z0-9_-]{43})/.exec(
    headerText(signin.headers['set-cookie']),
  )?.[1];
  assert.ok(activeSecret);
  const active = await app.inject({
    method: 'GET',
    url: '/v1/session',
    headers: cookieHeaders(activeSecret),
  });
  assert.equal(active.statusCode, 200);
  const activeSessionId = readJson(active, ActiveSessionSchema).session.id;
  assert.equal(activeSessionId, store.sessions.at(-1)?.session.id);

  await app.close();
});

test('session list shows live owned sessions in activity order with a current flag', async () => {
  const { app, store } = await harness();
  const user = store.addUser({ email: 'list@example.com' });
  const current = 'j'.repeat(43);
  const older = 'k'.repeat(43);
  const revoked = 'l'.repeat(43);
  const currentSession = seedSession(store, user, current, {
    lastActivityAt: new Date(NOW.getTime() + 3 * MINUTE),
    deviceLabel: 'Windows',
  });
  const olderSession = seedSession(store, user, older, {
    lastActivityAt: new Date(NOW.getTime() + 1 * MINUTE),
    deviceLabel: 'iPad',
  });
  seedSession(store, user, revoked, {
    lastActivityAt: new Date(NOW.getTime() + 5 * MINUTE),
    revokedAt: NOW,
  });

  const other = store.addUser({ email: 'list-other@example.com' });
  seedSession(store, other, 'm'.repeat(43), {
    lastActivityAt: new Date(NOW.getTime() + 10 * MINUTE),
  });

  const response = await app.inject({
    method: 'GET',
    url: '/v1/auth/sessions',
    headers: cookieHeaders(current),
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.deepEqual(readJsonObject(response), {
    sessions: [
      {
        id: currentSession.id,
        lastActivityAt: new Date(NOW.getTime() + 3 * MINUTE).toISOString(),
        idleExpiresAt: new Date(NOW.getTime() + 7 * DAY).toISOString(),
        absoluteExpiresAt: new Date(NOW.getTime() + 30 * DAY).toISOString(),
        nextRenewalAt: new Date(NOW.getTime() + 8 * MINUTE).toISOString(),
        deviceLabel: 'Windows',
        createdAt: NOW.toISOString(),
        current: true,
      },
      {
        id: olderSession.id,
        lastActivityAt: new Date(NOW.getTime() + 1 * MINUTE).toISOString(),
        idleExpiresAt: new Date(NOW.getTime() + 7 * DAY).toISOString(),
        absoluteExpiresAt: new Date(NOW.getTime() + 30 * DAY).toISOString(),
        nextRenewalAt: new Date(NOW.getTime() + 6 * MINUTE).toISOString(),
        deviceLabel: 'iPad',
        createdAt: NOW.toISOString(),
        current: false,
      },
    ],
  });

  await app.close();
});

test('revoke-one is owned, idempotent, and clears the cookie for the current session', async () => {
  const { app, store } = await harness();
  const user = store.addUser({ email: 'revoke@example.com' });
  const current = 'n'.repeat(43);
  const other = 'o'.repeat(43);
  const already = 'p'.repeat(43);
  const currentSession = seedSession(store, user, current);
  const otherSession = seedSession(store, user, other);
  const alreadySession = seedSession(store, user, already, {
    revokedAt: NOW,
    revocationReason: 'sign_out',
  });

  const otherUser = store.addUser({ email: 'revoke-other@example.com' });
  const foreignSession = seedSession(store, otherUser, 'q'.repeat(43));

  const revokeOther = await app.inject({
    method: 'DELETE',
    url: `/v1/auth/sessions/${otherSession.id}`,
    headers: authHeaders(current),
  });
  assert.equal(revokeOther.statusCode, 204);
  assert.equal(revokeOther.headers['set-cookie'], undefined);
  assert.equal(otherSession.revokedAt?.getTime(), NOW.getTime());

  const unknown = await app.inject({
    method: 'DELETE',
    url: '/v1/auth/sessions/00000000-0000-4000-8000-000000000000',
    headers: authHeaders(current),
  });
  assert.equal(unknown.statusCode, 404);
  assert.equal(readError(unknown).error.code, 'NOT_FOUND');

  const foreign = await app.inject({
    method: 'DELETE',
    url: `/v1/auth/sessions/${foreignSession.id}`,
    headers: authHeaders(current),
  });
  assert.equal(foreign.statusCode, 404);

  const idempotent = await app.inject({
    method: 'DELETE',
    url: `/v1/auth/sessions/${alreadySession.id}`,
    headers: authHeaders(current),
  });
  assert.equal(idempotent.statusCode, 204);

  const malformed = await app.inject({
    method: 'DELETE',
    url: '/v1/auth/sessions/not-a-uuid',
    headers: authHeaders(current),
  });
  assert.equal(malformed.statusCode, 400);
  assert.equal(readError(malformed).error.code, 'VALIDATION_ERROR');

  const self = await app.inject({
    method: 'DELETE',
    url: `/v1/auth/sessions/${currentSession.id}`,
    headers: authHeaders(current),
  });
  assert.equal(self.statusCode, 204);
  assert.equal(clearedCookie(self), true);

  const after = await app.inject({
    method: 'GET',
    url: '/v1/session',
    headers: cookieHeaders(current),
  });
  assert.equal(after.statusCode, 401);

  await app.close();
});
