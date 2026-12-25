import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CHAIN_IDS,
  parseChainId,
  parseCountryCode,
} from '../../../src/contracts/chains.ts';

test('parseChainId returns every valid chain id', () => {
  for (const chainId of CHAIN_IDS) {
    assert.equal(parseChainId(chainId), chainId);
  }
});

test('parseChainId rejects invalid strings and non-strings', () => {
  const invalidValues: unknown[] = [
    '',
    'unknown-chain',
    'SHUFERSAL',
    'Shufersal',
    ' shufersal',
    'shufersal ',
    null,
    undefined,
    42,
    {},
    ['shufersal'],
  ];

  for (const value of invalidValues) {
    assert.equal(
      parseChainId(value),
      undefined,
      `expected ${String(value)} to be rejected`,
    );
  }
});

test('parseCountryCode returns valid two-letter uppercase ASCII codes', () => {
  assert.equal(parseCountryCode('IL'), 'IL');
  assert.equal(parseCountryCode('US'), 'US');
});

test('parseCountryCode rejects invalid codes and non-strings', () => {
  const invalidValues: unknown[] = [
    '',
    'I',
    'ILX',
    'il',
    'Il',
    '12',
    'I1',
    'ß',
    ' IL',
    'IL ',
    null,
    undefined,
    42,
    {},
    ['IL'],
  ];

  for (const value of invalidValues) {
    assert.equal(
      parseCountryCode(value),
      undefined,
      `expected ${String(value)} to be rejected`,
    );
  }
});
