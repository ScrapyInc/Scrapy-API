import { HttpError, UnsupportedCountryError } from './errors.ts';
import { isCountryCode, type CountryCode } from '../contracts/chains.ts';
import type { MarketRegistry } from '../contracts/markets.ts';
import type { SearchQuery } from '../search/rank.ts';

export interface BatchQuery extends SearchQuery {
  id: string;
}

export function parseSearchCountry(value: unknown, markets: MarketRegistry): CountryCode {
  if (typeof value === 'string' && /^[A-Za-z]{2}$/.test(value)) {
    const country = value.toUpperCase();
    if (isCountryCode(country)) {
      if (markets.supportedCountries.includes(country)) return country;
      throw new UnsupportedCountryError(markets.supportedCountries);
    }
  }
  throw new HttpError(400, 'VALIDATION_ERROR', 'country must be two ASCII letters', [{ path: 'country' }]);
}

export function parseLimitPerChain(value: unknown): number {
  if (value === undefined) return 1;
  if (typeof value !== 'string' || !/^(?:[1-9]|10)$/.test(value)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'limitPerChain must be between 1 and 10', [
      { path: 'limitPerChain' },
    ]);
  }
  return Number(value);
}

export function parseSearchQuery(
  input: { queryType: unknown; q: unknown; alternativeQuery?: unknown },
  prefix = '',
): SearchQuery {
  if (input.queryType !== 'name' && input.queryType !== 'sku') {
    throw new HttpError(400, 'VALIDATION_ERROR', 'queryType must be name or sku', [{ path: `${prefix}queryType` }]);
  }
  if (typeof input.q !== 'string') {
    throw new HttpError(400, 'VALIDATION_ERROR', 'q must be a string', [{ path: `${prefix}q` }]);
  }
  const q = input.q.trim();
  if (q.length < 1 || q.length > 200) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'q must be between 1 and 200 characters', [{ path: `${prefix}q` }]);
  }
  if (input.alternativeQuery === undefined) return { queryType: input.queryType, q };
  const details = [{ path: `${prefix}alternativeQuery` }];
  if (input.queryType !== 'name') {
    throw new HttpError(400, 'VALIDATION_ERROR', 'alternativeQuery requires a name search', details);
  }
  const alternativeQuery = typeof input.alternativeQuery === 'string' ? input.alternativeQuery.trim() : '';
  if (alternativeQuery.length < 1 || alternativeQuery.length > 200) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'alternativeQuery must be between 1 and 200 characters', details);
  }
  return { queryType: input.queryType, q, alternativeQuery };
}

export function parseBatch(body: unknown, scoped = false): BatchQuery[] {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid request', [{ path: '' }]);
  }
  const record = body as Record<string, unknown>;
  const unknownKey = Object.keys(record).find((key) => key !== 'queries');
  if (unknownKey) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid request', [{ path: unknownKey }]);
  }
  if (!Array.isArray(record.queries) || record.queries.length < 1 || record.queries.length > 10) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'queries must contain between 1 and 10 entries', [
      { path: 'queries' },
    ]);
  }
  const ids = new Set<string>();
  const allowedKeys = ['id', 'queryType', 'q'];
  if (scoped) allowedKeys.push('alternativeQuery');
  return record.queries.map((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid request', [{ path: `queries.${index}` }]);
    }
    const query = entry as Record<string, unknown>;
    const extra = Object.keys(query).find((key) => !allowedKeys.includes(key));
    if (extra) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid request', [{ path: `queries.${index}.${extra}` }]);
    }
    if (typeof query.id !== 'string' || query.id.trim() === '' || query.id.length > 64) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'query id must be 1 to 64 characters', [
        { path: `queries.${index}.id` },
      ]);
    }
    if (ids.has(query.id)) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'query ids must be unique', [{ path: `queries.${index}.id` }]);
    }
    ids.add(query.id);
    const parsed = parseSearchQuery(
      { queryType: query.queryType, q: query.q, alternativeQuery: query.alternativeQuery },
      scoped ? `queries.${index}.` : '',
    );
    return { id: query.id, ...parsed };
  });
}

export function rejectUnknownQueryKeys(query: Record<string, unknown>, allowed: readonly string[]): void {
  const extra = Object.keys(query).find((key) => !allowed.includes(key));
  if (extra) throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid request', [{ path: extra }]);
}
