import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FastifyReply, FastifyRequest } from 'fastify';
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

function request(
  headers: Record<string, string | string[] | undefined> = {},
): FastifyRequest {
  return { headers } as unknown as FastifyRequest;
}

function reply(): {
  reply: FastifyReply;
  headers: Map<string, string | string[]>;
} {
  const headers = new Map<string, string | string[]>();
  const fake = {
    getHeader(name: string) {
      return headers.get(name.toLowerCase());
    },
    header(name: string, value: string | string[]) {
      headers.set(name.toLowerCase(), value);
      return fake;
    },
  } as unknown as FastifyReply;
  return { reply: fake, headers };
}

function guardFor(resolved: ResolvedSession | null) {
  return createSessionGuard({
    config: CONFIG,
    resolver: {
      async resolve(secret) {
        return secret === SECRET ? resolved : null;
      },
    },
  });
}

const RESOLVED: ResolvedSession = { user: USER, session: SESSION };

test('hasRequestCookie distinguishes absent, present, and duplicate names', () => {
  assert.equal(hasRequestCookie(request(), 'scrapy-session-local'), false);
  assert.equal(
    hasRequestCookie(
      request({ cookie: `scrapy-session-local=${SECRET}` }),
      'scrapy-session-local',
    ),
    true,
  );
  assert.equal(
    hasRequestCookie(
      request({ cookie: `scrapy-session-local=${SECRET}=` }),
      'scrapy-session-local',
    ),
    true,
  );
  assert.equal(
    hasRequestCookie(
      request({ cookie: 'scrapy-session-locality=x' }),
      'scrapy-session-local',
    ),
    false,
  );
});

test('optional resolution populates auth for a valid cookie and stays null otherwise', async () => {
  const valid = request({ cookie: `scrapy-session-local=${SECRET}` });
  const validReply = reply();
  await guardFor(RESOLVED).optional(valid, validReply.reply);
  assert.deepEqual(valid.auth, { user: USER, session: SESSION });
  assert.equal(validReply.headers.size, 0);

  const anonymous = request();
  await guardFor(RESOLVED).optional(anonymous, reply().reply);
  assert.equal(anonymous.auth, null);
});

test('optional resolution clears a stale cookie without throwing', async () => {
  for (const cookie of [
    'scrapy-session-local=short',
    `scrapy-session-local=${'b'.repeat(43)}`,
    `scrapy-session-local=${SECRET}; scrapy-session-local=${SECRET}`,
  ]) {
    const stale = request({ cookie });
    const fake = reply();
    await guardFor(RESOLVED).optional(stale, fake.reply);
    assert.equal(stale.auth, null);
    const cleared = fake.headers.get('set-cookie');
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
    const fake = reply();
    await assert.rejects(
      () =>
        guardFor(null).required(request(cookie ? { cookie } : {}), fake.reply),
      (error: unknown) =>
        error instanceof Error &&
        'statusCode' in error &&
        error.statusCode === 401 &&
        'code' in error &&
        error.code === 'UNAUTHORIZED' &&
        error.message === 'Authentication required',
      String(cookie),
    );
    if (cookie === undefined) {
      assert.equal(fake.headers.has('set-cookie'), false);
    } else {
      assert.match(
        String(fake.headers.get('set-cookie')),
        /scrapy-session-local=;/,
      );
    }
  }
});

test('a bearer token is never accepted as a session', async () => {
  const jwt = request({ authorization: 'Bearer header.payload.signature' });
  await assert.rejects(() => guardFor(RESOLVED).required(jwt, reply().reply));
  assert.equal(jwt.auth, undefined);
});

test('X-Session-Id must match the resolved session when present', () => {
  const matching = request({ 'x-session-id': 'session-1' });
  matching.auth = RESOLVED;
  assert.doesNotThrow(() => assertSessionId(matching));

  const absent = request();
  absent.auth = RESOLVED;
  assert.doesNotThrow(() => assertSessionId(absent));

  for (const value of ['session-2', ['session-1', 'session-2']]) {
    const mismatch = request({ 'x-session-id': value });
    mismatch.auth = RESOLVED;
    assert.throws(
      () => assertSessionId(mismatch),
      (error: unknown) =>
        error instanceof Error &&
        'statusCode' in error &&
        error.statusCode === 401 &&
        'code' in error &&
        error.code === 'UNAUTHORIZED' &&
        error.message === 'Session changed',
    );
  }

  const anonymous = request({ 'x-session-id': 'session-1' });
  assert.throws(() => assertSessionId(anonymous));
});
