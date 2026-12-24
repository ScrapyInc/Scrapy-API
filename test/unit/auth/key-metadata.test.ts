import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  parseKeyDescription,
  parseKeyLabel,
  parseUpdateKeyMetadataBody,
} from '../../../src/auth/validation.ts';
import { HttpError } from '../../../src/http/errors.ts';
import { toPublicKey } from '../../../src/routes/auth/key-view.ts';

function assertValidationError(run: () => unknown, path: string): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof HttpError);
    assert.equal(error.statusCode, 400);
    assert.equal(error.code, 'VALIDATION_ERROR');
    assert.deepEqual(error.details, [{ path }]);
    return true;
  });
}

test('parseKeyLabel treats absent, null, and blank values as null', () => {
  assert.equal(parseKeyLabel(undefined), null);
  assert.equal(parseKeyLabel(null), null);
  assert.equal(parseKeyLabel(''), null);
  assert.equal(parseKeyLabel(' \t\n '), null);
});

test('parseKeyLabel trims and accepts exactly 80 code points', () => {
  assert.equal(parseKeyLabel('  Production  '), 'Production');
  assert.equal(parseKeyLabel('a'.repeat(80)), 'a'.repeat(80));
  assert.equal(parseKeyLabel(` ${'a'.repeat(80)} `), 'a'.repeat(80));
  assertValidationError(() => parseKeyLabel('a'.repeat(81)), 'label');
});

test('parseKeyLabel counts Unicode code points, not UTF-16 units', () => {
  const emoji = '\u{1F600}';
  assert.equal(emoji.length, 2);
  assert.equal(parseKeyLabel(emoji.repeat(80)), emoji.repeat(80));
  assertValidationError(() => parseKeyLabel(emoji.repeat(81)), 'label');
});

test('parseKeyLabel rejects non-string values', () => {
  for (const value of [1, true, {}, [], ['a']]) {
    assertValidationError(() => parseKeyLabel(value), 'label');
  }
});

test('parseKeyDescription trims, nulls blanks, and enforces 500 code points', () => {
  assert.equal(parseKeyDescription(undefined), null);
  assert.equal(parseKeyDescription(null), null);
  assert.equal(parseKeyDescription('   '), null);
  assert.equal(parseKeyDescription('  Used by CI  '), 'Used by CI');
  assert.equal(parseKeyDescription('d'.repeat(500)), 'd'.repeat(500));
  assertValidationError(
    () => parseKeyDescription('d'.repeat(501)),
    'description',
  );
});

test('parseKeyDescription counts Unicode code points and rejects non-strings', () => {
  const emoji = '\u{1F680}';
  assert.equal(parseKeyDescription(emoji.repeat(500)), emoji.repeat(500));
  assertValidationError(
    () => parseKeyDescription(emoji.repeat(501)),
    'description',
  );
  assertValidationError(() => parseKeyDescription(42), 'description');
  assertValidationError(
    () => parseKeyDescription({ text: 'x' }),
    'description',
  );
});

test('parseUpdateKeyMetadataBody supports partial updates, trimming, and clearing', () => {
  const labelOnly = parseUpdateKeyMetadataBody({ label: '  Staging  ' });
  assert.deepEqual(labelOnly, { label: 'Staging' });
  assert.equal(Object.hasOwn(labelOnly, 'description'), false);

  const descriptionOnly = parseUpdateKeyMetadataBody({
    description: '  Nightly jobs  ',
  });
  assert.deepEqual(descriptionOnly, { description: 'Nightly jobs' });
  assert.equal(Object.hasOwn(descriptionOnly, 'label'), false);

  assert.deepEqual(
    parseUpdateKeyMetadataBody({
      label: '  Prod  ',
      description: '  Checkout  ',
    }),
    { label: 'Prod', description: 'Checkout' },
  );
  assert.deepEqual(parseUpdateKeyMetadataBody({ label: null }), {
    label: null,
  });
  assert.deepEqual(parseUpdateKeyMetadataBody({ label: '   \t\n ' }), {
    label: null,
  });
  assert.deepEqual(parseUpdateKeyMetadataBody({ description: '' }), {
    description: null,
  });
  assert.deepEqual(parseUpdateKeyMetadataBody({ description: null }), {
    description: null,
  });

  const emoji = '\u{1F600}';
  assert.deepEqual(
    parseUpdateKeyMetadataBody({
      label: emoji.repeat(80),
      description: emoji.repeat(500),
    }),
    { label: emoji.repeat(80), description: emoji.repeat(500) },
  );
});

test('parseUpdateKeyMetadataBody rejects empty bodies, non-objects, unknown fields, and invalid values', () => {
  for (const invalidBody of [undefined, null, 'text', 42, true, [], {}]) {
    assertValidationError(() => parseUpdateKeyMetadataBody(invalidBody), '');
  }
  assertValidationError(
    () =>
      parseUpdateKeyMetadataBody({ label: undefined, description: undefined }),
    '',
  );
  assertValidationError(
    () =>
      parseUpdateKeyMetadataBody({ expires_at: '2027-01-01T00:00:00.000Z' }),
    'expires_at',
  );
  assertValidationError(
    () => parseUpdateKeyMetadataBody({ label: 'Prod', user_id: 'other' }),
    'user_id',
  );
  assertValidationError(
    () => parseUpdateKeyMetadataBody({ label: 123 }),
    'label',
  );
  assertValidationError(
    () => parseUpdateKeyMetadataBody({ label: 'a'.repeat(81) }),
    'label',
  );
  assertValidationError(
    () => parseUpdateKeyMetadataBody({ description: false }),
    'description',
  );
  assertValidationError(
    () => parseUpdateKeyMetadataBody({ description: 'd'.repeat(501) }),
    'description',
  );
});

test('toPublicKey serializes last_used_at as string | null with no call/credit counts', () => {
  const now = new Date('2026-12-14T10:00:00.000Z');
  const key = {
    id: '00000000-0000-4000-8000-000000000001',
    userId: '00000000-0000-4000-8000-000000000002',
    keyId: 'abcd1234',
    keyType: 'live' as const,
    keyLast4: 'abcd',
    keyHash: 'hash',
    isActive: true,
    revokedAt: now,
    expiresAt: null,
    createdAt: now,
    label: 'Test Key',
    description: 'Test Description',
    allowedIps: null,
    allowedOrigins: null,
    restrictionMode: 'none' as const,
    lastUsedAt: now,
  };

  const publicKey = toPublicKey(key);

  assert.equal(publicKey.last_used_at, now.toISOString());
  assert.ok(!Object.hasOwn(publicKey, 'call_count'));
  assert.ok(!Object.hasOwn(publicKey, 'credit_count'));
});

test('toPublicKey serializes last_used_at as null when never used', () => {
  const now = new Date('2026-12-14T10:00:00.000Z');
  const key = {
    id: '00000000-0000-4000-8000-000000000001',
    userId: '00000000-0000-4000-8000-000000000002',
    keyId: 'abcd1234',
    keyType: 'live' as const,
    keyLast4: 'abcd',
    keyHash: 'hash',
    isActive: true,
    revokedAt: null,
    expiresAt: null,
    createdAt: now,
    label: 'Test Key',
    description: 'Test Description',
    allowedIps: null,
    allowedOrigins: null,
    restrictionMode: 'none' as const,
    lastUsedAt: null,
  };

  const publicKey = toPublicKey(key);

  assert.equal(publicKey.last_used_at, null);
  assert.ok(!Object.hasOwn(publicKey, 'call_count'));
  assert.ok(!Object.hasOwn(publicKey, 'credit_count'));
});
