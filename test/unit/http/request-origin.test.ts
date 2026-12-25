import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  allowedOrigins,
  assertAllowedOrigin,
  isAllowedOrigin,
  normalizeOrigin,
} from '../../../src/http/request-origin.ts';
import { createTestAuthConfig } from '../../fixtures/config.ts';
import { runWithFastify } from '../../helpers/fastify-stub.ts';

const DEV = createTestAuthConfig({ appOrigin: 'http://localhost:5173' });
const PROD = createTestAuthConfig({
  appOrigin: 'https://scrapy-dev.pages.dev',
});

async function checkAllowedOrigin(origin: string | undefined) {
  const { error } = await runWithFastify(
    { headers: origin === undefined ? {} : { origin } },
    (request) => {
      assertAllowedOrigin(request, PROD);
    },
  );
  return error;
}

test('the configured origin is allowed exactly and nothing else', () => {
  assert.equal(isAllowedOrigin('https://scrapy-dev.pages.dev', PROD), true);
  assert.equal(
    isAllowedOrigin('https://scrapy-dev.pages.dev:443', PROD),
    false,
  );
  assert.equal(isAllowedOrigin('http://scrapy-dev.pages.dev', PROD), false);
  assert.equal(isAllowedOrigin('https://scrapy-dev.pages.dev/', PROD), false);
  assert.equal(
    isAllowedOrigin('https://scrapy-dev.pages.dev/path', PROD),
    false,
  );
  assert.equal(isAllowedOrigin('https://evil.example', PROD), false);
  assert.equal(isAllowedOrigin('null', PROD), false);
  assert.equal(isAllowedOrigin(undefined, PROD), false);
  assert.equal(isAllowedOrigin('', PROD), false);
});

test('development accepts the loopback spellings on the Vite port', () => {
  for (const origin of [
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'http://[::1]:5173',
  ]) {
    assert.equal(isAllowedOrigin(origin, DEV), true, origin);
  }
  assert.equal(isAllowedOrigin('http://localhost:5174', DEV), false);
  assert.equal(isAllowedOrigin('https://localhost:5173', DEV), false);
  assert.equal(isAllowedOrigin('http://localhost', DEV), false);
});

test('loopback variants are not granted to a non-loopback or HTTPS origin', () => {
  assert.deepEqual(allowedOrigins('https://scrapy-dev.pages.dev'), [
    'https://scrapy-dev.pages.dev',
  ]);
  assert.deepEqual(allowedOrigins('https://localhost:5173'), [
    'https://localhost:5173',
  ]);
  assert.deepEqual(allowedOrigins('http://localhost:6000'), [
    'http://localhost:6000',
  ]);
  assert.deepEqual(allowedOrigins('not a url'), ['not a url']);
});

test('normalizeOrigin rejects everything that is not a bare origin', () => {
  assert.equal(
    normalizeOrigin('https://scrapy-dev.pages.dev'),
    'https://scrapy-dev.pages.dev',
  );
  assert.equal(normalizeOrigin('http://[::1]:5173'), 'http://[::1]:5173');
  assert.equal(normalizeOrigin('https://scrapy-dev.pages.dev/'), null);
  assert.equal(normalizeOrigin('https://scrapy-dev.pages.dev/path'), null);
  assert.equal(normalizeOrigin('https://user:pass@scrapy-dev.pages.dev'), null);
  assert.equal(normalizeOrigin('https://scrapy-dev.pages.dev?x=1'), null);
  assert.equal(normalizeOrigin('https://scrapy-dev.pages.dev#f'), null);
  assert.equal(normalizeOrigin('HTTPS://SCRAPY-DEV.PAGES.DEV'), null);
  assert.equal(normalizeOrigin('null'), null);
  assert.equal(normalizeOrigin(undefined), null);
});

test('missing or foreign origins fail with 403 FORBIDDEN', async () => {
  const allowedError = await checkAllowedOrigin('https://scrapy-dev.pages.dev');
  assert.equal(allowedError, undefined);
  for (const origin of [undefined, 'https://evil.example', 'null']) {
    const error = await checkAllowedOrigin(origin);
    const isForbidden =
      error instanceof Error &&
      'statusCode' in error &&
      error.statusCode === 403 &&
      'code' in error &&
      error.code === 'FORBIDDEN' &&
      error.message === 'Origin not allowed';
    assert.ok(isForbidden, String(origin));
  }
});
