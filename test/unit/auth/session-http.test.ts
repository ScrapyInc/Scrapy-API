import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  clearContextCookie,
  clearSessionCookie,
  contextCookie,
  contextCookieName,
  readContextSecret,
  readSessionSecret,
  sessionCookie,
  sessionCookieExpiry,
  sessionCookieName,
} from '../../../src/auth/session-http.ts';
import type { UserSession } from '../../../src/db/service/types.ts';
import { createTestAuthConfig } from '../../fixtures/config.ts';
import { runWithFastify } from '../../helpers/fastify-stub.ts';

const NOW = new Date('2026-12-09T10:00:00.000Z');
const SECRET = 'a'.repeat(43);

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

test('cookie names depend on the configured origin', () => {
  assert.equal(
    sessionCookieName(
      createTestAuthConfig({ appOrigin: 'https://scrapy.dev' }),
    ),
    '__Host-scrapy-session',
  );
  assert.equal(
    sessionCookieName(
      createTestAuthConfig({ appOrigin: 'http://localhost:5173' }),
    ),
    'scrapy-session-local',
  );
  assert.equal(
    contextCookieName(
      createTestAuthConfig({ appOrigin: 'https://scrapy.dev' }),
    ),
    '__Host-scrapy-context',
  );
  assert.equal(
    contextCookieName(
      createTestAuthConfig({ appOrigin: 'http://localhost:5173' }),
    ),
    'scrapy-context-local',
  );
});

test('session expiry uses the nearest of idle and absolute deadlines', () => {
  assert.equal(
    sessionCookieExpiry(SESSION).toISOString(),
    SESSION.idleExpiresAt.toISOString(),
  );
  const absoluteFirst = {
    ...SESSION,
    idleExpiresAt: new Date(NOW.getTime() + 31 * 24 * 60 * 60 * 1000),
  };
  assert.equal(
    sessionCookieExpiry(absoluteFirst).toISOString(),
    SESSION.absoluteExpiresAt.toISOString(),
  );
});

test('HTTPS sessions use a Secure __Host- cookie and local sessions do not', () => {
  const secureConfig = createTestAuthConfig({
    appOrigin: 'https://scrapy.dev',
  });
  const secure = sessionCookie(secureConfig, SECRET, SESSION);
  assert.match(secure, /^__Host-scrapy-session=[A-Za-z0-9_-]{43}; Path=\/; /);
  assert.match(secure, /HttpOnly/);
  assert.match(secure, /SameSite=Lax/);
  assert.match(secure, /Secure$/);
  assert.match(
    secure,
    new RegExp(`Expires=${SESSION.idleExpiresAt.toUTCString()}`),
  );

  const localConfig = createTestAuthConfig({
    appOrigin: 'http://localhost:5173',
  });
  const local = sessionCookie(localConfig, SECRET, SESSION);
  assert.match(local, /^scrapy-session-local=/);
  assert.doesNotMatch(local, /Secure|Domain|Max-Age/);
});

test('context cookies expire 30 minutes after creation', () => {
  const config = createTestAuthConfig({ appOrigin: 'http://localhost:5173' });
  const cookie = contextCookie(config, SECRET, NOW);
  assert.match(cookie, /^scrapy-context-local=/);
  assert.match(
    cookie,
    new RegExp(
      `Expires=${new Date(NOW.getTime() + 30 * 60 * 1000).toUTCString()}`,
    ),
  );
});

test('clearing uses the matching name and attributes', () => {
  const config = createTestAuthConfig({ appOrigin: 'https://scrapy.dev' });
  assert.equal(
    clearSessionCookie(config),
    '__Host-scrapy-session=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax; Secure',
  );
  assert.match(clearContextCookie(config), /^__Host-scrapy-context=;/);
});

test('requests expose only well-formed session and context secrets', async () => {
  const secureConfig = createTestAuthConfig({
    appOrigin: 'https://scrapy.dev',
  });
  const singleSession = await runWithFastify(
    { headers: { cookie: `__Host-scrapy-session=${SECRET}` } },
    (request) => readSessionSecret(request, secureConfig),
  );
  assert.equal(singleSession.result, SECRET);

  const duplicateSession = await runWithFastify(
    {
      headers: {
        cookie: `__Host-scrapy-session=${SECRET}; __Host-scrapy-session=${SECRET}`,
      },
    },
    (request) => readSessionSecret(request, secureConfig),
  );
  assert.equal(duplicateSession.result, null);

  const singleContext = await runWithFastify(
    { headers: { cookie: `__Host-scrapy-context=${SECRET}` } },
    (request) => readContextSecret(request, secureConfig),
  );
  assert.equal(singleContext.result, SECRET);
});
