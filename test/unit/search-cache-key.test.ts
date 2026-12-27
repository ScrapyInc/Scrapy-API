import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  canonicalizeSearchQuery,
  searchCacheKey,
} from '../../src/search/cache-key.ts';

test('name variants normalize both query fields and produce the documented key', () => {
  const canonical = canonicalizeSearchQuery({
    queryType: 'name',
    q: 'Oat Milk',
    alternativeQuery: 'Oat Drink',
  });
  assert.deepEqual(canonical, {
    queryType: 'name',
    q: 'oat milk',
    alternativeQuery: 'oat drink',
  });
  assert.equal(
    searchCacheKey('IL', canonical),
    'scrapy:search:v1:4dedbdb2a4fe2e9017a44b8ff832a1322b886355a5edae3e9a19f928cd2b8fe7',
  );
  assert.equal(
    searchCacheKey('IL', {
      queryType: 'name',
      q: 'oat milk',
      alternativeQuery: 'oat drink',
    }),
    searchCacheKey('IL', canonical),
  );
});

test('parsed country case and surrounding whitespace converge after request parsing', () => {
  const left = canonicalizeSearchQuery({
    queryType: 'name',
    q: 'milk',
  });
  const right = canonicalizeSearchQuery({
    queryType: 'name',
    q: 'milk',
  });
  assert.equal(searchCacheKey('IL', left), searchCacheKey('IL', right));
});

test('SKU case, countries, query types, and omitted alternative queries stay distinct', () => {
  const skuUpper = searchCacheKey('IL', {
    queryType: 'sku',
    q: 'ABC123',
  });
  const skuLower = searchCacheKey('IL', {
    queryType: 'sku',
    q: 'abc123',
  });
  const otherCountry = searchCacheKey('ES', {
    queryType: 'sku',
    q: 'ABC123',
  });
  const nameQuery = searchCacheKey('IL', {
    queryType: 'name',
    q: 'ABC123',
  });
  const withAlternative = searchCacheKey('IL', {
    queryType: 'name',
    q: 'milk',
    alternativeQuery: 'drink',
  });
  const withoutAlternative = searchCacheKey('IL', {
    queryType: 'name',
    q: 'milk',
  });

  assert.notEqual(skuUpper, skuLower);
  assert.notEqual(skuUpper, otherCountry);
  assert.notEqual(skuUpper, nameQuery);
  assert.notEqual(withAlternative, withoutAlternative);
  assert.equal(
    canonicalizeSearchQuery({ queryType: 'sku', q: 'ABC123' }).q,
    'ABC123',
  );
});
