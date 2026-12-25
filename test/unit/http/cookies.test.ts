import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CONTEXT_TTL_MS,
  COOKIE_SECRET_PATTERN,
  CookieParseError,
  clearCookie,
  cookieNames,
  isSecureOrigin,
  parseCookieHeader,
  readCookieSecret,
  serializeCookie,
} from '../../../src/http/cookies.ts';
import { runWithFastify } from '../../helpers/fastify-stub.ts';

const SECRET = 'a'.repeat(43);

async function readSecret(
  cookie: string,
  name: string,
): Promise<string | null> {
  const { result, error } = await runWithFastify(
    { headers: { cookie } },
    (request) => readCookieSecret(request, name),
  );
  assert.equal(error, undefined);
  return result ?? null;
}

test('cookie names follow the origin security boundary', () => {
  assert.equal(isSecureOrigin('https://scrapy-dev.pages.dev'), true);
  assert.equal(isSecureOrigin('http://localhost:5173'), false);
  assert.deepEqual(cookieNames('https://scrapy-dev.pages.dev'), {
    session: '__Host-scrapy-session',
    context: '__Host-scrapy-context',
  });
  assert.deepEqual(cookieNames('http://localhost:5173'), {
    session: 'scrapy-session-local',
    context: 'scrapy-context-local',
  });
});

test('context cookies live for 30 minutes', () => {
  assert.equal(CONTEXT_TTL_MS, 30 * 60 * 1000);
});

test('parseCookieHeader reads strict cookie pairs', () => {
  const cookies = parseCookieHeader(
    `scrapy-session-local=${SECRET}; theme=dark`,
  );
  assert.equal(cookies.get('scrapy-session-local'), SECRET);
  assert.equal(cookies.get('theme'), 'dark');
});

test('parseCookieHeader rejects duplicates and malformed values', () => {
  assert.throws(
    () =>
      parseCookieHeader(
        `scrapy-session-local=${SECRET}; scrapy-session-local=${SECRET}`,
      ),
    CookieParseError,
  );
  assert.throws(
    () => parseCookieHeader('scrapy-session-local'),
    CookieParseError,
  );
  assert.throws(
    () => parseCookieHeader(`scrapy-session-local=${SECRET}=`),
    CookieParseError,
  );
  assert.throws(
    () => parseCookieHeader('broken=value with spaces'),
    CookieParseError,
  );
});

test('readCookieSecret requires exactly one 43-character base64url value', async () => {
  assert.equal(COOKIE_SECRET_PATTERN.test(SECRET), true);
  assert.equal(
    await readSecret(`scrapy-session-local=${SECRET}`, 'scrapy-session-local'),
    SECRET,
  );
  assert.equal(
    await readSecret('scrapy-session-local=short', 'scrapy-session-local'),
    null,
  );
  assert.equal(
    await readSecret(
      `scrapy-session-local=${SECRET}; scrapy-session-local=${SECRET}`,
      'scrapy-session-local',
    ),
    null,
  );
  assert.equal(await readSecret('', 'scrapy-session-local'), null);
});

test('serializeCookie sets the shared attributes and optional security flags', () => {
  const expires = new Date('2026-12-09T12:00:00.000Z');
  const local = serializeCookie('scrapy-session-local', SECRET, {
    secure: false,
    expires,
  });
  assert.match(local, /^scrapy-session-local=[A-Za-z0-9_-]{43}; Path=\/; /);
  assert.match(local, /Expires=Wed, 09 Dec 2026 12:00:00 GMT/);
  assert.match(local, /HttpOnly/);
  assert.match(local, /SameSite=Lax/);
  assert.doesNotMatch(local, /Secure|Domain|Max-Age/);

  const secure = serializeCookie('__Host-scrapy-session', SECRET, {
    secure: true,
  });
  assert.match(secure, /Secure$/);
});

test('clearCookie expires the cookie with the same attributes', () => {
  const cleared = clearCookie('__Host-scrapy-context', true);
  assert.equal(
    cleared,
    '__Host-scrapy-context=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax; Secure',
  );
});
