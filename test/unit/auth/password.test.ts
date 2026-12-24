import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  activePasswordOperations,
  hashPassword,
  verifyPassword,
} from '../../../src/auth/password.ts';

test('hashPassword uses Argon2id with the spec parameters', async () => {
  const hash = await hashPassword('test-password-123');
  assert.match(hash, /^\$argon2id\$v=19\$m=19456,t=3,p=1\$/);
});

test('hashPassword produces different hashes for the same password', async () => {
  const password = 'same-password';
  const first = await hashPassword(password);
  const second = await hashPassword(password);

  assert.notEqual(first, second);
  assert.equal(await verifyPassword(password, first), true);
  assert.equal(await verifyPassword(password, second), true);
});

test('verifyPassword accepts the exact password bytes', async () => {
  const password = ' spaces are significant ';
  const hash = await hashPassword(password);

  assert.equal(await verifyPassword(password, hash), true);
  assert.equal(await verifyPassword('spaces are significant', hash), false);
  assert.equal(await verifyPassword(' spaces are significant', hash), false);
});

test('verifyPassword returns false for wrong, empty, and malformed hashes', async () => {
  const hash = await hashPassword('correct-password');

  assert.equal(await verifyPassword('wrong-password', hash), false);
  assert.equal(await verifyPassword('', hash), false);
  assert.equal(await verifyPassword('correct-password', ''), false);
  assert.equal(
    await verifyPassword('correct-password', 'not-a-valid-hash'),
    false,
  );
});

test('verifyPassword uses a dummy hash for a missing account and returns false', async () => {
  assert.equal(await verifyPassword('any-password', null), false);
  assert.equal(await verifyPassword('any-password', undefined), false);
});

test('hashPassword handles unicode and long passwords', async () => {
  const unicode = 'pässwörd-日本語-🔐';
  const unicodeHash = await hashPassword(unicode);
  assert.equal(await verifyPassword(unicode, unicodeHash), true);

  const long = 'a'.repeat(128);
  const longHash = await hashPassword(long);
  assert.equal(await verifyPassword(long, longHash), true);
});

test('verifyPassword is case-sensitive', async () => {
  const hash = await hashPassword('CaseSensitive123');
  assert.equal(await verifyPassword('CaseSensitive123', hash), true);
  assert.equal(await verifyPassword('casesensitive123', hash), false);
});

test('concurrent operations never exceed the gate and all complete', async () => {
  let observedMax = 0;
  const operations = Array.from({ length: 6 }, async (_, index) => {
    const hash = await hashPassword(`password-${index}`);
    observedMax = Math.max(observedMax, activePasswordOperations());
    return verifyPassword(`password-${index}`, hash);
  });

  const results = await Promise.all(operations);
  assert.deepEqual(results, [true, true, true, true, true, true]);
  assert.ok(observedMax <= 2, `observed ${observedMax} concurrent operations`);
});
