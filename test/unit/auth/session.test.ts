import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  deviceLabelForUserAgent,
  digestSessionSecret,
  generateSessionSecret,
  isSessionSecret,
  nextRenewalAt,
  renewedIdleExpiry,
  SESSION_ABSOLUTE_MS,
  SESSION_IDLE_MS,
  SESSION_RENEWAL_THROTTLE_MS,
  SessionService,
  type SessionStore,
  sessionTimes,
  shouldRenew,
} from '../../../src/auth/session.ts';
import type {
  NewSession,
  ResolvedSession,
  User,
  UserSession,
} from '../../../src/db/service/types.ts';
import { must } from '../../helpers/assert.ts';

const NOW = new Date('2026-12-09T10:00:00.000Z');

function makeUser(): User {
  return {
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
}

function makeSession(overrides: Partial<UserSession> = {}): UserSession {
  return {
    id: 'session-1',
    userId: 'user-1',
    securityVersion: 0,
    signInMethod: 'password',
    createdAt: NOW,
    lastActivityAt: NOW,
    idleExpiresAt: new Date(NOW.getTime() + SESSION_IDLE_MS),
    absoluteExpiresAt: new Date(NOW.getTime() + SESSION_ABSOLUTE_MS),
    revokedAt: null,
    revocationReason: null,
    deviceLabel: 'Windows',
    ...overrides,
  };
}

function fakeStore(overrides: Partial<SessionStore> = {}): SessionStore {
  return {
    createSession: (input: NewSession) =>
      Promise.resolve(
        makeSession({
          userId: input.userId,
          securityVersion: input.securityVersion,
          signInMethod: input.signInMethod,
          createdAt: input.createdAt,
          lastActivityAt: input.lastActivityAt,
          idleExpiresAt: input.idleExpiresAt,
          absoluteExpiresAt: input.absoluteExpiresAt,
          deviceLabel: input.deviceLabel,
        }),
      ),
    resolveSession: () => Promise.resolve(null),
    renewSession: () => Promise.resolve(null),
    revokeSession: () => Promise.resolve('revoked'),
    revokeAllSessions: () => Promise.resolve(),
    listLiveSessions: () => Promise.resolve([]),
    ...overrides,
  };
}

test('session secrets are 32 random bytes as 43 base64url characters', () => {
  const first = generateSessionSecret();
  const second = generateSessionSecret();
  assert.equal(first.length, 43);
  assert.match(first, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(isSessionSecret(first), true);
  assert.notEqual(first, second);
  assert.equal(isSessionSecret('x'.repeat(42)), false);
  assert.equal(isSessionSecret(`${'x'.repeat(42)}=`), false);
});

test('only the SHA-256 hex digest is stored', () => {
  const secret = 'a'.repeat(43);
  const digest = digestSessionSecret(secret);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(digest, digestSessionSecret(secret));
  assert.notEqual(digest, secret);
});

test('idle, absolute, and renewal windows match the spec', () => {
  assert.equal(SESSION_IDLE_MS, 7 * 24 * 60 * 60 * 1000);
  assert.equal(SESSION_ABSOLUTE_MS, 30 * 24 * 60 * 60 * 1000);
  assert.equal(SESSION_RENEWAL_THROTTLE_MS, 5 * 60 * 1000);

  const times = sessionTimes(NOW);
  assert.equal(times.createdAt, NOW);
  assert.equal(times.lastActivityAt, NOW);
  assert.equal(
    times.idleExpiresAt.getTime(),
    NOW.getTime() + 7 * 24 * 60 * 60 * 1000,
  );
  assert.equal(
    times.absoluteExpiresAt.getTime(),
    NOW.getTime() + 30 * 24 * 60 * 60 * 1000,
  );
  assert.equal(nextRenewalAt(NOW).getTime(), NOW.getTime() + 5 * 60 * 1000);
});

test('renewal throttle starts at five minutes', () => {
  assert.equal(
    shouldRenew(NOW, new Date(NOW.getTime() + 4 * 60 * 1000 + 59_999)),
    false,
  );
  assert.equal(shouldRenew(NOW, new Date(NOW.getTime() + 5 * 60 * 1000)), true);
  assert.equal(
    renewedIdleExpiry(
      new Date(NOW.getTime() + 29 * 24 * 60 * 60 * 1000),
      new Date(NOW.getTime() + 30 * 24 * 60 * 60 * 1000),
    ).getTime(),
    NOW.getTime() + 30 * 24 * 60 * 60 * 1000,
  );
});

test('device labels map the supported platforms and default safely', () => {
  const cases: Array<[string | undefined, string]> = [
    [undefined, 'Unknown'],
    ['', 'Unknown'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Windows'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)', 'macOS'],
    ['Mozilla/5.0 (X11; Linux x86_64)', 'Linux'],
    ['Mozilla/5.0 (Linux; Android 14; Pixel 8)', 'Android'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)', 'iPhone'],
    ['Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)', 'iPad'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Mobile/15E148', 'iPad'],
    ['curl/8.0', 'Other'],
  ];
  for (const [userAgent, label] of cases) {
    assert.equal(deviceLabelForUserAgent(userAgent), label, userAgent);
  }
});

test('issue generates a secret and persists only its digest with the session policy', async () => {
  const state: { captured: NewSession | undefined } = { captured: undefined };
  const service = new SessionService(
    fakeStore({
      createSession: (input) => {
        state.captured = input;
        return Promise.resolve(
          makeSession({
            userId: input.userId,
            deviceLabel: input.deviceLabel,
          }),
        );
      },
    }),
    () => NOW,
  );

  const issued = await service.issue({
    userId: 'user-1',
    securityVersion: 4,
    signInMethod: 'google',
    userAgent: 'Mozilla/5.0 (iPhone)',
  });

  assert.equal(issued.secret.length, 43);
  const captured = must(state.captured, 'expected captured session');
  assert.equal(captured.secretDigest, digestSessionSecret(issued.secret));
  assert.notEqual(captured.secretDigest, issued.secret);
  assert.equal(captured.securityVersion, 4);
  assert.equal(captured.signInMethod, 'google');
  assert.equal(captured.deviceLabel, 'iPhone');
  assert.equal(
    captured.idleExpiresAt.getTime(),
    NOW.getTime() + SESSION_IDLE_MS,
  );
  assert.equal(
    captured.absoluteExpiresAt.getTime(),
    NOW.getTime() + SESSION_ABSOLUTE_MS,
  );
});

test('resolve rejects malformed secrets without touching the store', async () => {
  let calls = 0;
  const service = new SessionService(
    fakeStore({
      resolveSession: () => {
        calls += 1;
        return Promise.resolve({ session: makeSession(), user: makeUser() });
      },
    }),
    () => NOW,
  );

  assert.equal(await service.resolve('short'), null);
  assert.equal(calls, 0);

  const resolved = await service.resolve('a'.repeat(43));
  assert.equal(calls, 1);
  assert.equal(resolved?.user.id, 'user-1');
});

test('renew skips the write under the five-minute throttle', async () => {
  let calls = 0;
  const session = makeSession({
    lastActivityAt: new Date(NOW.getTime() - 60_000),
  });
  const service = new SessionService(
    fakeStore({
      renewSession: () => {
        calls += 1;
        return Promise.resolve(session);
      },
    }),
    () => NOW,
  );

  const result = must(await service.renew(session), 'expected renewal result');
  assert.equal(result.extended, false);
  assert.equal(result.session, session);
  assert.equal(calls, 0);
});

test('renew writes at the throttle and caps idle expiry at the absolute deadline', async () => {
  const nearAbsolute = makeSession({
    lastActivityAt: new Date(NOW.getTime() - 5 * 60 * 1000),
    absoluteExpiresAt: new Date(NOW.getTime() + 60_000),
  });
  const state: {
    captured: { id: string; now: Date; idle: Date } | undefined;
  } = { captured: undefined };
  const service = new SessionService(
    fakeStore({
      renewSession: (id, now, idleExpiresAt) => {
        state.captured = { id, now, idle: idleExpiresAt };
        return Promise.resolve({
          ...nearAbsolute,
          lastActivityAt: now,
          idleExpiresAt,
        });
      },
    }),
    () => NOW,
  );

  const result = await service.renew(nearAbsolute);
  assert.equal(result?.extended, true);
  assert.deepEqual(state.captured, {
    id: 'session-1',
    now: NOW,
    idle: nearAbsolute.absoluteExpiresAt,
  });
});

test('renew returns null when the session was revoked before the write', async () => {
  const session = makeSession({
    lastActivityAt: new Date(NOW.getTime() - 5 * 60 * 1000),
  });
  const service = new SessionService(
    fakeStore({
      renewSession: () => Promise.resolve(null),
    }),
    () => NOW,
  );
  assert.equal(await service.renew(session), null);
});

test('revoke and list use the current session and clock', async () => {
  const calls: Array<[string, string, string, Date]> = [];
  const session = makeSession();
  const service = new SessionService(
    fakeStore({
      revokeSession: (id, userId, reason, now) => {
        calls.push([id, userId, reason, now]);
        return Promise.resolve('revoked');
      },
      listLiveSessions: (userId, now) => {
        assert.equal(userId, 'user-1');
        assert.equal(now, NOW);
        return Promise.resolve([session]);
      },
    }),
    () => NOW,
  );

  assert.equal(await service.revokeCurrent(session), 'revoked');
  assert.deepEqual(calls, [['session-1', 'user-1', 'sign_out', NOW]]);
  assert.deepEqual(await service.list('user-1'), [session]);
});

test('revokeAll bumps the security version through the store', async () => {
  let captured: [string, string, Date] | undefined;
  const service = new SessionService(
    fakeStore({
      revokeAllSessions: (userId, reason, now) => {
        captured = [userId, reason, now];
        return Promise.resolve();
      },
    }),
    () => NOW,
  );
  await service.revokeAll('user-1', 'password_change');
  assert.deepEqual(captured, ['user-1', 'password_change', NOW]);
});

test('a resolved session carries the version-checked user', async () => {
  const session = makeSession({ securityVersion: 2 });
  const user = { ...makeUser(), securityVersion: 2 };
  const service = new SessionService(
    fakeStore({
      resolveSession: () =>
        Promise.resolve({ session, user } satisfies ResolvedSession),
    }),
    () => NOW,
  );

  const resolved = must(
    await service.resolve('b'.repeat(43)),
    'expected resolved session',
  );
  assert.equal(resolved.session.securityVersion, 2);
  assert.equal(resolved.user.securityVersion, 2);
});
