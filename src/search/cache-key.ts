import { createHash } from 'node:crypto';

import type { CountryCode } from '../contracts/chains.ts';
import type { SearchQuery } from './rank.ts';

export function canonicalizeSearchQuery(parsed: SearchQuery): SearchQuery {
  if (parsed.queryType !== 'name') {
    return parsed;
  }
  const canonical: SearchQuery = {
    queryType: 'name',
    q: parsed.q.toLowerCase(),
  };
  if (parsed.alternativeQuery !== undefined) {
    canonical.alternativeQuery = parsed.alternativeQuery.toLowerCase();
  }
  return canonical;
}

export function searchCacheKey(
  country: CountryCode,
  parsed: SearchQuery,
): string {
  const canonical = canonicalizeSearchQuery(parsed);
  const keyInput = JSON.stringify([
    country,
    canonical.queryType,
    canonical.q,
    canonical.alternativeQuery ?? null,
  ]);
  const digest = createHash('sha256').update(keyInput, 'utf8').digest('hex');
  return `scrapy:search:v1:${digest}`;
}
