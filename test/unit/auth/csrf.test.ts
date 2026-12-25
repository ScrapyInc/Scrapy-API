import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';

import {
  assertCsrfProof,
  CSRF_PROOF_PATTERN,
  csrfProof,
  readCsrfProof,
  verifyCsrfProof,
} from '../../../src/auth/csrf.ts';
import { runWithFastify } from '../../helpers/fastify-stub.ts';

const SECRET = 'a'.repeat(43);
const OTHER_SECRET = 'b'.repeat(43);
const SESSION_PROOF = 'V7zn3oGdCqwJ1jvX6vO4rYq0o8m5oQ8kKj2o1w0h8xE';

test('the proof is a 43-character base64url HMAC of the cookie secret and kind', () => {
  const expected = createHmac('sha256', SECRET)
    .update('scrapy-csrf:session', 'utf8')
    .digest('base64url');

  const proof = csrfProof(SECRET, 'session');
  assert.equal(proof, expected);
  assert.equal(proof.length, 43);
  assert.match(proof, CSRF_PROOF_PATTERN);
  assert.equal(csrfProof(SECRET, 'session'), proof);
  assert.notEqual(csrfProof(SECRET, 'context'), proof);
  assert.notEqual(csrfProof(OTHER_SECRET, 'session'), proof);
});

test('verification accepts only the matching secret, kind, and proof', () => {
  const proof = csrfProof(SECRET, 'context');
  assert.equal(verifyCsrfProof(SECRET, 'context', proof), true);
  assert.equal(verifyCsrfProof(SECRET, 'session', proof), false);
  assert.equal(verifyCsrfProof(OTHER_SECRET, 'context', proof), false);
  assert.equal(verifyCsrfProof(SECRET, 'context', 'c'.repeat(43)), false);
  assert.equal(verifyCsrfProof(SECRET, 'context', proof.toUpperCase()), false);
});

test('malformed proofs are rejected before any constant-time comparison', () => {
  assert.equal(verifyCsrfProof(SECRET, 'session', null), false);
  assert.equal(verifyCsrfProof(SECRET, 'session', ''), false);
  assert.equal(verifyCsrfProof(SECRET, 'session', 'short'), false);
  assert.equal(verifyCsrfProof(SECRET, 'session', 'a'.repeat(42)), false);
  assert.equal(verifyCsrfProof(SECRET, 'session', 'a'.repeat(44)), false);
  assert.equal(verifyCsrfProof(SECRET, 'session', `${'a'.repeat(42)}=`), false);
  assert.equal(
    verifyCsrfProof('not-a-secret', 'session', SESSION_PROOF),
    false,
  );
});

test('assertCsrfProof fails closed with the generic 403 envelope', () => {
  assert.doesNotThrow(() => {
    assertCsrfProof(SECRET, 'session', csrfProof(SECRET, 'session'));
  });
  assert.throws(
    () => {
      assertCsrfProof(SECRET, 'session', null);
    },
    (error: unknown) =>
      error instanceof Error &&
      'statusCode' in error &&
      error.statusCode === 403 &&
      'code' in error &&
      error.code === 'FORBIDDEN' &&
      error.message === 'Invalid CSRF proof',
  );
});

test('only a single string CSRF header is read', async () => {
  const present = await runWithFastify(
    { headers: { 'x-csrf-token': SESSION_PROOF } },
    (request) => readCsrfProof(request),
  );
  assert.equal(present.result, SESSION_PROOF);

  const missing = await runWithFastify({}, (request) => readCsrfProof(request));
  assert.equal(missing.result, null);

  const duplicate = await runWithFastify({}, (request) => {
    request.headers['x-csrf-token'] = [SESSION_PROOF, SESSION_PROOF];
    return readCsrfProof(request);
  });
  assert.equal(duplicate.result, null);
});
