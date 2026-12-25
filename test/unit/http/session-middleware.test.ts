import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  ResolvedSession,
  User,
  UserSession,
} from '../../../src/db/service/types.ts';
import {
  assertSessionId,
  createSessionGuard,
  hasRequestCookie,
} from '../../../src/http/session-middleware.ts';
import { createTestAuthConfig } from '../../fixtures/config.ts';
import { runWithFastify } from '../../helpers/fastify-stub.ts';

const NOW = new Date('2026-12-09T10:00:00.000Z');
const SECRET = 'a'.repeat(43);
const CONFIG = createTestAuthConfig({ appOrigin: 'http://localhost:5173' });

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

function guardFor(resolved: ResolvedSession | null) {
  return createSessionGuard({
    config: CONFIG,
    resolver: {
      resolve(secret) {
        return Promise.resolve(secret === SECRET ? resolved : null);
      },
    },
  });
}

const RESOLVED: ResolvedSession = { user: USER, session: SESSION };

test('hasRequestCookie distinguishes absent, present, and duplicate names', async () => {
  const cases: Array<[{ [key: string]: string }, boolean]> = [
    [{}, false],
    [{ cookie: `scrapy-session-local=${SECRET}` }, true],
    [{ cookie: `scrapy-session-local=${SECRET}=` }, true],
    [{ cookie: 'scrapy-session-locality=x' }, false],
  ];
  for (const [headers, expected] of cases) {
    const { result, error } = await runWithFastify({ headers }, (request) =>
      hasRequestCookie(request, 'scrapy-session-local'),
    );
    assert.equal(error, undefined);
    assert.equal(result, expected);
  }
});

test('optional resolution populates auth for a valid cookie and stays null otherwise', async () => {
  const valid = await runWithFastify(
    { headers: { cookie: `scrapy-session-local=${SECRET}` } },
    async (request, reply) => {
      await guardFor(RESOLVED).optional(request, reply);
      return request.auth;
    },
  );
  assert.equal(valid.error, undefined);
  assert.deepEqual(valid.result, { user: USER, session: SESSION });
  assert.equal(valid.response.headers['set-cookie'], undefined);

  const anonymous = await runWithFastify({}, async (request, reply) => {
    await guardFor(RESOLVED).optional(request, reply);
    return request.auth;
  });
  assert.equal(anonymous.error, undefined);
  assert.equal(anonymous.result, null);
});

test('optional resolution clears a stale cookie without throwing', async () => {
  for (const cookie of [
    'scrapy-session-local=short',
    `scrapy-session-local=${'b'.repeat(43)}`,
    `scrapy-session-local=${SECRET}; scrapy-session-local=${SECRET}`,
  ]) {
    const stale = await runWithFastify(
      { headers: { cookie } },
      async (request, reply) => {
        await guardFor(RESOLVED).optional(request, reply);
        return request.auth;
      },
    );
    assert.equal(stale.error, undefined);
    assert.equal(stale.result, null);
    const cleared = stale.response.headers['set-cookie'];
    assert.ok(cleared, cookie);
    assert.match(String(cleared), /scrapy-session-local=;/);
  }
});

test('required resolution rejects missing, malformed, expired, and duplicate cookies', async () => {
  for (const cookie of [
    undefined,
    'scrapy-session-local=short',
    `scrapy-session-local=${SECRET}`,
    `scrapy-session-local=${SECRET}; scrapy-session-local=${SECRET}`,
  ]) {
    const res = await runWithFastify(
      { headers: cookie ? { cookie } : {} },
      (request, reply) => guardFor(null).required(request, reply),
    );
    const error = res.error;
    assert.ok(
      error instanceof Error &&
        'statusCode' in error &&
        error.statusCode === 401 &&
        'code' in error &&
        error.code === 'UNAUTHORIZED' &&
        error.message === 'Authentication required',
      String(cookie),
    );
    if (cookie === undefined) {
      assert.equal(res.response.headers['set-cookie'], undefined);
    } else {
      assert.match(
        String(res.response.headers['set-cookie']),
        /scrapy-session-local=;/,
      );
    }
  }
});

test('a bearer token is never accepted as a session', async () => {
  const res = await runWithFastify(
    { headers: { authorization: 'Bearer header.payload.signature' } },
    (request, reply) => guardFor(RESOLVED).required(request, reply),
  );
  assert.ok(res.error);
});

test('X-Session-Id must match the resolved session when present', async () => {
  const matching = await runWithFastify(
    { headers: { 'x-session-id': 'session-1' } },
    (request) => {
      request.auth = RESOLVED;
      assertSessionId(request);
    },
  );
  assert.equal(matching.error, undefined);

  const absent = await runWithFastify({}, (request) => {
    request.auth = RESOLVED;
    assertSessionId(request);
  });
  assert.equal(absent.error, undefined);

  for (const value of ['session-2', ['session-1', 'session-2']]) {
    const mismatch = await runWithFastify(
      { headers: { 'x-session-id': value } },
      (request) => {
        request.auth = RESOLVED;
        assertSessionId(request);
      },
    );
    const error = mismatch.error;
    assert.ok(
      error instanceof Error &&
        'statusCode' in error &&
        error.statusCode === 401 &&
        'code' in error &&
        error.code === 'UNAUTHORIZED' &&
        error.message === 'Session changed',
    );
  }

  const anonymous = await runWithFastify(
    { headers: { 'x-session-id': 'session-1' } },
    (request) => {
      assertSessionId(request);
    },
  );
  assert.ok(anonymous.error);
});
