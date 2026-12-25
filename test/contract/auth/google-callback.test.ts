import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { buildApp } from '../../../src/app.ts';
import { csrfProof } from '../../../src/auth/csrf.ts';
import { decryptPkceVerifier } from '../../../src/auth/google-attempts.ts';
import { GOOGLE_AUTH_ENDPOINT } from '../../../src/auth/google-oidc.ts';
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
import {
  createStubRedis,
  type TestAppRedis,
} from '../../helpers/store-stubs.ts';
import { FakeAuthStore } from './fake-store.ts';

const CsrfSchema = z.object({ token: z.string() });
const StartGoogleSchema = z.object({ authorizationUrl: z.string() });
const StatusSchema = z.object({ enabled: z.boolean() });

const NOW = new Date('2026-12-09T10:00:00.000Z');
const ORIGIN = 'http://localhost:5173';
const CLIENT_ID = 'test-google-client-id';
const FLOW_KEY = Buffer.alloc(32, 7);
const DAY = 24 * 60 * 60 * 1000;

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
}

async function harness(
  options: {
    store?: FakeAuthStore;
    redis?: TestAppRedis;
    fetch?: typeof fetch;
    jwks?: Awaited<ReturnType<typeof createGoogleTestAuthority>>['jwks'];
  } = {},
): Promise<Harness> {
  const clock = { now: NOW };
  const store = options.store ?? new FakeAuthStore();
  const transport = createMemoryTransport();
  const jwks = options.jwks ?? (await createGoogleTestAuthority()).jwks;

  const app = buildApp({
    config: createTestConfig({
      auth: createTestAuthConfig({
        appOrigin: ORIGIN,
        googleClientId: CLIENT_ID,
        googleOAuthFlowKey: FLOW_KEY,
      }),
    }),
    logger: createLoggerFactory({
      level: 'info',
      environment: 'test',
      version: 'test',
      transports: [transport],
    }).create(),
    serviceStore: store.toServiceStore(),
    redis: options.redis ?? OK_REDIS,
    now: () => clock.now,
    googleOidc: {
      jwks,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    },
  });
  await app.ready();
  return { app, store, logs: transport.records, clock };
}

async function bootstrapContext(app: FastifyInstance): Promise<{
  cookie: string;
  secret: string;
  token: string;
}> {
  const response = await app.inject({
    method: 'POST',
    url: '/v1/auth/csrf',
    headers: { origin: ORIGIN },
  });
  assert.equal(response.statusCode, 200);
  const rawCookie = headerText(response.headers['set-cookie']);
  const cookie = must(rawCookie.split(';')[0], 'expected context cookie');
  const secretMatch = /scrapy-context-local=([A-Za-z0-9_-]{43})/.exec(cookie);
  const secret = must(secretMatch?.[1], 'expected context cookie secret');
  return { cookie, secret, token: readJson(response, CsrfSchema).token };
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

test('GET /v1/auth/google/status always returns enabled true with no-store', async () => {
  const { app } = await harness();
  const response = await app.inject({
    method: 'GET',
    url: '/v1/auth/google/status',
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(readJson(response, StatusSchema), { enabled: true });
  assert.equal(response.headers['cache-control'], 'no-store');
  await app.close();
});

test('POST /v1/auth/google/start creates a sign_in attempt, caps at 3, and rejects invalid requests', async () => {
  const { app, store, clock } = await harness();
  const ctx = await bootstrapContext(app);

  const started = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/start',
    headers: {
      origin: ORIGIN,
      cookie: ctx.cookie,
      'content-type': 'application/json',
      'x-csrf-token': ctx.token,
    },
    payload: { purpose: 'sign_in' },
  });
  assert.equal(started.statusCode, 200);
  assert.equal(started.headers['cache-control'], 'no-store');
  const url = new URL(readJson(started, StartGoogleSchema).authorizationUrl);
  assert.equal(`${url.origin}${url.pathname}`, GOOGLE_AUTH_ENDPOINT);
  assert.equal(url.searchParams.get('client_id'), CLIENT_ID);
  assert.equal(
    url.searchParams.get('redirect_uri'),
    `${ORIGIN}/v1/auth/google/callback`,
  );
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('scope'), 'openid email profile');
  assert.equal(url.searchParams.get('prompt'), 'select_account');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  const state = must(url.searchParams.get('state'), 'expected OAuth state');
  const nonce = must(url.searchParams.get('nonce'), 'expected OAuth nonce');
  assert.match(state, /^[A-Za-z0-9_-]{43}$/);
  assert.match(nonce, /^[A-Za-z0-9_-]{43}$/);

  const stored = store.googleAttempts.get(digestSessionSecret(state));
  assert.ok(stored);
  assert.equal(stored.contextDigest, digestSessionSecret(ctx.secret));
  const decryptedVerifier = decryptPkceVerifier(
    must(stored.encryptedVerifier, 'expected encrypted PKCE verifier'),
    digestSessionSecret(state),
    FLOW_KEY,
  );
  assert.equal(
    createHash('sha256').update(decryptedVerifier, 'utf8').digest('base64url'),
    url.searchParams.get('code_challenge'),
  );

  // 2nd and 3rd attempts succeed; 4th is 429 GOOGLE_ATTEMPT_LIMIT.
  for (let i = 0; i < 2; i += 1) {
    const ok = await app.inject({
      method: 'POST',
      url: '/v1/auth/google/start',
      headers: {
        origin: ORIGIN,
        cookie: ctx.cookie,
        'content-type': 'application/json',
        'x-csrf-token': ctx.token,
      },
      payload: { purpose: 'sign_in' },
    });
    assert.equal(ok.statusCode, 200);
  }

  const fourth = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/start',
    headers: {
      origin: ORIGIN,
      cookie: ctx.cookie,
      'content-type': 'application/json',
      'x-csrf-token': ctx.token,
    },
    payload: { purpose: 'sign_in' },
  });
  assert.equal(fourth.statusCode, 429);
  assert.equal(readError(fourth).error.code, 'GOOGLE_ATTEMPT_LIMIT');

  // After 5 minutes those expired attempts no longer count.
  clock.now = new Date(NOW.getTime() + 5 * 60 * 1000);
  const afterExpiry = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/start',
    headers: {
      origin: ORIGIN,
      cookie: ctx.cookie,
      'content-type': 'application/json',
      'x-csrf-token': ctx.token,
    },
    payload: { purpose: 'sign_in' },
  });
  assert.equal(afterExpiry.statusCode, 200);

  // Validation, unknown fields, origin, proof, body limit, and media type checks.
  for (const payload of [
    {},
    { purpose: 'other' },
    { purpose: 'sign_in', extra: 1 },
  ]) {
    const bad = await app.inject({
      method: 'POST',
      url: '/v1/auth/google/start',
      headers: {
        origin: ORIGIN,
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
    url: '/v1/auth/google/start',
    headers: {
      origin: 'https://evil.example',
      cookie: ctx.cookie,
      'content-type': 'application/json',
      'x-csrf-token': ctx.token,
    },
    payload: { purpose: 'sign_in' },
  });
  assert.equal(badOrigin.statusCode, 403);

  const badProof = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/start',
    headers: {
      origin: ORIGIN,
      cookie: ctx.cookie,
      'content-type': 'application/json',
      'x-csrf-token': 'z'.repeat(43),
    },
    payload: { purpose: 'sign_in' },
  });
  assert.equal(badProof.statusCode, 403);

  const noContext = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/start',
    headers: {
      origin: ORIGIN,
      'content-type': 'application/json',
      'x-csrf-token': ctx.token,
    },
    payload: { purpose: 'sign_in' },
  });
  assert.equal(noContext.statusCode, 403);
  assert.equal(readError(noContext).error.message, 'Browser context expired');

  const huge = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/start',
    headers: {
      origin: ORIGIN,
      cookie: ctx.cookie,
      'content-type': 'application/json',
      'x-csrf-token': ctx.token,
    },
    payload: JSON.stringify({ purpose: 'sign_in', pad: 'a'.repeat(40_000) }),
  });
  assert.equal(huge.statusCode, 413);

  const nonJson = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/start',
    headers: {
      origin: ORIGIN,
      cookie: ctx.cookie,
      'content-type': 'text/plain',
      'x-csrf-token': ctx.token,
    },
    payload: JSON.stringify({ purpose: 'sign_in' }),
  });
  assert.equal(nonJson.statusCode, 415);

  await app.close();
});

test('POST /v1/auth/google/start enforces live session rules for sign_in and link', async () => {
  const { app, store } = await harness();
  const user = store.addUser({
    email: 'dev@example.com',
    googleLinkRevision: 2,
  });
  const secret = 's'.repeat(43);
  const session = seedSession(store, user, secret);
  const sessionCookie = `scrapy-session-local=${secret}`;
  const sessionProof = csrfProof(secret, 'session');

  // sign_in with a live session fails with 409 GOOGLE_SESSION_CHANGED (even with stale context proof).
  const conflict = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/start',
    headers: {
      origin: ORIGIN,
      cookie: sessionCookie,
      'content-type': 'application/json',
      'x-csrf-token': 'z'.repeat(43),
    },
    payload: { purpose: 'sign_in' },
  });
  assert.equal(conflict.statusCode, 409);
  assert.equal(readError(conflict).error.code, 'GOOGLE_SESSION_CHANGED');

  // link without session is 401.
  const anonLink = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/start',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    payload: { purpose: 'link' },
  });
  assert.equal(anonLink.statusCode, 401);

  // link with mismatched X-Session-Id is 401.
  const wrongSession = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/start',
    headers: {
      origin: ORIGIN,
      cookie: sessionCookie,
      'content-type': 'application/json',
      'x-csrf-token': sessionProof,
      'x-session-id': 'other-session-id',
    },
    payload: { purpose: 'link' },
  });
  assert.equal(wrongSession.statusCode, 401);

  // link with valid session, proof, and X-Session-Id binds sessionId + googleLinkRevision.
  const linkedStart = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/start',
    headers: {
      origin: ORIGIN,
      cookie: sessionCookie,
      'content-type': 'application/json',
      'x-csrf-token': sessionProof,
      'x-session-id': session.id,
    },
    payload: { purpose: 'link' },
  });
  assert.equal(linkedStart.statusCode, 200);
  const state = must(
    new URL(
      readJson(linkedStart, StartGoogleSchema).authorizationUrl,
    ).searchParams.get('state'),
    'expected OAuth state',
  );
  const attempt = must(
    store.googleAttempts.get(digestSessionSecret(state)),
    'expected google attempt',
  );
  assert.equal(attempt.sessionId, session.id);
  assert.equal(attempt.linkRevision, 2);

  await app.close();
});

test('POST /v1/auth/google/start honors the 12/min Redis write limiter and fails closed', async () => {
  for (const [redis, status, code] of [
    [DENYING_REDIS, 429, 'RATE_LIMIT_EXCEEDED'],
    [BROKEN_REDIS, 503, 'SERVICE_UNAVAILABLE'],
  ] as const) {
    const { app, store } = await harness({ redis });
    const ctx = await bootstrapContext(app);
    const response = await app.inject({
      method: 'POST',
      url: '/v1/auth/google/start',
      headers: {
        origin: ORIGIN,
        cookie: ctx.cookie,
        'content-type': 'application/json',
        'x-csrf-token': ctx.token,
      },
      payload: { purpose: 'sign_in' },
    });
    assert.equal(response.statusCode, status);
    assert.equal(readError(response).error.code, code);
    assert.equal(store.googleAttempts.size, 0);
    await app.close();
  }
});

test('GET /v1/auth/google/callback exchanges code, verifies ID token, publishes completion, and redirects 303 without leaking secrets', async () => {
  const authority = await createGoogleTestAuthority();
  const store = new FakeAuthStore();
  const linkedUser = store.addUser({
    email: 'existing@example.com',
    googleLinkRevision: 4,
  });
  store.addGoogleIdentity(linkedUser.id, 'sub-existing');

  const nonceState = { expected: '' };
  const fetchToken: typeof fetch = async (_url, init) => {
    const form = readFormBody(init);
    assert.equal(form.get('code'), 'raw-oauth-code-secret');
    const idToken = await authority.signIdToken({
      iss: 'https://accounts.google.com',
      aud: CLIENT_ID,
      azp: CLIENT_ID,
      sub: 'sub-existing',
      nonce: nonceState.expected,
      exp: Math.floor(NOW.getTime() / 1000) + 300,
      email: 'existing@example.com',
      email_verified: true,
      name: 'Existing User',
    });
    return createJsonFetchResponse(200, {
      id_token: idToken,
      access_token: 'discarded-access-token',
    });
  };
  const { app, logs } = await harness({
    store,
    jwks: authority.jwks,
    fetch: fetchToken,
  });

  const ctx = await bootstrapContext(app);
  const start = await app.inject({
    method: 'POST',
    url: '/v1/auth/google/start',
    headers: {
      origin: ORIGIN,
      cookie: ctx.cookie,
      'content-type': 'application/json',
      'x-csrf-token': ctx.token,
    },
    payload: { purpose: 'sign_in' },
  });
  const authUrl = new URL(readJson(start, StartGoogleSchema).authorizationUrl);
  const state = must(authUrl.searchParams.get('state'), 'expected OAuth state');
  nonceState.expected = must(
    authUrl.searchParams.get('nonce'),
    'expected OAuth nonce',
  );

  const callback = await app.inject({
    method: 'GET',
    url: `/v1/auth/google/callback?state=${encodeURIComponent(state)}&code=raw-oauth-code-secret`,
    headers: { cookie: ctx.cookie },
  });
  assert.equal(callback.statusCode, 303);
  assert.equal(callback.headers['cache-control'], 'no-store');
  assert.equal(callback.headers['referrer-policy'], 'no-referrer');
  const location = headerText(callback.headers.location);
  const match = /^\/auth\/complete#completionId=([A-Za-z0-9_-]{43})$/.exec(
    location,
  );
  assert.ok(match, location);
  const completionId = must(match[1], 'expected completionId');

  // Verifier & nonce are nulled; completion proof records observedLink.
  const attempt = must(
    store.googleAttempts.get(digestSessionSecret(state)),
    'expected stored attempt',
  );
  assert.equal(attempt.nonce, null);
  assert.equal(attempt.encryptedVerifier, null);
  assert.equal(attempt.completionDigest, digestSessionSecret(completionId));
  assert.deepEqual(attempt.completionProof?.observedLink, {
    userId: linkedUser.id,
    revision: 4,
  });

  // Replaying the same state redirects to /signin?google=retry.
  const replay = await app.inject({
    method: 'GET',
    url: `/v1/auth/google/callback?state=${encodeURIComponent(state)}&code=raw-oauth-code-secret`,
    headers: { cookie: ctx.cookie },
  });
  assert.equal(replay.statusCode, 303);
  assert.equal(replay.headers.location, '/signin?google=retry');

  // Secrets must never appear in log output.
  const serializedLogs = JSON.stringify(logs);
  for (const secret of [
    state,
    nonceState.expected,
    completionId,
    'raw-oauth-code-secret',
    'discarded-access-token',
  ]) {
    assert.equal(
      serializedLogs.includes(secret),
      false,
      `Secret leaked in logs: ${secret}`,
    );
  }

  await app.close();
});

test('GET /v1/auth/google/callback supports link purpose and maps cancel/retry/unavailable to the right page', async () => {
  const authority = await createGoogleTestAuthority();
  const modeState: { mode: 'ok' | 'invalid_grant' | 'outage'; nonce: string } =
    {
      mode: 'ok',
      nonce: '',
    };

  const store = new FakeAuthStore();
  const user = store.addUser({ email: 'linker@example.com' });
  const sessionSecret = 't'.repeat(43);
  seedSession(store, user, sessionSecret);

  const fetchLink: typeof fetch = async () => {
    if (modeState.mode === 'invalid_grant') {
      return createJsonFetchResponse(400, { error: 'invalid_grant' });
    }
    if (modeState.mode === 'outage') {
      return createJsonFetchResponse(500, { error: 'internal_error' });
    }
    const idToken = await authority.signIdToken({
      iss: 'https://accounts.google.com',
      aud: CLIENT_ID,
      sub: 'sub-link-new',
      nonce: modeState.nonce,
      exp: Math.floor(NOW.getTime() / 1000) + 300,
      email_verified: true,
      email: 'linker@example.com',
    });
    return createJsonFetchResponse(200, { id_token: idToken });
  };
  const { app } = await harness({
    store,
    jwks: authority.jwks,
    fetch: fetchLink,
  });

  async function startLink(): Promise<string> {
    const start = await app.inject({
      method: 'POST',
      url: '/v1/auth/google/start',
      headers: {
        origin: ORIGIN,
        cookie: `scrapy-session-local=${sessionSecret}`,
        'content-type': 'application/json',
        'x-csrf-token': csrfProof(sessionSecret, 'session'),
      },
      payload: { purpose: 'link' },
    });
    assert.equal(start.statusCode, 200);
    const url = new URL(readJson(start, StartGoogleSchema).authorizationUrl);
    modeState.nonce = must(url.searchParams.get('nonce'), 'expected nonce');
    return must(url.searchParams.get('state'), 'expected state');
  }

  const stateOk = await startLink();
  const cbOk = await app.inject({
    method: 'GET',
    url: `/v1/auth/google/callback?state=${encodeURIComponent(stateOk)}&code=good`,
    headers: { cookie: `scrapy-session-local=${sessionSecret}` },
  });
  assert.equal(cbOk.statusCode, 303);
  assert.match(
    headerText(cbOk.headers.location),
    /^\/auth\/complete#completionId=[A-Za-z0-9_-]{43}&purpose=link$/,
  );

  // access_denied without code -> canceled on /account, and deletes the attempt.
  const stateCanceled = await startLink();
  const cbCanceled = await app.inject({
    method: 'GET',
    url: `/v1/auth/google/callback?state=${encodeURIComponent(stateCanceled)}&error=access_denied`,
    headers: { cookie: `scrapy-session-local=${sessionSecret}` },
  });
  assert.equal(cbCanceled.statusCode, 303);
  assert.equal(cbCanceled.headers.location, '/account?google=canceled');
  assert.equal(
    store.googleAttempts.has(digestSessionSecret(stateCanceled)),
    false,
  );

  // invalid_grant -> retry on /account and deletes the attempt.
  modeState.mode = 'invalid_grant';
  const stateGrant = await startLink();
  const cbGrant = await app.inject({
    method: 'GET',
    url: `/v1/auth/google/callback?state=${encodeURIComponent(stateGrant)}&code=bad-grant`,
    headers: { cookie: `scrapy-session-local=${sessionSecret}` },
  });
  assert.equal(cbGrant.statusCode, 303);
  assert.equal(cbGrant.headers.location, '/account?google=retry');
  assert.equal(
    store.googleAttempts.has(digestSessionSecret(stateGrant)),
    false,
  );

  // Provider 5xx -> unavailable on /account.
  modeState.mode = 'outage';
  const stateOutage = await startLink();
  const cbOutage = await app.inject({
    method: 'GET',
    url: `/v1/auth/google/callback?state=${encodeURIComponent(stateOutage)}&code=any`,
    headers: { cookie: `scrapy-session-local=${sessionSecret}` },
  });
  assert.equal(cbOutage.statusCode, 303);
  assert.equal(cbOutage.headers.location, '/account?google=unavailable');

  // Missing binding / bad state -> /signin?google=retry.
  const noBinding = await app.inject({
    method: 'GET',
    url: '/v1/auth/google/callback?state=invalid&error=access_denied',
  });
  assert.equal(noBinding.statusCode, 303);
  assert.equal(noBinding.headers.location, '/signin?google=retry');

  await app.close();
});
