import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { buildApp } from '../../../src/app.ts';
import { csrfProof, verifyCsrfProof } from '../../../src/auth/csrf.ts';
import { digestSessionSecret } from '../../../src/auth/session.ts';
import type { AppConfig } from '../../../src/config.ts';
import type {
  PreAuthContext,
  ResolvedSession,
  ServiceStore,
  User,
  UserSession,
} from '../../../src/db/service/types.ts';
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
import { createStubServiceStore } from '../../helpers/store-stubs.ts';

const CsrfSchema = z.object({ token: z.string() });

function headerText(value: string | string[] | number | undefined): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.join(', ');
  return '';
}

const NOW = new Date('2026-12-09T10:00:00.000Z');
const SECRET = 'a'.repeat(43);
const ORIGIN = 'http://localhost:5173';

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: 'user-1',
    email: 'dev@example.com',
    tierId: 'free',
    passwordHash: '$argon2id$v=19$m=19456,t=3,p=1$hash',
    securityVersion: 0,
    googleLinkRevision: 0,
    fullName: 'Ada Lovelace',
    avatarUrl: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeSession(overrides: Partial<UserSession> = {}): UserSession {
  return {
    id: 'session-1',
    userId: 'user-1',
    securityVersion: 0,
    signInMethod: 'password',
    createdAt: NOW,
    lastActivityAt: NOW,
    idleExpiresAt: new Date(NOW.getTime() + 7 * 24 * 60 * 60 * 1000),
    absoluteExpiresAt: new Date(NOW.getTime() + 30 * 24 * 60 * 60 * 1000),
    revokedAt: null,
    revocationReason: null,
    deviceLabel: 'Windows',
    ...overrides,
  };
}

interface FakeState {
  user: User;
  session: UserSession;
  contexts: Map<string, PreAuthContext>;
  googleLinked: Set<string>;
}

function fakeStore(state: FakeState): ServiceStore {
  return createStubServiceStore({
    resolveSession(
      secretDigest: string,
      now: Date,
    ): Promise<ResolvedSession | null> {
      if (secretDigest !== digestSessionSecret(SECRET)) {
        return Promise.resolve(null);
      }
      if (state.session.revokedAt !== null) return Promise.resolve(null);
      if (state.session.idleExpiresAt <= now) return Promise.resolve(null);
      if (state.session.absoluteExpiresAt <= now) return Promise.resolve(null);
      if (state.session.securityVersion !== state.user.securityVersion) {
        return Promise.resolve(null);
      }
      return Promise.resolve({ user: state.user, session: state.session });
    },
    createPreAuthContext(secretDigest: string, expiresAt: Date): Promise<void> {
      state.contexts.set(secretDigest, { secretDigest, expiresAt });
      return Promise.resolve();
    },
    findPreAuthContext(
      secretDigest: string,
      now: Date,
    ): Promise<PreAuthContext | null> {
      const context = state.contexts.get(secretDigest);
      return Promise.resolve(
        context && context.expiresAt > now ? context : null,
      );
    },
    consumePreAuthContext(): Promise<boolean> {
      return Promise.resolve(false);
    },
    hasGoogleIdentity(userId: string): Promise<boolean> {
      return Promise.resolve(state.googleLinked.has(userId));
    },
  });
}

function makeState(overrides: Partial<FakeState> = {}): FakeState {
  return {
    user: makeUser(),
    session: makeSession(),
    contexts: new Map(),
    googleLinked: new Set(),
    ...overrides,
  };
}

async function testApp(state: FakeState): Promise<FastifyInstance> {
  const config: AppConfig = createTestConfig({
    auth: createTestAuthConfig({ appOrigin: ORIGIN }),
  });
  const app = buildApp({
    config,
    logger: createLoggerFactory({
      level: 'error',
      environment: 'test',
      version: 'test',
      transports: [createMemoryTransport()],
    }).create(),
    serviceStore: fakeStore(state),
    now: () => NOW,
  });
  await app.ready();
  return app;
}

function sessionCookie(secret = SECRET): string {
  return `scrapy-session-local=${secret}`;
}

test('CSRF bootstrap creates a context cookie and returns a context proof', async () => {
  const state = makeState();
  const app = await testApp(state);

  const response = await app.inject({
    method: 'POST',
    url: '/v1/auth/csrf',
    headers: { origin: ORIGIN },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['cache-control'], 'no-store');

  const body = readJson(response, CsrfSchema);
  assert.match(body.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(state.contexts.size, 1);

  const setCookie = headerText(response.headers['set-cookie']);
  const match = /scrapy-context-local=([A-Za-z0-9_-]{43})/.exec(setCookie);
  assert.ok(match, setCookie);
  const secret = must(match[1], 'expected context secret');
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Path=\//);
  assert.match(setCookie, /Expires=/);
  assert.equal(verifyCsrfProof(secret, 'context', body.token), true);
  assert.equal(verifyCsrfProof(secret, 'session', body.token), false);

  const replay = await app.inject({
    method: 'POST',
    url: '/v1/auth/csrf',
    headers: { origin: ORIGIN, cookie: `scrapy-context-local=${secret}` },
  });
  assert.equal(replay.statusCode, 200);
  assert.equal(readJson(replay, CsrfSchema).token, body.token);
  assert.equal(replay.headers['set-cookie'], undefined);

  await app.close();
});

test('CSRF bootstrap returns a session proof when a live session exists', async () => {
  const state = makeState();
  const app = await testApp(state);

  const response = await app.inject({
    method: 'POST',
    url: '/v1/auth/csrf',
    headers: { origin: ORIGIN, cookie: sessionCookie() },
  });
  assert.equal(response.statusCode, 200);
  const sessionToken = readJson(response, CsrfSchema).token;
  assert.equal(sessionToken, csrfProof(SECRET, 'session'));
  assert.equal(response.headers['set-cookie'], undefined);
  assert.equal(state.contexts.size, 0);

  await app.close();
});

test('a stale session cookie falls back to a new context and is cleared', async () => {
  const state = makeState({
    session: makeSession({ revokedAt: NOW, revocationReason: 'sign_out' }),
  });
  const app = await testApp(state);

  const response = await app.inject({
    method: 'POST',
    url: '/v1/auth/csrf',
    headers: { origin: ORIGIN, cookie: sessionCookie() },
  });
  assert.equal(response.statusCode, 200);
  const cookies = headerText(response.headers['set-cookie']);
  assert.match(cookies, /scrapy-session-local=;/);
  const context = /scrapy-context-local=([A-Za-z0-9_-]{43})/.exec(cookies);
  assert.ok(context, cookies);
  assert.equal(
    verifyCsrfProof(
      must(context[1], 'expected context secret'),
      'context',
      readJson(response, CsrfSchema).token,
    ),
    true,
  );
  assert.equal(state.contexts.size, 1);

  await app.close();
});

test('CSRF bootstrap requires the exact origin and creates no state otherwise', async () => {
  const state = makeState();
  const app = await testApp(state);

  for (const headers of [
    {},
    { origin: 'https://evil.example' },
    { origin: `${ORIGIN}/` },
  ]) {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/auth/csrf',
      headers,
    });
    assert.equal(response.statusCode, 403);
    assert.equal(readError(response).error.code, 'FORBIDDEN');
    assert.equal(response.headers['cache-control'], 'no-store');
  }
  assert.equal(state.contexts.size, 0);

  await app.close();
});

test('GET /v1/session returns the exact envelope with no memberships or secrets', async () => {
  const state = makeState({ googleLinked: new Set(['user-1']) });
  const app = await testApp(state);

  const response = await app.inject({
    method: 'GET',
    url: '/v1/session',
    headers: { cookie: sessionCookie() },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  const sessionBody = readJsonObject(response);
  assert.deepEqual(sessionBody, {
    user: {
      id: 'user-1',
      email: 'dev@example.com',
      tier: 'free',
      fullName: 'Ada Lovelace',
      avatarUrl: null,
    },
    session: {
      id: 'session-1',
      lastActivityAt: NOW.toISOString(),
      idleExpiresAt: new Date(
        NOW.getTime() + 7 * 24 * 60 * 60 * 1000,
      ).toISOString(),
      absoluteExpiresAt: new Date(
        NOW.getTime() + 30 * 24 * 60 * 60 * 1000,
      ).toISOString(),
      nextRenewalAt: new Date(NOW.getTime() + 5 * 60 * 1000).toISOString(),
    },
    hasPassword: true,
    googleLinked: true,
  });
  assert.equal('memberships' in sessionBody, false);
  assert.equal(response.body.includes(SECRET), false);

  await app.close();
});

test('GET /v1/session reports a Google-only account and rejects dead cookies', async () => {
  const state = makeState({ user: makeUser({ passwordHash: null }) });
  const app = await testApp(state);

  const ok = await app.inject({
    method: 'GET',
    url: '/v1/session',
    headers: { cookie: sessionCookie() },
  });
  assert.equal(ok.statusCode, 200);
  const okBody = readJsonObject(ok);
  assert.equal(okBody.hasPassword, false);
  assert.equal(okBody.googleLinked, false);

  for (const cookie of [
    `scrapy-session-local=${'c'.repeat(43)}`,
    'scrapy-session-local=short',
  ]) {
    const denied = await app.inject({
      method: 'GET',
      url: '/v1/session',
      headers: { cookie },
    });
    assert.equal(denied.statusCode, 401);
    assert.equal(readError(denied).error.code, 'UNAUTHORIZED');
    assert.equal(denied.headers['cache-control'], 'no-store');
    assert.match(
      headerText(denied.headers['set-cookie']),
      /scrapy-session-local=;/,
    );
  }

  const missing = await app.inject({ method: 'GET', url: '/v1/session' });
  assert.equal(missing.statusCode, 401);
  assert.equal(missing.headers['set-cookie'], undefined);

  await app.close();
});
