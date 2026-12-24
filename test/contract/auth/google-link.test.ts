import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../../../src/app.ts';
import { csrfProof } from '../../../src/auth/csrf.ts';
import { digestSessionSecret } from '../../../src/auth/session.ts';
import type { RedisInstance } from '../../../src/db/redis.ts';
import type {
  ServiceStore,
  User,
  UserSession,
} from '../../../src/db/service/types.ts';
import { HttpError } from '../../../src/http/errors.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';
import {
  createTestAuthConfig,
  createTestConfig,
} from '../../fixtures/config.ts';
import {
  createGoogleTestAuthority,
  createJsonFetchResponse,
} from '../../fixtures/google.ts';
import { FakeAuthStore } from './fake-store.ts';

const NOW = new Date('2026-12-09T10:00:00.000Z');
const ORIGIN = 'http://localhost:5173';
const CLIENT_ID = 'test-google-client-id';
const PASSWORD_HASH = '$argon2id$v=19$m=19456,t=3,p=1$hash';
const DAY = 24 * 60 * 60 * 1000;

const OK_REDIS = {
  async eval() {
    return 1;
  },
} as unknown as RedisInstance;

interface Harness {
  app: FastifyInstance;
  store: FakeAuthStore;
  clock: { now: Date };
  setNextClaims: (claims: Record<string, unknown>) => void;
}

async function harness(
  options: { store?: FakeAuthStore } = {},
): Promise<Harness> {
  const clock = { now: NOW };
  const store = options.store ?? new FakeAuthStore();
  const authority = await createGoogleTestAuthority();
  let nextClaims: Record<string, unknown> = {
    sub: 'sub-link-1',
    email: 'dev@example.com',
    email_verified: true,
  };

  const app = buildApp({
    config: createTestConfig({
      auth: createTestAuthConfig({
        appOrigin: ORIGIN,
        googleClientId: CLIENT_ID,
      }),
    }),
    logger: createLoggerFactory({
      level: 'error',
      environment: 'test',
      version: 'test',
      transports: [createMemoryTransport()],
    }).create(),
    serviceStore: store as unknown as ServiceStore,
    redis: OK_REDIS,
    now: () => clock.now,
    googleOidc: {
      jwks: authority.jwks,
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        const form = new URLSearchParams(String(init?.body));
        const nonce = String(form.get('code') ?? '');
        const idToken = await authority.signIdToken({
          iss: 'https://accounts.google.com',
          aud: CLIENT_ID,
          azp: CLIENT_ID,
          nonce,
          exp: Math.floor(clock.now.getTime() / 1000) + 300,
          ...nextClaims,
        });
        return createJsonFetchResponse(200, { id_token: idToken });
      }) as typeof fetch,
    },
  });
  await app.ready();
  return {
    app,
    store,
    clock,
    setNextClaims(claims) {
      nextClaims = claims;
    },
  };
}

function seedSession(
  store: FakeAuthStore,
  user: User,
  secret: string,
  overrides: Partial<UserSession> = {},
): UserSession {
  return store.addSession(user.id, digestSessionSecret(secret), {
    id: `00000000-0000-4000-8000-${String(store.sessions.length + 1).padStart(12, '0')}`,
    createdAt: NOW,
    lastActivityAt: NOW,
    idleExpiresAt: new Date(NOW.getTime() + 7 * DAY),
    absoluteExpiresAt: new Date(NOW.getTime() + 30 * DAY),
    deviceLabel: 'Windows',
    ...overrides,
  });
}

function sessionHeaders(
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

async function runLinkCallback(
  app: FastifyInstance,
  secret: string,
  sessionId?: string,
): Promise<string> {
  const start = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/start',
    headers: sessionHeaders(
      secret,
      sessionId ? { 'x-session-id': sessionId } : {},
    ),
    payload: { purpose: 'link' },
  });
  assert.equal(start.statusCode, 200);
  const url = new URL(start.json().authorizationUrl);
  const state = url.searchParams.get('state')!;
  const nonce = url.searchParams.get('nonce')!;

  const cb = await app.inject({
    method: 'GET',
    url: `/v1/auth/google/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent(nonce)}`,
    headers: { cookie: `scrapy-session-local=${secret}` },
  });
  assert.equal(cb.statusCode, 303);
  const match =
    /^\/auth\/complete#completionId=([A-Za-z0-9_-]{43})&purpose=link$/.exec(
      String(cb.headers.location),
    );
  assert.ok(match, String(cb.headers.location));
  return match[1]!;
}

test('B22: link completes with no cookie, supports idempotent same identity, and rejects conflicts/wrong sessions', async () => {
  const { app, store, setNextClaims } = await harness();
  const user = store.addUser({
    email: 'dev@example.com',
    passwordHash: PASSWORD_HASH,
  });
  const otherUser = store.addUser({
    email: 'other@example.com',
    passwordHash: PASSWORD_HASH,
  });
  const secret = 'a'.repeat(43);
  const otherSessionSecret = 'b'.repeat(43);
  const thirdUserSecret = 'c'.repeat(43);
  const session = seedSession(store, user, secret);
  seedSession(store, user, otherSessionSecret);
  seedSession(store, otherUser, thirdUserSecret);

  const completionId = await runLinkCallback(app, secret, session.id);

  // Wrong browser/session (different session of same user, different user, or anonymous) fails.
  const wrongSession = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/complete',
    headers: sessionHeaders(otherSessionSecret),
    payload: { completionId, purpose: 'link' },
  });
  assert.equal(wrongSession.statusCode, 400);
  assert.equal(wrongSession.json().error.code, 'GOOGLE_FLOW_INVALID');

  const anon = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/complete',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    payload: { completionId, purpose: 'link' },
  });
  assert.equal(anon.statusCode, 401);

  // Correct session completes link with no cookie and outcome linked.
  const linked = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/complete',
    headers: sessionHeaders(secret, { 'x-session-id': session.id }),
    payload: { completionId, purpose: 'link' },
  });
  assert.equal(linked.statusCode, 200);
  assert.equal(linked.headers['cache-control'], 'no-store');
  assert.equal(linked.headers['set-cookie'], undefined);
  assert.deepEqual(linked.json(), {
    outcome: 'linked',
    destination: '/account',
  });
  assert.equal(user.googleLinkRevision, 1);
  assert.equal(store.googleIdentities.get(user.id)?.subject, 'sub-link-1');

  // Replay is consumed -> 400 GOOGLE_FLOW_INVALID.
  const replay = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/complete',
    headers: sessionHeaders(secret),
    payload: { completionId, purpose: 'link' },
  });
  assert.equal(replay.statusCode, 400);
  assert.equal(replay.json().error.code, 'GOOGLE_FLOW_INVALID');

  // Same identity again is idempotent and does not bump revision.
  const sameId = await runLinkCallback(app, secret, session.id);
  const idempotent = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/complete',
    headers: sessionHeaders(secret),
    payload: { completionId: sameId, purpose: 'link' },
  });
  assert.equal(idempotent.statusCode, 200);
  assert.deepEqual(idempotent.json(), {
    outcome: 'linked',
    destination: '/account',
  });
  assert.equal(user.googleLinkRevision, 1);

  // Different identity for already-linked user -> 409 GOOGLE_LINK_CONFLICT.
  setNextClaims({
    sub: 'sub-link-different',
    email: 'dev@example.com',
    email_verified: true,
  });
  const diffId = await runLinkCallback(app, secret, session.id);
  const diffConflict = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/complete',
    headers: sessionHeaders(secret),
    payload: { completionId: diffId, purpose: 'link' },
  });
  assert.equal(diffConflict.statusCode, 409);
  assert.equal(diffConflict.json().error.code, 'GOOGLE_LINK_CONFLICT');
  assert.equal(store.googleIdentities.get(user.id)?.subject, 'sub-link-1');

  const replayConflict = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/complete',
    headers: sessionHeaders(secret),
    payload: { completionId: diffId, purpose: 'link' },
  });
  assert.equal(replayConflict.statusCode, 400);
  assert.equal(replayConflict.json().error.code, 'GOOGLE_FLOW_INVALID');

  // Subject already claimed by another user -> 409 GOOGLE_LINK_CONFLICT.
  setNextClaims({
    sub: 'sub-link-1',
    email: 'other@example.com',
    email_verified: true,
  });
  const claimedId = await runLinkCallback(app, thirdUserSecret);
  const claimedConflict = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/complete',
    headers: sessionHeaders(thirdUserSecret),
    payload: { completionId: claimedId, purpose: 'link' },
  });
  assert.equal(claimedConflict.statusCode, 409);
  assert.equal(claimedConflict.json().error.code, 'GOOGLE_LINK_CONFLICT');

  // Stale link revision between callback and complete -> 400 GOOGLE_FLOW_INVALID.
  setNextClaims({
    sub: 'sub-link-stale',
    email: 'other@example.com',
    email_verified: true,
  });
  const staleId = await runLinkCallback(app, thirdUserSecret);
  otherUser.googleLinkRevision += 1;
  const staleRes = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/complete',
    headers: sessionHeaders(thirdUserSecret),
    payload: { completionId: staleId, purpose: 'link' },
  });
  assert.equal(staleRes.statusCode, 400);
  assert.equal(staleRes.json().error.code, 'GOOGLE_FLOW_INVALID');

  await app.close();
});

test('B22: concurrent competing link completions produce one winner and one failure', async () => {
  const { app, store, setNextClaims } = await harness();
  const user = store.addUser({
    email: 'race-link@example.com',
    passwordHash: PASSWORD_HASH,
  });
  const s1 = 'd'.repeat(43);
  const s2 = 'e'.repeat(43);
  const sess1 = seedSession(store, user, s1);
  const sess2 = seedSession(store, user, s2);

  setNextClaims({
    sub: 'sub-competing-1',
    email: 'race@example.com',
    email_verified: true,
  });
  const c1 = await runLinkCallback(app, s1, sess1.id);
  setNextClaims({
    sub: 'sub-competing-2',
    email: 'race@example.com',
    email_verified: true,
  });
  const c2 = await runLinkCallback(app, s2, sess2.id);

  const [r1, r2] = await Promise.all([
    app.inject({
      method: 'POST',
      url: '/v1/auth/google/complete',
      headers: sessionHeaders(s1),
      payload: { completionId: c1, purpose: 'link' },
    }),
    app.inject({
      method: 'POST',
      url: '/v1/auth/google/complete',
      headers: sessionHeaders(s2),
      payload: { completionId: c2, purpose: 'link' },
    }),
  ]);
  const statuses = [r1.statusCode, r2.statusCode].sort();
  assert.deepEqual(statuses, [200, 400]);
  assert.equal(user.googleLinkRevision, 1);

  await app.close();
});

test('B23: unlink requires password, checks CSRF, revokes other Google sessions, keeps current and password sessions, and allows relink', async () => {
  const { app, store, setNextClaims } = await harness();
  const googleOnly = store.addUser({
    email: 'google-only@example.com',
    passwordHash: null,
    googleLinkRevision: 1,
  });
  store.addGoogleIdentity(googleOnly.id, 'sub-google-only');
  const gOnlySecret = 'f'.repeat(43);
  seedSession(store, googleOnly, gOnlySecret, { signInMethod: 'google' });

  const noPw = await app.inject({
    method: 'DELETE',
    url: '/v1/auth/google/link',
    headers: sessionHeaders(gOnlySecret),
  });
  assert.equal(noPw.statusCode, 409, noPw.body);
  assert.equal(noPw.json().error.code, 'PASSWORD_REQUIRED');
  assert.equal(store.googleIdentities.has(googleOnly.id), true);

  // User with password, current Google session, another Google session, and a password session.
  const user = store.addUser({
    email: 'unlink@example.com',
    passwordHash: PASSWORD_HASH,
    googleLinkRevision: 1,
  });
  store.addGoogleIdentity(user.id, 'sub-unlink');
  const currentGoogleSecret = 'g'.repeat(43);
  const otherGoogleSecret = 'h'.repeat(43);
  const pwSecret = 'i'.repeat(43);
  const currentSession = seedSession(store, user, currentGoogleSecret, {
    signInMethod: 'google',
  });
  const otherGoogleSession = seedSession(store, user, otherGoogleSecret, {
    signInMethod: 'google',
  });
  const pwSession = seedSession(store, user, pwSecret, {
    signInMethod: 'password',
  });

  // Wrong CSRF -> 403.
  const badCsrf = await app.inject({
    method: 'DELETE',
    url: '/v1/auth/google/link',
    headers: sessionHeaders(currentGoogleSecret, {
      'x-csrf-token': 'z'.repeat(43),
    }),
  });
  assert.equal(badCsrf.statusCode, 403);

  const badOrigin = await app.inject({
    method: 'DELETE',
    url: '/v1/auth/google/link',
    headers: sessionHeaders(currentGoogleSecret, {
      origin: 'http://localhost:5174',
    }),
  });
  assert.equal(badOrigin.statusCode, 403);

  const unexpectedBody = await app.inject({
    method: 'DELETE',
    url: '/v1/auth/google/link',
    headers: sessionHeaders(currentGoogleSecret),
    payload: {},
  });
  assert.equal(unexpectedBody.statusCode, 400, unexpectedBody.body);
  assert.equal(unexpectedBody.json().error.code, 'VALIDATION_ERROR');
  assert.equal(store.googleIdentities.has(user.id), true);

  // Stale link completion prepared before unlink becomes invalid after unlink.
  setNextClaims({
    sub: 'sub-relink',
    email: 'unlink@example.com',
    email_verified: true,
  });
  const staleLinkCompletion = await runLinkCallback(
    app,
    currentGoogleSecret,
    currentSession.id,
  );

  // Successful unlink -> 204.
  const unlinked = await app.inject({
    method: 'DELETE',
    url: '/v1/auth/google/link',
    headers: sessionHeaders(currentGoogleSecret, {
      'x-session-id': currentSession.id,
    }),
  });
  assert.equal(unlinked.statusCode, 204);
  assert.equal(unlinked.body, '');
  assert.equal(unlinked.headers['set-cookie'], undefined);
  assert.equal(unlinked.headers['cache-control'], 'no-store');
  assert.equal(user.googleLinkRevision, 2);
  assert.equal(store.googleIdentities.has(user.id), false);

  // Other Google session was revoked; current (even Google-origin) and password sessions stay alive.
  assert.equal(otherGoogleSession.revocationReason, 'google_unlink');
  assert.equal(currentSession.revokedAt, null);
  assert.equal(pwSession.revokedAt, null);

  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: '/v1/session',
        headers: { cookie: `scrapy-session-local=${otherGoogleSecret}` },
      })
    ).statusCode,
    401,
  );
  for (const live of [currentGoogleSecret, pwSecret]) {
    const ok = await app.inject({
      method: 'GET',
      url: '/v1/session',
      headers: { cookie: `scrapy-session-local=${live}` },
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json().googleLinked, false);
  }

  // Pre-unlink link completion is now rejected -> 400 GOOGLE_FLOW_INVALID.
  const staleComplete = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/complete',
    headers: sessionHeaders(currentGoogleSecret),
    payload: { completionId: staleLinkCompletion, purpose: 'link' },
  });
  assert.equal(staleComplete.statusCode, 400);
  assert.equal(staleComplete.json().error.code, 'GOOGLE_FLOW_INVALID');

  // Calling unlink without a link still succeeds 204 (and doesn't bump revision again).
  const idempotentUnlink = await app.inject({
    method: 'DELETE',
    url: '/v1/auth/google/link',
    headers: sessionHeaders(currentGoogleSecret),
  });
  assert.equal(idempotentUnlink.statusCode, 204);
  assert.equal(user.googleLinkRevision, 2);

  // Re-linking works after unlink.
  const relinkCompletion = await runLinkCallback(app, pwSecret, pwSession.id);
  const relinked = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/complete',
    headers: sessionHeaders(pwSecret),
    payload: { completionId: relinkCompletion, purpose: 'link' },
  });
  assert.equal(relinked.statusCode, 200);
  assert.equal(user.googleLinkRevision, 3);
  assert.equal(store.googleIdentities.get(user.id)?.subject, 'sub-relink');

  await app.close();
});

test('B23: unexpected unlink failure returns 503 SERVICE_UNAVAILABLE without state changes', async () => {
  const { app, store } = await harness();
  const user = store.addUser({
    email: 'fail-unlink@example.com',
    passwordHash: PASSWORD_HASH,
    googleLinkRevision: 1,
  });
  store.addGoogleIdentity(user.id, 'sub-fail-unlink');
  const secret = 'j'.repeat(43);
  const otherGoogle = seedSession(store, user, 'k'.repeat(43), {
    signInMethod: 'google',
  });
  seedSession(store, user, secret, { signInMethod: 'password' });

  store.onUnlink = () => {
    throw new HttpError(503, 'UNAVAILABLE', 'Database unavailable');
  };

  const response = await app.inject({
    method: 'DELETE',
    url: '/v1/auth/google/link',
    headers: sessionHeaders(secret),
  });
  assert.equal(response.statusCode, 503, response.body);
  assert.equal(response.json().error.code, 'SERVICE_UNAVAILABLE');
  assert.equal(store.googleIdentities.has(user.id), true);
  assert.equal(user.googleLinkRevision, 1);
  assert.equal(otherGoogle.revokedAt, null);

  await app.close();
});
