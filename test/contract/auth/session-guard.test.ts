import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';

import { csrfProof } from '../../../src/auth/csrf.ts';
import type {
  ResolvedSession,
  User,
  UserSession,
} from '../../../src/db/service/types.ts';
import { createCsrfGuard } from '../../../src/http/csrf-middleware.ts';
import { errorBody, mapError } from '../../../src/http/errors.ts';
import {
  createSessionGuard,
  type SessionGuard,
} from '../../../src/http/session-middleware.ts';
import { createTestAuthConfig } from '../../fixtures/config.ts';
import { readError, readJson } from '../../helpers/assert.ts';

const ErrorWithRequestIdSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
  requestId: z.string(),
});
const ProtectedSchema = z.object({
  userId: z.string().optional(),
  sessionId: z.string().optional(),
});
const MaybeSchema = z.object({ authenticated: z.boolean() });
const MutateSchema = z.object({
  ok: z.boolean(),
  sessionId: z.string().optional(),
});

function headerText(value: string | string[] | number | undefined): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.join(', ');
  return '';
}

const NOW = new Date('2026-12-09T10:00:00.000Z');
const SECRET = 'a'.repeat(43);
const OTHER_SECRET = 'b'.repeat(43);
const CONFIG = createTestAuthConfig({ appOrigin: 'http://localhost:5173' });
const ORIGIN = 'http://localhost:5173';

const USER: User = {
  id: 'user-1',
  email: 'dev@example.com',
  tierId: 'free',
  passwordHash: null,
  securityVersion: 0,
  googleLinkRevision: 0,
  fullName: null,
  avatarUrl: null,
  createdAt: NOW,
  updatedAt: NOW,
};

const SESSION: UserSession = {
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
};

const RESOLVED: ResolvedSession = { user: USER, session: SESSION };

let app: FastifyInstance;
let guard: SessionGuard;
let csrf: ReturnType<typeof createCsrfGuard>;

before(async () => {
  guard = createSessionGuard({
    config: CONFIG,
    resolver: {
      resolve(secret) {
        return Promise.resolve(secret === SECRET ? RESOLVED : null);
      },
    },
  });
  csrf = createCsrfGuard(CONFIG);
  app = Fastify({ logger: false });
  app.decorateRequest('auth', null);
  app.setErrorHandler((error, request, reply) => {
    const mapped = mapError(error);
    return reply.code(mapped.statusCode).send(errorBody(mapped, request.id));
  });

  app.get('/protected', { preHandler: [guard.required] }, (request) =>
    Promise.resolve({
      userId: request.auth?.user.id,
      sessionId: request.auth?.session.id,
    }),
  );
  app.get('/maybe', { preHandler: [guard.optional] }, (request) =>
    Promise.resolve({
      authenticated: request.auth !== null,
    }),
  );
  app.post(
    '/mutate',
    {
      preHandler: [
        guard.required,
        (request) =>
          Promise.resolve().then(() => {
            csrf.sessionMutation(request);
          }),
      ],
    },
    (request) =>
      Promise.resolve({ ok: true, sessionId: request.auth?.session.id }),
  );
  app.post('/context-mutate', (request) => {
    csrf.origin(request);
    csrf.contextProof(request, OTHER_SECRET);
    return Promise.resolve({ ok: true });
  });

  await app.ready();
});

after(async () => {
  await app.close();
});

function sessionCookie(secret = SECRET): string {
  return `scrapy-session-local=${secret}`;
}

test('a valid cookie resolves the session for handlers', async () => {
  const response = await app.inject({
    method: 'GET',
    url: '/protected',
    headers: { cookie: sessionCookie() },
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(readJson(response, ProtectedSchema), {
    userId: 'user-1',
    sessionId: 'session-1',
  });
});

test('missing, stale, expired, and duplicate cookies are 401', async () => {
  const cases: Array<Record<string, string>> = [
    {},
    { authorization: 'Bearer header.payload.signature' },
    { cookie: 'scrapy-session-local=short' },
    { cookie: sessionCookie(OTHER_SECRET) },
    { cookie: `${sessionCookie()}; ${sessionCookie()}` },
  ];

  for (const headers of cases) {
    const response = await app.inject({
      method: 'GET',
      url: '/protected',
      headers,
    });
    assert.equal(response.statusCode, 401, JSON.stringify(headers));
    const body = readJson(response, ErrorWithRequestIdSchema);
    assert.equal(body.error.code, 'UNAUTHORIZED');
    assert.equal(body.error.message, 'Authentication required');
    assert.ok(body.requestId);
    if (headers.cookie) {
      assert.match(
        headerText(response.headers['set-cookie']),
        /scrapy-session-local=;/,
      );
    } else {
      assert.equal(response.headers['set-cookie'], undefined);
    }
  }
});

test('the optional guard falls back to anonymous and clears a stale cookie', async () => {
  const anonymous = await app.inject({ method: 'GET', url: '/maybe' });
  assert.equal(anonymous.statusCode, 200);
  assert.deepEqual(readJson(anonymous, MaybeSchema), { authenticated: false });
  assert.equal(anonymous.headers['set-cookie'], undefined);

  const stale = await app.inject({
    method: 'GET',
    url: '/maybe',
    headers: { cookie: sessionCookie(OTHER_SECRET) },
  });
  assert.equal(stale.statusCode, 200);
  assert.deepEqual(readJson(stale, MaybeSchema), { authenticated: false });
  const staleCookie = headerText(stale.headers['set-cookie']);
  assert.match(staleCookie, /scrapy-session-local=;/);

  const valid = await app.inject({
    method: 'GET',
    url: '/maybe',
    headers: { cookie: sessionCookie() },
  });
  assert.deepEqual(readJson(valid, MaybeSchema), { authenticated: true });
});

test('authenticated mutations run session, origin, proof, JSON, then session id', async () => {
  const proof = csrfProof(SECRET, 'session');
  const base = {
    cookie: sessionCookie(),
    origin: ORIGIN,
    'content-type': 'application/json',
    'x-csrf-token': proof,
  };

  const ok = await app.inject({
    method: 'POST',
    url: '/mutate',
    headers: base,
    payload: '{}',
  });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(readJson(ok, MutateSchema), {
    ok: true,
    sessionId: 'session-1',
  });

  const baseWithoutOrigin: Record<string, string> = { ...base };
  delete baseWithoutOrigin.origin;
  const noOrigin = await app.inject({
    method: 'POST',
    url: '/mutate',
    headers: { ...baseWithoutOrigin, 'x-csrf-token': 'bad' },
    payload: '{}',
  });
  assert.equal(noOrigin.statusCode, 403);
  assert.equal(readError(noOrigin).error.message, 'Origin not allowed');

  const foreignOrigin = await app.inject({
    method: 'POST',
    url: '/mutate',
    headers: { ...base, origin: 'https://evil.example' },
    payload: '{}',
  });
  assert.equal(foreignOrigin.statusCode, 403);

  const badProof = await app.inject({
    method: 'POST',
    url: '/mutate',
    headers: { ...base, 'x-csrf-token': 'c'.repeat(43) },
    payload: '{}',
  });
  assert.equal(badProof.statusCode, 403);
  assert.equal(readError(badProof).error.message, 'Invalid CSRF proof');

  const wrongKind = await app.inject({
    method: 'POST',
    url: '/mutate',
    headers: { ...base, 'x-csrf-token': csrfProof(SECRET, 'context') },
    payload: '{}',
  });
  assert.equal(wrongKind.statusCode, 403);

  const nonJson = await app.inject({
    method: 'POST',
    url: '/mutate',
    headers: { ...base, 'content-type': 'text/plain' },
    payload: '{}',
  });
  assert.equal(nonJson.statusCode, 415);
  assert.equal(readError(nonJson).error.code, 'UNSUPPORTED_MEDIA_TYPE');

  const wrongSession = await app.inject({
    method: 'POST',
    url: '/mutate',
    headers: { ...base, 'x-session-id': 'session-2' },
    payload: '{}',
  });
  assert.equal(wrongSession.statusCode, 401);
  assert.equal(readError(wrongSession).error.message, 'Session changed');

  const sameSession = await app.inject({
    method: 'POST',
    url: '/mutate',
    headers: { ...base, 'x-session-id': 'session-1' },
    payload: '{}',
  });
  assert.equal(sameSession.statusCode, 200);
});

test('context proofs are domain-separated from session proofs', async () => {
  const contextProof = csrfProof(OTHER_SECRET, 'context');
  const accepted = await app.inject({
    method: 'POST',
    url: '/context-mutate',
    headers: {
      origin: ORIGIN,
      'x-csrf-token': contextProof,
      'content-type': 'application/json',
    },
    payload: '{}',
  });
  assert.equal(accepted.statusCode, 200);

  const sessionKind = await app.inject({
    method: 'POST',
    url: '/context-mutate',
    headers: {
      origin: ORIGIN,
      'x-csrf-token': csrfProof(OTHER_SECRET, 'session'),
      'content-type': 'application/json',
    },
    payload: '{}',
  });
  assert.equal(sessionKind.statusCode, 403);
  assert.equal(readError(sessionKind).error.message, 'Invalid CSRF proof');
});
