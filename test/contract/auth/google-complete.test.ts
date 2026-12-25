import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { buildApp } from '../../../src/app.ts';
import { csrfProof } from '../../../src/auth/csrf.ts';
import { digestSessionSecret } from '../../../src/auth/session.ts';
import type { User, UserSession } from '../../../src/db/service/types.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import {
  createMemoryTransport,
  type LogRecord,
} from '../../../src/logger/transports/memory.ts';
import {
  createTestAuthConfig,
  createTestConfig,
} from '../../fixtures/config.ts';
import {
  createGoogleTestAuthority,
  createJsonFetchResponse,
} from '../../fixtures/google.ts';
import { must, readError, readJson } from '../../helpers/assert.ts';
import { createStubRedis } from '../../helpers/store-stubs.ts';
import { FakeAuthStore } from './fake-store.ts';

const CsrfSchema = z.object({ token: z.string() });
const StartGoogleSchema = z.object({ authorizationUrl: z.string() });
const CompleteSchema = z.object({
  outcome: z.string(),
  destination: z.string(),
});
const SessionFlagsSchema = z.object({
  hasPassword: z.boolean(),
  googleLinked: z.boolean(),
});

const NOW = new Date('2026-12-09T10:00:00.000Z');
const LOCAL_ORIGIN = 'http://localhost:5173';
const PROD_ORIGIN = 'https://scrapy-dev.pages.dev';
const CLIENT_ID = 'test-google-client-id';
const DAY = 24 * 60 * 60 * 1000;

const OK_REDIS = createStubRedis({
  eval: () => Promise.resolve(1),
  zrem: () => Promise.resolve(1),
});

function headerText(value: string | string[] | number | undefined): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.join(', ');
  return '';
}

function readFormBody(init: RequestInit | undefined): URLSearchParams {
  const body = init?.body;
  if (typeof body !== 'string' && !(body instanceof URLSearchParams)) {
    assert.fail('Expected string or URLSearchParams body');
  }
  return new URLSearchParams(body);
}

interface Harness {
  app: FastifyInstance;
  store: FakeAuthStore;
  logs: LogRecord[];
  clock: { now: Date };
  setNextClaims: (claims: { [key: string]: unknown }) => void;
}

async function harness(
  options: { origin?: string; store?: FakeAuthStore } = {},
): Promise<Harness> {
  const origin = options.origin ?? LOCAL_ORIGIN;
  const clock = { now: NOW };
  const store = options.store ?? new FakeAuthStore();
  const transport = createMemoryTransport();
  const authority = await createGoogleTestAuthority();
  const claimState: { claims: { [key: string]: unknown } } = {
    claims: {
      sub: 'google-sub-default',
      email: 'ada@example.com',
      email_verified: true,
      name: 'Ada Lovelace',
      picture: 'https://lh3.googleusercontent.com/a/ada.png',
    },
  };

  const fetchToken: typeof fetch = async (_url, init) => {
    const form = readFormBody(init);
    const nonce = form.get('code') ?? '';
    const idToken = await authority.signIdToken({
      iss: 'https://accounts.google.com',
      aud: CLIENT_ID,
      azp: CLIENT_ID,
      nonce,
      exp: Math.floor(clock.now.getTime() / 1000) + 300,
      ...claimState.claims,
    });
    return createJsonFetchResponse(200, { id_token: idToken });
  };

  const app = buildApp({
    config: createTestConfig({
      auth: createTestAuthConfig({
        appOrigin: origin,
        googleClientId: CLIENT_ID,
      }),
    }),
    logger: createLoggerFactory({
      level: 'info',
      environment: 'test',
      version: 'test',
      transports: [transport],
    }).create(),
    serviceStore: store.toServiceStore(),
    redis: OK_REDIS,
    now: () => clock.now,
    googleOidc: {
      jwks: authority.jwks,
      fetch: fetchToken,
    },
  });
  await app.ready();
  return {
    app,
    store,
    logs: transport.records,
    clock,
    setNextClaims(claims) {
      claimState.claims = claims;
    },
  };
}

function cookiePrefix(origin = LOCAL_ORIGIN): {
  session: string;
  context: string;
} {
  return origin.startsWith('https://')
    ? { session: '__Host-scrapy-session', context: '__Host-scrapy-context' }
    : { session: 'scrapy-session-local', context: 'scrapy-context-local' };
}

async function bootstrapContext(
  app: FastifyInstance,
  origin = LOCAL_ORIGIN,
): Promise<{ cookie: string; secret: string; token: string }> {
  const response = await app.inject({
    method: 'POST',
    url: '/v1/auth/csrf',
    headers: { origin },
  });
  assert.equal(response.statusCode, 200);
  const { context } = cookiePrefix(origin);
  const cookie = must(
    headerText(response.headers['set-cookie']).split(';')[0],
    'expected context cookie',
  );
  const secretMatch = new RegExp(`${context}=([A-Za-z0-9_-]{43})`).exec(cookie);
  const secret = must(secretMatch?.[1], 'expected context secret');
  return { cookie, secret, token: readJson(response, CsrfSchema).token };
}

async function runCallbackToCompletion(
  app: FastifyInstance,
  ctx: { cookie: string; token: string },
  origin = LOCAL_ORIGIN,
): Promise<string> {
  const start = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/start',
    headers: {
      origin,
      cookie: ctx.cookie,
      'content-type': 'application/json',
      'x-csrf-token': ctx.token,
    },
    payload: { purpose: 'sign_in' },
  });
  assert.equal(start.statusCode, 200);
  const authUrl = new URL(readJson(start, StartGoogleSchema).authorizationUrl);
  const state = must(authUrl.searchParams.get('state'), 'expected state');
  const nonce = must(authUrl.searchParams.get('nonce'), 'expected nonce');

  const callback = await app.inject({
    method: 'GET',
    url: `/v1/auth/google/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent(nonce)}`,
    headers: { cookie: ctx.cookie },
  });
  assert.equal(callback.statusCode, 303);
  const location = headerText(callback.headers.location);
  const match = /^\/auth\/complete#completionId=([A-Za-z0-9_-]{43})$/.exec(
    location,
  );
  assert.ok(match, location);
  return must(match[1], 'expected completionId');
}

function seedSession(
  store: FakeAuthStore,
  user: User,
  secret: string,
  overrides: Partial<UserSession> = {},
): UserSession {
  return store.addSession(user.id, digestSessionSecret(secret), {
    id: `session-${store.sessions.length + 1}`,
    createdAt: NOW,
    lastActivityAt: NOW,
    idleExpiresAt: new Date(NOW.getTime() + 7 * DAY),
    absoluteExpiresAt: new Date(NOW.getTime() + 30 * DAY),
    deviceLabel: 'Windows',
    ...overrides,
  });
}

test('B19: Google signup creates password-less user, sets session cookie, clears context, and blocks replay', async () => {
  const { app, store, logs } = await harness({ origin: PROD_ORIGIN });
  const ctx = await bootstrapContext(app, PROD_ORIGIN);
  const completionId = await runCallbackToCompletion(app, ctx, PROD_ORIGIN);

  const response = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/complete',
    headers: {
      origin: PROD_ORIGIN,
      cookie: ctx.cookie,
      'content-type': 'application/json',
      'x-csrf-token': ctx.token,
    },
    payload: { completionId },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.deepEqual(readJson(response, CompleteSchema), {
    outcome: 'signed_up',
    destination: '/',
  });

  const setCookies = headerText(response.headers['set-cookie']);
  assert.match(setCookies, /__Host-scrapy-session=[A-Za-z0-9_-]{43}/);
  assert.match(setCookies, /__Host-scrapy-context=;/);
  assert.match(setCookies, /HttpOnly/);
  assert.match(setCookies, /SameSite=Lax/);
  assert.match(setCookies, /Secure/);

  const sessionSecretMatch = /__Host-scrapy-session=([A-Za-z0-9_-]{43})/.exec(
    setCookies,
  );
  const sessionSecret = must(
    sessionSecretMatch?.[1],
    'expected session cookie secret',
  );
  assert.equal(store.users.length, 1);
  const createdUser = must(store.users[0], 'expected created user');
  assert.equal(createdUser.passwordHash, null);
  assert.equal(createdUser.googleLinkRevision, 1);
  assert.equal(createdUser.fullName, 'Ada Lovelace');
  assert.equal(
    createdUser.avatarUrl,
    'https://lh3.googleusercontent.com/a/ada.png',
  );
  const firstSession = must(store.sessions[0], 'expected session');
  assert.equal(firstSession.session.signInMethod, 'google');
  assert.equal(store.contexts.size, 0);

  const sessionCheck = await app.inject({
    method: 'GET',
    url: '/v1/session',
    headers: { cookie: `__Host-scrapy-session=${sessionSecret}` },
  });
  assert.equal(sessionCheck.statusCode, 200);
  const flags = readJson(sessionCheck, SessionFlagsSchema);
  assert.equal(flags.hasPassword, false);
  assert.equal(flags.googleLinked, true);

  // Replay with a fresh browser context -> 400 GOOGLE_FLOW_INVALID.
  const fresh = await bootstrapContext(app, PROD_ORIGIN);
  const replayFresh = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/complete',
    headers: {
      origin: PROD_ORIGIN,
      cookie: fresh.cookie,
      'content-type': 'application/json',
      'x-csrf-token': fresh.token,
    },
    payload: { completionId },
  });
  assert.equal(replayFresh.statusCode, 400);
  assert.equal(readError(replayFresh).error.code, 'GOOGLE_FLOW_INVALID');

  // Replay with the old context -> also 400 GOOGLE_FLOW_INVALID.
  const replayOld = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/complete',
    headers: {
      origin: PROD_ORIGIN,
      cookie: ctx.cookie,
      'content-type': 'application/json',
      'x-csrf-token': ctx.token,
    },
    payload: { completionId },
  });
  assert.equal(replayOld.statusCode, 400);
  assert.equal(readError(replayOld).error.code, 'GOOGLE_FLOW_INVALID');

  assert.equal(JSON.stringify(logs).includes(completionId), false);
  await app.close();
});

test('B20: Google sign-in signs into existing linked account and rejects unlink/revision drift', async () => {
  const { app, store, setNextClaims } = await harness();
  const user = store.addUser({
    email: 'linked@example.com',
    passwordHash: null,
    googleLinkRevision: 2,
  });
  store.addGoogleIdentity(user.id, 'sub-linked');
  setNextClaims({
    sub: 'sub-linked',
    email: 'linked@example.com',
    email_verified: false,
  });

  const ctx = await bootstrapContext(app);
  const completionId = await runCallbackToCompletion(app, ctx);

  const response = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/complete',
    headers: {
      origin: LOCAL_ORIGIN,
      cookie: ctx.cookie,
      'content-type': 'application/json',
      'x-csrf-token': ctx.token,
    },
    payload: { completionId, purpose: 'sign_in' },
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(readJson(response, CompleteSchema), {
    outcome: 'signed_in',
    destination: '/',
  });
  assert.equal(store.users.length, 1);

  // Unlink / revision change between callback and complete -> 400 GOOGLE_FLOW_INVALID + consumed.
  const ctx2 = await bootstrapContext(app);
  const completion2 = await runCallbackToCompletion(app, ctx2);
  user.googleLinkRevision += 1;
  store.googleIdentities.delete(user.id);
  store.googleLinked.delete(user.id);

  const stale = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/complete',
    headers: {
      origin: LOCAL_ORIGIN,
      cookie: ctx2.cookie,
      'content-type': 'application/json',
      'x-csrf-token': ctx2.token,
    },
    payload: { completionId: completion2 },
  });
  assert.equal(stale.statusCode, 400);
  assert.equal(readError(stale).error.code, 'GOOGLE_FLOW_INVALID');

  // Re-linking does not revive the already-consumed completion.
  user.googleLinkRevision -= 1;
  store.addGoogleIdentity(user.id, 'sub-linked');
  const replay = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/complete',
    headers: {
      origin: LOCAL_ORIGIN,
      cookie: ctx2.cookie,
      'content-type': 'application/json',
      'x-csrf-token': ctx2.token,
    },
    payload: { completionId: completion2 },
  });
  assert.equal(replay.statusCode, 400);
  assert.equal(readError(replay).error.code, 'GOOGLE_FLOW_INVALID');

  await app.close();
});

test('B21: missing/unverified email returns 400 GOOGLE_EMAIL_REQUIRED and consumes the completion', async () => {
  const { app, store, setNextClaims } = await harness();

  for (const claims of [
    {
      sub: 'sub-unverified',
      email: 'unverified@example.com',
      email_verified: false,
    },
    { sub: 'sub-no-email', email: undefined, email_verified: true },
  ]) {
    setNextClaims(claims);
    const ctx = await bootstrapContext(app);
    const completionId = await runCallbackToCompletion(app, ctx);

    const first = await app.inject({
      method: 'POST',
      url: '/v1/auth/google/complete',
      headers: {
        origin: LOCAL_ORIGIN,
        cookie: ctx.cookie,
        'content-type': 'application/json',
        'x-csrf-token': ctx.token,
      },
      payload: { completionId },
    });
    assert.equal(first.statusCode, 400);
    assert.equal(readError(first).error.code, 'GOOGLE_EMAIL_REQUIRED');
    assert.equal(first.headers['set-cookie'], undefined);
    assert.equal(store.users.length, 0);

    // Replay is GOOGLE_FLOW_INVALID because the completion was consumed.
    const second = await app.inject({
      method: 'POST',
      url: '/v1/auth/google/complete',
      headers: {
        origin: LOCAL_ORIGIN,
        cookie: ctx.cookie,
        'content-type': 'application/json',
        'x-csrf-token': ctx.token,
      },
      payload: { completionId },
    });
    assert.equal(second.statusCode, 400);
    assert.equal(readError(second).error.code, 'GOOGLE_FLOW_INVALID');
  }

  await app.close();
});

test('B21: existing email returns 409 GOOGLE_EMAIL_IN_USE and consumes the completion', async () => {
  const { app, store, setNextClaims } = await harness();
  store.addUser({ email: 'existing@example.com', passwordHash: 'hash' });
  setNextClaims({
    sub: 'sub-existing-email',
    email: 'Existing@Example.com',
    email_verified: true,
  });

  const ctx = await bootstrapContext(app);
  const completionId = await runCallbackToCompletion(app, ctx);

  const conflict = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/complete',
    headers: {
      origin: LOCAL_ORIGIN,
      cookie: ctx.cookie,
      'content-type': 'application/json',
      'x-csrf-token': ctx.token,
    },
    payload: { completionId },
  });
  assert.equal(conflict.statusCode, 409);
  assert.equal(readError(conflict).error.code, 'GOOGLE_EMAIL_IN_USE');
  assert.equal(store.googleIdentities.size, 0);
  assert.equal(store.sessions.length, 0);

  const replay = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/complete',
    headers: {
      origin: LOCAL_ORIGIN,
      cookie: ctx.cookie,
      'content-type': 'application/json',
      'x-csrf-token': ctx.token,
    },
    payload: { completionId },
  });
  assert.equal(replay.statusCode, 400);
  assert.equal(readError(replay).error.code, 'GOOGLE_FLOW_INVALID');

  await app.close();
});

test('B21: concurrent completions for the same subject or same browser produce one 200 and one 400', async () => {
  const { app, store, setNextClaims } = await harness();
  setNextClaims({
    sub: 'sub-race-1',
    email: 'race@example.com',
    email_verified: true,
  });

  const ctx1 = await bootstrapContext(app);
  const ctx2 = await bootstrapContext(app);
  const comp1 = await runCallbackToCompletion(app, ctx1);
  const comp2 = await runCallbackToCompletion(app, ctx2);

  const [r1, r2] = await Promise.all([
    app.inject({
      method: 'POST',
      url: '/v1/auth/google/complete',
      headers: {
        origin: LOCAL_ORIGIN,
        cookie: ctx1.cookie,
        'content-type': 'application/json',
        'x-csrf-token': ctx1.token,
      },
      payload: { completionId: comp1 },
    }),
    app.inject({
      method: 'POST',
      url: '/v1/auth/google/complete',
      headers: {
        origin: LOCAL_ORIGIN,
        cookie: ctx2.cookie,
        'content-type': 'application/json',
        'x-csrf-token': ctx2.token,
      },
      payload: { completionId: comp2 },
    }),
  ]);
  const statuses = [r1.statusCode, r2.statusCode].sort();
  assert.deepEqual(statuses, [200, 400]);
  const loser = r1.statusCode === 400 ? r1 : r2;
  assert.equal(readError(loser).error.code, 'GOOGLE_FLOW_INVALID');
  assert.equal(store.users.length, 1);

  // Same-browser race with two distinct completions on one context.
  const sameCtx = await bootstrapContext(app);
  setNextClaims({
    sub: 'sub-browser-a',
    email: 'a@example.com',
    email_verified: true,
  });
  const cA = await runCallbackToCompletion(app, sameCtx);
  setNextClaims({
    sub: 'sub-browser-b',
    email: 'b@example.com',
    email_verified: true,
  });
  const cB = await runCallbackToCompletion(app, sameCtx);

  const [b1, b2] = await Promise.all([
    app.inject({
      method: 'POST',
      url: '/v1/auth/google/complete',
      headers: {
        origin: LOCAL_ORIGIN,
        cookie: sameCtx.cookie,
        'content-type': 'application/json',
        'x-csrf-token': sameCtx.token,
      },
      payload: { completionId: cA },
    }),
    app.inject({
      method: 'POST',
      url: '/v1/auth/google/complete',
      headers: {
        origin: LOCAL_ORIGIN,
        cookie: sameCtx.cookie,
        'content-type': 'application/json',
        'x-csrf-token': sameCtx.token,
      },
      payload: { completionId: cB },
    }),
  ]);
  assert.deepEqual([b1.statusCode, b2.statusCode].sort(), [200, 400]);

  await app.close();
});

test('POST /v1/auth/google/complete enforces 60s expiry, live-session 409, origin, proof, strict schema, and limits', async () => {
  const { app, store, clock } = await harness();
  const ctx = await bootstrapContext(app);
  const completionId = await runCallbackToCompletion(app, ctx);

  // Validation and media/body checks.
  for (const payload of [
    {},
    { completionId: 'short' },
    { completionId, purpose: 'other' },
    { completionId, extra: 1 },
  ]) {
    const bad = await app.inject({
      method: 'POST',
      url: '/v1/auth/google/complete',
      headers: {
        origin: LOCAL_ORIGIN,
        cookie: ctx.cookie,
        'content-type': 'application/json',
        'x-csrf-token': ctx.token,
      },
      payload,
    });
    assert.equal(bad.statusCode, 400);
    assert.equal(readError(bad).error.code, 'VALIDATION_ERROR');
  }

  const badOrigin = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/complete',
    headers: {
      origin: 'https://evil.example',
      cookie: ctx.cookie,
      'content-type': 'application/json',
      'x-csrf-token': ctx.token,
    },
    payload: { completionId },
  });
  assert.equal(badOrigin.statusCode, 403);

  const badProof = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/complete',
    headers: {
      origin: LOCAL_ORIGIN,
      cookie: ctx.cookie,
      'content-type': 'application/json',
      'x-csrf-token': 'z'.repeat(43),
    },
    payload: { completionId },
  });
  assert.equal(badProof.statusCode, 403);

  const huge = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/complete',
    headers: {
      origin: LOCAL_ORIGIN,
      cookie: ctx.cookie,
      'content-type': 'application/json',
      'x-csrf-token': ctx.token,
    },
    payload: JSON.stringify({ completionId, pad: 'a'.repeat(40_000) }),
  });
  assert.equal(huge.statusCode, 413);

  // Live session on sign_in completion -> 409 GOOGLE_SESSION_CHANGED.
  const user = store.addUser({ email: 'active@example.com' });
  const secret = 's'.repeat(43);
  seedSession(store, user, secret);
  const sessionConflict = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/complete',
    headers: {
      origin: LOCAL_ORIGIN,
      cookie: `scrapy-session-local=${secret}`,
      'content-type': 'application/json',
      'x-csrf-token': csrfProof(secret, 'session'),
    },
    payload: { completionId },
  });
  assert.equal(sessionConflict.statusCode, 409);
  assert.equal(readError(sessionConflict).error.code, 'GOOGLE_SESSION_CHANGED');

  // After 60 seconds, the completion expires -> 400 GOOGLE_FLOW_INVALID.
  clock.now = new Date(NOW.getTime() + 60 * 1000);
  const expiredCompletion = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/complete',
    headers: {
      origin: LOCAL_ORIGIN,
      cookie: ctx.cookie,
      'content-type': 'application/json',
      'x-csrf-token': ctx.token,
    },
    payload: { completionId },
  });
  assert.equal(expiredCompletion.statusCode, 400);
  assert.equal(readError(expiredCompletion).error.code, 'GOOGLE_FLOW_INVALID');

  // After 30 minutes, the browser context itself is expired -> 403.
  clock.now = new Date(NOW.getTime() + 30 * 60 * 1000);
  const expiredContext = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/complete',
    headers: {
      origin: LOCAL_ORIGIN,
      cookie: ctx.cookie,
      'content-type': 'application/json',
      'x-csrf-token': ctx.token,
    },
    payload: { completionId },
  });
  assert.equal(expiredContext.statusCode, 403);
  const expiredError = readError(expiredContext);
  assert.equal(expiredError.error.message, 'Browser context expired');

  await app.close();
});
