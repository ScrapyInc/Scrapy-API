import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseKeyDescription, parseKeyLabel } from '../../../src/auth/validation.ts';
import { HttpError } from '../../../src/http/errors.ts';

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
  assertValidationError(() => parseKeyDescription('d'.repeat(501)), 'description');
});

test('parseKeyDescription counts Unicode code points and rejects non-strings', () => {
  const emoji = '\u{1F680}';
  assert.equal(parseKeyDescription(emoji.repeat(500)), emoji.repeat(500));
  assertValidationError(() => parseKeyDescription(emoji.repeat(501)), 'description');
  assertValidationError(() => parseKeyDescription(42), 'description');
  assertValidationError(() => parseKeyDescription({ text: 'x' }), 'description');
});